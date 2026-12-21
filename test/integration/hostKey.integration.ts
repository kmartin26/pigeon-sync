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
const { generateKeyPair } = require('../helper/sshKeys');

const SFTP = { container: SERVERS.sftp.container, port: SERVERS.sftp.port };
// The address of the bastion on the network of the servers.
const BASTION_ADDRESS = '172.30.52.11';
const LOCAL = '127.0.0.1'; // DevSkim: ignore DS162092
const CLI = path.join(__dirname, '..', '..', 'dist', 'cli.js');
const ED25519 = '/etc/ssh/ssh_host_ed25519_key';
const RSA = '/etc/ssh/ssh_host_rsa_key';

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
function serverKey(container: string, key = ED25519): string {
  return execFileSync('docker', ['exec', container, 'cat', `${key}.pub`]).toString().trim();
}

// `ssh-keygen -lf` in the container: the fingerprint, computed by OpenSSH.
function serverFingerprint(container: string): string {
  return execFileSync('docker', ['exec', container, 'ssh-keygen', '-lf', `${ED25519}.pub`]).toString().split(' ')[1];
}

function logOf(container: string): string[] {
  const result = spawnSync('docker', ['logs', container], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return `${result.stdout}${result.stderr}`.split('\n');
}

// One SSH connection seen in the log of a server: its source address and
// port, the types of the messages it sent, and whether its end is logged.
interface Session {
  address: string;
  port: string;
  packets: number[];
  closed: boolean;
}

// The connections of a slice of the log. The suite makes one connection at a
// time and waits for the end of each one, so the messages between a
// "Connection from" line and the next one belong to that connection.
function sessionsOf(slice: string[]): Session[] {
  const sessions: Session[] = [];
  let current: Session | undefined;
  for (const line of slice) {
    const opened = /Connection from (\S+) port (\d+)/.exec(line);
    if (opened) {
      current = { address: opened[1], port: opened[2], packets: [], closed: false };
      sessions.push(current);
      continue;
    }
    const packet = /receive packet: type (\d+)/.exec(line);
    if (packet && current) {
      current.packets.push(Number(packet[1]));
    }
    const ended = /(?:closed|disconnect|reset)\b.* port (\d+)/i.exec(line);
    if (ended) {
      sessions.filter(session => session.port === ended[1]).forEach(session => (session.closed = true));
    }
  }
  return sessions;
}

// The log lines that the servers write while `action` runs, once each
// connection of the slice has ended and the log is stable. `action` gets
// `settle`, which waits for that state within the slice.
async function sliceOf<T>(containers: string[], action: (settle: () => Promise<void>) => Promise<T>) {
  const before = containers.map(container => logOf(container).length);
  const current = () => containers.map((container, index) => logOf(container).slice(before[index] - 1));
  const settle = async () => {
    let stable = 0;
    let previous = -1;
    const deadline = Date.now() + 20000;
    while (stable < 3 && Date.now() < deadline) {
      await delay(300);
      const slices = current();
      const total = slices.reduce((sum, slice) => sum + slice.length, 0);
      const open = slices.some(slice => sessionsOf(slice).some(session => !session.closed));
      stable = total === previous && !open ? stable + 1 : 0;
      previous = total;
    }
  };
  const result = await action(settle);
  await settle();
  const slices = current();
  return { result, slices, sessions: slices.map(sessionsOf) };
}

const AUTHENTICATION = [5, 50];
// The lines of the ssh2 trace for a service or an authentication request sent.
const SENT_AUTHENTICATION = /^Outbound: Sending (SERVICE_REQUEST|USERAUTH_REQUEST)/;
const authenticated = (session: Session) => AUTHENTICATION.some(type => session.packets.includes(type));

// A connection that ended after the key exchange, without any service request
// (5) or authentication request (50).
function expectWithoutAuthentication(session: Session, from?: string) {
  if (from !== undefined) {
    expect(session.address).toBe(from);
  }
  expect(session.closed).toBe(true);
  expect(session.packets).toEqual(expect.arrayContaining([20, 30]));
  expect(authenticated(session)).toBe(false);
}

// Runs `action`, then, in the same slice of the logs, once the connections of
// `action` have ended, a control connection to the server on `port` with
// `key` trusted. The control shows the messages 5 and 50 in the same log: a
// log that would miss them could not prove their absence. Its ssh2 trace shows
// the requests sent, so a trace without them proves their absence on the
// client side too.
async function withControl<T>(containers: string[], action: () => Promise<T>, port: number, key: string) {
  const file = store(`control-${port}-${Date.now()}`, [[`[${LOCAL}]:${port}`, key]]);
  const controlTrace: string[] = [];
  const observed = await sliceOf(containers, async settle => {
    const result = await action();
    await settle();
    const control = await connect(
      { host: LOCAL, port, username: 'tester', password: PASSWORD, debug: (line: string) => controlTrace.push(line) },
      file
    );
    control.client.end();
    return { result, control };
  });
  expect(observed.result.control.error).toBeUndefined();
  expect(controlTrace).not.toContain('Host denied (verification failed)');
  expect(controlTrace.filter(line => SENT_AUTHENTICATION.test(line)).length).toBeGreaterThanOrEqual(2);
  return { ...observed, result: observed.result.result };
}

// The sessions of one log: one refused before any authentication, then the
// control, which authenticates.
function expectRefusedThenControl(sessions: Session[], from?: string) {
  expect(sessions).toHaveLength(2);
  const [refused, control] = sessions;
  expectWithoutAuthentication(refused, from);
  expect(control.port).not.toBe(refused.port);
  expect(control.closed).toBe(true);
  expect(control.packets).toEqual(expect.arrayContaining([20, 30, 21, ...AUTHENTICATION]));
}

function store(name: string, entries: Array<[string, string]>): string {
  const file = path.join(base, name, 'pigeon-sync', 'known_hosts');
  updateTrustStore(file, current => ({
    store: entries.reduce((next, [endpoint, key]) => withKeyAdded(next, endpoint, parseHostKeyText(key)!), current),
    result: null,
  }));
  return file;
}

const anotherKey = () => generateKeyPair('ed25519').public;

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
    const { result, sessions } = await sliceOf([SFTP.container], async () => {
      const outcome = await connect(direct(), file);
      outcome.client.end();
      return outcome;
    });
    expect(result.error).toBeUndefined();
    expect(sessions[0]).toHaveLength(1);
    expect(sessions[0][0].packets).toEqual(expect.arrayContaining([20, 30, 21, ...AUTHENTICATION]));
  });

  const absent = () => path.join(base, 'a2-absent', 'pigeon-sync', 'known_hosts');
  test.each([
    ['a changed key', () => store('a2-changed', [[endpoint, anotherKey()]]), ['has changed']],
    ['an unknown key (empty store)', () => store('a2-empty', []), ['is not trusted']],
    ['an unknown key (no store)', absent, ['is not trusted']],
    [
      'an unknown key (only a key of another type)',
      () => store('a2-other-type', [[endpoint, serverKey(SFTP.container, RSA)]]),
      ['is not trusted', 'a key of type ssh-rsa'],
    ],
    ['a key trusted for another port', () => store('a2-port', [[`[${LOCAL}]:52299`, serverKey(SFTP.container)]]), ['is not trusted']],
  ])('%s: refused before any authentication', async (label, storeOf, messages) => {
    const file = storeOf();
    // The trace of ssh2 on the client side, with the messages it sends.
    const trace: string[] = [];
    const { result, sessions } = await withControl(
      [SFTP.container],
      () => connect({ ...direct(), debug: (line: string) => trace.push(line) }, file),
      SFTP.port,
      serverKey(SFTP.container)
    );
    expect(result.error).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
    for (const message of messages) {
      expect(result.error.message).toContain(message);
    }
    expect(result.error.message).toContain(`ssh-ed25519 key with the fingerprint ${serverFingerprint(SFTP.container)}`);
    expect(result.error.message).not.toContain(PASSWORD);
    expect(trace).toContain('Host denied (verification failed)');
    expect(trace.filter(line => SENT_AUTHENTICATION.test(line))).toEqual([]);
    // The server saw the connection and the key exchange, and nothing after:
    // the key was refused before NEWKEYS (21).
    expectRefusedThenControl(sessions[0]);
    expect(sessions[0][0].packets).not.toContain(21);
    // A refusal never creates the store.
    if (storeOf === absent) {
      expect(fs.existsSync(path.dirname(path.dirname(file)))).toBe(false);
    }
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
      // The trace of ssh2 on the client side, with the messages it sends.
      const trace: string[] = [];
      const { result, sessions } = await withControl(
        [SFTP.container],
        () => connect({ ...direct(), debug: (line: string) => trace.push(line) }, file),
        SFTP.port,
        regenerated
      );
      expect(result.error).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
      expect(result.error.message).toContain('has changed');
      expect(result.error.message).toContain(serverFingerprint(SFTP.container));
      expectRefusedThenControl(sessions[0]);
      expect(trace).toContain('Host denied (verification failed)');
      expect(trace.filter(line => SENT_AUTHENTICATION.test(line))).toEqual([]);
    } finally {
      execFileSync('docker', [
        'exec', SFTP.container, 'sh', '-c',
        `cp -p ${backup} ${ED25519} && cp -p ${backup}.pub ${ED25519}.pub && rm -f ${backup} ${backup}.pub && kill -HUP 1`,
      ]);
      await waitForSftp();
    }
    expect(serverKey(SFTP.container)).toEqual(trusted);
    // The control of the client trace: the same connection with the restored
    // key sends the requests that the refused one did not.
    const trace: string[] = [];
    const { result, sessions } = await sliceOf([SFTP.container], async () => {
      const outcome = await connect({ ...direct(), debug: (line: string) => trace.push(line) }, file);
      outcome.client.end();
      return outcome;
    });
    expect(result.error).toBeUndefined();
    expect(authenticated(sessions[0][0])).toBe(true);
    expect(trace).not.toContain('Host denied (verification failed)');
    expect(trace.filter(line => SENT_AUTHENTICATION.test(line)).length).toBeGreaterThanOrEqual(2);
  });
});

