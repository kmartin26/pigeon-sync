// Unit tests of pigeon doctor and of the modules it uses to connect. They never
// connect: the qualification (test/cli/qualification.js) runs the built
// command against disposable servers. Here, the connection is a fake one, and
// every test runs in a temporary home folder.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { Client } = require('ssh2');
const { generateKeyPair } = require('../helper/sshKeys');

const mockCreateConnection = jest.fn();
// How many times a registry of modules loaded connection.ts, and so ssh2.
let mockConnectionLoads = 0;
jest.mock('../../src/cli/connection', () => {
  mockConnectionLoads += 1;
  const actual = jest.requireActual('../../src/cli/connection');
  return { ...actual, createConnection: (...args) => mockCreateConnection(...args) };
});

const { ALLOWED_OPTIONS, REFUSED_OPTIONS, SERVER_HOST_KEY_ALGORITHMS, checkConnectOptions } = require('../../src/cli/connectOptions');
const { connectionFailure, inspectRemotePath, prepareCredentials } = jest.requireActual('../../src/cli/connection');
const { run } = require('../../src/cli/run');
const { default: CustomError } = require('../../src/core/customError');
const { ErrorCode } = require('../../src/core/remote-client/remoteClient');
const { FileType } = require('../../src/core/fs');
const { fingerprintOf } = require('../../src/core/hostKeys/fingerprint');

// Keys are generated at test time.
const hostKey = generateKeyPair('ed25519').public;
const plainKey = generateKeyPair('ed25519').private;
const encryptedKey = generateKeyPair('ed25519', { passphrase: 'fake-passphrase', cipher: 'aes256-cbc' }).private;
const fingerprint = key => fingerprintOf(Buffer.from(key.split(' ')[1], 'base64'));

const SECRET = 'fake-doctor-secret';
const direct = {
  protocol: 'sftp',
  host: 'ssh.example.test',
  port: 2222,
  username: 'u',
  password: SECRET,
  remotePath: '/srv/site',
  connectTimeout: 5000,
};

