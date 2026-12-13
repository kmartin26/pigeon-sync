const path = require('path');
const fs = require('fs');

const WORKSPACE = path.join(path.sep, 'workspace');
const CONFIG_FILE = path.join(WORKSPACE, '.vscode', 'sftp.json');

const mockWatchers = [];
let mockSaveListener;
let mockOpenListener;
const mockOpenDisposable = { dispose: jest.fn() };
const mockShowInformationMessage = jest.fn();
const mockShowErrorMessage = jest.fn(() => Promise.resolve());

jest.mock('vscode', () => {
  const { EventEmitter } = require('events');
  const mockPath = require('path');
  const workspace = mockPath.join(mockPath.sep, 'workspace');
  const createEvent = (emitter, name) => listener => {
    emitter.on(name, listener);
    return { dispose: () => emitter.off(name, listener) };
  };
  return {
    Uri: { file: fsPath => ({ scheme: 'file', fsPath }) },
    workspace: {
      getWorkspaceFolder: uri =>
        uri.fsPath.startsWith(workspace + mockPath.sep) ? { uri: { fsPath: workspace } } : undefined,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      createFileSystemWatcher: jest.fn(pattern => {
        const emitter = new EventEmitter();
        const watcher = {
          pattern,
          fire: (name, uri) => emitter.emit(name, uri),
          onDidCreate: createEvent(emitter, 'create'),
          onDidChange: createEvent(emitter, 'change'),
          onDidDelete: createEvent(emitter, 'delete'),
          dispose: jest.fn(() => emitter.removeAllListeners()),
        };
        mockWatchers.push(watcher);
        return watcher;
      }),
      onDidOpenTextDocument: jest.fn(listener => {
        mockOpenListener = listener;
        return mockOpenDisposable;
      }),
      onDidSaveTextDocument: jest.fn(listener => {
        mockSaveListener = listener;
        return { dispose: jest.fn() };
      }),
    },
    window: {
      createOutputChannel: () => ({ appendLine: jest.fn(), show: jest.fn() }),
      showInformationMessage: mockShowInformationMessage,
      showErrorMessage: mockShowErrorMessage,
    },
  };
});

jest.mock('../../src/modules/serviceManager', () => ({
  createFileService: jest.fn(),
  getFileService: jest.fn(),
  findAllFileService: jest.fn(),
  disposeFileService: jest.fn(),
  getRunningTransformTasks: jest.fn(() => []),
}));

jest.mock('../../src/modules/config', () => ({
  readConfigsFromFile: jest.fn(),
}));

jest.mock('../../src/fileHandlers', () => ({
  downloadFile: jest.fn(),
  uploadFile: jest.fn(),
  compareWithRemote: jest.fn(),
}));

jest.mock('../../src/app', () => ({
  __esModule: true,
  default: {
    remoteExplorer: { refresh: jest.fn() },
    fsCache: { has: () => false, delete: jest.fn() },
    sftpBarItem: { updateStatus: jest.fn() },
  },
}));

jest.mock('../../src/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn() },
}));

const serviceManager = require('../../src/modules/serviceManager');
const { readConfigsFromFile } = require('../../src/modules/config');
const { downloadFile, uploadFile, compareWithRemote } = require('../../src/fileHandlers');
const app = require('../../src/app').default;
const logger = require('../../src/logger').default;
const { TransferDirection } = require('../../src/core');
const autoUpload = require('../../src/modules/autoUpload');
const fileActivityMonitor = require('../../src/modules/fileActivityMonitor').default;

const configUri = { scheme: 'file', fsPath: CONFIG_FILE };
const FILE = path.join(WORKSPACE, 'src', 'a.js');
const fileUri = { scheme: 'file', fsPath: FILE };

