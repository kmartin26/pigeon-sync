// The operations of `pigeon mcp` that connect: a few at a time, a bounded
// number that waits, and a refusal beyond it.
//
// An address lookup cannot be stopped: it goes on in the thread pool of
// Node.js after its call was cancelled. An operation starts only while the
// lookups in progress in the process, abandoned ones included, and the
// operations that are still connecting (each may start a lookup) are fewer
// than the limit: the process never has more lookups than that.
import { CliError, EXIT_NETWORK } from './errors';

export const MAX_RUNNING = 4;
export const MAX_WAITING = 16;
const RECHECK_DELAY = 250;

export interface Slot {
  // The operation is connected: it starts no other lookup.
  connected(): void;
  // The operation has ended, and nothing of its connection remains.
  release(): void;
}

interface Waiting {
  start(): void;
}

// The lookups in progress in the whole process.
export function lookupsInProgress(): number {
  return process.getActiveResourcesInfo().filter(name => name === 'GetAddrInfoReqWrap').length;
}

export class OperationQueue {
  private running = 0;
  private connecting = 0;
  private readonly waiting: Waiting[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly lookups: () => number = lookupsInProgress) {}

  // Resolves with a slot. `onCancel` registers what to call when the request
  // is cancelled: a request that waits then leaves the queue at once.
  enter(onCancel: (handler: (error: CliError) => void) => () => void): Promise<Slot> {
    return new Promise((resolve, reject) => {
      let cancelled = false;
      let leave = () => undefined as void;
      const waiting: Waiting = {
        start: () => {
          leave();
          resolve(this.slot());
        },
      };
      leave = onCancel(error => {
        cancelled = true;
        const index = this.waiting.indexOf(waiting);
        if (index !== -1) {
          this.waiting.splice(index, 1);
          this.update();
        }
        reject(error);
      });
      if (cancelled) {
        return;
      }
      if (this.waiting.length === 0 && this.canStart()) {
        waiting.start();
        return;
      }
      if (this.waiting.length >= MAX_WAITING) {
        leave();
        reject(new CliError('SERVER_BUSY', 'The server has too many calls in progress.', EXIT_NETWORK));
        return;
      }
      this.waiting.push(waiting);
      this.update();
    });
  }

  private canStart(): boolean {
    return this.running < MAX_RUNNING && this.lookups() + this.connecting < MAX_RUNNING;
  }

  private slot(): Slot {
    this.running += 1;
    this.connecting += 1;
    let connecting = true;
    let released = false;
    const connected = () => {
      if (connecting) {
        connecting = false;
        this.connecting -= 1;
        this.update();
      }
    };
    return {
      connected,
      release: () => {
        if (!released) {
          released = true;
          this.running -= 1;
          connected();
          this.update();
        }
      },
    };
  }

  // Starts what can start. The end of a lookup is not an event: while lookups
  // hold the queue, it is looked at again a little later.
  private update() {
    while (this.waiting.length > 0 && this.canStart()) {
      this.waiting.shift()!.start();
    }
    const held = this.waiting.length > 0 && this.running < MAX_RUNNING;
    if (held && this.timer === undefined) {
      this.timer = setTimeout(() => { // DevSkim: ignore DS172411
        this.timer = undefined;
        this.update();
      }, RECHECK_DELAY);
    } else if (!held && this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
