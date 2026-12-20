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
import { compareWithRemote, uploadFile, downloadFile } from '../index';
import localFs from '../../../core/localFs';
import TransferTask from '../../../core/transferTask';
import RemoteFs from '../../../../test/helper/localRemoteFs';

const LOCAL = '/local/src/a.js';
const REMOTE = '/remote/src/a.js';
// seconds since the epoch
const T0 = 1700000000;

function createContext(
  option: { ignore?: (fsPath: string) => boolean; remoteTimeOffsetInHours?: number } = {}
) {
  const remoteFs = new RemoteFs(path, {
    clientOption: {} as any,
    remoteTimeOffsetInHours: option.remoteTimeOffsetInHours || 0,
  });
  return {
    target: { localFsPath: LOCAL, remoteFsPath: REMOTE },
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
    config: { concurrency: 1, ignore: option.ignore },
  } as any;
}

function writeFile(fsPath: string, content: string, mtime: number) {
  fs.mkdirSync(path.dirname(fsPath), { recursive: true });
  fs.writeFileSync(fsPath, content);
  fs.utimesSync(fsPath, mtime, mtime);
}

describe('compareWithRemote', () => {
  beforeEach(() => {
    vol.fromJSON({ '/local/keep': '', '/remote/keep': '' }, '/');
  });

  afterEach(() => {
    vol.reset();
  });

  test('reports files with the same modification time and size as the same', async () => {
    writeFile(LOCAL, 'content', T0);
    writeFile(REMOTE, 'content', T0);

    const result = await compareWithRemote(createContext());

    expect(result.state).toBe('same');
    expect(result.local).toMatchObject({ mtime: T0 * 1000, size: 7 });
  });

  test('compares the modification time in seconds', async () => {
    writeFile(LOCAL, 'content', T0 + 0.9);
    writeFile(REMOTE, 'content', T0);

    expect((await compareWithRemote(createContext())).state).toBe('same');
  });

  test('reports a later remote modification as remote-newer', async () => {
    writeFile(LOCAL, 'content', T0);
    writeFile(REMOTE, 'remote change', T0 + 60);

    expect((await compareWithRemote(createContext())).state).toBe('remote-newer');
  });

  test('reports a later local modification as local-newer', async () => {
    writeFile(LOCAL, 'local change', T0 + 60);
    writeFile(REMOTE, 'content', T0);

    const result = await compareWithRemote(createContext());

    expect(result.state).toBe('local-newer');
    expect(result.local).toMatchObject({ mtime: (T0 + 60) * 1000, size: 12 });
  });

  test('never reports the remote copy as newer for the same modification time', async () => {
    writeFile(LOCAL, 'local change', T0);
    writeFile(REMOTE, 'content', T0);

    expect((await compareWithRemote(createContext())).state).toBe('local-newer');
  });

  test('applies the time offset of the remote', async () => {
    writeFile(LOCAL, 'content', T0);
    // A server one hour ahead reports the same instant one hour later.
    writeFile(REMOTE, 'content', T0 + 3600);

    const result = await compareWithRemote(createContext({ remoteTimeOffsetInHours: 1 }));

    expect(result.state).toBe('same');
  });

  test('reports a file that only exists on the remote as local-missing', async () => {
    writeFile(REMOTE, 'content', T0);

    expect(await compareWithRemote(createContext())).toEqual({ state: 'local-missing' });
  });

  test('reports unknown with the error when the remote file can not be inspected', async () => {
    writeFile(LOCAL, 'content', T0);

    const result = await compareWithRemote(createContext());

    expect(result.state).toBe('unknown');
    expect(result.local).toMatchObject({ size: 7 });
    expect(result.error).toMatchObject({ code: 'ENOENT' });
  });

  test('reports unknown when the remote is not reachable', async () => {
    writeFile(LOCAL, 'content', T0);
    const ctx = createContext();
    const error = new Error('connection refused');
    ctx.fileService.getRemoteFileSystem = async () => {
      throw error;
    };

    const result = await compareWithRemote(ctx);

    expect(result.state).toBe('unknown');
    expect(result.error).toBe(error);
  });

  test('does not inspect an ignored file', async () => {
    writeFile(LOCAL, 'content', T0);
    const ctx = createContext({ ignore: fsPath => fsPath === LOCAL });
    ctx.fileService.getRemoteFileSystem = jest.fn();

    expect(await compareWithRemote(ctx)).toEqual({ state: 'ignored' });
    expect(ctx.fileService.getRemoteFileSystem).not.toHaveBeenCalled();
  });

  test('reports the same file after an upload', async () => {
    writeFile(LOCAL, 'local change', T0 + 60);
    writeFile(REMOTE, 'content', T0);
    const ctx = createContext();

    await uploadFile(ctx);

    expect(fs.readFileSync(REMOTE, 'utf8')).toBe('local change');
    expect((await compareWithRemote(ctx)).state).toBe('same');
  });

  test('reports the same file after a download', async () => {
    writeFile(LOCAL, 'content', T0);
    writeFile(REMOTE, 'remote change', T0 + 60);
    const ctx = createContext();

    await downloadFile(ctx);

    expect(fs.readFileSync(LOCAL, 'utf8')).toBe('remote change');
    expect((await compareWithRemote(ctx)).state).toBe('same');
  });
});
