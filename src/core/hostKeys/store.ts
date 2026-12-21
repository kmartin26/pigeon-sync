import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { KnownHosts, KnownHostsError, formatKnownHosts, parseKnownHosts } from './knownHosts';
import {
  ensureFolder,
  FILE,
  fsyncFolder,
  invalid,
  MAX_SIZE,
  NO_FOLLOW,
  POSIX,
  readProtected,
  readStoreAt,
  TrustStoreError,
} from './protectedFile';

// The trust store: the host keys that the user trusts, in a file of the user's
// configuration folder, outside of any workspace (see protectedFile.ts).

export {
  readProtectedText,
  TrustStoreError,
  TrustStoreErrorCode,
  trustStorePath,
} from './protectedFile';

// The text of the store as known hosts. A line that is not a plain server name
// with a supported key makes the store invalid.
function parseStore(file: string) {
  return (text: string | null): KnownHosts => {
    try {
      return parseKnownHosts(text === null ? '' : text);
    } catch (error) {
      if (error instanceof KnownHostsError) {
        throw invalid(file, error.message);
      }
      throw error;
    }
  };
}

// Reads the trust store. A missing folder or file is an empty store. Throws a
// TrustStoreError when the store cannot be trusted: a symbolic link, a mode
// that lets other users in, another owner, an error of the file system, or a
// line that is not a plain server name with a supported key.
export function readTrustStore(file: string): KnownHosts {
  return readProtected(file, parseStore(file));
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
  let real: string;
  try {
    real = ensureFolder(file);
  } catch (error) {
    if (error instanceof TrustStoreError) {
      throw error;
    }
    throw invalid(file, `its folder cannot be created (${error && typeof error.code === 'string' ? error.code : 'error'})`);
  }
  const folder = path.dirname(real);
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
    const change = decide(readStoreAt(file, () => real, parseStore(file)));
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
      fs.renameSync(temporary, real);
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
