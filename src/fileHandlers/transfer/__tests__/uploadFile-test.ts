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
  getOpenTextDocuments: () => [],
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
  default: { sftpBarItem: { startSpinner: jest.fn(), stopSpinner: jest.fn() } },
}));

jest.mock('../../../modules/serviceManager', () => ({
  getFileService: jest.fn(),
}));

jest.mock('../../shared', () => ({
  refreshRemoteExplorer: jest.fn(),
}));

import { vol } from 'memfs';
import * as fs from 'fs';
import * as path from 'path';
import { uploadFile } from '../index';
import localFs from '../../../core/localFs';
import TransferTask from '../../../core/transferTask';
import RemoteFs from '../../../../test/helper/localRemoteFs';

function createContext(ignore?: (fsPath: string) => boolean) {
  const remoteFs = new RemoteFs(path, { clientOption: {} as any, remoteTimeOffsetInHours: 0 });
  return {
    target: { localFsPath: '/local/src/a.js', remoteFsPath: '/remote/src/a.js' },
    fileService: {
      getRemoteFileSystem: async () => remoteFs,
      getLocalFileSystem: () => localFs,
      getDocumentHost: () => ({ openDocuments: () => [] }),
      createTransferScheduler: (_concurrency, onTaskDone) => {
        const tasks: TransferTask[] = [];
        return {
          add: (task: TransferTask) => tasks.push(task),
          run: () =>
            Promise.all(
              tasks.map(async task => {
                await task.run();
                onTaskDone(null, task);
              })
            ),
        };
      },
    },
    config: { concurrency: 1, ignore },
  } as any;
}

describe('uploadFile', () => {
  beforeEach(() => {
    vol.fromJSON(
      {
        '/local/src/a.js': 'working tree',
        '/tmp/commit/src/a.js': 'committed',
        '/remote/keep': '',
      },
      '/'
    );
  });

  afterEach(() => {
    vol.reset();
  });

  test('uploads the target file by default', async () => {
    await uploadFile(createContext());

    expect(fs.readFileSync('/remote/src/a.js', 'utf8')).toBe('working tree');
  });

  test('uploads another source file to the remote path of the target', async () => {
    await uploadFile(createContext(), { srcFsPath: '/tmp/commit/src/a.js' });

    expect(fs.readFileSync('/remote/src/a.js', 'utf8')).toBe('committed');
    expect(fs.readFileSync('/local/src/a.js', 'utf8')).toBe('working tree');
  });

  test('applies the ignore rules to the target, not to the source file', async () => {
    const ignoreSource = jest.fn((fsPath: string) => fsPath.startsWith('/tmp/'));
    await uploadFile(createContext(ignoreSource), { srcFsPath: '/tmp/commit/src/a.js' });

    expect(ignoreSource).toHaveBeenCalledTimes(1);
    expect(ignoreSource).toHaveBeenCalledWith('/local/src/a.js', 'local');
    expect(fs.readFileSync('/remote/src/a.js', 'utf8')).toBe('committed');
  });

  test('does not upload an ignored target', async () => {
    const ignoreTarget = (fsPath: string) => fsPath === '/local/src/a.js';
    await uploadFile(createContext(ignoreTarget), { srcFsPath: '/tmp/commit/src/a.js' });

    expect(fs.existsSync('/remote/src/a.js')).toBe(false);
  });
});
