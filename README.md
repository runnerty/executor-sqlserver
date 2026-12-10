<p align="center">
  <a href="http://runnerty.io">
    <img height="257" src="https://runnerty.io/assets/header/logo-stroked.png">
  </a>
  <p align="center">Smart Processes Management</p>
</p>

[![NPM version][npm-image]][npm-url] [![Downloads][downloads-image]][npm-url] [![Dependency Status][david-badge]][david-badge-url]
<a href="#badge">
<img alt="code style: prettier" src="https://img.shields.io/badge/code_style-prettier-ff69b4.svg">
</a>

# Microsoft SQL Server executor for [Runnerty]:

### Installation:

Through NPM. While Runnerty 4 is a prerelease, the version of the module for it is published with the tag `next`:

```bash
npm i @runnerty/executor-sqlserver@next
```

Version 5 of this module is for Runnerty 4 (Node.js 24.15.0 or later). With Runnerty 3, install version 4: `npm i @runnerty/executor-sqlserver@4`.

You can also add modules to your project with the CLI of [runnerty] 4:

```bash
npx runnerty@next add @runnerty/executor-sqlserver@next
```

This command installs the module in your project, adds example configuration in your [config.json] and creates an example plan of use.

If you have installed [runnerty] globally (`npm i -g runnerty@next`) you can include the module with this command:

```bash
runnerty add @runnerty/executor-sqlserver@next
```

### Configuration:

Add in [config.json]:

```json
{
  "id": "sqlserver_default",
  "type": "@runnerty-executor-sqlserver",
  "user": "sa",
  "password": "yourStrong(!)Password",
  "database": "master",
  "server": "localhost",
  "port": 1433
}
```

```json
{
  "id": "sqlserver_default",
  "type": "@runnerty-executor-sqlserver",
  "user": "sa",
  "password": "yourStrong(!)Password",
  "database": "master",
  "server": "localhost",
  "port": 1433,
  "options": {
    "useUTC": true
  }
}
```

#### Configuration params:

| Parameter              | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| :--------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| user                   | The sqlserver user to authenticate as.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| password               | The password of that sqlserver user.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| database               | Name of the database to use for this connection. (Optional)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| server                 | The hostname of the database you are connecting to.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| port                   | The port number to connect to. (Default: 1433)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| domain                 | Once you set domain, driver will connect to SQL Server using domain login.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| connectionTimeout      | Connection timeout in ms (default: 15000). `connectTimeout` is read too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| requestTimeout         | Milliseconds that the driver waits for the first answer of the server to a query (default: 15000; `0`: no limit). It is not the time of the whole query: it stops counting when the first data of the answer arrive (its first rows, for example), and a query that then keeps sending rows is not limited by it. To limit the whole process, give it a `timeout` in the plan.                                                                                                                                                                                                                                     |
| pool.max               | The maximum number of connections there can be in the pool (default: 10).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| pool.min               | The minimum of connections there can be in the pool (default: 0).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| pool.idleTimeoutMillis | The Number of milliseconds before closing an unused connection (default: 60000).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ssh.host               | Hostname or IP address of the ssh server. With `ssh`, the connection to the database goes through an SSH tunnel to this server.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ssh.port               | Port number of the ssh server. (Default: 22)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ssh.username           | Username for authentication on the ssh server.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ssh.password           | Password for password-based user authentication on the ssh server.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ssh.privateKey         | Path of the file of a private key for either key-based or hostbased user authentication (OpenSSH format).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ssh.passphrase         | For an encrypted private key, this is the passphrase used to decrypt it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ssh.hostFingerprint    | The SHA256 fingerprint of the host key of the ssh server, as OpenSSH prints it (`SHA256:...`), or a list of them. The tunnel is only opened to a server with that key. **Without it the key of the server is not verified.** A value that is empty (an `@GV` without a value) fails the process before the tunnel is opened: it does not turn the verification off.                                                                                                                                                                                                                                                |
| ssh.srcHost            | Local address where the tunnel listens. (Default: 127.0.0.1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ssh.srcPort            | Local port where the tunnel listens. (Default: a free port, a different one for each process)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| options                | The options of the driver ([tedious](https://tediousjs.github.io/tedious/api-connection.html)). The executor sets `encrypt: true`, `enableArithAbort: true` and `appName: "Runnerty"` unless they are given here. The connection is encrypted (TLS, with the post-quantum key exchange `X25519MLKEM768` when the server supports it) and the certificate of the server is validated: for a certificate that is not signed by a known authority set `"trustServerCertificate": true`, and only for a server that cannot encrypt, `"encrypt": false` (the queries and their results then travel without encryption). |

#### SSH tunnel:

With `ssh`, each process opens its own tunnel: a local port that the SSH server forwards to `server`:`port`, which are then the address and the port of the database as the SSH server sees them. The tunnel is closed when the process ends.

```json
{
  "id": "sqlserver_default",
  "type": "@runnerty-executor-sqlserver",
  "user": "sa",
  "password": "yourStrong(!)Password",
  "server": "10.0.0.12",
  "port": 1433,
  "ssh": {
    "host": "bastion.mydomain.com",
    "username": "runnerty",
    "privateKey": "/etc/runnerty/keys/id_ed25519",
    "hostFingerprint": "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfG"
  }
}
```

- **Set `ssh.hostFingerprint`.** Without it the executor does not verify which server answers at `ssh.host`: whoever can take its place in the network receives the connection to the database (and the password of `ssh.password`). The fingerprint is the one that `ssh` shows the first time it connects, or `ssh-keyscan -t ed25519 bastion.mydomain.com | ssh-keygen -lf -`. A server has a key for each algorithm: if the one that it presents is another one, the error of the process says which fingerprint it has.
- Do not set `ssh.srcPort` unless you need a fixed port: two processes at the same time cannot listen on the same one.
- With `"encrypt": true`, the certificate of the database is validated against `server` (not against the local end of the tunnel, which is where the driver connects): the executor sets `options.serverName` to it when the plan does not. When `server` is an IP address it cannot be sent as a TLS server name: set `options.serverName` to the name of the certificate (or `"trustServerCertificate": true`).
- When the SSH server cannot open the connection to `server`:`port` (the database cannot be reached from it, or it does not allow forwarding), the process fails at once with `the database <server>:<port> could not be reached through the SSH server <ssh.host>`. When the SSH session is lost while the query runs, the process fails too.

### Plan sample:

Add in [plan.json]:

```json
{
  "id": "sqlserver_default",
  "command_file": "/etc/runnerty/sql/test.sql"
}
```

```json
{
  "id": "sqlserver_default",
  "command": "SELECT GETDATE()"
}
```

#### Plan params:

| Parameter                                 | Description                                                                                                                    |
| :---------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------- |
| command                                   | The query (a batch: it can have several statements).                                                                           |
| command_file                              | The path of a file with the query, instead of `command`.                                                                       |
| inputs                                    | The parameters of the query, by their name: the values of its `@name`. See [Values in a query](#values-in-a-query). (Optional) |
| args                                      | Values that the expressions of the query can read with `@GV`. See [Values in a query](#values-in-a-query). (Optional)          |
| xlsxFileExport, csvFileExport, fileExport | The file where the rows are written. See [Generation of files](#generation-of-files). (Optional)                               |
| localInFile, tableName                    | A CSV file to load into a table, instead of a query. See [Loading files](#loading-files).                                      |

### Values in a query:

A query can receive values in two ways. They are not equally safe when the value comes from outside the plan: a row or an output of another process, an item of an iteration, a value given when the chain is started (`--custom_values`, the API).

#### `inputs`: the parameters of the query

The query names its parameters (`@name`) and `inputs` gives their values. They are not part of the text of the query: the server receives them apart, as values, whatever they contain. **This is the way to give a query a value that comes from outside the plan.**

```json
{
  "id": "sqlserver_default",
  "command": "SELECT * FROM users WHERE name = @name AND id > @id",
  "inputs": { "name": "@GV(PROCESS_EXEC_DB_FIRSTROW_NAME)", "id": 100 }
}
```

- The type of a parameter is the one of its value: a text is an `nvarchar`, an integer an `int` (a `bigint` if it does not fit), another number a `float`, `true`/`false` a `bit`, and `null` a `NULL`. A list or an object is sent as its JSON text.
- A parameter is a value: it cannot be the name of a table or of a column, nor a list for an `IN (...)`.
- The name of a parameter has letters, numbers and `_`. Do not give it the name of a function of the interpreter followed by a parenthesis (`@NUMBER(`), which would be read as that function.
- `inputs` are not used by a load (`localInFile`).

#### `@GV`, `@GVQ` and `args`: text replaced in the query

The expressions of the interpreter are replaced in the text of the query, once, before it is sent: `@GV(NAME)` writes the value as it is and `@GVQ(NAME)` writes it between single quotes. `args` are more values for these expressions, besides the ones of the process, for a `command` and for a `command_file`:

```json
{
  "id": "sqlserver_default",
  "command_file": "./sql/report.sql",
  "args": { "YEAR": "@GETDATE('YYYY')", "TABLE": "dbo.sales" }
}
```

```sql
SELECT * FROM @GV(TABLE) WHERE year = @GV(YEAR)
```

- A value between single quotes is not replaced (`'@GV(NAME)'` stays as it is): write `@GVQ(NAME)`.
- What comes from outside the plan is data: the expressions that it contains are not evaluated (`@ENV(SECRET)` inside a row reaches the query as that text).
- **Neither `@GV` nor `@GVQ` escape the value.** `@GVQ` only puts the quotes: a value with a quote in it ends the text and the rest is read as SQL (`o'brien' OR '1'='1`). Use them for what the plan itself decides (a date, the name of a table, a number that it computes), and `inputs` for the rest.
- The interpreter has no function that escapes a text for SQL Server: `@GVESCAPE` and `@ESCAPE` put a backslash before a quote, which SQL Server does not read as an escape (it doubles the quote). There is no safe way to write a value from outside in the text of the query.
- `runnerty validate` warns of a value from outside the plan written in the query (an output, a row, a result, a value that a process shares from data, a custom value that the API can give), also in a `command_file` and through `args`, with the line of the file. See [what it checks](https://docs.runnerty.io/validate-and-inspect/#what-it-checks).

### Generation of files:

The saved can be indicated in the file of the results obtained from a query in csv, xlsx and json format. These files will be generated with streams.
You only have to indicate the corresponding property in the parameters:

- A process writes one file: with more than one of these properties, `fileExport` is the one that is used, then `xlsxFileExport`, then `csvFileExport`.
- The folder of the file must exist: if not, the process fails before it connects.
- The file is written to a temporary file next to it (`<file>.<random>.tmp`), which takes its place when it is complete, with the permissions, owner and group of the file it replaces (a file of another user, whom Runnerty cannot give a file to, or a file with other names, hard links, is written over instead when the file is complete, which keeps them, and every name of the file gets the new content). Writing over a file is not whole or nothing: it starts only when the file system has the space the file needs to grow (if not, the process fails with `ENOSPC` and the file is left as it was), and when it fails or the process ends in the middle, the file is left with the start of the new content and, after it, the rest of the old one (it is not emptied first, nor cut to its new size until the copy ends: it is as long as the old file at least, and it can look complete), and the complete file is left in the temporary file, which the error names. A kill does not stop a copy that has started: the process ends when the copy has ended, with the file complete, or with the error of the copy, which names the temporary file, in the error of the kill. When the executor runs isolated (`general.executorIsolation`), Runnerty waits for that only as long as its `cancelGrace` (2 s by default) and then kills the process of the executor: a copy that lasts longer is stopped in the middle, which leaves the file like that (part new, part old), and the process ends with `EXECUTOR_OUTCOME_UNKNOWN`, an error that names no file. Then the warning that the kill writes in the log when it starts to wait (`... is being written: if it does not end, the complete file is <file>.<random>.tmp`) names it; raise `executorIsolation.cancelGrace` for files that take long to copy. The process ends when the file is complete. If the query fails, the file cannot be written or the process is killed, the temporary file is removed and the file that was there (the last good export) is left as it was; what a killed attempt was writing is stopped, so it never writes in the file of its retry. The file is written in place when the path is not a regular file (a pipe, a device, `/dev/stdout`, a link that points to nothing) or the temporary file cannot be created (a folder that cannot be written, with a file that can): then an export that does not end well removes only a file that it created, and leaves one that was there.

#### XLSX

XLSX Format

| Parameter      | Description                   |
| :------------- | :---------------------------- |
| xlsxFileExport | Path of xlsx file export.     |
| xlsxAuthorName | Author file name. (Optional)  |
| xlsxSheetName  | Name of the sheet. (Optional) |

Sample:

```json
{
  "id": "sqlserver_default",
  "command": "SELECT * FROM USERS",
  "xlsxFileExport": "./my_output.xlsx",
  "xlsxAuthorName": "Runnerty",
  "xlsxSheetName": "MySheetSample"
}
```

#### CSV

CSV Format

| Parameter                         | Description                                                                                                                                                                             |
| :-------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| csvFileExport                     | Path of csv file export.                                                                                                                                                                |
| csvOptions/headers                | Type: boolean/string[]. The headers will be auto detected from the first row or you can to provide headers array: ['h1name','h2name',...].                                              |
| csvOptions/delimiter              | Alternate delimiter. (Default: ',')                                                                                                                                                     |
| csvOptions/quote                  | Alternate quote. (Default: '"')                                                                                                                                                         |
| csvOptions/alwaysWriteHeaders     | Set to true if you always want headers written, even if no rows are written. (Default: false)                                                                                           |
| csvOptions/rowDelimiter           | Specify an alternate row delimiter (i.e \r\n). (Default: '\n')                                                                                                                          |
| csvOptions/quoteHeaders           | If true then all headers will be quoted. (Default: quoteColumns value)                                                                                                                  |
| csvOptions/quoteColumns           | If true then columns and headers will be quoted (unless quoteHeaders is specified). (Default: false). More info [here.](https://c2fo.io/fast-csv/docs/formatting/options/#quotecolumns) |
| csvOptions/escape                 | Alternate escaping value. (Default: '"')                                                                                                                                                |
| csvOptions/includeEndRowDelimiter | Set to true to include a row delimiter at the end of the csv. (Default: false)                                                                                                          |
| csvOptions/writeBOM               | Set to true if you want the first character written to the stream to be a utf-8 BOM character. (Default: false)                                                                         |

Sample:

```json
{
  "id": "sqlserver_default",
  "command": "SELECT * FROM USERS",
  "csvFileExport": "@GV(WORK_DIR)/users.csv",
  "csvOptions": {
    "delimiter": ";",
    "quote": "\""
  }
}
```

#### JSON

JSON Format

Sample:

```json
{
  "id": "sqlserver_sample",
  "command": "SELECT * FROM USERS",
  "fileExport": "@GV(WORK_DIR)/users.json"
}
```

### Loading files:

For file upload you must indicate the path of the csv file to be loaded in the `localInFile` parameter and the name of the table to load the data into in the `tableName` parameter. The file is read with `csvOptions` (it has a header by default), and its columns go to the columns of the table in their order, not by their name. A value `NULL` (in any case) is loaded as `NULL`. `tableName` is written in a query as it is: do not take it from outside the plan. For example:

```json
{
  "id": "sqlserver_default",
  "localInFile": "/sample.csv",
  "tableName": "dbo.TABLE_NAME"
}
```

### Output (Process values):

#### Standard

- `PROCESS_EXEC_ERR_OUTPUT`: Error output message.
- `PROCESS_EXEC_COMMAND_EXECUTED`: The query that was run, with its expressions replaced (`BULK INSERT` for a load).

#### Query output

- `PROCESS_EXEC_DATA_OUTPUT`: sqlserver query output data: the rows of the first query, as JSON.
- `PROCESS_EXEC_DATA_OUTPUT_1`, `PROCESS_EXEC_DATA_OUTPUT_2`...: the rows of the second query, of the third one...
- `PROCESS_EXEC_DB_COUNTROWS`: sqlserver query count rows.
- `PROCESS_EXEC_DB_FIRSTROW`: sqlserver query first row data.
- `PROCESS_EXEC_DB_FIRSTROW_[FIELD_NAME]`: sqlserver first row field data.

If the process executes more than one query, it will be able to access its first row indicating its number in order, starting at zero. The first query corresponds to `PROCESS_EXEC_DB_FIRSTROW`, the next to `PROCESS_EXEC_DB_FIRSTROW_1` and so on.
The same is true for the rest of the values.

With an export to a file, the rows are not the data of the process (`PROCESS_EXEC_DATA_OUTPUT` is empty): `PROCESS_EXEC_DB_COUNTROWS` and `PROCESS_EXEC_DB_FIRSTROW` are the ones of the file.

#### Operation output

- `PROCESS_EXEC_DB_AFFECTEDROWS`: sqlserver affected rows count.

If the process executes more than one operation, it will be able to access its first row indicating its number in order, starting at zero. The first operation corresponds to `PROCESS_EXEC_DB_AFFECTEDROWS`, the next to `PROCESS_EXEC_DB_AFFECTEDROWS_1` and so on.

[runnerty]: http://www.runnerty.io
[downloads-image]: https://img.shields.io/npm/dm/@runnerty/executor-sqlserver.svg
[npm-url]: https://www.npmjs.com/package/@runnerty/executor-sqlserver
[npm-image]: https://img.shields.io/npm/v/@runnerty/executor-sqlserver.svg
[david-badge]: https://david-dm.org/runnerty/executor-sqlserver.svg
[david-badge-url]: https://david-dm.org/runnerty/executor-sqlserver
[config.json]: https://docs.runnerty.io/config/
[plan.json]: https://docs.runnerty.io/plan/
