/* eslint-disable @typescript-eslint/no-explicit-any --
   The rows of a query, and the options of mssql, exceljs and fast-csv that the plan gives as they are. */
import sql = require('mssql');
import tunnelSsh = require('tunnel-ssh');
import Excel = require('exceljs');
import csv = require('fast-csv');
import crypto = require('crypto');
import fs = require('fs');
import net = require('net');
import path = require('path');
import { Transform, finished } from 'stream';
import type { AddressInfo, Server } from 'net';
import { Executor, LITERAL_VALUES } from '@runnerty/module-core';
import type { EndOptions } from '@runnerty/module-core';
import { commitFile, discardFile, discardWhenCommitted, replacedFile, writtenFlags, writtenPath } from './replace-file';
import type { ReplacedFile } from './replace-file';

const fsp = fs.promises;

/** The params of a process and the config of the executor (see schema.json), interpreted. */
interface SqlServerParams {
  /** The query, or the file that has it. */
  command?: string;
  command_file?: string;
  /** Values that the query can read, besides the ones of the process. */
  args?: Record<string, unknown>;
  /** The parameters of the query, by their name (`@name` in it): they are sent apart from its text. */
  inputs?: Record<string, unknown>;

  // The connection:
  user?: string;
  password?: string;
  server?: string;
  port?: string | number;
  domain?: string;
  database?: string;
  connectionTimeout?: number;
  /** The name that schema.json gave to connectionTimeout. */
  connectTimeout?: number;
  /**
   * Milliseconds that the driver waits for the first answer of the server to a query (15000 by default, 0 for no
   * limit): tedious stops its timer when the first data arrive, so it does not limit the rest of the query.
   */
  requestTimeout?: number;
  pool?: { max?: number; min?: number; idleTimeoutMillis?: number };
  /** The options of tedious (encrypt, trustServerCertificate, useUTC...). */
  options?: Record<string, any>;
  /** An SSH tunnel to reach the server. */
  ssh?: {
    host?: string;
    port?: string | number;
    username?: string;
    password?: string;
    /** The path of the file of the private key. */
    privateKey?: string;
    passphrase?: string;
    /**
     * The SHA256 fingerprint of the host key of the SSH server, as OpenSSH prints it ("SHA256:..."), or a list
     * of them. Without it (undefined or null) the key of the server is not verified.
     */
    hostFingerprint?: string | string[] | null;
    /** The local address and port where the tunnel listens (127.0.0.1, and a free port, by default). */
    srcHost?: string;
    srcPort?: string | number;
  };

  // Where the result is written, instead of being the data of the process:
  xlsxFileExport?: string;
  xlsxSheetName?: string;
  xlsxAuthorName?: string;
  csvFileExport?: string;
  csvOptions?: any;
  fileExport?: string;

  // A CSV file loaded into a table (BULK INSERT):
  localInFile?: string;
  tableName?: string;
}

/**
 * The state of one execution. A retry is another execution of the same executor: it must not find the process
 * as ended, nor use the pool or the tunnel of the previous attempt, which that attempt closed.
 */
interface Attempt {
  ended: boolean;
  endOptions: EndOptions & { extra_output?: Record<string, any> };
  pool?: sql.ConnectionPool;
  /** The connection of the pool: it cannot be closed while it connects. */
  connecting?: Promise<unknown>;
  /** The local end of its SSH tunnel, and the session with the SSH server. */
  tunnel?: Server;
  ssh?: { end(): unknown };
  request?: sql.Request;
  /** The file that it is exporting, and the streams that write it: an export that is not complete yet. */
  exportFile?: ReplacedFile;
  /** The file of its export, while it is made: a kill waits for it, to remove it. */
  opening?: Promise<ReplacedFile>;
  streams: { destroy(): unknown }[];
}

const newAttempt = (): Attempt => ({ ended: false, endOptions: { end: 'end' }, streams: [] });

