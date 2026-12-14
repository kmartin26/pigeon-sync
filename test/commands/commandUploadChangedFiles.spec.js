jest.mock('../../src/commands/abstract/createCommand', () => ({
  checkCommand: command => command,
}));

jest.mock('../../src/modules/git', () => ({
  getGitService: jest.fn(),
  // Values of the `Status` const enum in git.d.ts.
  Status: {
    INDEX_MODIFIED: 0,
    INDEX_ADDED: 1,
    INDEX_DELETED: 2,
    INDEX_RENAMED: 3,
    MODIFIED: 5,
    DELETED: 6,
    UNTRACKED: 7,
  },
}));

// One service for the files under /proj, another under /other.
const mockServices = { proj: { name: 'proj' }, other: { name: 'other' } };
jest.mock('../../src/modules/serviceManager', () => ({
  getFileService: jest.fn(target =>
    target.fsPath.startsWith('/proj/') ? mockServices.proj : target.fsPath.startsWith('/other/') ? mockServices.other : undefined
  ),
}));

jest.mock('../../src/fileHandlers', () => ({
  uploadFile: jest.fn(),
  renameRemote: jest.fn(),
  removeRemote: jest.fn(),
}));

jest.mock('../../src/helper', () => ({
  simplifyPath: fsPath => fsPath,
}));

jest.mock('../../src/logger', () => ({
  __esModule: true,
  default: { log: jest.fn(), error: jest.fn() },
}));

jest.mock('../../src/app', () => ({
  __esModule: true,
  default: { sftpBarItem: { updateStatus: jest.fn() } },
}));

jest.mock('../../src/ui/statusBarItem', () => ({
  __esModule: true,
  default: { Status: { error: 'error' } },
}));

const { getGitService, Status } = require('../../src/modules/git');
const { uploadFile, renameRemote, removeRemote } = require('../../src/fileHandlers');
const logger = require('../../src/logger').default;
const app = require('../../src/app').default;
const command = require('../../src/commands/commandUploadChangedFiles').default;

const uri = fsPath => ({ fsPath });
// As the Git extension gives it: `uri` is the new name.
const renamed = (from, to) => ({
  status: Status.INDEX_RENAMED,
  originalUri: uri(from),
  renameUri: uri(to),
  uri: uri(to),
});

function setChanges(indexChanges, workingTreeChanges = []) {
  getGitService.mockReturnValue({
    repositories: [{ rootUri: uri('/proj'), state: { indexChanges, workingTreeChanges } }],
  });
}

