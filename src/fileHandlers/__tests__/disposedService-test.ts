jest.mock('fs');

// The shared vscode mock makes every object an instance of `Uri`, so the file
// handler would not accept a handler context.
jest.mock('vscode', () => {
  const shared = jest.requireActual('../../../__mocks__/vscode.js');
  class Uri {}
  return new Proxy(shared, {
    get: (target, key) => (key === 'Uri' ? Uri : target[key]),
  });
});

jest.mock('../../host', () => ({
  getOpenTextDocuments: jest.fn(() => []),
  // sftp.hostKeyVerification is not set: the host keys are not verified.
  getUserSetting: jest.fn(() => ({ inspect: () => undefined })),
  showWarningMessage: jest.fn(() => Promise.resolve(undefined)),
  executeCommand: jest.fn(),
}));

jest.mock('../../logger', () => ({
  __esModule: true,
  default: {
    trace: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    log: jest.fn(),
  },
}));

jest.mock('../../app', () => ({
  __esModule: true,
  default: {
    sftpBarItem: {
      startSpinner: jest.fn(),
      stopSpinner: jest.fn(),
      showMsg: jest.fn(),
      reset: jest.fn(),
    },
  },
}));

jest.mock('../../modules/serviceManager', () => ({
  getFileService: jest.fn(),
}));

jest.mock('../shared', () => ({
  refreshRemoteExplorer: jest.fn(),
}));

// The connection stays open after the service is disposed, like one that
// another service uses.
jest.mock('../../core/remoteFs', () => ({
  createRemoteIfNoneExist: jest.fn(),
  releaseRemoteFs: jest.fn(),
}));

import { EventEmitter } from 'events';
import { vol } from 'memfs';
import * as path from 'path';
import { FileService, TransferTask, TransferDirection, FileType } from '../../core';
import { createCorePorts } from '../../modules/corePorts';
import logger from '../../logger';
import { SFTPFileSystem, FTPFileSystem } from '../../core/fs';
import { createRemoteIfNoneExist, releaseRemoteFs } from '../../core/remoteFs';
import { getOpenTextDocuments } from '../../host';
import FTPClient from '../../core/remote-client/ftpClient';
import SSHClient from '../../core/remote-client/sshClient';
import localFs from '../../core/localFs';
import upath from '../../core/upath';
import RemoteFs from '../../../test/helper/localRemoteFs';
import { uploadFile, uploadFolder, downloadFolder, sync2Remote, sync2Local } from '../transfer';
import { planSync } from '../../core/sync/syncPlan';
import { removeRemote } from '../remove';
import { createRemoteFile, createRemoteFolder } from '../create';
import { renameRemote } from '../rename';

const FtpLibrary = require('ftp');
const { SFTP } = require('ssh2/lib/protocol/SFTP');

const NOT_ACTIVE = 'This configuration is not active any more';

let service: FileService;
let remoteFs: any;