/** The SHA256 fingerprint of a host key as OpenSSH prints it: "SHA256:" and its base64 without padding. */
const fingerprintOf = (hostKey: Buffer): string =>
  `SHA256:${crypto.createHash('sha256').update(hostKey).digest('base64').replace(/=+$/, '')}`;

/** A fingerprint as the config gives it (also without "SHA256:", or with padding), written as fingerprintOf does. */
const normalFingerprint = (fingerprint: string): string =>
  `SHA256:${String(fingerprint)
    .trim()
    .replace(/^SHA256:/i, '')
    .replace(/=+$/, '')}`;

/** What a file export gives: the first row and how many rows were written. */
interface Exported {
  firstRow: any;
  rowCounter: number;
}

/**
 * Rows to a JSON array, written as JSONStream.stringify() wrote it in 4.x (one row per line), so that the
 * files are the same: "[\n" row "\n,\n" row "\n]\n", and "[\n\n]\n" without rows.
 */
const jsonArrayStream = (): Transform => {
  let first = true;
  return new Transform({
    writableObjectMode: true,
    transform(row, _encoding, callback) {
      let json: string;
      try {
        json = JSON.stringify(row);
      } catch (err) {
        return callback(err as Error);
      }
      callback(null, (first ? '[\n' : '\n,\n') + json);
      first = false;
    },
    flush(callback) {
      callback(null, (first ? '[\n' : '') + '\n]\n');
    }
  });
};

class sqlServerExecutor extends Executor<SqlServerParams> {
  /** The execution that is running (or the last one). */
  attemptState: Attempt = newAttempt();
  /**
   * The query is interpreted here, once, with its args (see prepareQuery): module-core gives it as it is written.
   * (Interpreted before, with the values of the process only, a function that needs an arg failed.)
   */
  override rawParams = ['command'];

  override async exec(params: SqlServerParams): Promise<void> {
    // Every execution has its own state: a retry starts as the first attempt did.
    const attempt = newAttempt();
    this.attemptState = attempt;

    try {
      const exported = await this.run(params, attempt);
      if (exported) this.prepareEndOptions(exported.firstRow, exported.rowCounter, undefined, undefined, attempt);
      this._end(attempt);
    } catch (err) {
      this.error(err, attempt);
    }
  }

