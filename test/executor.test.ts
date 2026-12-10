import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import sql = require('mssql');
import Excel = require('exceljs');
import { Server as SshServer, utils as sshUtils } from 'ssh2';
import { LITERAL_VALUES } from '@runnerty/module-core';
import type { ExecutorProcess } from '@runnerty/module-core';
import SqlServerExecutor = require('../src/index');
import { columns, done, errorToken, fakeTds, row } from './fake-tds';
import type { Column, FakeTds } from './fake-tds';

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition: () => boolean, ms = 3000): Promise<void> => {
  const limit = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > limit) throw new Error('timed out waiting');
    await sleep(5);
  }
};

/** What a pool of the fake does: how it connects, and what its queries answer. */
interface Script {
  connectError?: Error;
  /** The recordsets of the query (a list of rows each one). */
  recordsets?: Record<string, unknown>[][];
  rowsAffected?: number[];
  /** The query fails with it, after the rows. */
  error?: Error;
  /** The query does not answer until the test (or a cancel) says so. */
  hang?: boolean;
  /** A cancel does not make the query answer: a server that is slow to stop it, whose rows still arrive. */
  slowCancel?: boolean;
  /** The pool connects by TCP to its server and port, and says "ping": what answers must say "pong". */
  viaTcp?: boolean;
}

const cancelError = (): Error => Object.assign(new Error('Canceled.'), { code: 'ECANCEL' });

// A request of mssql: as a promise without stream, or by events (row, recordset, error and always done) with it.
class FakeRequest extends EventEmitter {
  stream: boolean | null = null;
  query$?: string;
  /** The parameters that the query was given. */
  inputs: Record<string, unknown> = {};
  table?: sql.Table;
  /** For a query that hangs: what makes it answer (rows or an error). */
  answer?: (outcome: { recordsets?: Record<string, unknown>[][]; error?: Error }) => void;
  private settled = false;

  constructor(
    readonly pool: FakePool,
    private readonly script: Script
  ) {
    super();
  }

  input(name: string, value: unknown): this {
    this.inputs[name] = value;
    return this;
  }

  query(command: string): Promise<unknown> {
    this.query$ = command;
    this.pool.queries.push(command);
    if (this.stream === null) this.stream = Boolean(this.pool.config.stream);
    return new Promise((resolve, reject) => {
      this.answer = ({ recordsets = [], error }) => {
        if (this.settled) return;
        this.settled = true;
        if (this.stream) {
          for (const recordset of recordsets) {
            this.emit('recordset', {});
            for (const row of recordset) this.emit('row', row);
          }
          if (error) this.emit('error', error);
          this.emit('done', { rowsAffected: this.script.rowsAffected || [] });
          return resolve(undefined);
        }
        if (error) return reject(error);
        const sets = recordsets.map(rows =>
          Object.assign([...rows], {
            columns: {},
            toTable: (name: string) => {
              const table = new sql.Table(name);
              for (const column of Object.keys(rows[0] || { id: 0, name: '' })) {
                table.columns.add(column, sql.NVarChar(50), { nullable: true });
              }
              return table;
            }
          })
        );
        resolve({ recordsets: sets, recordset: sets[0], rowsAffected: this.script.rowsAffected || [], output: {} });
      };
      if (!this.script.hang) {
        // (a moment later, as the answer of a server)
        setTimeout(() => this.answer?.({ recordsets: this.script.recordsets, error: this.script.error }), 10);
      }
    });
  }

  async bulk(table: sql.Table): Promise<{ rowsAffected: number }> {
    this.table = table;
    return { rowsAffected: table.rows.length };
  }

  cancel(): void {
    this.pool.cancels++;
    if (!this.script.slowCancel) this.answer?.({ error: cancelError() });
  }

  // As mssql: the rows of the request as a stream (with back pressure), piped to the destination.
  pipe(writable: NodeJS.WritableStream): NodeJS.WritableStream {
    this.stream = true;
    const readable = new Readable({ objectMode: true, read() {} });
    this.on('row', row => readable.push(row));
    this.on('error', err => readable.destroy(err));
    this.on('done', () => readable.push(null));
    readable.on('error', err => (writable as unknown as { destroy(err: Error): void }).destroy(err));
    return readable.pipe(writable);
  }
}

// A pool of mssql: it connects (or not), gives requests, and refuses to close while it is connecting.
class FakePool extends EventEmitter {
  closes = 0;
  cancels = 0;
  connecting = false;
  connected = false;
  queries: string[] = [];
  requests: FakeRequest[] = [];
  socket?: net.Socket;

  constructor(
    readonly config: sql.config,
    private readonly script: Script
  ) {
    super();
  }

  async connect(): Promise<this> {
    this.connecting = true;
    try {
      if (this.script.viaTcp) {
        const socket = net.connect(this.config.port as number, this.config.server);
        this.socket = socket;
        await new Promise<void>((resolve, reject) => {
          socket.once('error', reject);
          socket.once('data', data => (String(data) === 'pong' ? resolve() : reject(new Error(`said ${data}`))));
          socket.write('ping');
        });
      } else {
        await sleep(10);
        if (this.script.connectError) throw this.script.connectError;
      }
      this.connected = true;
      return this;
    } finally {
      this.connecting = false;
    }
  }

  async close(): Promise<void> {
    if (this.connecting)
      throw Object.assign(new Error('Cannot close a pool while it is connecting'), { code: 'ECONNECTING' });
    this.closes++;
    this.connected = false;
    this.socket?.end();
  }

  request(): FakeRequest {
    const request = new FakeRequest(this, this.script);
    this.requests.push(request);
    return request;
  }
}

const ConnectionPool = sql.ConnectionPool;
const tmpFiles: string[] = [];
const tmpFile = (name: string): string => {
  const file = path.join(os.tmpdir(), `runnerty-sqlserver-test-${process.pid}-${name}`);
  tmpFiles.push(file);
  return file;
};
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  (sql as any).ConnectionPool = ConnectionPool;
  for (const file of tmpFiles.splice(0)) fs.rmSync(file, { force: true });
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** How a process ended or, if it has not after `ms`, that it hangs. */
const within = (settled: Promise<string>, ms: number): Promise<string> =>
  Promise.race([settled, sleep(ms).then(() => 'still running')]);

/** A port where nothing listens. */
const freePort = async (): Promise<number> => {
  const server = net.createServer().listen(0, '127.0.0.1');
  await EventEmitter.once(server, 'listening');
  const port = (server.address() as net.AddressInfo).port;
  await new Promise(resolve => server.close(resolve));
  return port;
};

const CONFIG = {
  id: 'sqlserver_default',
  type: '@runnerty-executor-sqlserver',
  server: 'db',
  user: 'sa',
  password: 'x'
};

// Drives the executor the way runnerty does: execMain(resolve, reject). `scripts`: what the pool of each attempt
// does (the last one, for the next attempts). `fake: false` leaves the real ConnectionPool of mssql.
function run(
  exec: Record<string, unknown>,
  scripts: Script[],
  over: Partial<ExecutorProcess> = {},
  { config = {}, fake = true }: { config?: Record<string, unknown>; fake?: boolean } = {}
) {
  const state = { ended: 0, errored: 0, retried: 0 };
  const created: FakePool[] = [];
  if (fake) {
    (sql as any).ConnectionPool = function (config: sql.config) {
      const pool = new FakePool(config, scripts[created.length] || scripts[scripts.length - 1]);
      created.push(pool);
      return pool;
    };
  }
  const proc: ExecutorProcess = {
    id: 'P',
    name: 'P',
    uId: 'P_uid',
    exec: { id: 'sqlserver_default', ...exec },
    values: () => ({ WHO: 'ana' }),
    loadExecutorConfig: () => Promise.resolve({ ...CONFIG, ...config }),
    end: async () => {
      state.ended++;
    },
    error: async () => {
      state.errored++;
    },
    retry: () => {
      state.retried++;
    },
    time_out: () => {},
    ...over
  };
  const executor = new SqlServerExecutor({
    logger: { log: () => {} },
    checkExecutorParams: () => {},
    runtime: {},
    process: proc
  });
  const settled = new Promise<string>(resolve => {
    executor.execMain(
      () => resolve('resolved'),
      () => resolve('rejected')
    );
  });
  return { executor, process: proc, state, settled, created };
}

