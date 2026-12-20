// Verifies the host keys of SSH servers against the disposable servers of
// `docker-compose.yml`. Run it with `npm run test:integration`; the cases of
// `pigeon trust` need the built command (`npx webpack --mode production
// --config webpack.cli.config.js`).
//
// The servers log each SSH message that they receive (LogLevel DEBUG3). A
// slice of their log, taken around one case, proves what a server received:
// a refused key gets the key exchange only, never a SERVICE_REQUEST (type 5)
// or a USERAUTH_REQUEST (type 50). Each case also has a positive control: the
// same slice shows these messages when the key is trusted.
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { utils as sshUtils } from 'ssh2';
import SSHClient from '../../src/core/remote-client/sshClient';
import { ErrorCode } from '../../src/core/remote-client/remoteClient';
import {
  createStoreVerifier,
  fingerprintOf,
  parseHostKeyText,
  trustStorePath,
  updateTrustStore,
  withKeyAdded,
} from '../../src/core/hostKeys';

const { PASSWORD, SERVERS, BASTION, SFTP_ADDRESS, greets } = require('./servers');

const SFTP = { container: SERVERS.sftp.container, port: SERVERS.sftp.port };
const LOCAL = '127.0.0.1'; // DevSkim: ignore DS162092
const CLI = path.join(__dirname, '..', '..', 'dist', 'cli.js');
const ED25519 = '/etc/ssh/ssh_host_ed25519_key';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const ignore = () => undefined;
const logger = { trace: ignore, debug: ignore, info: ignore, warn: ignore, error: ignore, log: ignore };

let base: string;

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-sync-it-hostkey-')));
});

afterAll(async () => {
  fs.rmSync(base, { recursive: true, force: true });
  const deadline = Date.now() + 10000;
  while (process.getActiveResourcesInfo().includes('TCPSocketWrap') && Date.now() < deadline) {
    await delay(100);
  }
});

// The public host key that a server presents, read in its container.
function serverKey(container: string): string {
  return execFileSync('docker', ['exec', container, 'cat', `${ED25519}.pub`]).toString().trim();
}

// `ssh-keygen -lf` in the container: the fingerprint, computed by OpenSSH.
function serverFingerprint(container: string): string {
  return execFileSync('docker', ['exec', container, 'ssh-keygen', '-lf', `${ED25519}.pub`]).toString().split(' ')[1];
}