describe('a chain of two SSH connections', () => {
  const bastion = `[${LOCAL}]:${BASTION.port}`;
  const target = SFTP_ADDRESS;
  const containers = [BASTION.container, SFTP.container];

  test('both keys trusted: each server authenticates after its verification (control)', async () => {
    const file = store('a4-ok', [[bastion, serverKey(BASTION.container)], [target, serverKey(SFTP.container)]]);
    const { result, sessions } = await sliceOf(containers, async () => {
      const outcome = await connect(chain(), file);
      outcome.client.end();
      return outcome;
    });
    expect(result.error).toBeUndefined();
    expect(sessions[0]).toHaveLength(1);
    expect(authenticated(sessions[0][0])).toBe(true);
    // The second server is reached through the first one.
    expect(sessions[1].map(session => session.address)).toEqual([BASTION_ADDRESS]);
    expect(sessions[1][0].packets).toEqual(expect.arrayContaining(AUTHENTICATION));
  });

  test('a changed key on the first server: neither server gets an authentication', async () => {
    const file = store('a4-first', [[bastion, anotherKey()], [target, serverKey(SFTP.container)]]);
    const { result, sessions } = await withControl(containers, () => connect(chain(), file), BASTION.port, serverKey(BASTION.container));
    expect(result.error).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
    expect(result.error.message).toContain(bastion);
    expectRefusedThenControl(sessions[0]);
    expect(sessions[1]).toEqual([]);
  });

  test('a changed key on the second server: refused before its authentication', async () => {
    const file = store('a4-second', [[bastion, serverKey(BASTION.container)], [target, anotherKey()]]);
    const { result, sessions } = await withControl(
      containers,
      async () => {
        const outcome = await connect(chain(), file);
        outcome.client.end();
        return outcome;
      },
      SFTP.port,
      serverKey(SFTP.container)
    );
    expect(result.error).toMatchObject({ code: ErrorCode.HOST_KEY_REFUSED });
    expect(result.error.message).toContain(target);
    expect(result.error.message).toContain(serverFingerprint(SFTP.container));
    // The first server is trusted: the client authenticates to it to forward.
    expect(sessions[0]).toHaveLength(1);
    expect(sessions[0][0].packets).toEqual(expect.arrayContaining(AUTHENTICATION));
    expectRefusedThenControl(sessions[1], BASTION_ADDRESS);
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
    const { result, sessions } = await withControl(
      [SFTP.container],
      async () => trust(folder, ['--fingerprint', wrong]),
      SFTP.port,
      serverKey(SFTP.container)
    );
    expect(result.status).toBe(3);
    expect(result.doc.error.code).toBe('FINGERPRINT_MISMATCH');
    expect(result.doc.error.details.presented).toEqual({ type: 'ssh-ed25519', fingerprint: serverFingerprint(SFTP.container) });
    expect(fs.existsSync(path.dirname(storeFile()))).toBe(false);
    expectRefusedThenControl(sessions[0]);
    expect(sessions[0][0].packets).not.toContain(21);
  });

  test('the fingerprint of the server is added; the store then verifies a real connection', async () => {
    const folder = workspace(config);
    // The control connection, in the same slice, uses the store that the
    // command writes: it authenticates.
    const { result, sessions } = await sliceOf([SFTP.container], async settle => {
      const added = trust(folder, ['--fingerprint', serverFingerprint(SFTP.container)]);
      await settle();
      const control = await connect(direct(), storeFile());
      control.client.end();
      expect(control.error).toBeUndefined();
      return added;
    });
    expect(result.status).toBe(0);
    expect(result.doc.status).toBe('added');
    expect(result.doc.store).toBe(storeFile());
    // The key exchange ends (NEWKEYS), and the connection closes before any
    // service request.
    expectRefusedThenControl(sessions[0]);
    expect(sessions[0][0].packets).toContain(21);
    expect(fs.statSync(storeFile()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(storeFile())).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(storeFile(), 'utf8')).toBe(`[${LOCAL}]:${SFTP.port} ${serverKey(SFTP.container).split(' ').slice(0, 2).join(' ')}\n`);
  });

  test.each([
    ['a chain of three connections', { hop: [{ host: SFTP_ADDRESS, port: 22, username: 'tester' }, { host: '172.30.52.12', port: 22, username: 'tester' }] }, 'HOP_CHAIN_UNSUPPORTED'],
    ['the "remote" key', { remote: 'other' }, 'REMOTE_UNSUPPORTED'],
  ])('a refused target (%s): no connection', async (label, extra, code) => {
    const folder = workspace({ ...config, ...extra });
    const fingerprint = serverFingerprint(SFTP.container);
    const { result, sessions } = await sliceOf([SFTP.container, BASTION.container], async () =>
      trust(folder, ['--fingerprint', fingerprint])
    );
    expect(result.status).toBe(2);
    expect(result.doc.error.code).toBe(code);
    expect(sessions).toEqual([[], []]);
  });
});
