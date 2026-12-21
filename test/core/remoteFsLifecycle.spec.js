const { EventEmitter } = require('events');
const { PassThrough, Readable, Writable } = require('stream');
const { inspect } = require('util');
const { generateKeyPair } = require('../helper/sshKeys');
const { SFTP } = require('ssh2/lib/protocol/SFTP');
// `src/core` must be loaded first: the modules import each other.
const { TransferTask, TransferDirection, FileType } = require('../../src/core');
const { default: FileService } = require('../../src/core/fileService');
const { default: SSHClient } = require('../../src/core/remote-client/sshClient');
const { default: FTPClient } = require('../../src/core/remote-client/ftpClient');
const { default: RemoteClient } = require('../../src/core/remote-client/remoteClient');
const { default: localFs } = require('../../src/core/localFs');
const { default: app } = require('../../src/app');
const host = require('../../src/host');
const { default: logger } = require('../../src/logger');
const { createCorePorts } = require('../../src/modules/corePorts');
const { ConnectionSession } = require('../../src/core/session');

// Keys are generated at test time, so no private key is committed.
const encryptedKey = generateKeyPair('ed25519', {
  passphrase: 'secret',
  cipher: 'aes256-ctr',
  rounds: 1,
}).private;

// A client whose events are all sent by the test.
class FakeClient extends EventEmitter {
  constructor() {
    super();
    this.connect = jest.fn();
    this.end = jest.fn();
    this.destroy = jest.fn();
    // The commands of an FTP client.
    this._queue = [];
    this.sftp = jest.fn(cb => {
      this.sftpOpened = cb;
    });
    this.forwardOut = jest.fn((srcHost, srcPort, dstHost, dstPort, cb) => {
      this.tunnelOpened = cb;
    });
  }

  get isEnded() {
    return this.end.mock.calls.length > 0;
  }

  // Ended without waiting for the commands in progress (FTP).
  get isDropped() {
    return this.destroy.mock.calls.length > 0;
  }

  // The SSH connection is authenticated and its SFTP channel is open.
  async open(sftp = new EventEmitter()) {
    this.emit('ready');
    await flush();
    this.sftpOpened(null, sftp);
    await flush();
  }
}

let count = 0;
let server;
let clients;
let prompts;

