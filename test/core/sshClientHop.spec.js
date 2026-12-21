const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { generateKeyPair } = require('../helper/sshKeys');
const { default: SSHClient } = require('../../src/core/remote-client/sshClient');
const localFs = require('../../src/core/localFs').default;
const { default: logger } = require('../../src/logger');

// Keys are generated at test time, so no private key is committed.
const generateKey = () => generateKeyPair('ed25519').private;
const localKey = generateKey();
const remoteKey = generateKey();
const REMOTE_PATH = '/home/hopa/.ssh/id_rsa';

describe('SSHClient private key of an intermediate hop', () => {
  let fakeClients;
  let remoteReads;

  beforeEach(() => {
    fakeClients = [];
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
              const stream = Readable.from([Buffer.from(remoteKey)]);
              process.nextTick(() => stream.emit('open', Buffer.from('h')));
              return stream;
            },
          })
        )
      );
      fakeClients.push(client);
      return client;
    });
    jest
      .spyOn(localFs, 'readFile')
      .mockImplementation(async () => Buffer.from(localKey));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function createOption() {
    return {
      host: 'hopa',
      port: 22,
      username: 'user',
      localPrivateKeyPath: '/local/hopa',
      hop: [
        { host: 'hopb', port: 22, username: 'user', privateKeyPath: REMOTE_PATH },
        {
          host: 'target',
          port: 22,
          username: 'user',
          localPrivateKeyPath: '/local/target',
        },
      ],
    };
  }

  async function connect(option) {
    await new SSHClient(option).connect(option, {
      askForPasswd: jest.fn().mockResolvedValue(undefined),
      logger,
    });
  }

  function keySentTo(host) {
    const call = fakeClients
      .flatMap(client => client.connect.mock.calls)
      .find(([option]) => option.host === host);
    return call[0].privateKey;
  }

  test('reads the key on the previous hop only', async () => {
    await connect(createOption());

    expect(remoteReads).toEqual([REMOTE_PATH]);
    expect(localFs.readFile).not.toHaveBeenCalledWith(REMOTE_PATH);
    expect(keySentTo('hopb')).toBe(remoteKey);
  });

  test('reads each local key once', async () => {
    await connect(createOption());

    expect(localFs.readFile.mock.calls.map(([keyPath]) => keyPath)).toEqual([
      '/local/hopa',
      '/local/target',
    ]);
    expect(keySentTo('hopa')).toBe(localKey);
    expect(keySentTo('target')).toBe(localKey);
  });

  test('reads the keys again on each new connection', async () => {
    const option = createOption();
    await connect(option);
    await connect(option);

    expect(remoteReads).toEqual([REMOTE_PATH, REMOTE_PATH]);
    option.hop.forEach(entry => expect(entry.privateKey).toBeUndefined());
  });

  test.each([
    ['one hop', { host: 'target', username: 'user', password: 'p' }, [22]],
    [
      'a list of hops',
      [
        { host: 'hopb', username: 'user', password: 'p' },
        { host: 'target', username: 'user', password: 'p' },
      ],
      [22, 22],
    ],
    ['an explicit port', { host: 'target', port: 2222, username: 'user', password: 'p' }, [2222]],
  ])('opens each tunnel to the default port unless one is set: %s', async (_, hop, ports) => {
    await connect({ ...createOption(), hop });

    const tunnels = fakeClients.flatMap(client => client.forwardOut.mock.calls);
    expect(tunnels.map(([srcHost, srcPort, dstHost, dstPort]) => dstPort)).toEqual(ports);
  });
});

