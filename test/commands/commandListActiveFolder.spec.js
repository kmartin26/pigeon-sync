jest.mock('vscode', () => ({
  Uri: { file: fsPath => ({ fsPath }) },
}));

jest.mock('../../src/host', () => ({
  showTextDocument: jest.fn(),
}));

jest.mock('../../src/core', () => ({
  FileType: { File: 1, Directory: 2 },
}));

jest.mock('../../src/core/fileName', () => ({
  withSafeNames: (root, entries) => entries,
}));

jest.mock('../../src/logger', () => ({
  __esModule: true,
  default: { warn: jest.fn() },
}));

jest.mock('../../src/fileHandlers', () => ({
  downloadFile: jest.fn(),
  downloadFolder: jest.fn(),
  handleCtxFromUri: jest.fn(),
}));

jest.mock('../../src/commands/abstract/createCommand', () => ({
  checkCommand: command => command,
}));

jest.mock('../../src/commands/shared', () => ({
  getActiveFolder: jest.fn(),
}));

jest.mock('../../src/helper', () => ({
  listFiles: jest.fn(),
  toLocalPath: fsPath => fsPath.replace('/remote', '/local'),
  reportError: jest.fn(),
}));

const { showTextDocument } = require('../../src/host');
const { downloadFile, downloadFolder, handleCtxFromUri } = require('../../src/fileHandlers');
const { getActiveFolder } = require('../../src/commands/shared');
const { listFiles, reportError } = require('../../src/helper');
const command = require('../../src/commands/commandListActiveFolder').default;

describe('List Active Folder', () => {
  beforeEach(() => {
    getActiveFolder.mockReturnValue({ fsPath: '/local/dir' });
    handleCtxFromUri.mockReturnValue({
      config: { remotePath: '/remote' },
      fileService: {
        baseDir: '/local',
        getRemoteFileSystem: async () => ({ list: async () => [] }),
      },
      target: { remoteFsPath: '/remote/dir' },
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  test('downloads the selected file and opens it', async () => {
    listFiles.mockResolvedValue({ fsPath: '/remote/dir/a.txt', type: 1 });
    downloadFile.mockResolvedValue(undefined);

    await command.handleCommand();

    expect(downloadFile).toHaveBeenCalledWith({ fsPath: '/local/dir/a.txt' });
    expect(showTextDocument).toHaveBeenCalledWith({ fsPath: '/local/dir/a.txt' });
    expect(reportError).not.toHaveBeenCalled();
  });

  test('reports a failed download and does not open the file', async () => {
    const error = new Error('1 of 1 file(s) not transferred');
    listFiles.mockResolvedValue({ fsPath: '/remote/dir/a.txt', type: 1 });
    downloadFile.mockRejectedValue(error);

    await expect(command.handleCommand()).resolves.toBeUndefined();

    expect(reportError).toHaveBeenCalledWith(error);
    expect(showTextDocument).not.toHaveBeenCalled();
  });

  test('reports a failed folder download', async () => {
    const error = new Error('1 of 2 file(s) not transferred');
    listFiles.mockResolvedValue({ fsPath: '/remote/dir/sub', type: 2 });
    downloadFolder.mockRejectedValue(error);

    await expect(command.handleCommand()).resolves.toBeUndefined();

    expect(reportError).toHaveBeenCalledWith(error);
    expect(showTextDocument).not.toHaveBeenCalled();
  });
});