describe('queries', () => {
  test('the rows are the data of the process, with the values of the first one', async () => {
    const rows = [
      { id: 1, name: 'ana' },
      { id: 2, name: 'luis' }
    ];
    const {
      process: proc,
      state,
      settled,
      created
    } = run({ command: 'SELECT * FROM users WHERE name <> @GVQ(WHO)' }, [{ recordsets: [rows], rowsAffected: [2] }]);
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
    assert.deepEqual(JSON.parse(String(proc.data_output)), rows);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_COUNTROWS, 2);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_AFFECTEDROWS, 2);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_FIRSTROW, '{"id":1,"name":"ana"}');
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_FIRSTROW_NAME, 'ana');
    // The query was interpreted with the values of the process, and its connection released:
    const [pool] = created;
    assert.deepEqual(pool.queries, ["SELECT * FROM users WHERE name <> 'ana'"]);
    assert.equal(proc.command_executed, "SELECT * FROM users WHERE name <> 'ana'");
    await until(() => pool.closes === 1);
  });

  test('the config is the one of mssql, with the defaults of the module', async () => {
    const { settled, created } = run({ command: 'SELECT 1' }, [{ recordsets: [[{ one: 1 }]] }], undefined, {
      config: { database: 'master', options: { useUTC: false }, pool: { max: 3 } }
    });
    assert.equal(await settled, 'resolved');
    const config = created[0].config;
    assert.equal(config.server, 'db');
    assert.equal(config.port, 1433);
    assert.equal(config.database, 'master');
    assert.equal(config.user, 'sa');
    assert.deepEqual(config.pool, { max: 3, min: 0, idleTimeoutMillis: 60000 });
    assert.deepEqual(config.options, { encrypt: true, enableArithAbort: true, appName: 'Runnerty', useUTC: false });
  });

  test('the timeouts of the connection and of a query are given to mssql (also as connectTimeout)', async () => {
    const { settled, created } = run({ command: 'SELECT 1' }, [{ recordsets: [] }], undefined, {
      config: { port: '1444', connectTimeout: 2000, requestTimeout: 1500 }
    });
    assert.equal(await settled, 'resolved');
    assert.equal(created[0].config.port, 1444);
    assert.equal(created[0].config.connectionTimeout, 2000);
    assert.equal(created[0].config.requestTimeout, 1500);
  });

  test('every recordset of the query has its values', async () => {
    const { process: proc, settled } = run({ command: 'SELECT 1; SELECT 2; UPDATE t SET a = 1' }, [
      { recordsets: [[{ a: 1 }, { a: 2 }], [{ b: 'x' }]], rowsAffected: [2, 1, 5] }
    ]);
    assert.equal(await settled, 'resolved');
    const out = proc.extra_output as Record<string, unknown>;
    assert.deepEqual(JSON.parse(String(proc.data_output)), [{ a: 1 }, { a: 2 }]);
    assert.equal(out.PROCESS_EXEC_DB_COUNTROWS, 2);
    assert.equal(out.PROCESS_EXEC_DB_COUNTROWS_1, 1);
    assert.equal(out.PROCESS_EXEC_DATA_OUTPUT_1, '[{"b":"x"}]');
    assert.equal(out.PROCESS_EXEC_DB_FIRSTROW_1_B, 'x');
    assert.equal(out.PROCESS_EXEC_DB_AFFECTEDROWS, 2);
    assert.equal(out.PROCESS_EXEC_DB_AFFECTEDROWS_2, 5);
  });

  test('a query without rows gives the rows it changed', async () => {
    const { process: proc, settled } = run({ command: 'UPDATE users SET active = 1' }, [
      { recordsets: [], rowsAffected: [3] }
    ]);
    assert.equal(await settled, 'resolved');
    assert.equal(proc.data_output, '');
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_COUNTROWS, '0');
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_AFFECTEDROWS, 3);
  });

  test('the query can be in a file, also one that cannot be written', async () => {
    const file = tmpFile('query.sql');
    fs.writeFileSync(file, 'SELECT 1 AS one', { mode: 0o444 });
    const { settled, created } = run({ command_file: file }, [{ recordsets: [[{ one: 1 }]] }]);
    assert.equal(await settled, 'resolved');
    assert.deepEqual(created[0].queries, ['SELECT 1 AS one']);
  });

  test('a CSV file is loaded into a table (BULK INSERT)', async () => {
    const file = tmpFile('load.csv');
    fs.writeFileSync(file, 'id,name\n1,ana\n2,NULL\n');
    const {
      process: proc,
      settled,
      created
    } = run({ localInFile: file, tableName: 'dbo.users' }, [{ recordsets: [[]] }]);
    assert.equal(await settled, 'resolved');
    const request = created[0].requests[0];
    assert.equal(request.query$, 'SELECT TOP(0) * FROM dbo.users');
    assert.equal(request.table?.name, 'users');
    assert.deepEqual(request.table?.rows, [
      ['1', 'ana'],
      ['2', null]
    ]);
    assert.equal(proc.command_executed, 'BULK INSERT');
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_AFFECTEDROWS, 2);
    await until(() => created[0].closes === 1);
  });
});