describe('SSHClient limit of open files with hops', () => {
  let channels;

  beforeEach(() => {
    channels = [];
    jest.spyOn(SSHClient.prototype, '_initClient').mockImplementation(() => {
      const client = new EventEmitter();
      const channel = { host: undefined, sftp: undefined };
      client.connect = jest.fn(option => {
        channel.host = option.host;
        process.nextTick(() => client.emit('ready'));
      });
      client.end = jest.fn();
      client.forwardOut = jest.fn((srcHost, srcPort, dstHost, dstPort, cb) =>
        cb(null, new EventEmitter())
      );
      client.sftp = jest.fn(cb => {
        const sftp = Object.assign(new EventEmitter(), {
          open: jest.fn(),
          opendir: jest.fn(),
          close: jest.fn(),
        });
        channel.sftp = sftp;
        channel.original = sftp.open;
        cb(null, sftp);
      });
      channels.push(channel);
      return client;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // The number of openings that each channel sends at once.
  async function limitsOf(option) {
    channels = [];
    await new SSHClient(option).connect(option, {
      askForPasswd: jest.fn().mockResolvedValue(undefined),
      logger,
    });
    const limits = {};
    channels
      .filter(channel => channel.sftp)
      .forEach(channel => {
        for (let i = 0; i < 400; i++) {
          channel.sftp.open(`f${i}`, 'r', undefined, () => undefined);
        }
        limits[channel.host] = channel.original.mock.calls.length;
      });
    return limits;
  }

  function createOption(root, last) {
    return {
      host: 'hopa',
      port: 22,
      username: 'user',
      password: 'p',
      ...root,
      hop: [
        { host: 'hopb', port: 22, username: 'user', password: 'p' },
        { host: 'target', port: 22, username: 'user', password: 'p', ...last },
      ],
    };
  }

  test('limits only the connection to the target, with the value of the root entry', async () => {
    expect(await limitsOf(createOption({ limitOpenFilesOnRemote: 300 }))).toEqual({
      hopa: 400,
      hopb: 400,
      target: 300,
    });
    expect(await limitsOf(createOption({ limitOpenFilesOnRemote: true }))).toEqual({
      hopa: 400,
      hopb: 400,
      target: 222,
    });
  });

  test('takes the value of the last hop first', async () => {
    expect(
      await limitsOf(
        createOption({ limitOpenFilesOnRemote: 300 }, { limitOpenFilesOnRemote: 150 })
      )
    ).toEqual({ hopa: 400, hopb: 400, target: 150 });
    expect(
      await limitsOf(
        createOption({ limitOpenFilesOnRemote: 300 }, { limitOpenFilesOnRemote: false })
      )
    ).toEqual({ hopa: 400, hopb: 400, target: 400 });
  });

  test('limits nothing without the option', async () => {
    expect(await limitsOf(createOption({}))).toEqual({ hopa: 400, hopb: 400, target: 400 });
  });
});

describe('SSHClient end of a connection with hops', () => {
  let clients;

  beforeEach(() => {
    clients = [];
    jest.spyOn(SSHClient.prototype, '_initClient').mockImplementation(() => {
      const client = new EventEmitter();
      client.connect = jest.fn(() => process.nextTick(() => client.emit('ready')));
      client.end = jest.fn();
      client.destroy = jest.fn();
      client.forwardOut = jest.fn((srcHost, srcPort, dstHost, dstPort, cb) =>
        cb(null, new EventEmitter())
      );
      client.sftp = jest.fn(cb =>
        cb(
          null,
          Object.assign(new EventEmitter(), {
            readdir: jest.fn(),
            createReadStream: jest.fn(),
          })
        )
      );
      clients.push(client);
      return client;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function connect() {
    const option = {
      host: 'hopa',
      port: 22,
      username: 'user',
      password: 'p',
      hop: [{ host: 'target', port: 22, username: 'user', password: 'p' }],
    };
    const client = new SSHClient(option);
    await client.connect(option, { askForPasswd: jest.fn().mockResolvedValue(undefined), logger });
    return client;
  }

  const calls = method => clients.map(client => client[method].mock.calls.length);

  test('ends each connection, or destroys them when forced', async () => {
    const ended = await connect();
    ended.end();
    expect(calls('end')).toEqual([1, 1]);
    expect(calls('destroy')).toEqual([0, 0]);
    // The connection to the target (created first) before the hop.
    expect(clients[0].end.mock.invocationCallOrder[0]).toBeLessThan(
      clients[1].end.mock.invocationCallOrder[0]
    );

    clients = [];
    const dropped = await connect();
    dropped.end(undefined, true);
    expect(calls('end')).toEqual([0, 0]);
    expect(calls('destroy')).toEqual([1, 1]);
    expect(dropped.isDropped).toBe(true);
  });

  test('a listener that throws on the close of a hop lets ssh2 go on, and its exception is thrown after it', async () => {
    const throwLater = jest.spyOn(SSHClient.prototype, '_throwLater').mockImplementation(() => undefined);
    const client = await connect();
    const [hop] = client.hoppingClients;
    hop.onEnd(() => {
      throw new Error('listener');
    });
    // The client of the hop is created after the one of the target.
    const after = jest.fn();
    clients[1].on('close', after);

    expect(() => clients[1].emit('close')).not.toThrow();
    expect(after).toHaveBeenCalled();
    expect(throwLater).toHaveBeenCalledWith(new Error('listener'));
    expect(client.isClosed).toBe(true);
  });

  test('fails the SFTP requests sent after a forced end, also by the streams already open', async () => {
    const client = await connect();
    // A stream keeps the channel itself.
    const sftp = client.getFsClient();
    const { readdir, createReadStream } = sftp;
    client.end(undefined, true);

    expect(client.getFsClient()).toBe(sftp);
    const callback = jest.fn();
    sftp.readdir('/', callback);
    // On the next tick, as an answer would be.
    expect(callback).not.toHaveBeenCalled();
    await new Promise(resolve => process.nextTick(resolve));
    expect(callback).toHaveBeenCalledWith(new Error('The connection was closed'));
    // A stream takes no callback.
    expect(() => sftp.createReadStream('/file')).toThrow('The connection was closed');
    expect(readdir).not.toHaveBeenCalled();
    expect(createReadStream).not.toHaveBeenCalled();
    // The events of the channel stay.
    const listener = jest.fn();
    sftp.on('close', listener);
    sftp.emit('close');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('keeps the requests of the SFTP channel after an end that is not forced', async () => {
    const client = await connect();
    const sftp = client.getFsClient();
    const { readdir } = sftp;
    client.end();
    expect(client.getFsClient()).toBe(sftp);
    expect(sftp.readdir).toBe(readdir);
  });
});

describe('SSHClient forced end while it connects', () => {
  const dns = require('dns');
  const net = require('net');
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { PassThrough } = require('stream');
  const ssh2 = require('ssh2');
  let clients;

  beforeEach(() => {
    clients = [];
    jest.spyOn(SSHClient.prototype, '_initClient').mockImplementation(() => {
      // Never ready: the connection stays in progress.
      const client = new EventEmitter();
      client.connect = jest.fn();
      client.end = jest.fn();
      client.destroy = jest.fn();
      clients.push(client);
      return client;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const flush = () => new Promise(resolve => setImmediate(resolve));

  function start(extra, config = {}) {
    const option = { host: 'name.example', port: 22, username: 'user', password: 'p', ...extra };
    const client = new SSHClient(option);
    let result = 'pending';
    client.connect(option, { askForPasswd: jest.fn().mockResolvedValue(undefined), logger, ...config }).then(
      () => {
        result = 'open';
      },
      error => {
        result = error.message;
      }
    );
    return { client, state: () => result };
  }

  function holdLookup() {
    const answers = [];
    const lookup = jest.spyOn(dns.promises, 'lookup').mockImplementation(
      () => new Promise((resolve, reject) => answers.push({ resolve, reject }))
    );
    return { lookup, answers };
  }

  test.each([
    ['forceIPv4', 4],
    ['forceIPv6', 6],
  ])('with %s, does not connect when the host is found after a forced end', async (key, family) => {
    const { lookup, answers } = holdLookup();
    const { client, state } = start({ [key]: true });
    await flush();
    expect(lookup).toHaveBeenCalledWith('name.example', family);
    expect(clients[0].connect).not.toHaveBeenCalled();

    client.end(undefined, true);
    await flush();
    expect(state()).toBe('The connection was closed');
    answers[0].resolve({ address: '192.0.2.1', family });
    await flush();
    expect(clients[0].connect).not.toHaveBeenCalled();
  });

  test('with one address family forced, connects to the address found, and verifies the key of the name', async () => {
    const { answers } = holdLookup();
    const verify = jest.fn(() => ({ trusted: true }));
    start({ forceIPv4: true }, { hostKeyVerifier: { verify } });
    await flush();
    answers[0].resolve({ address: '192.0.2.1', family: 4 });
    await flush();

    const [option] = clients[0].connect.mock.calls[0];
    expect(option).toMatchObject({ host: '192.0.2.1', hostname: '192.0.2.1', forceIPv4: false, forceIPv6: false });
    expect(option.hostVerifier(Buffer.from('key'))).toBe(true);
    expect(verify).toHaveBeenCalledWith({ host: 'name.example', port: 22 }, Buffer.from('key'));
  });

  test('with one address family forced, reports a host that is not found', async () => {
    const { answers } = holdLookup();
    const { client, state } = start({ forceIPv6: true });
    await flush();
    answers[0].reject(new Error('getaddrinfo ENOTFOUND name.example'));
    await flush();

    expect(state()).toBe(
      "[name.example]: Error while looking up IPv6 address for 'name.example': Error: getaddrinfo ENOTFOUND name.example"
    );
    expect(clients[0].connect).not.toHaveBeenCalled();
    expect(client.isClosed).toBe(true);
  });

  test.each([
    ['both address families', { forceIPv4: true, forceIPv6: true }],
    ['no address family', {}],
  ])('with %s forced, lets ssh2 connect to the name', async (name, extra) => {
    const lookup = jest.spyOn(dns.promises, 'lookup');
    start(extra);
    await flush();

    expect(lookup).not.toHaveBeenCalled();
    expect(clients[0].connect.mock.calls[0][0]).toMatchObject({ host: 'name.example', ...extra });
  });

  // An agent that reads the requests and never answers.
  async function silentAgent(test) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-'));
    const socketPath = path.join(dir, 'agent.sock');
    const accepted = [];
    const agentServer = net.createServer(socket => {
      accepted.push(socket);
      socket.on('error', () => undefined);
      socket.resume();
    });
    await new Promise(resolve => agentServer.listen(socketPath, resolve));
    try {
      await test(socketPath, accepted);
    } finally {
      accepted.forEach(socket => socket.destroy());
      await new Promise(resolve => agentServer.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  test('destroys the streams to an agent that does not answer on a forced end', async () => {
    await silentAgent(async (socketPath, accepted) => {
      const { client } = start({ password: undefined, agent: socketPath });
      await flush();
      let answer;
      clients[0].connect.mock.calls[0][0].agent.getIdentities(error => {
        answer = error ? error.message : 'answered';
      });
      while (accepted.length === 0) {
        await flush();
      }
      const closed = new Promise(resolve => accepted[0].once('close', resolve));

      client.end(undefined, true);
      await closed;
      await flush();
      expect(answer).toBe('Failed to retrieve identities from agent');
    });
  });

  test.each([
    ['forced', true],
    ['not forced', false],
  ])('after an end %s, destroys a stream to the agent that comes, and does not ask the agent again', async (name, force) => {
    const pending = [];
    jest.spyOn(ssh2, 'createAgent').mockImplementation(() => ({ getStream: cb => pending.push(cb) }));
    const { client } = start({ agent: '/agent.sock' });
    await flush();
    const { agent } = clients[0].connect.mock.calls[0][0];
    const answers = [];
    const answer = (error, stream) => answers.push(error ? error.message : stream);
    agent.getStream(answer);

    client.end(undefined, force);
    const stream = new PassThrough();
    pending[0](null, stream);
    agent.getStream(answer);
    await flush();

    expect(stream.destroyed).toBe(true);
    expect(pending).toHaveLength(1);
    expect(answers).toEqual(['The connection was closed', 'The connection was closed']);
  });

  test('destroys the streams to an agent that does not answer when the connection fails', async () => {
    await silentAgent(async (socketPath, accepted) => {
      const { client, state } = start({ password: undefined, agent: socketPath });
      await flush();
      let answer;
      clients[0].connect.mock.calls[0][0].agent.getIdentities(error => {
        answer = error ? error.message : 'answered';
      });
      while (accepted.length === 0) {
        await flush();
      }
      const closed = new Promise(resolve => accepted[0].once('close', resolve));

      // As ssh2 reports its ready timeout.
      clients[0].emit('error', new Error('Timed out while waiting for handshake'));
      await closed;
      await flush();
      expect(state()).toBe('[name.example]: Timed out while waiting for handshake');
      expect(client.isDropped).toBe(false);
      expect(answer).toBe('Failed to retrieve identities from agent');
    });
  });

  test('destroys a socket to an OpenSSH agent that is still connecting', async () => {
    const connect = net.Socket.prototype.connect;
    const held = [];
    jest.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (...args) {
      if (args[0] === '/held/agent.sock') {
        held.push(this);
        this.connecting = true;
        return this;
      }
      return connect.apply(this, args);
    });
    const { client } = start({ agent: '/held/agent.sock' });
    await flush();
    let answer;
    clients[0].connect.mock.calls[0][0].agent.getIdentities(error => {
      answer = error ? error.message : 'answered';
    });
    expect(held).toHaveLength(1);

    client.end(undefined, true);
    await flush();
    expect(held[0].destroyed).toBe(true);
    expect(answer).toBe('Failed to connect to agent');
  });
});

describe('SSHClient dropped while ssh2 starts the connection', () => {
  const net = require('net');

  test('leaves no socket nor timer when the debug logger ends it', async () => {
    const accepted = [];
    const server = net.createServer(socket => {
      accepted.push(socket);
      socket.on('error', () => undefined);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); // DevSkim: ignore DS162092
    try {
      let client;
      const option = {
        host: '127.0.0.1', // DevSkim: ignore DS162092
        port: server.address().port,
        username: 'user',
        password: 'p',
        connectTimeout: 60000,
        // ssh2 logs before it starts the TCP connection.
        debug: message => {
          if (/Trying/.test(message)) {
            client.end(undefined, true);
          }
        },
      };
      client = new SSHClient(option);
      const result = client
        .connect(option, { askForPasswd: jest.fn().mockResolvedValue(undefined), logger })
        .then(() => 'open', error => error.message);

      expect(await result).toBe('The connection was closed');
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(accepted.length).toBe(0);
      expect(client._client._sock.destroyed).toBe(true);
      const timer = client._client._readyTimeout;
      expect(timer === undefined || timer._destroyed).toBe(true);
    } finally {
      accepted.forEach(socket => socket.destroy());
      await new Promise(resolve => server.close(resolve));
    }
  });
});