beforeEach(() => {
  service = new FileService('/local', '/local', {} as any, createCorePorts());
  remoteFs = new RemoteFs(path, { clientOption: {} as any, remoteTimeOffsetInHours: 0 });
  (createRemoteIfNoneExist as jest.Mock).mockImplementation(async () => remoteFs);
  vol.fromJSON(
    {
      '/local/file': 'local file',
      '/local/dir/a': 'local a',
      '/local/dir/b': 'local b',
      '/local/dir/sub/c': 'local c',
      '/local/dir/only-local/d': 'local d',
      '/remote/dir/only-remote': 'remote only',
      '/remote/dir/only-remote-dir/e': 'remote e',
      '/remote/dir/sub/c': 'remote c, not the same',
    },
    '/'
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  vol.reset();
});

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

// Run everything that does not wait for the test. The in-memory file system
// answers in a later turn.
async function settle() {
  for (let index = 0; index < 50; index++) {
    await flush();
  }
}

function createContext(name: string, config = {}): any {
  return {
    target: { localFsPath: `/local/${name}`, remoteFsPath: `/remote/${name}` },
    fileService: service,
    config: { protocol: 'sftp', concurrency: 1, ...config },
  };
}

// Stop after the next call to a method, before its result is delivered.
function holdAfter(fs: any, method: string) {
  const original = fs[method];
  let release!: () => void;
  const released = new Promise<void>(resolve => (release = resolve));
  let isReached = false;
  Object.defineProperty(fs, method, {
    configurable: true,
    writable: true,
    value: function hold(...args) {
      delete fs[method];
      const result = original.apply(this, args);
      const wait = () => {
        isReached = true;
        return released;
      };
      return result.then(wait, wait).then(() => result);
    },
  });
  return { release, isReached: () => isReached };
}

const DELETE = { syncOption: { delete: true } };

// What to run, and the step before one of its changes.
const steps: [string, () => Promise<unknown>, () => ReturnType<typeof holdAfter>][] = [
  [
    'upload of a file, when its parent is about to be created',
    () => uploadFile(createContext('file')),
    () => {
      vol.rmSync('/remote', { recursive: true });
      return holdAfter(localFs, 'lstat');
    },
  ],
  [
    'upload of a folder, when its files are known',
    () => uploadFolder(createContext('dir')),
    () => holdAfter(localFs, 'list'),
  ],
  [
    'download of a folder, when its files are known',
    () => downloadFolder(createContext('dir')),
    () => holdAfter(remoteFs, 'list'),
  ],
  [
    'sync to the remote, when the differences are known',
    () => sync2Remote(createContext('dir', DELETE)),
    () => holdAfter(remoteFs, 'list'),
  ],
  [
    'sync to the local folder, when the differences are known',
    () => sync2Local(createContext('dir', DELETE)),
    () => holdAfter(remoteFs, 'list'),
  ],
  [
    'deletion of a remote file',
    () => removeRemote(createContext('dir/only-remote')),
    () => holdAfter(remoteFs, 'lstat'),
  ],
  [
    'deletion of a remote folder',
    () => removeRemote(createContext('dir')),
    () => holdAfter(remoteFs, 'lstat'),
  ],
  [
    'creation of a remote file',
    () => createRemoteFile(createContext('dir/new')),
    () => holdAfter(remoteFs, 'lstat'),
  ],
];

describe.each(steps)('%s', (_, run, hold) => {
  test('changes nothing once the service is disposed', async () => {
    const held = hold();
    const running = run();
    running.catch(() => undefined);
    await settle();
    expect(held.isReached()).toBe(true);
    const before = vol.toJSON();
    service.dispose();
    held.release();

    await expect(running).rejects.toThrow(NOT_ACTIVE);
    await settle();
    expect(vol.toJSON()).toEqual(before);
  });

  test('works otherwise', async () => {
    const held = hold();
    const running = run();
    await settle();
    const before = vol.toJSON();
    held.release();

    await running;
    await settle();
    expect(vol.toJSON()).not.toEqual(before);
  });
});

describe('connection that is not delivered yet', () => {
  test.each<[string, () => Promise<unknown>]>([
    ['upload', () => uploadFile(createContext('file'))],
    ['sync', () => sync2Remote(createContext('dir', DELETE))],
    ['deletion', () => removeRemote(createContext('dir/only-remote'))],
    ['new file', () => createRemoteFile(createContext('dir/new'))],
    ['new folder', () => createRemoteFolder(createContext('dir/new'))],
    [
      'rename',
      () =>
        renameRemote(createContext('dir/new', { remotePath: '/remote' }), {
          originPath: '/local/dir/only-remote',
        }),
    ],
  ])('%s', async (_, run) => {
    const before = vol.toJSON();
    const running = run();
    running.catch(() => undefined);
    service.dispose();

    await expect(running).rejects.toThrow(NOT_ACTIVE);
    await settle();
    expect(vol.toJSON()).toEqual(before);
  });

  test('is refused, although the connection is open', async () => {
    const acquisition = service.getRemoteFileSystem({} as any);
    service.dispose();

    await expect(acquisition).rejects.toThrow(NOT_ACTIVE);
  });
});

describe('files waiting for their turn', () => {
  test('are not uploaded, the one being written is', async () => {
    const held = holdAfter(remoteFs, 'put');
    const running = uploadFolder(createContext('dir'));
    running.catch(() => undefined);
    await settle();
    expect(held.isReached()).toBe(true);
    expect(vol.existsSync('/remote/dir/a')).toBe(true);
    const before = vol.toJSON();
    service.dispose();
    held.release();

    await expect(running).rejects.toThrow(NOT_ACTIVE);
    await settle();
    expect(vol.toJSON()).toEqual(before);
    expect(vol.readFileSync('/remote/dir/a', 'utf8')).toBe('local a');
    expect(vol.existsSync('/remote/dir/b')).toBe(false);
  });

  test('the upload of a single file that is being written succeeds', async () => {
    const held = holdAfter(remoteFs, 'put');
    const running = uploadFile(createContext('file'));
    await settle();
    expect(held.isReached()).toBe(true);
    service.dispose();
    held.release();

    await expect(running).resolves.toBeUndefined();
    expect(vol.readFileSync('/remote/file', 'utf8')).toBe('local file');
  });

  test('a file is not written when the service is disposed at its turn', async () => {
    service.beforeTransfer(() => service.dispose());

    await expect(uploadFile(createContext('file'))).rejects.toThrow(NOT_ACTIVE);
    expect(vol.existsSync('/remote/file')).toBe(false);
  });

  test('a symbolic link is not created after its target is read', async () => {
    const task = new TransferTask(
      { fsPath: '/local/link', fileSystem: localFs },
      { fsPath: '/remote/link', fileSystem: remoteFs },
      {
        fileType: FileType.SymbolicLink,
        transferDirection: TransferDirection.LOCAL_TO_REMOTE,
        transferOption: {} as any,
        assertActive: service.assertActive,
        logger,
      }
    );
    vol.symlinkSync('/local/file', '/local/link');
    const held = holdAfter(localFs, 'readlink');
    const running = task.run();
    running.catch(() => undefined);
    await settle();
    expect(held.isReached()).toBe(true);
    service.dispose();
    held.release();

    await expect(running).rejects.toThrow(NOT_ACTIVE);
    expect(vol.existsSync('/remote/link')).toBe(false);
  });

  test.each<[string, (ctx) => Promise<unknown>, string]>([
    ['a new folder', uploadFolder, 'dir'],
    ['the new folder of a file', uploadFile, 'file'],
  ])('%s does not get its permissions', async (_, run, name) => {
    const chmod = jest.fn(async () => undefined);
    Object.defineProperty(remoteFs, 'chmod', { value: chmod });
    const held = holdAfter(remoteFs, 'ensureDir');
    const running = run(createContext(name, { dirPerm: 755 }));
    running.catch(() => undefined);
    await settle();
    expect(held.isReached()).toBe(true);
    service.dispose();
    held.release();

    await expect(running).rejects.toThrow(NOT_ACTIVE);
    expect(chmod).not.toHaveBeenCalled();
  });
});

describe('document with unsaved changes', () => {
  test('is saved before its upload', async () => {
    const save = jest.fn(async () => {
      vol.writeFileSync('/local/file', 'saved');
      return true;
    });
    (getOpenTextDocuments as jest.Mock).mockReturnValue([
      { fileName: '/local/file', isClosed: false, isDirty: true, save },
    ]);
    try {
      await uploadFile(createContext('file'));
    } finally {
      (getOpenTextDocuments as jest.Mock).mockReturnValue([]);
    }

    expect(save).toHaveBeenCalledTimes(1);
    expect(vol.readFileSync('/remote/file', 'utf8')).toBe('saved');
  });

  test('is not saved for an upload that is refused', async () => {
    const save = jest.fn();
    (getOpenTextDocuments as jest.Mock).mockReturnValue([
      { fileName: '/local/file', isClosed: false, isDirty: true, save },
    ]);
    const held = holdAfter(remoteFs, 'ensureDir');
    const running = uploadFile(createContext('file'));
    running.catch(() => undefined);
    await settle();
    expect(held.isReached()).toBe(true);
    service.dispose();
    held.release();

    await expect(running).rejects.toThrow(NOT_ACTIVE);
    expect(save).not.toHaveBeenCalled();
    (getOpenTextDocuments as jest.Mock).mockReturnValue([]);
  });
});

describe('change in progress', () => {
  test('SFTP: the files of a folder are kept when they are not deleted yet', async () => {
    let listed!: (error: null, entries: object[]) => void;
    const file = { isDirectory: () => false, isFile: () => true, mode: 0o644, size: 1, mtime: 1, atime: 1 };
    const directory = { ...file, isDirectory: () => true, isFile: () => false };
    const sftp = {
      lstat: jest.fn((fsPath, cb) => cb(null, fsPath.endsWith("/a") ? file : directory)),
      readdir: jest.fn((fsPath, cb) => (listed = cb)),
      unlink: jest.fn((fsPath, cb) => cb(null)),
      rmdir: jest.fn((fsPath, cb) => cb(null)),
    };
    remoteFs = createFs(SFTPFileSystem, sftp);
    const running = removeRemote(createContext('dir'));
    running.catch(() => undefined);
    await flush();
    expect(sftp.readdir).toHaveBeenCalledTimes(1);
    service.dispose();
    listed(null, [{ filename: 'a', attrs: file }, { filename: 'sub', attrs: directory }]);

    await expect(running).rejects.toThrow(NOT_ACTIVE);
    expect(sftp.unlink).not.toHaveBeenCalled();
    expect(sftp.rmdir).not.toHaveBeenCalled();
    expect(sftp.readdir).toHaveBeenCalledTimes(1);
  });

  test('FTP: the files that wait for the previous commands are kept', async () => {
    const entry = name => ({ name, type: '-', size: 1, date: new Date(0) });
    const deleted: ((error: null) => void)[] = [];
    const ftp = {
      list: jest.fn((fsPath, cb) => cb(null, [entry('a'), entry('b')])),
      delete: jest.fn((fsPath, cb) => deleted.push(cb)),
    };
    remoteFs = createFs(FTPFileSystem, ftp);
    const first = removeRemote(createContext('dir/a'));
    const second = removeRemote(createContext('dir/b'));
    second.catch(() => undefined);
    await settle();
    expect(ftp.delete.mock.calls.map(([fsPath]) => fsPath)).toEqual(['/remote/dir/a']);
    service.dispose();
    deleted[0](null);

    await expect(first).resolves.toBeUndefined();
    await expect(second).rejects.toThrow(NOT_ACTIVE);
    expect(ftp.delete).toHaveBeenCalledTimes(1);
  });

  test('FTP: a file is not renamed after the previous commands', async () => {
    const listed: ((error: null, entries: object[]) => void)[] = [];
    const ftp = { list: jest.fn((fsPath, cb) => listed.push(cb)), rename: jest.fn() };
    remoteFs = createFs(FTPFileSystem, ftp);
    const other = remoteFs.list('/other');
    const running = renameRemote(createContext('dir/new', { protocol: 'ftp', remotePath: '/remote' }), {
      originPath: '/local/dir/a',
    });
    running.catch(() => undefined);
    await settle();
    service.dispose();
    listed[0](null, []);

    await expect(running).rejects.toThrow(NOT_ACTIVE);
    await other;
    expect(ftp.rename).not.toHaveBeenCalled();
  });

  test('FTP: a file that waits for the previous commands is not uploaded', async () => {
    const listed: ((error: null, entries: object[]) => void)[] = [];
    const ftp = {
      list: jest.fn((fsPath, cb) => listed.push(cb)),
      put: jest.fn((input, fsPath, cb) => cb(null)),
      delete: jest.fn((fsPath, cb) => cb(null)),
      rename: jest.fn((from, to, cb) => cb(null)),
    };
    remoteFs = createFs(FTPFileSystem, ftp);
    // A command of another service, for example.
    const other = remoteFs.list('/other');
    const scheduler = service.createTransferScheduler(1);
    scheduler.add(
      new TransferTask(
        { fsPath: '/local/file', fileSystem: localFs },
        { fsPath: '/remote/file', fileSystem: remoteFs },
        {
          fileType: FileType.File,
          transferDirection: TransferDirection.LOCAL_TO_REMOTE,
          transferOption: { perserveTargetMode: false, useTempFile: true } as any,
          assertActive: service.assertActive,
          logger,
        }
      )
    );
    const running = scheduler.run();
    running.catch(() => undefined);
    await settle();
    service.dispose();
    listed[0](null, []);

    await expect(running).rejects.toThrow(NOT_ACTIVE);
    await expect(other).resolves.toEqual([]);
    expect(ftp.put).not.toHaveBeenCalled();
    expect(ftp.delete).not.toHaveBeenCalled();
    expect(ftp.rename).not.toHaveBeenCalled();
  });

  test('the file system of the other services is not changed', async () => {
    const other = new FileService('/other', '/other', {} as any, createCorePorts());
    service.dispose();
    await removeRemote({ ...createContext('dir/only-remote'), fileService: other });

    expect(vol.existsSync('/remote/dir/only-remote')).toBe(false);
    expect(Object.keys(remoteFs)).not.toContain('unlink');
  });
});

// What a server has in its folders, with the type of each entry.
type Tree = { [folder: string]: [string, '-' | 'd' | 'l'][] };

// The commands do not answer until the test tells them to. The deletion of a
// folder is the one of the library: `list` and `_send` are its only way out.
// With `missing`, the listing of a folder that the tree does not have fails.
function createFtpClient(tree: Tree, { missing = false } = {}): any {
  const ftp = new FtpLibrary();
  const commands: string[] = [];
  const replies: ((error: Error | null) => void)[] = [];
  const pending: string[] = [];
  // The state of the connection is the one of the client itself.
  ftp.list = function(fsPath, cb) {
    expect(this === ftp).toBe(true);
    commands.push(`LIST ${fsPath}`);
    const entries = (tree[fsPath] || []).map(([name, type]) => ({
      name,
      type,
      size: 1,
      date: new Date(0),
    }));
    pending.push(`LIST ${fsPath}`);
    replies.push(error =>
      missing && !tree[fsPath] ? cb(error || new Error('550 No such file')) : cb(error, entries)
    );
  };
  ftp._send = function(command, cb) {
    expect(this === ftp).toBe(true);
    commands.push(command);
    pending.push(command);
    replies.push(cb);
  };
  // Answer the oldest command that has no answer yet.
  const reply = async (error: Error | null = null) => {
    pending.shift();
    replies.shift()!(error);
    await settle();
  };
  // Answer the listings, up to the next command that changes something.
  const answerLists = async () => {
    while (pending.length && pending[0].startsWith('LIST')) {
      await reply();
    }
  };
  const deletions = () => commands.filter(command => command.startsWith('DELE'));
  return { ftp, commands, reply, answerLists, deletions, isWaiting: () => replies.length > 0 };
}

function createFs(Constructor, fsClient): any {
  const client = new Constructor(upath, { clientOption: {} }).getClient();
  client.getFsClient = () => fsClient;
  // Ended by the test, without the connection of the library.
  client._endClient = () => undefined;
  return new Constructor(upath, { client });
}

// Tell how a command ended.
function follow(running: Promise<unknown>) {
  let state = 'pending';
  running.then(
    () => {
      state = 'done';
    },
    error => {
      state = error.message;
    }
  );
  return () => state;
}

// Jest fails a test during which a rejected promise is not handled.
describe('change that a transfer does not wait for', () => {
  beforeEach(() => {
    vol.mkdirSync('/local/empty');
  });

  describe('SFTP: deletion of a folder during a sync', () => {
    const directory = { isDirectory: () => true, isFile: () => false, mode: 0o755, size: 1, mtime: 1, atime: 1 };
    const file = { ...directory, isDirectory: () => false, isFile: () => true };
    let sftp;
    let listed: (error: Error | null, entries?: object[]) => void;
    let state: () => string;

    beforeEach(async () => {
      sftp = {
        mkdir: jest.fn((fsPath, cb) => cb(null)),
        readdir: jest.fn((fsPath, cb) => {
          if (fsPath === '/remote/empty') {
            cb(null, [{ filename: 'old', attrs: directory }]);
          } else {
            listed = cb;
          }
        }),
        unlink: jest.fn((fsPath, cb) => cb(null)),
        rmdir: jest.fn((fsPath, cb) => cb(null)),
        lstat: jest.fn((fsPath, cb) => cb(null, fsPath.endsWith("/a") ? file : directory)),
      };
      remoteFs = createFs(SFTPFileSystem, sftp);
      state = follow(sync2Remote(createContext('empty', DELETE)));
      await settle();
      expect(sftp.readdir).toHaveBeenLastCalledWith('/remote/empty/old', expect.any(Function));
    });

    test('the command fails when the service is disposed during the listing', async () => {
      service.dispose();
      listed(null, [{ filename: 'a', attrs: file }]);
      await settle();

      expect(state()).toBe(NOT_ACTIVE);
      expect(sftp.unlink).not.toHaveBeenCalled();
      expect(sftp.rmdir).not.toHaveBeenCalled();
    });

    test('the command fails when the connection is closed with the service', async () => {
      service.dispose();
      listed(new Error('No response from server'));
      await settle();

      expect(state()).toBe(NOT_ACTIVE);
      expect(sftp.unlink).not.toHaveBeenCalled();
    });

    test('the command fails when the connection is closed during the listing', async () => {
      remoteFs.end();
      listed(new Error('No response from server'));
      await settle();

      expect(state()).toBe('The connection was closed');
    });

    // ssh2 does not answer the commands that are sent after.
    test('the command fails when the connection is closed after the listing', async () => {
      listed(null, [{ filename: 'a', attrs: file }]);
      remoteFs.end();
      await settle();

      expect(state()).toBe('The connection was closed');
      expect(sftp.unlink).not.toHaveBeenCalled();
      expect(sftp.rmdir).not.toHaveBeenCalled();
    });

    test('the command fails when the server closes the channel after the listing', async () => {
      const client = remoteFs.getClient();
      client.sftp = sftp;
      listed(null, [{ filename: 'a', attrs: file }]);
      sftp.readable = false;
      await settle();

      expect(state()).toBe('The connection was closed');
      expect(sftp.unlink).not.toHaveBeenCalled();
    });

    test.each<[string, () => void]>([
      ['the connection is closed', () => remoteFs.end()],
      ['the service is disposed', () => service.dispose()],
    ])('the command succeeds when %s after the last command', async (_, close) => {
      sftp.rmdir.mockImplementation((fsPath, cb) => {
        cb(null);
        close();
      });
      listed(null, [{ filename: 'a', attrs: file }]);
      await settle();

      expect(state()).toBe('done');
      expect(sftp.rmdir).toHaveBeenCalledTimes(1);
    });

    test('the folder is deleted otherwise', async () => {
      expect(state()).toBe('pending');
      listed(null, [{ filename: 'a', attrs: file }]);
      await settle();

      expect(state()).toBe('done');
      expect(sftp.unlink.mock.calls.map(([fsPath]) => fsPath)).toEqual(['/remote/empty/old/a']);
      expect(sftp.rmdir.mock.calls.map(([fsPath]) => fsPath)).toEqual(['/remote/empty/old']);
    });
  });

  test('permissions of the folder: the command fails even if the running transfer succeeds', async () => {
    let refuse!: (error: Error) => void;
    Object.defineProperty(remoteFs, 'chmod', {
      value: () => new Promise((resolve, reject) => (refuse = reject)),
    });
    vol.fromJSON({ '/local/one/a': 'local a', '/remote/one/old': 'old' });
    const held = holdAfter(remoteFs, 'put');
    const state = follow(uploadFile(createContext('one/a', { dirPerm: 755 })));
    await settle();
    expect(held.isReached()).toBe(true);
    service.dispose();
    refuse(new Error('No response from server'));
    await settle();
    expect(state()).toBe('pending');
    held.release();
    await settle();

    expect(state()).toBe(NOT_ACTIVE);
    expect(vol.readFileSync('/remote/one/a', 'utf8')).toBe('local a');
  });

  // The deletions of a sync start once its transfers are over.
  test('deletion: the command fails when the service is disposed during a deletion', async () => {
    let refuse!: (error: Error) => void;
    Object.defineProperty(remoteFs, 'unlink', {
      value: () => new Promise((resolve, reject) => (refuse = reject)),
    });
    vol.fromJSON({ '/local/one/a': 'local a', '/remote/one/old': 'old' });
    const state = follow(sync2Remote(createContext('one', DELETE)));
    await settle();
    expect(vol.readFileSync('/remote/one/a', 'utf8')).toBe('local a');
    expect(refuse).toBeDefined();
    service.dispose();
    refuse(new Error('No response from server'));
    await settle();

    expect(state()).toBe(NOT_ACTIVE);
    expect(vol.readFileSync('/remote/one/old', 'utf8')).toBe('old');
  });

  test('a deletion that is done before the service is disposed is not a failure', async () => {
    vol.fromJSON({ '/local/one/a': 'local a', '/remote/one/old': 'old' });
    const held = holdAfter(remoteFs, 'unlink');
    const state = follow(sync2Remote(createContext('one', DELETE)));
    await settle();
    expect(held.isReached()).toBe(true);
    expect(vol.existsSync('/remote/one/old')).toBe(false);
    service.dispose();
    held.release();
    await settle();

    expect(state()).toBe('done');
  });

  test('a transfer that is done before the service is disposed is not a failure', async () => {
    vol.fromJSON({ '/local/one/a': 'local a' });
    const held = holdAfter(remoteFs, 'put');
    const state = follow(sync2Remote(createContext('one', DELETE)));
    await settle();
    expect(held.isReached()).toBe(true);
    service.dispose();
    held.release();
    await settle();

    expect(state()).toBe('done');
    expect(vol.readFileSync('/remote/one/a', 'utf8')).toBe('local a');
  });

  describe('FTP: permissions of a folder, behind a command of another service', () => {
    let client;
    let state: () => string;

    beforeEach(async () => {
      client = createFtpClient({ '/remote': [['empty', 'd']] });
      remoteFs = createFs(FTPFileSystem, client.ftp);
      state = follow(uploadFolder(createContext('empty', { dirPerm: 755 })));
      await settle();
      expect(client.commands).toEqual(['LIST /remote']);
      remoteFs.list('/other');
      await client.reply();
      expect(client.commands).toEqual(['LIST /remote', 'LIST /other']);
    });

    test('the command fails when the service is disposed', async () => {
      service.dispose();
      await client.reply();

      expect(state()).toBe(NOT_ACTIVE);
      expect(client.commands).toEqual(['LIST /remote', 'LIST /other']);
    });

    test('the command fails when the other command never answers', async () => {
      service.dispose();
      await settle();

      expect(state()).toBe(NOT_ACTIVE);
    });

    // Closing an FTP connection drops the commands without an answer.
    test('the command fails when the connection is closed', async () => {
      remoteFs.end();
      await settle();

      expect(state()).toBe('The connection was closed');
    });

    test('the command fails when the connection is closed before the answer', async () => {
      await client.reply();
      expect(client.commands[2]).toBe('SITE CHMOD 755 /remote/empty');
      remoteFs.end();
      await settle();

      expect(state()).toBe('The connection was closed');
    });

    // The command is sent on a connection that another service keeps open.
    test('the command waits for the answer once the permissions are sent', async () => {
      await client.reply();
      expect(client.commands[2]).toBe('SITE CHMOD 755 /remote/empty');
      service.dispose();
      await settle();
      expect(state()).toBe('pending');
      await client.reply();

      expect(state()).toBe('done');
    });

    test.each<[string, () => void]>([
      ['the connection is closed', () => remoteFs.end()],
      ['the service is disposed', () => service.dispose()],
    ])('the command succeeds when %s after the answer', async (_, close) => {
      await client.reply();
      const replied = client.reply();
      close();
      await replied;

      expect(state()).toBe('done');
    });

    test('the permissions are set otherwise', async () => {
      expect(state()).toBe('pending');
      await client.reply();
      expect(client.commands[2]).toBe('SITE CHMOD 755 /remote/empty');
      expect(state()).toBe('pending');
      await client.reply();

      expect(state()).toBe('done');
    });
  });
});

// The listing is the one of ssh2, without a server. When the channel is closed
// during it, ssh2 sends one more command, which is never answered.
describe('SFTP: connection closed during the listing of a folder to delete', () => {
  const READDIR = 12;
  const CLOSE = 4;
  const directory = { isDirectory: () => true, isFile: () => false, mode: 0o755, size: 1, mtime: 1, atime: 1 };
  const file = { ...directory, isDirectory: () => false, isFile: () => true };
  const remote = jest.requireActual('../../core/remoteFs');
  const sizes = () => [remoteFs.getClient()._ending.size, (service as any)._ending.size];
  let client;
  let sftp;
  let sent: number[];
  let state: () => string;

  beforeEach(async () => {
    vol.mkdirSync('/local/empty');
    sent = [];
    sftp = new SFTP(
      { _protocol: { channelData: (id, packet) => sent.push(packet[4]) } },
      { outgoing: { id: 1, state: 'open', window: 65536, packetSize: 65536 }, incoming: {} }
    );
    sftp.mkdir = (fsPath, cb) => cb(null);
    sftp.unlink = jest.fn((fsPath, cb) => cb(null));
    sftp.rmdir = jest.fn((fsPath, cb) => cb(null));
    sftp.opendir = (fsPath, cb) => cb(null, Buffer.from('handle'));
    sftp.lstat = (fsPath, cb) => cb(null, fsPath.endsWith('/a') ? file : directory);
    const { readdir } = sftp;
    sftp.readdir = function(where, ...args) {
      if (where === '/remote/empty') {
        args[0](null, [{ filename: 'old', attrs: directory }]);
      } else {
        readdir.call(sftp, where, ...args);
      }
    };
    client = new EventEmitter();
    client.connect = jest.fn();
    client.end = jest.fn();
    client.sftp = cb => cb(null, sftp);
    jest.spyOn(SSHClient.prototype, '_initClient').mockReturnValue(client);
    (createRemoteIfNoneExist as jest.Mock).mockImplementation(async (...args) => {
      remoteFs = await remote.createRemoteIfNoneExist(...args);
      return remoteFs;
    });
    (releaseRemoteFs as jest.Mock).mockImplementation(remote.releaseRemoteFs);

    const config = { ...DELETE, host: 'ssh.example.com', username: 'user', password: 'p', remoteTimeOffsetInHours: 0 };
    state = follow(sync2Remote(createContext('empty', config)));
    await settle();
    client.emit('ready');
    await settle();
    expect(sent).toEqual([READDIR]);
    expect(state()).toBe('pending');
  });

  afterEach(() => {
    // Leave nothing in the cache of connections.
    client.emit('close');
    (releaseRemoteFs as jest.Mock).mockReset();
  });

  // Like ssh2, which tells first that the connection is closed.
  function closeConnection() {
    client.emit('close');
    sftp.push(null);
    expect(sent).toEqual([READDIR, CLOSE]);
  }

  test.each<[string, () => void, string]>([
    ['the connection is cut', closeConnection, 'The connection was closed'],
    [
      'the server closes the connection',
      () => {
        client.emit('end');
        closeConnection();
      },
      'The connection was closed',
    ],
    [
      'the server closes the channel',
      () => {
        sftp.push(null);
        sftp.emit('close');
        expect(client.end).toHaveBeenCalledTimes(1);
        client.emit('close');
      },
      'The connection was closed',
    ],
    [
      'the service is disposed',
      () => {
        service.dispose();
        expect(client.end).toHaveBeenCalledTimes(1);
        closeConnection();
      },
      NOT_ACTIVE,
    ],
    ['the service is disposed and the server does not react', () => service.dispose(), NOT_ACTIVE],
  ])('the command fails when %s', async (_, close, error) => {
    close();
    await settle();

    expect(state()).toBe(error);
    expect(sftp.unlink).not.toHaveBeenCalled();
    expect(sftp.rmdir).not.toHaveBeenCalled();
    expect(sizes()).toEqual([0, 0]);
  });

  test('the folder is deleted otherwise', async () => {
    // The listing waits for the end of the connection and of the service.
    expect(sizes()).toEqual([1, 1]);
    const request: any = Object.values(sftp._requests)[0];
    sftp._requests = {};
    request.cb(undefined, [{ filename: 'a', attrs: file }]);
    expect(sent).toEqual([READDIR, READDIR]);
    const last: any = Object.values(sftp._requests)[0];
    sftp._requests = {};
    last.cb(Object.assign(new Error('EOF'), { code: 1 }));
    expect(sent).toEqual([READDIR, READDIR, CLOSE]);
    const close: any = Object.values(sftp._requests)[0];
    sftp._requests = {};
    close.cb();
    await settle();

    expect(state()).toBe('done');
    expect(sftp.unlink.mock.calls.map(([fsPath]) => fsPath)).toEqual(['/remote/empty/old/a']);
    expect(sftp.rmdir.mock.calls.map(([fsPath]) => fsPath)).toEqual(['/remote/empty/old']);
    expect(sizes()).toEqual([0, 0]);
  });

  test('the wait leaves the connection when the listing fails', async () => {
    const request: any = Object.values(sftp._requests)[0];
    sftp._requests = {};
    // The failure is handled: the service is not active any more.
    (releaseRemoteFs as jest.Mock).mockReset();
    service.dispose();
    request.cb(new Error('denied'));
    (Object.values(sftp._requests)[0] as any).cb();
    await settle();

    expect(state()).toBe(NOT_ACTIVE);
    expect(sizes()).toEqual([0, 0]);
  });
});

// The library drops the commands of a closed connection without an answer.
describe('FTP: connection closed during the deletions of a sync', () => {
  let client;
  let state: () => string;

  beforeEach(async () => {
    vol.mkdirSync('/local/empty');
    client = createFtpClient({
      '/remote': [['empty', 'd']],
      '/remote/empty': [['old', '-'], ['older', '-']],
    });
    // Ready at once: the connection must not wait for its short timeout.
    client.ftp.connect = jest.fn(() => client.ftp.emit('ready'));
    client.ftp.end = jest.fn();
    jest.spyOn(FTPClient.prototype, '_initClient').mockReturnValue(client.ftp);
    (createRemoteIfNoneExist as jest.Mock).mockImplementation(
      jest.requireActual('../../core/remoteFs').createRemoteIfNoneExist
    );
    const config = {
      ...DELETE,
      protocol: 'ftp',
      host: 'ftp.example.com',
      username: 'user',
      password: 'p',
      connectTimeout: 1,
      remoteTimeOffsetInHours: 0,
    };
    state = follow(sync2Remote(createContext('empty', config)));
    await settle();
    await client.answerLists();
    // Each deletion checks its folder, then the entry itself.
    expect(client.commands).toEqual([
      'LIST /remote',
      'LIST /remote/empty',
      'LIST /remote',
      'LIST /remote/empty',
      'DELE /remote/empty/old',
    ]);
    expect(state()).toBe('pending');
  });

  afterEach(() => {
    // Leave nothing in the cache of connections.
    client.ftp.emit('close');
  });

  test('the command fails, although the service is active', async () => {
    client.ftp.emit('close');
    await settle();

    expect(service.isDisposed).toBe(false);
    expect(state()).toBe('The connection was closed');
  });

  test('the command succeeds when the files are deleted before', async () => {
    await client.reply();
    expect(state()).toBe('pending');
    await client.answerLists();
    await client.reply();

    expect(client.deletions()).toEqual(['DELE /remote/empty/old', 'DELE /remote/empty/older']);
    expect(state()).toBe('done');
  });

  test('the command fails with the service when it closes its connection', async () => {
    service.dispose();
    client.ftp.emit('close');
    await settle();

    expect(state()).toBe(NOT_ACTIVE);
  });

  test.each<[string, () => void]>([
    ['the connection is closed', () => client.ftp.emit('close')],
    ['the service is disposed', () => service.dispose()],
  ])('the command succeeds when %s after the last answer', async (_, close) => {
    await client.reply();
    await client.answerLists();
    expect(client.deletions()[1]).toBe('DELE /remote/empty/older');
    const replied = client.reply();
    close();
    await replied;

    expect(state()).toBe('done');
  });

  test.each<[string, () => void, string]>([
    ['the connection is closed', () => client.ftp.emit('close'), 'The connection was closed'],
    ['the service is disposed', () => service.dispose(), NOT_ACTIVE],
  ])('the command fails when %s between two answers', async (_, close, error) => {
    const replied = client.reply();
    close();
    await replied;

    expect(state()).toBe(error);
    expect(client.deletions()).toHaveLength(1);
  });

  test('a late answer does not change the failure', async () => {
    await client.reply();
    client.ftp.emit('close');
    await client.reply();

    expect(state()).toBe('The connection was closed');
  });

  // Another service can keep the connection open.
  test('the last command that is sent before the service is disposed counts', async () => {
    await client.reply();
    await client.answerLists();
    expect(client.deletions()).toHaveLength(2);
    service.dispose();
    await settle();
    expect(state()).toBe('pending');
    await client.reply();

    expect(state()).toBe('done');
  });

  test('a wait that starts after the end fails too', () => {
    const ended = new FTPClient({} as any);
    ended.end();
    const listener = jest.fn();
    ended.onEnd(listener);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'The connection was closed' })
    );
  });
});

