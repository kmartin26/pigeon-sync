// Runs the sessions of connections against the disposable servers of
// `docker-compose.yml`. Run it with `npm run test:integration`.
jest.mock('vscode', () => jest.requireActual('../../__mocks__/vscode.js'));

jest.mock('../../src/host', () => ({
  getOpenTextDocuments: jest.fn(() => []),
  promptForPassword: jest.fn(),
  // The default of sftp.hostKeyVerification: "off".
  getUserSetting: jest.fn(() => ({ inspect: () => undefined })),
  showWarningMessage: jest.fn(() => Promise.resolve(undefined)),
}));

jest.mock('../../src/app', () => ({
  __esModule: true,
  default: {
    state: { profile: null },
    fsCache: new Map(),
    sftpBarItem: { startSpinner: jest.fn(), stopSpinner: jest.fn(), showMsg: jest.fn(), reset: jest.fn() },
  },
}));

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { FileService } from '../../src/core';
import { ConnectionSession } from '../../src/core/session';
import { createCorePorts } from '../../src/modules/corePorts';

const { PASSWORD, SERVERS, inServer } = require('./servers');
const { Server, utils } = require('ssh2');

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let root: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-sync-it-session-'));
  // An empty SSH config: the suite never reads the one of the user.
  fs.writeFileSync(path.join(root, 'ssh_config'), '');
  Object.keys(SERVERS).forEach(name => {
    const { remoteDir } = SERVERS[name];
    inServer(name, `rm -rf '${remoteDir}' && mkdir -p '${remoteDir}' && printf x > '${remoteDir}/listed.txt'`);
  });
});

afterAll(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  // Let the ended connections close before the servers stop.
  const deadline = Date.now() + 10000;
  while (process.getActiveResourcesInfo().includes('TCPSocketWrap') && Date.now() < deadline) {
    await delay(100);
  }
});

describe.each(Object.keys(SERVERS))('%s server', (name: string) => {
  const server = SERVERS[name];
  // The debug lines of the connections: one greeting per connection.
  const logs: string[] = [];
  const greeting = name === 'ftp' ? /^> USER/ : /^Remote ident/;
  const greetings = () => logs.filter(line => greeting.test(line)).length;

  function createService(session: ConnectionSession) {
    const logger: any = {};
    ['trace', 'debug', 'info', 'warn', 'error', 'critical'].forEach(level => {
      logger[level] = (...args: any[]) => logs.push(args.map(String).join(' '));
    });
    return new FileService(root, root, {
      host: '127.0.0.1', // DevSkim: ignore DS162092
      username: 'tester',
      password: PASSWORD,
      sshConfigPath: path.join(root, 'ssh_config'),
      connectTimeout: 5000,
      remoteTimeOffsetInHours: 0,
      ignore: [],
      ...server.config,
    } as any, { ...createCorePorts(), logger, session });
  }

  async function list(service: FileService) {
    const remoteFs = await service.getRemoteFileSystem(service.getConfig());
    const entries = await remoteFs.list(server.config.remotePath);
    return { remoteFs, names: entries.map(entry => entry.name) };
  }

  beforeEach(() => {
    logs.length = 0;
  });

  test('two sessions do not share a connection, and closing one keeps the other', async () => {
    const first = new ConnectionSession();
    const second = new ConnectionSession();
    const a = await list(createService(first));
    const b = await list(createService(second));
    expect(a.remoteFs === b.remoteFs).toBe(false);
    expect(greetings()).toBe(2);

    first.close();
    expect(a.remoteFs.getClient().isClosed).toBe(true);
    expect((await b.remoteFs.list(server.config.remotePath)).map(entry => entry.name)).toContain('listed.txt');
    second.close();
  });

  test('the owners of a session share one connection', async () => {
    const session = new ConnectionSession();
    const a = await list(createService(session));
    const b = await list(createService(session));

    expect(a.remoteFs === b.remoteFs).toBe(true);
    expect(b.names).toContain('listed.txt');
    expect(greetings()).toBe(1);
    session.close();
  });
});

