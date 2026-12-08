// The tests of replace-file.ts. The same file is in executor-mysql, executor-sqlserver, executor-http,
// executor-s3, executor-ftp and executor-json2csv: keep them identical.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commitFile, discardFile, replacedFile, writtenFlags, writtenPath } from '../src/replace-file';

const posix = process.platform !== 'win32';
const isWritable = (dir: string): boolean => {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};
const dirs: string[] = [];
const tmpDir = (): string => {
  // (its real path: the one that replacedFile gives, os.tmpdir() is a link in macOS)
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-replace-file-')));
  dirs.push(dir);
  return dir;
};
const chown = fs.promises.chown;
const open = fs.promises.open;
const rename = fs.promises.rename;
const statfs = fs.promises.statfs;
const getuid = process.getuid;

afterEach(() => {
  fs.promises.chown = chown;
  fs.promises.open = open;
  fs.promises.rename = rename;
  fs.promises.statfs = statfs;
  process.getuid = getuid;
  for (const dir of dirs.splice(0)) {
    fs.chmodSync(dir, 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// As for a file of another user: the owner of the temporary file cannot be given, its group can.
const asAnotherUser = (file: string): [number, number][] => {
  const asked: [number, number][] = [];
  const owner = fs.statSync(file).uid;
  process.getuid = () => owner + 1;
  fs.promises.chown = (async (target: fs.PathLike, uid: number, gid: number) => {
    asked.push([uid, gid]);
    if (uid !== -1) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    return chown(target, uid, gid);
  }) as typeof fs.promises.chown;
  return asked;
};

// The writes of the file are made by `write` (with the write of the handle, and its arguments).
type Write = (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesWritten: number }>;
const writesOf = (file: string, write: (original: Write, ...args: Parameters<Write>) => ReturnType<Write>): void => {
  fs.promises.open = (async (target: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
    const handle = await open(target, flags, mode);
    if (target === file) {
      const original = handle.write.bind(handle) as unknown as Write;
      (handle as any).write = (...args: Parameters<Write>) => write(original, ...args);
    }
    return handle;
  }) as typeof fs.promises.open;
};

describe('replace-file', () => {
  test('a file is replaced when it is complete, with its permissions', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'out.csv');
    fs.writeFileSync(file, 'old');
    fs.chmodSync(file, 0o640);
    const output = await replacedFile(file);
    assert.equal(output.inPlace, false);
    assert.equal(writtenFlags(output), 'r+');
    fs.writeFileSync(writtenPath(output), 'new', { flag: writtenFlags(output) });
    assert.equal(fs.readFileSync(file, 'utf8'), 'old');
    await commitFile(output);
    assert.equal(fs.readFileSync(file, 'utf8'), 'new');
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    assert.deepEqual(fs.readdirSync(dir), ['out.csv']);
  });

  // When the file is of another user, the owner of the temporary file cannot be changed (only root can): the file
  // took the owner and the group of the user of Runnerty, and the other user could not read it any more.
  test('a file whose owner cannot be kept is written over: same file, owner, group and permissions', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'shared.csv');
    fs.writeFileSync(file, 'old rows, longer than the new ones');
    fs.chmodSync(file, 0o660);
    const before = fs.statSync(file);
    const asked = asAnotherUser(file);
    const output = await replacedFile(file);
    assert.equal(output.overwrite, true);
    assert.deepEqual(asked, [
      [before.uid, before.gid],
      [-1, before.gid]
    ]);
    fs.writeFileSync(writtenPath(output), 'new', { flag: writtenFlags(output) });
    await commitFile(output);
    const after = fs.statSync(file);
    assert.equal(fs.readFileSync(file, 'utf8'), 'new');
    assert.equal(after.ino, before.ino);
    assert.deepEqual([after.uid, after.gid, after.mode & 0o777], [before.uid, before.gid, 0o660]);
    assert.deepEqual(fs.readdirSync(dir), ['shared.csv']);
  });

  test('a file whose owner cannot be kept, and that the user cannot write, is replaced', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'theirs.csv');
    fs.writeFileSync(file, 'old');
    const before = fs.statSync(file);
    // (as for a file of another user that only its owner can write, in a folder that the user can)
    asAnotherUser(file);
    fs.promises.open = (async (target: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
      if (target === file) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return open(target, flags, mode);
    }) as typeof fs.promises.open;
    const output = await replacedFile(file);
    fs.writeFileSync(writtenPath(output), 'new', { flag: writtenFlags(output) });
    await commitFile(output);
    assert.equal(fs.readFileSync(file, 'utf8'), 'new');
    assert.notEqual(fs.statSync(file).ino, before.ino);
    assert.deepEqual(fs.readdirSync(dir), ['theirs.csv']);
  });

  test('a link is followed: the file it points to is replaced, and the link stays', { skip: !posix }, async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'real.csv'), 'old');
    fs.symlinkSync(path.join(dir, 'real.csv'), path.join(dir, 'link.csv'));
    const output = await replacedFile(path.join(dir, 'link.csv'));
    fs.writeFileSync(writtenPath(output), 'new', { flag: writtenFlags(output) });
    await commitFile(output);
    assert.equal(fs.lstatSync(path.join(dir, 'link.csv')).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(dir, 'real.csv'), 'utf8'), 'new');
  });

  // A link that cannot be followed was replaced by a regular file: also /dev/stdout in Linux, when it is a pipe.
  test(
    'a link that points to nothing is written in place: it stays a link, and its file is created',
    {
      skip: !posix
    },
    async () => {
      const dir = tmpDir();
      fs.mkdirSync(path.join(dir, 'real'));
      const link = path.join(dir, 'export.csv');
      fs.symlinkSync(path.join(dir, 'real', 'export.csv'), link);
      const output = await replacedFile(link);
      assert.deepEqual([output.inPlace, output.temporary, output.created], [true, undefined, true]);
      assert.equal(writtenFlags(output), 'w');
      fs.writeFileSync(writtenPath(output), 'rows', { flag: writtenFlags(output) });
      await commitFile(output);
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(path.join(dir, 'real', 'export.csv'), 'utf8'), 'rows');
      assert.deepEqual(fs.readdirSync(dir).sort(), ['export.csv', 'real']);
    }
  );

  test(
    'a link that points to nothing: what a failed write created is removed, the link is left',
    {
      skip: !posix
    },
    async () => {
      const dir = tmpDir();
      fs.mkdirSync(path.join(dir, 'real'));
      const link = path.join(dir, 'export.csv');
      fs.symlinkSync(path.join(dir, 'real', 'export.csv'), link);
      const output = await replacedFile(link);
      fs.writeFileSync(writtenPath(output), 'half', { flag: writtenFlags(output) });
      assert.equal(discardFile(output), undefined);
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
      assert.deepEqual(fs.readdirSync(path.join(dir, 'real')), []);
    }
  );

  test('a pipe is written in place, and a write that fails does not remove it', { skip: !posix }, async () => {
    const dir = tmpDir();
    const fifo = path.join(dir, 'export.pipe');
    execFileSync('mkfifo', [fifo]);
    const output = await replacedFile(fifo);
    assert.deepEqual([output.inPlace, output.temporary, !!output.created], [true, undefined, false]);
    assert.equal(discardFile(output), undefined);
    assert.equal(fs.statSync(fifo).isFIFO(), true);
  });

  test('a device is written in place, and a write that fails does not remove it', { skip: !posix }, async () => {
    const output = await replacedFile('/dev/null');
    assert.deepEqual([output.inPlace, output.temporary, !!output.created], [true, undefined, false]);
    assert.equal(discardFile(output), undefined);
    assert.equal(fs.statSync('/dev/null').isCharacterDevice(), true);
  });

  // In Linux, /dev/stdout of a process whose output goes to a file resolves to that file: it was replaced, and
  // what the process wrote after that went to a file that was not there any more.
  test('/dev/stdout, and a link to it, are written in place, whatever they resolve to', { skip: !posix }, async () => {
    const dir = tmpDir();
    fs.symlinkSync('/dev/stdout', path.join(dir, 'out.csv'));
    for (const target of ['/dev/stdout', '/dev/fd/1', path.join(dir, 'out.csv')]) {
      const output = await replacedFile(target);
      assert.deepEqual([output.inPlace, output.temporary, !!output.created], [true, undefined, false], target);
      assert.equal(writtenPath(output), target);
    }
    assert.deepEqual(fs.readdirSync(dir), ['out.csv']);
  });

  test(
    'in a folder that cannot be written: in place, and a failed write does not remove the file',
    {
      skip: !posix
    },
    async t => {
      if (process.getuid?.() === 0) return t.skip('root writes any folder');
      const dir = tmpDir();
      const file = path.join(dir, 'report.json');
      fs.writeFileSync(file, 'last good');
      fs.chmodSync(dir, 0o555);
      const output = await replacedFile(file);
      assert.deepEqual([output.inPlace, output.temporary, !!output.created], [true, undefined, false]);
      fs.writeFileSync(writtenPath(output), 'half', { flag: writtenFlags(output) });
      // (the folder does not let it be removed: nothing is tried, and nothing fails)
      assert.equal(discardFile(output), undefined);
      assert.equal(fs.readFileSync(file, 'utf8'), 'half');
    }
  );

  test('a name too long for the temporary file is written in place', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'x'.repeat(245) + '.csv');
    const output = await replacedFile(file);
    assert.deepEqual([output.inPlace, output.created], [true, true]);
    fs.writeFileSync(writtenPath(output), 'rows', { flag: writtenFlags(output) });
    assert.equal(fs.readFileSync(file, 'utf8'), 'rows');
    // (a write that fails removes the file that it created)
    discardFile(output);
    assert.equal(fs.existsSync(file), false);
  });

  test('discardFile removes the temporary file at once, and the file that was there stays', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'out.csv');
    fs.writeFileSync(file, 'old');
    const output = await replacedFile(file);
    const temporary = writtenPath(output);
    const flags = writtenFlags(output);
    fs.writeFileSync(temporary, 'half', { flag: flags });
    discardFile(output);
    assert.deepEqual(fs.readdirSync(dir), ['out.csv']);
    assert.equal(fs.readFileSync(file, 'utf8'), 'old');
    // (a stream of the write that opens it after that, with its flags, does not create it again)
    assert.throws(() => fs.writeFileSync(temporary, 'late', { flag: flags }), { code: 'ENOENT' });
    assert.deepEqual(fs.readdirSync(dir), ['out.csv']);
    await commitFile(output);
    assert.equal(fs.readFileSync(file, 'utf8'), 'old');
  });

  // Any chown that failed (a file system without owners, a group that the user is not in) wrote the file over,
  // which is not whole or nothing, also when the file was of the user of Runnerty.
  test('a file of the user whose owner cannot be given is replaced, not written over', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'mine.csv');
    fs.writeFileSync(file, 'old');
    const before = fs.statSync(file);
    fs.promises.chown = (async () => {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    }) as typeof fs.promises.chown;
    const output = await replacedFile(file);
    assert.equal(!!output.overwrite, false);
    fs.writeFileSync(writtenPath(output), 'new', { flag: writtenFlags(output) });
    await commitFile(output);
    assert.equal(fs.readFileSync(file, 'utf8'), 'new');
    assert.notEqual(fs.statSync(file).ino, before.ino);
    assert.deepEqual(fs.readdirSync(dir), ['mine.csv']);
  });

  // A write that wrote only a part of a chunk went on with the next one: the file was cut, and nothing failed.
  test('written over: a write that writes only a part is written again until it is complete', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'shared.csv');
    fs.writeFileSync(file, 'o'.repeat(5000));
    const before = fs.statSync(file);
    asAnotherUser(file);
    const output = await replacedFile(file);
    const content = Buffer.from(Array.from({ length: 3000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join(''));
    fs.writeFileSync(writtenPath(output), content, { flag: writtenFlags(output) });
    writesOf(file, (write, buffer, offset, length, position) => write(buffer, offset, Math.min(length, 7), position));
    await commitFile(output);
    assert.deepEqual(fs.readFileSync(file), content);
    assert.equal(fs.statSync(file).ino, before.ino);
    assert.deepEqual(fs.readdirSync(dir), ['shared.csv']);
  });

  // The file was emptied before the copy (it needed the space of two new files), and when the copy failed the
  // temporary file was removed: nothing was left of the old file nor of the new one.
  test('written over, a write that fails cuts the file and leaves the complete one, which it names', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'shared.csv');
    fs.writeFileSync(file, 'old');
    asAnotherUser(file);
    const output = await replacedFile(file);
    const temporary = writtenPath(output);
    fs.writeFileSync(temporary, 'the new rows', { flag: writtenFlags(output) });
    writesOf(file, async (write, buffer, offset, length, position) => {
      if (position > 0) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      return write(buffer, offset, Math.min(length, 4), position);
    });
    await assert.rejects(commitFile(output), (err: NodeJS.ErrnoException) => {
      assert.equal(err.code, 'ENOSPC');
      assert.ok(err.message.includes(temporary), err.message);
      return true;
    });
    assert.equal(fs.readFileSync(temporary, 'utf8'), 'the new rows');
    // (what fails or a kill after that do not remove it)
    assert.equal(discardFile(output), undefined);
    assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(file), path.basename(temporary)].sort());
  });

  test('written over, without the space that the file needs to grow: it is left as it was', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'shared.csv');
    fs.writeFileSync(file, 'old');
    asAnotherUser(file);
    const output = await replacedFile(file);
    fs.writeFileSync(writtenPath(output), 'x'.repeat(10000), { flag: writtenFlags(output) });
    fs.promises.statfs = (async (target: fs.PathLike) => ({
      ...(await statfs(target)),
      bsize: 4096,
      bavail: 1
    })) as typeof fs.promises.statfs;
    await assert.rejects(commitFile(output), { code: 'ENOSPC' });
    assert.equal(fs.readFileSync(file, 'utf8'), 'old');
    assert.deepEqual(fs.readdirSync(dir), ['shared.csv']);
  });

  // A rename that cannot replace the file (a file mounted alone in a container): the file was emptied, and copied
  // into by a stream that the kill could stop in the middle.
  test('a file that cannot be replaced is written over, and a kill meanwhile does not stop it', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'mounted.csv');
    fs.writeFileSync(file, 'old rows, longer than the new ones');
    const before = fs.statSync(file);
    fs.promises.rename = (async () => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    }) as typeof fs.promises.rename;
    const output = await replacedFile(file);
    const temporary = writtenPath(output);
    fs.writeFileSync(temporary, 'new rows', { flag: writtenFlags(output) });
    const killed = new AbortController();
    let discarded: Error | undefined;
    writesOf(file, async (write, buffer, offset, length, position) => {
      // (a kill comes after the first write: the file is cut already)
      const written = await write(buffer, offset, Math.min(length, 3), position);
      if (!killed.signal.aborted) {
        killed.abort();
        discarded = discardFile(output);
      }
      return written;
    });
    await commitFile(output, killed.signal);
    assert.ok(discarded?.message.includes(temporary), discarded?.message);
    assert.equal(fs.readFileSync(file, 'utf8'), 'new rows');
    assert.equal(fs.statSync(file).ino, before.ino);
    assert.deepEqual(fs.readdirSync(dir), ['mounted.csv']);
  });

  test('a kill before the copy has started leaves the file as it was', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'shared.csv');
    fs.writeFileSync(file, 'old');
    asAnotherUser(file);
    const output = await replacedFile(file);
    fs.writeFileSync(writtenPath(output), 'new', { flag: writtenFlags(output) });
    const killed = new AbortController();
    killed.abort();
    await assert.rejects(commitFile(output, killed.signal));
    assert.equal(fs.readFileSync(file, 'utf8'), 'old');
    assert.deepEqual(fs.readdirSync(dir), ['shared.csv']);
  });

  // The process of an isolated executor ends at once when it is killed: the temporary file was removed by the kill,
  // and the file was left cut.
  test('a process killed while it writes over the file leaves the complete one', { skip: !posix }, async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'shared.csv');
    fs.writeFileSync(file, 'o'.repeat(100));
    const code = `
      const fs = require('fs');
      const { replacedFile, commitFile, discardFile, writtenPath, writtenFlags } = require(${JSON.stringify(require.resolve('../src/replace-file'))});
      const file = ${JSON.stringify(file)};
      const owner = fs.statSync(file).uid;
      process.getuid = () => owner + 1;
      const chown = fs.promises.chown;
      fs.promises.chown = (t, uid, gid) => uid === -1 ? chown(t, uid, gid) : Promise.reject(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
      const open = fs.promises.open;
      fs.promises.open = async (target, flags, mode) => {
        const handle = await open(target, flags, mode);
        if (target === file) {
          const write = handle.write.bind(handle);
          handle.write = async (buffer, offset, length, position) => {
            const written = await write(buffer, offset, Math.min(length, 10), position);
            // (as the kill of an isolated executor: it discards the file, and the process ends)
            process.stdout.write(String(discardFile(output)));
            process.exit(0);
          };
        }
        return handle;
      };
      let output;
      (async () => {
        output = await replacedFile(file);
        fs.writeFileSync(writtenPath(output), 'n'.repeat(60), { flag: writtenFlags(output) });
        await commitFile(output);
      })();
    `;
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    let said = '';
    child.stdout.on('data', chunk => (said += chunk));
    await once(child, 'exit');
    const left = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
    assert.equal(left.length, 1, said);
    assert.ok(said.includes(left[0]), said);
    assert.equal(fs.readFileSync(path.join(dir, left[0]), 'utf8'), 'n'.repeat(60));
    assert.equal(fs.readFileSync(file, 'utf8'), 'n'.repeat(10) + 'o'.repeat(90));
  });

  // Anything in /dev was written in place: a regular file in /dev/shm was not replaced whole, and a new one that
  // failed was left there.
  test('a regular file in /dev/shm is replaced, as any other one', { skip: !isWritable('/dev/shm') }, async () => {
    const file = path.join('/dev/shm', `runnerty-replace-file-${process.pid}.csv`);
    try {
      fs.writeFileSync(file, 'old');
      const before = fs.statSync(file);
      const output = await replacedFile(file);
      assert.equal(output.inPlace, false);
      fs.writeFileSync(writtenPath(output), 'new', { flag: writtenFlags(output) });
      await commitFile(output);
      assert.equal(fs.readFileSync(file, 'utf8'), 'new');
      assert.notEqual(fs.statSync(file).ino, before.ino);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});
