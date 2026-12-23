// Qualification of `pigeon mcp` with a name server that does not answer, or
// answers late: an address lookup cannot be stopped, so an abandoned one must
// neither pile up, connect, nor hold the calls that need no network.
//
// Runs in a disposable Linux container whose name server is this process:
//
//   docker run --rm --dns 127.0.0.1 -v "$PWD":/repo:ro -w /repo node:22 \ // DevSkim: ignore DS162092
//     node test/cli/mcp-dns.js [--bin <file>]
//
// Exits with 1 when a check fails.
'use strict';

const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const dgram = require('dgram');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const LOCAL = '127.0.0.1'; // DevSkim: ignore DS162092
const ROOT = path.resolve(__dirname, '../..');
const index = process.argv.indexOf('--bin');
const BIN = index === -1 ? path.join(ROOT, 'dist/cli.js') : path.resolve(process.argv[index + 1]);
const MAX_LOOKUPS = 4;

assert.ok(/^nameserver 127\.0\.0\.1$/m.test(fs.readFileSync('/etc/resolv.conf', 'utf8')), 'run it in a container with --dns 127.0.0.1'); // DevSkim: ignore DS162092

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-mcp-dns-'));
const HOME = path.join(BASE, 'home');
const FOLDER = path.join(HOME, '.config', 'pigeon-sync');
const APP = path.join(BASE, 'app');
const LOOKUPS = path.join(BASE, 'lookups');
const env = { PATH: process.env.PATH, HOME };
const wait = delay => new Promise(resolve => setTimeout(resolve, delay)); // DevSkim: ignore DS172411

// The name server: answers `late.example.test` with the loopback address after
// a delay, and nothing to any other name.
const LATE = 2000;
let queries = 0;
const names = dgram.createSocket('udp4');
names.on('message', (query, from) => {
  queries += 1;
  if (!query.includes('late')) {
    return;
  }
  const question = query.subarray(12);
  const type = query.readUInt16BE(12 + question.indexOf(0) + 1);
  const end = 12 + question.indexOf(0) + 5;
  const header = Buffer.from([query[0], query[1], 0x81, 0x80, 0, 1, 0, type === 1 ? 1 : 0, 0, 0, 0, 0]);
  const answer = type === 1 ? Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, 127, 0, 0, 1]) : Buffer.alloc(0);
  setTimeout(() => names.send(Buffer.concat([header, query.subarray(12, end), answer]), from.port, from.address), LATE); // DevSkim: ignore DS172411
});

let connections = 0;
const target = net.createServer(socket => {
  connections += 1;
  socket.on('error', () => undefined);
});

function start() {
  const child = spawn(process.execPath, [BIN, 'mcp', '--root', APP], {
    env: { ...env, NODE_OPTIONS: `--require ${path.join(__dirname, 'mcp-lookups.js')}`, PIGEON_LOOKUPS: LOOKUPS },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const answers = new Map();
  let rest = '';
  let next = 1;
  child.stdout.setEncoding('utf8').on('data', text => {
    const lines = (rest + text).split('\n');
    rest = lines.pop();
    lines.map(line => JSON.parse(line)).forEach(message => answers.set(message.id, message));
  });
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (method, params) => {
    const id = next;
    next += 1;
    send({ id, method, params });
    return id;
  };
  const answer = async (id, limit) => {
    const deadline = Date.now() + limit;
    while (!answers.has(id)) {
      assert.ok(Date.now() < deadline, `no answer in ${limit} ms`);
      await wait(10);
    }
    return answers.get(id).result;
  };
  return {
    child,
    answer,
    initialize: async () => {
      await answer(request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'dns', version: '0' } }), 5000);
      send({ method: 'notifications/initialized' });
    },
    call: (name, params) => request('tools/call', { name, arguments: params }),
    cancel: id => send({ method: 'notifications/cancelled', params: { requestId: id } }),
    ended: new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal }))),
  };
}

