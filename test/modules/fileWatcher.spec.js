const fs = require('fs');

const mockWatchers = [];

jest.mock('vscode', () => {
  const { EventEmitter } = require('events');
  const createEvent = (emitter, name) => listener => {
    emitter.on(name, listener);
    return { dispose: () => emitter.off(name, listener) };
  };
  return {
    RelativePattern: class RelativePattern {
      constructor(base, pattern) {
        this.base = base;
        this.pattern = pattern;
      }
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: '/workspace' } }],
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
    },
    window: {
      createOutputChannel: () => ({ appendLine: jest.fn(), show: jest.fn() }),
    },
  };
});

jest.mock('../../src/modules/serviceManager', () => ({
  getFileService: jest.fn(),
  getRunningTransformTasks: jest.fn(),
}));

jest.mock('../../src/fileHandlers', () => ({
  upload: jest.fn(),
  removeRemote: jest.fn(),
}));

jest.mock('../../src/app', () => ({
  __esModule: true,
  default: { sftpBarItem: { updateStatus: jest.fn() } },
}));

jest.mock('../../src/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn() },
}));

const serviceManager = require('../../src/modules/serviceManager');
const { upload, removeRemote } = require('../../src/fileHandlers');
const { TransferDirection } = require('../../src/core');
const autoUpload = require('../../src/modules/autoUpload');
const watcherService = require('../../src/modules/fileWatcher').default;

const BASE = '/workspace';
const FILE = '/workspace/src/a.js';
// The watcher creates a URI object for each event.
const fileUri = () => ({ scheme: 'file', fsPath: FILE });

describe('fileWatcher', () => {
  let watcher;
  let stat;

  beforeEach(() => {
    jest.useFakeTimers();
    mockWatchers.length = 0;
    serviceManager.getFileService.mockReturnValue({});
    serviceManager.getRunningTransformTasks.mockReturnValue([]);
    upload.mockResolvedValue(undefined);
    removeRemote.mockResolvedValue(undefined);
    stat = jest
      .spyOn(fs.promises, 'stat')
      .mockResolvedValue({ isFile: () => true, mtimeMs: 1500.5, size: 10 });
    watcherService.create(BASE, { files: '**/*', autoUpload: true, autoDelete: true });
    watcher = mockWatchers[mockWatchers.length - 1];
  });

  afterEach(async () => {
    // run the pending debounced calls, so that no test leaks into the next one
    await settle();
    watcherService.dispose(BASE);
    autoUpload.reset();
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  async function flush() {
    await new Promise(resolve => jest.requireActual('timers').setImmediate(resolve));
  }

  async function settle() {
    await flush();
    jest.runAllTimers();
    await flush();
  }

  test('watches the configured files of the context', () => {
    expect(watcher.pattern.base).toBe(BASE);
    expect(watcher.pattern.pattern).toBe('**/*');
  });

  test('uploads a changed file', async () => {
    const uri = fileUri();
    watcher.fire('change', uri);
    await settle();

    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledWith(uri);
  });

  test('uploads once for several events of the same file version', async () => {
    watcher.fire('create', fileUri());
    watcher.fire('change', fileUri());
    watcher.fire('change', fileUri());
    await settle();

    expect(upload).toHaveBeenCalledTimes(1);
  });

  test('uploads again when the file changes again', async () => {
    watcher.fire('change', fileUri());
    await settle();
    stat.mockResolvedValue({ isFile: () => true, mtimeMs: 2500.5, size: 12 });
    watcher.fire('change', fileUri());
    await settle();

    expect(upload).toHaveBeenCalledTimes(2);
  });

  test('uploads once for a file that two nested contexts watch', async () => {
    watcherService.create('/workspace/src', { files: '**/*', autoUpload: true });
    const nested = mockWatchers[mockWatchers.length - 1];

    watcher.fire('change', fileUri());
    nested.fire('change', fileUri());
    await settle();
    watcherService.dispose('/workspace/src');

    expect(upload).toHaveBeenCalledTimes(1);
  });

  test('does not upload a file that is being downloaded', async () => {
    serviceManager.getRunningTransformTasks.mockReturnValue([
      { transferType: TransferDirection.REMOTE_TO_LOCAL, localFsPath: FILE },
    ]);
    watcher.fire('change', fileUri());
    await settle();

    expect(upload).not.toHaveBeenCalled();
  });

  test('does not upload back a file that a download has just written', async () => {
    jest.spyOn(fs, 'statSync').mockReturnValue({ mtimeMs: 1500.5, size: 10 });
    autoUpload.noteDownloaded(FILE);
    watcher.fire('change', fileUri());
    await settle();

    expect(upload).not.toHaveBeenCalled();
  });

  test('ignores a file without a service', async () => {
    serviceManager.getFileService.mockReturnValue(undefined);
    watcher.fire('change', fileUri());
    await settle();

    expect(upload).not.toHaveBeenCalled();
  });

  test('ignores a resource that is not a local file', async () => {
    watcher.fire('change', { scheme: 'git', fsPath: FILE });
    await settle();

    expect(upload).not.toHaveBeenCalled();
  });

  test('deletes the remote file when a watched file is deleted', async () => {
    const uri = fileUri();
    watcher.fire('delete', uri);
    await settle();

    expect(removeRemote).toHaveBeenCalledTimes(1);
    expect(removeRemote).toHaveBeenCalledWith(uri);
    expect(upload).not.toHaveBeenCalled();
  });

  test('does not listen without autoUpload and autoDelete', () => {
    const created = mockWatchers.length;
    watcherService.create('/other', { files: '**/*', autoUpload: false, autoDelete: false });

    expect(mockWatchers.length).toBe(created);
  });

  test('disposes the watcher of a context', () => {
    watcherService.dispose(BASE);

    expect(watcher.dispose).toHaveBeenCalled();
  });
});
