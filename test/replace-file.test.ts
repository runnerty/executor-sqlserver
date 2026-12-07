// The tests of replace-file.ts. The same file is in executor-mysql, executor-sqlserver, executor-http,
// executor-s3, executor-ftp and executor-json2csv: keep them identical.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commitFile, discardFile, replacedFile, writtenFlags, writtenPath } from '../src/replace-file';

const posix = process.platform !== 'win32';
const dirs: string[] = [];
const tmpDir = (): string => {
  // (its real path: the one that replacedFile gives, os.tmpdir() is a link in macOS)
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-replace-file-')));
  dirs.push(dir);
  return dir;
};
const chown = fs.promises.chown;
const open = fs.promises.open;

afterEach(() => {
  fs.promises.chown = chown;
  fs.promises.open = open;
  for (const dir of dirs.splice(0)) {
    fs.chmodSync(dir, 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
    const asked: [number, number][] = [];
    // (as for a file of another user: the owner cannot be given, the group can)
    fs.promises.chown = (async (target: fs.PathLike, uid: number, gid: number) => {
      asked.push([uid, gid]);
      if (uid !== -1) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return chown(target, uid, gid);
    }) as typeof fs.promises.chown;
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
    fs.promises.chown = (async () => {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    }) as typeof fs.promises.chown;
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
});
