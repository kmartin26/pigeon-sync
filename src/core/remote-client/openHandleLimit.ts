import { OnEnd } from '../endEvent';

// The error of ssh2 for the requests that a closed channel will not answer.
const NO_RESPONSE = 'No response from server';
const DEFAULT_LIMIT = 222;
const MIN_LIMIT = 127;

type Callback = (err?: Error | null, ...rest: any[]) => void;
type Kind = 'open' | 'opendir';

// What an opening that waits for its turn checks when it is about to be sent.
export interface OpenGuard {
  // Throws when the opening must not be sent any more.
  beforeSend?: () => void;
  // Gives up the opening while it waits.
  onInactive?: OnEnd;
}

interface Waiting {
  kind: Kind;
  args: any[];
  cb: Callback;
  guard?: OpenGuard;
  leave?: () => void;
}

// A handle that the server granted. Its place is given back once.
interface Entry {
  released: boolean;
}

const limiters = new WeakMap<object, OpenHandleLimiter>();

/**
 * The limit for a value of `limitOpenFilesOnRemote`, or undefined when the
 * option is off.
 */
export function normalizeLimit(value: unknown): number | undefined {
  if (!value) {
    return undefined;
  }
  if (value === true) {
    return DEFAULT_LIMIT;
  }
  const limit = Number(value);
  if (Number.isNaN(limit)) {
    return DEFAULT_LIMIT;
  }
  return Math.max(MIN_LIMIT, Math.floor(limit));
}

function failLater(cb: Callback, error: Error = new Error(NO_RESPONSE)) {
  process.nextTick(() => cb(error));
}

class OpenHandleLimiter {
  private _count = 0;
  private readonly _waiting: Waiting[] = [];
  private readonly _entries = new Map<string, Entry>();
  private _ended = false;
  private _drainScheduled = false;
  private readonly _original: Record<Kind | 'close', (...args: any[]) => any>;

  constructor(private readonly _sftp: any, private readonly _limit: number) {
    this._original = {
      open: _sftp.open,
      opendir: _sftp.opendir,
      close: _sftp.close,
    };
    const end = () => {
      this._ended = true;
      this._failWaiting();
    };
    _sftp.on('end', end);
    _sftp.on('close', end);
    // On a fatal protocol error, ssh2 emits `error` before it closes the
    // channel and fails the pending requests. Without a listener, the error is
    // thrown and that cleanup never runs.
    _sftp.on('error', end);
  }

  install() {
    const sftp = this._sftp;
    const limiter = this;
    sftp.open = function (...args: any[]) {
      return limiter._request('open', args);
    };
    sftp.opendir = function (...args: any[]) {
      return limiter._request('opendir', args);
    };
    sftp.close = function (...args: any[]) {
      return limiter._close(args);
    };
  }

  // ssh2 marks the end of the incoming side before it fails the pending
  // requests, and the outgoing side before it fails them after a fatal error.
  // A request sent from then on would never be answered.
  private get _isEnded(): boolean {
    const sftp = this._sftp;
    return (
      this._ended ||
      sftp.readable === false ||
      (sftp.incoming && sftp.incoming.state !== 'open') ||
      (sftp.outgoing && sftp.outgoing.state !== 'open')
    );
  }

  open(kind: Kind, args: any[], cb: Callback, guard?: OpenGuard) {
    if (this._isEnded) {
      failLater(cb);
      return;
    }

    // A free place goes to the openings that wait first.
    if (this._count < this._limit && this._waiting.length === 0) {
      this._count += 1;
      this._send(kind, args, cb);
      return;
    }

    const waiting: Waiting = { kind, args, cb, guard };
    this._waiting.push(waiting);
    if (guard && guard.onInactive) {
      let isGivenUp = false;
      const leave = guard.onInactive(error => {
        const index = this._waiting.indexOf(waiting);
        if (index >= 0) {
          isGivenUp = true;
          this._waiting.splice(index, 1);
          if (waiting.leave) {
            waiting.leave();
          }
          failLater(cb, error);
        }
      });
      waiting.leave = leave;
      // The signal can come while it subscribes.
      if (isGivenUp) {
        leave();
      }
    }
  }