describe('FTP: a change that is over', () => {
  const sizes = () => [remoteFs.getClient()._ending.size, (service as any)._ending.size];
  let client;

  beforeEach(() => {
    vol.mkdirSync('/local/empty');
    client = createFtpClient({ '/remote': [['empty', 'd']], '/remote/empty': [['old', '-']] });
    remoteFs = createFs(FTPFileSystem, client.ftp);
  });

  async function start() {
    const state = follow(sync2Remote(createContext('empty', DELETE)));
    await settle();
    await client.answerLists();
    expect(client.commands.slice(-1)).toEqual(['DELE /remote/empty/old']);
    return state;
  }

  test.each<[string, Error | null]>([
    ['with success', null],
    // Nothing handles the failure when the service is active.
    ['with an error', new Error('denied')],
  ])('leaves nothing on the connection and the service, %s', async (_, error) => {
    for (let index = 0; index < 3; index++) {
      const state = await start();
      // The deletion waits for the end of the connection only.
      expect(sizes()).toEqual([1, 0]);
      if (error) {
        service.dispose();
      }
      await client.reply(error);
      expect(state()).toBe(error ? NOT_ACTIVE : 'done');
      expect(sizes()).toEqual([0, 0]);
      service = new FileService('/local', '/local', {} as any, createCorePorts());
    }
  });

  test('leaves nothing when it is refused in the queue', async () => {
    const state = follow(uploadFolder(createContext('empty', { dirPerm: 755 })));
    await settle();
    remoteFs.list('/other');
    await client.reply();
    expect(sizes()).toEqual([1, 1]);
    service.dispose();
    await settle();

    expect(state()).toBe(NOT_ACTIVE);
    expect(sizes()).toEqual([0, 0]);
  });

  test('leaves nothing when the connection is closed', async () => {
    const state = await start();
    remoteFs.end();
    await settle();

    expect(state()).toBe('The connection was closed');
    expect(sizes()).toEqual([0, 0]);
  });
});

