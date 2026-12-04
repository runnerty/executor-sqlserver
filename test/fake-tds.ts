/* A SQL Server on a loopback port that speaks just enough TDS 7.4 (no encryption) for the real client of mssql
   (tedious): its login, the batches and RPCs of a query, rows of int and nvarchar columns, errors and the
   attention that cancels a query. The other tests replace the pool of mssql with a fake: these ones see what mssql
   does. */
import net = require('net');
import type { AddressInfo } from 'net';

const ucs2 = (text: string): Buffer => Buffer.from(text, 'ucs2');
/** A text with its length (in characters) in one byte, or in two. */
const bVarChar = (text: string): Buffer => Buffer.concat([Buffer.from([text.length]), ucs2(text)]);
const usVarChar = (text: string): Buffer => {
  const length = Buffer.alloc(2);
  length.writeUInt16LE(text.length);
  return Buffer.concat([length, ucs2(text)]);
};
/** A token with its length in two bytes. */
const token = (type: number, body: Buffer): Buffer => {
  const head = Buffer.alloc(3);
  head[0] = type;
  head.writeUInt16LE(body.length, 1);
  return Buffer.concat([head, body]);
};

/** The packets of a message of the server (`last`: false for a message that goes on in more packets). */
export const packet = (payload: Buffer, last = true): Buffer => {
  const out: Buffer[] = [];
  let offset = 0;
  let id = 1;
  do {
    const chunk = payload.subarray(offset, offset + 4096 - 8);
    offset += chunk.length;
    const head = Buffer.alloc(8);
    // (a tabular result)
    head[0] = 0x04;
    head[1] = offset >= payload.length && last ? 1 : 0;
    head.writeUInt16BE(chunk.length + 8, 2);
    head[6] = id++ & 255;
    out.push(head, chunk);
  } while (offset < payload.length);
  return Buffer.concat(out);
};

/** The end of a statement (DONE), with the rows that it gave. `status`: 0x02 error, 0x20 attention. */
export const done = (status = 0, rows = 0): Buffer => {
  const body = Buffer.alloc(13);
  body[0] = 0xfd;
  body.writeUInt16LE(status | (rows ? 0x10 : 0), 1);
  body.writeUInt16LE(0xc1, 3);
  body.writeBigUInt64LE(BigInt(rows), 5);
  return body;
};

/** An error of the server, as a table that does not exist (208). */
export const errorToken = (message: string, number = 208): Buffer => {
  const head = Buffer.alloc(6);
  head.writeUInt32LE(number, 0);
  // (state 1, class 16: an error of the query)
  head[4] = 1;
  head[5] = 16;
  const line = Buffer.alloc(4);
  line.writeUInt32LE(1);
  return token(0xaa, Buffer.concat([head, usVarChar(message), bVarChar('fake'), bVarChar(''), line]));
};

export interface Column {
  name: string;
  type: 'int' | 'nvarchar';
}

/** The columns of the rows that follow (COLMETADATA). */
export const columns = (list: Column[]): Buffer => {
  const parts: Buffer[] = [Buffer.from([0x81, list.length & 255, list.length >> 8])];
  for (const column of list) {
    const head = Buffer.alloc(6);
    // (nullable for nvarchar)
    head.writeUInt16LE(column.type === 'int' ? 0 : 1, 4);
    parts.push(head);
    // INT4, or NVARCHAR(4000) with its collation
    if (column.type === 'int') parts.push(Buffer.from([0x38]));
    else parts.push(Buffer.from([0xe7, 0x40, 0x1f, 0x09, 0x04, 0xd0, 0x00, 0x34]));
    parts.push(bVarChar(column.name));
  }
  return Buffer.concat(parts);
};

/** A row (ROW) of those columns. */
export const row = (list: Column[], values: (number | string | null)[]): Buffer => {
  const parts: Buffer[] = [Buffer.from([0xd1])];
  list.forEach((column, i) => {
    const value = values[i];
    if (column.type === 'int') {
      const int = Buffer.alloc(4);
      int.writeInt32LE(Number(value));
      parts.push(int);
    } else if (value === null) {
      parts.push(Buffer.from([0xff, 0xff]));
    } else {
      const text = ucs2(String(value));
      const length = Buffer.alloc(2);
      length.writeUInt16LE(text.length);
      parts.push(length, text);
    }
  });
  return Buffer.concat(parts);
};

