// Runs the FTP operations on paths with a line break against the disposable FTP
// server of `docker-compose.yml`. Run it with `npm run test:integration`.
jest.mock('vscode', () => {
  const shared = jest.requireActual('../../__mocks__/vscode.js');
  class Uri {}
  return new Proxy(shared, {
    get: (target, key) => (key === 'Uri' ? Uri : target[key]),
  });
});

jest.mock('../../src/host', () => ({
  getOpenTextDocuments: jest.fn(() => []),
  diffFiles: jest.fn(),
  promptForPassword: jest.fn(),
  // The default of sftp.hostKeyVerification: "off".
  getUserSetting: jest.fn(() => ({ inspect: () => undefined })),
  showWarningMessage: jest.fn(() => Promise.resolve(undefined)),
  executeCommand: jest.fn(),
}));

jest.mock('../../src/logger', () => {
  const ignore = () => undefined;
  return {
    __esModule: true,
    default: { trace: ignore, debug: ignore, info: ignore, warn: ignore, error: ignore, log: ignore },
  };
});

jest.mock('../../src/app', () => ({
  __esModule: true,
  default: {
    state: { profile: null },
    fsCache: new Map(),
    sftpBarItem: { startSpinner: jest.fn(), stopSpinner: jest.fn(), showMsg: jest.fn(), reset: jest.fn() },
  },
}));

jest.mock('../../src/modules/serviceManager', () => ({ getFileService: jest.fn() }));
jest.mock('../../src/fileHandlers/shared', () => ({ refreshRemoteExplorer: jest.fn() }));

import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { FileService } from '../../src/core';
import { releaseRemoteFs } from '../../src/core/remoteFs';
import { createCorePorts } from '../../src/modules/corePorts';
import upath from '../../src/core/upath';
import { upload, sync2Remote } from '../../src/fileHandlers/transfer';
import { TransferIncompleteError } from '../../src/helper';

const { PASSWORD, SERVERS, inServer } = require('./servers');

const server = SERVERS.ftp;
// The folder of the account: a relative path in a command is read from it.
const HOME = '/ftp/tester';
const sh = (command: string) => inServer('ftp', command);
const remote = (rel: string) => `'${server.remoteDir}/${rel}'`;
const remoteExists = (rel: string) => sh(`test -e ${remote(rel)} && echo y || echo n`).trim() === 'y';
// The entries of the remote folder, with the content of its files.
const remoteState = () =>
  sh(`cd '${server.remoteDir}' && find . | sort | while IFS= read -r f; do printf '%s|' "$f"; [ -f "$f" ] && cat "$f"; echo; done`);
const homeExists = (name: string) => sh(`test -e '${HOME}/${name}' && echo y || echo n`).trim() === 'y';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Everything written on the control connections to the server, as it leaves
// the client: a line break inside a command starts another line.
let written = '';
const write = net.Socket.prototype.write;
const sentCommands = () => written.split('\r\n').filter(Boolean);

// The error of `running`, or a timeout: a command whose answers are shifted
// can wait for an answer that never comes.
function outcome(running: Promise<unknown>, ms = 10000): Promise<string> {
  let timer;
  const late = new Promise<string>(resolve => {
    timer = setTimeout(() => resolve('timeout'), ms); // DevSkim: ignore DS172411
  });
  return Promise.race([
    running.then(
      () => 'success',
      error => `error: ${error.message}`
    ),
    late,
  ]).finally(() => clearTimeout(timer));
}

// No command names the refused path, and each data connection is asked for a
// command that uses it: none is opened for the refused path.
function expectNothingSentFor(fragment: string) {
  const commands = sentCommands();
  expect(commands.length).toBeGreaterThan(0);
  expect(written).not.toContain(fragment);
  commands.forEach(command => expect(command).not.toMatch(/[\r\n\0]/));
  const verbs = commands.map(command => command.split(' ')[0]);
  const count = (...names: string[]) => verbs.filter(verb => names.includes(verb)).length;
  expect(count('PASV')).toBe(count('LIST', 'RETR', 'STOR', 'APPE'));
}

const refusal = (fsPath: string) =>
  `error: FTP cannot send the path ${JSON.stringify(fsPath)}: it contains a line break or NUL`;

