const { EventEmitter } = require('events');
const dns = require('dns');
// Before sshClient: the file systems and the clients import each other.
const { RemoteConnection } = require('../../src/core/remoteFs');
const { default: SSHClient } = require('../../src/core/remote-client/sshClient');
const { default: logger } = require('../../src/logger');

// The errors that SSHClient rejects keep the kind of the failure that ssh2
// gives (`level`, `code`), or name the step that failed, without any change of
// their message. A fake ssh2 client fails as ssh2 does.

describe('SSHClient kind of a connection failure', () => {
  let failures;
  let clients;

  beforeEach(() => {
    failures = {};
    clients = [];
    jest.spyOn(SSHClient.prototype, '_initClient').mockImplementation(() => {
      const client = new EventEmitter();
      clients.push(client);
      client.connect = jest.fn(options => {
        process.nextTick(() => {
          if (failures.closeAfterBanner && failures.closeAfterBanner(options.host)) {
            // ssh2 emits end then close; each one alone must give the mark.
            (failures.closeEvents || ['end', 'close']).forEach(event => client.emit(event));
            return;
          }
          const failure = failures.connect && failures.connect(options.host);
          if (failure) {
            client.emit('error', failure);
            client.emit('close');
            return;
          }
          client.emit('ready');
        });
      });
      client.end = jest.fn();
      client.destroy = jest.fn();
      client.forwardOut = jest.fn((srcHost, srcPort, dstHost, dstPort, cb) => {
        if (failures.closeDuringForward) {
          // The bastion goes away before it answers: ssh2 emits end and close,
          // then fails the pending channel open.
          process.nextTick(() => {
            client.emit('end');
            client.emit('close');
            cb(new Error('No response from server'));
          });
          return;
        }
        if (failures.forward) {
          cb(failures.forward);
          return;
        }
        cb(null, new EventEmitter());
      });
      client.sftp = jest.fn(cb => {
        if (failures.sftp) {
          cb(failures.sftp);
          return;
        }
        cb(null, new EventEmitter());
      });
      return client;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function ssh2Error(message, properties) {
    return Object.assign(new Error(message), properties);
  }

  function connect(option) {
    return new SSHClient(option).connect(option, {
      askForPasswd: jest.fn().mockResolvedValue(undefined),
      logger,
    });
  }

  const DIRECT = { host: 'server', port: 22, username: 'user', password: 'pw' };
  const HOPPED = {
    host: 'bastion',
    port: 22,
    username: 'user',
    password: 'pw',
    hop: { host: 'server', port: 22, username: 'user', password: 'pw' },
  };

  test.each([
    ['client-socket', 'ECONNREFUSED', 'connect ECONNREFUSED 192.0.2.10:22'],
    ['client-timeout', undefined, 'Timed out while waiting for handshake'],
    ['client-authentication', undefined, 'All configured authentication methods failed'],
    ['client-dns', 'ENOTFOUND', 'getaddrinfo ENOTFOUND server'],
  ])('keeps the level %s and the code %s, with the message of before', async (level, code, message) => {
    failures.connect = () => ssh2Error(message, code === undefined ? { level } : { level, code });

    const error = await connect(DIRECT).catch(failure => failure);

    expect(error.message).toBe(`[server]: ${message}`);
    expect(error.level).toBe(level);
    expect(error.sshCode).toBe(code);
    expect(error).not.toHaveProperty('code');
  });

  test('an error without a level or a code gets none', async () => {
    failures.connect = () => new Error('something else');

    const error = await connect(DIRECT).catch(failure => failure);

    expect(error.message).toBe('[server]: something else');
    expect(error).not.toHaveProperty('level');
    expect(error).not.toHaveProperty('sshCode');
  });

  test('a code that is not a string or a number is not kept', async () => {
    failures.connect = () => ssh2Error('odd', { level: 'protocol', code: { nested: true } });

    const error = await connect(DIRECT).catch(failure => failure);

    expect(error.level).toBe('protocol');
    expect(error).not.toHaveProperty('sshCode');
  });

  test('the failure of the connection to the server behind the bastion keeps its level', async () => {
    failures.connect = host =>
      host === 'server'
        ? ssh2Error('All configured authentication methods failed', { level: 'client-authentication' })
        : undefined;

    const error = await connect(HOPPED).catch(failure => failure);

    expect(error.message).toBe('[server]: All configured authentication methods failed');
    expect(error.level).toBe('client-authentication');
  });

  test('a bastion that refuses to forward gives the level hop-forward, with the message of ssh2', async () => {
    const refusal = ssh2Error('(SSH) Channel open failure: administratively prohibited', { reason: 1 });
    failures.forward = refusal;

    const error = await connect(HOPPED).catch(failure => failure);

    expect(error).toBe(refusal);
    expect(error.message).toBe('(SSH) Channel open failure: administratively prohibited');
    expect(error.level).toBe('hop-forward');
  });

  test('a refused SFTP subsystem gives the level sftp-subsystem, with the message of ssh2', async () => {
    const refusal = new Error('Unable to start subsystem: sftp');
    failures.sftp = refusal;

    const error = await connect(DIRECT).catch(failure => failure);

    expect(error).toBe(refusal);
    expect(error.message).toBe('Unable to start subsystem: sftp');
    expect(error.level).toBe('sftp-subsystem');
  });
  test.each([[['end']], [['close']], [['end', 'close']]])(
    'a server that closes the connection after its banner (%j) gives the level connection-closed',
    async events => {
      failures.closeAfterBanner = () => true;
      failures.closeEvents = events;

      const error = await connect(DIRECT).catch(failure => failure);

      expect(error.message).toBe('The connection was closed');
      expect(error.level).toBe('connection-closed');
    }
  );

  test('a server that closes after its banner gives the level connection-closed through a connection of a session', async () => {
    // The connection subscribes to the end of its client before it connects:
    // the mark must still reach the connection that opens.
    failures.closeAfterBanner = () => true;
    const ports = {
      logger,
      connectionIndicator: { connecting: jest.fn(), connected: jest.fn() },
      secretPrompt: jest.fn().mockResolvedValue(undefined),
    };
    const onClose = jest.fn();
    const connection = new RemoteConnection('server', { ...DIRECT, protocol: 'sftp', remoteTimeOffsetInHours: 0 }, ports, onClose);
    connection.open();

    const error = await connection.acquire({}).catch(failure => failure);

    expect(error.message).toBe('The connection was closed');
    expect(error.level).toBe('connection-closed');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('the server behind the bastion that closes after its banner gives the level connection-closed', async () => {
    failures.closeAfterBanner = host => host === 'server';

    const error = await connect(HOPPED).catch(failure => failure);

    expect(error.message).toBe('The connection was closed');
    expect(error.level).toBe('connection-closed');
  });

  test('a bastion that goes away while it forwards gives the level connection-closed', async () => {
    failures.closeDuringForward = true;

    const error = await connect(HOPPED).catch(failure => failure);

    expect(error.message).toBe('The connection was closed');
    expect(error.level).toBe('connection-closed');
  });

  test('a DISCONNECT of the server keeps its numeric reason, without a level', async () => {
    failures.connect = () => ssh2Error('No more authentication methods available', { code: 14 });

    const error = await connect(DIRECT).catch(failure => failure);

    expect(error.message).toBe('[server]: No more authentication methods available');
    expect(error.sshCode).toBe(14);
    expect(error).not.toHaveProperty('code');
    expect(error).not.toHaveProperty('level');
  });

  test('the address lookup of forceIPv4 that fails gives the level client-dns, with the message of before', async () => {
    jest.spyOn(dns.promises, 'lookup').mockRejectedValue(new Error('getaddrinfo ENOTFOUND server'));

    const error = await connect({ ...DIRECT, forceIPv4: true }).catch(failure => failure);

    expect(error.message).toBe("[server]: Error while looking up IPv4 address for 'server': Error: getaddrinfo ENOTFOUND server");
    expect(error.level).toBe('client-dns');
  });
  test('an SSH disconnection after the connection gives the listeners of the end no numeric code', async () => {
    // 2 is the reason PROTOCOL_ERROR of SSH, and the status of SFTP for a
    // missing file: a request in progress must not read it as a missing file.
    const client = new SSHClient(DIRECT);
    const ended = [];
    client.onEnd(error => ended.push(error));
    await client.connect(DIRECT, { askForPasswd: jest.fn().mockResolvedValue(undefined), logger });

    clients[0].emit('error', ssh2Error('Protocol error', { code: 2 }));

    expect(ended).toHaveLength(1);
    expect(ended[0]).not.toHaveProperty('code');
    expect(ended[0].sshCode).toBe(2);
    expect(ended[0].message).toBe('[server]: Protocol error');
  });
});