// What comes from outside the plan (a row of another process, a value given when the chain is started) is data:
// runnerty lists its names in LITERAL_VALUES. Such a value reaches the query as it is, whatever it contains.
describe('the query is interpreted once', () => {
  const data = (values: Record<string, unknown>) => ({
    values: () => ({ WHO: 'ana', ...values, [LITERAL_VALUES]: Object.keys(values) })
  });
  const answer = [{ recordsets: [[{ one: 1 }]] }];

  test('a value that is data reaches an inline query as it is written', async () => {
    process.env.RUNNERTY_TEST_SECRET = 's3cr3t';
    const { settled, created } = run(
      { command: 'SELECT * FROM users WHERE name = @GVQ(ROW_NAME) OR id = @GV(ROW_ID)' },
      answer,
      data({ ROW_NAME: "o'brien @ENV(RUNNERTY_TEST_SECRET)", ROW_ID: '1 /* @GV(WHO) */' })
    );
    assert.equal(await settled, 'resolved');
    assert.deepEqual(created[0].queries, [
      "SELECT * FROM users WHERE name = 'o'brien @ENV(RUNNERTY_TEST_SECRET)' OR id = 1 /* @GV(WHO) */"
    ]);
  });

  test('the args reach an inline query, over the values of the process', async () => {
    const { settled, created } = run(
      { command: 'SELECT * FROM users WHERE name = @GVQ(WHO) AND id = @GV(ID)', args: { WHO: 'luis', ID: 7 } },
      answer
    );
    assert.equal(await settled, 'resolved');
    assert.deepEqual(created[0].queries, ["SELECT * FROM users WHERE name = 'luis' AND id = 7"]);
  });

  // (the params were interpreted before the args were known: the function failed without its value)
  test('a function of an inline query that needs an arg has it', async () => {
    const { settled, created } = run({ command: 'SELECT @NUMBER(@GV(ID)) AS id', args: { ID: '7' } }, answer);
    assert.equal(await settled, 'resolved');
    assert.deepEqual(created[0].queries, ['SELECT 7 AS id']);
  });

  test('an arg that takes its value from data is data, in an inline query and in a file', async () => {
    process.env.RUNNERTY_TEST_SECRET = 's3cr3t';
    const file = tmpFile('args.sql');
    fs.writeFileSync(file, 'SELECT * FROM users WHERE name = @GVQ(NAME)');
    const args = { NAME: '@GV(ROW_NAME)' };
    const row = data({ ROW_NAME: 'x @ENV(RUNNERTY_TEST_SECRET)' });

    const inline = run({ command: 'SELECT * FROM users WHERE name = @GVQ(NAME)', args }, answer, row);
    assert.equal(await inline.settled, 'resolved');
    assert.deepEqual(inline.created[0].queries, ["SELECT * FROM users WHERE name = 'x @ENV(RUNNERTY_TEST_SECRET)'"]);

    const fromFile = run({ command_file: file, args }, answer, row);
    assert.equal(await fromFile.settled, 'resolved');
    assert.deepEqual(fromFile.created[0].queries, ["SELECT * FROM users WHERE name = 'x @ENV(RUNNERTY_TEST_SECRET)'"]);
  });

  test('a query written in the config of the executor is interpreted with the values of the process', async () => {
    const { settled, created } = run({ args: { ID: 7 } }, answer, data({ ROW_NAME: '@GV(WHO)' }), {
      config: { command: 'SELECT @GVQ(WHO), @GVQ(ROW_NAME), @GV(ID)' }
    });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(created[0].queries, ["SELECT 'ana', '@GV(WHO)', 7"]);
  });

  test('the table of a load (tableName) that comes from data is used as it is', async () => {
    const file = tmpFile('load-data.csv');
    fs.writeFileSync(file, 'id\n1\n');
    const { settled, created } = run(
      { localInFile: file, tableName: '@GV(TABLE)' },
      [{ recordsets: [[]] }],
      data({ TABLE: 'dbo.[users @GV(WHO)]' })
    );
    assert.equal(await settled, 'resolved');
    assert.deepEqual(created[0].queries, ['SELECT TOP(0) * FROM dbo.[users @GV(WHO)]']);
  });
});

// `inputs`: the parameters of the query (@name in it). mssql sends them to the server apart from the text of
// the query: the way to give a query what comes from outside the plan.
describe('inputs of the query', () => {
  const data = (values: Record<string, unknown>) => ({
    values: () => ({ WHO: 'ana', ...values, [LITERAL_VALUES]: Object.keys(values) })
  });

  test('they are given to mssql as parameters, and the query is not changed', async () => {
    const query = 'SELECT * FROM users WHERE name = @name AND id = @id AND active = @active AND tags = @tags';
    const {
      process: proc,
      settled,
      created
    } = run(
      { command: query, inputs: { name: '@GV(ROW_NAME)', id: 7, active: true, tags: ['a', 'b'] } },
      [{ recordsets: [[{ one: 1 }]] }],
      data({ ROW_NAME: "o'brien' OR 1=1 -- @GV(WHO)" })
    );
    assert.equal(await settled, 'resolved');
    assert.deepEqual(created[0].queries, [query]);
    assert.equal(proc.command_executed, query);
    // (a list or an object is sent as its JSON text)
    assert.deepEqual(created[0].requests[0].inputs, {
      name: "o'brien' OR 1=1 -- @GV(WHO)",
      id: 7,
      active: true,
      tags: '["a","b"]'
    });
  });

  test('an export has them too', async () => {
    const file = tmpFile('inputs.csv');
    const { settled, created } = run(
      { command: 'SELECT * FROM users WHERE id > @id', inputs: { id: 7 }, csvFileExport: file },
      [{ recordsets: [[{ id: 8 }]] }]
    );
    assert.equal(await settled, 'resolved');
    assert.deepEqual(created[0].requests[0].inputs, { id: 7 });
    assert.equal(fs.readFileSync(file, 'utf8'), 'id\n8');
  });

  // (with the request of mssql, which checks the names)
  test('a name that is not one of a parameter fails the process', async () => {
    const {
      process: proc,
      settled,
      created
    } = run({ command: 'SELECT 1', inputs: { 'id; DROP TABLE users': 7 } }, [{ recordsets: [] }]);
    await until(() => created.length === 1);
    const pool = created[0];
    pool.request = () => {
      const request = new sql.Request();
      pool.requests.push(request as unknown as FakeRequest);
      return request as unknown as FakeRequest;
    };
    assert.equal(await settled, 'rejected');
    assert.match(String(proc.err_output), /Invalid parameter name/);
    assert.deepEqual(pool.queries, []);
  });
});

