import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { KnownHosts, KnownHostsError, formatKnownHosts, parseKnownHosts } from './knownHosts';

// The trust store: the host keys that the user trusts, in a file of the user's
// configuration folder, outside of any workspace. Only the environment of the
// process and the home folder decide where it is; a config never does.

const FOLDER = 'pigeon-sync';
const FILE = 'known_hosts';
const MAX_SIZE = 1024 * 1024;

export type TrustStoreErrorCode = 'TRUST_STORE_INVALID' | 'TRUST_STORE_LOCKED';

// The message names the store, never the content of a line.
export class TrustStoreError extends Error {
  constructor(readonly code: TrustStoreErrorCode, message: string) {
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

const POSIX = process.platform !== 'win32';
const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;
const NON_BLOCK = fs.constants.O_NONBLOCK || 0;

function invalid(file: string, reason: string): TrustStoreError {
  return new TrustStoreError('TRUST_STORE_INVALID', `The trust store ${file} cannot be used: ${reason}.`);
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

function checkOwnerAndMode(file: string, stats: fs.Stats, what: string, mode: string) {
  if (!POSIX) {
    return;
  }
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    throw invalid(file, `the ${what} belongs to another user`);
  }
  if ((stats.mode & 0o077) !== 0) {
    throw invalid(file, `other users have access to the ${what} (its mode must be ${mode})`);
  }
}

// The folders that hold the folder of the store, as sshd checks them
// (StrictModes): each one, up to the root, must belong to the user or to root,
// and must not be writable by other users, so that no other user can replace
// the folder of the store between its check and its use. A folder of root with
// the sticky bit (/tmp) is accepted: other users cannot rename or remove what
// it holds. Node.js has no openat(): the checked folder cannot be held open,
// and this check is what keeps its path stable.
function checkParents(file: string) {
  if (!POSIX) {
    return;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  let folder = fs.realpathSync(path.dirname(path.dirname(file)));
  for (;;) {
    const stats = fs.statSync(folder);
    const owner = uid === undefined || stats.uid === uid || stats.uid === 0;
    const writable = (stats.mode & 0o022) !== 0;
    const sticky = (stats.mode & 0o1000) !== 0 && stats.uid === 0;
    if (!owner || (writable && !sticky)) {
      throw invalid(file, `the folder ${folder} can be changed by other users`);
    }
    const parent = path.dirname(folder);
    if (parent === folder) {
      return;
    }
    folder = parent;
  }
}

function checkFolder(file: string, stats: fs.Stats) {
  if (stats.isSymbolicLink()) {
    throw invalid(file, 'its folder is a symbolic link');
  }
  if (!stats.isDirectory()) {
    throw invalid(file, 'its folder is not a folder');
  }
  checkOwnerAndMode(file, stats, 'folder', '700');
}

function checkFile(file: string, stats: fs.Stats) {
  if (stats.isSymbolicLink()) {
    throw invalid(file, 'it is a symbolic link');
  }
  if (!stats.isFile()) {
    throw invalid(file, 'it is not a regular file');
  }
  checkOwnerAndMode(file, stats, 'file', '600');
  if (stats.size > MAX_SIZE) {
    throw invalid(file, 'it is larger than 1 MiB');
  }
}

function readContent(file: string, expected: fs.Stats): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.dev !== expected.dev || stats.ino !== expected.ino) {
      throw invalid(file, 'it changed while it was read');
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

// Reads the trust store. A missing folder or file is an empty store. Throws a
// TrustStoreError when the store cannot be trusted: a symbolic link, a mode
// that lets other users in, another owner, an error of the file system, or a
// line that is not a plain server name with a supported key.
export function readTrustStore(file: string): KnownHosts {
  try {
    const folderStats = lstatOrNull(path.dirname(file));
    if (folderStats === null) {
      return parseKnownHosts('');
    }
    checkParents(file);
    checkFolder(file, folderStats);
    const stats = lstatOrNull(file);
    if (stats === null) {
      return parseKnownHosts('');
    }
    checkFile(file, stats);
    return parseKnownHosts(readContent(file, stats));
  } catch (error) {
    if (error instanceof TrustStoreError) {
      throw error;
    }
    if (error instanceof KnownHostsError) {
      throw invalid(file, error.message);
    }
    // The message of a file system error is not quoted.
    throw invalid(file, `it cannot be read (${error && typeof error.code === 'string' ? error.code : 'error'})`);
  }
}

// Creates the folder of the store if it is missing. Only a folder created here
// gets its mode set; an existing folder is checked, never changed.
function ensureFolder(file: string) {
  const folder = path.dirname(file);
  // The XDG specification asks for 0700 on a configuration folder that is
  // created.
  fs.mkdirSync(path.dirname(folder), { recursive: true, mode: 0o700 });
  checkParents(file);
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
    checkFolder(file, fs.lstatSync(folder));
    return;
  }
  checkFolder(file, stats);
}

function fsyncFolder(folder: string) {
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

export interface StoreChange<T> {
  // The new content of the store, or null to leave it unchanged.
  store: KnownHosts | null;
  result: T;
}

// Changes the trust store under a lock: `decide` receives the store read under
// the lock and gives the new content. The new file is written beside the store
// and renamed over it, so that a reader sees the old or the new content, never
// a part of it. A lock that exists makes the change fail at once: a second
// `pigeon trust` that runs at the same time, or a lock left by a stopped one,
// which the user removes.
export function updateTrustStore<T>(file: string, decide: (store: KnownHosts) => StoreChange<T>): T {
  const folder = path.dirname(file);
  try {
    ensureFolder(file);
  } catch (error) {
    if (error instanceof TrustStoreError) {
      throw error;
    }
    throw invalid(file, `its folder cannot be created (${error && typeof error.code === 'string' ? error.code : 'error'})`);
  }
  const lock = path.join(folder, `${FILE}.lock`);
  let lockFd: number;
  try {
    lockFd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NO_FOLLOW, 0o600);
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      throw new TrustStoreError(
        'TRUST_STORE_LOCKED',
        `The trust store is locked by ${lock}: another pigeon trust is running. If none is, remove that file.`
      );
    }
    throw invalid(file, `its lock cannot be created (${error && typeof error.code === 'string' ? error.code : 'error'})`);
  }
  let temporary: string | undefined;
  try {
    const change = decide(readTrustStore(file));
    if (change.store !== null) {
      // A store that a reader would refuse is never written.
      const content = Buffer.from(formatKnownHosts(change.store), 'utf8');
      if (content.length > MAX_SIZE) {
        throw invalid(file, 'it would be larger than 1 MiB');
      }
      temporary = path.join(folder, `${FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
      const fd = fs.openSync(
        temporary,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NO_FOLLOW,
        0o600
      );
      try {
        if (POSIX) {
          fs.fchmodSync(fd, 0o600);
        }
        let written = 0;
        while (written < content.length) {
          written += fs.writeSync(fd, content, written, content.length - written);
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, file);
      temporary = undefined;
      fsyncFolder(folder);
    }
    return change.result;
  } catch (error) {
    if (error instanceof TrustStoreError) {
      throw error;
    }
    if (error instanceof KnownHostsError) {
      throw invalid(file, error.message);
    }
    // An error of the file system; the errors of `decide` pass unchanged.
    if (error && typeof error.syscall === 'string') {
      throw invalid(file, `it cannot be written (${error.code})`);
    }
    throw error;
  } finally {
    if (temporary !== undefined) {
      try {
        fs.unlinkSync(temporary);
      } catch (error) {
        // Nothing to remove.
      }
    }
    fs.closeSync(lockFd);
    try {
      fs.unlinkSync(lock);
    } catch (error) {
      // Already removed.
    }
  }
}