describe('FTP: deletion of a folder', () => {
  const tree: Tree = {
    '/remote': [['dir', 'd']],
    '/remote/dir': [['.', 'd'], ['..', 'd'], ['a', '-'], ['sub', 'd'], ['link', 'l']],
    '/remote/dir/sub': [['c', '-'], ['empty', 'd']],
  };
  const expected = [
    'LIST /remote',
    'LIST /remote/dir',
    'DELE /remote/dir/a',
    'LIST /remote/dir/sub',
    'DELE /remote/dir/sub/c',
    'LIST /remote/dir/sub/empty',
    'RMD /remote/dir/sub/empty',
    'RMD /remote/dir/sub',
    'DELE /remote/dir/link',
    'RMD /remote/dir',
  ];
  let client;
  let state: () => string;

  beforeEach(async () => {
    client = createFtpClient(tree);
    remoteFs = createFs(FTPFileSystem, client.ftp);
    state = follow(removeRemote(createContext('dir')));
    await settle();
  });

  async function replyUntil(command: string) {
    while (client.commands[client.commands.length - 1] !== command) {
      await client.reply();
    }
  }

  test('deletes everything, in order, in a single turn of the queue', async () => {
    await replyUntil('LIST /remote/dir');
    const other = follow(remoteFs.list('/other'));
    await replyUntil('LIST /other');

    expect(client.commands).toEqual([...expected, 'LIST /other']);
    expect(state()).toBe('done');
    await client.reply();
    expect(other()).toBe('done');
  });

  // Each of the commands can be the last one that is sent.
  test.each(expected.slice(0, -1))('starts nothing after "%s"', async command => {
    await replyUntil(command);
    service.dispose();
    expect(state()).toBe('pending');
    await client.reply();

    expect(client.commands).toEqual(expected.slice(0, expected.indexOf(command) + 1));
    expect(client.isWaiting()).toBe(false);
    expect(state()).toBe(NOT_ACTIVE);
  });

  test.each(expected.slice(1))('fails when the connection is closed after "%s"', async command => {
    await replyUntil(command);
    remoteFs.end();
    await settle();

    expect(state()).toBe('The connection was closed');
  });

  test('succeeds when the last command is already sent', async () => {
    await replyUntil('RMD /remote/dir');
    service.dispose();
    await client.reply();

    expect(state()).toBe('done');
  });

  test('stops at the first error, and the queue goes on', async () => {
    await replyUntil('DELE /remote/dir/sub/c');
    const other = follow(remoteFs.list('/other'));
    await client.reply(new Error('denied'));

    expect(state()).toBe('denied');
    expect(client.commands.slice(-2)).toEqual(['DELE /remote/dir/sub/c', 'LIST /other']);
    await client.reply();
    expect(other()).toBe('done');
  });

  test('of another service goes on after it is refused', async () => {
    const other = new FileService('/other', '/other', {} as any, createCorePorts());
    await replyUntil('LIST /remote/dir');
    const otherState = follow(removeRemote({ ...createContext('dir'), fileService: other }));
    await settle();
    service.dispose();
    while (client.isWaiting()) {
      await client.reply();
    }

    expect(state()).toBe(NOT_ACTIVE);
    expect(otherState()).toBe('done');
    expect(client.commands).toEqual([...expected.slice(0, 2), ...expected]);
  });
});