// let the chain of awaits in a handler finish
async function flush() {
  const { setImmediate } = jest.requireActual('timers');
  for (let i = 0; i < 10; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}
const oldService = { workspace: WORKSPACE };
const newConfig = { name: 'new' };

describe('fileActivityMonitor config reload', () => {
  let watcher;

  beforeEach(() => {
    jest.useFakeTimers();
    mockWatchers.length = 0;
    serviceManager.findAllFileService.mockImplementation(filter =>
      [oldService].filter(filter)
    );
    readConfigsFromFile.mockResolvedValue([newConfig]);
    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    fileActivityMonitor.init();
    watcher = mockWatchers[mockWatchers.length - 1];
  });

  afterEach(() => {
    fileActivityMonitor.destory();
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  async function settle() {
    jest.runAllTimers();
    // let the async reload finish
    await new Promise(resolve => jest.requireActual('timers').setImmediate(resolve));
  }

  test('watches the config file with a forward slash glob', () => {
    expect(watcher.pattern).toBe('**/.vscode/sftp.json');
  });

  test('reloads the config when the file changes outside the editor', async () => {
    watcher.fire('change', configUri);
    await settle();

    expect(serviceManager.disposeFileService.mock.calls[0][0]).toBe(oldService);
    expect(readConfigsFromFile).toHaveBeenCalledWith(CONFIG_FILE);
    expect(serviceManager.createFileService).toHaveBeenCalledWith(newConfig, WORKSPACE);
  });

  test('reports a config that is not valid JSON without its content', async () => {
    const { readConfigsFromFile: read } = jest.requireActual('../../src/modules/config');
    jest
      .spyOn(require('fs-extra'), 'readFile')
      .mockResolvedValue('{"host": "example.com", "password": watcher-fake-secret}');
    readConfigsFromFile.mockImplementation(read);

    watcher.fire('change', configUri);
    await settle();

    const shown = mockShowErrorMessage.mock.calls.map(call => call[0]).join('\n');
    const logged = logger.error.mock.calls.map(call => call.join(' ')).join('\n');
    expect(shown).toBe(`${CONFIG_FILE} is not valid JSON.`);
    expect(logged).toContain(`${CONFIG_FILE} is not valid JSON.`);
    [shown, logged].forEach(text => {
      expect(text).not.toContain('watcher-fake-secret');
      expect(text).not.toContain('password');
    });
    expect(serviceManager.createFileService).not.toHaveBeenCalled();
  });

  test('reloads the config when the file is created', async () => {
    watcher.fire('create', configUri);
    await settle();

    expect(serviceManager.createFileService).toHaveBeenCalledWith(newConfig, WORKSPACE);
  });

  test('reloads once for a save in the editor and its watcher event', async () => {
    mockSaveListener({ uri: configUri });
    watcher.fire('change', configUri);
    await settle();

    expect(readConfigsFromFile).toHaveBeenCalledTimes(1);
    expect(serviceManager.createFileService).toHaveBeenCalledTimes(1);
  });

  test('disposes the services when the file is deleted', async () => {
    fs.existsSync.mockReturnValue(false);
    watcher.fire('delete', configUri);
    await settle();

    expect(serviceManager.disposeFileService.mock.calls[0][0]).toBe(oldService);
    expect(readConfigsFromFile).not.toHaveBeenCalled();
    expect(serviceManager.createFileService).not.toHaveBeenCalled();
  });

  test('ignores a config file outside the root of the workspace folder', async () => {
    watcher.fire('change', {
      scheme: 'file',
      fsPath: path.join(WORKSPACE, 'nested', '.vscode', 'sftp.json'),
    });
    await settle();

    expect(serviceManager.disposeFileService).not.toHaveBeenCalled();
    expect(readConfigsFromFile).not.toHaveBeenCalled();
  });

  test('cancels a pending reload when the monitor is destroyed', async () => {
    watcher.fire('change', configUri);
    fileActivityMonitor.destory();
    await settle();

    expect(readConfigsFromFile).not.toHaveBeenCalled();
    expect(watcher.dispose).toHaveBeenCalled();
  });
});

describe('fileActivityMonitor download on open', () => {
  const CONFIRM_DOWNLOAD = 'Do you want SFTP to download this file?';
  const CONFIRM_OVERWRITE = 'a.js is newer than the remote copy. Download and overwrite it?';
  let config;
  let localStat;
  let localLstat;

  const accept = async (message, confirm) => confirm;
  const decline = async (message, confirm, cancel) => cancel;
  const createDoc = overrides => ({ uri: fileUri, isDirty: false, ...overrides });
  const uploadTask = { transferType: TransferDirection.LOCAL_TO_REMOTE, localFsPath: FILE };

  async function open(doc = createDoc()) {
    mockOpenListener(doc);
    await flush();
  }

  beforeEach(() => {
    config = { downloadOnOpen: true };
    localStat = { mtime: Date.now() - 60 * 1000, size: 5 };
    localLstat = jest.fn(async () => localStat);
    serviceManager.getFileService.mockReturnValue({
      getConfig: () => config,
      getLocalFileSystem: () => ({ lstat: localLstat }),
    });
    serviceManager.getRunningTransformTasks.mockReturnValue([]);
    compareWithRemote.mockImplementation(async () => ({ state: 'remote-newer', local: localStat }));
    downloadFile.mockResolvedValue(undefined);
    mockShowInformationMessage.mockResolvedValue(undefined);
    fileActivityMonitor.init();
  });

  afterEach(() => {
    fileActivityMonitor.destory();
    serviceManager.getFileService.mockReset();
    compareWithRemote.mockReset();
    downloadFile.mockReset();
    mockShowInformationMessage.mockReset();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  test('does nothing when the option is disabled', async () => {
    config.downloadOnOpen = false;
    await open();

    expect(compareWithRemote).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
  });

  test('downloads a newer remote copy without asking', async () => {
    await open();

    expect(compareWithRemote).toHaveBeenCalledWith(fileUri);
    expect(downloadFile).toHaveBeenCalledWith(fileUri);
    expect(mockShowInformationMessage).not.toHaveBeenCalled();
  });

  test('downloads a file that is missing locally', async () => {
    localLstat.mockRejectedValue(new Error('ENOENT'));
    compareWithRemote.mockResolvedValue({ state: 'local-missing' });
    await open();

    expect(downloadFile).toHaveBeenCalledWith(fileUri);
  });

  test.each(['same', 'ignored'])('does not download when the file is %s', async state => {
    config.downloadOnOpen = 'confirm';
    compareWithRemote.mockResolvedValue({ state, local: localStat });
    await open();

    expect(downloadFile).not.toHaveBeenCalled();
    expect(mockShowInformationMessage).not.toHaveBeenCalled();
  });

  test.each([true, 'confirm'])(
    'keeps a newer local file unless the user overwrites it (downloadOnOpen: %s)',
    async option => {
      config.downloadOnOpen = option;
      compareWithRemote.mockResolvedValue({ state: 'local-newer', local: localStat });

      await open();
      expect(mockShowInformationMessage).toHaveBeenCalledTimes(1);
      expect(mockShowInformationMessage.mock.calls[0]).toEqual([
        CONFIRM_OVERWRITE,
        { title: 'Overwrite' },
        { title: 'Keep local' },
      ]);
      expect(downloadFile).not.toHaveBeenCalled();

      mockShowInformationMessage.mockImplementation(decline);
      await open();
      expect(downloadFile).not.toHaveBeenCalled();

      mockShowInformationMessage.mockImplementation(accept);
      await open();
      expect(downloadFile).toHaveBeenCalledTimes(1);
    }
  );

  test('asks before downloading a newer remote copy with "confirm"', async () => {
    config.downloadOnOpen = 'confirm';

    mockShowInformationMessage.mockImplementation(decline);
    await open();
    expect(mockShowInformationMessage.mock.calls[0][0]).toBe(CONFIRM_DOWNLOAD);
    expect(downloadFile).not.toHaveBeenCalled();

    mockShowInformationMessage.mockImplementation(accept);
    await open();
    expect(downloadFile).toHaveBeenCalledTimes(1);
  });

  test('keeps a local file that was modified a moment ago', async () => {
    localStat = { mtime: Date.now() - 2 * 1000, size: 5 };
    await open();

    expect(compareWithRemote).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
  });

  test('keeps a document with unsaved changes', async () => {
    await open(createDoc({ isDirty: true }));

    expect(compareWithRemote).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
  });

  test('keeps a file whose upload is running', async () => {
    serviceManager.getRunningTransformTasks.mockReturnValue([uploadTask]);
    await open();

    expect(compareWithRemote).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
  });

  test('downloads a file while another file is uploaded', async () => {
    serviceManager.getRunningTransformTasks.mockReturnValue([
      { ...uploadTask, localFsPath: path.join(WORKSPACE, 'src', 'b.js') },
      { transferType: TransferDirection.REMOTE_TO_LOCAL, localFsPath: FILE },
    ]);
    await open();

    expect(downloadFile).toHaveBeenCalledWith(fileUri);
  });

  test('keeps a file whose automatic upload is waiting for the connection', async () => {
    jest
      .spyOn(fs.promises, 'stat')
      .mockResolvedValue({ isFile: () => true, mtimeMs: 1500.5, size: 5 });
    let finishUpload;
    const upload = autoUpload.requestUpload(
      FILE,
      () => new Promise(resolve => (finishUpload = resolve))
    );
    await open();

    expect(compareWithRemote).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();

    finishUpload();
    await upload;
  });

  test('keeps a file whose upload starts while the remote copy is checked', async () => {
    compareWithRemote.mockImplementation(async () => {
      serviceManager.getRunningTransformTasks.mockReturnValue([uploadTask]);
      return { state: 'remote-newer', local: localStat };
    });
    await open();

    expect(downloadFile).not.toHaveBeenCalled();
  });

  test('keeps a file that changes while the user is asked', async () => {
    config.downloadOnOpen = 'confirm';
    const compared = localStat;
    compareWithRemote.mockResolvedValue({ state: 'remote-newer', local: compared });
    mockShowInformationMessage.mockImplementation(async (message, confirm) => {
      localStat = { mtime: compared.mtime + 30 * 1000, size: 9 };
      return confirm;
    });
    await open();

    expect(downloadFile).not.toHaveBeenCalled();
  });

  test('keeps a file that is created while the remote copy is checked', async () => {
    localLstat.mockRejectedValueOnce(new Error('ENOENT'));
    compareWithRemote.mockResolvedValue({ state: 'local-missing' });
    await open();

    expect(downloadFile).not.toHaveBeenCalled();
  });

  test('keeps a document that gets unsaved changes while the user is asked', async () => {
    const doc = createDoc();
    compareWithRemote.mockResolvedValue({ state: 'local-newer', local: localStat });
    mockShowInformationMessage.mockImplementation(async (message, confirm) => {
      doc.isDirty = true;
      return confirm;
    });
    await open(doc);

    expect(downloadFile).not.toHaveBeenCalled();
  });

  test('does not download when the remote copy can not be inspected', async () => {
    const error = new Error('No such file');
    compareWithRemote.mockResolvedValue({ state: 'unknown', local: localStat, error });
    await open();

    expect(downloadFile).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(error, `download ${FILE}`);
    expect(app.sftpBarItem.updateStatus).toHaveBeenCalled();
  });

  test('reports a failed download', async () => {
    const error = new Error('connection lost');
    downloadFile.mockRejectedValue(error);
    await open();

    expect(logger.error).toHaveBeenCalledWith(error, `download ${FILE}`);
    expect(app.sftpBarItem.updateStatus).toHaveBeenCalled();
  });

  test('reports a configuration that can not be read', async () => {
    const error = new Error('Unknown Profile');
    serviceManager.getFileService.mockReturnValue({
      getConfig: () => {
        throw error;
      },
    });
    await open();

    expect(logger.error).toHaveBeenCalledWith(error, `download ${FILE}`);
    expect(downloadFile).not.toHaveBeenCalled();
  });

  test('ignores documents that are not local files of the workspace', async () => {
    await open(createDoc({ uri: { scheme: 'git', fsPath: FILE } }));
    await open(createDoc({ uri: { scheme: 'file', fsPath: path.join(path.sep, 'other', 'a.js') } }));

    expect(compareWithRemote).not.toHaveBeenCalled();
  });

  test('stops listening when the monitor is destroyed', () => {
    fileActivityMonitor.destory();

    expect(mockOpenDisposable.dispose).toHaveBeenCalled();
  });
});

describe('fileActivityMonitor upload on save', () => {
  let config;
  let stat;

  async function save() {
    mockSaveListener({ uri: fileUri });
    await flush();
  }

  beforeEach(() => {
    config = { uploadOnSave: true };
    serviceManager.getFileService.mockReturnValue({ getConfig: () => config });
    uploadFile.mockResolvedValue(undefined);
    jest.spyOn(fs.realpathSync, 'native').mockImplementation(fsPath => fsPath);
    stat = jest
      .spyOn(fs.promises, 'stat')
      .mockResolvedValue({ isFile: () => true, mtimeMs: 1500.5, size: 5 });
    fileActivityMonitor.init();
  });

  afterEach(() => {
    fileActivityMonitor.destory();
    serviceManager.getFileService.mockReset();
    uploadFile.mockReset();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  test('uploads a saved file', async () => {
    await save();

    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(uploadFile).toHaveBeenCalledWith({ scheme: 'file', fsPath: FILE });
  });

  test('uploads the real path of a saved file', async () => {
    const realPath = path.join(path.sep, 'private', 'workspace', 'src', 'a.js');
    fs.realpathSync.native.mockReturnValue(realPath);
    await save();

    expect(uploadFile).toHaveBeenCalledWith({ scheme: 'file', fsPath: realPath });
  });

  test('does not upload when the option is disabled', async () => {
    config.uploadOnSave = false;
    await save();

    expect(uploadFile).not.toHaveBeenCalled();
  });

  test('uploads once for a save in the editor and its watcher event', async () => {
    const watcherUpload = jest.fn().mockResolvedValue(undefined);

    mockSaveListener({ uri: fileUri });
    await autoUpload.requestUpload(FILE, watcherUpload);
    await flush();
    await autoUpload.requestUpload(FILE, watcherUpload);

    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(watcherUpload).not.toHaveBeenCalled();
  });

  test('uploads each save of a file that changes', async () => {
    await save();
    stat.mockResolvedValue({ isFile: () => true, mtimeMs: 2500.5, size: 6 });
    await save();

    expect(uploadFile).toHaveBeenCalledTimes(2);
  });

  test('reports a failed upload', async () => {
    const error = new Error('connection lost');
    uploadFile.mockRejectedValue(error);
    await save();

    expect(logger.error).toHaveBeenCalledWith(error, `upload ${FILE}`);
    expect(app.sftpBarItem.updateStatus).toHaveBeenCalled();
  });
});
