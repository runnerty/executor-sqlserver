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
   * Written in place, there was no file: this write created it (through a link that points to nothing, or in a
   * folder where the temporary file could not be made). It is the only file written in place that is removed when
   * the write does not end well (see discardFile), and only while it is that file (`dev` and `ino`): one that another
   * process created meanwhile, or put in its place, is not of this write.
   */
  created?: boolean;
  /** The device and the inode of the file that this write created (see created). */
  dev?: bigint;
  ino?: bigint;
  /**
   * The file is of another user, whom the temporary file cannot be given to, or it has other names (hard links):
   * it is written over the file when it is complete, instead of taking its place, so the file keeps its owner, its
   * group and its permissions, and every name of it has the new content.
   */
  overwrite?: boolean;
  /**
   * The temporary file is being written over the file (see commitFile): from the first byte written until it is
   * complete, the file is cut, and the temporary file is the only complete copy. It is not removed then.
   */
  copying?: boolean;
  /** The commit of the file that is in progress, or the last one (see commitFile): a kill waits for its copy. */
  committing?: Promise<void>;
  /**
   * The error of a copy over the file that failed once it had started to write: the file is cut, and the error
   * names the temporary file that is left, with the complete one.
   */
  cut?: Error;
  /** The permissions, owner and group of the file that is replaced. */
  mode?: number;
  uid?: number;
  gid?: number;
  /**
   * The permissions that the temporary file is given right before it takes the place of the file, when it is
   * written with others, which let its owner read and write it (see writtenMode and replacedFile).
   */
  exactMode?: number;
}

// The errors of a rename that cannot replace the file, but that writing in it can: another file system
// (EXDEV), a file in use (EBUSY), a folder in which files cannot be replaced (EPERM, EACCES).
const CANNOT_REPLACE = ['EBUSY', 'EXDEV', 'EPERM', 'EACCES'];

// The errors of creating the temporary file with which the file is written in place: a folder that cannot be
// written, with a file that can (EACCES, EPERM), or a name that is too long with what the temporary one adds.
const WRITE_IN_PLACE = ['EACCES', 'EPERM', 'ENAMETOOLONG'];

const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException)?.code;

/**
 * The permissions of the temporary file while it is written: the ones of the file it replaces and, when its owner
 * can write it, that its owner can read it too. The temporary file is opened to be read and written (see
 * writtenFlags), and it is read to be written over the file (see copyOver): with the exact permissions of a file
 * that its owner can write and not read (0200, which 3.x opened to be written only) it could not be opened. Nothing
 * is added for a file that its owner cannot write (0400, 0444): its temporary file cannot be opened to be written,
 * and the file is not replaced (3.x did not write it either). The exact permissions are given back right before
 * the temporary file takes the place of the file (`exactMode`, see commit).
 */
const writtenMode = (mode: number): number => mode | ((mode & 0o200) << 1);

// The paths of a descriptor of the process: /dev/stdin, /dev/stdout, /dev/stderr, /dev/fd/<n> and /proc/<pid>/fd/<n>
// (/proc/self/fd/<n> too). Not anything else in /dev: a regular file in /dev/shm is replaced as any other one.
const DESCRIPTOR = /^\/dev\/(std(in|out|err)$|fd\/)|^\/proc\/[^/]+\/fd\//;

/** The path that a link points to, through every link (itself if it is not one): where writing it writes. */
async function finalPath(target: string): Promise<string> {
  let current = target;
  for (let hop = 0; hop < 40; hop++) {
    const link = await fs.promises.readlink(current).catch(() => undefined);
    if (link === undefined) break;
    current = path.resolve(path.dirname(current), link);
  }
  return current;
}

/**
 * Creates `file` (through the links it is, where they point to), with `wx`: undefined if it is there, or if it
 * cannot be created (the write that follows says why). Whether a write creates a file is known by its creation
 * itself, not by what was there before: another process can create it meanwhile, and it is not of this write.
 * Gives the device and the inode of the file created.
 */