let root: string;
let counter = 0;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-sync-it-line-break-'));
  // An empty SSH config: the suite never reads the one of the user.
  fs.writeFileSync(path.join(root, 'ssh_config'), '');
  jest.spyOn(net.Socket.prototype, 'write').mockImplementation(function(this: net.Socket, chunk: any, ...args: any[]) {
    if (this.remotePort === server.port) {
      written += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    }
    return write.call(this, chunk, ...args);
  } as any);
});

afterAll(async () => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
  // Let the ended connections close before the server stops.
  const deadline = Date.now() + 10000;
  while (process.getActiveResourcesInfo().includes('TCPSocketWrap') && Date.now() < deadline) {
    await delay(100);
  }
});

describe('FTP paths with a line break', () => {
  let local: string;
  let service: FileService;
  // A file outside the folder of the suite, that an injected command would
  // delete. Its name is unique to the test.
  let victim: string;

  function createService() {
    return new FileService(local, local, {
      host: '127.0.0.1', // DevSkim: ignore DS162092
      username: 'tester',
      password: PASSWORD,
      sshConfigPath: path.join(root, 'ssh_config'),
      connectTimeout: 5000,
      remoteTimeOffsetInHours: 0,
      concurrency: 2,
      ignore: [],
      ...server.config,
    } as any, createCorePorts());
  }

  function ctx(rel: string): any {
    const config = service.getConfig();
    return {
      target: {
        localFsPath: rel ? path.join(local, rel) : local,
        remoteFsPath: rel ? upath.join(config.remotePath, rel) : config.remotePath,
      },
      fileService: service,
      config,
    };
  }

  async function remoteFs() {
    const fileSystem = await service.getRemoteFileSystem(service.getConfig());
    return fileSystem.guardedBy(service.assertActive);
  }

  function writeLocal(rel: string, content: string) {
    fs.mkdirSync(path.dirname(path.join(local, rel)), { recursive: true });
    fs.writeFileSync(path.join(local, rel), content);
  }

  beforeEach(() => {
    counter += 1;
    victim = `pigeon-sync-it-victim-${process.pid}-${counter}.txt`;
    local = path.join(root, 'local');
    fs.rmSync(local, { recursive: true, force: true });
    fs.mkdirSync(local, { recursive: true });
    sh(`rm -rf '${server.remoteDir}' && mkdir -p '${server.remoteDir}' && printf v > '${HOME}/${victim}'`);
    service = createService();
    written = '';
  });

  afterEach(() => {
    service.dispose();
    releaseRemoteFs(service);
    sh(`rm -f '${HOME}/${victim}'`);
  });

  test('upload: refuses the file whose name has a line break and uploads the others', async () => {
    const name = `x\r\nDELE ${victim}`;
    writeLocal(name, 'payload');
    writeLocal('ok.txt', 'ok');
    const failures: string[] = [];
    service.afterTransfer(err => err && failures.push(`error: ${err.message}`));

    const result = await outcome(upload(ctx('')));

    expect(result).toBe(`error: ${new TransferIncompleteError(1, 2).message}`);
    await delay(500);
    expect(homeExists(victim)).toBe(true);
    expect(remoteState()).toBe('.|\n./ok.txt|ok\n');
    expect(failures).toEqual([refusal(upath.join(server.config.remotePath, name))]);
    expect(sentCommands()).toContain(`STOR ${server.config.remotePath}/ok.txt`);
    expect(sentCommands().filter(command => command.startsWith('STOR'))).toHaveLength(1);
    expectNothingSentFor(victim);
  });

  test('sync: stops before any change when a folder name has a line break', async () => {
    writeLocal(`d\r\nDELE ${victim}/f.txt`, 'payload');
    writeLocal('ok.txt', 'ok');
    // The file system of the sync, to check that its connection still works.
    const shared = await service.getRemoteFileSystem(service.getConfig());
    const fileSystem = shared.guardedBy(service.assertActive);

    const result = await outcome(sync2Remote(ctx('')));

    const folder = upath.join(server.config.remotePath, `d\r\nDELE ${victim}`);
    expect(result).toBe(refusal(folder));
    await delay(500);
    expect(homeExists(victim)).toBe(true);
    expect(remoteState()).toBe('.|\n');
    // Its connection still works.
    expect(await outcome(fileSystem.list(server.config.remotePath))).toBe('success');
    expect(await service.getRemoteFileSystem(service.getConfig())).toBe(shared);
    expectNothingSentFor(victim);
    expect(sentCommands().filter(command => /^(MKD|STOR|DELE|RMD)/.test(command))).toEqual([]);
  });

  // With `delete`, the sync refuses earlier, when it compares the folders: FTP
  // may not read such a name back. Nothing planned is done.
  test('sync with delete: deletes nothing when a folder name has a line break', async () => {
    writeLocal(`d\r\nDELE ${victim}/f.txt`, 'payload');
    writeLocal('ok.txt', 'ok');
    sh(`printf w > ${remote('witness.txt')}`);
    const syncing = { ...ctx(''), config: { ...service.getConfig(), syncOption: { delete: true } } };

    const result = await outcome(sync2Remote(syncing));

    expect(result.startsWith('error: Nothing was synced')).toBe(true);
    expect(result).toContain('characters other than printable ASCII');
    await delay(500);
    expect(homeExists(victim)).toBe(true);
    expect(remoteState()).toBe('.|\n./witness.txt|w\n');
    expectNothingSentFor(victim);
    expect(sentCommands().filter(command => /^(MKD|STOR|DELE|RMD)/.test(command))).toEqual([]);
  });

  // Each operation gets its own connection: on a version that sends the path,
  // the answers of the server reach the wrong commands.
  const operations: [string, (fileSystem: any, bad: string) => Promise<unknown>][] = [
    ['lstat', (fileSystem, bad) => fileSystem.lstat(bad)],
    ['mkdir', (fileSystem, bad) => fileSystem.mkdir(bad)],
    ['ensureDir', (fileSystem, bad) => fileSystem.ensureDir(bad)],
    ['unlink', (fileSystem, bad) => fileSystem.unlink(bad)],
    ['rmdir', (fileSystem, bad) => fileSystem.rmdir(bad, false)],
    ['rmdir (recursive)', (fileSystem, bad) => fileSystem.rmdir(bad, true)],
    ['chmod', (fileSystem, bad) => fileSystem.chmod(bad, 0o644)],
    ['rename', (fileSystem, bad) => fileSystem.rename(`${server.config.remotePath}/a.txt`, bad)],
    ['renameNoReplace', (fileSystem, bad) => fileSystem.renameNoReplace(`${server.config.remotePath}/a.txt`, bad)],
    ['list', (fileSystem, bad) => fileSystem.list(bad)],
    ['get', (fileSystem, bad) => fileSystem.get(bad)],
    ['put', (fileSystem, bad) => fileSystem.put(Readable.from(['payload']), bad)],
    ['futimes', (fileSystem, bad) => fileSystem.futimes({ path: bad, flags: 'w' }, 0, 1)],
  ];

  test.each(operations)('%s: refuses the path and changes nothing', async (name, operate) => {
    sh(`printf a > ${remote('a.txt')}`);
    const before = remoteState();
    const fileSystem = await remoteFs();
    const bad = `${server.config.remotePath}/z\r\nDELE ${HOME}/${victim}`;

    const result = await outcome(operate(fileSystem, bad));

    expect(result).toBe(refusal(bad));
    await delay(500);
    expect(homeExists(victim)).toBe(true);
    expect(remoteState()).toBe(before);
    expectNothingSentFor(victim);
    const entries = await outcome((fileSystem as any).list(server.config.remotePath));
    expect(entries).toBe('success');
  });

  test('unlink: refuses a path with NUL', async () => {
    sh(`printf a > ${remote('a.txt')}`);
    const fileSystem = await remoteFs();
    const bad = `${server.config.remotePath}/a.txt\0x`;

    expect(await outcome(fileSystem.unlink(bad))).toBe(refusal(bad));
    expect(remoteExists('a.txt')).toBe(true);
    expect(await outcome(fileSystem.list(server.config.remotePath))).toBe('success');
    expect(sentCommands().some(command => command.startsWith('DELE'))).toBe(false);
  });

  test.each([
    ['get', (fileSystem, fsPath) => fileSystem.get(fsPath)],
    ['unlink', (fileSystem, fsPath) => fileSystem.unlink(fsPath)],
  ])('%s: refuses a remote name with a CR', async (name, operate) => {
    sh(`printf v > "${server.remoteDir}/f$(printf '\\r')y"`);
    const fileSystem = await remoteFs();
    const fsPath = `${server.config.remotePath}/f\ry`;

    expect(await outcome(operate(fileSystem, fsPath))).toBe(refusal(fsPath));
    expect(sh(`cat "${server.remoteDir}/f$(printf '\\r')y"`)).toBe('v');
  });
});
