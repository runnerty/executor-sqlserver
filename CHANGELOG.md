# @runnerty/executor-sqlserver changelog

## 5.0.0 (unreleased)

Version for Runnerty 4. It is 5.0.0, and not 4.0.0, because 4.0.0 of this module was already published (for Runnerty 3, on `@runnerty/module-core` 3). With Runnerty 3, keep using 4.0.0.

- **`@runnerty/module-core` 4** (interpreter 4): the params of the process and the query are interpreted with `@runnerty/interpreter-core` 4. The expressions keep their meaning. As in 4.0.0, a value between single quotes is not replaced (`'@GV(NAME)'` stays as it is): write `@GVQ(NAME)` for a quoted value.
- **Written in TypeScript.** The package is compiled to CommonJS (`dist/`) and published with its declarations. It needs Runnerty 4 (Node.js 22.13 or later), which loads a module by the `main` of its package.
- More tests (`npm test`), without a server: queries, results, the three exports, the load of a CSV file, errors, kills, retries and the SSH tunnel.
- **Dependencies**: mssql 12.8 (was 9.1; with tedious 20, which needs Node.js 22), fast-csv 5.0.8 (was 4.3), tunnel-ssh 5.2 (was 5.1); exceljs 4.4 (was 4.3) is the latest. `JSONStream`, which is no longer maintained, is replaced by a few lines of the module that write the same file. `@types/mssql` is a dependency: the published declarations use the types of mssql.
- **schema.json**: `port`, `ssh.port` and `ssh.srcPort` can be numbers, as in the examples of the README (`"port": 1433` did not pass the validation); `connectionTimeout`, the name that the module reads, is in the schema (the schema had `connectTimeout`, which the module did not read: now both are read); and the params of `ssh` are checked (they were not).

### Bug fixes

- **A process with `retries` no longer hangs after its first failure.** The executor kept, between attempts, that the process had ended, and its pool and its tunnel: the retry ran the query but could never end the process, so the chain stayed running for ever. Every attempt has its own state now, and what a previous attempt does late does not end the next one.
- **Two processes at the same time use each one its own connection.** The executor used the global pool of mssql (`sql.connect`), which is one for all of Runnerty: a second process that started while another one was running used the pool of the first one, with its server, user and database, and the first one that ended closed it under the other one. Every execution opens and closes its own pool now.
- **A process ends once, and after its file is complete.** The XLSX export ended the process before writing the workbook to its file, and the CSV export before the file was flushed: a process that read the file next could find it incomplete. After an error, mssql still says that the query is done: that could end a failed process again.
- **The values of a query: `PROCESS_EXEC_DB_COUNTROWS` is the number of rows.** It was always `0` for a query whose rows are the data of the process (not for the exports). With several queries, `PROCESS_EXEC_DB_COUNTROWS_1`... are the rows of each one, as the README says.
- **A killed process (by its `timeout`, or stopped) cancels its query and releases its connection.** It went on until the query ended, and then ended the process a second time.
- **A `command_file` that cannot be written can be read.** The executor asked for permission to write the SQL file before reading it.
- **What can fail without a server fails before a connection is opened**: no query, a `command_file`, a `localInFile` or an SSH private key that cannot be read, or the folder of an export that does not exist. The process failed, but the executor went on and opened a pool (or the query had already started).
- **What comes from outside the plan is not evaluated inside an inline `command`.** The query of a `command` was interpreted twice: the second time, what the first one had put in it as data (a row of another process, an output, a value given when the chain is started) was read as part of the query, so a value like `1 /* @ENV(SECRET) */` or `@GV(OTHER_VALUE)` was evaluated. The query is interpreted once now, as it is written in the plan (or in the config of the executor), like the one of a `command_file`. The same happened to `tableName`, which is used as the plan gives it.
- **`args` reach an inline `command`.** They were only read by the query of a `command_file`: in a `command`, `@GV(NAME)` of an arg gave nothing, and the value of the process with the same name was used instead of the arg. An arg whose function fails without a value (`@NUMBER(@GV(ID))`) still needs a `command_file`: the params of a process are interpreted before its args are known.
- **The values of `args` are data.** An arg that takes its value from data (`"args": { "NAME": "@GV(PROCESS_EXEC_DB_FIRSTROW_NAME)" }`) was interpreted again inside the query.