async function createFile(file: string, mode?: number): Promise<fs.BigIntStats | undefined> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(await finalPath(file), 'wx', mode);
  } catch {
    return undefined;
  }
  try {
    return await handle.stat({ bigint: true });
  } finally {
    await handle.close().catch(() => {});
  }
}

/** The file that a write in place has created (see createFile). */
function setCreated(output: ReplacedFile, stat: fs.BigIntStats | undefined): void {
  output.created = !!stat;
  output.dev = stat?.dev;
  output.ino = stat?.ino;
}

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
 * Where a file is written: a new temporary file next to it (`<file>.<random>.tmp`), with the permissions (see
 * writtenMode), owner and group of the file it replaces. Only a regular file, or a path where there is nothing, is
 * replaced. Anything else is written in place (`temporary` undefined): a pipe or a device, what is in /dev or /proc
 * (/dev/stdout, also when it is a file), a link that cannot be followed (one that points to nothing: the file it
 * points to is created), and a file whose temporary file cannot be created (a folder that cannot be written, with a
 * file that can).
 * `mode`: the permissions of the file when there is none and this write creates it, as the mode with which a file
 * is opened (the umask takes out of it; a file that is there keeps its own). The temporary file is created with
 * them, so that what is written is never in a file that others can read: also with what lets its owner read and
 * write it, which is taken out at the end (`exactMode`: 0400, for a key). A file that is created in place is opened
 * again to be written: its owner can write it, whatever they say.
 */