describe('FTP: listings of a sync', () => {
  let client;

  beforeEach(() => {
    vol.mkdirSync('/local/empty');
  });

  test('a listing without a result stops the sync', async () => {
    client = createFtpClient({ '/remote': [['empty', 'd']], '/remote/empty': [['old', '-']] });
    const list = client.ftp.list;
    // The library answers nothing when the listing is aborted.
    client.ftp.list = function(fsPath, cb) {
      list.call(this, fsPath, fsPath === '/remote/empty' ? error => cb(error) : cb);
    };
    remoteFs = createFs(FTPFileSystem, client.ftp);
    const state = follow(sync2Remote(createContext('empty', DELETE)));
    await settle();
    await client.reply();
    await client.reply();

    expect(state()).toBe('The listing of /remote/empty is incomplete');
    expect(client.commands).toEqual(['LIST /remote', 'LIST /remote/empty']);
  });

  test('a hidden local file is kept, since FTP may not list it', async () => {
    client = createFtpClient({ '/remote': [['empty', 'd']], '/remote/empty': [] });
    remoteFs = createFs(FTPFileSystem, client.ftp);
    vol.fromJSON({ '/local/empty/.env': 'secret', '/local/empty/gone': 'gone' });
    const state = follow(sync2Local(createContext('empty', DELETE)));
    await settle();
    await client.reply();
    await client.reply();
    await settle();

    expect(state()).toBe('done');
    expect(client.commands).toEqual(['LIST /remote', 'LIST /remote/empty']);
    expect(vol.readFileSync('/local/empty/.env', 'utf8')).toBe('secret');
    expect(vol.existsSync('/local/empty/gone')).toBe(false);
  });
});

