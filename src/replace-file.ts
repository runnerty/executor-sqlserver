import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/**
 * A file that is written whole or not at all: it is written in a temporary file next to it, which takes its place
 * when it is complete. A write that fails or is killed leaves the file that was there as it was. (The same file
 * is in executor-mysql, executor-sqlserver, executor-http, executor-s3, executor-ftp and executor-json2csv: keep
 * them identical.)
 */
export interface ReplacedFile {
  /** The file (the one a link points to: it is the one that is replaced). */
  file: string;
  /** Where it is written until it is complete (undefined once it has taken the place of the file). */
  temporary?: string;
  /** It is written in `file` itself, as it comes: there was no temporary file. */
  inPlace: boolean;
  /**
   * Written in place, there was no file: the write creates it (through a link that points to nothing, or in a
   * folder where the temporary file could not be made). It is the only file written in place that is removed when
   * the write does not end well (see discardFile).
   */
  created?: boolean;
  /**
   * The file is of another user, whom the temporary file cannot be given to: it is written over the file when it
   * is complete, instead of taking its place, so the file keeps its owner, its group and its permissions.
   */
  overwrite?: boolean;
  /**
   * The temporary file is being written over the file (see commitFile): from the first byte written until it is
   * complete, the file is cut, and the temporary file is the only complete copy. It is not removed then.
   */
  copying?: boolean;
  /** The permissions, owner and group of the file that is replaced. */
  mode?: number;
  uid?: number;
  gid?: number;
}

// The errors of a rename that cannot replace the file, but that writing in it can: another file system
// (EXDEV), a file in use (EBUSY), a folder in which files cannot be replaced (EPERM, EACCES).
const CANNOT_REPLACE = ['EBUSY', 'EXDEV', 'EPERM', 'EACCES'];

// The errors of creating the temporary file with which the file is written in place: a folder that cannot be
// written, with a file that can (EACCES, EPERM), or a name that is too long with what the temporary one adds.
const WRITE_IN_PLACE = ['EACCES', 'EPERM', 'ENAMETOOLONG'];

const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException)?.code;

// The paths of a descriptor of the process: /dev/stdin, /dev/stdout, /dev/stderr, /dev/fd/<n> and /proc/<pid>/fd/<n>
// (/proc/self/fd/<n> too). Not anything else in /dev: a regular file in /dev/shm is replaced as any other one.
const DESCRIPTOR = /^\/dev\/(std(in|out|err)$|fd\/)|^\/proc\/[^/]+\/fd\//;

/**
 * A descriptor of the process, or a link that goes through one (/dev/stdout, /dev/fd/1, /proc/self/fd/1): it can
 * resolve to a regular file (the log that its output is sent to) that must not be replaced. It is written in place.
 */
async function isDescriptor(target: string): Promise<boolean> {
  let current = path.resolve(target);
  for (let hop = 0; hop < 40; hop++) {
    if (DESCRIPTOR.test(current)) return true;
    const link = await fs.promises.readlink(current).catch(() => undefined);
    if (link === undefined) return false;
    current = path.resolve(path.dirname(current), link);
  }
  return false;
}

/**
 * Where a file is written: a new temporary file next to it (`<file>.<random>.tmp`), with the permissions, owner
 * and group of the file it replaces. Only a regular file, or a path where there is nothing, is replaced. Anything
 * else is written in place (`temporary` undefined): a pipe or a device, what is in /dev or /proc (/dev/stdout,
 * also when it is a file), a link that cannot be followed (one that points to nothing: the file it points to is
 * created), and a file whose temporary file cannot be created (a folder that cannot be written, with a file that
 * can).
 */
