// The remote file system of pigeon plan: a view of the one of the connection
// that lists a folder, reads the status of a path without following a link,
// and reads a link, and does nothing else. The view keeps the prototype of the
// connection's file system, so that the core still sees an SFTP file system;
// every other method throws, so that the plan never writes and never reads the
// content of a remote file.
//
// At most `limit` reads run at once; the others wait in a queue, and an end
// rejects them before they are sent. While a read runs, an answer to one of
// the running reads must come within `timeout` milliseconds: each answer
// gives the next one the whole delay again. A read that waits in the queue
// does not count, nor does the work of the planner between two reads.
//
// A folder is listed only if it is still a folder, by `lstat`, just before:
// SFTP lists a folder by its path and follows a link, so a folder replaced by
// a link since the listing of its parent would be listed through that link.
// `lstat` narrows that window to the time between the two requests; it does
// not close it.
import { CliError, EXIT_INTERNAL, EXIT_PLAN } from './errors';
import { FileType } from '../core/fs';
import type { FileSystem } from '../core/fs';

// The reads that the planner makes on the remote side.
export const READS = ['list', 'lstat', 'readlink'];
// The methods without any request that the core calls on a remote file
// system.
const KEPT = ['constructor', 'getClient'];

export const READ_LIMIT = 32;

// The status of SFTP for a missing path.
const NO_SUCH_FILE = 2;

export interface RemoteView {
  fs: FileSystem;
  // Rejects the waiting reads with `error`, and refuses the next ones. The
  // running reads end with the connection.
  end(error: Error): void;
  // The number of reads sent and not answered yet.
  readonly running: number;
}

interface Waiting {
  start(): void;
  reject(error: Error): void;
}

export function createRemoteView(
  remoteFs: FileSystem,
  { limit = READ_LIMIT, timeout, onTimeout }: { limit?: number; timeout: number; onTimeout: () => void }
): RemoteView {
  const view = Object.create(remoteFs);
  let running = 0;
  let ended: Error | null = null;
  let timer: NodeJS.Timeout | undefined;
  const queue: Waiting[] = [];

  const stopTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const armTimer = () => {
    stopTimer();
    timer = setTimeout(() => { // DevSkim: ignore DS172411
      timer = undefined;
      onTimeout();
    }, timeout);
  };

  const answered = () => {
    running -= 1;
    if (ended !== null) {
      return;
    }
    while (running < limit && queue.length > 0) {
      queue.shift()!.start();
    }
    if (running > 0) {
      armTimer();
    } else {
      stopTimer();
    }
  };

  const read = (name: string, args: unknown[]): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const start = () => {
        if (ended !== null) {
          reject(ended);
          return;
        }
        running += 1;
        if (running === 1) {
          armTimer();
        }
        let reading: Promise<unknown>;
        try {
          reading = Promise.resolve((remoteFs as any)[name](...args));
        } catch (error) {
          reading = Promise.reject(error);
        }
        reading.then(
          value => {
            answered();
            resolve(value);
          },
          error => {
            answered();
            reject(error);
          }
        );
      };
      if (ended !== null) {
        reject(ended);
      } else if (running < limit) {
        start();
      } else {
        queue.push({ start, reject });
      }
    });

  // A folder that the planner saw and that is gone, or no longer a folder.
  const changed = () => new CliError('REMOTE_CHANGED', 'A remote folder changed while the plan read it.', EXIT_PLAN);
  const goneAsChanged = (error: any) => {
    throw error && error.code === NO_SUCH_FILE ? changed() : error;
  };
  const list = async (dir: unknown, ...rest: unknown[]) => {
    const stats: any = await read('lstat', [dir]).catch(goneAsChanged);
    if (!stats || stats.type !== FileType.Directory) {
      throw changed();
    }
    return read('list', [dir, ...rest]).catch(goneAsChanged);
  };
  READS.forEach(name => {
    Object.defineProperty(view, name, { value: name === 'list' ? list : (...args: unknown[]) => read(name, args) });
  });

  // Every other method of the prototype chain throws.
  const refused = new Set<string>();
  for (let proto = Object.getPrototypeOf(remoteFs); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    Object.getOwnPropertyNames(proto).forEach(name => {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (descriptor && typeof descriptor.value === 'function' && !READS.includes(name) && !KEPT.includes(name)) {
        refused.add(name);
      }
    });
  }
  Object.getOwnPropertyNames(remoteFs).forEach(name => {
    if (typeof (remoteFs as any)[name] === 'function' && !READS.includes(name) && !KEPT.includes(name)) {
      refused.add(name);
    }
  });
  refused.forEach(name => {
    Object.defineProperty(view, name, {
      value: () => {
        throw new CliError('INTERNAL_ERROR', 'Internal error.', EXIT_INTERNAL);
      },
    });
  });

  return {
    fs: view,
    end(error: Error) {
      if (ended !== null) {
        return;
      }
      ended = error;
      stopTimer();
      queue.splice(0).forEach(waiting => waiting.reject(error));
    },
    get running() {
      return running;
    },
  };
}
