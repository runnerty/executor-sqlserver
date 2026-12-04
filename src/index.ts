/* eslint-disable @typescript-eslint/no-explicit-any --
   The rows of a query, and the options of mssql, exceljs and fast-csv that the plan gives as they are. */
import sql = require('mssql');
import tunnelSsh = require('tunnel-ssh');
import Excel = require('exceljs');
import csv = require('fast-csv');
import fs = require('fs');
import path = require('path');
import { Transform } from 'stream';
import type { Server } from 'net';
import { Executor, LITERAL_VALUES } from '@runnerty/module-core';
import type { EndOptions } from '@runnerty/module-core';

const fsp = fs.promises;

/** The params of a process and the config of the executor (see schema.json), interpreted. */
interface SqlServerParams {
  /** The query, or the file that has it. */
  command?: string;
  command_file?: string;
  /** Values that the query can read, besides the ones of the process. */
  args?: Record<string, unknown>;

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
  /** Milliseconds that a query can last (15000 by default, 0 for no limit). */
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
  tunnel?: Server;
  request?: sql.Request;
}

const newAttempt = (): Attempt => ({ ended: false, endOptions: { end: 'end' } });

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

    const privateKey = params.ssh?.privateKey ? await fsp.readFile(params.ssh.privateKey) : undefined;

    const defaultOptions = {
      encrypt: false,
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
      const srcHost = params.ssh.srcHost || '127.0.0.1';
      const srcPort = Number(params.ssh.srcPort) || (connectionConfig.port as number);

      const [tunnel] = await tunnelSsh.createTunnel(
        { autoClose: false, reconnectOnError: false },
        { host: srcHost, port: srcPort },
        {
          host: params.ssh.host,
          port: Number(params.ssh.port) || 22,
          username: params.ssh.username,
          password: params.ssh.password,
          privateKey,
          passphrase: params.ssh.passphrase
        },
        {
          srcAddr: srcHost,
          srcPort: srcPort,
          dstAddr: connectionConfig.server,
          dstPort: connectionConfig.port as number
        }
      );
      attempt.tunnel = tunnel;
      // (killed while the tunnel was opened: it is closed, and nothing else is done)
      if (attempt.ended) return this._release(attempt);

      // Overwrites the database configuration to use SSH tunneling
      connectionConfig.server = srcHost;
      connectionConfig.port = srcPort;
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

    if (params.localInFile) {
      await this.csvToBulkInsert(request, params, attempt);
    } else if (params.fileExport) {
      return await this.executeJSONFileExport(request, query, params.fileExport);
    } else if (params.xlsxFileExport) {
      return await this.queryToXLSX(request, query, params);
    } else if (params.csvFileExport) {
      return await this.queryToCSV(request, query, params.csvFileExport, params.csvOptions);
    } else {
      await this.executeQuery(request, query, attempt);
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
   * Runs a query whose rows go, as they arrive, to a stream that writes a file. It ends when the file is
   * complete, and fails with the first error of the query, of the rows' stream or of the file.
   */
  streamToFile(request: sql.Request, query: string, rows: NodeJS.ReadWriteStream, file: string): Promise<Exported> {
    const exported: Exported = { firstRow: {}, rowCounter: 0 };
    const fileStreamWriter = fs.createWriteStream(file);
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
      fileStreamWriter.on('error', fail);
      fileStreamWriter.on('finish', () => resolve(exported));
      request.pipe(rows);
      rows.pipe(fileStreamWriter);
      // (in stream mode its errors are emitted, and the promise is resolved)
      request.query(query).catch(fail);
    });
  }

  // Query to JSON file:
  async executeJSONFileExport(request: sql.Request, query: string, file: string): Promise<Exported> {
    return this.streamToFile(request, query, jsonArrayStream(), file);
  }

  // Query to CSV:
  async queryToCSV(request: sql.Request, query: string, file: string, csvOptions: any): Promise<Exported> {
    return this.streamToFile(request, query, csv.format(csvOptions), file);
  }

  // Query to XLSX:
  async queryToXLSX(request: sql.Request, query: string, params: SqlServerParams): Promise<Exported> {
    const fileStreamWriter = fs.createWriteStream(params.xlsxFileExport as string);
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
        request.on('error', reject);
        request.on('row', row => {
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
      // The process ends when the workbook is in the file:
      await workbook.commit();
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
      try {
        attempt.request?.cancel();
      } catch {
        // (a request that is not running)
      }
      this._release(attempt);
    }
    return super.kill(params, reason, options);
  }

  /** Ends the attempt with an error, once: the next errors of the same attempt are not its end. */
  error(err: unknown, attempt = this.attemptState): void {
    if (attempt.ended) return;
    attempt.ended = true;
    this._release(attempt);
    attempt.endOptions.end = 'error';
    attempt.endOptions.messageLog = `execute-sqlserver: ${err}`;
    attempt.endOptions.err_output = `execute-sqlserver: ${err}`;
    this.end(attempt.endOptions);
  }

  _end(attempt = this.attemptState): void {
    if (attempt.ended) return;
    attempt.ended = true;
    this._release(attempt);
    this.end(attempt.endOptions);
  }

  /** Closes the pool and the tunnel of an attempt (once). */
  _release(attempt: Attempt): void {
    const { pool, connecting, tunnel } = attempt;
    attempt.pool = attempt.connecting = attempt.tunnel = undefined;
    if (pool) {
      // (a pool that is connecting cannot be closed: it is closed when it has connected; one that could not
      // connect has nothing to close)
      (connecting ?? Promise.resolve())
        .then(
          () => pool.close(),
          () => undefined
        )
        .catch(err => this.logger.log('warn', `execute-sqlserver: closing the connection: ${err}`));
    }
    // (it stops listening at once; the connections of the pool through it end when the pool closes them)
    tunnel?.close();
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