export async function replacedFile(target: string, mode?: number): Promise<ReplacedFile> {
  const output: ReplacedFile = { file: target, inPlace: true };
  const inPlaceMode = mode === undefined ? undefined : mode | 0o200;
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
      // (a link to nothing: writing it creates the file it points to, which is created here)
      if (there instanceof fs.Stats && there.isSymbolicLink()) {
        setCreated(output, await createFile(target, inPlaceMode));
      }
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
  const written = output.mode !== undefined ? writtenMode(output.mode) : mode === undefined ? undefined : mode | 0o600;
  try {
    await fs.promises.writeFile(temporary, '', { flag: 'wx', mode: written });
  } catch (err) {
    if (!WRITE_IN_PLACE.includes(codeOf(err) as string)) throw err;
    // (there was no file: it is created here, unless another process has created it meanwhile)
    if (!stat) setCreated(output, await createFile(output.file, inPlaceMode));
    return output;
  }
  output.temporary = temporary;
  output.inPlace = false;
  if (output.mode === undefined && mode !== undefined && written !== mode) {
    // The permissions of the new file, which do not let its owner read and write it: the ones that the temporary
    // file has been created with (the umask has taken out of them), without what was added to write it.
    try {
      const created = (await fs.promises.stat(temporary)).mode & 0o7777;
      output.exactMode = created & ~(0o600 & ~mode);
    } catch (err) {
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
      throw err;
    }
  }
  if (output.mode !== undefined) {
    // The new file has the permissions of the one it replaces: the mode given when a file is created loses what
    // the umask takes out, and its owner is the user of Runnerty.
    try {
      await fs.promises.chmod(temporary, writtenMode(output.mode));
    } catch (err) {
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
      throw err;
    }
    if (writtenMode(output.mode) !== output.mode) output.exactMode = output.mode;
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
    // A file with other names (hard links) is written over: the temporary file would take the place of one of
    // them, and the others would keep the old content.
    if ((stat as fs.Stats).nlink > 1) output.overwrite = true;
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
 * the temporary file is left, with the complete file (the error names it). The signal stops it only before that;
 * a kill waits for a copy that has started (see discardWhenCommitted).
 */
export function commitFile(output: ReplacedFile, signal?: AbortSignal): Promise<void> {
  const committing = commit(output, signal);
  output.committing = committing;
  return committing;
}

async function commit(output: ReplacedFile, signal?: AbortSignal): Promise<void> {
  const temporary = output.temporary;
  if (!temporary) return;
  try {
    if (output.overwrite && (await copyOver(output, signal))) return;
    // The file that takes the place has its exact permissions from the first moment: what the temporary file was
    // written with and they do not have (see writtenMode) is taken out right before. (A file system that does not
    // take them leaves the ones it has, which differ only in what its owner can do.)
    const exact = output.exactMode;
    if (exact !== undefined) await fs.promises.chmod(temporary, exact).catch(() => {});
    try {
      await fs.promises.rename(temporary, output.file);
      output.temporary = undefined;
      return;
    } catch (err) {
      if (!CANNOT_REPLACE.includes(codeOf(err) as string)) throw err;
      // (the temporary file is read to be written over the file)
      if (exact !== undefined) await fs.promises.chmod(temporary, exact | 0o600).catch(() => {});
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
      target = await openToWrite(output.file);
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
    output.cut = Object.assign(
      new Error(`${output.file} was cut while it was written (${message}): the complete file is ${temporary}`),
      { code: codeOf(err), cause: err }
    );
    throw output.cut;
  } finally {
    await target?.close().catch(() => {});
    await source.close().catch(() => {});
  }
}

/**
 * Opens the file that is written over: to be read and written and, when the user cannot read it (a file that can be
 * written and not read, which 3.x opened to be written only), to be written only. Then without waiting: a pipe that
 * has been put in the place of the file meanwhile, and that nobody reads, fails (ENXIO) instead of waiting for a
 * reader, and the process with it, which could not end.
 */
async function openToWrite(file: string): Promise<fs.promises.FileHandle> {
  try {
    return await fs.promises.open(file, 'r+');
  } catch (err) {
    if (codeOf(err) !== 'EACCES') throw err;
    return fs.promises.open(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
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
 * if it is a regular file and still the one that it created (a pipe, a device, a file that was there or one that
 * another process put there are left). `inPlace` false: not that one either (a retry writes it now). A temporary
 * file that is being written over the file is left (see commitFile, and discardWhenCommitted for a kill).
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
      const stat = fs.lstatSync(created, { bigint: true });
      if (stat.isFile() && stat.dev === output.dev && stat.ino === output.ino) file = created;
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

/**
 * discardFile for a kill. A copy over the file that has started (see commitFile) is not stopped, and it is waited
 * for: an isolated executor ends its process as soon as the kill ends, which left the file cut and the temporary
 * file, with the complete one, unnamed. What has not started to be written over the file is discarded at once. `warn`
 * is told, before the wait, which file is being written over and which one is the complete one (if the process is
 * ended before the copy, by force, that is what says it). It never fails: it gives the error of discardFile, or the
 * one of the copy that failed and cut the file (`cut`, which names the complete file).
 */
export async function discardWhenCommitted(
  output: ReplacedFile,
  warn?: (message: string) => void
): Promise<Error | undefined> {
  const err = discardFile(output);
  if (!output.copying) return err;
  warn?.(`it waits for the copy: ${err?.message}`);
  await output.committing?.catch(() => {});
  return output.cut;
}

/**
 * Opens a file that is written in place with the flags that the plan gives (they append to it, "a", or they do
 * not replace it, "x"), and says whether this open created it: with "x", by the open itself; with "a", by creating
 * it first with "x". (Whether the file was there before is not enough: another process can create it meanwhile,
 * and it is not of this write, nor removed when the write fails.) Fails as the open fails ("x" and a file that is
 * there: EEXIST).
 */
export async function openInPlace(
  file: string,
  flags: string,
  mode?: number
): Promise<{ output: ReplacedFile; handle: fs.promises.FileHandle }> {
  const output: ReplacedFile = { file, inPlace: true };
  const exclusive = flags.includes('x');
  setCreated(output, exclusive ? undefined : await createFile(file, mode));
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, flags, mode);
  } catch (err) {
    // (the file that it created for it is not left)
    discardFile(output);
    throw err;
  }
  if (exclusive) {
    try {
      setCreated(output, await handle.stat({ bigint: true }));
    } catch (err) {
      await handle.close().catch(() => {});
      throw err;
    }
  }
  return { output, handle };
}
