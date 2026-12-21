const { EventEmitter } = require('events');
// `src/core` must be loaded first: the modules import each other.
require('../../src/core');
const { default: SSHClient } = require('../../src/core/remote-client/sshClient');
const { default: FTPClient } = require('../../src/core/remote-client/ftpClient');
const { default: logger } = require('../../src/logger');
const { ConnectionSession } = require('../../src/core/session');

const session = new ConnectionSession();

// The host key policy of the ports, as the session uses it.

let count = 0;
let connects;

beforeEach(() => {
  connects = [];
  jest.spyOn(SSHClient.prototype, '_initClient').mockImplementation(() => {
    const client = new EventEmitter();
    client.connect = jest.fn(options => {
      connects.push(options);
      process.nextTick(() => client.emit('ready'));
    });
    client.end = jest.fn();
    client.sftp = jest.fn(cb => cb(null, new EventEmitter()));
    return client;
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function ports(hostKeys) {
  return {
    logger,
    secretPrompt: jest.fn(),
    connectionIndicator: { connecting: jest.fn(), connected: jest.fn() },
    settings: { remote: () => undefined },
    fileCache: { has: () => false, get: () => undefined, set: () => undefined },
    configAccess: { check: () => undefined },
    activeProfile: () => null,
    ...(hostKeys ? { hostKeys } : {}),
  };
}

function sftpOption() {
  return {
    protocol: 'sftp',
    host: `host-${++count}.example.com`,
    port: 22,
    username: 'user',
    password: 'secret',
    remoteTimeOffsetInHours: 0,
  };
}

const trusting = { verify: jest.fn(() => ({ trusted: true })) };

test('without a verifier: unverified() once per connection opened, none for a connection shared', async () => {
  const policy = { verifier: jest.fn(() => undefined), unverified: jest.fn() };
  const option = sftpOption();
  const [first, second] = [{}, {}];
  const fs1 = await session.connect(option, first, ports(policy));
  const fs2 = await session.connect(option, second, ports(policy));
  expect(fs1).toBe(fs2);
  expect(policy.unverified).toHaveBeenCalledTimes(1);
  expect(policy.verifier).toHaveBeenCalledTimes(2);
  expect(Object.prototype.hasOwnProperty.call(connects[0], 'hostVerifier')).toBe(false);
  session.release(first);
  session.release(second);
});

test('with a verifier: the connection is verified, never shared with an unverified one', async () => {
  const option = sftpOption();
  const verified = { verifier: () => trusting, unverified: jest.fn() };
  const unverified = { verifier: () => undefined, unverified: jest.fn() };
  const [a, b] = [{}, {}];
  const fsVerified = await session.connect(option, a, ports(verified));
  expect(typeof connects[0].hostVerifier).toBe('function');
  expect(verified.unverified).not.toHaveBeenCalled();
  const fsUnverified = await session.connect(option, b, ports(unverified));
  expect(fsUnverified).not.toBe(fsVerified);
  expect(connects).toHaveLength(2);
  session.release(a);
  session.release(b);
});

test('ports without a policy: no verification, as before', async () => {
  const owner = {};
  await session.connect(sftpOption(), owner, ports());
  expect(Object.prototype.hasOwnProperty.call(connects[0], 'hostVerifier')).toBe(false);
  session.release(owner);
});

test('FTP: no policy call', async () => {
  jest.spyOn(FTPClient.prototype, '_initClient').mockImplementation(() => {
    const client = new EventEmitter();
    client.connect = jest.fn(() => process.nextTick(() => client.emit('ready')));
    client.end = jest.fn();
    return client;
  });
  const policy = { verifier: jest.fn(), unverified: jest.fn() };
  const owner = {};
  await session.connect({ ...sftpOption(), protocol: 'ftp', port: 21 }, owner, ports(policy));
  expect(policy.verifier).not.toHaveBeenCalled();
  expect(policy.unverified).not.toHaveBeenCalled();
  session.release(owner);
});
