const { EventEmitter } = require('events');
const { default: SSHClient, hostKeyEndpointOf } = require('../../src/core/remote-client/sshClient');
const { ErrorCode } = require('../../src/core/remote-client/remoteClient');
const { destinationIdentity } = require('../../src/core/config/identity');
const { default: logger } = require('../../src/logger');

// The verification of the host keys in sshClient, with a fake ssh2 client that
// calls `hostVerifier` as ssh2 does during the key exchange. The real ssh2 is
// exercised by hostKeyWire.spec.js and by the integration suite.

const KEY = Buffer.from('a host key');
const OTHER_KEY = Buffer.from('another host key');

describe('SSHClient host key verification', () => {
  let connects;
  let forwards;
  let presented;

  beforeEach(() => {
    connects = [];
    forwards = [];
    presented = () => KEY;
    jest.spyOn(SSHClient.prototype, '_initClient').mockImplementation(() => {
      const client = new EventEmitter();
      client.connect = jest.fn(options => {
        connects.push(options);
        process.nextTick(() => {
          if (options.hostVerifier && options.hostVerifier(presented(connects.length)) === false) {
            const error = new Error('Host denied (verification failed)');
            error.level = 'handshake';
            client.emit('error', error);
            client.emit('close');
            return;
          }
          client.emit('ready');
        });
      });
      client.end = jest.fn();
      client.forwardOut = jest.fn((srcHost, srcPort, dstHost, dstPort, cb) => {
        forwards.push(`${dstHost}:${dstPort}`);
        cb(null, new EventEmitter());
      });
      client.sftp = jest.fn(cb => cb(null, new EventEmitter()));
      return client;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function recordingVerifier(answer = () => ({ trusted: true })) {
    const calls = [];
    return {
      calls,
      verify: jest.fn((endpoint, key) => {
        calls.push(endpoint);
        return answer(endpoint, key, calls.length);
      }),
    };
  }

  function connect(option, hostKeyVerifier) {
    const client = new SSHClient(option);
    const ended = [];
    client.onEnd(error => ended.push(error));
    const config = { askForPasswd: jest.fn().mockResolvedValue(undefined), logger };
    if (hostKeyVerifier) {
      config.hostKeyVerifier = hostKeyVerifier;
    }
    return { client, ended, promise: client.connect(option, config) };
  }

  // The servers as destinationIdentity names them, for the same option.
  function identityChain(option) {
    return destinationIdentity({ protocol: 'sftp', remotePath: '/', ...option }).chain.map(({ host, port }) => ({
      host,
      port,
    }));
  }

  const auth = { username: 'user', password: 'secret' };
  const CHAINS = {
    'a direct connection with a port written as text and a HostName': {
      host: 'alias',
      hostname: 'ssh.example.com',
      port: '2222',
      ...auth,
    },
    'a direct connection without a port': { host: 'ssh.example.com', ...auth },
    'a direct connection with the port 0': { host: 'ssh.example.com', port: 0, ...auth },
    'two connections': {
      host: 'bastion.example.com',
      hostname: 'bastion.internal',
      port: 2200,
      ...auth,
      hop: { host: '10.0.0.5', hostname: 'ignored.example.com', port: '22', ...auth },
    },
    'three connections (the middle one connects from this machine, F5)': {
      host: 'a.example.com',
      ...auth,
      hop: [
        { host: 'b.example.com', hostname: 'b.internal', port: 2201, ...auth },
        { host: 'c.example.com', port: 2202, ...auth },
      ],
    },
    'a hop with hops of its own': {
      host: 'a.example.com',
      ...auth,
      hop: [
        { host: 'b.example.com', ...auth },
        { host: 'c.example.com', ...auth, hop: { host: 'd.example.com', port: 2204, ...auth } },
        { host: 'e.example.com', port: 2205, ...auth },
      ],
    },
  };

  test.each(Object.keys(CHAINS))('%s: one verification per connection, named as the identity names it', async name => {
    const option = CHAINS[name];
    const verifier = recordingVerifier();
    const { promise } = connect(JSON.parse(JSON.stringify(option)), verifier);
    await promise;
    expect(verifier.calls).toEqual(identityChain(option));
    expect(connects).toHaveLength(verifier.calls.length);
    for (const options of connects) {
      expect(typeof options.hostVerifier).toBe('function');
    }
  });

  test('without a verifier, the options of ssh2 have no hostVerifier, as before', async () => {
    const option = { ...CHAINS['two connections'], hostHash: 'sha256' };
    const { promise } = connect(JSON.parse(JSON.stringify(option)));
    await promise;
    expect(connects).toHaveLength(2);
    for (const options of connects) {
      expect(Object.prototype.hasOwnProperty.call(options, 'hostVerifier')).toBe(false);
    }
    // The config is passed as it is.
    expect(connects[0].hostHash).toBe('sha256');
  });

  test('with a verifier, the hostHash and the hostVerifier of the config are not used', async () => {
    const configVerifier = jest.fn(() => true);
    const option = { host: 'ssh.example.com', ...auth, hostHash: 'md5', hostVerifier: configVerifier }; // DevSkim: ignore DS126858
    const verifier = recordingVerifier();
    const { promise } = connect(option, verifier);
    await promise;
    expect(connects[0].hostHash).toBeUndefined();
    expect(connects[0].hostVerifier).not.toBe(configVerifier);
    expect(configVerifier).not.toHaveBeenCalled();
    // The key itself reaches the verifier, not a digest.
    expect(verifier.verify.mock.calls[0][1]).toEqual(KEY);
  });

  test('a refused key ends the chain with HOST_KEY_REFUSED', async () => {
    const verifier = recordingVerifier((endpoint, key, count) =>
      count === 2
        ? { trusted: false, code: 'HOST_KEY_CHANGED', message: 'The host key of b.internal:2201 has changed.' }
        : { trusted: true }
    );
    const { promise, ended } = connect(JSON.parse(JSON.stringify(CHAINS['three connections (the middle one connects from this machine, F5)'])), verifier);
    await expect(promise).rejects.toMatchObject({
      code: ErrorCode.HOST_KEY_REFUSED,
      message: 'The host key of b.internal:2201 has changed.',
    });
    // No connection after the refused one, and the client of the chain ends
    // with the refusal.
    expect(connects).toHaveLength(2);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED, message: 'The host key of b.internal:2201 has changed.' });
  });

  test('a refused first server of a chain of two: the chain ends with the refusal, the second is never reached', async () => {
    const verifier = recordingVerifier(() => ({ trusted: false, code: 'HOST_KEY_UNKNOWN', message: 'unknown bastion' }));
    const { promise, ended } = connect({ host: 'bastion.example.com', ...auth, hop: { host: '10.0.0.5', ...auth } }, verifier);
    await expect(promise).rejects.toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED, message: 'unknown bastion' });
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED, message: 'unknown bastion' });
    expect(connects).toHaveLength(1);
    expect(forwards).toEqual([]);
  });

  test('a refused key of the server of the files', async () => {
    const verifier = recordingVerifier(() => ({ trusted: false, code: 'HOST_KEY_UNKNOWN', message: 'unknown key' }));
    const { promise, ended } = connect({ host: 'ssh.example.com', ...auth }, verifier);
    await expect(promise).rejects.toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED, message: 'unknown key' });
    expect(ended[0]).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED, message: 'unknown key' });
  });

  test('a verifier that throws refuses the key', async () => {
    const verifier = { verify: jest.fn(() => { throw new Error('broken'); }) };
    const { promise } = connect({ host: 'ssh.example.com', ...auth }, verifier);
    await expect(promise).rejects.toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED, message: 'The host key could not be verified.' });
  });

  test('a server that the trust store cannot name: refused before any socket', async () => {
    const verifier = recordingVerifier();
    const { promise, ended } = connect({ host: 'ssh.example.com', port: 'x', ...auth }, verifier);
    await expect(promise).rejects.toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
    expect(connects).toHaveLength(0);
    expect(ended).toHaveLength(1);
  });

  test.each([
    ['a name with a space', 'a b', 22],
    ['an IPv6 address with a zone', 'fe80::1%eth0', 22],
    ['an invalid port', '10.0.0.5', 'x'],
  ])('a forwarded server that the trust store cannot name (%s): the first server is never asked to forward', async (label, host, port) => {
    const verifier = recordingVerifier();
    const forwarded = connect({ host: 'ssh.example.com', ...auth, hop: { host, port, ...auth } }, verifier);
    await expect(forwarded.promise).rejects.toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
    expect(connects).toHaveLength(1);
    expect(verifier.calls).toEqual([{ host: 'ssh.example.com', port: 22 }]);
    expect(forwards).toEqual([]);
  });

  test('a forwarded server that the trust store can name is asked to the first server (control)', async () => {
    const verifier = recordingVerifier();
    const { promise } = connect({ host: 'ssh.example.com', ...auth, hop: { host: '10.0.0.5', port: '2222', ...auth } }, verifier);
    await promise;
    expect(forwards).toEqual(['10.0.0.5:2222']);
  });

  test('a later key exchange accepts only the first key, without the store', async () => {
    const verifier = recordingVerifier();
    const { promise } = connect({ host: 'ssh.example.com', ...auth }, verifier);
    await promise;
    const { hostVerifier } = connects[0];
    expect(hostVerifier(KEY)).toBe(true);
    expect(hostVerifier(OTHER_KEY)).toBe(false);
    expect(verifier.verify).toHaveBeenCalledTimes(1);
  });

  test('the server of a forwarded connection', () => {
    const sock = new EventEmitter();
    expect(hostKeyEndpointOf({ host: 'h', hostname: 'ignored', port: 2222, sock })).toEqual({ host: 'h', port: 2222 });
    expect(hostKeyEndpointOf({ host: 'h', port: 0, sock })).toBeNull();
    expect(hostKeyEndpointOf({ port: 22, sock })).toBeNull();
    expect(hostKeyEndpointOf({ host: 'h', hostname: 'real', port: 0 })).toEqual({ host: 'real', port: 22 });
    expect(hostKeyEndpointOf({})).toEqual({ host: 'localhost', port: 22 }); // DevSkim: ignore DS162092
  });
});
