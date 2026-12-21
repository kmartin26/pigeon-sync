import * as fs from 'fs';
import * as path from 'path';
import { aclRefusal } from './acl';

// The protected files of the user's configuration folder (`pigeon-sync`),
// outside of any workspace: the trust store and the destination policy. Only
// the environment of the process and the home folder decide where they are; a
// config never does. They are read with the checks that sshd applies to its
// files. This module does not load ssh2.

const FOLDER = 'pigeon-sync';
export const FILE = 'known_hosts';
export const MAX_SIZE = 1024 * 1024;

export type TrustStoreErrorCode = 'TRUST_STORE_INVALID' | 'TRUST_STORE_LOCKED';

// The message names the store, never the content of a line. `reason` is the
// end of the message, for a caller that names the file otherwise.
export class TrustStoreError extends Error {
  constructor(readonly code: TrustStoreErrorCode, message: string, readonly reason?: string) {
    super(message);
  }
}

function isAbsolute(value: string | undefined, platform: string): value is string {
  return typeof value === 'string' && (platform === 'win32' ? path.win32 : path.posix).isAbsolute(value);
}

// The path of the trust store, by the conventions of each system: the
// Application Support folder on macOS, %APPDATA% on Windows, and
// $XDG_CONFIG_HOME (or ~/.config) elsewhere. A relative value of a variable is
// ignored, as the XDG specification asks.
export function trustStorePath(
  platform: string,
  env: { [name: string]: string | undefined },
  home: string
): string {
  if (platform === 'win32') {
    const base = isAbsolute(env.APPDATA, platform) ? env.APPDATA : path.win32.join(home, 'AppData', 'Roaming');
    return path.win32.join(base, FOLDER, FILE);
  }
  if (platform === 'darwin') {
    return path.posix.join(home, 'Library', 'Application Support', FOLDER, FILE);
  }
  const base = isAbsolute(env.XDG_CONFIG_HOME, platform) ? env.XDG_CONFIG_HOME : path.posix.join(home, '.config');
  return path.posix.join(base, FOLDER, FILE);
}

export const POSIX = process.platform !== 'win32';
export const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;
const NON_BLOCK = fs.constants.O_NONBLOCK || 0;

export function invalid(file: string, reason: string): TrustStoreError {
  return new TrustStoreError('TRUST_STORE_INVALID', `The trust store ${file} cannot be used: ${reason}.`, reason);
}

function lstatOrNull(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

// macOS: an entry of the access control list of `target` that lets another
// user change it (see acl.ts).
function checkAcl(file: string, target: string, what: string) {
  const refusal = aclRefusal(target);
  if (refusal !== null) {
    throw invalid(file, `${what}: ${refusal}`);
  }
}

function checkOwnerAndMode(file: string, target: string, stats: fs.Stats, what: string, mode: string) {
  if (!POSIX) {
    return;
  }
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    throw invalid(file, `the ${what} belongs to another user`);
  }
  if ((stats.mode & 0o077) !== 0) {
    throw invalid(file, `other users have access to the ${what} (its mode must be ${mode})`);
  }
  checkAcl(file, target, `the ${what}`);
}

// A folder above the folder of the store, as sshd checks them (StrictModes):
// it must belong to the user or to root, and must not be writable by other
// users. A folder of root with the sticky bit (/tmp) is accepted: other users
// cannot rename or remove what it holds.
function checkAbove(file: string, folder: string, stats: { uid: number; mode: number }) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const owner = uid === undefined || stats.uid === uid || stats.uid === 0;
  const writable = (stats.mode & 0o022) !== 0;
  const sticky = (stats.mode & 0o1000) !== 0 && stats.uid === 0;
  if (!owner || (writable && !sticky)) {
    throw invalid(file, `the folder ${folder} can be changed by other users`);
  }
  checkAcl(file, folder, `the folder ${folder}`);
}

const MAX_LINKS = 40;