function loggedLines() {
  return logger.log.mock.calls.map(([line]) => line);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Upload Changed Files', () => {
  beforeEach(() => {
    getGitService.mockReturnValue({
      repositories: [
        {
          rootUri: uri('/proj'),
          state: {
            indexChanges: [renamed('/proj/old.js', '/proj/new.js')],
            workingTreeChanges: [
              { status: Status.MODIFIED, uri: uri('/proj/a.js') },
              { status: Status.UNTRACKED, uri: uri('/proj/b.js') },
              { status: Status.DELETED, uri: uri('/proj/c.js') },
            ],
          },
        },
      ],
    });
    renameRemote.mockResolvedValue(undefined);
    removeRemote.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  test('waits for the uploads before writing the result', async () => {
    const upload = deferred();
    uploadFile.mockReturnValue(upload.promise);

    let done = false;
    const run = command.handleCommand().then(() => {
      done = true;
    });
    await new Promise(resolve => setImmediate(resolve));

    expect(uploadFile).toHaveBeenCalledTimes(2);
    expect(done).toBe(false);
    expect(logger.log).not.toHaveBeenCalled();

    upload.resolve();
    await run;

    expect(removeRemote).toHaveBeenCalledWith(uri('/proj/c.js'));
    expect(logger.log).toHaveBeenCalledWith('------ Upload Changed Files Result ------');
  });

  test('renames on the remote from the old name to the new name', async () => {
    uploadFile.mockResolvedValue(undefined);

    await command.handleCommand();

    expect(renameRemote).toHaveBeenCalledTimes(1);
    expect(renameRemote).toHaveBeenCalledWith(uri('/proj/new.js'), { originPath: '/proj/old.js' });
  });

  test('renames before the uploads and the deletions, one rename after the other', async () => {
    setChanges(
      [renamed('/proj/r1', '/proj/n1'), renamed('/proj/r2', '/proj/n2')],
      [
        { status: Status.MODIFIED, uri: uri('/proj/n1') },
        { status: Status.UNTRACKED, uri: uri('/proj/r2') },
        { status: Status.DELETED, uri: uri('/proj/c.js') },
      ]
    );
    const events = [];
    const first = deferred();
    renameRemote.mockImplementation(target => {
      events.push(`rename ${target.fsPath}`);
      return target.fsPath === '/proj/n1' ? first.promise : Promise.resolve();
    });
    uploadFile.mockImplementation(target => {
      events.push(`upload ${target.fsPath}`);
      return Promise.resolve();
    });
    removeRemote.mockImplementation(target => {
      events.push(`delete ${target.fsPath}`);
      return Promise.resolve();
    });

    const run = command.handleCommand();
    await new Promise(resolve => setImmediate(resolve));
    expect(events).toEqual(['rename /proj/n1']);

    first.resolve();
    await run;
    expect(events).toEqual([
      'rename /proj/n1',
      'rename /proj/n2',
      'upload /proj/r2',
      'upload /proj/n1',
      'delete /proj/c.js',
    ]);
  });

  test('does not upload nor delete the names of a rename that failed', async () => {
    setChanges(
      [renamed('/proj/old.js', '/proj/new.js')],
      [
        { status: Status.MODIFIED, uri: uri('/proj/new.js') },
        { status: Status.UNTRACKED, uri: uri('/proj/old.js') },
        { status: Status.MODIFIED, uri: uri('/proj/a.js') },
        { status: Status.DELETED, uri: uri('/proj/c.js') },
      ]
    );
    const error = new Error('/upload/new.js already exists on the remote: it is not replaced');
    renameRemote.mockRejectedValue(error);
    uploadFile.mockResolvedValue(undefined);

    await command.handleCommand();

    expect(uploadFile.mock.calls.map(([target]) => target.fsPath)).toEqual(['/proj/a.js']);
    expect(removeRemote).toHaveBeenCalledWith(uri('/proj/c.js'));
    expect(logger.error).toHaveBeenCalledWith(error, 'rename /proj/old.js');
    expect(loggedLines()).toEqual([
      '',
      '------ Upload Changed Files Result ------',
      'UPLOAD:',
      '/proj/a.js',
      '',
      'DELETED:',
      '/proj/c.js',
      '',
      'FAILED:',
      'rename /proj/old.js\nupload /proj/old.js skipped: rename failed\nupload /proj/new.js skipped: rename failed',
      '',
    ]);
  });

  test('does not delete the new name of a rename that failed', async () => {
    setChanges(
      [renamed('/proj/old.js', '/proj/new.js')],
      [
        { status: Status.DELETED, uri: uri('/proj/new.js') },
        { status: Status.DELETED, uri: uri('/proj/c.js') },
      ]
    );
    renameRemote.mockRejectedValue(new Error('/upload/old.js does not exist on the remote'));

    await command.handleCommand();

    expect(removeRemote.mock.calls.map(([target]) => target.fsPath)).toEqual(['/proj/c.js']);
    expect(loggedLines()).toContain('rename /proj/old.js\ndelete /proj/new.js skipped: rename failed');
  });

  test('tells when the outcome of a rename is unknown', async () => {
    setChanges([renamed('/proj/old.js', '/proj/new.js')], [{ status: Status.MODIFIED, uri: uri('/proj/new.js') }]);
    renameRemote.mockRejectedValue(
      Object.assign(new Error('/upload/old.js may have been renamed'), { isOutcomeUnknown: true })
    );

    await command.handleCommand();

    expect(uploadFile).not.toHaveBeenCalled();
    expect(loggedLines()).toContain(
      'rename /proj/old.js (outcome unknown: check the remote)\nupload /proj/new.js skipped: rename failed'
    );
  });

  test('a later rename is not blocked by a rename that failed', async () => {
    setChanges([renamed('/proj/a', '/proj/b'), renamed('/proj/b', '/proj/c')]);
    renameRemote.mockImplementation(target =>
      target.fsPath === '/proj/b' ? Promise.reject(new Error('/upload/b already exists')) : Promise.resolve()
    );

    await command.handleCommand();

    expect(renameRemote.mock.calls.map(([target, option]) => [option.originPath, target.fsPath])).toEqual([
      ['/proj/a', '/proj/b'],
      ['/proj/b', '/proj/c'],
    ]);
    expect(loggedLines()).toContain('/proj/b ➞ /proj/c');
    expect(loggedLines()).toContain('rename /proj/a');
  });

  test('fails a rename whose names do not have the same configuration', async () => {
    setChanges([
      renamed('/proj/a.js', '/other/a.js'),
      renamed('/elsewhere/b.js', '/proj/b.js'),
      { ...renamed('/proj/d.js', '/proj/e.js'), renameUri: undefined },
      renamed('/elsewhere/f.js', '/elsewhere/g.js'),
    ]);

    await command.handleCommand();

    expect(renameRemote).not.toHaveBeenCalled();
    const failed = loggedLines()[loggedLines().indexOf('FAILED:') + 1];
    expect(failed).toBe('rename /proj/a.js\nrename /elsewhere/b.js\nrename /proj/d.js');
    expect(logger.error).toHaveBeenCalledWith(
      new Error('/proj/a.js and /other/a.js do not have the same configuration: the file is not renamed on the remote'),
      'rename /proj/a.js'
    );
  });

  test('logs a failed transfer and continues', async () => {
    const error = new Error('Permission denied');
    uploadFile.mockImplementation(target =>
      target.fsPath === '/proj/a.js' ? Promise.reject(error) : Promise.resolve()
    );
    removeRemote.mockRejectedValue(error);

    await expect(command.handleCommand()).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(error, 'upload /proj/a.js');
    expect(logger.error).toHaveBeenCalledWith(error, 'delete /proj/c.js');
    expect(app.sftpBarItem.updateStatus).toHaveBeenCalledWith('error');
    expect(renameRemote).toHaveBeenCalled();
  });

  test('lists the failed changes apart from the transferred ones', async () => {
    const error = new Error('Permission denied');
    uploadFile.mockImplementation(target =>
      target.fsPath === '/proj/a.js' ? Promise.reject(error) : Promise.resolve()
    );
    removeRemote.mockRejectedValue(error);

    await command.handleCommand();

    const logged = logger.log.mock.calls.map(([line]) => line);
    expect(logged).toEqual([
      '',
      '------ Upload Changed Files Result ------',
      'CREATE:',
      '/proj/b.js',
      '',
      'RENAMED:',
      '/proj/old.js ➞ /proj/new.js',
      '',
      'FAILED:',
      'upload /proj/a.js\ndelete /proj/c.js',
      '',
    ]);
  });
});