async function main() {
  await new Promise(resolve => names.bind(53, LOCAL, resolve));
  await new Promise(resolve => target.listen(0, LOCAL, resolve));
  const { port } = target.address();
  fs.mkdirSync(path.join(APP, '.vscode'), { recursive: true });
  fs.mkdirSync(FOLDER, { recursive: true, mode: 0o700 });
  // With forceIPv4, the lookup is one of dns.promises, made before ssh2.
  const entry = name => ({
    name, context: name, protocol: 'sftp', host: `${name.replace('4', '')}.example.test`, port, username: name, password: 'fake', remotePath: '/srv', connectTimeout: 60000,
    ...(name.endsWith('4') ? { forceIPv4: true } : {}),
  });
  const targets = ['mute', 'late', 'mute4', 'late4'];
  targets.forEach(name => fs.mkdirSync(path.join(APP, name)));
  fs.writeFileSync(path.join(APP, '.vscode', 'sftp.json'), JSON.stringify(targets.map(entry)));
  const cli = argv => {
    const result = JSON.parse(spawnSync(process.execPath, [BIN, ...argv, '--workspace', APP, '--json'], { env, encoding: 'utf8' }).stdout);
    assert.ok(result.ok, JSON.stringify(result));
    return result;
  };
  const { generateKeyPair } = require('../helper/sshKeys');
  const line = generateKeyPair('ed25519').public.split(' ').slice(0, 2).join(' ');
  const digest = require('crypto').createHash('sha256').update(Buffer.from(line.split(' ')[1], 'base64')).digest('base64').replace(/=+$/, '');
  targets.forEach(name => cli(['trust', '--context', path.join(APP, name), '--key', line, '--fingerprint', `SHA256:${digest}`]));
  const destinations = cli(['targets']).targets.map(item => ({ id: item.destination.id, allow: ['read'] }));
  fs.writeFileSync(path.join(FOLDER, 'destinations.json'), JSON.stringify({ version: 1, destinations }), { mode: 0o600 });

  const server = start();
  await server.initialize();
  const check = context => server.call('check_connection', { workspace: 'app', context });

  // An answer that comes after the cancellation opens no connection.
  const late = Array.from({ length: 4 }, (_, position) => check(position % 2 === 0 ? 'late' : 'late4'));
  await wait(LATE / 2);
  assert.ok(queries > 0, 'no lookup');
  late.forEach(server.cancel);
  await wait(LATE * 3);
  assert.strictEqual(connections, 0, 'a cancelled call connected');
  // One that is not cancelled does: the counter-proof of the count above.
  const kept = ['late', 'late4'].map(check);
  const deadline = Date.now() + LATE * 4;
  while (connections < 2) {
    assert.ok(Date.now() < deadline, 'the calls that are kept never connected');
    await wait(50);
  }
  kept.forEach(server.cancel);
  console.log('ok   an answer after the cancellation opens no connection');

  // Waves of calls that are cancelled: the lookups never pile up, and a call
  // that needs no network answers at once.
  let slowest = 0;
  for (let wave = 0; wave < 8; wave += 1) {
    const calls = Array.from({ length: 10 }, (_, position) => check(wave < 4 ? 'mute' : position % 2 === 0 ? 'mute' : 'mute4'));
    await wait(150);
    const before = Date.now();
    const result = await server.answer(server.call('list_targets', {}), 5000);
    slowest = Math.max(slowest, Date.now() - before);
    assert.strictEqual(result.structuredContent.ok, true);
    calls.forEach(server.cancel);
    await wait(50);
  }
  const most = Number(fs.readFileSync(LOOKUPS, 'utf8'));
  assert.ok(slowest < 1000, `list_targets took ${slowest} ms`);
  assert.strictEqual(most, MAX_LOOKUPS, `${most} lookups at a time`);
  console.log(`ok   ${most} lookups at a time at most; list_targets answers in ${slowest} ms at most`);

  // The process waits for the lookups that it cannot stop.
  const before = Date.now();
  server.child.stdin.end();
  const end = await server.ended;
  const duration = Date.now() - before;
  assert.deepStrictEqual(end, { code: 0, signal: null });
  assert.ok(duration < 45000, `ended after ${duration} ms`);
  console.log(`ok   the server ends ${duration} ms after its stdin, with lookups in progress`);
}

main()
  .then(
    () => 0,
    error => {
      console.error(`FAIL ${error.stack}`);
      return 1;
    }
  )
  .then(code => {
    fs.rmSync(BASE, { recursive: true, force: true });
    process.exit(code);
  });
