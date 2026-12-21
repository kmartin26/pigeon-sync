const fs = require('fs');
const os = require('os');
const path = require('path');
const stream = require('stream');
const { Client, Server } = require('ssh2');
const { generateKeyPair } = require('../helper/sshKeys');
const { default: SSHClient } = require('../../src/core/remote-client/sshClient');
const { ErrorCode } = require('../../src/core/remote-client/remoteClient');
const { createStoreVerifier, fingerprintOf, parseHostKeyText, updateTrustStore, withKeyAdded } = require('../../src/core/hostKeys');
const { probeHostKey } = require('../../src/core/hostKeys/probe');
const { default: logger } = require('../../src/logger');

// The real ssh2 client against a real ssh2 server, joined by streams in
// memory: no network. The server tells which messages it received, so these
// tests prove the order of the verification and of the authentication.

// Two streams joined in memory. Each chunk reaches the other side on a later
// turn of the event loop, as from a socket: ssh2 does not expect a packet to
// arrive while it is still sending the previous one.
// `alterB` may change what side b writes.
function duplexPair(alterB = chunk => chunk) {
  let a;
  let b;
  const side = (other, alter = chunk => chunk) => () =>
    new stream.Duplex({
      read() {},
      write(chunk, encoding, done) {
        const copy = alter(Buffer.from(chunk));
        setImmediate(() => other().push(copy));
        done();
      },
      final(done) {
        setImmediate(() => other().push(null));
        done();
      },
    });
  a = side(() => b)();
  b = side(() => a, alterB)();
  return [a, b];
}

// Keys are generated at test time.
function hostKey() {
  const pair = generateKeyPair('ed25519');
  return { private: pair.private, public: pair.public, blob: Buffer.from(pair.public.split(' ')[1], 'base64') };
}

const serverKey = hostKey();
const otherKey = hostKey();
const hopKey = hostKey();

// A server that accepts the password "secret" and serves SFTP; `log` receives
// the messages it reads, `events` the authentications and the ready event.
function sshServer(key, log, events, connections = []) {
  return new Server({ hostKeys: [key.private], debug: line => log.push(line) }, client => {
    connections.push(client);
    client.on('authentication', ctx => {
      events.push(`auth ${ctx.method}`);
      if (ctx.method === 'password' && ctx.password === 'secret') {
        ctx.accept();
      } else {
        ctx.reject(['password']);
      }
    });
    client.on('ready', () => {
      events.push('ready');
      client.on('session', accept => {
        accept().on('sftp', acceptSftp => {
          acceptSftp();
        });
      });
      client.on('tcpip', (accept, reject, info) => {
        events.push(`tcpip ${info.destIP}:${info.destPort}`);
        const route = routes[`${info.destIP}:${info.destPort}`];
        if (!route) {
          return reject();
        }
        route.injectSocket(accept());
      });
    });
    client.on('error', () => undefined);
  });
}

// The servers that a forwarded connection reaches, by host and port.
let routes;
// The servers that a direct connection reaches: ssh2 gets a stream in memory
// instead of a socket.
let directServers;
// Changes what the servers write, or null.
let alterServer;
let base;

