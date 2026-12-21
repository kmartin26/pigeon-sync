jest.mock('fs');

// The shared vscode mock makes every object an instance of `Uri`, so the file
// handler would not accept a handler context.
jest.mock('vscode', () => {
  const shared = jest.requireActual('../../../../__mocks__/vscode.js');
  class Uri {}
  return new Proxy(shared, {
    get: (target, key) => (key === 'Uri' ? Uri : target[key]),
  });
});

jest.mock('../../../host', () => ({
  getOpenTextDocuments: jest.fn(() => []),
  showErrorMessage: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../../logger', () => ({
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

jest.mock('../../../app', () => ({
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

jest.mock('../../../modules/serviceManager', () => ({
  getFileService: jest.fn(),
}));

jest.mock('../../shared', () => ({
  refreshRemoteExplorer: jest.fn(),
}));

import { vol } from 'memfs';
import * as path from 'path';
import { FileService } from '../../../core';
import { createCorePorts } from '../../../modules/corePorts';
import localFs from '../../../core/localFs';
import { TransferIncompleteError } from '../../../helper';
import { requestUpload, reset as resetAutoUpload } from '../../../modules/autoUpload';
import RemoteFs from '../../../../test/helper/localRemoteFs';
import { refreshRemoteExplorer } from '../../shared';
import { uploadFile, uploadFolder, downloadFile, sync2Remote } from '../index';

// The connections of the services: the file system of each test.
const session = { connect: jest.fn(), release: jest.fn(), close: jest.fn() };
const servicePorts = () => ({ ...createCorePorts(), session } as any);

let service: FileService;
let remoteFs: any;
let started: string[];
let errors: (Error | null)[];

beforeEach(() => {
  service = new FileService('/local', '/local', {} as any, servicePorts());
  remoteFs = new RemoteFs(path, { clientOption: {} as any, remoteTimeOffsetInHours: 0 });
  session.connect.mockImplementation(async () => remoteFs);
  started = [];
  errors = [];
  service.beforeTransfer(task => started.push(task.localFsPath));
  service.afterTransfer(error => errors.push(error));
});

afterEach(() => {
  jest.clearAllMocks();
  vol.reset();
  resetAutoUpload();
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

// The state of a promise, without waiting for it.
function follow(running: Promise<unknown>) {
  let state: 'pending' | 'done' | Error = 'pending';
  running.then(
    () => (state = 'done'),
    error => (state = error)
  );
  return () => state;
}

// Stops the next call of `method` until the test releases it.
function hold(fs: any, method: string) {
  const original = fs[method];
  let release!: () => void;
  const released = new Promise<void>(resolve => (release = resolve));
  let isReached = false;
  Object.defineProperty(fs, method, {
    configurable: true,
    writable: true,
    value: async function held(...args) {
      delete fs[method];
      isReached = true;
      await released;
      return original.apply(this, args);
    },
  });
  return { release, isReached: () => isReached };
}

const NOT_TRANSFERRED = (count: number, total: number) =>
  `${count} of ${total} file(s) not transferred`;

describe('the result of a transfer command', () => {
  test('a transfer that succeeds resolves, as before', async () => {
    vol.fromJSON({ '/local/file': 'local file', '/remote/keep': '' }, '/');

    await expect(uploadFile(createContext('file'))).resolves.toBeUndefined();

    expect(vol.readFileSync('/remote/file', 'utf8')).toBe('local file');
    expect(errors).toEqual([null]);
    expect(refreshRemoteExplorer).toHaveBeenCalledTimes(1);
  });

  test('an upload whose remote target cannot be written fails', async () => {
    vol.fromJSON({ '/local/file': 'local file', '/remote/file/keep': 'keep' }, '/');

    const running = uploadFile(createContext('file'));

    await expect(running).rejects.toThrow(TransferIncompleteError);
    await expect(running).rejects.toThrow(NOT_TRANSFERRED(1, 1));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    expect(vol.readFileSync('/remote/file/keep', 'utf8')).toBe('keep');
  });

  test('a download whose local target cannot be written fails', async () => {
    vol.fromJSON({ '/local/file/keep': 'keep', '/remote/file': 'remote file' }, '/');

    await expect(downloadFile(createContext('file'))).rejects.toThrow(NOT_TRANSFERRED(1, 1));
    expect(errors).toHaveLength(1);
    expect(vol.readFileSync('/local/file/keep', 'utf8')).toBe('keep');
  });

  test('a folder with a failed file fails, transfers the other files and refreshes the explorer', async () => {
    vol.fromJSON(
      { '/local/dir/a': 'local a', '/local/dir/b': 'local b', '/remote/dir/b/keep': 'keep' },
      '/'
    );

    await expect(uploadFolder(createContext('dir'))).rejects.toThrow(NOT_TRANSFERRED(1, 2));

    expect(vol.readFileSync('/remote/dir/a', 'utf8')).toBe('local a');
    expect(vol.readFileSync('/remote/dir/b/keep', 'utf8')).toBe('keep');
    expect(refreshRemoteExplorer).toHaveBeenCalledTimes(1);
  });

  test('a sync with a failed file fails, transfers the other files and refreshes the explorer', async () => {
    vol.fromJSON({ '/local/dir/a': 'local a', '/local/dir/b': 'local b', '/remote/dir/keep': 'keep' }, '/');
    const put = remoteFs.put.bind(remoteFs);
    Object.defineProperty(remoteFs, 'put', {
      configurable: true,
      writable: true,
      value: (input, fsPath, option) =>
        fsPath === '/remote/dir/b' ? Promise.reject(new Error('Disk full')) : put(input, fsPath, option),
    });

    const running = sync2Remote(createContext('dir'));

    await expect(running).rejects.toThrow(TransferIncompleteError);
    await expect(running).rejects.toThrow(NOT_TRANSFERRED(1, 2));
    expect(vol.readFileSync('/remote/dir/a', 'utf8')).toBe('local a');
    expect(vol.readFileSync('/remote/dir/keep', 'utf8')).toBe('keep');
    expect(errors.filter(Boolean)).toHaveLength(1);
    expect(refreshRemoteExplorer).toHaveBeenCalledTimes(1);
  });

  test('a cancelled transfer fails, with the files left in the queue', async () => {
    vol.fromJSON({ '/local/dir/a': 'local a', '/local/dir/b': 'local b', '/remote/keep': '' }, '/');
    const held = hold(remoteFs, 'put');
    const state = follow(uploadFolder(createContext('dir')));
    await settle();
    expect(held.isReached()).toBe(true);
    expect(started).toEqual(['/local/dir/a']);

    service.cancelTransferTasks();
    held.release();
    await settle();

    expect(state()).toMatchObject({ message: NOT_TRANSFERRED(2, 2) });
    expect(state()).toBeInstanceOf(TransferIncompleteError);
    expect(started).toEqual(['/local/dir/a']);
    expect(vol.existsSync('/remote/dir/b')).toBe(false);
  });

  test('a transfer cancelled once its content is written fails, though its task ends without error', async () => {
    vol.fromJSON({ '/local/file': 'local file', '/remote/keep': '' }, '/');
    const held = hold(remoteFs, 'close');
    const state = follow(uploadFile(createContext('file')));
    await settle();
    expect(held.isReached()).toBe(true);

    service.cancelTransferTasks();
    held.release();
    await settle();

    expect(errors).toEqual([null]);
    expect(state()).toMatchObject({ message: NOT_TRANSFERRED(1, 1) });
    expect(state()).toBeInstanceOf(TransferIncompleteError);
  });

  test('the files collected after a cancellation are not transferred, and the command fails', async () => {
    vol.fromJSON({ '/local/dir/a': 'local a', '/local/dir/b': 'local b', '/remote/keep': '' }, '/');
    const held = hold(localFs, 'list');
    const state = follow(uploadFolder(createContext('dir')));
    await settle();
    expect(held.isReached()).toBe(true);

    service.cancelTransferTasks();
    held.release();
    await settle();

    expect(state()).toMatchObject({ message: NOT_TRANSFERRED(2, 2) });
    expect(state()).toBeInstanceOf(TransferIncompleteError);
    expect(started).toEqual([]);
    expect(vol.existsSync('/remote/dir/a')).toBe(false);
  });

  describe('permissions of the folder', () => {
    let chmod: { resolve: () => void; reject: (error: Error) => void };

    beforeEach(() => {
      vol.fromJSON({ '/local/dir/file': 'local file', '/remote/dir/file/keep': 'keep' }, '/');
      Object.defineProperty(remoteFs, 'chmod', {
        value: () => new Promise<void>((resolve, reject) => (chmod = { resolve, reject })),
      });
    });

    test('a failed transfer ends once the permissions are set', async () => {
      const state = follow(uploadFile(createContext('dir/file', { dirPerm: 755 })));
      await settle();
      expect(errors).toHaveLength(1);
      expect(state()).toBe('pending');

      chmod.resolve();
      await settle();

      expect(state()).toMatchObject({ message: NOT_TRANSFERRED(1, 1) });
      expect(state()).toBeInstanceOf(TransferIncompleteError);
    });

    test('an error of the permissions, once the connection is closed, comes first', async () => {
      const state = follow(uploadFile(createContext('dir/file', { dirPerm: 755 })));
      await settle();
      expect(errors).toHaveLength(1);

      remoteFs.client.isClosed = true;
      chmod.reject(new Error('No response from server'));
      await settle();

      expect(state()).toEqual(new Error('No response from server'));
    });
  });

  describe('automatic upload', () => {
    // Not a whole second: the version is remembered once it is uploaded.
    const MTIME = 1700000000.5;

    test('a version whose upload failed is uploaded again', async () => {
      vol.fromJSON({ '/local/file': 'local file', '/remote/file/keep': 'keep' }, '/');
      vol.utimesSync('/local/file', MTIME, MTIME);
      const upload = () => uploadFile(createContext('file'));

      await expect(requestUpload('/local/file', upload)).rejects.toThrow(NOT_TRANSFERRED(1, 1));
      vol.rmSync('/remote/file', { recursive: true });
      await requestUpload('/local/file', upload);

      expect(vol.readFileSync('/remote/file', 'utf8')).toBe('local file');
    });

    test('a version that was uploaded is not uploaded again', async () => {
      vol.fromJSON({ '/local/file': 'local file', '/remote/keep': '' }, '/');
      vol.utimesSync('/local/file', MTIME, MTIME);
      const upload = jest.fn(() => uploadFile(createContext('file')));

      await requestUpload('/local/file', upload);
      await requestUpload('/local/file', upload);

      expect(upload).toHaveBeenCalledTimes(1);
    });
  });
});