  /** Runs the process. A file export gives its rows; the other ones leave their outputs in the attempt. */
  async run(params: SqlServerParams, attempt: Attempt): Promise<Exported | void> {
    // Everything that can fail without a server fails before a connection is opened:
    if (!params.command && !params.command_file && !params.localInFile) {
      throw new Error('execute-sqlserver dont have command or command_file or localInFile');
    }

    // The query as it is written: the text of its file, or the command of the plan (or of the config).
    let text: unknown;
    if (params.command_file) {
      // Load SQL file:
      try {
        await fsp.access(params.command_file, fs.constants.R_OK);
        text = await fsp.readFile(params.command_file, 'utf8');
      } catch (err) {
        throw new Error(`Load SQLFile: ${err}`, { cause: err });
      }
    } else if (params.command) {
      text = await this.written('command');
    }

    const query = await this.prepareQuery(text, params.args);
    attempt.endOptions.command_executed = query;

    params.csvOptions = params.csvOptions ?? {};
    if (!Object.hasOwn(params.csvOptions, 'headers')) params.csvOptions.headers = true;

    if (params.localInFile) {
      if (!fs.existsSync(params.localInFile)) {
        throw new Error(`execute-sqlserver - localInFile not exists: ${params.localInFile}`);
      }
    } else {
      const exportFile = params.fileExport || params.xlsxFileExport || params.csvFileExport;
      if (exportFile) await fsp.access(path.dirname(exportFile));
    }

    // (without it, the tunnel would be asked to an SSH server of this machine)
    if (params.ssh && !params.ssh.host) throw new Error('execute-sqlserver: ssh needs the host of the SSH server');
    const privateKey = params.ssh?.privateKey ? await fsp.readFile(params.ssh.privateKey) : undefined;

    // (encrypted by default, as mssql and tedious: TLS 1.3 with the post-quantum key exchange of Node 24)
    const defaultOptions = {
      encrypt: true,
      enableArithAbort: true,
      appName: 'Runnerty'
    };

    const connectionConfig: sql.config = {
      user: params.user,
      password: params.password,
      server: params.server as string,
      port: Number(params.port) || 1433,
      domain: params.domain,
      database: params.database,
      connectionTimeout: params.connectionTimeout ?? params.connectTimeout,
      requestTimeout: params.requestTimeout,
      pool: {
        max: params?.pool?.max || 10,
        min: params?.pool?.min || 0,
        idleTimeoutMillis: params?.pool?.idleTimeoutMillis || 60000
      },
      arrayRowMode: false,
      stream: true,
      parseJSON: true,
      options: Object.assign(defaultOptions, params.options)
    };

    // (killed before it connects)
    if (attempt.ended) return;

    if (params.ssh) {
      const tunnel = await this.openTunnel(
        params.ssh,
        privateKey,
        { host: connectionConfig.server, port: connectionConfig.port as number },
        attempt
      );
      // (killed while the tunnel was opened: it is closed, and nothing else is done)
      if (attempt.ended) return this._release(attempt);

      // Overwrites the database configuration to use SSH tunneling
      const local = tunnel.address() as AddressInfo;
      // The driver connects to the local end of the tunnel, and with `encrypt` it validates the certificate of the
      // database against `options.serverName` or, without it, against the address it connects to: the
      // certificate of the real host would fail. It is validated against the host of the database, when it is a
      // name: an IP address is not a name that TLS can send (tedious then validates against the tunnel's).
      // (without the name of an instance, "host\\INSTANCE": it is not part of the name of the host)
      const host = connectionConfig.server.split('\\')[0];
      const options = connectionConfig.options as Record<string, unknown>;
      if (options.serverName === undefined && host && !net.isIP(host)) options.serverName = host;
      connectionConfig.server = local.address;
      connectionConfig.port = local.port;
    }

    // A pool of its own: the global pool of mssql (sql.connect) is shared by every process of Runnerty, with
    // the config of the first one, and the first one that ends closes it.
    const pool = new sql.ConnectionPool(connectionConfig);
    attempt.pool = pool;
    pool.on('error', err => this.error(err, attempt));
    attempt.connecting = pool.connect();
    await attempt.connecting;
    if (attempt.ended) return this._release(attempt);

    const request = pool.request();
    attempt.request = request;
    request.stream = true;

    // The parameters of the query. They are not part of its text: the server receives them apart, whatever they
    // contain. (A list or an object, which is not a value of SQL Server, is sent as its JSON text.)
    if (params.inputs && !params.localInFile) {
      for (const [name, value] of Object.entries(params.inputs)) {
        request.input(name, value !== null && typeof value === 'object' ? JSON.stringify(value) : value);
      }
    }

    if (params.localInFile) {
      await this.csvToBulkInsert(request, params, attempt);
    } else if (params.fileExport || params.xlsxFileExport || params.csvFileExport) {
      let exported: Exported | undefined;
      if (params.fileExport) {
        exported = await this.executeJSONFileExport(request, query, params.fileExport, attempt);
      } else if (params.xlsxFileExport) {
        exported = await this.queryToXLSX(request, query, params, attempt);
      } else {
        exported = await this.queryToCSV(request, query, params.csvFileExport as string, params.csvOptions, attempt);
      }
      // The file is complete: it takes the place of the one there was before the process ends.
      if (exported) await this.commitExport(attempt);
      return exported;
    } else {
      await this.executeQuery(request, query, attempt);
    }
  }

