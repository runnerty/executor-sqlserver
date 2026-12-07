import crypto from 'crypto';
import fs from 'fs';
import { pipeline } from 'stream/promises';

/**
 * A file that is written whole or not at all: it is written in a temporary file next to it, which takes its place
 * when it is complete. A write that fails or is killed leaves the file that was there as it was. (As
 * executor-json2csv does.)
 */
export interface ReplacedFile {
  /** The file (the one a link points to: it is the one that is replaced). */
  file: string;
  /** Where it is written until it is complete (undefined once it has taken the place of the file). */
  temporary?: string;
  /** It is written in `file` itself, as it comes: there was no temporary file. */
  inPlace: boolean;
  /** The permissions, owner and group of the file that is replaced. */
  mode?: number;
  uid?: number;
  gid?: number;
}

// The errors of a rename that cannot replace the file, but that writing in it can: another file system
// (EXDEV), a file in use (EBUSY), a folder in which files cannot be replaced (EPERM, EACCES).
const CANNOT_REPLACE = ['EBUSY', 'EXDEV', 'EPERM', 'EACCES'];

/**
 * Where a file is written: a new temporary file next to it (`<file>.<random>.tmp`), with the permissions of the
 * file it replaces. `temporary` is undefined when the file is not one that can be replaced (a pipe, a device), or
 * when the temporary file cannot be created (a folder that cannot be written, with a file that can): it is
 * written in place.
 */
export async function replacedFile(target: string): Promise<ReplacedFile> {
  const output: ReplacedFile = { file: target, inPlace: true };
  try {
    // (a link is followed: the file it points to is the one that is replaced)
    output.file = await fs.promises.realpath(target);
    const stat = await fs.promises.stat(output.file);
    if (!stat.isFile()) return output;
    output.mode = stat.mode & 0o7777;
    output.uid = stat.uid;
    output.gid = stat.gid;
  } catch {
    // It does not exist yet (or its folder does not: writing it says so).
  }
  const temporary = `${output.file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(temporary, '', { flag: 'wx', mode: output.mode });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') return output;
    throw err;
  }
  output.temporary = temporary;
  output.inPlace = false;
  if (output.mode !== undefined) {
    // The new file has the permissions of the one it replaces: the mode given when a file is created loses what
    // the umask takes out, and its owner is the user of Runnerty (it is kept when it can be).
    try {
      await fs.promises.chmod(temporary, output.mode);
    } catch (err) {
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
      throw err;
    }
    await fs.promises.chown(temporary, output.uid as number, output.gid as number).catch(() => {});
  }
  return output;
}

/** The path to write to: the temporary file, or the file itself. */
export function writtenPath(output: ReplacedFile): string {
  return output.temporary ?? output.file;
}

/**
 * The file is complete: the temporary file takes the place of the file. When it cannot (another file system, a
 * file in use), it is copied into the file, and removed.
 */
export async function commitFile(output: ReplacedFile, signal?: AbortSignal): Promise<void> {
  const temporary = output.temporary;
  if (!temporary) return;
  try {
    await fs.promises.rename(temporary, output.file);
    output.temporary = undefined;
    return;
  } catch (err) {
    if (!CANNOT_REPLACE.includes((err as NodeJS.ErrnoException)?.code as string)) throw err;
  }
  try {
    await pipeline(fs.createReadStream(temporary), fs.createWriteStream(output.file), { signal });
  } finally {
    await discardFile(output);
  }
}

/** What was written of a file that is not complete (an error, a kill) is removed: the temporary file. */
export async function discardFile(output: ReplacedFile): Promise<void> {
  const temporary = output.temporary;
  output.temporary = undefined;
  if (temporary) await fs.promises.rm(temporary, { force: true }).catch(() => {});
}
