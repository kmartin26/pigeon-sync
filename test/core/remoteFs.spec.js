const { EventEmitter } = require('events');
const { inspect } = require('util');
const { Readable } = require('stream');
const { generateKeyPair } = require('../helper/sshKeys');
// `src/core` must be loaded first: the modules import each other.
require('../../src/core');
const { default: FileService } = require('../../src/core/fileService');
const { default: SSHClient } = require('../../src/core/remote-client/sshClient');
const { default: localFs } = require('../../src/core/localFs');
const { default: FTPClient } = require('../../src/core/remote-client/ftpClient');
const { default: logger } = require('../../src/logger');
const { createCorePorts } = require('../../src/modules/corePorts');
const { getConnectionIdentity } = require('../../src/core/remoteFs');

// The connections of the extension.
const { session } = createCorePorts();

// Keys are generated at test time, so no private key is committed.
const privateKey = generateKeyPair('ed25519').private;

let bastion;
let bastionCount = 0;
let clients;
let remoteReads;

beforeEach(() => {
  // The session of the extension outlives a test: use another host in each one.
  bastion = `bastion-${++bastionCount}.example.com`;
  clients = [];
  remoteReads = [];

  jest.spyOn(SSHClient.prototype, '_initClient').mockImplementation(() => {
    const client = new EventEmitter();
    client.connect = jest.fn(() => {
      process.nextTick(() => client.emit('ready'));
    });
    client.end = jest.fn();
    client.forwardOut = jest.fn((srcHost, srcPort, dstHost, dstPort, cb) =>
      cb(null, new EventEmitter())
    );
    client.sftp = jest.fn(cb =>
      cb(
        null,
        Object.assign(new EventEmitter(), {
          createReadStream: keyPath => {
            remoteReads.push(keyPath);
            // The read stream of ssh2 tells when the remote file is open.
            const stream = Readable.from([Buffer.from(privateKey)]);
            process.nextTick(() => stream.emit('open', Buffer.from('h')));
            return stream;
          },
        })
      )
    );
    clients.push(client);
    return client;
  });
  jest
    .spyOn(localFs, 'readFile')
    .mockImplementation(async () => Buffer.from(privateKey));
});

afterEach(() => {
  jest.restoreAllMocks();
});

function createService(config) {
  return new FileService('/workspace', '/workspace', {
    protocol: 'sftp',
    host: bastion,
    username: 'jump',
    password: 'bastion-password',
    remotePath: '/remote',
    remoteTimeOffsetInHours: 0,
    ignore: [],
    // Never read the SSH config of the machine that runs the tests.
    sshConfigPath: '/nonexistent/ssh_config',
    ...config,
  }, createCorePorts());
}

function open(config) {
  const service = createService(config);
  return service.getRemoteFileSystem(service.getConfig());
}

// host:port of each server reached through a tunnel.
function tunnels() {
  return clients
    .flatMap(client => client.forwardOut.mock.calls)
    .map(([srcHost, srcPort, dstHost, dstPort]) => `${dstHost}:${dstPort}`)
    .sort();
}

function connectCalls() {
  return clients.flatMap(client => client.connect.mock.calls.map(([option]) => option));
}

const target = { host: 'target.example.com', port: 22, username: 'user', password: 'p' };

describe('connections to different targets', () => {
  const dev = { ...target, host: 'dev.example.com' };
  const prod = { ...target, host: 'prod.example.com' };

  test('profiles with the same bastion and different targets, opened at the same time', async () => {
    const service = createService({ profiles: { dev: { hop: dev }, prod: { hop: prod } } });
    const [devFs, prodFs] = await Promise.all(
      service.getAllConfig().map(config => service.getRemoteFileSystem(config))
    );

    expect(devFs === prodFs).toBe(false);
    expect(tunnels()).toEqual(['dev.example.com:22', 'prod.example.com:22']);
  });

  test('the same profiles, opened one after the other', async () => {
    const service = createService({ profiles: { dev: { hop: dev }, prod: { hop: prod } } });
    const devFs = await service.getRemoteFileSystem(service.getConfig('dev'));
    const prodFs = await service.getRemoteFileSystem(service.getConfig('prod'));

    expect(devFs === prodFs).toBe(false);
    expect(tunnels()).toEqual(['dev.example.com:22', 'prod.example.com:22']);
    // Both connections stay in the cache.
    expect((await service.getRemoteFileSystem(service.getConfig('dev'))) === devFs).toBe(true);
    expect((await service.getRemoteFileSystem(service.getConfig('prod'))) === prodFs).toBe(true);
    expect(tunnels()).toHaveLength(2);
  });

  test('lists of hops with a different last entry', async () => {
    const relay = { ...target, host: 'relay.example.com' };
    const [devFs, prodFs] = await Promise.all([
      open({ hop: [relay, dev] }),
      open({ hop: [relay, prod] }),
    ]);

    expect(devFs === prodFs).toBe(false);
    expect(tunnels()).toEqual([
      'dev.example.com:22',
      'prod.example.com:22',
      'relay.example.com:22',
      'relay.example.com:22',
    ]);
  });

  test('lists with the same hops in another order', async () => {
    const [first, second] = await Promise.all([
      open({ hop: [dev, prod] }),
      open({ hop: [prod, dev] }),
    ]);

    expect(first === second).toBe(false);
  });

  test('two services with a different target', async () => {
    const [devFs, prodFs] = await Promise.all([open({ hop: dev }), open({ hop: prod })]);

    expect(devFs === prodFs).toBe(false);
  });
});

