// Runs one process of the command line interface for test/cli/qualification.js,
// which waits for this process with spawnSync. The command runs here
// asynchronously, so that this process can, meanwhile:
//
// - serve fake TCP servers on the loopback address: `mute` accepts and never answers,
//   `banner` sends an SSH banner and closes, `proxy` forwards to an SSH server
//   and never closes the side of the command, even when the server ends;
// - with `proxy.after` ({ bytes, action }), once the proxy has forwarded
//   `bytes` bytes from the server to the command: `cut` closes both sides at
//   once, `stall` stops forwarding in both directions without closing, and
//   `signal` sends the signal of the spec;
// - send a signal to the process group of the command, a delay after its
//   start or after its first connection to the mute server.
//
// The command runs in a new session (no controlling terminal), with a stdin
// that stays open and receives nothing: a command that waits for an answer
// never ends, and the timeout reports it.
//
//   node test/cli/runner.js <JSON spec>
//
// Writes one JSON document: the status, the signal and the outputs of the
// command, the times (milliseconds from the start) of its last output, of the
// signal and of its end, and the bytes that the proxy forwarded from the
// server (`proxyBytes`) and when its action ran (`actionAt`). This file is not loaded by the command.
'use strict';

const { spawn } = require('child_process');
const net = require('net');

const spec = JSON.parse(process.argv[2]);
const LOCAL = '127.0.0.1'; // DevSkim: ignore DS162092
const start = Date.now();
const elapsed = () => Date.now() - start;

const servers = [];
const sockets = new Set();
let child = null;
let signalAt = null;
let signalTimer = null;
let proxyBytes = 0;
let actionAt = null;

function keep(socket) {
  sockets.add(socket);
  socket.on('error', () => undefined);
  socket.on('close', () => sockets.delete(socket));
}

function sendSignal() {
  if (signalAt !== null || child === null || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  signalAt = elapsed();
  try {
    // The group: under strace, the command and strace, which ignores it.
    process.kill(-child.pid, spec.signal.name);
  } catch (error) {
    // Already ended.
  }
}

function listen(port, onConnection, options = {}) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(options, socket => {
      keep(socket);
      onConnection(socket);
    });
    server.on('error', reject);
    server.listen(port, LOCAL, () => resolve(server));
    servers.push(server);
  });
}

async function startServers() {
  const wanted = spec.servers || {};
  if (wanted.mute) {
    await listen(wanted.mute, () => {
      if (spec.signal && spec.signal.after === 'connect' && signalTimer === null) {
        signalTimer = setTimeout(sendSignal, spec.signal.delay || 0); // DevSkim: ignore DS172411
      }
    });
  }
  if (wanted.banner) {
    await listen(wanted.banner, socket => socket.end('SSH-2.0-OpenSSH_9.6\r\n'));
  }
  if (wanted.proxy) {
    const after = wanted.proxy.after;
    await listen(
      wanted.proxy.port,
      socket => {
        const upstream = net.connect(wanted.proxy.target.port, wanted.proxy.target.host);
        keep(upstream);
        let stalled = false;
        socket.on('data', chunk => {
          if (!stalled) {
            upstream.write(chunk);
          }
        });
        upstream.on('data', chunk => {
          if (stalled) {
            return;
          }
          if (after && actionAt === null && proxyBytes + chunk.length >= after.bytes) {
            // The part of the chunk up to the limit goes through, then the
            // action runs.
            const part = chunk.subarray(0, after.bytes - proxyBytes);
            proxyBytes += part.length;
            socket.write(part);
            actionAt = elapsed();
            if (after.action === 'cut') {
              socket.destroy();
              upstream.destroy();
            } else if (after.action === 'stall') {
              stalled = true;
            } else if (after.action === 'signal') {
              sendSignal();
            }
            if (after.action === 'signal') {
              const rest = chunk.subarray(part.length);
              proxyBytes += rest.length;
              socket.write(rest);
            }
            return;
          }
          proxyBytes += chunk.length;
          socket.write(chunk);
        });
      },
      { allowHalfOpen: true }
    );
  }
}

function finish(result) {
  clearTimeout(signalTimer);
  sockets.forEach(socket => socket.destroy());
  servers.forEach(server => server.close());
  process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0));
}

async function main() {
  await startServers();
  const stdout = [];
  const stderr = [];
  let lastOutputAt = null;
  child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => undefined);
  child.stdout.on('data', chunk => {
    stdout.push(chunk);
    lastOutputAt = elapsed();
  });
  child.stderr.on('data', chunk => {
    stderr.push(chunk);
    lastOutputAt = elapsed();
  });
  if (spec.signal && spec.signal.after === 'start') {
    signalTimer = setTimeout(sendSignal, spec.signal.delay || 0); // DevSkim: ignore DS172411
  }
  let timedOut = false;
  const timeout = setTimeout(() => { // DevSkim: ignore DS172411
    timedOut = true;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      // Already ended.
    }
  }, spec.timeout || 20000);
  child.on('error', error => {
    clearTimeout(timeout);
    finish({ error: error.message });
  });
  child.on('exit', () => {
    child.exitAt = elapsed();
  });
  child.on('close', (status, signal) => {
    clearTimeout(timeout);
    finish({
      status,
      signal,
      timedOut,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
      lastOutputAt,
      signalAt,
      exitAt: child.exitAt === undefined ? elapsed() : child.exitAt,
      proxyBytes,
      actionAt,
    });
  });
}

main().catch(error => finish({ error: error.message }));
