// The entry point of the command line interface (dist/cli.js). The other
// modules of src/cli do not use the process directly.
import * as os from 'os';
import { wantsJson } from './args';
import { Output } from './output';
import { internalErrorOutput, run } from './run';

// Nothing but the output of the command goes to stderr: no deprecation or
// other process warning, which code bundled from a dependency could emit.
process.noDeprecation = true;
(process as any).emitWarning = () => undefined;

const argv = process.argv.slice(2);
const json = wantsJson(argv);
let written = false;

function write(output: Output) {
  written = true;
  process.exitCode = output.exitCode;
  if (output.stdout) {
    process.stdout.write(output.stdout);
  }
  if (output.stderr) {
    process.stderr.write(output.stderr);
  }
}

// A reader of stdout that stops early (`pigeon targets | head -1`): stop
// quietly.
process.stdout.on('error', (error: any) => {
  if (error && error.code === 'EPIPE') {
    process.exit(process.exitCode || 0);
  }
});

function onUnexpected() {
  // One document at most: after a write, only the exit code changes.
  if (written) {
    process.exitCode = 1;
    return;
  }
  write(internalErrorOutput(json));
}

process.on('uncaughtException', onUnexpected);
process.on('unhandledRejection', onUnexpected);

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
  }).then(write, onUnexpected);
} catch (error) {
  onUnexpected();
}