describe('connections to the same target with another identity', () => {
  test.each([
    ['user', { username: 'user' }, { username: 'admin' }],
    ['password', { password: 'a' }, { password: 'b' }],
    ['port', { port: 22 }, { port: 2222 }],
    ['agent', { agent: '/tmp/agent-a' }, { agent: '/tmp/agent-b' }],
    ['key on the previous hop', { privateKeyPath: '/keys/a' }, { privateKeyPath: '/keys/b' }],
    ['local key', { localPrivateKeyPath: '/keys/a' }, { localPrivateKeyPath: '/keys/b' }],
    [
      'same path on the local machine and on the previous hop',
      { localPrivateKeyPath: '/keys/a' },
      { privateKeyPath: '/keys/a' },
    ],
    [
      'passphrase',
      { privateKeyPath: '/keys/a', passphrase: 'a' },
      { privateKeyPath: '/keys/a', passphrase: 'b' },
    ],
    ['predefined answers', { interactiveAuth: ['a'] }, { interactiveAuth: ['b'] }],
  ])('hop with another identity: %s', async (_, a, b) => {
    const [first, second] = await Promise.all([
      open({ hop: { ...target, ...a } }),
      open({ hop: { ...target, ...b } }),
    ]);

    expect(first === second).toBe(false);
    expect(tunnels()).toHaveLength(2);
  });

  test('identity of an intermediate hop', async () => {
    const relay = { ...target, host: 'relay.example.com' };
    const [first, second] = await Promise.all([
      open({ hop: [{ ...relay, username: 'a' }, target] }),
      open({ hop: [{ ...relay, username: 'b' }, target] }),
    ]);

    expect(first === second).toBe(false);
  });

  test('reads each key on the machine of its own configuration', async () => {
    await Promise.all([
      open({ hop: { ...target, localPrivateKeyPath: '/keys/a' } }),
      open({ hop: { ...target, privateKeyPath: '/keys/a' } }),
    ]);

    expect(localFs.readFile.mock.calls).toEqual([['/keys/a']]);
    expect(remoteReads).toEqual(['/keys/a']);
  });

  test('values that only look the same once joined', async () => {
    const [first, second] = await Promise.all([
      open({ username: 'ab', password: 'c' }),
      open({ username: 'a', password: 'bc' }),
    ]);

    expect(first === second).toBe(false);
    expect(connectCalls().map(({ username, password }) => [username, password])).toEqual([
      ['ab', 'c'],
      ['a', 'bc'],
    ]);
  });

  test('values that only differ by their type', () => {
    expect(getConnectionIdentity({ passphrase: true })).not.toBe(
      getConnectionIdentity({ passphrase: 'true' })
    );
    expect(getConnectionIdentity({ hop: null })).not.toBe(getConnectionIdentity({ hop: 'null' }));
    expect(getConnectionIdentity({ a: ['1', '2'] })).not.toBe(
      getConnectionIdentity({ a: ['1,2'] })
    );
    expect(getConnectionIdentity({ a: ['1'] })).not.toBe(getConnectionIdentity({ a: { 0: '1' } }));
  });

  test('values without a readable content are never considered equal', () => {
    const a = new Map([['key', 'a']]);
    const b = new Map([['key', 'a']]);

    expect(getConnectionIdentity({ value: a })).not.toBe(getConnectionIdentity({ value: b }));
    expect(getConnectionIdentity({ value: a })).toBe(getConnectionIdentity({ value: a }));
  });
});

describe('equivalent connections', () => {
  test('opened at the same time share one connection', async () => {
    const [first, second] = await Promise.all([open({ hop: target }), open({ hop: target })]);

    expect(first === second).toBe(true);
    expect(tunnels()).toEqual(['target.example.com:22']);
  });

  test('a hop without a port uses the default one', async () => {
    const { port, ...withoutPort } = target;
    const [first, second] = await Promise.all([open({ hop: withoutPort }), open({ hop: target })]);

    expect(first === second).toBe(true);
    expect(tunnels()).toEqual(['target.example.com:22']);
  });

  test('the order of the options does not matter', async () => {
    const reversed = Object.keys(target)
      .reverse()
      .reduce((hop, key) => ({ ...hop, [key]: target[key] }), {});
    const [first, second] = await Promise.all([open({ hop: target }), open({ hop: reversed })]);

    expect(first === second).toBe(true);
  });
});