function checkLinkOwner(file: string, link: string, stats: fs.Stats) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && stats.uid !== uid && stats.uid !== 0) {
    throw invalid(file, `the symbolic link ${link} belongs to another user`);
  }
}

// The store at its real path, once each folder that leads to its folder is
// checked, whether the store exists or not. `missing` lists the folders that
// do not exist yet, from the first one: they are below `parent`, the last
// folder checked, and were never checked themselves. The path is resolved one component
// at a time from the root, as the system does: each folder traversed is
// checked, including the folders that hold a symbolic link on the way and the
// folders of its target. Every later operation uses the real path, so that a
// link that changes afterwards does not move them, and no other user can
// replace a folder between its check and its use. Node.js has no openat(): the
// checked folders cannot be held open.
interface Resolved {
  real: string;
  parent: string;
  missing: string[];
}

function resolveStore(file: string): Resolved {
  if (!POSIX) {
    return { real: file, parent: path.dirname(path.dirname(file)), missing: [] };
  }
  const config = path.resolve(path.dirname(path.dirname(file)));
  let pending = config.split('/');
  let current = '/';
  checkAbove(file, current, fs.statSync(current));
  let links = 0;
  let missing: string[] = [];
  while (pending.length > 0) {
    const name = pending.shift()!;
    if (name === '' || name === '.') {
      continue;
    }
    if (name === '..') {
      // The parent of a checked folder was checked before it.
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, name);
    const stats = lstatOrNull(next);
    if (stats === null) {
      missing = [name, ...pending].filter(part => part !== '' && part !== '.');
      if (missing.includes('..')) {
        throw invalid(file, `the folder ${next} does not exist`);
      }
      break;
    }
    if (stats.isSymbolicLink()) {
      // A link of another user can be changed by that user, even in a folder
      // with the sticky bit.
      checkLinkOwner(file, next, stats);
      links += 1;
      if (links > MAX_LINKS) {
        throw invalid(file, 'its path has too many symbolic links');
      }
      const target = fs.readlinkSync(next);
      if (path.isAbsolute(target)) {
        current = '/';
      }
      pending = target.split('/').concat(pending);
      continue;
    }
    if (!stats.isDirectory()) {
      throw invalid(file, `${next} is not a folder`);
    }
    checkAbove(file, next, stats);
    current = next;
  }
  return {
    real: path.join(current, ...missing, path.basename(path.dirname(file)), path.basename(file)),
    parent: current,
    missing,
  };
}

function checkFolder(file: string, folder: string, stats: fs.Stats) {
  if (stats.isSymbolicLink()) {
    throw invalid(file, 'its folder is a symbolic link');
  }
  if (!stats.isDirectory()) {
    throw invalid(file, 'its folder is not a folder');
  }
  checkOwnerAndMode(file, folder, stats, 'folder', '700');
}

function checkFile(file: string, real: string, stats: fs.Stats) {
  if (stats.isSymbolicLink()) {
    throw invalid(file, 'it is a symbolic link');
  }
  if (!stats.isFile()) {
    throw invalid(file, 'it is not a regular file');
  }
  checkOwnerAndMode(file, real, stats, 'file', '600');
  if (stats.size > MAX_SIZE) {
    throw invalid(file, 'it is larger than 1 MiB');
  }
}

function readContent(file: string, expected: fs.Stats): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.dev !== expected.dev || stats.ino !== expected.ino) {
      throw new StoreReplaced();
    }
    const buffer = Buffer.alloc(MAX_SIZE + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) {
        break;
      }
      length += read;
    }
    if (length > MAX_SIZE) {
      throw invalid(file, 'it is larger than 1 MiB');
    }
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length));
    } catch (error) {
      throw invalid(file, 'it is not valid UTF-8 text');
    }
  } finally {
    fs.closeSync(fd);
  }
}

// Reads another file of the folder of the trust store (`<folder>/pigeon-sync/
// <name>`) with the same checks: null when it or a folder above it is
// missing. Throws a TrustStoreError whose `reason` explains the refusal.
export function readProtectedText(file: string): string | null {
  return readProtected(file, text => text);
}