beforeEach(() => {
  routes = {};
  directServers = {};
  alterServer = null;
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-wire-')));
  const connect = Client.prototype.connect;
  jest.spyOn(Client.prototype, 'connect').mockImplementation(function(cfg) {
    if (cfg.sock) {
      return connect.call(this, cfg);
    }
    const server = directServers[`${cfg.hostname || cfg.host}:${cfg.port}`];
    const [local, remote] = duplexPair(chunk => (alterServer ? alterServer(chunk) : chunk));
    server.injectSocket(remote);
    return connect.call(this, { ...cfg, sock: local });
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

function storeWith(entries) {
  const file = path.join(base, 'pigeon-sync', 'known_hosts');
  updateTrustStore(file, store => ({
    store: entries.reduce((next, [endpoint, key]) => withKeyAdded(next, endpoint, parseHostKeyText(key.public)), store),
    result: null,
  }));
  return file;
}

const received = (log, message) => log.some(line => line.includes(`Inbound: Received ${message}`));

async function connectSSH(option, verifierFile) {
  const client = new SSHClient(option);
  const config = { askForPasswd: jest.fn().mockResolvedValue(undefined), logger };
  if (verifierFile) {
    config.hostKeyVerifier = createStoreVerifier(verifierFile);
  }
  try {
    await client.connect(option, config);
    return { client };
  } catch (error) {
    return { client, error };
  }
}

describe('host key verification with ssh2', () => {
  test('a trusted key: the connection authenticates and opens SFTP (control)', async () => {
    const log = [];
    const events = [];
    directServers['ssh.test:2222'] = sshServer(serverKey, log, events);
    const file = storeWith([['[ssh.test]:2222', serverKey]]);
    const { client, error } = await connectSSH({ host: 'ssh.test', port: 2222, username: 'u', password: 'secret' }, file);
    expect(error).toBeUndefined();
    expect(events).toEqual(['auth none', 'auth password', 'ready']);
    expect(received(log, 'SERVICE_REQUEST')).toBe(true);
    expect(received(log, 'USERAUTH_REQUEST')).toBe(true);
    client.end();
  });

  test.each([
    ['a changed key', [['[ssh.test]:2222', otherKey]], 'has changed'],
    ['an unknown key', [['[other.test]:2222', serverKey]], 'is not trusted'],
    ['an empty store', [], 'is not trusted'],
  ])('%s: refused before any authentication message', async (label, entries, message) => {
    const log = [];
    const events = [];
    directServers['ssh.test:2222'] = sshServer(serverKey, log, events);
    const file = storeWith(entries);
    const { error } = await connectSSH(
      { host: 'ssh.test', port: 2222, username: 'u', password: 'secret', agent: '/nonexistent/agent.sock' },
      file
    );
    expect(error).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
    expect(error.message).toContain(message);
    expect(error.message).toContain(fingerprintOf(serverKey.blob));
    expect(error.message).not.toContain('secret');
    await new Promise(resolve => setImmediate(resolve));
    expect(events).toEqual([]);
    expect(received(log, 'SERVICE_REQUEST')).toBe(false);
    expect(received(log, 'USERAUTH_REQUEST')).toBe(false);
  });

  test('the hostHash of the config does not hide the key from the verifier', async () => {
    const log = [];
    directServers['ssh.test:2222'] = sshServer(serverKey, log, []);
    const file = storeWith([['[ssh.test]:2222', serverKey]]);
    const { client, error } = await connectSSH(
      { host: 'ssh.test', port: 2222, username: 'u', password: 'secret', hostHash: 'sha256' },
      file
    );
    expect(error).toBeUndefined();
    client.end();
  });

  test('a new key exchange started by the server keeps the connection, without reading the store', async () => {
    const log = [];
    const connections = [];
    directServers['ssh.test:2222'] = sshServer(serverKey, log, [], connections);
    const file = storeWith([['[ssh.test]:2222', serverKey]]);
    const verifier = createStoreVerifier(file);
    const verify = jest.spyOn(verifier, 'verify');
    const option = { host: 'ssh.test', port: 2222, username: 'u', password: 'secret' };
    const client = new SSHClient(option);
    await client.connect(option, { askForPasswd: jest.fn(), logger, hostKeyVerifier: verifier });
    fs.rmSync(file);
    await new Promise((resolve, reject) => connections[0].rekey(error => (error ? reject(error) : resolve())));
    // The client answers the new exchange on a later turn.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(client.isClosed).toBe(false);
    client.end();
  });

  test('two connections: each server is verified, and a refused second one gets no authentication', async () => {
    const hopLog = [];
    const hopEvents = [];
    const targetLog = [];
    const targetEvents = [];
    directServers['bastion.test:2200'] = sshServer(hopKey, hopLog, hopEvents);
    routes['10.0.0.5:22'] = sshServer(serverKey, targetLog, targetEvents);
    const option = {
      host: 'bastion.test',
      port: 2200,
      username: 'u',
      password: 'secret',
      hop: { host: '10.0.0.5', port: 22, username: 'u', password: 'secret' },
    };

    const trusted = storeWith([['[bastion.test]:2200', hopKey], ['10.0.0.5', serverKey]]);
    const ok = await connectSSH(JSON.parse(JSON.stringify(option)), trusted);
    expect(ok.error).toBeUndefined();
    expect(hopEvents).toEqual(['auth none', 'auth password', 'ready', 'tcpip 10.0.0.5:22']);
    expect(targetEvents).toEqual(['auth none', 'auth password', 'ready']);
    ok.client.end();

    fs.rmSync(path.dirname(trusted), { recursive: true });
    hopEvents.length = 0;
    targetEvents.length = 0;
    targetLog.length = 0;
    const refused = storeWith([['[bastion.test]:2200', hopKey], ['10.0.0.5', otherKey]]);
    const second = await connectSSH(JSON.parse(JSON.stringify(option)), refused);
    expect(second.error).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
    expect(second.error.message).toContain('10.0.0.5');
    expect(targetEvents).toEqual([]);
    expect(received(targetLog, 'USERAUTH_REQUEST')).toBe(false);
    expect(received(targetLog, 'SERVICE_REQUEST')).toBe(false);
    second.client.end();
  });

  test('a refused first server: the second one is never reached', async () => {
    const hopLog = [];
    const hopEvents = [];
    const targetEvents = [];
    directServers['bastion.test:2200'] = sshServer(hopKey, hopLog, hopEvents);
    routes['10.0.0.5:22'] = sshServer(serverKey, [], targetEvents);
    const file = storeWith([['[bastion.test]:2200', otherKey], ['10.0.0.5', serverKey]]);
    const { error } = await connectSSH(
      {
        host: 'bastion.test',
        port: 2200,
        username: 'u',
        password: 'secret',
        hop: { host: '10.0.0.5', port: 22, username: 'u', password: 'secret' },
      },
      file
    );
    expect(error).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
    expect(hopEvents).toEqual([]);
    expect(received(hopLog, 'USERAUTH_REQUEST')).toBe(false);
    expect(targetEvents).toEqual([]);
  });
});

describe('probeHostKey with ssh2', () => {
  test('the expected fingerprint: the key, after the signature, and no SERVICE_REQUEST', async () => {
    const log = [];
    const events = [];
    directServers['ssh.test:22'] = sshServer(serverKey, log, events);
    const result = await probeHostKey({ host: 'ssh.test', port: 22, fingerprint: fingerprintOf(serverKey.blob), timeout: 5000 });
    expect(result.status).toBe('match');
    expect(result.blob.equals(serverKey.blob)).toBe(true);
    expect(result.type).toBe('ssh-ed25519');
    await new Promise(resolve => setImmediate(resolve));
    expect(received(log, 'SERVICE_REQUEST')).toBe(false);
    expect(received(log, 'USERAUTH_REQUEST')).toBe(false);
    expect(log.some(line => line.includes('Inbound: NEWKEYS'))).toBe(true);
    expect(events).toEqual([]);
  });

  test('another fingerprint: a mismatch, before NEWKEYS', async () => {
    const log = [];
    directServers['ssh.test:22'] = sshServer(serverKey, log, []);
    const result = await probeHostKey({ host: 'ssh.test', port: 22, fingerprint: fingerprintOf(otherKey.blob), timeout: 5000 });
    expect(result).toEqual({ status: 'mismatch', type: 'ssh-ed25519', fingerprint: fingerprintOf(serverKey.blob) });
    await new Promise(resolve => setImmediate(resolve));
    expect(log.some(line => line.includes('Inbound: NEWKEYS'))).toBe(false);
    expect(received(log, 'SERVICE_REQUEST')).toBe(false);
  });

  test('the expected key with a signature that does not verify: no match', async () => {
    // A server that shows a public key without its private key cannot sign
    // the exchange with it. The reply of the key exchange (message 31, in
    // clear before NEWKEYS) gets the last byte of its signature changed: the
    // key, and so the fingerprint, stay the expected ones.
    let altered = 0;
    alterServer = chunk => {
      if (chunk.length > 5 && chunk[5] === 31) {
        const length = chunk.readUInt32BE(0);
        const padding = chunk[4];
        const last = 4 + length - padding - 1;
        if (chunk.length >= 4 + length) {
          chunk[last] ^= 0xff;
          altered += 1;
        }
      }
      return chunk;
    };
    const log = [];
    const events = [];
    directServers['ssh.test:22'] = sshServer(serverKey, log, events);
    const result = await probeHostKey({ host: 'ssh.test', port: 22, fingerprint: fingerprintOf(serverKey.blob), timeout: 5000 });
    expect(altered).toBe(1);
    expect(result).toEqual({ status: 'error', reason: 'handshake' });
    expect(events).toEqual([]);
  });

  test('a server with the private key of another one does not match', async () => {
    const log = [];
    directServers['ssh.test:22'] = sshServer(otherKey, log, []);
    const result = await probeHostKey({ host: 'ssh.test', port: 22, fingerprint: fingerprintOf(serverKey.blob), timeout: 5000 });
    expect(result.status).toBe('mismatch');
  });
});