  /**
   * Opens the SSH tunnel of an attempt: a local port that forwards, through the SSH server, to the database.
   * Without `ssh.srcPort` the port is a free one that the system chooses: with a fixed one (it was the port of
   * the database) two processes at the same time, or a database in the same machine, find it in use.
   */
  async openTunnel(
    ssh: NonNullable<SqlServerParams['ssh']>,
    privateKey: Buffer | undefined,
    database: { host: string; port: number },
    attempt: Attempt
  ): Promise<Server> {
    const srcHost = ssh.srcHost || '127.0.0.1';
    const srcPort = Number(ssh.srcPort) || 0;

    // The host key of the SSH server is verified when the config has the param, whatever its value: an empty one
    // ("@GV(BASTION_FP)" without a value) does not turn the verification off, as if the param were not there.
    let fingerprints: string[] | undefined;
    if (ssh.hostFingerprint !== undefined && ssh.hostFingerprint !== null) {
      const given = [ssh.hostFingerprint].flat();
      fingerprints = given.map(one => normalFingerprint(typeof one === 'string' ? one : ''));
      if (!given.length || fingerprints.includes(normalFingerprint(''))) {
        throw new Error(`ssh.hostFingerprint is empty or not valid: ${JSON.stringify(ssh.hostFingerprint)}`);
      }
    }
    let refused: string | undefined;
    const hostVerifier = (hostKey: Buffer): boolean => {
      const fingerprint = fingerprintOf(hostKey);
      if (fingerprints?.includes(fingerprint)) return true;
      refused = fingerprint;
      return false;
    };

    // The connection to the SSH server is opened here and given to ssh2: when tunnel-ssh cannot open the tunnel
    // (its local port is in use) it rejects without closing the SSH session that it had opened, and gives no way
    // to close it. Destroying this socket does.
    const socket = net.connect({ host: ssh.host, port: Number(ssh.port) || 22 });
    socket.on('error', () => undefined);
    const listeners = process.listeners('uncaughtException');
    try {
      const [tunnel, session] = await tunnelSsh.createTunnel(
        { autoClose: false, reconnectOnError: false },
        // ("0" and not 0: tunnel-ssh takes the port 0 as no port at all, and then listens on every address of
        // the machine instead of on this one)
        { host: srcHost, port: (srcPort || '0') as number },
        {
          sock: socket,
          host: ssh.host,
          port: Number(ssh.port) || 22,
          username: ssh.username,
          password: ssh.password,
          privateKey,
          passphrase: ssh.passphrase,
          hostVerifier: fingerprints ? hostVerifier : undefined
        },
        {
          srcAddr: srcHost,
          srcPort: srcPort || undefined,
          dstAddr: database.host,
          dstPort: database.port
        }
      );
      attempt.tunnel = tunnel;
      attempt.ssh = session;

      // When the SSH server cannot open the forward (the database cannot be reached from it, or forwarding is not
      // allowed), tunnel-ssh tells it only to the SSH session, where nobody listens, and leaves the local
      // connection open: the driver would wait its whole connectionTimeout, and fail with an error about a local
      // port. The session also fails when it is lost while the query runs. Either way the attempt fails here, and
      // the local connections of the tunnel, useless without the session, are closed: the pool does not wait.
      const local = new Set<net.Socket>();
      tunnel.on('connection', (connection: net.Socket) => {
        local.add(connection);
        connection.on('close', () => local.delete(connection));
      });
      const where = `the database ${database.host}:${database.port}`;
      session.on('error', (err: Error & { reason?: unknown }) => {
        this.error(
          err.reason !== undefined || /Channel open failure/.test(err.message)
            ? `${where} could not be reached through the SSH server ${ssh.host}: ${err.message}`
            : `the SSH session with ${ssh.host}, the tunnel to ${where}, failed: ${err.message}`,
          attempt
        );
        for (const connection of local) connection.destroy();
      });
      return tunnel;
    } catch (err) {
      socket.destroy();
      // (tunnel-ssh also listens to the uncaught exceptions of the whole process while it starts to listen, and
      // when it cannot listen it leaves that listener for ever)
      for (const listener of process.listeners('uncaughtException')) {
        if (!listeners.includes(listener) && /reject\(error\)/.test(String(listener))) {
          process.removeListener('uncaughtException', listener);
        }
      }
      if (refused) {
        throw new Error(
          `the host key of the SSH server ${ssh.host} (${refused}) is not the one of ssh.hostFingerprint`,
          { cause: err }
        );
      }
      throw err;
    }
  }

