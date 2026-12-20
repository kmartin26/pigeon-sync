// Runs the remote renames of "Upload Changed Files" against the disposable
// servers of `docker-compose.yml`. Run it with `npm run test:integration`.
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
import * as os from 'os';
import * as path from 'path';
import { FileService } from '../../src/core';
import { releaseRemoteFs } from '../../src/core/remoteFs';
import { createCorePorts } from '../../src/modules/corePorts';
import { renameRemote } from '../../src/fileHandlers/rename';

const { PASSWORD, SERVERS, inServer } = require('./servers');

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let root: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-sync-it-rename-'));
  // An empty SSH config: the suite never reads the one of the user.
  fs.writeFileSync(path.join(root, 'ssh_config'), '');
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
  const isFtp = name === 'ftp';
  const sh = (command: string) => inServer(name, command);
  const remote = (rel: string) => `'${server.remoteDir}/${rel}'`;
  const remoteExists = (rel: string) => sh(`test -e ${remote(rel)} && echo y || echo n`).trim() === 'y';
  const remoteRead = (rel: string) => sh(`cat ${remote(rel)}`);
  const makeRemote = (rel: string, content: string) =>
    sh(`mkdir -p "$(dirname ${remote(rel)})" && printf '%s' '${content}' > ${remote(rel)}`);
  // Every entry of the remote folder, with the content of its files.
  const remoteState = () =>
    sh(`cd '${server.remoteDir}' && find . | sort | while IFS= read -r f; do printf '%s|' "$f"; [ -f "$f" ] && [ ! -L "$f" ] && cat "$f"; echo; done`);

  let local: string;
  let service: FileService;

  // Rename `from` to `to` (paths relative to the local folder), as after
  // `git mv`.
  function rename(from: string, to: string) {
    const config = service.getConfig();
    const target = path.join(local, to);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'local content');
    return renameRemote(
      { target: { localFsPath: target, remoteFsPath: '/not/used' }, fileService: service, config } as any,
      { originPath: path.join(local, from) }
    );
  }

  beforeEach(() => {
    local = path.join(root, name, 'local');
    fs.rmSync(path.dirname(local), { recursive: true, force: true });
    fs.mkdirSync(local, { recursive: true });
    sh(`rm -rf '${server.remoteDir}' && mkdir -p '${server.remoteDir}'`);
    makeRemote('a.txt', 'remote a');
    service = new FileService(local, local, {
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
  });

  afterEach(() => {
    service.dispose();
    releaseRemoteFs(service);
  });

  test('renames a file', async () => {
    await rename('a.txt', 'b.txt');

    expect(remoteExists('a.txt')).toBe(false);
    expect(remoteRead('b.txt')).toBe('remote a');
  });

  test('renames files into new folders', async () => {
    makeRemote('c.txt', 'remote c');
    await rename('a.txt', 'new/deep/a.txt');
    await rename('c.txt', 'new/deep/c.txt');

    expect(remoteRead('new/deep/a.txt')).toBe('remote a');
    expect(remoteRead('new/deep/c.txt')).toBe('remote c');
    expect(remoteExists('a.txt')).toBe(false);
    expect(remoteExists('c.txt')).toBe(false);
  });

  test('renames a file to another case of its name', async () => {
    await rename('a.txt', 'A.txt');

    expect(remoteExists('a.txt')).toBe(false);
    expect(remoteRead('A.txt')).toBe('remote a');
  });

  test('refuses a new name that exists, and changes nothing', async () => {
    makeRemote('b.txt', 'remote b');
    const before = remoteState();

    await expect(rename('a.txt', 'b.txt')).rejects.toThrow('already exists on the remote: it is not replaced');
    expect(remoteState()).toBe(before);
    expect(remoteRead('b.txt')).toBe('remote b');
  });

  test('refuses an old name that is not on the remote, and creates no folder', async () => {
    const before = remoteState();

    await expect(rename('gone.txt', 'new/gone.txt')).rejects.toThrow('does not exist on the remote');
    expect(remoteState()).toBe(before);
  });

  test('refuses a hidden new name that exists, and changes nothing', async () => {
    makeRemote('.b', 'remote hidden');
    const before = remoteState();

    await expect(rename('a.txt', '.b')).rejects.toThrow(
      isFtp ? 'the server may hide it' : 'already exists on the remote'
    );
    expect(remoteState()).toBe(before);
  });

  test('refuses a new name that a link takes, even one that points nowhere', async () => {
    sh(`ln -s missing ${remote('b')}`);
    const before = remoteState();

    await expect(rename('a.txt', 'b')).rejects.toThrow('already exists on the remote');
    expect(remoteState()).toBe(before);
  });

  // The library reads the names of a listing without their leading spaces.
  test('handles a new name next to a name with a leading space', async () => {
    makeRemote(' x', 'remote space');
    const before = remoteState();
    const renaming = rename('a.txt', 'x');

    if (isFtp) {
      await expect(renaming).rejects.toThrow('already exists on the remote');
      expect(remoteState()).toBe(before);
    } else {
      await renaming;
      expect(remoteRead('x')).toBe('remote a');
      expect(remoteRead(' x')).toBe('remote space');
    }
  });

  test('handles a folder whose path looks like a pattern', async () => {
    makeRemote('[slug]/a.txt', 'remote slug');
    makeRemote('[slug]/b.txt', 'remote b');
    const before = remoteState();
    const renaming = rename('[slug]/a.txt', '[slug]/c.txt');

    if (isFtp) {
      await expect(renaming).rejects.toThrow('for a pattern');
      expect(remoteState()).toBe(before);
    } else {
      await renaming;
      expect(remoteRead('[slug]/c.txt')).toBe('remote slug');
      await expect(rename('[slug]/c.txt', '[slug]/b.txt')).rejects.toThrow('already exists on the remote');
    }
  });

  (isFtp ? test : test.skip)('FTP: refuses a hidden new name that is free', async () => {
    const before = remoteState();

    await expect(rename('a.txt', '.free')).rejects.toThrow('the server may hide it');
    expect(remoteState()).toBe(before);
  });
});
