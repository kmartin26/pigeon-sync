import * as fs from 'fs';
import * as path from 'path';

// The save handler and the file watcher both react to one save in the editor,
// and the watcher also sees the local write of a download. Those events arrive
// within a few seconds of the transfer that already covers them.
const RECORD_TTL = 10 * 1000;
const MAX_RECORDS = 1000;

interface Signature {
  mtimeMs: number;
  size: number;
}

interface SyncRecord extends Signature {
  at: number;
}

interface Flight {
  fsPath: string;
  run: () => Promise<void>;
  dirty: boolean;
  promise: Promise<void>;
}

const flights = new Map<string, Flight>();
const records = new Map<string, SyncRecord>();

// The save handler resolves the real path while the watcher reports the path of
// its URI, so the same file can come with a different drive letter or name case.
export function toKey(fsPath: string, platform: string = process.platform): string {
  const normalized = (platform === 'win32' ? path.win32 : path.posix).normalize(fsPath);
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

function remember(key: string, signature: Signature) {
  if (records.size >= MAX_RECORDS) {
    const now = Date.now();
    records.forEach((record, recordKey) => {
      if (now - record.at >= RECORD_TTL) {
        records.delete(recordKey);
      }
    });
  }

  records.set(key, { mtimeMs: signature.mtimeMs, size: signature.size, at: Date.now() });
}

function isRemembered(key: string, signature: Signature): boolean {
  const record = records.get(key);
  if (!record) {
    return false;
  }

  if (Date.now() - record.at >= RECORD_TTL) {
    records.delete(key);
    return false;
  }

  return record.mtimeMs === signature.mtimeMs && record.size === signature.size;
}

// Returns null when the file is gone, and undefined when it has no usable
// signature (a directory, or a file that can't be inspected).
async function readSignature(fsPath: string): Promise<Signature | null | undefined> {
  try {
    const stat = await fs.promises.stat(fsPath);
    return stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : undefined;
  } catch (error) {
    return error && error.code === 'ENOENT' ? null : undefined;
  }
}

async function uploadOnce(key: string, flight: Flight) {
  // Read the signature before the upload reads the file: a change made during
  // the upload then has another signature and is uploaded by the next pass.
  const signature = await readSignature(flight.fsPath);
  if (signature === null) {
    return;
  }

  if (signature && isRemembered(key, signature)) {
    return;
  }

  await flight.run();

  // A filesystem that stores whole seconds can't tell two quick writes of the
  // same size apart. Uploading twice is better than missing a change.
  if (signature && signature.mtimeMs % 1000 !== 0) {
    remember(key, signature);
  }
}

async function drain(key: string, flight: Flight) {
  let lastError;
  try {
    do {
      flight.dirty = false;
      lastError = undefined;
      try {
        await uploadOnce(key, flight);
      } catch (error) {
        lastError = error;
      }
    } while (flight.dirty);
  } finally {
    if (flights.get(key) === flight) {
      flights.delete(key);
    }
  }

  if (lastError) {
    throw lastError;
  }
}

/**
 * Upload a file for an automatic trigger (save in the editor, file watcher).
 * One version of a file is uploaded once, and two uploads of the same path
 * never run at the same time.
 */
export function requestUpload(fsPath: string, run: () => Promise<void>): Promise<void> {
  const key = toKey(fsPath);
  const running = flights.get(key);
  if (running) {
    // The running upload may have read the file before this change. The caller
    // that started it reports its failure.
    running.fsPath = fsPath;
    running.run = run;
    running.dirty = true;
    return running.promise.catch(() => undefined);
  }

  const flight: Flight = { fsPath, run, dirty: false, promise: Promise.resolve() };
  // Register before the first await, so that a second trigger joins this one.
  flights.set(key, flight);
  flight.promise = drain(key, flight);
  return flight.promise;
}

export function isUploadPending(fsPath: string): boolean {
  return flights.has(toKey(fsPath));
}

/**
 * Remember the local file that a download has just written, so that the
 * watcher event for that write does not upload it back.
 */
export function noteDownloaded(fsPath: string) {
  const key = toKey(fsPath);
  try {
    const stat = fs.statSync(fsPath);
    remember(key, { mtimeMs: stat.mtimeMs, size: stat.size });
  } catch (error) {
    records.delete(key);
  }
}

export function reset() {
  flights.clear();
  records.clear();
}