describe('connection options', () => {
  // The body of Client.prototype.connect in the installed ssh2: every `cfg.x`
  // it reads must be allowed or refused, explicitly.
  test('cover every option that Client.connect of ssh2 reads', () => {
    const source = fs.readFileSync(require.resolve('ssh2/lib/client.js'), 'utf8');
    const start = source.indexOf('\n  connect(cfg) {');
    const end = source.indexOf('\n  end() {', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const read = new Set(Array.from(source.slice(start, end).matchAll(/\bcfg\.([A-Za-z0-9_]+)/g), match => match[1]));
    const listed = [...ALLOWED_OPTIONS, ...REFUSED_OPTIONS];
    expect(new Set(listed).size).toBe(listed.length);
    expect([...read].sort()).toEqual([...listed].sort());
  });

  test('know the host key algorithms of ssh2', () => {
    const { SUPPORTED_SERVER_HOST_KEY } = require('ssh2/lib/protocol/constants');
    expect(SERVER_HOST_KEY_ALGORITHMS).toEqual(SUPPORTED_SERVER_HOST_KEY);
  });

  test('accept a configuration with allowed options only', () => {
    expect(() => checkConnectOptions(direct)).not.toThrow();
    expect(() =>
      checkConnectOptions({ ...direct, algorithms: { serverHostKey: ['ssh-ed25519', 'rsa-sha2-512'] }, hop: { host: 'h', username: 'u', password: 'p' } })
    ).not.toThrow();
  });

  test.each([
    ['a refused option, whatever its value', { ...direct, authHandler: undefined }, 'Connection 1', '"authHandler"'],
    ['a refused option on the hop', { ...direct, hop: { host: 'h', username: 'u', agentForward: false } }, 'Connection 2', '"agentForward"'],
    ['the user of ssh2', { ...direct, user: 'root' }, 'Connection 1', '"user"'],
    ['algorithms other than the host keys', { ...direct, algorithms: { cipher: ['aes128-ctr'] } }, 'Connection 1', '"algorithms"'],
    ['an unknown host key algorithm', { ...direct, algorithms: { serverHostKey: ['ssh-fake'] } }, 'Connection 1', '"algorithms"'],
    ['a repeated host key algorithm', { ...direct, algorithms: { serverHostKey: ['ssh-ed25519', 'ssh-ed25519'] } }, 'Connection 1', '"algorithms"'],
    ['an empty list of host key algorithms', { ...direct, algorithms: { serverHostKey: [] } }, 'Connection 1', '"algorithms"'],
    ['no connectTimeout', { ...direct, connectTimeout: undefined }, 'Connection 1', '"connectTimeout"'],
    ['a connectTimeout of 0', { ...direct, connectTimeout: 0 }, 'Connection 1', '"connectTimeout"'],
    ['a connectTimeout above 600000', { ...direct, connectTimeout: 600001 }, 'Connection 1', '"connectTimeout"'],
    ['a connectTimeout that is not an integer', { ...direct, connectTimeout: 1.5 }, 'Connection 1', '"connectTimeout"'],
    ['a wrong connectTimeout on the hop', { ...direct, hop: [{ host: 'h', connectTimeout: '10' }] }, 'Connection 2', '"connectTimeout"'],
  ])('refuse %s', (name, config, connection, option) => {
    let error;
    try {
      checkConnectOptions(config);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toMatchObject({ code: 'CONFIG_UNSUPPORTED', exitCode: 2 });
    expect(error.message).toContain(connection);
    expect(error.message).toContain(option);
  });
});

describe('credentials', () => {
  const keys = { '/home/u/.ssh/plain': plainKey, '/home/u/.ssh/encrypted': encryptedKey, '/home/u/.ssh/public': hostKey };
  const readPrivateKey = jest.fn(file => keys[file]);

  beforeEach(() => readPrivateKey.mockClear());

  const failure = (config, read = readPrivateKey) => {
    try {
      prepareCredentials(config, read);
    } catch (error) {
      return error;
    }
    throw new Error('no failure');
  };

  test('keeps a password; reads a key once, keeps its path, and gives a copy', () => {
    const config = { ...direct, password: undefined, privateKeyPath: '/home/u/.ssh/plain' };
    const prepared = prepareCredentials(config, readPrivateKey);
    expect(prepared).not.toBe(config);
    expect(prepared.privateKey).toBe(plainKey);
    expect(prepared.privateKeyPath).toBe('/home/u/.ssh/plain');
    expect(config.privateKey).toBeUndefined();
    expect(readPrivateKey).toHaveBeenCalledTimes(1);
    expect(prepareCredentials(direct, readPrivateKey)).toEqual(direct);
  });

  test('reads the local key of the hop, and an encrypted key with its passphrase', () => {
    const config = {
      ...direct,
      hop: [{ host: 'h', username: 'u', localPrivateKeyPath: '/home/u/.ssh/encrypted', passphrase: 'fake-passphrase' }],
    };
    const prepared = prepareCredentials(config, readPrivateKey);
    expect(Array.isArray(prepared.hop)).toBe(true);
    expect(prepared.hop[0].privateKey).toBe(encryptedKey);
    expect(config.hop[0].privateKey).toBeUndefined();
  });

  test('localPrivateKeyPath comes before privateKeyPath, as in the core', () => {
    prepareCredentials({ ...direct, privateKeyPath: '/home/u/.ssh/encrypted', localPrivateKeyPath: '/home/u/.ssh/plain' }, readPrivateKey);
    expect(readPrivateKey.mock.calls).toEqual([['/home/u/.ssh/plain']]);
  });

  test.each([
    ['interactiveAuth', { ...direct, interactiveAuth: true }, 'AUTH_INTERACTIVE_REQUIRED'],
    ['a passphrase to ask', { ...direct, privateKeyPath: '/home/u/.ssh/plain', passphrase: true }, 'AUTH_INTERACTIVE_REQUIRED'],
    ['no credentials', { ...direct, password: undefined }, 'AUTH_INTERACTIVE_REQUIRED'],
    ['an inline key alone, which the core does not count', { ...direct, password: undefined, privateKey: plainKey }, 'AUTH_INTERACTIVE_REQUIRED'],
    ['an encrypted key without passphrase', { ...direct, privateKeyPath: '/home/u/.ssh/encrypted' }, 'AUTH_INTERACTIVE_REQUIRED'],
    ['a wrong passphrase', { ...direct, privateKeyPath: '/home/u/.ssh/encrypted', passphrase: 'wrong' }, 'CREDENTIALS_INVALID'],
    ['a public key', { ...direct, privateKeyPath: '/home/u/.ssh/public' }, 'CREDENTIALS_INVALID'],
    ['a key path of the hop read on the bastion', { ...direct, hop: { host: 'h', privateKeyPath: '/home/u/.ssh/plain' } }, 'CREDENTIALS_UNSUPPORTED'],
    ['a hop without credentials', { ...direct, hop: { host: 'h', username: 'u' } }, 'AUTH_INTERACTIVE_REQUIRED'],
    ['a password of the hop that is not a string', { ...direct, hop: { host: 'h', username: 'u', password: 123 } }, 'CREDENTIALS_INVALID'],
    ['an agent that is not a string', { ...direct, password: undefined, agent: true }, 'CREDENTIALS_INVALID'],
    ['a passphrase that is not a string', { ...direct, privateKeyPath: '/home/u/.ssh/plain', passphrase: 7 }, 'CREDENTIALS_INVALID'],
    ['an empty agent of the hop', { ...direct, hop: { host: 'h', username: 'u', agent: '' } }, 'CREDENTIALS_INVALID'],
    ['an empty key path', { ...direct, password: undefined, privateKeyPath: '' }, 'CREDENTIALS_INVALID'],
    ['an empty local key path of the hop', { ...direct, hop: { host: 'h', username: 'u', localPrivateKeyPath: '' } }, 'CREDENTIALS_INVALID'],
  ])('refuses %s, without any secret in the message', (name, config, code) => {
    const error = failure(config);
    expect(error).toMatchObject({ code, exitCode: 3 });
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain('fake-passphrase');
    expect(error.message).not.toContain('PRIVATE KEY');
  });

  test('a key that cannot be read stops the check', () => {
    const read = () => {
      throw Object.assign(new Error('A private key of the configuration cannot be used: no file.'), { code: 'CREDENTIALS_INVALID' });
    };
    expect(failure({ ...direct, privateKeyPath: '/home/u/.ssh/none' }, read).code).toBe('CREDENTIALS_INVALID');
  });
});

describe('failures of the connection', () => {
  const withLevel = level => Object.assign(new Error(`${SECRET} from the server`), { level });

  test.each([
    ['client-socket', 'NETWORK_ERROR'],
    ['client-dns', 'NETWORK_ERROR'],
    ['protocol', 'NETWORK_ERROR'],
    ['handshake', 'NETWORK_ERROR'],
    ['hop-forward', 'NETWORK_ERROR'],
    ['connection-closed', 'NETWORK_ERROR'],
    ['client-timeout', 'CONNECTION_TIMEOUT'],
    ['client-authentication', 'AUTH_FAILED'],
    ['agent', 'AUTH_FAILED'],
    ['sftp-subsystem', 'SFTP_UNAVAILABLE'],
  ])('level %s: %s, with a fixed message', (level, code) => {
    const error = connectionFailure(withLevel(level), []);
    expect(error).toMatchObject({ code, exitCode: 3 });
    expect(error.message).not.toContain(SECRET);
  });

  test('a disconnection by the server, by its reason', () => {
    expect(connectionFailure(Object.assign(new Error('x'), { sshCode: 14 }), []).code).toBe('AUTH_FAILED');
    expect(connectionFailure(Object.assign(new Error('x'), { sshCode: 11 }), []).code).toBe('NETWORK_ERROR');
  });

  test('a refused host key: the last refusal of the verifier', () => {
    const refused = new CustomError(ErrorCode.HOST_KEY_REFUSED, 'refused');
    const refusal = { code: 'HOST_KEY_CHANGED', message: 'The host key changed.', server: '[h]:22' };
    expect(connectionFailure(refused, [refusal])).toMatchObject({ code: 'HOST_KEY_CHANGED', details: { server: '[h]:22' } });
    expect(connectionFailure(refused, []).code).toBe('HOST_KEY_CHANGED');
  });

  test('a prompt that the core cancelled', () => {
    expect(connectionFailure(new CustomError(ErrorCode.CONNECT_CANCELLED, 'cancelled'), []).code).toBe('AUTH_INTERACTIVE_REQUIRED');
  });

  test('anything else is an internal error', () => {
    expect(connectionFailure(new Error(SECRET), [])).toMatchObject({ code: 'INTERNAL_ERROR', exitCode: 1, message: 'Internal error.' });
    expect(connectionFailure(Object.assign(new Error('x'), { level: 'other' }), []).code).toBe('INTERNAL_ERROR');
    expect(connectionFailure(undefined, []).code).toBe('INTERNAL_ERROR');
  });
});

describe('remote path', () => {
  const remote = lstat => ({ lstat: jest.fn(lstat) });

  test('by lstat only', async () => {
    const fs1 = remote(async () => ({ type: FileType.Directory }));
    expect(await inspectRemotePath(fs1, '/srv/site')).toBe('folder');
    expect(fs1.lstat).toHaveBeenCalledWith('/srv/site');
    expect(await inspectRemotePath(remote(async () => ({ type: FileType.SymbolicLink })), '/r')).toBe('not-folder');
    expect(await inspectRemotePath(remote(async () => ({ type: FileType.File })), '/r')).toBe('not-folder');
  });

  test('without the final separators of the remote path: a link named with "/" is not followed', async () => {
    const remoteFs = remote(async () => ({ type: FileType.SymbolicLink }));
    expect(await inspectRemotePath(remoteFs, '/srv/link/')).toBe('not-folder');
    expect(await inspectRemotePath(remoteFs, '/srv/link//')).toBe('not-folder');
    expect(await inspectRemotePath(remoteFs, '///')).toBe('not-folder');
    expect(remoteFs.lstat.mock.calls).toEqual([['/srv/link'], ['/srv/link'], ['/']]);
  });

  test.each([
    [2, 'missing'],
    [3, 'REMOTE_PATH_UNREADABLE'],
    [4, 'REMOTE_PATH_UNREADABLE'],
    [undefined, 'CONNECTION_LOST'],
  ])('status %s: %s', async (code, expected) => {
    const result = inspectRemotePath(remote(async () => Promise.reject(Object.assign(new Error('x'), { code }))), '/r');
    if (expected === 'missing') {
      expect(await result).toBe('missing');
    } else {
      await expect(result).rejects.toMatchObject({ code: expected, exitCode: 3 });
    }
  });
});

describe('pigeon doctor', () => {
  let base;
  let home;
  let workspace;
  let connects;

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-doctor-spec-')));
    home = path.join(base, 'home');
    workspace = path.join(base, 'ws');
    fs.mkdirSync(home, { recursive: true });
    jest.spyOn(os, 'homedir').mockReturnValue(home);
    // Only the fake connection of a test connects.
    connects = [];
    jest.spyOn(Client.prototype, 'connect').mockImplementation(cfg => connects.push(cfg));
    jest.spyOn(net, 'connect').mockImplementation(() => connects.push('net'));
    mockCreateConnection.mockReset();
    mockCreateConnection.mockImplementation(() => {
      throw new Error('no connection expected');
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    expect(connects).toEqual([]);
    fs.rmSync(base, { recursive: true, force: true });
  });

  const execute = (argv, config, { env = {}, platform = 'linux', interrupts, home: homeFolder = home } = {}) => {
    fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.vscode', 'sftp.json'), JSON.stringify(config));
    return run({ argv: argv.concat('--workspace', workspace), cwd: base, home: homeFolder, env, nodeVersion: 'v22.18.0', platform, interrupts });
  };

  const doctor = async (config, options) => {
    const output = await execute(['doctor', '--json'], config, options);
    expect(output.stderr).toBe('');
    expect(output.stdout).not.toContain(SECRET);
    return { exitCode: output.exitCode, doc: JSON.parse(output.stdout) };
  };

  const statuses = doc => doc.checks.map(check => `${check.check} ${check.status}${check.code ? ` ${check.code}` : ''}`);

  const allow = async config => {
    const output = await execute(['targets', '--json'], config);
    const id = JSON.parse(output.stdout).targets[0].destination.id;
    const folder = path.join(home, '.config', 'pigeon-sync');
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.chmodSync(folder, 0o700);
    const file = path.join(folder, 'destinations.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, destinations: [{ id, allow: ['read'] }] }), { mode: 0o600 });
    return id;
  };

  const trust = async (config, key = hostKey) => {
    const output = await execute(['trust', '--json', '--fingerprint', fingerprint(key), '--key', key], config);
    expect(output.exitCode).toBe(0);
  };

  test('refuses Windows before reading the workspace', async () => {
    const output = await run({ argv: ['doctor', '--json', '--workspace', path.join(base, 'none')], cwd: base, home, env: {}, nodeVersion: 'v22.18.0', platform: 'win32' });
    expect(output.exitCode).toBe(2);
    expect(JSON.parse(output.stdout).error.code).toBe('PLATFORM_UNSUPPORTED');
  });

  test('without a policy: refused (5), and ssh2 is never needed', async () => {
    let doc;
    let exitCode;
    const loads = mockConnectionLoads;
    await jest.isolateModulesAsync(async () => {
      const isolated = require('../../src/cli/run');
      fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
      fs.writeFileSync(path.join(workspace, '.vscode', 'sftp.json'), JSON.stringify(direct));
      const output = await isolated.run({ argv: ['doctor', '--json', '--workspace', workspace], cwd: base, home, env: {}, nodeVersion: 'v22.18.0', platform: 'linux' });
      exitCode = output.exitCode;
      doc = JSON.parse(output.stdout);
    });
    expect(mockConnectionLoads).toBe(loads);
    expect(exitCode).toBe(5);
    expect(doc.error.code).toBe('DESTINATION_NOT_ALLOWED');
    expect(doc.policy).toEqual({ file: path.join(home, '.config', 'pigeon-sync', 'destinations.json'), allowed: false });
    expect(statuses(doc)).toEqual([
      'configuration ok',
      'protocol ok',
      'policy failed DESTINATION_NOT_ALLOWED',
      'hostKeys skipped',
      'credentials skipped',
      'connection skipped',
      'remotePath skipped',
    ]);
  });

  test('a policy inside the workspace: refused (5) before it is read', async () => {
    const { exitCode, doc } = await doctor(direct, { env: { XDG_CONFIG_HOME: path.join(workspace, 'config') } });
    expect(exitCode).toBe(5);
    expect(doc.error.code).toBe('POLICY_INSIDE_WORKSPACE');
  });

  test('a policy inside the workspace named with another letter case: refused (5) where the disk ignores the case', async () => {
    fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
    const alias = path.join(base, 'WS');
    if (!fs.existsSync(alias)) {
      // A disk that respects the letter case: WS is another folder.
      return;
    }
    os.homedir.mockReturnValue(alias);
    const { exitCode, doc } = await doctor(direct, { platform: 'darwin', home: alias });
    expect(exitCode).toBe(5);
    expect(doc.error.code).toBe('POLICY_INSIDE_WORKSPACE');
  });

  test('an invalid policy: refused (5)', async () => {
    const folder = path.join(home, '.config', 'pigeon-sync');
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(folder, 'destinations.json'), '{"version": 1, "version": 1, "destinations": []}', { mode: 0o600 });
    const { exitCode, doc } = await doctor(direct);
    expect(exitCode).toBe(5);
    expect(doc.error.code).toBe('POLICY_INVALID');
  });

  test.each([
    ['FTP', { ...direct, protocol: 'ftp' }, 'protocol failed PROTOCOL_UNSUPPORTED', 2],
    ['a refused option', { ...direct, authHandler: ['password'] }, 'protocol failed CONFIG_UNSUPPORTED', 2],
    ['a chain of three connections', { ...direct, hop: [{ host: 'a' }, { host: 'b' }] }, 'protocol failed HOP_CHAIN_UNSUPPORTED', 2],
  ])('%s: refused before the policy', async (name, config, failed, exitCode) => {
    const result = await doctor(config);
    expect(result.exitCode).toBe(exitCode);
    expect(statuses(result.doc)).toContain(failed);
    expect(result.doc.policy.allowed).toBeNull();
  });

  test('two targets: one must be chosen', async () => {
    const { exitCode, doc } = await doctor([direct, { ...direct, host: 'other.example.test' }]);
    expect(exitCode).toBe(2);
    expect(doc.error.code).toBe('TARGET_AMBIGUOUS');
  });

  test('allowed, without a trusted host key: refused (3) before any connection', async () => {
    await allow(direct);
    const { exitCode, doc } = await doctor(direct);
    expect(exitCode).toBe(3);
    expect(doc.policy.allowed).toBe(true);
    expect(doc.error).toMatchObject({ code: 'HOST_KEY_UNKNOWN', details: { server: '[ssh.example.test]:2222' } });
  });

  test('the server behind a bastion needs its own trusted key', async () => {
    const chain = { ...direct, hop: { host: '10.0.0.5', username: 'u', password: SECRET } };
    await allow(chain);
    await trust(chain);
    const { exitCode, doc } = await doctor(chain);
    expect(exitCode).toBe(3);
    expect(doc.error).toMatchObject({ code: 'HOST_KEY_UNKNOWN', details: { server: '10.0.0.5' } });
  });

  test('without credentials: refused (3) before any connection', async () => {
    const config = { ...direct, password: undefined };
    await allow(config);
    await trust(config);
    const { exitCode, doc } = await doctor(config);
    expect(exitCode).toBe(3);
    expect(statuses(doc)).toContain('credentials failed AUTH_INTERACTIVE_REQUIRED');
  });

  test('an agent that is not the one of SSH_AUTH_SOCK, true included: refused with the configuration (2)', async () => {
    const chain = { ...direct, hop: { host: '10.0.0.5', username: 'u', agent: true } };
    const { exitCode, doc } = await doctor(chain);
    expect(exitCode).toBe(2);
    expect(statuses(doc)).toEqual([
      'configuration failed ACCESS_REFUSED', 'protocol skipped', 'policy skipped', 'hostKeys skipped',
      'credentials skipped', 'connection skipped', 'remotePath skipped',
    ]);
  });

  test.each([
    ['an empty agent', { agent: '' }],
    ['an empty privateKeyPath', { privateKeyPath: '' }],
    ['an empty localPrivateKeyPath', { localPrivateKeyPath: '' }],
  ])('a hop that gives %s, which ssh2 would ignore: refused (3) before any connection', async (name, credentials) => {
    const chain = { ...direct, hop: { host: '10.0.0.5', username: 'u', ...credentials } };
    await allow(chain);
    await trust(chain);
    await execute(['trust', '--json', '--hop', '2', '--fingerprint', fingerprint(hostKey), '--key', hostKey], chain);
    const { exitCode, doc } = await doctor(chain);
    expect(exitCode).toBe(3);
    expect(statuses(doc)).toContain('credentials failed CREDENTIALS_INVALID');
    expect(statuses(doc)).toContain('connection skipped');
  });

  describe('with a fake connection', () => {
    let connection;
    let handler;
    let unsubscribed;
    const interrupts = {
      subscribe(next) {
        handler = next;
        return () => {
          unsubscribed += 1;
        };
      },
    };

    beforeEach(async () => {
      await allow(direct);
      await trust(direct);
      handler = undefined;
      unsubscribed = 0;
      connection = { open: jest.fn(), close: jest.fn() };
      mockCreateConnection.mockImplementation(() => connection);
    });

    afterEach(() => {
      expect(unsubscribed).toBe(1);
    });

    const remoteFs = lstat => ({ lstat: jest.fn(lstat) });

    test('a folder: every check passes, the connection is closed once', async () => {
      connection.open.mockResolvedValue(remoteFs(async () => ({ type: FileType.Directory })));
      const { exitCode, doc } = await doctor(direct, { interrupts });
      expect(exitCode).toBe(0);
      expect(doc.checks.every(check => check.status === 'ok')).toBe(true);
      expect(doc.error).toBeUndefined();
      expect(connection.close).toHaveBeenCalledTimes(1);
      const options = mockCreateConnection.mock.calls[0][0];
      expect(options.prepared.password).toBe(SECRET);
      expect(options.storePath).toBe(path.join(home, '.config', 'pigeon-sync', 'known_hosts'));
    });

    test('a missing remote path: a warning, exit 0', async () => {
      connection.open.mockResolvedValue(remoteFs(async () => Promise.reject(Object.assign(new Error('x'), { code: 2 }))));
      const { exitCode, doc } = await doctor(direct, { interrupts });
      expect(exitCode).toBe(0);
      expect(statuses(doc)[6]).toBe('remotePath warning REMOTE_PATH_MISSING');
      expect(connection.close).toHaveBeenCalledTimes(1);
    });

    test('a remote path that is not a folder: 2', async () => {
      connection.open.mockResolvedValue(remoteFs(async () => ({ type: FileType.SymbolicLink })));
      const { exitCode, doc } = await doctor(direct, { interrupts });
      expect(exitCode).toBe(2);
      expect(doc.error.code).toBe('REMOTE_PATH_NOT_FOLDER');
      expect(connection.close).toHaveBeenCalledTimes(1);
    });

    test('a failed connection: its error, and the connection is closed', async () => {
      connection.open.mockRejectedValue(connectionFailure(Object.assign(new Error('x'), { level: 'client-authentication' }), []));
      const { exitCode, doc } = await doctor(direct, { interrupts });
      expect(exitCode).toBe(3);
      expect(statuses(doc)[5]).toBe('connection failed AUTH_FAILED');
      expect(connection.close).toHaveBeenCalledTimes(1);
    });

    test('an error that nothing expected: internal error, and the connection is closed', async () => {
      connection.open.mockRejectedValue(new Error(SECRET));
      const { exitCode, doc } = await doctor(direct, { interrupts });
      expect(exitCode).toBe(1);
      expect(doc.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal error.' });
      expect(connection.close).toHaveBeenCalledTimes(1);
    });

    const waitFor = async condition => {
      for (let turn = 0; turn < 100 && !condition(); turn += 1) {
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(condition()).toBe(true);
    };

    test.each([
      ['while it connects', 'signal', 'connection failed CANCELLED', 130, false],
      ['while it reads the remote path', 'signal', 'remotePath failed CANCELLED', 130, true],
      ['an unexpected error while it connects', 'unexpected', 'connection failed INTERNAL_ERROR', 1, false],
    ])('interrupted %s: closed at once, then ends', async (name, reason, failed, code, connected) => {
      const lstat = jest.fn(() => new Promise(() => undefined));
      connection.open.mockImplementation(() => (connected ? Promise.resolve(remoteFs(lstat)) : new Promise(() => undefined)));
      const result = doctor(direct, { interrupts });
      await waitFor(() => (connected ? lstat.mock.calls.length === 1 : connection.open.mock.calls.length === 1));
      expect(connection.close).not.toHaveBeenCalled();
      handler(reason);
      handler('signal');
      const { exitCode, doc } = await result;
      expect(exitCode).toBe(code);
      expect(statuses(doc)).toContain(failed);
      // Once by the handler; the second call of the end changes nothing.
      expect(connection.close.mock.calls.length).toBeGreaterThanOrEqual(1);
    });

    test('a signal received during the checks before the connection: cancelled (130) without any connection', async () => {
      const early = {
        subscribe(next) {
          // Delivered as a signal is: on a later turn of the event loop.
          setImmediate(() => next('signal'));
          return interrupts.subscribe(next);
        },
      };
      const { exitCode, doc } = await doctor(direct, { interrupts: early });
      expect(exitCode).toBe(130);
      expect(statuses(doc)).toContain('connection failed CANCELLED');
      expect(mockCreateConnection).not.toHaveBeenCalled();
    });

    test('a signal received during a check before the connection that fails: cancelled (130) all the same', async () => {
      const early = {
        subscribe(next) {
          setImmediate(() => next('signal'));
          return interrupts.subscribe(next);
        },
      };
      const { exitCode, doc } = await doctor({ ...direct, password: undefined }, { interrupts: early });
      expect(exitCode).toBe(130);
      expect(statuses(doc)).toContain('credentials failed CANCELLED');
      expect(mockCreateConnection).not.toHaveBeenCalled();
    });

    test('a server that never opens the SFTP channel: CONNECTION_TIMEOUT (3), the connection is closed', async () => {
      connection.open.mockImplementation(() => new Promise(() => undefined));
      const { exitCode, doc } = await doctor({ ...direct, connectTimeout: 20 }, { interrupts });
      expect(exitCode).toBe(3);
      expect(statuses(doc)).toContain('connection failed CONNECTION_TIMEOUT');
      expect(connection.close).toHaveBeenCalledTimes(1);
    });

    test('the connection step waits for each connection, a hop without timeout as ssh2 does, then the SFTP channel', async () => {
      const chain = { ...direct, connectTimeout: 20, hop: { host: '10.0.0.5', username: 'u', password: SECRET } };
      await allow(chain);
      await trust(chain);
      const hop = await execute(['trust', '--json', '--hop', '2', '--fingerprint', fingerprint(hostKey), '--key', hostKey], chain);
      expect(hop.exitCode).toBe(0);
      const delays = [];
      const realSetTimeout = global.setTimeout;
      jest.spyOn(global, 'setTimeout').mockImplementation((callback, delay, ...rest) => {
        delays.push(delay);
        return realSetTimeout(callback, delay, ...rest);
      });
      connection.open.mockResolvedValue(remoteFs(async () => ({ type: FileType.Directory })));
      const { exitCode } = await doctor(chain, { interrupts });
      expect(exitCode).toBe(0);
      // 20 for the first connection, 20000 for the hop, 20 for the channel;
      // then 20 for the remote path.
      expect(delays).toEqual(expect.arrayContaining([20040, 20]));
    });

    test('a server that never answers the lstat: CONNECTION_TIMEOUT (3), the connection is closed', async () => {
      connection.open.mockResolvedValue(remoteFs(() => new Promise(() => undefined)));
      const { exitCode, doc } = await doctor({ ...direct, connectTimeout: 20 }, { interrupts });
      expect(exitCode).toBe(3);
      expect(statuses(doc)).toContain('remotePath failed CONNECTION_TIMEOUT');
      expect(connection.close).toHaveBeenCalledTimes(1);
    });

    test('a listener of the end that throws: the output is written all the same', async () => {
      connection.open.mockResolvedValue(remoteFs(async () => ({ type: FileType.Directory })));
      connection.close.mockImplementation(() => {
        throw new Error('listener');
      });
      const { exitCode } = await doctor(direct, { interrupts });
      expect(exitCode).toBe(0);
    });

    describe('for a program that goes on after the command', () => {
      const { connectedResult } = require('../../src/cli/connected');
      const { doctorSpec } = require('../../src/cli/doctor');
      const { createCliPorts } = require('../../src/cli/policy');
      const { evaluate } = require('../../src/cli/targets');

      const result = extra => {
        const configFile = path.join(workspace, '.vscode', 'sftp.json');
        const cliPorts = createCliPorts({ workspace, home, env: {} });
        const evaluation = evaluate(configFile, fs.readFileSync(configFile, 'utf8'), workspace, {}, cliPorts);
        return connectedResult(
          { json: true, workspace, configFile, evaluation, cliPorts, platform: 'linux', env: {}, home, interrupts, ...extra },
          doctorSpec
        );
      };

      test.each([
        ['a success', () => connection.open.mockResolvedValue(remoteFs(async () => ({ type: FileType.Directory }))), 0, 1],
        ['a failure', () => connection.open.mockRejectedValue(new Error('refused')), 1, 0],
      ])('after %s, the connection is closed, then dropped', async (name, prepare, exitCode, connected) => {
        prepare();
        const calls = [];
        connection.close.mockImplementation(() => {
          calls.push('close');
          throw new Error('listener');
        });
        connection.drop = jest.fn(() => calls.push('drop'));
        const onConnected = jest.fn();
        const { exitCode: code, fields } = await result({ persistent: true, onConnected });
        expect(code).toBe(exitCode);
        expect(fields.checks).toHaveLength(7);
        expect(calls).toEqual(['close', 'drop']);
        expect(onConnected).toHaveBeenCalledTimes(connected);
        expect(mockCreateConnection.mock.calls[0][0].persistent).toBe(true);
      });

      test('without persistent, nothing is dropped', async () => {
        connection.open.mockResolvedValue(remoteFs(async () => ({ type: FileType.Directory })));
        connection.drop = jest.fn();
        await result({});
        expect(connection.drop).not.toHaveBeenCalled();
      });

      test('a policy in another forbidden folder: refused (5) before any connection', async () => {
        const { exitCode, fields } = await result({ policyForbiddenIn: [path.join(base, 'other'), home] });
        expect(exitCode).toBe(5);
        expect(fields.error.code).toBe('POLICY_INSIDE_WORKSPACE');
        expect(mockCreateConnection).not.toHaveBeenCalled();
      });
    });

    test('text output', async () => {
      connection.open.mockResolvedValue(remoteFs(async () => ({ type: FileType.Directory })));
      const output = await execute(['doctor'], direct, { interrupts });
      expect(output.exitCode).toBe(0);
      expect(output.stdout).toContain('Destination: sftp u@ssh.example.test:2222 /srv/site');
      expect(output.stdout).toContain('[ok] remotePath');
      expect(output.stdout).toContain('pigeon doctor passed.');
      expect(output.stdout).not.toContain(SECRET);
    });
  });
});