export function readProtected<T>(file: string, parse: (text: string | null) => T): T {
  // A folder that is missing above the file means a missing file: the
  // resolution stops there, and nothing below it is examined, even if it
  // appears meanwhile.
  return readStoreAt(
    file,
    () => {
      const resolved = resolveStore(file);
      return resolved.missing.length > 0 ? null : resolved.real;
    },
    parse
  );
}

// Signals that the store was replaced between its lstat and its open, as the
// rename of a change made at the same time does.
class StoreReplaced extends Error {}

// Reads the store at the real path that `locate` gives, or an empty store when
// it gives null; the messages name the store as the caller named it. A store
// replaced while it is read (the rename of a change) is read again once, with
// the same checks.
export function readStoreAt<T>(file: string, locate: () => string | null, parse: (text: string | null) => T): T {
  try {
    return readStoreOnce(file, locate, parse);
  } catch (error) {
    if (!(error instanceof StoreReplaced)) {
      throw error;
    }
  }
  try {
    return readStoreOnce(file, locate, parse);
  } catch (error) {
    if (error instanceof StoreReplaced) {
      throw invalid(file, 'it changed while it was read');
    }
    throw error;
  }
}

function readStoreOnce<T>(file: string, locate: () => string | null, parse: (text: string | null) => T): T {
  try {
    const real = locate();
    if (real === null) {
      return parse(null);
    }
    const folderStats = lstatOrNull(path.dirname(real));
    if (folderStats === null) {
      return parse(null);
    }
    checkFolder(file, path.dirname(real), folderStats);
    const stats = lstatOrNull(real);
    if (stats === null) {
      return parse(null);
    }
    checkFile(file, real, stats);
    return parse(readContent(real, stats));
  } catch (error) {
    if (error instanceof TrustStoreError || error instanceof StoreReplaced) {
      throw error;
    }
    // The message of a file system error is not quoted.
    throw invalid(file, `it cannot be read (${error && typeof error.code === 'string' ? error.code : 'error'})`);
  }
}

// Creates the folder of the store if it is missing, and gives the real path of
// the store. Only a folder created here gets its mode set; an existing folder
// is checked, never changed.
export function ensureFolder(file: string): string {
  // The missing folders above are created one at a time, each in a folder
  // just checked, and the path is resolved again after each one: a folder
  // that appears meanwhile is checked before anything is created below it.
  if (!POSIX) {
    fs.mkdirSync(path.dirname(path.dirname(file)), { recursive: true });
  }
  let resolved = resolveStore(file);
  const limit = resolved.missing.length + MAX_LINKS;
  for (let created = 0; resolved.missing.length > 0; created += 1) {
    if (created >= limit) {
      throw invalid(file, 'its folder moved while it was created');
    }
    try {
      // The XDG specification asks for 0700 on a configuration folder that
      // is created.
      fs.mkdirSync(path.join(resolved.parent, resolved.missing[0]), { mode: 0o700 });
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        throw error;
      }
    }
    resolved = resolveStore(file);
  }
  const real = resolved.real;
  const folder = path.dirname(real);
  let created = false;
  if (lstatOrNull(folder) === null) {
    try {
      fs.mkdirSync(folder, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        throw error;
      }
    }
  }
  const stats = lstatOrNull(folder);
  if (stats === null) {
    throw invalid(file, 'its folder cannot be created');
  }
  if (created && POSIX && !stats.isSymbolicLink() && stats.isDirectory()) {
    // The umask may have removed bits of the owner.
    fs.chmodSync(folder, 0o700);
    checkFolder(file, folder, fs.lstatSync(folder));
    return real;
  }
  checkFolder(file, folder, stats);
  return real;
}

export function fsyncFolder(folder: string) {
  if (!POSIX) {
    return;
  }
  try {
    const fd = fs.openSync(folder, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    // The rename is done; the flush of the folder is the best effort.
  }
}