  private _request(kind: Kind, args: any[]) {
    const cb = args[args.length - 1];
    if (typeof cb !== 'function') {
      return this._original[kind].apply(this._sftp, args);
    }
    this.open(kind, args.slice(0, -1), cb);
  }

  // Sends an opening whose place is taken. A synchronous error gives the place
  // back and is thrown.
  private _send(kind: Kind, args: any[], cb: Callback) {
    const done = (err, handle, ...rest) => {
      if (!err && Buffer.isBuffer(handle)) {
        this._entries.set(handle.toString('hex'), { released: false });
      } else {
        this._release();
      }
      cb(err, handle, ...rest);
    };
    try {
      this._original[kind].apply(this._sftp, [...args, done]);
    } catch (error) {
      this._release();
      throw error;
    }
  }

  private _close(args: any[]) {
    const [handle, cb] = args;
    if (typeof cb !== 'function' || !Buffer.isBuffer(handle)) {
      return this._original.close.apply(this._sftp, args);
    }

    // The entry of the opening that this close ends: the server can give the
    // same bytes to a later opening once it has closed this one.
    const key = handle.toString('hex');
    const entry = this._entries.get(key);
    const release = () => {
      if (entry && !entry.released) {
        entry.released = true;
        if (this._entries.get(key) === entry) {
          this._entries.delete(key);
        }
        this._release();
      }
    };

    if (this._isEnded) {
      release();
      failLater(cb);
      return;
    }

    try {
      this._original.close.call(this._sftp, handle, (err, ...rest) => {
        // A handle whose close failed is not counted any more.
        release();
        cb(err, ...rest);
      });
    } catch (error) {
      release();
      throw error;
    }
  }

  private _release() {
    this._count -= 1;
    this._scheduleDrain();
  }

  // Later than the callback that gave the place back, and than the cleanup of
  // ssh2 that may be calling it.
  private _scheduleDrain() {
    if (this._drainScheduled || this._waiting.length === 0) {
      return;
    }
    this._drainScheduled = true;
    process.nextTick(() => {
      this._drainScheduled = false;
      this._drain();
    });
  }

  private _drain() {
    while (this._waiting.length > 0 && this._count < this._limit) {
      if (this._isEnded) {
        this._failWaiting();
        return;
      }
      const waiting = this._waiting.shift()!;
      if (waiting.leave) {
        waiting.leave();
      }
      const { kind, args, cb, guard } = waiting;
      if (guard && guard.beforeSend) {
        try {
          guard.beforeSend();
        } catch (error) {
          failLater(cb, error);
          continue;
        }
      }
      this._count += 1;
      try {
        this._send(kind, args, cb);
      } catch (error) {
        failLater(cb, error);
      }
    }
  }

  private _failWaiting() {
    this._waiting.splice(0).forEach(waiting => {
      if (waiting.leave) {
        waiting.leave();
      }
      failLater(waiting.cb);
    });
  }
}

/**
 * Keep at most `limit` remote handles, granted or requested, on an SFTP channel
 * of ssh2. An opening over the limit waits until a handle is closed. Once the
 * channel ends, the waiting openings and every new request fail instead of
 * waiting for an answer that would never come.
 */
export function limitOpenHandles(sftp: any, limit: number) {
  const limiter = new OpenHandleLimiter(sftp, limit);
  limiters.set(sftp, limiter);
  limiter.install();
}

/**
 * Open a file on an SFTP channel. When the channel is limited and the opening
 * has to wait, `guard` is checked again just before it is sent, and gives it up
 * while it waits.
 */
export function openGuarded(
  sftp: any,
  args: any[],
  cb: Callback,
  guard?: OpenGuard
) {
  const limiter = limiters.get(sftp);
  if (!limiter) {
    sftp.open(...args, cb);
    return;
  }
  limiter.open('open', args, cb, guard);
}
