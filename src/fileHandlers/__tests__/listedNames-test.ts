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
  diffFiles: jest.fn(),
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
    state: { profile: null },
    fsCache: new Map(),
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

import { vol } from 'memfs';
import * as path from 'path';
import { FileService, FileType } from '../../core';
import { createCorePorts } from '../../modules/corePorts';
import upath from '../../core/upath';
import RemoteFs from '../../../test/helper/localRemoteFs';
import { upload, download } from '../transfer';
import logger from '../../logger';
import { isSafeName, isWindowsName, withSafeNames } from '../../core/fileName';

// The connections of the services: the file system of each test.
const session = { connect: jest.fn(), release: jest.fn(), close: jest.fn() };
const servicePorts = () => ({ ...createCorePorts(), session } as any);

// What the commands that do not apply the ignore setting pass.
const NO_IGNORE = { ignore: null };

let service: FileService;
let remoteFs: RemoteFs;

function createService(config = {}) {
  return new FileService('/local', '/local', {
    host: 'example.com',
    protocol: 'sftp',
    username: 'user',
    remotePath: '/remote',
    remoteTimeOffsetInHours: 0,
    concurrency: 1,
    ...config,
  } as any, servicePorts());
}

beforeEach(() => {
  service = createService();
  // The remote side resolves paths with `upath`, as in production.
  remoteFs = new RemoteFs(upath, { clientOption: {} as any, remoteTimeOffsetInHours: 0 });
  session.connect.mockImplementation(async () => remoteFs);
  vol.fromJSON(
    {
      '/local/dir/local.txt': 'local',
      '/local/outside.txt': 'local outside',
      '/remote/dir/remote.txt': 'remote',
      '/remote/outside.txt': 'remote outside',
    },
    '/'
  );
});

const platform = process.platform;

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  jest.clearAllMocks();
  jest.restoreAllMocks();
  vol.reset();
});

function runOn(platformName: string) {
  Object.defineProperty(process, 'platform', { value: platformName });
}

function createContext(name: string): any {
  return {
    target: {
      localFsPath: path.join('/local', name),
      remoteFsPath: upath.join('/remote', name),
    },
    fileService: service,
    config: service.getConfig(),
  };
}

function read(fsPath: string): string | undefined {
  return vol.existsSync(fsPath) ? vol.readFileSync(fsPath, 'utf8').toString() : undefined;
}

// A listing that also gives an entry under a name that is not a file name.
// memfs cannot hold such a name: the listing adds it, with the path that the
// file systems build from it.
function withEntry(
  list: (dir: string, ...args) => Promise<any[]>,
  resolver,
  name: string,
  more = {}
) {
  return async (dir: string, ...args) => {
    const entries = await list(dir, ...args);
    return [...entries, { ...entries[0], name, fspath: resolver.join(dir, name), ...more }];
  };
}

// The test helper defines `list` as read-only on its prototype.
function listRemoteAlso(name: string, more = {}) {
  const list = remoteFs.list.bind(remoteFs);
  Object.defineProperty(remoteFs, 'list', {
    value: withEntry(list, remoteFs.pathResolver, name, more),
  });
}

describe('a folder transfer', () => {
  test.each(['..', '../outside.txt', 'a/../../outside.txt', '..\\outside.txt'])(
    'refuses to download the folder of an entry named %s',
    async name => {
      listRemoteAlso(name);

      await expect(download(createContext('dir'), NO_IGNORE)).rejects.toThrow(
        `/remote/dir lists an entry named "${name}", which is not a file name`
      );
      expect(read('/local/outside.txt')).toBe('local outside');
      expect(read('/local/dir/remote.txt')).toBeUndefined();
    }
  );

  test('refuses to upload the folder of an entry named with a backslash', async () => {
    // A POSIX name can hold a backslash; `upath` takes it for a separator.
    vol.writeFileSync('/local/dir/..\\outside.txt', 'local backslash');

    await expect(upload(createContext('dir'), NO_IGNORE)).rejects.toThrow(
      '/local/dir lists an entry named "..\\outside.txt", which is not a file name'
    );
    expect(read('/remote/outside.txt')).toBe('remote outside');
    expect(read('/remote/dir/local.txt')).toBeUndefined();
  });

  test('refuses a name that Windows changes before it downloads the folder', async () => {
    runOn('win32');
    vol.writeFileSync('/remote/dir/trailing.', 'remote trailing');

    await expect(download(createContext('dir'), NO_IGNORE)).rejects.toThrow(
      '/remote/dir/trailing. cannot be written on Windows under this name'
    );
    expect(read('/local/dir/remote.txt')).toBeUndefined();
    expect(read('/local/dir/trailing')).toBeUndefined();
  });

  test('downloads the other entries when an entry of an unsupported type has that name', async () => {
    runOn('win32');
    listRemoteAlso('queue.', { type: FileType.Unknown });
    const warn = jest.spyOn(logger, 'warn');

    await download(createContext('dir'), NO_IGNORE);

    expect(read('/local/dir/remote.txt')).toBe('remote');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Unsupported file type'));
  });

  test('downloads the other entries when the ignore setting leaves that name out', async () => {
    runOn('win32');
    service = createService({ ignore: ['trailing.'] });
    vol.writeFileSync('/remote/dir/trailing.', 'remote trailing');

    await download(createContext('dir'));

    expect(read('/local/dir/remote.txt')).toBe('remote');
  });

  test('downloads and uploads ordinary names as before', async () => {
    const names = ['with space.txt', 'trailing.', 'a.b.c', 'été.txt', 'aux.txt'];
    names.forEach(name => vol.writeFileSync(`/remote/dir/${name}`, name));

    await download(createContext('dir'), NO_IGNORE);
    names.forEach(name => expect(read(`/local/dir/${name}`)).toBe(name));

    await upload(createContext('dir'), NO_IGNORE);
    expect(read('/remote/dir/local.txt')).toBe('local');
  });
});

describe('the names of a listing', () => {
  test('a file name is one entry of its folder', () => {
    ['a', '.a', 'a.', '...', 'a b', 'é'].forEach(name => expect(isSafeName(name)).toBe(true));
    ['', '.', '..', 'a/b', 'a\\b', 'a\0b'].forEach(name => expect(isSafeName(name)).toBe(false));
  });

  test('Windows keeps a name', () => {
    expect(isWindowsName('a.txt')).toBe(true);
    ['a.', 'a ', 'a:b', 'CON', 'nul.txt', 'a?b'].forEach(name =>
      expect(isWindowsName(name)).toBe(false)
    );
  });

  test('the explorer and the lists leave out the other names, with a warning', () => {
    const warn = jest.spyOn(logger, 'warn');
    const entries = [{ name: 'a.txt' }, { name: '..' }, { name: '../b' }, { name: 'c' }];

    expect(withSafeNames('/remote/dir', entries, logger)).toEqual([{ name: 'a.txt' }, { name: 'c' }]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1][0]).toContain('/remote/dir lists an entry named "../b"');
  });
});