  // Query to DATA_OUTPUT:
  async executeQuery(request: sql.Request, query: string, attempt = this.attemptState): Promise<void> {
    request.stream = false;
    const results = await request.query(query);
    const recordsets = (results.recordsets || []) as sql.IRecordSet<any>[];
    const firstRecordSet = results.recordset ? results.recordset[0] : undefined;
    // (the rows of each recordset: DB_COUNTROWS, DB_COUNTROWS_1...)
    const rowCounter = recordsets.length ? recordsets.map(recordset => recordset.length) : 0;
    this.prepareEndOptions(firstRecordSet, rowCounter, results.rowsAffected, recordsets, attempt);
  }

  /**
   * Opens the file of an export: a temporary file next to it (see replacedFile), which takes its place when the
   * export is complete. Nothing if the attempt was killed meanwhile. The streams of an export are of its attempt:
   * they are destroyed if it does not end well (an error, a kill), so that a killed attempt does not write in the
   * file of its retry.
   */
  async openExport(file: string, attempt: Attempt): Promise<fs.WriteStream | undefined> {
    // (a kill waits for it: an isolated executor ends its process as soon as it ends, and its temporary file, made
    // after that, was left)
    const opening = replacedFile(file).then(one => (attempt.exportFile = one));
    attempt.opening = opening;
    let exportFile: ReplacedFile;
    try {
      exportFile = await opening;
    } finally {
      if (attempt.opening === opening) attempt.opening = undefined;
    }
    if (attempt.ended) {
      this.discardExport(attempt);
      return;
    }
    // (a kill that removes the temporary file before the stream opens it: it is not created again)
    const output = fs.createWriteStream(writtenPath(exportFile), { flags: writtenFlags(exportFile) });
    attempt.streams.push(output);
    return output;
  }

  /**
   * The export is complete: its file takes the place of the one there was. (Then it is not of the attempt any
   * more: a kill that comes later does not remove it.)
   */
  async commitExport(attempt: Attempt): Promise<void> {
    const output = attempt.exportFile;
    if (!output) return;
    attempt.streams = [];
    if (!output.inPlace) await commitFile(output);
    if (attempt.exportFile === output) attempt.exportFile = undefined;
  }

  /**
   * An export that did not end well (an error, a kill): its streams are destroyed, so that nothing else is
   * written and its file is closed, and what it wrote is removed: its temporary file, and the file that was there
   * is left as it was. (Written in place, only a regular file that the export created: a pipe, a device or a file
   * that was there are left.)
   */
  discardExport(attempt: Attempt): void {
    for (const one of attempt.streams.splice(0)) one.destroy();
    const output = attempt.exportFile;
    attempt.exportFile = undefined;
    if (!output) return;
    // (a temporary file is of this attempt alone; written in place, a newer attempt writes the same file)
    const err = discardFile(output, this.attemptState === attempt);
    if (err) {
      this.logger.log('warn', `execute-sqlserver: the incomplete file of ${output.file} could not be removed: ${err}`);
    }
  }

  /**
   * Runs a query whose rows go, as they arrive, to a stream that writes a file. It ends when the file is
   * complete (and closed), and fails with the first error of the query, of the rows' stream or of the file.
   * Nothing when the attempt was killed while the file was opened.
   */
  async streamToFile(
    request: sql.Request,
    query: string,
    rows: NodeJS.ReadWriteStream,
    file: string,
    attempt = this.attemptState
  ): Promise<Exported | undefined> {
    const exported: Exported = { firstRow: {}, rowCounter: 0 };
    const fileStreamWriter = await this.openExport(file, attempt);
    if (!fileStreamWriter) return;
    attempt.streams.push(rows as unknown as { destroy(): unknown });
    return new Promise<Exported>((resolve, reject) => {
      const fail = (err: unknown): void => {
        fileStreamWriter.destroy();
        reject(err);
      };
      request.on('row', row => {
        if (!exported.rowCounter) exported.firstRow = row;
        exported.rowCounter++;
      });
      request.on('error', fail);
      rows.on('error', fail);
      finished(fileStreamWriter, err => (err ? fail(err) : resolve(exported)));
      request.pipe(rows);
      rows.pipe(fileStreamWriter);
      // (in stream mode its errors are emitted, and the promise is resolved)
      request.query(query).catch(fail);
    });
  }

