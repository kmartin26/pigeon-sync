// The connection chain of a resolved config, as the core describes it to the
// access policy and in the destination identity, compared with what the SSH
// client of production does with the same config. ssh2 is replaced by fake
// clients, as in sshClientHop.spec.js; the keys are generated at test time.

jest.mock('fs');

const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { generateKeyPair } = require('../helper/sshKeys');
const { vol } = require('memfs');
const { default: SSHClient } = require('../../src/core/remote-client/sshClient');
const localFs = require('../../src/core/localFs').default;
const { readConfigsFromFile, validateConfig, resolveServiceConfig, destinationIdentity } = require('../../src/core/config');

const KEY = generateKeyPair('ed25519').private;
const CONFIG_FILE = '/ws/.vscode/sftp.json';

let connections;
let forwards;
let localReads;
let remoteReads;
let emptyKeys;

beforeEach(() => {
  connections = [];
  forwards = [];
  localReads = [];
  remoteReads = [];
  emptyKeys = new Set();
  jest.spyOn(SSHClient.prototype, '_initClient').mockImplementation(() => {
    const client = new EventEmitter();
    client.connect = jest.fn(option => {
      client.host = option.sock ? option.sock.toHost : option.hostname || option.host;
      // The server that ssh2 reaches: the target of the forwarded socket, or
      // the one it chooses in `connect` (ssh2/lib/client.js).
      connections.push({
        host: option.sock ? option.sock.toHost : option.hostname || option.host || 'localhost',
        port: option.sock ? option.sock.toPort : option.port || 22,
        username: typeof option.username === 'string' ? option.username : option.user,
        // The socket of the agent: ssh2 gets the agent created from the path.
        agent: option.agent && typeof option.agent === 'object' ? option.agent.socketPath : option.agent,
        // The socket forwarded by the preceding connection, if any.
        through: option.sock ? option.sock.from : null,
      });
      process.nextTick(() => client.emit('ready'));
    });
    client.end = jest.fn();
    client.forwardOut = jest.fn((srcHost, srcPort, dstHost, dstPort, cb) => {
      forwards.push([client.host, dstHost]);
      cb(null, Object.assign(new EventEmitter(), { from: client.host, toHost: dstHost, toPort: dstPort }));
    });
    client.sftp = jest.fn(cb =>
      cb(
        null,
        Object.assign(new EventEmitter(), {
          createReadStream: keyPath => {
            remoteReads.push([client.host, keyPath]);
            const stream = Readable.from([Buffer.from(emptyKeys.has(keyPath) ? '' : KEY)]);
            process.nextTick(() => stream.emit('open', Buffer.from('h')));
            return stream;
          },
        })
      )
    );
    return client;
  });
  jest.spyOn(localFs, 'readFile').mockImplementation(async keyPath => {
    localReads.push(keyPath);
    return Buffer.from(KEY);
  });
});

afterEach(() => {
  vol.reset();
  jest.restoreAllMocks();
});

async function resolve(raw) {
  vol.fromJSON({ [CONFIG_FILE]: JSON.stringify(raw), '/ssh_config': '' });
  const [config] = await readConfigsFromFile(CONFIG_FILE);
  const accesses = [];
  const resolved = resolveServiceConfig(
    config,
    { profile: null, workspace: '/ws', localContext: '/ws', validator: validateConfig, suggestProfile: () => false },
    {
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, critical() {} },
      settings: { remote: () => undefined },
      fileCache: { has: () => false, get: () => undefined, set() {} },
      configAccess: { check: access => accesses.push(access) },
    }
  );
  return { resolved, accesses };
}

async function connect(resolved) {
  const { ignore, ...option } = resolved;
  await new SSHClient(option).connect(option, {
    // A connection without a key or an agent asks for a password.
    askForPasswd: jest.fn().mockResolvedValue('test-password'),
    logger: { info() {}, debug() {}, warn() {}, error() {} },
  });
}

function observedChain() {
  return connections.map(({ host, port, username }) => ({
    host: host === undefined ? null : host,
    port,
    username: username === undefined ? null : username,
  }));
}

const keyAccesses = accesses => accesses.filter(access => access.kind === 'privateKey');

test('follows a chain of hops', async () => {
  const { resolved, accesses } = await resolve({
    host: 'root.example.test',
    username: 'root-user',
    remotePath: '/r',
    sshConfigPath: '/ssh_config',
    localPrivateKeyPath: '/local/root',
    hop: [
      { host: 'middle.example.test', username: 'middle-user', privateKeyPath: '/remote/middle' },
      { host: 'end.example.test', port: 2022, username: 'end-user', localPrivateKeyPath: '/local/end' },
    ],
  });

  await connect(resolved);

  expect(destinationIdentity(resolved).chain).toEqual(observedChain());
  // Current behavior of the SSH client: the client of an intermediate hop
  // connects without the socket forwarded by the preceding connection.
  expect(forwards).toEqual([
    ['root.example.test', 'middle.example.test'],
    ['middle.example.test', 'end.example.test'],
  ]);
  expect(connections.map(c => [c.host, c.through])).toEqual([
    ['root.example.test', null],
    ['middle.example.test', null],
    ['end.example.test', 'middle.example.test'],
  ]);
  expect(localReads).toEqual(['/local/root', '/local/end']);
  expect(remoteReads).toEqual([['root.example.test', '/remote/middle']]);
  expect(keyAccesses(accesses)).toEqual([
    { kind: 'privateKey', target: '/local/root' },
    { kind: 'privateKey', target: '/remote/middle', onPrecedingHop: true },
    // Read here only when the key read on the root connection is empty.
    { kind: 'privateKey', target: '/remote/middle' },
    { kind: 'privateKey', target: '/local/end' },
  ]);
});