describe('errors', () => {
  test('a query that fails ends the process with its error, once, and releases its connection', async () => {
    const {
      process: proc,
      state,
      settled,
      created
    } = run({ command: 'SELECT * FROM nowhere' }, [{ error: new Error("Invalid object name 'nowhere'.") }]);
    assert.equal(await settled, 'rejected');
    await sleep(20);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.equal(proc.err_output, "execute-sqlserver: Error: Invalid object name 'nowhere'.");
    assert.equal(created[0].closes, 1);
  });

  test('a server that cannot be reached fails the process', async () => {
    const {
      process: proc,
      state,
      settled,
      created
    } = run({ command: 'SELECT 1' }, [
      { connectError: new Error('Failed to connect to db:1433 - Could not connect (sequence)') }
    ]);
    assert.equal(await settled, 'rejected');
    await sleep(20);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(String(proc.err_output), /Failed to connect to db:1433/);
    assert.equal(created[0].queries.length, 0);
  });

  test('an error of the pool ends the process once', async () => {
    const { state, settled, created } = run({ command: 'SELECT 1' }, [{ hang: true }]);
    await until(() => created[0]?.requests.length === 1);
    created[0].emit('error', new Error('Connection lost - read ECONNRESET'));
    created[0].emit('error', new Error('again'));
    created[0].requests[0].answer?.({ error: new Error('Connection lost') });
    assert.equal(await settled, 'rejected');
    await sleep(20);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.equal(created[0].closes, 1);
  });

  // Only a kill cancelled the query: after any other error the process ended, and its query went on in the
  // server until it finished or reached its requestTimeout.
  test('an error of the pool cancels the query that was running', async () => {
    const { settled, created } = run({ command: 'WAITFOR DELAY "01:00"' }, [{ hang: true }]);
    await until(() => created[0]?.requests.length === 1);
    created[0].emit('error', new Error('Connection lost - read ECONNRESET'));
    assert.equal(await settled, 'rejected');
    assert.equal(created[0].cancels, 1);
  });

  test('an export whose file fails cancels its query', async () => {
    // (a folder where the file should be: it cannot be opened)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-sqlserver-test-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const param of ['fileExport', 'csvFileExport', 'xlsxFileExport']) {
      const {
        process: proc,
        state,
        settled,
        created
      } = run({ command: 'SELECT * FROM big', [param]: dir }, [{ hang: true }]);
      assert.equal(await settled, 'rejected');
      assert.match(String(proc.err_output), /EISDIR/);
      assert.equal(created[0].cancels, 1);
      await sleep(20);
      assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    }
  });

  test('a query that ends is not cancelled', async () => {
    const { settled, created } = run({ command: 'SELECT 1' }, [{ recordsets: [[{ one: 1 }]] }]);
    assert.equal(await settled, 'resolved');
    await until(() => created[0].closes === 1);
    assert.equal(created[0].cancels, 0);
  });

  test('without a query, the process fails and no connection is opened', async () => {
    const { process: proc, state, settled, created } = run({}, [{ recordsets: [] }]);
    assert.equal(await settled, 'rejected');
    await sleep(20);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(String(proc.err_output), /dont have command or command_file or localInFile/);
    assert.equal(created.length, 0);
  });

  test('a file to load that does not exist fails the process before it connects', async () => {
    const {
      process: proc,
      settled,
      created
    } = run({ localInFile: '/not/there.csv', tableName: 't' }, [{ recordsets: [] }]);
    assert.equal(await settled, 'rejected');
    assert.match(String(proc.err_output), /localInFile not exists: \/not\/there.csv/);
    assert.equal(created.length, 0);
  });

  test('a folder to export to that does not exist fails the process before it connects', async () => {
    const {
      process: proc,
      settled,
      created
    } = run({ command: 'SELECT 1', fileExport: path.join(os.tmpdir(), 'runnerty-not-there', 'rows.json') }, [
      { recordsets: [[{ one: 1 }]] }
    ]);
    assert.equal(await settled, 'rejected');
    assert.match(String(proc.err_output), /ENOENT/);
    assert.equal(created.length, 0);
  });

  test('a killed process (its timeout) stops its query, releases its connection, and ends once', async () => {
    const { executor, state, settled, created } = run({ command: 'WAITFOR DELAY "01:00"' }, [{ hang: true }]);
    await until(() => created[0]?.requests.length === 1);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await settled, 'rejected');
    await sleep(30);
    assert.equal(created[0].cancels, 1);
    assert.equal(created[0].closes, 1);
    // (the query that was cancelled fails late: it is not another end)
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });

  // An isolated executor ends its process as soon as the kill ends: the temporary file of an export that was being
  // opened was made after the kill, and left next to the file.
  test('a process killed while its export file is opened leaves no temporary file when the kill ends', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-sqlserver-opening-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'rows.csv');
    fs.writeFileSync(file, 'the last good export');
    // (the temporary file is made, and its owner is given slowly)
    const chown = fs.promises.chown;
    cleanups.push(() => (fs.promises.chown = chown));
    let chowning = false;
    fs.promises.chown = (async (...args: Parameters<typeof chown>) => {
      chowning = true;
      await sleep(150);
      return chown(...args);
    }) as typeof chown;
    const { executor, settled } = run({ command: 'SELECT 1 AS one', csvFileExport: file }, [
      { recordsets: [[{ one: 1 }]] }
    ]);
    await until(() => chowning);
    await executor.killMain('timeout', { end: 'error' });
    assert.deepEqual(fs.readdirSync(dir), ['rows.csv']);
    assert.equal(await settled, 'rejected');
    assert.equal(fs.readFileSync(file, 'utf8'), 'the last good export');
  });

  // An isolated executor ends its process as soon as the kill ends: a kill while the export was being written over
  // its file (a file of another user, or one that cannot be replaced: another file system, a file mounted alone in a
  // container) left the file cut, and the temporary file, with the complete one, with nothing naming it.
  test('a kill while the export is written over its file ends the process when the copy has ended', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-sqlserver-copy-')));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'rows.csv');
    fs.writeFileSync(file, 'the last good export');
    const rename = fs.promises.rename;
    const open = fs.promises.open;
    cleanups.push(() => {
      fs.promises.rename = rename;
      fs.promises.open = open;
    });
    // (the temporary file cannot take its place, and it is copied over it slowly: the kill comes in the middle)
    fs.promises.rename = (async (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === file) throw Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' });
      return rename(from, to);
    }) as typeof rename;
    let killed: Promise<void> | undefined;
    // (the kill of the process, once it is running)
    const kill: { main?: () => Promise<void> } = {};
    fs.promises.open = (async (target: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
      const handle = await open(target, flags, mode);
      if (String(target) === file && flags !== 'r') {
        const write = handle.write.bind(handle) as any;
        (handle as any).write = async (buffer: Buffer, offset: number, length: number, position: number) => {
          killed ??= kill.main?.();
          await sleep(5);
          return write(buffer, offset, Math.min(length, 100), position);
        };
      }
      return handle;
    }) as typeof open;
    const rows = Array.from({ length: 200 }, (_, id) => ({ id }));
    // (what an isolated executor leaves: the file when the process ends)
    let atTheEnd: string[] = [];
    const ended = async (): Promise<void> => {
      atTheEnd = [fs.readFileSync(file, 'utf8'), ...fs.readdirSync(dir)];
    };
    const ran = run({ command: 'SELECT id FROM t', csvFileExport: file }, [{ recordsets: [rows] }], {
      end: ended,
      error: ended
    });
    kill.main = () => ran.executor.killMain('timeout', { end: 'error' });
    assert.equal(await ran.settled, 'rejected');
    await killed;
    const csv = fs.readFileSync(file, 'utf8');
    assert.equal(csv.split('\n').length, rows.length + 1);
    assert.deepEqual(atTheEnd, [csv, 'rows.csv']);
  });

  test('a process killed while it connects closes its pool when it has connected', async () => {
    const { executor, state, settled, created } = run({ command: 'SELECT 1' }, [{ recordsets: [[{ one: 1 }]] }]);
    await until(() => created[0]?.connecting);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await settled, 'rejected');
    await until(() => created[0].closes === 1);
    await sleep(30);
    assert.equal(created[0].queries.length, 0);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });
});

describe('connections', () => {
  // A server that accepts connections and never answers, as a SQL Server that does not finish its login.
  const silentServer = async (): Promise<{ port: number; sockets: net.Socket[] }> => {
    const sockets: net.Socket[] = [];
    const server = net.createServer(socket => sockets.push(socket)).listen(0, '127.0.0.1');
    await EventEmitter.once(server, 'listening');
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
      return new Promise(resolve => server.close(resolve));
    });
    return { port: (server.address() as net.AddressInfo).port, sockets };
  };

  // With the real mssql. The global pool of mssql (sql.connect) is shared: the second process used the
  // connection (and the server) of the first one.
  test('two processes at the same time connect each one to its own server', async () => {
    const first = await silentServer();
    const second = await silentServer();
    const config = { server: '127.0.0.1', connectionTimeout: 400 };
    const a = run({ command: 'SELECT 1' }, [], undefined, { fake: false, config: { ...config, port: first.port } });
    const b = run({ command: 'SELECT 1' }, [], undefined, { fake: false, config: { ...config, port: second.port } });
    assert.equal(await a.settled, 'rejected');
    assert.equal(await b.settled, 'rejected');
    assert.equal(first.sockets.length, 1);
    assert.equal(second.sockets.length, 1);
    assert.match(String(b.process.err_output), new RegExp(`Failed to connect to 127.0.0.1:${second.port} in 400ms`));
  });

  test('a port where nothing listens fails the process (real mssql)', async () => {
    const port = await freePort();
    const {
      process: proc,
      state,
      settled
    } = run({ command: 'SELECT 1' }, [], undefined, {
      fake: false,
      config: { server: '127.0.0.1', port }
    });
    assert.equal(await settled, 'rejected');
    await sleep(20);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(String(proc.err_output), /ECONNREFUSED|Could not connect/);
  });
});

