jest.mock('fs');
jest.mock('child_process', () => ({ execFile: jest.fn() }));

jest.mock('vscode', () => ({
  Uri: { file: fsPath => ({ fsPath }) },
  window: {
    showQuickPick: jest.fn(),
    showWarningMessage: jest.fn(),
    showInformationMessage: jest.fn(),
    showErrorMessage: jest.fn(),
  },
}));

jest.mock('../../src/commands/abstract/createCommand', () => ({
  checkCommand: command => command,
}));

jest.mock('../../src/modules/git', () => ({
  getGitService: jest.fn(),
}));

jest.mock('../../src/modules/serviceManager', () => ({
  getFileService: jest.fn(),
}));

jest.mock('../../src/fileHandlers', () => ({
  uploadFile: jest.fn(),
  removeRemote: jest.fn(),
}));

jest.mock('../../src/helper', () => ({
  simplifyPath: fsPath => fsPath,
  reportError: jest.fn(),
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

const fs = require('fs');
const os = require('os');
const path = require('path');
const { vol } = require('memfs');
const vscode = require('vscode');
const { execFile } = require('child_process');
const { getGitService } = require('../../src/modules/git');
const { getFileService } = require('../../src/modules/serviceManager');
const { uploadFile, removeRemote } = require('../../src/fileHandlers');
const { reportError } = require('../../src/helper');
const logger = require('../../src/logger').default;
const app = require('../../src/app').default;
const command = require('../../src/commands/commandUploadCommitFiles').default;

const ROOT = path.resolve('/proj');
const HASH = 'a'.repeat(40);
const PARENT = 'b'.repeat(40);
const OTHER_PARENT = 'c'.repeat(40);
const ZERO = '0'.repeat(40);
const BLOB = 'd'.repeat(40);

const inRoot = file => path.join(ROOT, file);
const logRecord = (hash, subject, parents) =>
  [hash, hash.slice(0, 7), subject, 'Ada', '2 days ago', parents.join(' ')].join('\x1f') + '\x1e\n';
const rawRecord = (oldMode, newMode, status, file) =>
  `:${oldMode} ${newMode} ${oldMode === '000000' ? ZERO : BLOB} ${
    newMode === '000000' ? ZERO : BLOB
  } ${status}\0${file}\0`;

// State of the fake git repository, reset before each test.
let repo;
// Content of each source file at the time `uploadFile` was called.
let uploaded;

function fakeGit(gitPath, args, options, callback) {
  repo.calls.push(args);
  const [subcommand] = args;
  let stdout;
  if (subcommand === 'log') {
    stdout = repo.log;
  } else if (subcommand === 'rev-parse') {
    stdout = `${repo.current}\n`;
  } else if (subcommand === 'for-each-ref') {
    stdout = repo.refs;
  } else if (subcommand === 'diff-tree') {
    stdout = repo.changes;
  } else if (subcommand === 'cat-file') {
    const file = args[2].slice(HASH.length + 1);
    if (!(file in repo.files)) {
      callback(new Error('Command failed'), Buffer.from(''), Buffer.from(`fatal: path '${file}'`));
      return;
    }
    stdout = repo.files[file];
  }
  callback(null, Buffer.from(stdout), Buffer.from(''));
}

const gitCall = subcommand => repo.calls.find(args => args[0] === subcommand);
const tmpEntries = () => fs.readdirSync(os.tmpdir());
const uploadedTargets = () => uploadFile.mock.calls.map(([target]) => target.fsPath).sort();

describe('Upload Commit Files', () => {
  beforeEach(() => {
    vol.mkdirSync(os.tmpdir(), { recursive: true });
    uploaded = {};
    repo = {
      calls: [],
      current: 'main',
      refs: '',
      log: logRecord(HASH, 'Fix the header', [PARENT]),
      changes:
        rawRecord('100644', '100644', 'M', 'src/a.js') + rawRecord('000000', '100644', 'A', 'b.js'),
      files: { 'src/a.js': 'committed a', 'b.js': 'committed b' },
    };
    execFile.mockImplementation(fakeGit);
    getGitService.mockReturnValue({
      git: { path: 'git' },
      repositories: [{ rootUri: { fsPath: ROOT } }],
    });
    getFileService.mockReturnValue({});
    uploadFile.mockImplementation(async (target, option) => {
      uploaded[target.fsPath] = fs.readFileSync(option.srcFsPath, 'utf8');
    });
    removeRemote.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.clearAllMocks();
    vol.reset();
  });

  test('uploads the added and modified files with their committed content', async () => {
    await command.handleCommand(HASH);

    expect(gitCall('log')).toEqual(['log', '-1', expect.stringMatching(/^--format=/), HASH, '--']);
    expect(gitCall('diff-tree')).toEqual([
      'diff-tree',
      '-r',
      '--no-commit-id',
      '--raw',
      '-z',
      '--no-renames',
      '--root',
      HASH,
    ]);
    expect(gitCall('cat-file')).toEqual(['cat-file', '--filters', `${HASH}:src/a.js`]);
    expect(uploaded).toEqual({
      [inRoot('src/a.js')]: 'committed a',
      [inRoot('b.js')]: 'committed b',
    });
    expect(removeRemote).not.toHaveBeenCalled();
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    expect(tmpEntries()).toEqual([]);
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      'Commit aaaaaaa: 2 file(s) uploaded, 0 deleted.'
    );
    expect(logger.log).toHaveBeenCalledWith(
      '------ Upload Commit Files Result (aaaaaaa Fix the header) ------'
    );
  });

  test('reads the source files outside of the repository', async () => {
    await command.handleCommand(HASH);

    uploadFile.mock.calls.forEach(([, option]) => {
      expect(option.srcFsPath.startsWith(os.tmpdir())).toBe(true);
      expect(option.srcFsPath.startsWith(ROOT + path.sep)).toBe(false);
    });
  });

  test('keeps the executable bit of a committed file', async () => {
    repo.changes = rawRecord('100644', '100755', 'M', 'run.sh');
    repo.files = { 'run.sh': '#!/bin/sh' };
    let mode;
    uploadFile.mockImplementation(async (target, option) => {
      mode = fs.statSync(option.srcFsPath).mode & 0o777;
    });

    await command.handleCommand(HASH);

    expect(mode).toBe(0o755);
  });

  test('compares a merge commit with its first parent', async () => {
    repo.log = logRecord(HASH, 'Merge branch', [PARENT, OTHER_PARENT]);

    await command.handleCommand(HASH);

    expect(gitCall('diff-tree').slice(-2)).toEqual([PARENT, HASH]);
  });

  test('lets the user pick a branch, then a commit', async () => {
    repo.refs = [
      ['refs/heads/main', 'main', '2 days ago', 'Fix the header'],
      ['refs/heads/release', 'release', '3 weeks ago', 'Release 1.0'],
      ['refs/remotes/origin/HEAD', 'origin/HEAD', '2 days ago', 'Fix the header'],
    ]
      .map(fields => fields.join('\x1f'))
      .join('\n');
    vscode.window.showQuickPick
      .mockImplementationOnce(async picks => picks.find(pick => pick.ref === 'release'))
      .mockImplementationOnce(async picks => picks[0]);

    await command.handleCommand();

    const [branchPicks] = vscode.window.showQuickPick.mock.calls[0];
    expect(branchPicks.map(pick => pick.ref)).toEqual(['HEAD', 'release']);
    expect(branchPicks[0].description).toBe('current');
    expect(gitCall('log').slice(-2)).toEqual(['release', '--']);
    const [commitPicks] = vscode.window.showQuickPick.mock.calls[1];
    expect(commitPicks[0]).toMatchObject({ label: 'Fix the header', description: 'aaaaaaa' });
    expect(uploadedTargets()).toEqual([inRoot('b.js'), inRoot('src/a.js')]);
  });

  test('skips the branch pick when the repository has one branch', async () => {
    repo.refs = ['refs/heads/main', 'main', '2 days ago', 'Fix the header'].join('\x1f');
    vscode.window.showQuickPick.mockImplementationOnce(async picks => picks[0]);

    await command.handleCommand();

    expect(vscode.window.showQuickPick).toHaveBeenCalledTimes(1);
    expect(gitCall('log').slice(-2)).toEqual(['HEAD', '--']);
    expect(uploadFile).toHaveBeenCalledTimes(2);
  });

  test('does nothing when the user cancels a pick', async () => {
    repo.refs = [
      ['refs/heads/main', 'main', '2 days ago', 'Fix the header'],
      ['refs/heads/release', 'release', '3 weeks ago', 'Release 1.0'],
    ]
      .map(fields => fields.join('\x1f'))
      .join('\n');

    vscode.window.showQuickPick.mockResolvedValueOnce(undefined);
    await command.handleCommand();
    expect(gitCall('log')).toBeUndefined();

    vscode.window.showQuickPick
      .mockImplementationOnce(async picks => picks[0])
      .mockResolvedValueOnce(undefined);
    await command.handleCommand();

    expect(gitCall('diff-tree')).toBeUndefined();
    expect(uploadFile).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });

  describe('with a commit that deletes files', () => {
    beforeEach(() => {
      repo.changes += rawRecord('100644', '000000', 'D', 'old.js');
    });

    test('asks before deleting on the remote', async () => {
      vscode.window.showWarningMessage.mockResolvedValue('Delete on remote');

      await command.handleCommand(HASH);

      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        'Commit aaaaaaa deletes 1 file(s). Delete them on the remote too?',
        { modal: true, detail: 'old.js' },
        'Delete on remote',
        'Skip deletions'
      );
      expect(uploadFile).toHaveBeenCalledTimes(2);
      expect(removeRemote).toHaveBeenCalledTimes(1);
      expect(removeRemote).toHaveBeenCalledWith({ fsPath: inRoot('old.js') });
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        'Commit aaaaaaa: 2 file(s) uploaded, 1 deleted.'
      );
    });

    test('uploads without deleting when the user skips the deletions', async () => {
      vscode.window.showWarningMessage.mockResolvedValue('Skip deletions');

      await command.handleCommand(HASH);

      expect(uploadFile).toHaveBeenCalledTimes(2);
      expect(removeRemote).not.toHaveBeenCalled();
      expect(logger.log).toHaveBeenCalledWith(`${inRoot('old.js')} (deletion skipped)`);
    });

    test('transfers nothing when the user closes the dialog', async () => {
      vscode.window.showWarningMessage.mockResolvedValue(undefined);

      await command.handleCommand(HASH);

      expect(uploadFile).not.toHaveBeenCalled();
      expect(removeRemote).not.toHaveBeenCalled();
      expect(tmpEntries()).toEqual([]);
    });
  });

  test('skips files outside of the SFTP contexts, symbolic links and submodules', async () => {
    repo.changes =
      rawRecord('100644', '100644', 'M', 'src/a.js') +
      rawRecord('100644', '100644', 'M', 'outside.js') +
      rawRecord('000000', '120000', 'A', 'link') +
      rawRecord('120000', '000000', 'D', 'old-link') +
      rawRecord('160000', '160000', 'M', 'vendor/lib') +
      rawRecord('160000', '000000', 'D', 'vendor/old');
    getFileService.mockImplementation(uri => (uri.fsPath === inRoot('outside.js') ? undefined : {}));

    await command.handleCommand(HASH);

    expect(uploadedTargets()).toEqual([inRoot('src/a.js')]);
    expect(removeRemote).not.toHaveBeenCalled();
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledWith(
      [
        `${inRoot('link')} (symbolic link)`,
        `${inRoot('old-link')} (symbolic link)`,
        `${inRoot('vendor/lib')} (submodule)`,
        `${inRoot('vendor/old')} (submodule)`,
      ].join('\n')
    );
  });

  test('tells when the commit has no file to upload', async () => {
    repo.changes = '';

    await command.handleCommand(HASH);

    expect(uploadFile).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      'No files to upload for commit aaaaaaa.'
    );
  });

  test('logs a failed transfer, continues and removes the temporary files', async () => {
    const error = new Error('Permission denied');
    repo.changes += rawRecord('000000', '100644', 'A', 'missing.js');
    uploadFile.mockImplementation(async target => {
      if (target.fsPath === inRoot('src/a.js')) {
        throw error;
      }
    });

    await command.handleCommand(HASH);

    expect(uploadedTargets()).toEqual([inRoot('b.js'), inRoot('src/a.js')]);
    expect(logger.error).toHaveBeenCalledWith(error, `upload ${inRoot('src/a.js')}`);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ message: "fatal: path 'missing.js'" }),
      `read from commit ${inRoot('missing.js')}`
    );
    expect(app.sftpBarItem.updateStatus).toHaveBeenCalledWith('error');
    expect(tmpEntries()).toEqual([]);
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      'Commit aaaaaaa: 2 file(s) failed. See the SFTP output for details.'
    );
  });

  test('lists the failed files apart from the uploaded ones', async () => {
    repo.changes += rawRecord('000000', '100644', 'A', 'missing.js');
    uploadFile.mockImplementation(async target => {
      if (target.fsPath === inRoot('src/a.js')) {
        throw new Error('Permission denied');
      }
    });

    await command.handleCommand(HASH);

    const logged = logger.log.mock.calls.map(([line]) => line);
    expect(logged).toEqual([
      '',
      '------ Upload Commit Files Result (aaaaaaa Fix the header) ------',
      'UPLOAD:',
      inRoot('b.js'),
      '',
      'FAILED:',
      [`read from commit ${inRoot('missing.js')}`, `upload ${inRoot('src/a.js')}`].join('\n'),
      '',
    ]);
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  test('reports a git error', async () => {
    execFile.mockImplementation((gitPath, args, options, callback) => {
      callback(new Error('Command failed'), Buffer.from(''), Buffer.from('fatal: bad revision\n'));
    });

    await expect(command.handleCommand('nope')).resolves.toBeUndefined();

    expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: 'fatal: bad revision' }));
    expect(uploadFile).not.toHaveBeenCalled();
  });

  test('rejects a commit argument that git would read as an option', async () => {
    await command.handleCommand('--output=/tmp/x');

    expect(execFile).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Invalid commit '--output=/tmp/x'" })
    );
  });
});