function logOf(container: string): string[] {
  const result = spawnSync('docker', ['logs', container], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return `${result.stdout}${result.stderr}`.split('\n');
}

// The log lines that the servers write while `action` runs, once their log is
// stable.
async function sliceOf<T>(containers: string[], action: () => Promise<T>) {
  const before = containers.map(container => logOf(container).length);
  const result = await action();
  const slices = containers.map(() => [] as string[]);
  let stable = 0;
  let previous = -1;
  const deadline = Date.now() + 15000;
  while (stable < 3 && Date.now() < deadline) {
    await delay(300);
    containers.forEach((container, index) => {
      slices[index] = logOf(container).slice(before[index] - 1);
    });
    const total = slices.reduce((sum, slice) => sum + slice.length, 0);
    stable = total === previous ? stable + 1 : 0;
    previous = total;
  }
  return { result, slices };
}

const packets = (slice: string[]) =>
  slice.map(line => /receive packet: type (\d+)/.exec(line)).filter(Boolean).map(match => Number(match![1]));
const connections = (slice: string[]) =>
  slice.map(line => /Connection from (\S+) port/.exec(line)).filter(Boolean).map(match => match![1]);
const authenticated = (slice: string[]) => packets(slice).includes(5) || packets(slice).includes(50);

function store(name: string, entries: Array<[string, string]>): string {
  const file = path.join(base, name, 'pigeon-sync', 'known_hosts');
  updateTrustStore(file, current => ({
    store: entries.reduce((next, [endpoint, key]) => withKeyAdded(next, endpoint, parseHostKeyText(key)!), current),
    result: null,
  }));
  return file;
}

const anotherKey = () => sshUtils.generateKeyPairSync('ed25519').public;

async function connect(option: any, file: string) {
  const client = new SSHClient(option);
  try {
    await client.connect(option, {
      askForPasswd: () => Promise.resolve(undefined),
      logger,
      hostKeyVerifier: createStoreVerifier(file),
    } as any);
    return { client };
  } catch (error) {
    return { client, error };
  }
}

function direct() {
  return { host: LOCAL, port: SFTP.port, username: 'tester', password: PASSWORD };
}

function chain() {
  return {
    host: LOCAL,
    port: BASTION.port,
    username: 'tester',
    password: PASSWORD,
    hop: { host: SFTP_ADDRESS, port: 22, username: 'tester', password: PASSWORD },
  };
}

async function waitForSftp() {
  const deadline = Date.now() + 60000;
  while (!(await greets(SFTP.port, 'SSH-'))) {
    if (Date.now() > deadline) {
      throw new Error('The sftp server does not answer after SIGHUP');
    }
    await delay(500);
  }
}

describe('one SSH connection', () => {
  const endpoint = `[${LOCAL}]:${SFTP.port}`;

  test('a trusted key: authentication follows the verification (control)', async () => {
    const file = store('a1', [[endpoint, serverKey(SFTP.container)]]);
    const { result, slices } = await sliceOf([SFTP.container], async () => {
      const outcome = await connect(direct(), file);
      outcome.client.end();
      return outcome;
    });
    expect(result.error).toBeUndefined();
    expect(connections(slices[0])).toHaveLength(1);
    expect(packets(slices[0])).toEqual(expect.arrayContaining([20, 30, 21, 5, 50]));
  });

  test.each([
    ['a changed key', () => [[endpoint, anotherKey()]], 'has changed'],
    ['an unknown key (empty store)', () => [], 'is not trusted'],
    ['a key trusted for another port', () => [[`[${LOCAL}]:52299`, serverKey(SFTP.container)]], 'is not trusted'],
  ])('%s: refused before any authentication', async (label, entries, message) => {
    const file = store(`a2-${label.replace(/\W+/g, '-')}`, entries() as Array<[string, string]>);
    const { result, slices } = await sliceOf([SFTP.container], () => connect(direct(), file));
    expect(result.error).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
    expect(result.error.message).toContain(message);
    expect(result.error.message).toContain(serverFingerprint(SFTP.container));
    expect(result.error.message).not.toContain(PASSWORD);
    // The server saw the connection and the key exchange, and nothing after.
    expect(connections(slices[0])).toHaveLength(1);
    expect(packets(slices[0])).toEqual(expect.arrayContaining([20, 30]));
    expect(packets(slices[0])).not.toContain(21);
    expect(authenticated(slices[0])).toBe(false);
  });

  test('a regenerated key: refused before any authentication, accepted again once restored', async () => {
    const trusted = serverKey(SFTP.container);
    const file = store('a2-regenerated', [[endpoint, trusted]]);
    const backup = `/tmp/pigeon-it-${process.pid}`;
    execFileSync('docker', [
      'exec', SFTP.container, 'sh', '-c',
      `cp -p ${ED25519} ${backup} && cp -p ${ED25519}.pub ${backup}.pub && rm -f ${ED25519} ${ED25519}.pub && ` +
        `ssh-keygen -q -t ed25519 -N '' -f ${ED25519} && kill -HUP 1`,
    ]);
    try {
      await waitForSftp();
      const regenerated = serverKey(SFTP.container);
      expect(regenerated).not.toEqual(trusted);
      const { result, slices } = await sliceOf([SFTP.container], () => connect(direct(), file));
      expect(result.error).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
      expect(result.error.message).toContain('has changed');
      expect(result.error.message).toContain(serverFingerprint(SFTP.container));
      expect(connections(slices[0])).toHaveLength(1);
      expect(packets(slices[0])).toEqual(expect.arrayContaining([20, 30]));
      expect(authenticated(slices[0])).toBe(false);
    } finally {
      execFileSync('docker', [
        'exec', SFTP.container, 'sh', '-c',
        `cp -p ${backup} ${ED25519} && cp -p ${backup}.pub ${ED25519}.pub && rm -f ${backup} ${backup}.pub && kill -HUP 1`,
      ]);
      await waitForSftp();
    }
    expect(serverKey(SFTP.container)).toEqual(trusted);
    const { result, slices } = await sliceOf([SFTP.container], async () => {
      const outcome = await connect(direct(), file);
      outcome.client.end();
      return outcome;
    });
    expect(result.error).toBeUndefined();
    expect(authenticated(slices[0])).toBe(true);
  });
});

describe('a chain of two SSH connections', () => {
  const bastion = `[${LOCAL}]:${BASTION.port}`;
  const target = SFTP_ADDRESS;
  const containers = [BASTION.container, SFTP.container];

  test('both keys trusted: each server authenticates after its verification (control)', async () => {
    const file = store('a4-ok', [[bastion, serverKey(BASTION.container)], [target, serverKey(SFTP.container)]]);
    const { result, slices } = await sliceOf(containers, async () => {
      const outcome = await connect(chain(), file);
      outcome.client.end();
      return outcome;
    });
    expect(result.error).toBeUndefined();
    expect(authenticated(slices[0])).toBe(true);
    // The second server is reached through the first one.
    expect(connections(slices[1])).toEqual(['172.30.52.11']);
    expect(authenticated(slices[1])).toBe(true);
  });

  test('a changed key on the first server: neither server gets an authentication', async () => {
    const file = store('a4-first', [[bastion, anotherKey()], [target, serverKey(SFTP.container)]]);
    const { result, slices } = await sliceOf(containers, () => connect(chain(), file));
    expect(result.error).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
    expect(result.error.message).toContain(bastion);
    expect(connections(slices[0])).toHaveLength(1);
    expect(authenticated(slices[0])).toBe(false);
    expect(connections(slices[1])).toEqual([]);
  });

  test('a changed key on the second server: refused before its authentication', async () => {
    const file = store('a4-second', [[bastion, serverKey(BASTION.container)], [target, anotherKey()]]);
    const { result, slices } = await sliceOf(containers, async () => {
      const outcome = await connect(chain(), file);
      outcome.client.end();
      return outcome;
    });
    expect(result.error).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
    expect(result.error.message).toContain(target);
    expect(result.error.message).toContain(serverFingerprint(SFTP.container));
    // The first server is trusted: the client authenticates to it to forward.
    expect(authenticated(slices[0])).toBe(true);
    expect(connections(slices[1])).toEqual(['172.30.52.11']);
    expect(packets(slices[1])).toEqual(expect.arrayContaining([20, 30]));
    expect(authenticated(slices[1])).toBe(false);
  });
});

describe('pigeon trust', () => {
  let home: string;
  let workspaces = 0;

  beforeAll(() => {
    if (!fs.existsSync(CLI)) {
      throw new Error('Build the command first: npx webpack --mode production --config webpack.cli.config.js');
    }
  });

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(base, 'home-'));
  });

  const storeFile = () => trustStorePath(process.platform, {}, home);

  function workspace(config: object): string {
    workspaces += 1;
    const folder = path.join(base, `ws${workspaces}`);
    fs.mkdirSync(path.join(folder, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(folder, '.vscode', 'sftp.json'), JSON.stringify(config));
    return folder;
  }

  // The command, with a temporary home and no SSH agent.
  function trust(folder: string, argv: string[]) {
    const result = spawnSync(process.execPath, [CLI, 'trust', '--workspace', folder, '--json', ...argv], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home },
    });
    return { status: result.status, doc: JSON.parse(result.stdout || result.stderr), stdout: result.stdout, stderr: result.stderr };
  }

  const config = { protocol: 'sftp', host: LOCAL, port: SFTP.port, username: 'tester', remotePath: '/upload' };

  test('a wrong fingerprint is refused (3), the store is not written, the server gets no authentication', async () => {
    const wrong = fingerprintOf(parseHostKeyText(anotherKey())!.blob);
    const folder = workspace(config);
    const { result, slices } = await sliceOf([SFTP.container], async () => trust(folder, ['--fingerprint', wrong]));
    expect(result.status).toBe(3);
    expect(result.doc.error.code).toBe('FINGERPRINT_MISMATCH');
    expect(result.doc.error.details.presented).toEqual({ type: 'ssh-ed25519', fingerprint: serverFingerprint(SFTP.container) });
    expect(fs.existsSync(path.dirname(storeFile()))).toBe(false);
    expect(connections(slices[0])).toHaveLength(1);
    expect(packets(slices[0])).not.toContain(21);
    expect(authenticated(slices[0])).toBe(false);
  });

  test('the fingerprint of the server is added; the store then verifies a real connection', async () => {
    const folder = workspace(config);
    const { result, slices } = await sliceOf([SFTP.container], async () =>
      trust(folder, ['--fingerprint', serverFingerprint(SFTP.container)])
    );
    expect(result.status).toBe(0);
    expect(result.doc.status).toBe('added');
    expect(result.doc.store).toBe(storeFile());
    // The key exchange ends (NEWKEYS), and the connection closes before any
    // service request.
    expect(packets(slices[0])).toContain(21);
    expect(authenticated(slices[0])).toBe(false);
    expect(fs.statSync(storeFile()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(storeFile())).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(storeFile(), 'utf8')).toBe(`[${LOCAL}]:${SFTP.port} ${serverKey(SFTP.container).split(' ').slice(0, 2).join(' ')}\n`);

    const connection = await connect(direct(), storeFile());
    expect(connection.error).toBeUndefined();
    connection.client.end();
  });

  test.each([
    ['a chain of three connections', { hop: [{ host: SFTP_ADDRESS, port: 22, username: 'tester' }, { host: '172.30.52.12', port: 22, username: 'tester' }] }, 'HOP_CHAIN_UNSUPPORTED'],
    ['the "remote" key', { remote: 'other' }, 'REMOTE_UNSUPPORTED'],
  ])('a refused target (%s): no connection', async (label, extra, code) => {
    const folder = workspace({ ...config, ...extra });
    const fingerprint = serverFingerprint(SFTP.container);
    const { result, slices } = await sliceOf([SFTP.container, BASTION.container], async () =>
      trust(folder, ['--fingerprint', fingerprint])
    );
    expect(result.status).not.toBe(0);
    expect(result.doc.error.code).toBe(code);
    expect(connections(slices[0])).toEqual([]);
    expect(connections(slices[1])).toEqual([]);
  });
});
