const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { utils } = require('ssh2');
const { default: SSHClient } = require('../../src/core/remote-client/sshClient');
const localFs = require('../../src/core/localFs').default;
const { default: logger } = require('../../src/logger');

// Keys are generated at test time, so no private key is committed.
const generateKey = () => utils.generateKeyPairSync('ed25519').private;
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
