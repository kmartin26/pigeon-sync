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

import * as fs from 'fs';
import { vol } from 'memfs';
import * as path from 'path';
import { FileService } from '../../core';
import { createCorePorts } from '../../modules/corePorts';
import upath from '../../core/upath';
import RemoteFs from '../../../test/helper/localRemoteFs';
import { diffFiles } from '../../host';
import { upload, uploadFile, download, downloadFile, sync2Remote, sync2Local } from '../transfer';
import { diff } from '../diff';

// The connections of the services: the file system of each test.
const session = { connect: jest.fn(), release: jest.fn(), close: jest.fn() };
const servicePorts = () => ({ ...createCorePorts(), session } as any);

const CONFIG_FILE = '.vscode/sftp.json';
const REFUSED = 'a config file can contain credentials';
// What the commands that do not apply the ignore setting pass.
const NO_IGNORE = { ignore: null };

let service: FileService;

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
  const remoteFs = new RemoteFs(path, { clientOption: {} as any, remoteTimeOffsetInHours: 0 });
  session.connect.mockImplementation(async () => remoteFs);
  vol.fromJSON(
    {
      '/local/.vscode/sftp.json': 'local config',
      '/local/.vscode/settings.json': 'local settings',
      '/local/index.html': 'local index',
      '/remote/.vscode/sftp.json': 'remote config',
      '/remote/.vscode/settings.json': 'remote settings',
      '/remote/page.html': 'remote page',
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

// The other names of the config file depend on the local file system.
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

// The paths that `context` and `remotePath` give to both ends.
function createMappedContext(localFsPath: string, remoteFsPath: string): any {
  return {
    target: { localFsPath, remoteFsPath },
    fileService: service,
    config: service.getConfig(),
  };
}

function read(fsPath: string): string | undefined {
  return vol.existsSync(fsPath) ? vol.readFileSync(fsPath, 'utf8').toString() : undefined;
}

describe('commands that do not apply the ignore setting', () => {
  test('refuse to upload the config file', async () => {
    await expect(uploadFile(createContext(CONFIG_FILE), NO_IGNORE)).rejects.toThrow(REFUSED);
    await expect(upload(createContext(CONFIG_FILE), NO_IGNORE)).rejects.toThrow(REFUSED);

    expect(read('/remote/.vscode/sftp.json')).toBe('remote config');
  });

  test('refuse to download the config file', async () => {
    await expect(downloadFile(createContext(CONFIG_FILE), NO_IGNORE)).rejects.toThrow(REFUSED);
    await expect(download(createContext(CONFIG_FILE), NO_IGNORE)).rejects.toThrow(REFUSED);

    expect(read('/local/.vscode/sftp.json')).toBe('local config');
  });

  test('refuse the config file under another case on macOS', async () => {
    runOn('darwin');
    await expect(uploadFile(createContext('.VSCode/SFTP.json'), NO_IGNORE)).rejects.toThrow(
      REFUSED
    );
  });

  test('upload the other files of a folder, not the config file', async () => {
    await upload(createContext(''), NO_IGNORE);

    expect(read('/remote/index.html')).toBe('local index');
    expect(read('/remote/.vscode/settings.json')).toBe('local settings');
    expect(read('/remote/.vscode/sftp.json')).toBe('remote config');
  });

  test('download the other files of a folder, not the config file', async () => {
    await download(createContext(''), NO_IGNORE);

    expect(read('/local/page.html')).toBe('remote page');
    expect(read('/local/.vscode/settings.json')).toBe('remote settings');
    expect(read('/local/.vscode/sftp.json')).toBe('local config');
  });

  test('do not download a remote file that Windows would take for the config file', async () => {
    runOn('win32');
    vol.rmSync('/remote/.vscode/sftp.json');
    vol.mkdirSync('/remote/.VSCODE');
    vol.writeFileSync('/remote/.VSCODE/SFTP.JSON', 'upper case');
    vol.writeFileSync('/remote/.vscode/sftp.json.', 'trailing dot');
    vol.writeFileSync('/remote/.vscode/sftp.json ', 'trailing space');
    vol.writeFileSync('/remote/.vscode/sftp.json::$DATA', 'data stream');

    await download(createContext(''), NO_IGNORE);

    expect(read('/local/.vscode/settings.json')).toBe('remote settings');
    expect(vol.readdirSync('/local/.vscode').sort()).toEqual(['settings.json', 'sftp.json']);
    expect(read('/local/.VSCODE/SFTP.JSON')).toBeUndefined();
    expect(read('/local/.vscode/sftp.json')).toBe('local config');
  });

  test('transfer the files that only look like the config file on Linux', async () => {
    runOn('linux');
    vol.mkdirSync('/remote/.VSCODE');
    vol.writeFileSync('/remote/.VSCODE/SFTP.JSON', 'upper case');
    vol.writeFileSync('/remote/.vscode/sftp.json:notes', 'notes');

    await download(createContext(''), NO_IGNORE);

    expect(read('/local/.VSCODE/SFTP.JSON')).toBe('upper case');
    expect(read('/local/.vscode/sftp.json:notes')).toBe('notes');
    expect(read('/local/.vscode/sftp.json')).toBe('local config');
  });

  test('do not transfer the config file of another workspace folder inside the folder', async () => {
    vol.mkdirSync('/local/app/.vscode', { recursive: true });
    vol.writeFileSync('/local/app/.vscode/sftp.json', 'app config');
    vol.writeFileSync('/local/app/main.js', 'app main');
    vol.mkdirSync('/remote/app/.vscode', { recursive: true });
    vol.writeFileSync('/remote/app/.vscode/sftp.json', 'remote app config');

    await upload(createContext(''), NO_IGNORE);
    expect(read('/remote/app/main.js')).toBe('app main');
    expect(read('/remote/app/.vscode/sftp.json')).toBe('remote app config');

    vol.writeFileSync('/local/app/.vscode/sftp.json', 'app config');
    await download(createContext(''), NO_IGNORE);
    expect(read('/local/app/.vscode/sftp.json')).toBe('app config');
  });

  test('refuse to upload the config file under the name of another file', async () => {
    await expect(
      uploadFile(createContext('index.html'), { srcFsPath: '/local/.vscode/sftp.json' })
    ).rejects.toThrow(REFUSED);

    expect(read('/remote/index.html')).toBeUndefined();
  });

  test('refuse to compare the config file with its remote copy', async () => {
    await expect(diff(createContext(CONFIG_FILE))).rejects.toThrow(REFUSED);

    expect(diffFiles).not.toHaveBeenCalled();
  });

  test('keep the config file when the ignore setting tries to include it again', async () => {
    service = createService({ ignore: ['*.html', '!.vscode/sftp.json'] });

    await upload(createContext(''), NO_IGNORE);
    await uploadFile(createContext('index.html'));

    expect(read('/remote/index.html')).toBe('local index');
    expect(read('/remote/.vscode/sftp.json')).toBe('remote config');
    await expect(uploadFile(createContext(CONFIG_FILE))).resolves.toBeUndefined();
    expect(read('/remote/.vscode/sftp.json')).toBe('remote config');
  });
});

describe('commands that apply the ignore setting', () => {
  test('skip the config file without an error', async () => {
    await expect(uploadFile(createContext(CONFIG_FILE))).resolves.toBeUndefined();
    await expect(downloadFile(createContext(CONFIG_FILE))).resolves.toBeUndefined();

    expect(read('/remote/.vscode/sftp.json')).toBe('remote config');
    expect(read('/local/.vscode/sftp.json')).toBe('local config');
  });

  test('a sync to the server does not upload it', async () => {
    service = createService({ syncOption: { delete: true } });
    vol.rmSync('/remote/.vscode/sftp.json');

    await sync2Remote(createContext(''));

    expect(read('/remote/index.html')).toBe('local index');
    expect(read('/remote/page.html')).toBeUndefined();
    expect(read('/remote/.vscode/sftp.json')).toBeUndefined();
  });

  test('a sync to the server does not delete it', async () => {
    service = createService({ syncOption: { delete: true } });
    vol.rmSync('/local/.vscode/sftp.json');

    await sync2Remote(createContext(''));

    expect(read('/remote/index.html')).toBe('local index');
    expect(read('/remote/.vscode/sftp.json')).toBe('remote config');
  });

  test('a sync to the local folder does not delete it', async () => {
    service = createService({ syncOption: { delete: true } });
    vol.rmSync('/remote/.vscode/sftp.json');

    await sync2Local(createContext(''));

    expect(read('/local/page.html')).toBe('remote page');
    expect(read('/local/index.html')).toBeUndefined();
    expect(read('/local/.vscode/sftp.json')).toBe('local config');
  });

  test('a sync to the local folder does not download it', async () => {
    service = createService({ syncOption: { delete: true } });
    vol.rmSync('/local/.vscode/sftp.json');

    await sync2Local(createContext(''));

    expect(read('/local/page.html')).toBe('remote page');
    expect(read('/local/.vscode/sftp.json')).toBeUndefined();
  });
});

describe('the paths of both ends', () => {
  beforeEach(() => {
    vol.mkdirSync('/local/conf');
    vol.writeFileSync('/local/conf/sftp.json', 'ordinary local');
    vol.writeFileSync('/local/conf/other.txt', 'local other');
    vol.mkdirSync('/remote/conf');
    vol.writeFileSync('/remote/conf/sftp.json', 'ordinary remote');
    vol.writeFileSync('/remote/conf/other.txt', 'remote other');
  });

  test('a file is not downloaded over the local config file', async () => {
    const ctx = () => createMappedContext('/local/.vscode/sftp.json', '/remote/conf/sftp.json');

    await expect(downloadFile(ctx(), NO_IGNORE)).rejects.toThrow(REFUSED);
    await expect(downloadFile(ctx())).resolves.toBeUndefined();
    expect(read('/local/.vscode/sftp.json')).toBe('local config');
  });

  test('a file is not uploaded over a remote config file', async () => {
    const ctx = () => createMappedContext('/local/conf/sftp.json', '/remote/.vscode/sftp.json');

    await expect(uploadFile(ctx(), NO_IGNORE)).rejects.toThrow(REFUSED);
    await expect(uploadFile(ctx())).resolves.toBeUndefined();
    expect(read('/remote/.vscode/sftp.json')).toBe('remote config');
  });

  test('a folder download does not write the local config file', async () => {
    await download(createMappedContext('/local/.vscode', '/remote/conf'), NO_IGNORE);

    expect(read('/local/.vscode/other.txt')).toBe('remote other');
    expect(read('/local/.vscode/sftp.json')).toBe('local config');
  });

  test('a folder upload does not write a remote config file', async () => {
    await upload(createMappedContext('/local/conf', '/remote/.vscode'), NO_IGNORE);

    expect(read('/remote/.vscode/other.txt')).toBe('local other');
    expect(read('/remote/.vscode/sftp.json')).toBe('remote config');
  });

  test('a sync to the local folder neither creates nor deletes the local config file', async () => {
    service = createService({ syncOption: { delete: true } });

    await sync2Local(createMappedContext('/local/.vscode', '/remote/conf'));
    expect(read('/local/.vscode/other.txt')).toBe('remote other');
    expect(read('/local/.vscode/sftp.json')).toBe('local config');

    vol.rmSync('/local/.vscode/sftp.json');
    await sync2Local(createMappedContext('/local/.vscode', '/remote/conf'));
    expect(read('/local/.vscode/sftp.json')).toBeUndefined();
  });

  test('a sync to the server neither replaces nor deletes a remote config file', async () => {
    service = createService({ syncOption: { delete: true } });

    await sync2Remote(createMappedContext('/local/conf', '/remote/.vscode'));
    expect(read('/remote/.vscode/other.txt')).toBe('local other');
    expect(read('/remote/.vscode/sftp.json')).toBe('remote config');

    vol.rmSync('/local/conf/sftp.json');
    await sync2Remote(createMappedContext('/local/conf', '/remote/.vscode'));
    expect(read('/remote/.vscode/sftp.json')).toBe('remote config');
  });

  describe('a folder named like the config file', () => {
    beforeEach(() => {
      vol.mkdirSync('/remote/dirs/sftp.json', { recursive: true });
      vol.writeFileSync('/remote/dirs/sftp.json/inner.txt', 'remote inner');
      vol.writeFileSync('/remote/dirs/other.txt', 'remote other');
      vol.mkdirSync('/local/dirs/sftp.json', { recursive: true });
      vol.writeFileSync('/local/dirs/sftp.json/inner.txt', 'local inner');
      vol.writeFileSync('/local/dirs/other.txt', 'local other');
    });

    test('is not downloaded over the local config file', async () => {
      await download(createMappedContext('/local/.vscode', '/remote/dirs'), NO_IGNORE);

      expect(read('/local/.vscode/other.txt')).toBe('remote other');
      expect(read('/local/.vscode/sftp.json')).toBe('local config');
    });

    test('does not create a folder at the path of the local config file', async () => {
      vol.rmSync('/local/.vscode/sftp.json');

      await download(createMappedContext('/local/.vscode', '/remote/dirs'), NO_IGNORE);

      expect(read('/local/.vscode/other.txt')).toBe('remote other');
      expect(vol.existsSync('/local/.vscode/sftp.json')).toBe(false);
    });

    test('is not uploaded over a remote config file', async () => {
      await upload(createMappedContext('/local/dirs', '/remote/.vscode'), NO_IGNORE);

      expect(read('/remote/.vscode/other.txt')).toBe('local other');
      expect(read('/remote/.vscode/sftp.json')).toBe('remote config');
    });
  });

  test('an ordinary sftp.json file is still transferred', async () => {
    await uploadFile(createMappedContext('/local/conf/sftp.json', '/remote/conf/sftp.json'), NO_IGNORE);
    expect(read('/remote/conf/sftp.json')).toBe('ordinary local');

    await download(createMappedContext('/local/conf', '/remote/conf'), NO_IGNORE);
    expect(read('/local/conf/sftp.json')).toBe('ordinary local');
  });
});

describe('the real local path', () => {
  test('a folder link to .vscode does not expose the config file', async () => {
    vol.symlinkSync('/local/.vscode', '/local/settings');

    await expect(uploadFile(createContext('settings/sftp.json'), NO_IGNORE)).rejects.toThrow(
      REFUSED
    );
    await expect(upload(createContext('settings/sftp.json'), NO_IGNORE)).rejects.toThrow(REFUSED);
    expect(read('/remote/settings/sftp.json')).toBeUndefined();
  });

  test('a download does not write through a local folder link', async () => {
    vol.symlinkSync('/local/.vscode', '/local/x');
    vol.mkdirSync('/remote/x');
    vol.writeFileSync('/remote/x/sftp.json', 'remote x');
    vol.writeFileSync('/remote/x/new.txt', 'remote new');

    await download(createContext('x'), NO_IGNORE);
    await expect(downloadFile(createContext('x/sftp.json'), NO_IGNORE)).rejects.toThrow(REFUSED);

    expect(read('/local/.vscode/new.txt')).toBe('remote new');
    expect(read('/local/.vscode/sftp.json')).toBe('local config');
  });

  test('a download does not create the config file through a link to it', async () => {
    vol.rmSync('/local/.vscode/sftp.json');
    vol.symlinkSync('/local/.vscode/sftp.json', '/local/alias.json');
    vol.writeFileSync('/remote/alias.json', 'remote alias');

    await expect(downloadFile(createContext('alias.json'), NO_IGNORE)).rejects.toThrow(REFUSED);
    expect(read('/local/.vscode/sftp.json')).toBeUndefined();
  });

  test('a sync of a local folder link to .vscode leaves the config file alone', async () => {
    service = createService({ syncOption: { delete: true } });
    vol.symlinkSync('/local/.vscode', '/local/settings');
    vol.mkdirSync('/remote/settings');
    vol.writeFileSync('/remote/settings/sftp.json', 'remote settings config');

    await sync2Remote(createContext('settings'));
    expect(read('/remote/settings/sftp.json')).toBe('remote settings config');
    expect(read('/remote/settings/settings.json')).toBe('local settings');

    vol.rmSync('/remote/settings/sftp.json');
    await sync2Local(createContext('settings'));
    expect(read('/local/.vscode/sftp.json')).toBe('local config');
  });

  // On Windows, `..` is removed before any link is followed.
  const posixTest = process.platform === 'win32' ? test.skip : test;

  posixTest('a link to a path with `..` resolves it after the link before it', async () => {
    // memfs removes a `..` before it follows the links; the file systems
    // resolve the components in order: `pivot/..` is `/local/.vscode`.
    const realpath = fs.realpath.native;
    jest.spyOn(fs.realpath, 'native').mockImplementation(((fsPath, callback) =>
      realpath(String(fsPath).replace('/local/pivot/..', '/local/.vscode'), callback)) as any);
    vol.rmSync('/local/.vscode/sftp.json');
    vol.mkdirSync('/local/.vscode/sub');
    vol.symlinkSync('/local/.vscode/sub', '/local/pivot');
    vol.symlinkSync('pivot/../sftp.json', '/local/alias.json');
    vol.writeFileSync('/remote/alias.json', 'remote alias');

    await expect(downloadFile(createContext('alias.json'), NO_IGNORE)).rejects.toThrow(REFUSED);
    expect(read('/local/.vscode/sftp.json')).toBeUndefined();
  });

  describe('a sync of a local root that links to a path with `..`', () => {
    // `settings` links to `pivot/..` and `pivot` to `.vscode/sub`: the file
    // systems open `settings` as `.vscode`. memfs removes the `..` first, so
    // it opens `settings` as `/local`; the resolution of the file systems is
    // emulated, which makes `settings/sftp.json` the config file.
    beforeEach(() => {
      const realpath = fs.realpath.native;
      jest.spyOn(fs.realpath, 'native').mockImplementation(((fsPath, callback) =>
        realpath(
          String(fsPath).replace(/^\/local\/settings(?=\/|$)/, '/local/.vscode'),
          callback
        )) as any);
      service = createService();
      vol.mkdirSync('/local/.vscode/sub');
      vol.symlinkSync('/local/.vscode/sub', '/local/pivot');
      vol.symlinkSync('pivot/..', '/local/settings');
      vol.writeFileSync('/local/sftp.json', 'local through link');
      vol.mkdirSync('/remote/settings');
      vol.writeFileSync('/remote/settings/sftp.json', 'remote settings config');
      vol.writeFileSync('/remote/settings/new.txt', 'remote new');
    });

    posixTest('does not upload over the remote file', async () => {
      await sync2Remote(createContext('settings'));

      expect(read('/remote/settings/index.html')).toBe('local index');
      expect(read('/remote/settings/sftp.json')).toBe('remote settings config');
    });

    posixTest('does not download over the local file', async () => {
      await sync2Local(createContext('settings'));

      expect(read('/local/new.txt')).toBe('remote new');
      expect(read('/local/sftp.json')).toBe('local through link');
    });
  });

  test('a link that cannot be read stops the command', async () => {
    const error = Object.assign(new Error('i/o error'), { code: 'EIO' });
    jest.spyOn(fs, 'readlink').mockImplementation(((_, callback) => callback(error)) as any);

    await expect(downloadFile(createContext('page.html'), NO_IGNORE)).rejects.toThrow(
      "Can't check whether /local/page.html is a config file: i/o error"
    );
    expect(read('/local/page.html')).toBeUndefined();
  });

  // The platform is simulated: Windows uses `fs.realpath`, the others its
  // native variant.
  test.each(['linux', 'darwin', 'win32'])(
    'a path that cannot be resolved stops the command on %s',
    async platformName => {
      runOn(platformName);
      const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });
      const spy =
        platformName === 'win32' ? jest.spyOn(fs, 'realpath') : jest.spyOn(fs.realpath, 'native');
      spy.mockImplementation(((_, callback) => callback(error)) as any);

      await expect(uploadFile(createContext('index.html'), NO_IGNORE)).rejects.toThrow(
        "Can't check whether /local/index.html is a config file: permission denied"
      );
      expect(read('/remote/index.html')).toBeUndefined();
    }
  );
});