  // Query to JSON file:
  async executeJSONFileExport(
    request: sql.Request,
    query: string,
    file: string,
    attempt = this.attemptState
  ): Promise<Exported | undefined> {
    return this.streamToFile(request, query, jsonArrayStream(), file, attempt);
  }

  // Query to CSV:
  async queryToCSV(
    request: sql.Request,
    query: string,
    file: string,
    csvOptions: any,
    attempt = this.attemptState
  ): Promise<Exported | undefined> {
    return this.streamToFile(request, query, csv.format(csvOptions), file, attempt);
  }

  // Query to XLSX:
  async queryToXLSX(
    request: sql.Request,
    query: string,
    params: SqlServerParams,
    attempt = this.attemptState
  ): Promise<Exported | undefined> {
    const fileStreamWriter = await this.openExport(params.xlsxFileExport as string, attempt);
    if (!fileStreamWriter) return;
    const workbook = new Excel.stream.xlsx.WorkbookWriter({
      stream: fileStreamWriter,
      useStyles: true,
      useSharedStrings: true
    });
    const author = 'Runnerty';
    const sheetName = 'Sheet';
    const sheet = workbook.addWorksheet(params.xlsxSheetName ? params.xlsxSheetName : sheetName);
    workbook.creator = params.xlsxAuthorName ? params.xlsxAuthorName : author;
    workbook.lastPrinted = new Date();

    const exported: Exported = { firstRow: {}, rowCounter: 0 };
    try {
      await new Promise<void>((resolve, reject) => {
        fileStreamWriter.on('error', reject);
        // (destroyed by a kill: nothing else is written)
        fileStreamWriter.on('close', () => reject(new Error('the file of the export was closed')));
        request.on('error', reject);
        request.on('row', row => {
          if (fileStreamWriter.destroyed) return;
          if (!exported.rowCounter) {
            exported.firstRow = row;
            sheet.columns = this.generateHeader(row);
          }
          sheet.addRow(row).commit();
          exported.rowCounter++;
        });
        request.on('done', () => resolve());
        request.query(query).catch(reject);
      });
      // The process ends when the workbook is in the file, and the file is closed:
      const closed = new Promise<void>((resolve, reject) =>
        finished(fileStreamWriter, err => (err ? reject(err) : resolve()))
      );
      await workbook.commit();
      await closed;
    } catch (err) {
      fileStreamWriter.destroy();
      throw err;
    }
    return exported;
  }

  // CSV to BULK INSERT:
  async csvToBulkInsert(request: sql.Request, params: SqlServerParams, attempt = this.attemptState): Promise<void> {
    request.stream = false;

    // (the name of the table is already interpreted, with the other params: it is used as it is)
    const table = (await request.query(`SELECT TOP(0) * FROM ${params.tableName}`)).recordset.toTable(params.tableName);

    await new Promise<void>((resolve, reject) => {
      csv
        .parseFile(params.localInFile as string, params.csvOptions)
        .on('error', err => {
          reject(err);
        })
        .on('data', row => {
          table.rows.add(
            ...Object.values(row as Record<string, string>).map(value => {
              return value.toLowerCase() === 'null' ? null : value;
            })
          );
        })
        .on('end', () => {
          resolve();
        });
    });

    const bulkResult = await request.bulk(table);

    attempt.endOptions.command_executed = 'BULK INSERT';
    this.prepareEndOptions(null, undefined, bulkResult.rowsAffected, undefined, attempt);
  }