test('a closed session leaves no SFTP connection nor timer, and ends its FTP connections as a release does', async () => {
  // Accepts the connections and never answers.
  const accepted: number[] = [];
  const ended: number[] = [];
  const listener = net.createServer(socket => {
    accepted.push(Date.now());
    socket.resume();
    socket.on('error', () => undefined);
    socket.on('end', () => {
      ended.push(Date.now());
      socket.end();
    });
  });
  const listen = (server: net.Server) =>
    new Promise<number>(resolve =>
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)) // DevSkim: ignore DS162092
    );
  // The port of a connection that the child keeps opening: reserved here, and
  // never reached.
  const reached: number[] = [];
  const held = net.createServer(socket => {
    reached.push(Date.now());
    socket.destroy();
  });
  const heldPort = await listen(held);
  // An SFTP server that never answers the requests, except the opening of a
  // file and the change of its mode. RSA: an Ed25519 key of Node.js is
  // sometimes refused by ssh2.
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const sftpRequests: string[] = [];
  const mute = new Server({ hostKeys: [privateKey] }, client => {
    client.on('error', () => undefined);
    client.on('close', () => ended.push(Date.now()));
    // The user `agent` signs in only with a key of the agent.
    client.on('authentication', context =>
      context.username === 'agent' && context.method !== 'publickey' ? context.reject(['publickey']) : context.accept()
    );
    client.on('ready', () => {
      client.on('session', accept => {
        accept().on('sftp', acceptSftp => {
          const sftp = acceptSftp();
          ['REALPATH', 'STAT', 'LSTAT', 'OPENDIR', 'READDIR', 'FSTAT', 'CLOSE'].forEach(type =>
            sftp.on(type, () => sftpRequests.push(type))
          );
          sftp.on('OPEN', (id: number) => {
            sftpRequests.push('OPEN');
            sftp.handle(id, Buffer.from('appended'));
          });
          sftp.on('FSETSTAT', (id: number) => {
            sftpRequests.push('FSETSTAT');
            sftp.status(id, utils.sftp.STATUS_CODE.OK);
          });
        });
      });
    });
  });
  const mutePort = await listen(mute as any);
  // Answers the login, and answers MKD once the test tells it.
  const stalledCommands: string[] = [];
  const heldMkd: (() => void)[] = [];
  let answering = false;
  const closedUsers: string[] = [];
  const stalled = net.createServer(socket => {
    let user = '';
    socket.on('error', () => undefined);
    socket.on('end', () => {
      ended.push(Date.now());
      socket.end();
    });
    socket.on('close', () => closedUsers.push(user));
    const replies: { [command: string]: string } = {
      FEAT: '211 End',
      USER: '331 Password required',
      PASS: '230 Logged in',
      TYPE: '200 Type set',
    };
    let received = '';
    socket.on('data', data => {
      received += data.toString();
      const lines = received.split('\r\n');
      received = lines.pop() as string;
      lines.forEach(line => {
        const [command, argument] = line.split(' ');
        if (command === 'USER') {
          user = argument;
        }
        stalledCommands.push(`${user} ${command}`);
        if (command === 'MKD') {
          const answer = () => socket.write(`257 "${argument}" created\r\n`);
          if (answering) {
            answer();
          } else {
            heldMkd.push(answer);
          }
        } else if (replies[command]) {
          socket.write(`${replies[command]}\r\n`);
        }
      });
    });
    socket.write('220 Stalled\r\n');
  });
  const port = await listen(listener);
  const stalledPort = await listen(stalled);
  // An SSH agent that reads the requests and never answers.
  const agentPath = path.join(root, 'agent.sock');
  const agentClosed: number[] = [];
  let agentRequests = 0;
  const agent = net.createServer(socket => {
    socket.on('error', () => undefined);
    socket.on('data', () => agentRequests++);
    socket.on('close', () => agentClosed.push(Date.now()));
  });
  await new Promise(resolve => agent.listen(agentPath, resolve));

  const ports = [port, stalledPort, heldPort, mutePort].map(String);
  const child = spawn(process.execPath, [path.join(__dirname, 'sessionClose.js'), root, ...ports, agentPath], {
    env: { ...process.env, HOME: root, USERPROFILE: root },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const events: any[] = [];
  let output = '';
  let errors = '';
  child.stdout.on('data', data => {
    output += data.toString();
    const lines = output.split('\n');
    output = lines.pop() as string;
    lines.forEach(line => events.push(JSON.parse(line)));
  });
  child.stderr.on('data', data => {
    errors += data.toString();
  });
  const exited = new Promise<{ code: number | null; at: number }>(resolve =>
    child.on('exit', code => resolve({ code, at: Date.now() }))
  );
  const find = (event: string) => events.find(entry => entry.event === event);
  const report = () =>
    JSON.stringify({ events, accepted, ended, stalledCommands, sftpRequests, agentRequests, agentClosed, errors });

  try {
    const deadline = Date.now() + 60000;
    const ready = () =>
      find('opening') &&
      accepted.length === 2 &&
      sftpRequests.includes('OPENDIR') &&
      sftpRequests.includes('FSTAT') &&
      agentRequests > 0 &&
      ['stall-queue MKD', 'stall-fs MKD'].every(command => stalledCommands.includes(command));
    while (!ready() && !find('error') && Date.now() < deadline) {
      await delay(50);
    }
    expect(find('error')).toBeUndefined();
    expect(accepted).toHaveLength(2);
    expect(sftpRequests).toContain('OPENDIR');
    // The upload that appends waits for the size of its file.
    expect(sftpRequests).toContain('FSTAT');
    // The connections of the user `agent` wait for the agent.
    expect(agentRequests).toBeGreaterThan(0);
    // The second MKD of the library waits in its queue.
    expect(stalledCommands.filter(command => command.endsWith('MKD'))).toEqual(['stall-queue MKD', 'stall-fs MKD']);
    expect(reached).toHaveLength(0);
    child.stdin.end('close\n');

    // The SFTP connections close while the FTP commands wait for their answer.
    while (!find('ftp waiting') && !find('error') && Date.now() < deadline + 30000) {
      await delay(20);
    }
    const waiting = find('ftp waiting');
    expect([waiting, report()]).toEqual([expect.anything(), report()]);
    const answeredAt = Date.now();
    answering = true;
    heldMkd.splice(0).forEach(answer => answer());

    let timer: ReturnType<typeof setTimeout> | undefined;
    const exit = await Promise.race([
      exited,
      new Promise<undefined>(resolve => {
        timer = setTimeout(resolve, 90000);
      }),
    ]);
    clearTimeout(timer);
    expect([exit && exit.code, report()]).toEqual([0, report()]);
    // An operation that is never settled ends the process without its event.
    const missing = ['pending', 'mute', 'streams', 'after', 'ftp library queued', 'beforeExit'].filter(
      event => !find(event)
    );
    expect([missing, report()]).toEqual([[], report()]);
    expect(find('sftp open').entries).toContain('listed.txt');
    // Transfers that keep their file open leave no listener on the connection.
    expect(find('kept').listeners).toEqual([0, 0]);
    expect(find('ftp open').entries).toContain('listed.txt');
    // SFTP, FTP and SSH without TCP connection, still opening; SSH whose host
    // is still looked up, and SSH that waits for the agent. The last one failed
    // before the close.
    expect(find('pending').results).toEqual([
      ...Array(5).fill('The connection was closed'),
      '[127.0.0.1]: Timed out while waiting for handshake', // DevSkim: ignore DS162092
    ]);
    // The lookup ends after the close, and opens nothing.
    expect(accepted).toHaveLength(2);
    // Both connections to the agent are closed.
    expect([agentClosed.length, agentClosed.every(at => at <= answeredAt)]).toEqual([2, true]);
    // ssh2 fails the requests of the destroyed connection, and the close of the
    // files of its streams.
    expect(find('mute').result).toBe('No response from server');
    expect(find('streams').results).toEqual({
      'sftp-get': 'stream: No response from server',
      'sftp-put': 'No response from server',
      'sftp-append': 'No response from server',
    });
    expect(find('after').result).toBe('The connection was closed');
    // Before the answers of the FTP server: the FTP commands still wait, and
    // the SFTP connections are already closed.
    expect(waiting.states).toEqual({
      'library in progress': 'pending',
      'library queued': 'pending',
      'file system': 'pending',
    });
    expect(waiting.closed).toEqual([true, true]);
    expect(['pending', 'mute', 'streams', 'after'].every(event => find(event).at <= answeredAt)).toBe(true);
    // The library sends the command of its queue, then closes the connection.
    expect(find('ftp library in progress').result).toBe('done');
    expect(find('ftp library queued').result).toBe('done');
    expect(stalledCommands.filter(command => command === 'stall-queue MKD')).toHaveLength(2);
    // Limit of the ftp library, kept as on a release: its `end` closes the
    // connection at once when nothing waits in its queue, and forgets the
    // command in progress without an answer.
    expect(find('ftp file system')).toBeUndefined();
    expect(closedUsers.sort()).toEqual(['stall-fs', 'stall-queue']);
    expect([(exit as any).at - answeredAt < 5000, report()]).toEqual([true, report()]);
    const left = find('beforeExit').resources;
    expect(left).not.toContain('Timeout');
    expect(left).not.toContain('TCPSocketWrap');
  } finally {
    child.kill();
    await new Promise(resolve => listener.close(resolve));
    await new Promise(resolve => stalled.close(resolve));
    await new Promise(resolve => held.close(resolve));
    await new Promise(resolve => mute.close(resolve));
    await new Promise(resolve => agent.close(resolve));
  }
});