describe('FTP: sync plan', () => {
  let client;

  function planFrom(source, target, option = {}) {
    return planSync({
      source,
      target,
      direction: TransferDirection.LOCAL_TO_REMOTE,
      option,
      transferSettings: { perserveTargetMode: false },
      reverseTransferSettings: { perserveTargetMode: false },
      ends: [],
      documents: createCorePorts().documents,
    });
  }

  async function answered<T>(running: Promise<T>): Promise<T> {
    running.catch(() => undefined);
    for (let index = 0; index < 10; index++) {
      await settle();
      await client.answerLists();
    }
    return running;
  }

  test('the hidden files inside a local folder to delete are kept', async () => {
    client = createFtpClient({ '/remote': [['empty', 'd']], '/remote/empty': [] });
    remoteFs = createFs(FTPFileSystem, client.ftp);
    vol.fromJSON({ '/local/empty/old/.env': 'secret', '/local/empty/old/x': 'x' });
    const state = follow(sync2Local(createContext('empty', DELETE)));
    await answered(Promise.resolve());

    expect(state()).toBe('done');
    expect(vol.readFileSync('/local/empty/old/.env', 'utf8')).toBe('secret');
    expect(vol.existsSync('/local/empty/old/x')).toBe(false);
  });

  test('a folder that exists only with another case stops the sync', async () => {
    client = createFtpClient({ '/remote': [['Empty', 'd']], '/remote/Empty': [['a', '-']] });
    remoteFs = createFs(FTPFileSystem, client.ftp);
    const state = follow(sync2Remote(createContext('empty', { syncOption: { ignoreExisting: true } })));
    await answered(Promise.resolve());

    expect(state()).toContain('/remote/empty does not exist, but /remote/Empty does');
    expect(client.commands).toEqual(['LIST /remote']);
  });

  test('a target whose parent is missing gets every folder of the source', async () => {
    client = createFtpClient({ '/remote': [['other', '-']] }, { missing: true });
    remoteFs = createFs(FTPFileSystem, client.ftp);
    vol.fromJSON({ '/local/src/a': 'a', '/local/src/sub/b': 'b' });
    const plan = await answered(
      planFrom(
        { fs: localFs, root: '/local/src', side: 'local' },
        { fs: remoteFs, root: '/remote/new/deep', side: 'remote' }
      )
    );

    expect(plan.createTargetRoot).toBe(true);
    expect(plan.folders.map(folder => folder.fsPath)).toEqual(['/remote/new/deep/sub']);
    expect(plan.transfers.map(transfer => transfer.targetFsPath).sort()).toEqual([
      '/remote/new/deep/a',
      '/remote/new/deep/sub/b',
    ]);
  });

  test('a local link is not uploaded as a file', async () => {
    client = createFtpClient({ '/remote': [['empty', 'd']], '/remote/empty': [] });
    remoteFs = createFs(FTPFileSystem, client.ftp);
    vol.fromJSON({ '/local/empty/real': 'real' });
    vol.symlinkSync('/local/empty/real', '/local/empty/link');
    const plan = await answered(
      planFrom(
        { fs: localFs, root: '/local/empty', side: 'local' },
        { fs: remoteFs, root: '/remote/empty', side: 'remote' }
      )
    );

    expect(plan.unsupported).toEqual(['/local/empty/link']);
    expect(plan.transfers.map(transfer => transfer.srcFsPath)).toEqual(['/local/empty/real']);
  });
});