describe('retries', () => {
  test('a retry runs the query again, and can end well', async () => {
    const {
      process: proc,
      state,
      settled,
      created
    } = run(
      { command: 'SELECT 1 AS one' },
      [{ connectError: new Error('Failed to connect') }, { recordsets: [[{ one: 1 }]] }],
      { retries: 2, retry_delay: '30ms' }
    );
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
    assert.equal(created.length, 2);
    assert.deepEqual(JSON.parse(String(proc.data_output)), [{ one: 1 }]);
    // Every attempt used its own pool, and released it:
    await until(() => created[1].closes === 1);
  });

  test('when every attempt fails, the process fails after the last one', async () => {
    const { state, settled, created } = run({ command: 'SELECT 1' }, [{ error: new Error('Deadlock') }], {
      retries: 2,
      retry_delay: '20ms'
    });
    assert.equal(await settled, 'rejected');
    assert.equal(created.length, 3);
    assert.equal(state.retried, 2);
    assert.equal(state.ended, 0);
    await until(() => created.every(pool => pool.closes === 1));
  });

  test('what a previous attempt does late does not end the next one', async () => {
    const { state, settled, created } = run({ command: 'SELECT 1' }, [{ hang: true }], {
      retries: 1,
      retry_delay: '20ms'
    });
    await until(() => created[0]?.requests.length === 1);
    created[0].emit('error', new Error('Connection lost'));
    await until(() => created[1]?.requests.length === 1);

    // The first query answers at last: it is not the one that the process is waiting for.
    created[0].requests[0].answer?.({ recordsets: [[{ late: true }]] });
    await sleep(30);
    assert.equal(state.ended, 0);

    created[1].requests[0].answer?.({ recordsets: [[{ one: 1 }]] });
    assert.equal(await settled, 'resolved');
    assert.equal(state.ended, 1);
  });

  test('a retry of an export writes its file again', async () => {
    const file = tmpFile('retry.csv');
    const { state, settled } = run(
      { command: 'SELECT 1 AS one', csvFileExport: file },
      [{ recordsets: [[{ one: 1 }]], error: new Error('Connection lost') }, { recordsets: [[{ one: 1 }]] }],
      { retries: 1, retry_delay: '20ms' }
    );
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
    assert.equal(fs.readFileSync(file, 'utf8'), 'one\n1');
  });
});

describe('exports to a file', () => {
  const rows = [
    { id: 1, name: 'ana' },
    { id: 2, name: 'luis' }
  ];

  // The process ends when its file is complete: what its end reads is the whole file.
  const readAtEnd = (file: string, encoding?: BufferEncoding) => {
    const seen: { content?: string | Buffer } = {};
    return {
      seen,
      end: async () => {
        seen.content = encoding ? fs.readFileSync(file, encoding) : fs.readFileSync(file);
      }
    };
  };

  test('JSON: the rows are written as 4.x wrote them, counted, and the connection released', async () => {
    const file = tmpFile('rows.json');
    const atEnd = readAtEnd(file, 'utf8');
    const {
      process: proc,
      settled,
      created
    } = run({ command: 'SELECT * FROM users', fileExport: file }, [{ recordsets: [rows] }], { end: atEnd.end });
    assert.equal(await settled, 'resolved');
    assert.equal(atEnd.seen.content, '[\n{"id":1,"name":"ana"}\n,\n{"id":2,"name":"luis"}\n]\n');
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_COUNTROWS, 2);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_FIRSTROW_NAME, 'ana');
    await until(() => created[0].closes === 1);
  });

  test('JSON: without rows, an empty list', async () => {
    const file = tmpFile('empty.json');
    const { process: proc, settled } = run({ command: 'SELECT * FROM users', fileExport: file }, [
      { recordsets: [[]] }
    ]);
    assert.equal(await settled, 'resolved');
    assert.equal(fs.readFileSync(file, 'utf8'), '[\n\n]\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), []);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_COUNTROWS, '0');
  });

  test('CSV: the rows are written with their header and the options of the plan', async () => {
    const file = tmpFile('rows.csv');
    const atEnd = readAtEnd(file, 'utf8');
    const {
      process: proc,
      settled,
      created
    } = run(
      { command: 'SELECT * FROM users', csvFileExport: file, csvOptions: { delimiter: ';' } },
      [{ recordsets: [rows] }],
      { end: atEnd.end }
    );
    assert.equal(await settled, 'resolved');
    assert.equal(atEnd.seen.content, 'id;name\n1;ana\n2;luis');
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_COUNTROWS, 2);
    await until(() => created[0].closes === 1);
  });

  test('XLSX: the workbook is complete when the process ends', async () => {
    const file = tmpFile('rows.xlsx');
    const atEnd = readAtEnd(file);
    const {
      process: proc,
      settled,
      created
    } = run(
      { command: 'SELECT * FROM users', xlsxFileExport: file, xlsxSheetName: 'Users', xlsxAuthorName: 'Ana' },
      [{ recordsets: [rows] }],
      { end: atEnd.end }
    );
    assert.equal(await settled, 'resolved');
    const workbook = new Excel.Workbook();
    await workbook.xlsx.load(atEnd.seen.content as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet('Users');
    assert.deepEqual((sheet?.getRow(1).values as unknown[]).slice(1), ['id', 'name']);
    assert.deepEqual((sheet?.getRow(3).values as unknown[]).slice(1), [2, 'luis']);
    assert.equal(workbook.creator, 'Ana');
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_COUNTROWS, 2);
    await until(() => created[0].closes === 1);
  });

  test('a query that fails in the middle of an export fails the process once', async () => {
    const file = tmpFile('broken.json');
    const {
      process: proc,
      state,
      settled,
      created
    } = run({ command: 'SELECT * FROM users', fileExport: file }, [
      { recordsets: [rows], error: new Error('Connection lost') }
    ]);
    assert.equal(await settled, 'rejected');
    await sleep(30);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(String(proc.err_output), /Connection lost/);
    assert.equal(created[0].closes, 1);
  });
});

// An export is written to a temporary file next to its file, which takes its place when it is complete: a failed or
// killed export leaves the file of the last good one as it was, and its streams are of its attempt.
describe('the file of the last good export', () => {
  const tmpDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-sqlserver-test-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const kinds = [
    ['JSON', 'fileExport'],
    ['CSV', 'csvFileExport'],
    ['XLSX', 'xlsxFileExport']
  ];

  for (const [kind, param] of kinds) {
    test(`${kind}: a query that fails in the middle leaves it as it was, and no temporary file`, async () => {
      const dir = tmpDir();
      const file = path.join(dir, 'rows.out');
      fs.writeFileSync(file, 'the last good export');
      const { state, settled } = run({ command: 'SELECT * FROM users', [param]: file }, [
        { recordsets: [[{ id: 1 }, { id: 2 }]], error: new Error('Connection lost') }
      ]);
      assert.equal(await settled, 'rejected');
      await sleep(30);
      assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
      assert.equal(fs.readFileSync(file, 'utf8'), 'the last good export');
      assert.deepEqual(fs.readdirSync(dir), ['rows.out']);
    });

    test(`${kind}: a new export replaces it, with its permissions, and leaves no temporary file`, async () => {
      const dir = tmpDir();
      const file = path.join(dir, 'rows.out');
      fs.writeFileSync(file, 'the last export, which was longer than the new one');
      fs.chmodSync(file, 0o640);
      const { settled } = run({ command: 'SELECT * FROM users', [param]: file }, [{ recordsets: [[{ id: 1 }]] }]);
      assert.equal(await settled, 'resolved');
      assert.doesNotMatch(fs.readFileSync(file, 'latin1'), /the last export/);
      assert.equal(fs.statSync(file).mode & 0o777, 0o640);
      assert.deepEqual(fs.readdirSync(dir), ['rows.out']);
    });
  }

  for (const [kind, param] of kinds.slice(0, 2)) {
    test(`${kind}: a killed export does not write in the file of its retry, nor remove the last good one`, async () => {
      const dir = tmpDir();
      const file = path.join(dir, 'rows.out');
      fs.writeFileSync(file, 'the last good export');
      const { executor, state, settled, created } = run(
        { command: 'SELECT * FROM users', [param]: file },
        // (the server is slow to stop the query of the killed attempt: its rows keep arriving)
        [{ hang: true, slowCancel: true }, { recordsets: [[{ id: 2 }]] }],
        { retries: 1, retry_delay: '200ms' }
      );
      await until(() => created[0]?.requests[0]?.query$ !== undefined);
      const killed = created[0].requests[0];
      killed.emit('row', { id: 1 });
      await sleep(20);
      await executor.killMain('timeout', { end: 'error' });
      killed.emit('row', { id: 99 });
      await sleep(50);
      // (waiting for its retry: the file is the last good one, and what the killed attempt wrote is gone)
      assert.equal(fs.readFileSync(file, 'utf8'), 'the last good export');
      assert.deepEqual(fs.readdirSync(dir), ['rows.out']);

      assert.equal(await within(settled, 3000), 'resolved');
      assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
      const written = fs.readFileSync(file, 'utf8');
      // The rows of the killed attempt that arrive late are not written in the file of the retry:
      killed.emit('row', { id: 99 });
      killed.emit('done', { rowsAffected: [] });
      await sleep(50);
      assert.equal(fs.readFileSync(file, 'utf8'), written);
      assert.doesNotMatch(written, /99/);
      assert.match(written, /2/);
      assert.deepEqual(fs.readdirSync(dir), ['rows.out']);
    });
  }
});