export async function replacedFile(target: string): Promise<ReplacedFile> {
  const output: ReplacedFile = { file: target, inPlace: true };
  if (await isDescriptor(target)) return output;
  let stat: fs.Stats | undefined;
  try {
    // (a link is followed: the file it points to is the one that is replaced)
    output.file = await fs.promises.realpath(target);
    stat = await fs.promises.stat(output.file);
  } catch {
    // Only a path where there is nothing is a new file (or its folder does not exist: writing it says so).
    // Something that is there and cannot be resolved is not replaced by a regular file: it is written in place.
    output.file = target;
    const there = await fs.promises.lstat(target).then(
      one => one,
      (err: unknown) => (codeOf(err) === 'ENOENT' ? undefined : err)
    );
    if (there !== undefined) {
      // (a link to nothing: writing it creates the file it points to)
      output.created = there instanceof fs.Stats && there.isSymbolicLink();
      return output;
    }
  }
  if (stat) {
    if (!stat.isFile()) return output;
    output.mode = stat.mode & 0o7777;
    output.uid = stat.uid;
    output.gid = stat.gid;
  }
  const temporary = `${output.file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(temporary, '', { flag: 'wx', mode: output.mode });
  } catch (err) {
    if (!WRITE_IN_PLACE.includes(codeOf(err) as string)) throw err;
    output.created = !stat;
    return output;
  }
  output.temporary = temporary;
  output.inPlace = false;
  if (output.mode !== undefined) {
    // The new file has the permissions of the one it replaces: the mode given when a file is created loses what
    // the umask takes out, and its owner is the user of Runnerty.
    try {
      await fs.promises.chmod(temporary, output.mode);
    } catch (err) {
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
      throw err;
    }
    try {
      await fs.promises.chown(temporary, output.uid as number, output.gid as number);
    } catch {
      // The file is of another user (only root gives a file to another one): its group is kept at least, and the
      // complete file is written over it, which keeps its owner too (see commitFile). A file of the user of
      // Runnerty whose owner cannot be given (a file system without owners, a group that the user is not in) is
      // replaced: writing over a file is not whole or nothing.
      await fs.promises.chown(temporary, -1, output.gid as number).catch(() => {});
      if (output.uid !== process.getuid?.()) output.overwrite = true;
    }
  }
  return output;
}

/** The path to write to: the temporary file, or the file itself. */
export function writtenPath(output: ReplacedFile): string {
  return output.temporary ?? output.file;
}

/**
 * The flags with which the path to write to is opened: the temporary file exists already, and it is not created
 * again when a kill has removed it (it would be left there).
 */
export function writtenFlags(output: ReplacedFile): string {
  return output.temporary ? 'r+' : 'w';
}

/**
 * The file is complete: the temporary file takes the place of the file. When it cannot (another file system, a
 * file in use), or when the file is of another user (`overwrite`), it is copied over the file, and removed. A copy
 * is not whole or nothing: when it fails, or the process ends, after it has started to write, the file is cut and
 * the temporary file is left, with the complete file (the error names it). The signal stops it only before that.
 */
export async function commitFile(output: ReplacedFile, signal?: AbortSignal): Promise<void> {
  const temporary = output.temporary;
  if (!temporary) return;
  try {
    if (output.overwrite && (await copyOver(output, signal))) return;
    try {
      await fs.promises.rename(temporary, output.file);
      output.temporary = undefined;
      return;
    } catch (err) {
      if (!CANNOT_REPLACE.includes(codeOf(err) as string)) throw err;
      // (a file that cannot be written either: the error of the rename)
      if (!(await copyOver(output, signal))) throw err;
    }
  } finally {
    discardFile(output);
  }
}

/**
 * Writes the temporary file over the file, which keeps its owner, group and permissions. False when the file
 * cannot be opened to be written (or is not there any more), and nothing has been touched.
 * The temporary file is opened first, and the space that the file needs to grow is checked, so that what fails
 * before the copy leaves the file as it was. The file is written from its start, without being emptied first (it
 * would need the space of two new files), and cut to the size of the temporary file at the end.
 */
async function copyOver(output: ReplacedFile, signal?: AbortSignal): Promise<boolean> {
  const temporary = output.temporary as string;
  const source = await fs.promises.open(temporary, 'r');
  let target: fs.promises.FileHandle | undefined;
  let written = false;
  try {
    try {
      target = await fs.promises.open(output.file, 'r+');
    } catch (err) {
      if (['EACCES', 'EPERM', 'ENOENT'].includes(codeOf(err) as string)) return false;
      throw err;
    }
    const size = (await source.stat()).size;
    await checkSpace(output.file, size - (await target.stat()).size);
    signal?.throwIfAborted();
    // (discarded meanwhile, by a kill: the file is left as it was)
    if (output.temporary !== temporary) throw new Error(`${output.file} was not written: it was discarded`);
    // From here the file is changed: the copy is finished even if the signal comes (a kill), as a rename would be.
    written = output.copying = true;
    const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(size, 1024 * 1024)));
    let position = 0;
    while (position < size) {
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, size - position), position);
      if (bytesRead === 0) throw new Error(`${temporary} ended at ${position} of its ${size} bytes`);
      // (a write can write only a part of what it is given: the rest is written again)
      for (let done = 0; done < bytesRead;) {
        const { bytesWritten } = await target.write(buffer, done, bytesRead - done, position + done);
        if (bytesWritten === 0) throw new Error(`nothing could be written at ${position + done}`);
        done += bytesWritten;
      }
      position += bytesRead;
    }
    await target.truncate(size);
    const final = (await target.stat()).size;
    if (final !== size) throw new Error(`it has ${final} bytes instead of ${size}`);
    // (a file system that tells the error of a write when the file is closed: a network one)
    const closing = target;
    target = undefined;
    await closing.close();
    output.copying = false;
    return true;
  } catch (err) {
    output.copying = false;
    if (!written) throw err;
    // The file is cut: the temporary file is the complete one, and it is left.
    output.temporary = undefined;
    const message = err instanceof Error ? err.message : String(err);
    throw Object.assign(
      new Error(`${output.file} was cut while it was written (${message}): the complete file is ${temporary}`),
      { code: codeOf(err), cause: err }
    );
  } finally {
    await target?.close().catch(() => {});
    await source.close().catch(() => {});
  }
}

/**
 * Fails with ENOSPC, before anything is written, when the file system of the file says that it does not have the
 * space the file needs to grow. (Only a check: a file system that cannot say, or a write that fails anyway, is
 * left to the copy.)
 */
async function checkSpace(file: string, growth: number): Promise<void> {
  if (growth <= 0) return;
  const space = await fs.promises.statfs(file).catch(() => undefined);
  if (!space || !(space.bsize > 0)) return;
  if (space.bavail * space.bsize >= growth) return;
  throw Object.assign(
    new Error(
      `ENOSPC: no space left on device, ${file} needs ${growth} bytes more and its file system has ` +
        `${space.bavail * space.bsize}: it is left as it was`
    ),
    { code: 'ENOSPC' }
  );
}

/**
 * What was written of a file that is not complete (an error, a kill) is removed, at once: an isolated executor
 * ends its process as soon as it ends. Its temporary file; or, written in place, the file that the write created,
 * if it is a regular file (a pipe, a device or a file that was there are left). `inPlace` false: not that one
 * either (a retry writes it now). A temporary file that is being written over the file is left (see commitFile).
 * It never fails: it gives the error of the removal, or the one that says that the temporary file is left.
 */
export function discardFile(output: ReplacedFile, inPlace = true): Error | undefined {
  let file = output.temporary;
  // (being written over the file, which is cut: it is the only complete file, and commitFile removes it when it is
  // complete; if the process ends before, it is left)
  if (file && output.copying) {
    return new Error(`${output.file} is being written: if it does not end, the complete file is ${file}`);
  }
  output.temporary = undefined;
  if (!file && output.inPlace && output.created && inPlace) {
    output.created = false;
    try {
      const created = fs.realpathSync(output.file);
      if (fs.lstatSync(created).isFile()) file = created;
    } catch {
      // (nothing was created)
    }
  }
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    return err as Error;
  }
}