test('reads an empty key of an intermediate hop again on this machine, as declared', async () => {
  emptyKeys.add('/remote/middle');
  const { resolved, accesses } = await resolve({
    host: 'root.example.test',
    username: 'u',
    remotePath: '/r',
    sshConfigPath: '/ssh_config',
    hop: [
      { host: 'middle.example.test', username: 'u', privateKeyPath: '/remote/middle' },
      { host: 'end.example.test', username: 'u', privateKeyPath: '/remote/end' },
    ],
  });

  await connect(resolved);

  expect(remoteReads).toEqual([
    ['root.example.test', '/remote/middle'],
    ['middle.example.test', '/remote/end'],
  ]);
  expect(localReads).toEqual(['/remote/middle']);
  const declaredLocal = keyAccesses(accesses).filter(a => !a.onPrecedingHop).map(a => a.target);
  const declaredRemote = keyAccesses(accesses).filter(a => a.onPrecedingHop).map(a => a.target);
  localReads.forEach(read => expect(declaredLocal).toContain(read));
  remoteReads.forEach(([, read]) => expect(declaredRemote).toContain(read));
});

test('follows the hops of an intermediate hop, and ignores those of the last one', async () => {
  const { resolved, accesses } = await resolve({
    host: 'root.example.test',
    username: 'root-user',
    remotePath: '/r',
    sshConfigPath: '/ssh_config',
    hop: [
      {
        host: 'middle.example.test',
        username: 'middle-user',
        agent: '/tmp/middle-agent.sock',
        privateKeyPath: '/remote/middle',
        hop: [
          { host: 'nested.example.test', username: 'nested-user', agent: '/tmp/nested-agent.sock', privateKeyPath: '/remote/nested' },
          { host: 'nested-end.example.test', port: 2200, localPrivateKeyPath: 'keys/nested-end' },
        ],
      },
      {
        host: 'end.example.test',
        username: 'end-user',
        privateKeyPath: '/remote/end',
        hop: { host: 'ignored.example.test', agent: '/tmp/ignored-agent.sock' },
      },
    ],
  });

  await connect(resolved);

  const observed = observedChain();
  expect(destinationIdentity(resolved).chain).toEqual(observed);
  expect(observed.map(c => c.host)).toEqual([
    'root.example.test',
    'middle.example.test',
    'nested.example.test',
    'nested-end.example.test',
    'end.example.test',
  ]);
  expect(accesses.filter(a => a.kind === 'agent').map(a => a.target)).toEqual(
    connections.filter(c => c.agent).map(c => c.agent)
  );
  expect(remoteReads).toEqual([
    ['root.example.test', '/remote/middle'],
    ['middle.example.test', '/remote/nested'],
    ['nested-end.example.test', '/remote/end'],
  ]);
  // The path of a nested hop is not resolved: it is read as it is written.
  expect(localReads).toEqual(['keys/nested-end']);
  const declaredLocal = keyAccesses(accesses).filter(a => !a.onPrecedingHop).map(a => a.target);
  const declaredRemote = keyAccesses(accesses).filter(a => a.onPrecedingHop).map(a => a.target);
  localReads.forEach(read => expect(declaredLocal).toContain(read));
  remoteReads.forEach(([, read]) => expect(declaredRemote).toContain(read));
  // Current behavior of the SSH client, as in the first test: only the last
  // connection of each chain uses the forwarded socket.
  expect(connections.map(c => [c.host, c.through])).toEqual([
    ['root.example.test', null],
    ['middle.example.test', null],
    ['nested.example.test', null],
    ['nested-end.example.test', 'nested.example.test'],
    ['end.example.test', 'nested-end.example.test'],
  ]);
});

test('names the server and the user of each connection, with or without a hostname', async () => {
  const { resolved } = await resolve({
    host: 'declared.example.test',
    hostname: 'root.example.test',
    username: 'u',
    remotePath: '/r',
    sshConfigPath: '/ssh_config',
    hop: [
      { host: 'middle-name.example.test', hostname: 'middle.example.test', port: 2022, user: 'middle-user' },
      {},
      { host: 'end.example.test', hostname: 'unused.example.test', port: 2200, user: 'end-user' },
    ],
  });

  await connect(resolved);

  expect(destinationIdentity(resolved).chain).toEqual(observedChain());
  expect(observedChain()).toEqual([
    { host: 'root.example.test', port: 22, username: 'u' },
    { host: 'middle.example.test', port: 2022, username: 'middle-user' },
    { host: 'localhost', port: 22, username: null },
    { host: 'end.example.test', port: 2200, username: 'end-user' },
  ]);
});

test('reads a null hop of an intermediate hop as an empty entry', async () => {
  const { resolved, accesses } = await resolve({
    host: 'root.example.test',
    username: 'u',
    remotePath: '/r',
    sshConfigPath: '/ssh_config',
    hop: [
      { host: 'middle.example.test', hop: [null, { host: 'nested.example.test' }] },
      { host: 'other.example.test', hop: [{ host: 'nested-other.example.test' }, null] },
      { host: 'end.example.test' },
    ],
  });

  await connect(resolved);

  expect(destinationIdentity(resolved).chain).toEqual(observedChain());
  expect(observedChain().map(c => c.host)).toEqual([
    'root.example.test',
    'middle.example.test',
    'localhost',
    'nested.example.test',
    'other.example.test',
    'nested-other.example.test',
    // The target of `forwardOut` is the missing host of the null entry.
    null,
    'end.example.test',
  ]);
  expect(keyAccesses(accesses)).toEqual([]);
});