describe('FTP: names that FTP may not read correctly', () => {
  test('stop a sync that deletes', async () => {
    vol.mkdirSync('/local/empty');
    const client = createFtpClient({ '/remote': [['empty', 'd']], '/remote/empty': [['cafÃ©.txt', '-']] });
    remoteFs = createFs(FTPFileSystem, client.ftp);
    vol.fromJSON({ '/local/empty/café.txt': 'local' });
    const state = follow(sync2Local(createContext('empty', DELETE)));
    for (let index = 0; index < 10; index++) {
      await settle();
      await client.answerLists();
    }

    expect(state()).toContain('printable ASCII');
    expect(vol.readFileSync('/local/empty/café.txt', 'utf8')).toBe('local');
  });

  test('do not stop a sync that keeps extra files', async () => {
    vol.fromJSON({ '/local/empty/café.txt': 'local' });
    const client = createFtpClient({ '/remote': [['empty', 'd']], '/remote/empty': [['cafÃ©.txt', '-']] });
    remoteFs = createFs(FTPFileSystem, client.ftp);
    const running = planSync({
      source: { fs: remoteFs, root: '/remote/empty', side: 'remote' },
      target: { fs: localFs, root: '/local/empty', side: 'local' },
      direction: TransferDirection.REMOTE_TO_LOCAL,
      option: {},
      transferSettings: { perserveTargetMode: false },
      reverseTransferSettings: { perserveTargetMode: false },
      ends: [],
      documents: createCorePorts().documents,
    });
    running.catch(() => undefined);
    for (let index = 0; index < 10; index++) {
      await settle();
      await client.answerLists();
    }

    const plan = await running;
    expect(plan.deletions).toEqual([]);
    expect(plan.transfers.map(transfer => transfer.srcFsPath)).toEqual(['/remote/empty/cafÃ©.txt']);
  });

  test('stop a sync that compares, even without "delete"', async () => {
    vol.mkdirSync('/local/empty');
    const client = createFtpClient({ '/remote': [['empty', 'd']], '/remote/empty': [['cafÃ©.txt', '-']] });
    remoteFs = createFs(FTPFileSystem, client.ftp);
    vol.fromJSON({ '/local/empty/café.txt': 'local' });
    const state = follow(sync2Remote(createContext('empty', { syncOption: { update: true } })));
    for (let index = 0; index < 10; index++) {
      await settle();
      await client.answerLists();
    }

    expect(state()).toContain('printable ASCII');
  });

  test('stop a sync when FTP cannot tell whether its folder exists', async () => {
    vol.fromJSON({ '/local/dépôt/a': 'a' });
    const client = createFtpClient({ '/remote': [['dÃ©pÃ´t', 'd']] });
    remoteFs = createFs(FTPFileSystem, client.ftp);
    const put = jest.spyOn(remoteFs, 'put');
    const state = follow(sync2Remote(createContext('dépôt', { syncOption: { ignoreExisting: true } })));
    for (let index = 0; index < 10; index++) {
      await settle();
      await client.answerLists();
    }

    expect(state()).toContain('FTP cannot tell whether /remote/dépôt exists');
    expect(put).not.toHaveBeenCalled();
  });

  test('stop a sync when a folder next to its own has such a name', async () => {
    vol.fromJSON({ '/local/dir/a': 'a' });
    const client = createFtpClient({ '/remote': [['cafÃ©', 'd']] });
    remoteFs = createFs(FTPFileSystem, client.ftp);
    const state = follow(sync2Remote(createContext('dir')));
    for (let index = 0; index < 10; index++) {
      await settle();
      await client.answerLists();
    }

    expect(state()).toContain('FTP cannot tell whether /remote/dir exists');
  });
});