  /** Stops the query of the attempt that is running, and releases its connection, before it is ended. */
  override kill(params: SqlServerParams, reason?: unknown, options?: EndOptions): void | Promise<void> {
    const attempt = this.attemptState;
    if (!attempt.ended) {
      // (what the query does after this does not end the process again)
      attempt.ended = true;
      this._cancel(attempt);
      this._release(attempt);
    }
    // (what an export of the attempt was writing is discarded: it does not write in the file of a retry; a file
    // that is being made, once it is; a copy over the file that has started, once it ends)
    const discard = async (): Promise<EndOptions | undefined> => {
      const ending = await this.waitForCommit(attempt, reason, options);
      this.discardExport(attempt);
      return ending;
    };
    const discarded = attempt.opening ? attempt.opening.then(discard, discard) : discard();
    return discarded.then(ending => super.kill(params, reason, ending));
  }

  /**
   * For a kill: a copy of the export over its file that has started (see commitFile) is not stopped, and the kill
   * waits for it: an isolated executor ends its process as soon as the kill ends, which left the file cut and the
   * temporary file, with the complete one, with nothing naming it. Gives the options of the end of the kill, with
   * the error of a copy that cut the file (it names the complete one).
   */
  async waitForCommit(attempt: Attempt, reason: unknown, options?: EndOptions): Promise<EndOptions | undefined> {
    const output = attempt.exportFile;
    if (!output?.copying) return options;
    const warn = (message: string): void => {
      this.logger.log('warn', `execute-sqlserver: killed: ${message}`);
    };
    await discardWhenCommitted(output, warn);
    if (!output.cut) return options;
    warn(output.cut.message);
    return { ...options, err_output: `${this.processId} - killed: ${reason}. ${output.cut.message}` };
  }

  /**
   * Ends the attempt with an error, once: the next errors of the same attempt are not its end. Its query, if it
   * is still running (the error is of its file, or of the pool), is cancelled: it would go on in the server until
   * it ended or reached its requestTimeout.
   */
  error(err: unknown, attempt = this.attemptState): void {
    if (attempt.ended) return;
    attempt.ended = true;
    this._cancel(attempt);
    this._release(attempt);
    this.discardExport(attempt);
    attempt.endOptions.end = 'error';
    attempt.endOptions.messageLog = `execute-sqlserver: ${err}`;
    attempt.endOptions.err_output = `execute-sqlserver: ${err}`;
    this.end(attempt.endOptions);
  }

  /** Asks the server to stop the query of an attempt. Nothing happens if it has ended. */
  _cancel(attempt: Attempt): void {
    try {
      attempt.request?.cancel();
    } catch {
      // (a request that is not running)
    }
  }

  _end(attempt = this.attemptState): void {
    if (attempt.ended) return;
    attempt.ended = true;
    this._release(attempt);
    this.end(attempt.endOptions);
  }

  /** Closes the pool and the tunnel of an attempt (once). */
  _release(attempt: Attempt): void {
    const { pool, connecting, tunnel, ssh } = attempt;
    attempt.pool = attempt.connecting = attempt.tunnel = attempt.ssh = undefined;
    // (it stops listening at once; the connections of the pool through it end when the pool closes them)
    tunnel?.close();
    // (a pool that is connecting cannot be closed: it is closed when it has connected; one that could not
    // connect has nothing to close)
    const closed = pool
      ? (connecting ?? Promise.resolve())
          .then(
            () => pool.close(),
            () => undefined
          )
          .catch(err => this.logger.log('warn', `execute-sqlserver: closing the connection: ${err}`))
      : Promise.resolve();
    // The SSH session ends with the tunnel, when its last connection is closed. It is also ended here, when
    // the pool has closed its own: a connection that stays open would keep the session for ever.
    if (ssh) void closed.then(() => ssh.end());
  }