/** The answer to the PRELOGIN of the client: version 15, no encryption. */
const prelogin = (): Buffer => {
  // [token, offset, length] for VERSION, ENCRYPTION (not supported), INSTOPT, THREADID and MARS, then their data
  const options: [number, Buffer][] = [
    [0x00, Buffer.from([15, 0, 0, 0, 0, 0])],
    [0x01, Buffer.from([0x02])],
    [0x02, Buffer.from([0])],
    [0x03, Buffer.alloc(4)],
    [0x04, Buffer.from([0])]
  ];
  const heads: Buffer[] = [];
  let offset = options.length * 5 + 1;
  for (const [type, data] of options) {
    const head = Buffer.alloc(5);
    head[0] = type;
    head.writeUInt16BE(offset, 1);
    head.writeUInt16BE(data.length, 3);
    heads.push(head);
    offset += data.length;
  }
  return Buffer.concat([...heads, Buffer.from([0xff]), ...options.map(([, data]) => data)]);
};

/** The answer to the LOGIN7 of the client: it is accepted (LOGINACK). */
const loginAck = (): Buffer =>
  token(0xad, Buffer.concat([Buffer.from([1, 0x74, 0, 0, 4]), bVarChar('fake'), Buffer.from([15, 0, 0, 0])]));

/** A connection of a client: what the server sends to it. */
export interface TdsConnection {
  socket: net.Socket;
  /** Sends the answer to its query (`last`: false for one that goes on, with `more`). */
  send(tokens: Buffer[], last?: boolean): void;
  /** The client asked to cancel its query (ATTENTION): the server acknowledges it unless `noAck`. */
  onAttention?: () => void;
}

export interface FakeTds {
  port: number;
  /** The queries that the server received (the text of a batch, or what an RPC has). */
  queries: string[];
  attentions: number;
  /** How many connections are open now. */
  open: number;
  close(): Promise<void>;
}

/** `answer` answers each query of a client (now, later, in pieces or never). */
export async function fakeTds(answer: (connection: TdsConnection, sql: string) => void): Promise<FakeTds> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    state.open++;
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => {
      state.open--;
      sockets.delete(socket);
    });
    /** The answer to the query that runs has not ended yet. */
    let pending = false;
    const connection: TdsConnection = {
      socket,
      send: (tokens, last = true) => {
        if (last) pending = false;
        if (!socket.destroyed) socket.write(packet(Buffer.concat(tokens), last));
      }
    };
    let buffer = Buffer.alloc(0);
    let message: Buffer[] = [];
    socket.on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 8 && buffer.length >= buffer.readUInt16BE(2)) {
        const length = buffer.readUInt16BE(2);
        const [type, status] = [buffer[0], buffer[1]];
        message.push(buffer.subarray(8, length));
        buffer = buffer.subarray(length);
        if (type === 0x06) {
          // ATTENTION. As SQL Server: the answer to the query ends as its own message, and the acknowledgement is
          // another one (tedious reads one message for each one that it sends).
          message = [];
          state.attentions++;
          connection.onAttention?.();
          if (pending) connection.send([done(0x02)]);
          connection.send([done(0x20)]);
          continue;
        }
        // (the last packet of a message)
        if (!(status & 1)) continue;
        const body = Buffer.concat(message);
        message = [];
        if (type === 0x12) socket.write(packet(prelogin()));
        else if (type === 0x10) connection.send([loginAck(), done()]);
        else if (type === 0x01 || type === 0x03) {
          // A batch (its text after its headers) or an RPC (sp_executesql, with the text among its parameters).
          const sql = type === 0x01 ? body.subarray(body.readUInt32LE(0)).toString('ucs2') : body.toString('ucs2');
          connection.onAttention = undefined;
          // The SQL that tedious sends when it connects (SET ...), and the check of the pool of mssql (SELECT 1;)
          if (type === 0x01 && /^set /i.test(sql)) {
            connection.send([done()]);
            continue;
          }
          if (/SELECT 1;$/.test(sql)) {
            const one: Column[] = [{ name: '', type: 'int' }];
            connection.send([columns(one), row(one, [1]), done(0, 1)]);
            continue;
          }
          state.queries.push(sql);
          pending = true;
          answer(connection, sql);
        }
      }
    });
  });
  const state: FakeTds = {
    port: 0,
    queries: [],
    attentions: 0,
    open: 0,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise(resolve => server.close(() => resolve()));
    }
  };
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  state.port = (server.address() as AddressInfo).port;
  return state;
}