beforeEach(() => {
  app.state.subscribe(() => undefined);
  // The session of the extension outlives a test: use another host in each one.
  server = `server-${++count}.example.com`;
  clients = [];
  prompts = [];
  const createClient = () => {
    const client = new FakeClient();
    clients.push(client);
    return client;
  };
  jest.spyOn(SSHClient.prototype, '_initClient').mockImplementation(createClient);
  jest.spyOn(FTPClient.prototype, '_initClient').mockImplementation(createClient);
  jest.spyOn(localFs, 'readFile').mockImplementation(async () => Buffer.from(encryptedKey));
  jest.spyOn(host, 'promptForPassword').mockImplementation(
    message => new Promise(answer => prompts.push({ message, answer }))
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  app.state.profile = null;
});

// Run everything that does not wait for an event of the test.
function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

const failed = expect.stringMatching(/^failed: /);

function createService(config, ports = createCorePorts()) {
  return new FileService('/workspace', '/workspace', {
    protocol: 'sftp',
    host: server,
    username: 'user',
    password: 'p',
    remotePath: '/remote',
    remoteTimeOffsetInHours: 0,
    ignore: [],
    // Never read the SSH config of the machine that runs the tests.
    sshConfigPath: '/nonexistent/ssh_config',
    ...config,
  }, ports);
}

// Start to open a connection. `state()` tells what its caller got so far:
// `pending`, `open` or the message of the error.
function start(service, profile) {
  const promise = service.getRemoteFileSystem(service.getConfig(profile));
  let result = 'pending';
  promise.then(
    () => {
      result = 'open';
    },
    error => {
      result = `failed: ${error.message}`;
    }
  );
  const state = async () => {
    await flush();
    return result;
  };
  return { promise, state };
}

async function open(service, profile, sftp) {
  const index = clients.length;
  const { promise } = start(service, profile);
  await flush();
  await clients[index].open(sftp);
  return promise;
}

// The client of a file system, without printing the whole object on a failure.
function clientOf(fs) {
  return clients.indexOf(fs.getClient()._client);
}

describe('events of an old connection', () => {
  test('a late close keeps the new connection', async () => {
    const service = createService();
    await open(service);
    const [a] = clients;
    a.emit('end');
    const newFs = await open(service);
    const b = clients[1];
    a.emit('close');

    expect(b.isEnded).toBe(false);
    expect((await start(service).promise) === newFs).toBe(true);
    expect(clients).toHaveLength(2);
  });

  test('a late close keeps the new connection that is still opening', async () => {
    const service = createService();
    await open(service);
    const [a] = clients;
    a.emit('end');
    const first = start(service);
    await flush();
    a.emit('close');
    const second = start(service);
    await flush();

    // Both callers wait for the same connection.
    expect(clients).toHaveLength(2);
    await clients[1].open();
    expect((await first.promise) === (await second.promise)).toBe(true);
    expect(clients[1].isEnded).toBe(false);
  });

  test('a late failure keeps the new connection', async () => {
    const service = createService();
    const first = start(service);
    await flush();
    const [a] = clients;
    a.emit('end');
    await flush();
    const newFs = await open(service);
    a.emit('error', new Error('late'));

    expect(await first.state()).toEqual(failed);
    expect(clients[1].isEnded).toBe(false);
    expect((await start(service).promise) === newFs).toBe(true);
    expect(clients).toHaveLength(2);
  });

  test('a late failure keeps the new connection that is still opening', async () => {
    const service = createService();
    start(service);
    await flush();
    const [a] = clients;
    a.emit('end');
    await flush();
    const second = start(service);
    await flush();
    a.emit('error', new Error('late'));
    await flush();

    expect(clients[1].isEnded).toBe(false);
    await clients[1].open();
    expect(clientOf(await second.promise)).toBe(1);
  });

  test('a late success is not delivered', async () => {
    const service = createService();
    const first = start(service);
    await flush();
    const [a] = clients;
    a.emit('end');
    await flush();
    await open(service);
    a.emit('ready');
    await flush();
    if (a.sftpOpened) {
      a.sftpOpened(null, new EventEmitter());
    }

    expect(await first.state()).toEqual(failed);
    expect(clients[1].isEnded).toBe(false);
    expect(clientOf(await start(service).promise)).toBe(1);
  });

  test('an old connection is closed, whatever the number of its events', async () => {
    const service = createService();
    await open(service);
    const [a] = clients;
    // Like a socket that fails: each call to end() can report the close again.
    a.end.mockImplementation(() => {
      if (a.end.mock.calls.length < 5) {
        a.emit('close');
      }
    });
    a.emit('error', new Error('reset'));
    a.emit('end');
    a.emit('close');

    expect(a.end).toHaveBeenCalledTimes(1);
  });
});

describe('connection closed before it is ready', () => {
  test('by the server, without an error', async () => {
    const service = createService();
    const { state } = start(service);
    await flush();
    clients[0].emit('close');

    expect(await state()).toEqual(failed);
    // The next attempt is a new one.
    expect(clientOf(await open(service))).toBe(1);
  });

  test('by the server, after an error: reports the error', async () => {
    const service = createService();
    const { state } = start(service);
    await flush();
    // Like a socket, which emits both in a row.
    clients[0].emit('error', new Error('connect ECONNREFUSED'));
    clients[0].emit('close');

    expect(await state()).toBe(`failed: [${server}]: connect ECONNREFUSED`);
    expect(clientOf(await open(service))).toBe(1);
  });

  test('by the service', async () => {
    const service = createService();
    const { state } = start(service);
    await flush();
    service.dispose();

    expect(await state()).toEqual(failed);
    expect(clients[0].isEnded).toBe(true);

    await clients[0].open().catch(() => undefined);
    expect(await state()).toEqual(failed);
    expect(clientOf(await open(createService()))).toBe(1);
  });

  test('by the service, in the same turn as its opening', async () => {
    const service = createService();
    const { state } = start(service);
    await flush();
    clients[0].emit('ready');
    await flush();
    clients[0].sftpOpened(null, new EventEmitter());
    service.dispose();

    expect(await state()).toEqual(failed);
    expect(clients[0].isEnded).toBe(true);
  });

  test('during the password prompt', async () => {
    const service = createService({ password: undefined });
    const { state } = start(service);
    await flush();
    expect(prompts).toHaveLength(1);
    service.dispose();

    expect(await state()).toEqual(failed);
    prompts[0].answer('p');
    await flush();
    expect(clients[0].connect).not.toHaveBeenCalled();
  });

  test('during the passphrase prompt', async () => {
    const service = createService({ password: undefined, localPrivateKeyPath: '/keys/a' });
    const { state } = start(service);
    await flush();
    expect(prompts).toHaveLength(1);
    service.dispose();

    expect(await state()).toEqual(failed);
    prompts[0].answer('secret');
    await flush();
    expect(clients[0].connect).not.toHaveBeenCalled();
  });

  test.each(['by the server', 'by the service'])(
    'during a keyboard-interactive prompt, %s',
    async closedBy => {
      const service = createService({ password: undefined, interactiveAuth: true });
      const { state } = start(service);
      await flush();
      const finish = jest.fn();
      clients[0].emit('keyboard-interactive', '', '', '', [{ prompt: 'Code:' }], finish);
      await flush();
      expect(prompts).toHaveLength(1);
      if (closedBy === 'by the server') {
        clients[0].emit('close');
      } else {
        service.dispose();
      }

      expect(await state()).toEqual(failed);
      expect(clients[0].isEnded).toBe(true);
      prompts[0].answer('123456');
      await flush();
      expect(finish).not.toHaveBeenCalled();
    }
  );

  test('when a prompt fails', async () => {
    host.promptForPassword.mockRejectedValue(new Error('no prompt'));
    const { state } = start(createService({ password: undefined, interactiveAuth: true }));
    await flush();
    clients[0].emit('keyboard-interactive', '', '', '', [{ prompt: 'Code:' }], jest.fn());

    expect(await state()).toBe('failed: no prompt');
  });

  test('by the service, while the SFTP channel opens', async () => {
    const service = createService();
    const { state } = start(service);
    await flush();
    clients[0].emit('ready');
    await flush();
    service.dispose();

    expect(await state()).toEqual(failed);
    expect(clients[0].isEnded).toBe(true);
    clients[0].sftpOpened(null, new EventEmitter());
    expect(await state()).toEqual(failed);
    expect(clientOf(await open(createService()))).toBe(1);
  });

  test('by the server, while the SFTP channel opens', async () => {
    const service = createService();
    const { state } = start(service);
    await flush();
    clients[0].emit('ready');
    await flush();
    clients[0].emit('close');

    expect(await state()).toEqual(failed);
    expect(clientOf(await open(service))).toBe(1);
  });

  test('after a failure, the next attempt can succeed', async () => {
    const service = createService();
    const { state } = start(service);
    await flush();
    clients[0].emit('error', new Error('refused'));

    expect(await state()).toBe(`failed: [${server}]: refused`);
    expect(clients[0].isEnded).toBe(true);
    const fs = await open(service);
    expect(clientOf(fs)).toBe(1);
    expect((await start(service).promise) === fs).toBe(true);
  });
});

// The end of an opening takes several promises. Close the connection between
// each of them: it must never stay in the cache.
describe('connection closed while its opening ends', () => {
  const steps = Array.from({ length: 20 }, (_, index) => index);

  async function runPromises(number) {
    for (let index = 0; index < number; index++) {
      await undefined;
    }
  }

  // Tell whether the caller was given the connection before it was closed.
  async function closeAfter(number, close) {
    const service = createService();
    const { promise, state } = start(service);
    await flush();
    const client = clients[clients.length - 1];
    client.emit('ready');
    await flush();
    client.sftpOpened(null, new EventEmitter());
    await runPromises(number);
    const isDelivered = !inspect(promise).includes('<pending>');
    close(service, client);
    expect(client.isEnded).toBe(true);
    return { isDelivered, state: await state() };
  }

  test.each(steps)('by the server, after %d promises', async number => {
    const opened = jest.spyOn(app.sftpBarItem, 'reset');
    let isOpen;
    const { state } = await closeAfter(number, (service, client) => {
      isOpen = opened.mock.calls.length > 0;
      client.emit('close');
    });

    expect(state).toEqual(isOpen ? 'open' : failed);
    expect(clientOf(await open(createService()))).toBe(1);
  });

  test.each(steps)('by the service, after %d promises', async number => {
    const { isDelivered, state } = await closeAfter(number, service => service.dispose());

    expect(state).toEqual(isDelivered ? 'open' : failed);
    expect(clientOf(await open(createService()))).toBe(1);
  });

  test('by the service: both outcomes are tested', async () => {
    const before = await closeAfter(0, service => service.dispose());
    expect(before).toEqual({ isDelivered: false, state: failed });
    const after = await closeAfter(steps.length - 1, service => service.dispose());
    expect(after).toEqual({ isDelivered: true, state: 'open' });
  });

  test.each(steps)('by a hop, after %d promises', async number => {
    const { state } = start(createService({ hop: { host: 'target', password: 'p' } }));
    await flush();
    const bastion = clients[1];
    bastion.emit('ready');
    await flush();
    bastion.sftpOpened(null, new EventEmitter());
    await runPromises(number);
    bastion.emit('close');

    expect(await state()).toEqual(failed);
    expect(bastion.isEnded).toBe(true);
  });

  test.each(steps)('by the service, %d promises after the tunnel is open', async number => {
    const service = createService({ hop: { host: 'target', password: 'p' } });
    const { state } = start(service);
    await flush();
    const [target, bastion] = clients;
    await bastion.open();
    bastion.tunnelOpened(null, new EventEmitter());
    await runPromises(number);
    service.dispose();
    await flush();

    expect(await state()).toEqual(failed);
    // The target is either not connected or closed after its connection.
    const [connection] = target.connect.mock.invocationCallOrder;
    const [end] = target.end.mock.invocationCallOrder;
    expect(connection === undefined || connection < end).toBe(true);
  });
});

describe('connection with a hop closed before it is ready', () => {
  // The client of the target is created first.
  const TARGET = 0;
  const BASTION = 1;
  const hop = { host: 'target', username: 'user', localPrivateKeyPath: '/keys/target' };

  async function openBastion(service) {
    const attempt = start(service);
    await flush();
    await clients[BASTION].open();
    return attempt;
  }

  test('when the hop is closed', async () => {
    const { state } = start(createService({ hop }));
    await flush();
    clients[BASTION].emit('close');

    expect(await state()).toEqual(failed);
  });

  test('by the service, while the hop opens', async () => {
    const service = createService({ hop });
    const { state } = start(service);
    await flush();
    service.dispose();

    expect(await state()).toEqual(failed);
    expect(clients[BASTION].isEnded).toBe(true);
  });

  test('by the service, while the tunnel opens', async () => {
    const service = createService({ hop });
    const { state } = await openBastion(service);
    expect(clients[BASTION].forwardOut).toHaveBeenCalled();
    service.dispose();

    expect(await state()).toEqual(failed);
    expect(clients[BASTION].isEnded).toBe(true);
    clients[BASTION].tunnelOpened(null, new EventEmitter());
    await flush();
    expect(prompts).toHaveLength(0);
    expect(clients[TARGET].connect).not.toHaveBeenCalled();
  });

  test('by the service, before the next hop is created', async () => {
    const service = createService({ hop: [{ ...hop, host: 'relay' }, hop] });
    const { state } = await openBastion(service);
    service.dispose();
    clients[BASTION].tunnelOpened(null, new EventEmitter());

    expect(await state()).toEqual(failed);
    expect(clients).toHaveLength(2);
  });

  test.each(['the hop', 'the service'])(
    'by %s, during the passphrase prompt of the target',
    async closedBy => {
      const service = createService({ hop });
      const { state } = await openBastion(service);
      clients[BASTION].tunnelOpened(null, new EventEmitter());
      await flush();
      expect(prompts).toHaveLength(1);
      if (closedBy === 'the hop') {
        clients[BASTION].emit('close');
      } else {
        service.dispose();
      }

      expect(await state()).toEqual(failed);
      expect(clients[BASTION].isEnded).toBe(true);
      prompts[0].answer('secret');
      await flush();
      expect(clients[TARGET].connect).not.toHaveBeenCalled();
    }
  );

  test('reports the error of the hop', async () => {
    const { state } = start(createService({ hop }));
    await flush();
    clients[BASTION].emit('error', new Error('refused'));
    clients[BASTION].emit('close');

    expect(await state()).toBe(`failed: [${server}]: refused`);
  });
});

describe('FTP connection', () => {
  // The client keeps its timeout after the connection, until it ends.
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  async function openFtp(service) {
    const index = clients.length;
    const { promise } = start(service);
    await flush();
    clients[index].emit('ready');
    return promise;
  }

  test.each(['end', 'close'])('fails on `%s` before it is ready', async event => {
    const service = createService({ protocol: 'ftp' });
    const { state } = start(service);
    await flush();
    clients[0].emit(event);

    expect(await state()).toEqual(failed);
    expect(clientOf(await openFtp(service))).toBe(1);
  });

  test('reports the error of the server', async () => {
    const { state } = start(createService({ protocol: 'ftp' }));
    await flush();
    clients[0].emit('error', new Error('530 Login incorrect'));
    clients[0].emit('close');

    expect(await state()).toBe('failed: 530 Login incorrect');
  });

  test('closed by the service before it is ready', async () => {
    const service = createService({ protocol: 'ftp' });
    const { state } = start(service);
    await flush();
    service.dispose();

    expect(await state()).toEqual(failed);
    expect(clients[0].isEnded).toBe(true);
    clients[0].emit('ready');
    expect(await state()).toEqual(failed);
  });

  test('closed by the service during the password prompt', async () => {
    const service = createService({ protocol: 'ftp', password: undefined });
    const { state } = start(service);
    await flush();
    service.dispose();

    expect(await state()).toEqual(failed);
    prompts[0].answer('p');
    await flush();
    expect(clients[0].connect).not.toHaveBeenCalled();
  });

  test('reports a timeout', async () => {
    const { state } = start(createService({ protocol: 'ftp', connectTimeout: 1000 }));
    await flush();
    jest.advanceTimersByTime(1000);

    expect(await state()).toBe('failed: Timeout while connecting to server');
    expect(clients[0].isEnded).toBe(true);
  });

  test.each([
    ['certificate checks', { rejectUnauthorized: true }, { rejectUnauthorized: false }],
    ['authority', { ca: 'a' }, { ca: 'b' }],
  ])('does not share a connection with other TLS settings: %s', async (_, a, b) => {
    const config = { protocol: 'ftp', secure: true };
    const first = await openFtp(createService({ ...config, secureOptions: a }));
    const second = await openFtp(createService({ ...config, secureOptions: b }));

    expect(first === second).toBe(false);
    expect(clients.map(({ connect }) => connect.mock.calls[0][0].secureOptions)).toEqual([a, b]);
  });

  test('does not share a connection with another TLS mode', async () => {
    const first = await openFtp(createService({ protocol: 'ftp', secure: 'control' }));
    const second = await openFtp(createService({ protocol: 'ftp', secure: true }));

    expect(first === second).toBe(false);
  });
});

describe('owners of a connection', () => {
  const profiles = {
    dev: { host: 'dev.example.com' },
    prod: { host: 'prod.example.com' },
  };

  function createServiceWithProfiles() {
    // The user name makes the profiles specific to the test.
    return createService({ username: server, profiles });
  }

  test('a service closes the connections of all its profiles', async () => {
    const service = createServiceWithProfiles();
    await open(service, 'dev');
    await open(service, 'prod');
    app.state.profile = 'dev';
    service.dispose();

    expect(clients.map(client => client.isEnded)).toEqual([true, true]);
  });

  test('a service closes the connections that are still opening', async () => {
    const service = createServiceWithProfiles();
    const attempts = ['dev', 'prod'].map(profile => start(service, profile));
    await flush();
    service.dispose();

    expect(await Promise.all(attempts.map(({ state }) => state()))).toEqual([failed, failed]);
    expect(clients.map(client => client.isEnded)).toEqual([true, true]);
  });

  test('a service can be disposed when its profile does not exist any more', async () => {
    const service = createServiceWithProfiles();
    await open(service, 'dev');
    app.state.profile = 'removed';
    service.dispose();

    expect(clients[0].isEnded).toBe(true);
  });

  test('a reloaded service opens its own connections', async () => {
    const before = createServiceWithProfiles();
    await open(before, 'dev');
    await open(before, 'prod');
    before.dispose();
    const after = createServiceWithProfiles();

    expect(clientOf(await open(after, 'dev'))).toBe(2);
    expect(clientOf(await open(after, 'prod'))).toBe(3);
    // Late events of the old connections.
    clients[0].emit('close');
    clients[1].emit('close');
    before.dispose();
    expect(clients.map(client => client.isEnded)).toEqual([true, true, false, false]);
  });

  test('a disposed service does not open a connection', async () => {
    const service = createService();
    service.dispose();
    const { state } = start(service);

    expect(await state()).toEqual(failed);
    expect(clients).toHaveLength(0);
  });

  test('a shared connection stays open for the other services', async () => {
    const a = createService();
    const b = createService();
    const fs = await open(a);
    expect((await start(b).promise) === fs).toBe(true);

    a.dispose();
    expect(clients[0].isEnded).toBe(false);
    expect((await start(b).promise) === fs).toBe(true);

    b.dispose();
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(clients).toHaveLength(1);
  });

  test('a shared connection stays open for a service that waits for it', async () => {
    const a = createService();
    const b = createService();
    const first = start(a);
    const second = start(b);
    await flush();
    a.dispose();

    // The caller of the disposed service does not wait for the other one.
    expect(await first.state()).toEqual(failed);
    expect(await second.state()).toBe('pending');
    expect(clients[0].isEnded).toBe(false);

    await clients[0].open();
    expect(clientOf(await second.promise)).toBe(0);
    expect(await first.state()).toEqual(failed);
  });

  test('a service owns a connection once, whatever the number of its requests', async () => {
    const service = createService();
    const attempts = [start(service), start(service)];
    await flush();
    await clients[0].open();
    await Promise.all(attempts.map(({ promise }) => promise));
    await start(service).promise;
    service.dispose();

    expect(clients).toHaveLength(1);
    expect(clients[0].end).toHaveBeenCalledTimes(1);
  });

  test('disposing a service again does not release the connection of another one', async () => {
    const a = createService();
    const b = createService();
    await open(a);
    await start(b).promise;
    a.dispose();
    a.dispose();

    expect(clients[0].isEnded).toBe(false);
    expect(clientOf(await start(b).promise)).toBe(0);
  });

  test('services disposed while the connection closes', async () => {
    const a = createService();
    const b = createService();
    await open(a);
    await start(b).promise;
    clients[0].end.mockImplementation(() => {
      clients[0].emit('close');
      b.dispose();
    });
    clients[0].emit('end');
    a.dispose();
    b.dispose();

    expect(clients[0].end).toHaveBeenCalledTimes(1);
  });

  test('a failure of the connection is seen by every service', async () => {
    const a = createService();
    const b = createService();
    await open(a);
    await start(b).promise;
    clients[0].emit('error', new Error('reset'));
    clients[0].emit('close');

    const newFs = await open(b);
    expect(clientOf(newFs)).toBe(1);
    expect((await start(a).promise) === newFs).toBe(true);
    expect(clients).toHaveLength(2);
  });

  test('a service does not own the connection opened after a failure by another one', async () => {
    const a = createService();
    const b = createService();
    await open(a);
    await start(b).promise;
    clients[0].emit('close');
    await open(b);
    a.dispose();

    expect(clients[1].isEnded).toBe(false);
    b.dispose();
    expect(clients[1].isEnded).toBe(true);
  });
});

// Two services share a connection, and one of them is disposed.
describe('transfers of a disposed service', () => {
  const NOT_ACTIVE = 'This configuration is not active any more';
  let a;
  let b;
  let fs;
  let sftp;
  let transfers;

  // A server on which the test decides when the writing of a file ends.
  class FakeSftp extends EventEmitter {
    constructor() {
      super();
      this.opened = [];
      this.closed = [];
      this.content = {};
      this.finish = {};
    }

    open(path, flags, mode, cb) {
      this.opened.push(path);
      cb(null, path);
    }

    close(path, cb) {
      this.closed.push(path);
      cb(null);
    }

    createWriteStream(path) {
      this.content[path] = '';
      return new Writable({
        write: (chunk, encoding, cb) => {
          this.content[path] += chunk;
          cb();
        },
        final: cb => {
          this.finish[path] = cb;
        },
      });
    }
  }

  beforeEach(async () => {
    a = createService();
    b = createService();
    sftp = new FakeSftp();
    fs = await open(a, undefined, sftp);
    expect((await start(b).promise) === fs).toBe(true);
    transfers = [];
    a.afterTransfer((error, task) => transfers.push([error, task.targetFsPath]));
  });

  function createTask(target) {
    return new TransferTask(
      { fsPath: '/workspace/file', fileSystem: { get: async () => Readable.from([target]) } },
      { fsPath: target, fileSystem: fs },
      {
        fileType: FileType.File,
        transferDirection: TransferDirection.LOCAL_TO_REMOTE,
        transferOption: { perserveTargetMode: false },
        logger,
      }
    );
  }

  // `state()` tells how the wait for all the tasks ended.
  function run(service, concurrency, targets) {
    const scheduler = service.createTransferScheduler(concurrency);
    targets.forEach(target => scheduler.add(createTask(target)));
    let result = 'pending';
    scheduler.run().then(
      () => {
        result = 'done';
      },
      error => {
        result = `failed: ${error.message}`;
      }
    );
    const state = async () => {
      await flush();
      return result;
    };
    return { scheduler, state };
  }

  test('the started transfer ends, the next one never starts, the other service goes on', async () => {
    const ofA = run(a, 1, ['/remote/first', '/remote/second']);
    expect(await ofA.state()).toBe('pending');
    expect(sftp.opened).toEqual(['/remote/first']);

    a.dispose();
    expect(await ofA.state()).toBe('pending');
    expect(clients[0].isEnded).toBe(false);

    sftp.finish['/remote/first']();
    expect(await ofA.state()).toBe(`failed: ${NOT_ACTIVE}`);
    expect(sftp.content).toEqual({ '/remote/first': '/remote/first' });
    expect(sftp.opened).toEqual(['/remote/first']);
    expect(sftp.closed).toEqual(['/remote/first']);
    expect(transfers).toEqual([[null, '/remote/first']]);
    expect(a.getPendingTransferTasks()).toEqual([]);
    expect(a.isTransferring()).toBe(false);

    // The other service keeps the connection and can use it.
    expect((await start(b).promise) === fs).toBe(true);
    const ofB = run(b, 1, ['/remote/third', '/remote/fourth']);
    await flush();
    sftp.finish['/remote/third']();
    await flush();
    sftp.finish['/remote/fourth']();
    expect(await ofB.state()).toBe('done');
    expect(sftp.opened).toEqual(['/remote/first', '/remote/third', '/remote/fourth']);
    expect(clients).toHaveLength(1);
    expect(clients[0].isEnded).toBe(false);
  });

  test('succeed when all of them were started', async () => {
    const { state } = run(a, 2, ['/remote/first', '/remote/second']);
    await flush();
    a.dispose();
    sftp.finish['/remote/first']();
    expect(await state()).toBe('pending');
    sftp.finish['/remote/second']();

    expect(await state()).toBe('done');
    expect(transfers).toEqual([[null, '/remote/first'], [null, '/remote/second']]);
  });

  test('do not start when the scheduler is not running yet', async () => {
    const scheduler = a.createTransferScheduler(1);
    scheduler.add(createTask('/remote/first'));
    a.dispose();
    scheduler.add(createTask('/remote/second'));

    await expect(scheduler.run()).rejects.toThrow(NOT_ACTIVE);
    await flush();
    expect(sftp.opened).toEqual([]);
  });

  test('do not start when they are added after it is disposed', async () => {
    const running = run(a, 1, ['/remote/first']);
    await flush();
    a.dispose();
    running.scheduler.add(createTask('/remote/second'));
    sftp.finish['/remote/first']();

    expect(await running.state()).toBe(`failed: ${NOT_ACTIVE}`);
    const { state } = run(a, 1, ['/remote/third']);
    expect(await state()).toBe(`failed: ${NOT_ACTIVE}`);
    expect(sftp.opened).toEqual(['/remote/first']);
  });

  test('nothing to transfer is not a failure', async () => {
    const scheduler = a.createTransferScheduler(1);
    a.dispose();

    await expect(scheduler.run()).resolves.toBeUndefined();
  });

  test('do not affect the transfers of the other service', async () => {
    const ofA = run(a, 1, ['/remote/a1', '/remote/a2']);
    const ofB = run(b, 1, ['/remote/b1', '/remote/b2']);
    await flush();
    a.dispose();
    sftp.finish['/remote/b1']();
    expect(await ofB.state()).toBe('pending');
    sftp.finish['/remote/b2']();

    expect(await ofB.state()).toBe('done');
    expect(await ofA.state()).toBe('pending');
    expect(sftp.opened).toEqual(['/remote/a1', '/remote/b1', '/remote/b2']);
  });

  test('cancelled by the user still end without an error', async () => {
    const scheduler = a.createTransferScheduler(1);
    scheduler.add(createTask('/remote/first'));
    a.cancelTransferTasks();

    await expect(scheduler.run()).resolves.toBeUndefined();
    expect(sftp.opened).toEqual([]);
  });
});

describe('steps of an ended connection', () => {
  test('the SFTP channel is not opened', async () => {
    const service = createService();
    const { state } = start(service);
    await flush();
    clients[0].emit('ready');
    service.dispose();

    expect(await state()).toEqual(failed);
    expect(clients[0].sftp).not.toHaveBeenCalled();
  });

  test('a keyboard-interactive question is not asked', async () => {
    const service = createService({ password: undefined, interactiveAuth: true });
    const { state } = start(service);
    await flush();
    service.dispose();
    const finish = jest.fn();
    clients[0].emit('keyboard-interactive', '', '', '', [{ prompt: 'Code:' }], finish);

    expect(await state()).toEqual(failed);
    expect(prompts).toHaveLength(0);
    expect(finish).not.toHaveBeenCalled();
  });

  test('the next keyboard-interactive question is not asked', async () => {
    const service = createService({ password: undefined, interactiveAuth: true });
    start(service);
    await flush();
    clients[0].emit(
      'keyboard-interactive', '', '', '', [{ prompt: 'A:' }, { prompt: 'B:' }], jest.fn()
    );
    await flush();
    expect(prompts).toHaveLength(1);
    service.dispose();
    prompts[0].answer('a');
    await flush();

    expect(prompts).toHaveLength(1);
  });

  test('FTP does not enter the passive mode', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      const service = createService({ protocol: 'ftp', passive: true });
      const { state } = start(service);
      await flush();
      clients[0]._pasv = jest.fn();
      service.dispose();
      clients[0].emit('ready');

      expect(await state()).toEqual(failed);
      expect(clients[0]._pasv).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('sessions', () => {
  // The ports of the services of a session.
  function portsOf(session) {
    return { ...createCorePorts(), session };
  }

  const closed = 'failed: The connection was closed';

  test('two sessions do not share a connection', async () => {
    const a = await open(createService({}, portsOf(new ConnectionSession())));
    const b = await open(createService({}, portsOf(new ConnectionSession())));

    expect(a === b).toBe(false);
    expect(clients).toHaveLength(2);
  });

  test('a release in one session keeps the connection of the other', async () => {
    const a = createService({}, portsOf(new ConnectionSession()));
    const b = createService({}, portsOf(new ConnectionSession()));
    await open(a);
    const fs = await open(b);
    a.dispose();

    expect(clients.map(client => client.isEnded)).toEqual([true, false]);
    expect((await start(b).promise) === fs).toBe(true);
    expect(clients).toHaveLength(2);
  });

  test('closing a session keeps the connections of the other, open or opening', async () => {
    const first = new ConnectionSession();
    const second = new ConnectionSession();
    // In each session, an open connection, then one that is still opening.
    const opening = [];
    for (const session of [first, second]) {
      await open(createService({}, portsOf(session)));
      opening.push(start(createService({ port: 2222 }, portsOf(session))));
      await flush();
    }
    first.close();

    expect(await opening[0].state()).toBe(closed);
    expect(await opening[1].state()).toBe('pending');
    // A closed session destroys the sockets of its connections.
    expect(clients.map(client => client.isDropped)).toEqual([true, true, false, false]);
    expect(clients.map(client => client.isEnded)).toEqual([false, false, false, false]);
    await clients[3].open();
    expect(await opening[1].state()).toBe('open');
    expect(clientOf(await start(createService({}, portsOf(second))).promise)).toBe(2);
  });

  test('a failure in one session is not seen in the other', async () => {
    const a = start(createService({}, portsOf(new ConnectionSession())));
    const b = start(createService({}, portsOf(new ConnectionSession())));
    await flush();
    clients[0].emit('error', new Error('refused'));
    clients[0].emit('close');

    expect(await a.state()).toEqual(failed);
    expect(await b.state()).toBe('pending');
    await clients[1].open();
    expect(await b.state()).toBe('open');
  });

  test('the owners of a session share its connection', async () => {
    const session = new ConnectionSession();
    const a = createService({}, portsOf(session));
    const b = createService({}, portsOf(session));
    const attempts = [start(a), start(b), start(a)];
    await flush();
    expect(clients).toHaveLength(1);
    await clients[0].open();

    const [first, ...others] = await Promise.all(attempts.map(({ promise }) => promise));
    expect(others.every(fs => fs === first)).toBe(true);
    a.dispose();
    expect(clients[0].isEnded).toBe(false);
    b.dispose();
    expect(clients[0].isEnded).toBe(true);
  });

  test('closing a session closes its connections, open or opening', async () => {
    const session = new ConnectionSession();
    const fs = await open(createService({}, portsOf(session)));
    const opening = start(createService({ port: 2222 }, portsOf(session)));
    await flush();
    session.close();

    expect(await opening.state()).toBe(closed);
    expect(clients.map(client => client.isDropped)).toEqual([true, true]);
    expect(fs.getClient().isClosed).toBe(true);
  });

  test('a request for an open connection fails when the session closes in the same turn', async () => {
    const session = new ConnectionSession();
    const owner = createService({}, portsOf(session));
    await open(owner);
    // From its owner, then from another service.
    const attempts = [start(owner), start(createService({}, portsOf(session)))];
    session.close();

    expect(await Promise.all(attempts.map(({ state }) => state()))).toEqual([closed, closed]);
  });

  test('a session closed by the host key policy opens no connection', async () => {
    const session = new ConnectionSession();
    const hostKeys = {
      verifier() {
        session.close();
        return () => true;
      },
    };
    const { state } = start(createService({}, { ...portsOf(session), hostKeys }));

    expect(await state()).toBe('failed: The session is closed');
    expect(clients).toHaveLength(0);
  });

  test('a listener that throws does not keep the connections open', async () => {
    const session = new ConnectionSession();
    const fs = await open(createService({}, portsOf(session)));
    const opening = start(createService({ port: 2222 }, portsOf(session)));
    await flush();
    fs.getClient().onEnd(() => {
      throw new Error('listener');
    });
    fs.getClient().onEnd(() => {
      throw new Error('next listener');
    });
    // An operation of the same connection that waits for its end.
    const waiting = jest.fn();
    fs.getClient().onEnd(waiting);

    // The first exception, once everything ran.
    expect(() => session.close()).toThrow(/^listener$/);
    expect(waiting).toHaveBeenCalledWith(new Error('The connection was closed'));
    expect(clients.map(client => client.isDropped)).toEqual([true, true]);
    expect(await opening.state()).toBe(closed);
  });

  test('closing a session drops its SFTP connections, and ends its FTP connections as a release does', async () => {
    const session = new ConnectionSession();
    const service = createService({ protocol: 'ftp' }, portsOf(session));
    const released = createService({ protocol: 'ftp', port: 2121 }, portsOf(session));
    for (const owner of [service, released]) {
      const { promise } = start(owner);
      await flush();
      clients[clients.length - 1].emit('ready');
      await promise;
    }
    const ftp = await service.getRemoteFileSystem(service.getConfig());
    await open(createService({}, portsOf(session)));
    released.dispose();
    session.close();

    // The FTP library waits for the commands in progress.
    expect(clients.map(client => [client.isEnded, client.isDropped])).toEqual([
      [true, false],
      [true, false],
      [false, true],
    ]);
    expect(ftp.getClient().isClosed).toBe(true);
    expect(ftp.getClient().isDropped).toBe(false);
  });

  test.each(['sftp', 'ftp'])(
    'a listener that throws on a %s disconnection lets the library go on, and its exception is thrown after it',
    async protocol => {
      const throwLater = jest.spyOn(RemoteClient.prototype, '_throwLater').mockImplementation(() => undefined);
      const session = new ConnectionSession();
      const service = createService({ protocol }, portsOf(session));
      let fs;
      if (protocol === 'sftp') {
        fs = await open(service);
      } else {
        const { promise } = start(service);
        await flush();
        clients[0].emit('ready');
        fs = await promise;
      }
      fs.getClient().onEnd(() => {
        throw new Error('listener');
      });
      const waiting = jest.fn();
      fs.getClient().onEnd(waiting);
      // The work of the library after its event (ssh2 fails its requests).
      const after = jest.fn();
      clients[0].on('close', after);

      expect(() => clients[0].emit('close')).not.toThrow();
      expect(after).toHaveBeenCalled();
      expect(waiting).toHaveBeenCalled();
      expect(throwLater).toHaveBeenCalledWith(new Error('listener'));
      expect(fs.getClient().isClosed).toBe(true);
    }
  );

  test('a logger that closes the session gets the lines of ssh2 once ssh2 returns', async () => {
    const session = new ConnectionSession();
    const debug = jest.fn(message => {
      if (/Received STATUS/.test(message)) {
        session.close();
      }
    });
    const ports = { ...createCorePorts(), session, logger: { ...logger, debug } };
    const fs = await open(createService({}, ports));
    const option = clients[0].connect.mock.calls[0][0];

    // ssh2 logs an answer, then calls its callback in the same call.
    option.debug('DEBUG[SFTP]: Inbound: Received STATUS (id:1, 0, "OK")');
    expect(fs.getClient().isClosed).toBe(false);
    await flush();
    expect(debug).toHaveBeenCalledWith('Inbound: Received STATUS (id:1, 0, "OK")');
    expect(fs.getClient().isDropped).toBe(true);
  });

  // An SFTP channel with the streams of ssh2. It answers at once, except the
  // requests named in `held`: their callbacks wait in `waiting`.
  class StreamSftp extends EventEmitter {
    constructor(held = []) {
      super();
      this.held = held;
      this.waiting = {};
    }

    answer(type, cb, ...args) {
      if (this.held.includes(type)) {
        this.waiting[type] = cb;
      } else {
        process.nextTick(cb, ...args);
      }
    }

    open(path, flags, mode, cb) {
      this.answer('open', cb, null, Buffer.from(path));
    }

    close(handle, cb) {
      this.answer('close', cb, null);
    }

    fchmod(handle, mode, cb) {
      this.answer('fchmod', cb, null);
    }

    fstat(handle, cb) {
      this.answer('fstat', cb, null, { size: 0 });
    }

    stat(path, cb) {
      this.answer('stat', cb, null, { size: 0 });
    }

    write(handle, data, offset, length, position, cb) {
      this.answer('write', cb, null, length);
    }

    // The end of the file.
    read(handle, buffer, offset, length, position, cb) {
      this.answer('read', cb, null, 0);
    }
  }
  StreamSftp.prototype.createReadStream = SFTP.prototype.createReadStream;
  StreamSftp.prototype.createWriteStream = SFTP.prototype.createWriteStream;

  const failure = stream => new Promise(resolve => stream.once('error', error => resolve(error.message)));

  test('the streams of an SFTP connection leave it once they end, also when the caller keeps the file open', async () => {
    const session = new ConnectionSession();
    const sftp = new StreamSftp();
    const fs = await open(createService({}, portsOf(session)), undefined, sftp);
    const ending = fs.getClient()._ending;
    const before = ending.size;
    // As a transfer does: ssh2 closes neither stream.
    for (let i = 0; i < 3; i++) {
      const fd = await fs.open('/file', 'w');
      await fs.put(Readable.from([Buffer.from('content')]), '/file', { fd, autoClose: false });
      const download = await fs.get('/file', { handle: fd.handle, autoClose: false });
      download.resume();
      await new Promise(resolve => download.once('end', resolve));
      await fs.close(fd);
    }
    expect(ending.size).toBe(before);

    // A read that fails: ssh2 does not close the stream either.
    sftp.read = (handle, buffer, offset, length, position, cb) => process.nextTick(cb, new Error('read failed'));
    const failed = await fs.get('/file', { handle: Buffer.from('/file'), autoClose: false });
    const failedRead = failure(failed);
    failed.resume();
    expect(await failedRead).toBe('read failed');
    expect(ending.size).toBe(before);

    // A stream in progress still fails when the session closes.
    const active = await fs.get('/file', { handle: Buffer.from('/file'), autoClose: false });
    expect(ending.size).toBe(before + 1);
    const dropped = failure(active);
    session.close();
    expect(await dropped).toBe('The connection was closed');
  });

  test('an upload that appends fails once when the session closes while ssh2 opens it', async () => {
    const session = new ConnectionSession();
    const sftp = new StreamSftp(['fstat']);
    const fs = await open(createService({}, portsOf(session)), undefined, sftp);
    let result = 'pending';
    fs.put(new PassThrough(), '/file', { flags: 'a' }).then(
      () => {
        result = 'done';
      },
      error => {
        result = error.message;
      }
    );
    await flush();
    expect(sftp.waiting.fstat).toEqual(expect.any(Function));

    session.close();
    // ssh2 fails the requests of the closed channel: the stream tries `stat`,
    // which is refused, and emits a second error.
    sftp.waiting.fstat(new Error('No response from server'));
    await flush();
    await flush();
    // The first error, whichever comes first; the second one is not thrown.
    expect(['The connection was closed', 'No response from server']).toContain(result);
  });

  const hop = { host: 'target', username: 'user', localPrivateKeyPath: '/keys/target' };
  // The client of a hop is created after the one of the target.
  const BASTION = 1;

  test.each([
    ['before it is ready', {}, async () => undefined],
    ['during the password prompt', { password: undefined }, async () => expect(prompts).toHaveLength(1)],
    [
      'during the passphrase prompt',
      { password: undefined, localPrivateKeyPath: '/keys/a' },
      async () => expect(prompts).toHaveLength(1),
    ],
    [
      'while the SFTP channel opens',
      {},
      async () => {
        clients[0].emit('ready');
        await flush();
      },
    ],
    ['while the hop opens', { hop }, async () => undefined],
    ['while the tunnel opens', { hop }, () => clients[BASTION].open()],
    ['FTP, before it is ready', { protocol: 'ftp' }, async () => undefined],
  ])('closing a session closes a connection %s', async (name, config, reach) => {
    const session = new ConnectionSession();
    const { state } = start(createService(config, portsOf(session)));
    await flush();
    await reach();
    session.close();

    expect(await state()).toBe(closed);
    expect(clients.length > 0 && clients.every(client => client.isEnded || client.isDropped)).toBe(true);
    // Late events of the closed connection.
    const count = clients.length;
    prompts.forEach(prompt => prompt.answer('secret'));
    clients.forEach(client => client.emit('ready'));
    clients.forEach(client => client.emit('close'));
    await flush();
    expect(await state()).toBe(closed);
    expect(clients).toHaveLength(count);
  });

  test.each([
    ['SFTP', {}],
    ['local', { protocol: 'local' }],
  ])('a closed session opens no %s connection', async (name, config) => {
    const session = new ConnectionSession();
    session.close();
    const { state } = start(createService(config, portsOf(session)));

    expect(await state()).toBe('failed: The session is closed');
    expect(clients).toHaveLength(0);
  });

  test('a connection asked for while the session closes is not opened', async () => {
    const ports = portsOf(new ConnectionSession());
    const fs = await open(createService({}, ports));
    await open(createService({ port: 2222 }, ports));
    let attempt;
    fs.getClient().onEnd(() => {
      attempt = start(createService({}, ports));
    });
    ports.session.close();

    expect(await attempt.state()).toBe('failed: The session is closed');
    expect(clients).toHaveLength(2);
    expect(clients.map(client => client.isDropped)).toEqual([true, true]);
  });

  test('closing again or releasing after the close changes nothing', async () => {
    const session = new ConnectionSession();
    const service = createService({}, portsOf(session));
    await open(service);
    session.close();
    session.close();
    service.dispose();

    expect(clients[0].destroy).toHaveBeenCalledTimes(1);
    expect(clients[0].end).not.toHaveBeenCalled();
  });

  test('a connection that its owners released ends normally, and the close does not drop it', async () => {
    const session = new ConnectionSession();
    const service = createService({}, portsOf(session));
    await open(service);
    service.dispose();
    session.close();

    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(clients[0].destroy).not.toHaveBeenCalled();
  });

  test('a failure is seen by every owner in the session, then a new request can succeed', async () => {
    const session = new ConnectionSession();
    const a = createService({}, portsOf(session));
    const b = createService({}, portsOf(session));
    const attempts = [start(a), start(b)];
    await flush();
    clients[0].emit('error', new Error('refused'));
    clients[0].emit('close');

    expect(await Promise.all(attempts.map(({ state }) => state()))).toEqual([failed, failed]);
    expect(clientOf(await open(a))).toBe(1);
  });

  test('a service released while the connection opens keeps it for the other owners', async () => {
    const session = new ConnectionSession();
    const a = createService({}, portsOf(session));
    const b = createService({}, portsOf(session));
    const first = start(a);
    const second = start(b);
    await flush();
    a.dispose();

    expect(await first.state()).toEqual(failed);
    await clients[0].open();
    expect(await second.state()).toBe('open');
    expect(clients).toHaveLength(1);
  });
});

describe('connections of the extension', () => {
  test('every service of the extension uses the same session', () => {
    expect(createCorePorts().session === createCorePorts().session).toBe(true);
  });

  test('its services share one connection per profile, as before', async () => {
    // The user name makes the profiles specific to the test.
    const config = {
      username: server,
      profiles: { dev: { host: 'dev.example.com' }, prod: { host: 'prod.example.com' } },
    };
    // Each service gets its own ports.
    const a = createService(config, createCorePorts());
    const b = createService(config, createCorePorts());
    const fs = await open(a, 'dev');
    expect((await start(b, 'dev').promise) === fs).toBe(true);
    expect(clients).toHaveLength(1);
    await open(b, 'prod');
    expect(clients).toHaveLength(2);
    a.dispose();
    b.dispose();
    expect(clients.map(client => client.isEnded)).toEqual([true, true]);

    const reloaded = createService(config, createCorePorts());
    expect(clientOf(await open(reloaded, 'dev'))).toBe(2);
  });
});