  /**
   * The query, interpreted once. `text` is the query as it is written (in the plan, in the config of the executor
   * or in its file), not the `command` that exec receives: that one is already interpreted, and interpreting it
   * again would evaluate what the first time left in it as data (a row of another process that says
   * "@ENV(SECRET)").
   */
  async prepareQuery(text: unknown, args?: Record<string, unknown>): Promise<string> {
    // The args were interpreted with the other params of the process: what they have now are values, not
    // expressions. The query reads them as data.
    const extra: Record<string | symbol, unknown> | false =
      args && typeof args === 'object' ? { ...args, [LITERAL_VALUES]: Object.keys(args) } : false;

    return await this.paramsReplace(text, {
      useExtraValue: extra,
      useProcessValues: true,
      useGlobalValues: true,
      altValueReplace: 'null'
    });
  }

  /** A param as it is written, not interpreted: the one of the process or, when it does not have it, of the config. */
  async written(name: string): Promise<unknown> {
    if (Object.hasOwn(this.process.exec, name)) return this.process.exec[name];
    return (await this.process.loadExecutorConfig())[name];
  }

  generateHeader(row: Record<string, unknown>): { header: string; key: string; width: number }[] {
    const columns = [];
    for (let i = 0; i < Object.keys(row).length; i++) {
      columns.push({
        header: Object.keys(row)[i],
        key: Object.keys(row)[i],
        width: 30
      });
    }
    return columns;
  }

  prepareEndOptions(
    firstRow: any,
    rowCounter: number | number[] | undefined,
    rowsAffected: number | number[] | undefined,
    results?: any[],
    attempt = this.attemptState
  ): void {
    const endOptions = attempt.endOptions;
    //STANDARD OUPUT:
    if (Array.isArray(results)) {
      if (results[0]) {
        endOptions.data_output = results[0] || '';
      }
    } else {
      endOptions.data_output = results || '';
    }

    //EXTRA DATA OUTPUT:
    // COUNTROWS:
    const extra: Record<string, any> = {};
    endOptions.extra_output = extra;
    if (Array.isArray(rowCounter)) {
      for (let i = 0; i < rowCounter.length; i++) {
        extra[`db_countRows${i ? `_${i}` : ''}`] = rowCounter[i] || '0';
      }
    } else {
      extra.db_countRows = rowCounter || '0';
    }
    // AFFECTEDROWS:
    if (Array.isArray(rowsAffected)) {
      for (let i = 0; i < rowsAffected.length; i++) {
        extra[`db_affectedRows${i ? `_${i}` : ''}`] = rowsAffected[i] || '0';
      }
    } else {
      extra.db_affectedRows = rowsAffected || '0';
    }

    // EXTRA RESULTS TO DATA_OUTPUT:
    if (Array.isArray(results)) {
      for (let i = 1; i < results.length; i++) {
        extra[`data_output_${i}`] = JSON.stringify(results[i]) || '';
      }
    }

    //FIRST ROW:
    extra.db_firstRow = JSON.stringify(firstRow);
    if (firstRow instanceof Object) {
      const keys = Object.keys(firstRow);
      let keysLength = keys.length;
      while (keysLength--) {
        const key = keys[keysLength];
        extra[`db_firstRow_${key}`] = firstRow[key];
      }
    }

    // EXTRA RESULTS TO FIRST ROW:
    if (Array.isArray(results)) {
      for (let i = 1; i < results.length; i++) {
        if (results[i][0]) {
          const _firstRow = results[i][0];
          extra[`db_firstRow_${i}`] = JSON.stringify(_firstRow);
          if (_firstRow instanceof Object) {
            const keys = Object.keys(_firstRow);
            let keysLength = keys.length;
            while (keysLength--) {
              const key = keys[keysLength];
              extra[`db_firstRow_${i}_${key}`] = _firstRow[key];
            }
          }
        }
      }
    }
  }
}

// Runnerty loads the class that the module exports: module.exports = sqlServerExecutor.
export = sqlServerExecutor;
