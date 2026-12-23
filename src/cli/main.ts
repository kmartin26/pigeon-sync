// The entry point of the command line interface (dist/cli.js). The other
// modules of src/cli do not use the process directly.
import * as os from 'os';
import { wantsJson } from './args';
import { Output } from './output';
import type { Interrupt, Interrupts } from './connected';
import { internalErrorOutput, run, RunResult } from './run';

// Nothing but the output of the command goes to stderr: no deprecation or
// other process warning, which code bundled from a dependency could emit.
process.noDeprecation = true;
(process as any).emitWarning = () => undefined;

const argv = process.argv.slice(2);
const json = wantsJson(argv);
let written = false;

// How long the process may live once its output is written, whatever still
// keeps it alive. The timer does not keep the process alive by itself. An
// address lookup in the thread pool of Node.js, which the end of the
// connection does not stop, still delays the end until the system resolver
// answers or gives up: the exit waits for the threads of the pool. The output
// and the exit code are not changed by it.
const WATCHDOG_DELAY = 5000;

// The handlers of a command that connects. Its signal listeners are installed
// while it runs only: the other commands keep the default behavior, and a
// signal received after the output stops the process as usual.
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const handlers = new Set<(reason: Interrupt) => void>();

function notify(reason: Interrupt) {
  Array.from(handlers).forEach(handler => handler(reason));
}

const onSignal = () => notify('signal');

function removeSignalListeners() {
  SIGNALS.forEach(signal => process.removeListener(signal, onSignal));
}

const interrupts: Interrupts = {
  subscribe(handler) {
    if (written) {
      return () => undefined;
    }
    if (handlers.size === 0) {
      SIGNALS.forEach(signal => process.on(signal, onSignal));
    }
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) {
        removeSignalListeners();
      }
    };
  },
};

// One document: the first output is the only one, and its exit code is the
// exit code of the process.
function write(output: Output) {
  if (written) {
    return;
  }
  written = true;
  handlers.clear();
  removeSignalListeners();
  process.exitCode = output.exitCode;
  let pending = 0;
  const flushed = () => {
    pending -= 1;
    if (pending === 0) {
      setTimeout(() => process.exit(output.exitCode), WATCHDOG_DELAY).unref(); // DevSkim: ignore DS172411
    }
  };
  pending += 1;
  if (output.stdout) {
    pending += 1;
    process.stdout.write(output.stdout, flushed);
  }
  if (output.stderr) {
    pending += 1;
    process.stderr.write(output.stderr, flushed);
  }
  flushed();
}

// A reader of stdout that stops early (`pigeon targets | head -1`): stop
// quietly.
function onOutputError(error: any) {
  if (error && error.code === 'EPIPE') {
    process.exit(process.exitCode || 0);
  }
}

process.stdout.on('error', onOutputError);

function onUnexpected() {
  // After the output, nothing changes: the exit code is the one of the
  // document.
  if (written) {
    return;
  }
  // A command that connects closes its connections and ends by its own path.
  if (handlers.size > 0) {
    notify('unexpected');
    return;
  }
  write(internalErrorOutput(json));
}

process.on('uncaughtException', onUnexpected);
process.on('unhandledRejection', onUnexpected);

// Writes the output, or gives the process to a server: it writes many
// documents, and has its own end, so none of the handlers above stays.
function finish(result: RunResult) {
  if (!result.start) {
    write(result);
    return;
  }
  written = true;
  process.stdout.removeListener('error', onOutputError);
  process.removeListener('uncaughtException', onUnexpected);
  process.removeListener('unhandledRejection', onUnexpected);
  result.start();
}

// A deleted current folder makes process.cwd() fail.
function currentFolder(): string | undefined {
  try {
    return process.cwd();
  } catch (error) {
    return undefined;
  }
}

try {
  run({
    argv,
    cwd: currentFolder(),
    home: os.homedir(),
    env: process.env,
    nodeVersion: process.version,
    platform: process.platform,
    interrupts,
  }).then(finish, onUnexpected);
} catch (error) {
  onUnexpected();
}