describe('closing a connection', () => {
  function createOption(host) {
    return {
      protocol: 'sftp',
      host: bastion,
      port: 22,
      username: 'jump',
      password: 'p',
      remoteTimeOffsetInHours: 0,
      hop: { ...target, host },
    };
  }

  test('keeps the connection to another target', async () => {
    const dev = createOption('dev.example.com');
    const prod = createOption('prod.example.com');
    const devOwner = {};
    const prodOwner = {};
    const devFs = await session.connect(dev, devOwner, createCorePorts());
    const prodFs = await session.connect(prod, prodOwner, createCorePorts());
    session.release(devOwner);

    expect((await session.connect(prod, prodOwner, createCorePorts())) === prodFs).toBe(true);
    expect(prodFs.getClient()._client.end).not.toHaveBeenCalled();
    expect(devFs.getClient()._client.end).toHaveBeenCalled();
    expect((await session.connect(dev, devOwner, createCorePorts())) === devFs).toBe(false);
  });

  test('disposing the service closes its connection', async () => {
    const { port, ...withoutPort } = target;
    const service = createService({ hop: withoutPort });
    const opened = await service.getRemoteFileSystem(service.getConfig());
    service.dispose();

    expect(opened.getClient()._client.end).toHaveBeenCalled();
    const reloaded = createService({ hop: withoutPort });
    expect((await reloaded.getRemoteFileSystem(reloaded.getConfig())) === opened).toBe(false);
  });
});

describe('connection identity', () => {
  const option = {
    host: 'host-value',
    username: 'user-value',
    password: 'password-value',
    hop: [{ host: 'hop-value', passphrase: 'passphrase-value', interactiveAuth: ['answer-value'] }],
  };

  test('contains no value of the configuration', () => {
    const identity = getConnectionIdentity(option);

    expect(getConnectionIdentity({ ...option })).toBe(identity);
    expect(identity).toMatch(/^[0-9a-f]{64}$/);
  });

  test('cannot be compared with the one of another load of the module', () => {
    const identity = getConnectionIdentity(option);
    jest.resetModules();
    require('../../src/core');
    const otherLoad = require('../../src/core/remoteFs');

    expect(otherLoad.getConnectionIdentity(option)).not.toBe(identity);
  });
});

describe('FileService hop', () => {
  test('completes the port of every hop and keeps the original configuration', () => {
    const hop = [{ host: 'a', username: 'u', localPrivateKeyPath: 'key' }, { host: 'b', port: 2222 }];
    const config = createService({ hop }).getConfig();

    expect(config.hop).toEqual([
      { host: 'a', username: 'u', port: 22, localPrivateKeyPath: expect.any(String) },
      { host: 'b', port: 2222 },
    ]);
    expect(hop[0]).toEqual({ host: 'a', username: 'u', localPrivateKeyPath: 'key' });
  });

  test('an empty hop stays empty', () => {
    expect(createService({ hop: {} }).getConfig().hop).toEqual({});
    expect(createService({ hop: [] }).getConfig().hop).toEqual([]);
    expect(createService({}).getConfig().hop).toBeUndefined();
  });
});

describe('FTP debug log', () => {
  test('masks the arguments of the login commands', async () => {
    let debug;
    jest.spyOn(FTPClient.prototype, '_initClient').mockImplementation(() => {
      const client = new EventEmitter();
      client.connect = jest.fn(option => {
        debug = option.debug;
        process.nextTick(() => client.emit('ready'));
      });
      client.end = jest.fn();
      return client;
    });
    const log = jest.spyOn(logger, 'debug').mockImplementation(() => {});

    // A short timeout: its timer would keep Jest running.
    await open({
      protocol: 'ftp',
      port: 21,
      username: 'ftp-user',
      password: 'ftp-secret',
      connectTimeout: 10,
    });
    // `ftpClient.ts` logs the commands as they are, the ftp library quotes them.
    debug('[connection] > USER ftp-user');
    debug('[connection] > PASS ftp-secret');
    debug(`[connection] > ${inspect('PASS ftp-secret')}`);
    debug('[connection] > CWD /remote');
    // A piece of a reply that starts like a command.
    debug(`[connection] < ${inspect('PASS is unavailable')}`);

    const lines = log.mock.calls.map(args => args.join(' '));
    expect(lines).toEqual([
      '> USER ******',
      '> PASS ******',
      "> 'PASS ******'",
      '> CWD /remote',
      "< 'PASS is unavailable'",
    ]);
  });
});