// ssh2 gives, a few times in a thousand, an ed25519 key that it cannot parse itself: one that it can.
const sshKeyPair = (): { private: string; public: string } => {
  for (;;) {
    const pair = sshUtils.generateKeyPairSync('ed25519');
    if (!(sshUtils.parseKey(pair.private) instanceof Error) && !(sshUtils.parseKey(pair.public) instanceof Error)) {
      return pair;
    }
  }
};

describe('ssh tunnel', () => {
  /** The "database": a TCP server that answers "pong" to "ping". */
  const database = async (): Promise<number> => {
    const db = net.createServer(socket => socket.on('data', () => socket.write('pong'))).listen(0, '127.0.0.1');
    await EventEmitter.once(db, 'listening');
    cleanups.push(() => new Promise(resolve => db.close(resolve)));
    return (db.address() as net.AddressInfo).port;
  };

  /**
   * An SSH server that accepts the key of the test and forwards to where it is asked (`refuse`: it refuses every
   * forward, as when the database cannot be reached from it, or forwarding is not allowed).
   */
  const sshServer = async ({ refuse = false } = {}) => {
    const clientKey = sshKeyPair();
    const keyFile = tmpFile(`id_ed25519_${tmpFiles.length}`);
    fs.writeFileSync(keyFile, clientKey.private, { mode: 0o600 });
    const publicSSH = (key: string): Buffer =>
      (sshUtils.parseKey(key) as unknown as { getPublicSSH(): Buffer }).getPublicSSH();
    const allowed = publicSSH(clientKey.public);
    const hostKey = sshKeyPair();
    const state = {
      port: 0,
      keyFile,
      /** The fingerprint of its host key, as `ssh-keygen -l` prints it. */
      fingerprint: `SHA256:${createHash('sha256').update(publicSSH(hostKey.public)).digest('base64').replace(/=+$/, '')}`,
      forwards: [] as { destIP: string; destPort: number }[],
      sessions: 0,
      sessionsClosed: 0,
      /** The sockets of its sessions (to break them). */
      sockets: [] as net.Socket[]
    };
    const ssh = new SshServer({ hostKeys: [hostKey.private] }, client => {
      state.sessions++;
      state.sockets.push((client as unknown as { _sock: net.Socket })._sock);
      client.on('authentication', ctx => {
        if (ctx.method === 'publickey' && ctx.username === 'runner' && ctx.key.data.equals(allowed)) {
          return ctx.accept();
        }
        ctx.reject(['publickey']);
      });
      client.on('ready', () => {
        client.on('tcpip', (accept, reject, info) => {
          state.forwards.push(info);
          if (refuse) return reject();
          const upstream = net.connect(info.destPort, info.destIP, () => {
            const channel = accept();
            channel.pipe(upstream).pipe(channel);
          });
          upstream.on('error', () => reject());
        });
      });
      client.on('error', () => {});
      client.on('close', () => state.sessionsClosed++);
    }).listen(0, '127.0.0.1');
    await EventEmitter.once(ssh, 'listening');
    cleanups.push(() => new Promise(resolve => ssh.close(() => resolve(undefined))));
    state.port = (ssh.address() as net.AddressInfo).port;
    return state;
  };

  test('the connection goes through the tunnel, which is closed at the end', async () => {
    const dbPort = await database();
    const ssh = await sshServer();
    const srcPort = await freePort();

    const { state, settled, created } = run(
      { command: 'SELECT 1 AS one' },
      [{ viaTcp: true, recordsets: [[{ one: 1 }]] }],
      {},
      {
        config: {
          server: '127.0.0.1',
          port: dbPort,
          ssh: {
            host: '127.0.0.1',
            port: String(ssh.port),
            username: 'runner',
            privateKey: ssh.keyFile,
            srcPort: String(srcPort)
          }
        }
      }
    );
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
    // mssql connected to the local end of the tunnel, which forwarded to the server:
    assert.equal(created[0].config.server, '127.0.0.1');
    assert.equal(created[0].config.port, srcPort);
    assert.deepEqual(
      ssh.forwards.map(f => [f.destIP, f.destPort]),
      [['127.0.0.1', dbPort]]
    );
    // When the pool is closed, the tunnel is too: its port is free and the SSH session ends.
    await until(() => ssh.sessionsClosed === 1);
    const again = net.createServer().listen(srcPort, '127.0.0.1');
    await EventEmitter.once(again, 'listening');
    await new Promise(resolve => again.close(resolve));
  });

  // Without ssh.srcPort the tunnel listened on the port of the database: two processes at the same time (or a
  // database in the same machine) found it in use.
  test('without srcPort, each process has its tunnel on a free port of the loopback address', async () => {
    const dbPort = await database();
    const ssh = await sshServer();
    const config = {
      server: '127.0.0.1',
      port: dbPort,
      ssh: { host: '127.0.0.1', port: ssh.port, username: 'runner', privateKey: ssh.keyFile }
    };
    const script = [{ viaTcp: true, hang: true }];
    const a = run({ command: 'SELECT 1 AS one' }, script, {}, { config });
    const b = run({ command: 'SELECT 1 AS one' }, script, {}, { config });
    // (the pools of both are made by the fake of the last run)
    const pools = b.created;
    await until(() => pools.length === 2 && pools.every(pool => pool.requests.length === 1));

    const ports = pools.map(pool => pool.config.port as number);
    assert.notEqual(ports[0], ports[1]);
    assert.equal(ports.includes(dbPort), false);
    assert.deepEqual(
      pools.map(pool => pool.config.server),
      ['127.0.0.1', '127.0.0.1']
    );
    // (the tunnels are not open to other machines)
    for (const { executor } of [a, b]) {
      const address = executor.attemptState.tunnel?.address() as net.AddressInfo;
      assert.equal(address.address, '127.0.0.1');
      assert.equal(ports.includes(address.port), true);
    }

    for (const pool of pools) pool.requests[0].answer?.({ recordsets: [[{ one: 1 }]] });
    assert.equal(await a.settled, 'resolved');
    assert.equal(await b.settled, 'resolved');
    assert.equal(ssh.sessions, 2);
    await until(() => ssh.sessionsClosed === 2);
  });

  test('a tunnel that cannot listen (its srcPort is in use) fails the process and leaves nothing open', async () => {
    const dbPort = await database();
    const ssh = await sshServer();
    const busy = net.createServer().listen(0, '127.0.0.1');
    await EventEmitter.once(busy, 'listening');
    cleanups.push(() => new Promise(resolve => busy.close(resolve)));
    const listeners = process.listenerCount('uncaughtException');

    const {
      process: proc,
      settled,
      created
    } = run(
      { command: 'SELECT 1' },
      [{ viaTcp: true, recordsets: [] }],
      {},
      {
        config: {
          server: '127.0.0.1',
          port: dbPort,
          ssh: {
            host: '127.0.0.1',
            port: ssh.port,
            username: 'runner',
            privateKey: ssh.keyFile,
            srcPort: (busy.address() as net.AddressInfo).port
          }
        }
      }
    );
    assert.equal(await settled, 'rejected');
    assert.match(String(proc.err_output), /EADDRINUSE/);
    assert.equal(created.length, 0);
    // The SSH session that was opened for the tunnel is closed, and nothing is left listening to the process:
    assert.equal(ssh.sessions, 1);
    await until(() => ssh.sessionsClosed === 1);
    assert.equal(process.listenerCount('uncaughtException'), listeners);
  });

  // Without ssh.hostFingerprint the key of the SSH server is not verified: whoever answers at its address is
  // given the tunnel (and the password, with password authentication).
  test('hostFingerprint: the tunnel is opened to the server that has that key', async () => {
    const dbPort = await database();
    const ssh = await sshServer();
    for (const hostFingerprint of [
      ssh.fingerprint,
      ssh.fingerprint.replace('SHA256:', ''),
      ['SHA256:other', ssh.fingerprint]
    ]) {
      const { settled } = run(
        { command: 'SELECT 1 AS one' },
        [{ viaTcp: true, recordsets: [[{ one: 1 }]] }],
        {},
        {
          config: {
            server: '127.0.0.1',
            port: dbPort,
            ssh: { host: '127.0.0.1', port: ssh.port, username: 'runner', privateKey: ssh.keyFile, hostFingerprint }
          }
        }
      );
      assert.equal(await settled, 'resolved');
    }
    await until(() => ssh.sessionsClosed === 3);
  });

  test('hostFingerprint: a server with another key fails the process, which does not connect', async () => {
    const dbPort = await database();
    const ssh = await sshServer();
    const {
      process: proc,
      settled,
      created
    } = run(
      { command: 'SELECT 1 AS one' },
      [{ viaTcp: true, recordsets: [[{ one: 1 }]] }],
      {},
      {
        config: {
          server: '127.0.0.1',
          port: dbPort,
          ssh: {
            host: '127.0.0.1',
            port: ssh.port,
            username: 'runner',
            privateKey: ssh.keyFile,
            hostFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
          }
        }
      }
    );
    assert.equal(await settled, 'rejected');
    // (the error says which key the server has, as ssh does)
    assert.match(String(proc.err_output), /hostFingerprint/);
    assert.ok(String(proc.err_output).includes(ssh.fingerprint));
    assert.equal(created.length, 0);
    assert.deepEqual(ssh.forwards, []);
    await until(() => ssh.sessionsClosed === ssh.sessions);
  });

  // "@GV(BASTION_FP)" without a value gives "": the tunnel was opened without verifying the key, as if the param
  // were not there.
  test('hostFingerprint: an empty one fails the process, which does not open the tunnel', async () => {
    const dbPort = await database();
    const ssh = await sshServer();
    for (const hostFingerprint of ['', '  ', 'SHA256:', [], [''], [ssh.fingerprint, '']]) {
      const {
        process: proc,
        settled,
        created
      } = run(
        { command: 'SELECT 1 AS one' },
        [{ viaTcp: true, recordsets: [[{ one: 1 }]] }],
        {},
        {
          config: {
            server: '127.0.0.1',
            port: dbPort,
            ssh: { host: '127.0.0.1', port: ssh.port, username: 'runner', privateKey: ssh.keyFile, hostFingerprint }
          }
        }
      );
      assert.equal(await settled, 'rejected', JSON.stringify(hostFingerprint));
      assert.match(String(proc.err_output), /ssh.hostFingerprint is empty or not valid/);
      assert.equal(created.length, 0);
    }
    assert.deepEqual(ssh.forwards, []);
    assert.equal(ssh.sessions, 0);
  });

  // (null, as a param that is not there: the key is not verified)
  test('hostFingerprint: null is a fingerprint that is not given', async () => {
    const dbPort = await database();
    const ssh = await sshServer();
    const { settled } = run(
      { command: 'SELECT 1 AS one' },
      [{ viaTcp: true, recordsets: [[{ one: 1 }]] }],
      {},
      {
        config: {
          server: '127.0.0.1',
          port: dbPort,
          ssh: { host: '127.0.0.1', port: ssh.port, username: 'runner', privateKey: ssh.keyFile, hostFingerprint: null }
        }
      }
    );
    assert.equal(await settled, 'resolved');
    await until(() => ssh.sessionsClosed === 1);
  });

  // tunnel-ssh tells that the SSH server could not open the forward only to the SSH session, and leaves the local
  // connection open: the driver waited its whole connectionTimeout (15 s), and failed with an error about a local
  // port that says nothing of the cause.
  test('a database that the SSH server cannot reach fails the process at once, and says which', async () => {
    const dbPort = await database();
    const ssh = await sshServer({ refuse: true });
    const {
      process: proc,
      state,
      settled
    } = run(
      { command: 'SELECT 1 AS one' },
      [{ viaTcp: true, recordsets: [[{ one: 1 }]] }],
      {},
      {
        config: {
          server: '127.0.0.1',
          port: dbPort,
          ssh: { host: '127.0.0.1', port: ssh.port, username: 'runner', privateKey: ssh.keyFile }
        }
      }
    );
    assert.equal(await within(settled, 2000), 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(
      String(proc.err_output),
      new RegExp(`127.0.0.1:${dbPort} could not be reached through the SSH server 127.0.0.1.*Channel open failure`)
    );
    assert.equal(ssh.forwards.length, 1);
    await until(() => ssh.sessionsClosed === 1);
  });

  test('an SSH session that is lost while the query runs fails the process', async () => {
    const dbPort = await database();
    const ssh = await sshServer();
    const {
      process: proc,
      state,
      settled,
      created
    } = run(
      { command: 'SELECT 1 AS one' },
      [{ viaTcp: true, hang: true }],
      {},
      {
        config: {
          server: '127.0.0.1',
          port: dbPort,
          ssh: { host: '127.0.0.1', port: ssh.port, username: 'runner', privateKey: ssh.keyFile }
        }
      }
    );
    await until(() => created.length === 1 && created[0].requests.length === 1);
    ssh.sockets[0].resetAndDestroy();
    assert.equal(await within(settled, 2000), 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(String(proc.err_output), /the SSH session with 127.0.0.1, the tunnel to the database/);
    // (its query is cancelled, and its pool closed)
    assert.equal(created[0].cancels, 1);
    await until(() => created[0].closes === 1);
  });

  test('an SSH session that is lost while the query runs fails the process (real mssql)', async () => {
    // (the database never answers the query)
    const server = await fakeTds(() => undefined);
    cleanups.push(() => server.close());
    const ssh = await sshServer();
    const {
      process: proc,
      state,
      settled
    } = run(
      { command: 'SELECT forever' },
      [],
      {},
      {
        fake: false,
        config: {
          server: '127.0.0.1',
          port: server.port,
          requestTimeout: 0,
          // (the fake server does not encrypt)
          options: { encrypt: false },
          ssh: { host: '127.0.0.1', port: ssh.port, username: 'runner', privateKey: ssh.keyFile }
        }
      }
    );
    await until(() => server.queries.length === 1);
    ssh.sockets[0].resetAndDestroy();
    assert.equal(await within(settled, 2000), 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(String(proc.err_output), new RegExp(`the tunnel to the database 127.0.0.1:${server.port}, failed`));
    await until(() => server.open === 0);
  });

  // Through the tunnel the driver connects to 127.0.0.1, and with `encrypt` it validated the certificate of the
  // database against that address: a certificate of the real host failed without trustServerCertificate.
  test('the certificate of the database is validated against its host name, not the local end of the tunnel', async () => {
    const ssh = await sshServer();
    const config = (server: string, options?: Record<string, unknown>) => ({
      config: {
        server,
        options: { encrypt: true, ...options },
        ssh: { host: '127.0.0.1', port: ssh.port, username: 'runner', privateKey: ssh.keyFile }
      }
    });
    const serverName = async (server: string, options?: Record<string, unknown>): Promise<unknown> => {
      const { settled, created } = run({ command: 'SELECT 1' }, [{ recordsets: [] }], {}, config(server, options));
      assert.equal(await settled, 'resolved');
      assert.equal(created[0].config.server, '127.0.0.1');
      return created[0].config.options?.serverName;
    };
    assert.equal(await serverName('db.mydomain.com'), 'db.mydomain.com');
    // (the one of the plan is kept)
    assert.equal(await serverName('db.mydomain.com', { serverName: 'sql.mydomain.com' }), 'sql.mydomain.com');
    // (an IP address is not a name that TLS can send: the certificate is validated against the tunnel's)
    assert.equal(await serverName('10.0.0.12'), undefined);

    // Without a tunnel the driver connects to the server itself, and nothing is set.
    const { settled, created } = run(
      { command: 'SELECT 1' },
      [{ recordsets: [] }],
      {},
      {
        config: { server: 'db.mydomain.com', options: { encrypt: true } }
      }
    );
    assert.equal(await settled, 'resolved');
    assert.equal(created[0].config.options?.serverName, undefined);
    await until(() => ssh.sessionsClosed === 3);
  });

  test('a private key that cannot be read fails the process before it connects', async () => {
    const {
      process: proc,
      settled,
      created
    } = run(
      { command: 'SELECT 1' },
      [{ recordsets: [] }],
      {},
      {
        config: { ssh: { host: '127.0.0.1', username: 'runner', privateKey: '/not/there/id_rsa' } }
      }
    );
    assert.equal(await settled, 'rejected');
    assert.match(String(proc.err_output), /ENOENT.*\/not\/there\/id_rsa/);
    assert.equal(created.length, 0);
  });

  test('ssh without the host of the SSH server fails the process before it connects', async () => {
    const {
      process: proc,
      settled,
      created
    } = run({ command: 'SELECT 1' }, [{ recordsets: [] }], {}, { config: { ssh: { username: 'runner' } } });
    assert.equal(await settled, 'rejected');
    assert.match(String(proc.err_output), /ssh needs the host/);
    assert.equal(created.length, 0);
  });

  test('an SSH server that cannot be reached fails the process', async () => {
    const port = await freePort();
    const {
      process: proc,
      settled,
      created
    } = run(
      { command: 'SELECT 1' },
      [{ recordsets: [] }],
      {},
      {
        config: { ssh: { host: '127.0.0.1', port: String(port), username: 'runner', password: 'x' } }
      }
    );
    assert.equal(await settled, 'rejected');
    assert.match(String(proc.err_output), /ECONNREFUSED/);
    assert.equal(created.length, 0);
  });
});

// With the real mssql (and tedious) against a fake SQL Server: what the fake pool cannot show, and what would change
// with a new version of mssql.
describe('with the client of mssql', () => {
  const users: Column[] = [
    { name: 'id', type: 'int' },
    { name: 'name', type: 'nvarchar' }
  ];
  const start = async (answer: Parameters<typeof fakeTds>[0]): Promise<FakeTds> => {
    const server = await fakeTds(answer);
    cleanups.push(() => server.close());
    return server;
  };
  const runWith = (server: FakeTds, exec: Record<string, unknown>) =>
    run(exec, [], {}, { fake: false, config: { ...unencrypted(server), requestTimeout: 0 } });
  // (the fake server does not encrypt: an unencrypted connection has to be asked for)
  const unencrypted = (server: FakeTds) => ({ server: '127.0.0.1', port: server.port, options: { encrypt: false } });

  test('a connection is encrypted by default: a server that cannot encrypt is refused', async () => {
    const server = await start(connection => connection.send([done(0, 0)]));
    const { process: proc, settled } = run(
      { command: 'SELECT 1' },
      [],
      {},
      { fake: false, config: { server: '127.0.0.1', port: server.port } }
    );
    assert.equal(await within(settled, 5000), 'rejected');
    assert.match(String(proc.err_output), /Server did not negotiate encryption/);
    assert.equal(server.queries.length, 0);
  });

  test('the rows of a query with inputs are the data of the process', async () => {
    const server = await start(connection =>
      connection.send([columns(users), row(users, [1, 'ana']), row(users, [2, null]), done(0, 2)])
    );
    const {
      process: proc,
      state,
      settled
    } = runWith(server, { command: 'SELECT id, name FROM users WHERE id > @id', inputs: { id: 0 } });
    assert.equal(await within(settled, 5000), 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
    assert.deepEqual(JSON.parse(String(proc.data_output)), [
      { id: 1, name: 'ana' },
      { id: 2, name: null }
    ]);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_COUNTROWS, 2);
    assert.equal(proc.extra_output?.PROCESS_EXEC_DB_FIRSTROW_NAME, 'ana');
    // (with inputs, the query is sent apart from its values: sp_executesql)
    assert.equal(server.queries.length, 1);
    assert.ok(server.queries[0].includes('SELECT id, name FROM users WHERE id > @id'));
    await until(() => server.open === 0);
  });

  test('an error of the server after some rows of an export fails the process once', async () => {
    const server = await start(connection =>
      connection.send([
        columns(users),
        row(users, [1, 'ana']),
        row(users, [2, 'luis']),
        errorToken('Arithmetic overflow error converting expression to data type int.', 8115),
        done(0x02)
      ])
    );
    const file = tmpFile('error-mid.csv');
    const {
      process: proc,
      state,
      settled
    } = runWith(server, { command: 'SELECT id, name FROM users', csvFileExport: file });
    assert.equal(await within(settled, 5000), 'rejected');
    await sleep(50);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(String(proc.err_output), /Arithmetic overflow error/);
    await until(() => server.open === 0);
  });

  test('a killed process cancels its query in the server and closes its connection', async () => {
    // (the server sends the columns, and then nothing until the query is cancelled)
    const server = await start(connection => connection.send([columns(users)], false));
    const { executor, state, settled } = runWith(server, { command: 'SELECT id, name FROM slow' });
    await until(() => server.queries.length === 1);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await within(settled, 2000), 'rejected');
    await until(() => server.open === 0);
    assert.equal(server.attentions, 1);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });
});

describe('the sample of runnerty add', () => {
  // This module and executor-mysql both had ./sql/test.sql, and wrote ./my_excel.xlsx, ./my_csv.csv and ./my_json.json:
  // the second one that was added kept the query of the first (the one of the other engine), and its sample wrote
  // over the files of the other.
  test('its files have the name of the module: the ones of another module are not theirs', () => {
    const scaffold = path.join(__dirname, '..', '..', 'scaffold');
    const plan = JSON.parse(fs.readFileSync(path.join(scaffold, 'plan.json'), 'utf8'));
    const files: string[] = [];
    for (const one of plan.chains[0].processes) {
      for (const key of ['command_file', 'xlsxFileExport', 'csvFileExport', 'fileExport']) {
        if (one.exec[key]) files.push(one.exec[key]);
      }
    }
    assert.equal(files.length, 4);
    for (const file of files) assert.match(path.basename(file), /^sqlserver_/, file);
    assert.deepEqual(fs.readdirSync(path.join(scaffold, 'assets', 'sql')), ['sqlserver_test.sql']);
    assert.ok(files.includes('./sql/sqlserver_test.sql'));
  });
});
