import * as vscode from 'vscode';
import * as fse from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { COMMAND_UPLOAD_COMMITFILES } from '../constants';
import { getFileService } from '../modules/serviceManager';
import { uploadFile, removeRemote } from '../fileHandlers';
import { getGitService } from '../modules/git';
import { getRepository } from '../modules/git/repository';
import { checkCommand } from './abstract/createCommand';
import logger from '../logger';
import app from '../app';
import StatusBarItem from '../ui/statusBarItem';
import { simplifyPath, reportError } from '../helper';

const MAX_COMMITS = 50;
const MAX_LISTED_DELETIONS = 10;

const DELETE_ON_REMOTE = 'Delete on remote';
const SKIP_DELETIONS = 'Skip deletions';

const MODE_EXECUTABLE = '100755';
const MODE_SYMLINK = '120000';
const MODE_SUBMODULE = '160000';

interface CommitInfo {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  relativeDate: string;
  parents: string[];
}

interface CommitChange {
  // Path relative to the repository root, with forward slashes.
  path: string;
  uri: vscode.Uri;
  deleted: boolean;
  // Git file mode of the file in the commit, or before the commit for a deletion.
  mode: string;
  // Set when the change is not transferred.
  skipReason?: string;
}

export default checkCommand({
  id: COMMAND_UPLOAD_COMMITFILES,

  async handleCommand(commitHash?: string) {
    // createCommand does not wait for the handler, so report the errors here.
    try {
      await uploadCommitFiles(commitHash);
    } catch (error) {
      reportError(error);
    }
  },
});

async function uploadCommitFiles(commitHash?: string) {
  const git = getGitService();
  const repository = await getRepository(git);
  if (!repository) {
    return;
  }

  const gitPath = git.git.path;
  const cwd = repository.rootUri.fsPath;

  const commit =
    typeof commitHash === 'string'
      ? await getCommit(gitPath, cwd, commitHash)
      : await pickBranchAndCommit(gitPath, cwd);
  if (!commit) {
    return;
  }

  const changes = (await getCommitChanges(gitPath, cwd, commit)).filter(change =>
    getFileService(change.uri)
  );
  const skipped = changes.filter(change => change.skipReason);
  const uploads = changes.filter(change => !change.skipReason && !change.deleted);
  let deletes = changes.filter(change => !change.skipReason && change.deleted);

  if (uploads.length === 0 && deletes.length === 0) {
    outputResult(commit, uploads, deletes, skipped);
    vscode.window.showInformationMessage(`No files to upload for commit ${commit.shortHash}.`);
    return;
  }

  if (deletes.length > 0) {
    const answer = await vscode.window.showWarningMessage(
      `Commit ${commit.shortHash} deletes ${deletes.length} file(s). Delete them on the remote too?`,
      { modal: true, detail: listDeletions(deletes) },
      DELETE_ON_REMOTE,
      SKIP_DELETIONS
    );
    if (answer === SKIP_DELETIONS) {
      deletes.forEach(change => {
        change.skipReason = 'deletion skipped';
      });
      skipped.push(...deletes);
      deletes = [];
    } else if (answer !== DELETE_ON_REMOTE) {
      return;
    }
  }

  // The changes whose operation failed, with that operation.
  const failures = new Map<CommitChange, string>();
  const logFailure = (action: string, change: CommitChange) => (error: Error) => {
    failures.set(change, `${action} ${simplifyPath(change.uri.fsPath)}`);
    logger.error(error, `${action} ${simplifyPath(change.uri.fsPath)}`);
    app.sftpBarItem.updateStatus(StatusBarItem.Status.error);
  };

  // Upload the files as they are in the commit, not the working tree copies. The
  // temporary directory is outside of every workspace folder, so the file watcher
  // does not see it.
  const tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'pigeon-sftp-commit-'));
  try {
    const extracted: { change: CommitChange; srcFsPath: string }[] = [];
    for (const change of uploads) {
      try {
        extracted.push({
          change,
          srcFsPath: await extractFile(gitPath, cwd, commit, change, tmpDir),
        });
      } catch (error) {
        logFailure('read from commit', change)(error);
      }
    }

    await Promise.all(
      extracted.map(({ change, srcFsPath }) =>
        uploadFile(change.uri, { srcFsPath }).catch(logFailure('upload', change))
      )
    );
  } finally {
    await fse.remove(tmpDir);
  }

  await Promise.all(
    deletes.map(change => removeRemote(change.uri).catch(logFailure('delete', change)))
  );

  outputResult(commit, uploads, deletes, skipped, failures);

  if (failures.size > 0) {
    vscode.window.showErrorMessage(
      `Commit ${commit.shortHash}: ${failures.size} file(s) failed. See the SFTP output for details.`
    );
  } else {
    vscode.window.showInformationMessage(
      `Commit ${commit.shortHash}: ${uploads.length} file(s) uploaded, ${deletes.length} deleted.`
    );
  }
}

async function extractFile(
  gitPath: string,
  cwd: string,
  commit: CommitInfo,
  change: CommitChange,
  tmpDir: string
): Promise<string> {
  // --filters applies the same conversions as a checkout (e.g. core.autocrlf line endings).
  const content = await runGitBuffer(gitPath, cwd, [
    'cat-file',
    '--filters',
    `${commit.hash}:${change.path}`,
  ]);
  const srcFsPath = path.join(tmpDir, change.path);
  await fse.outputFile(srcFsPath, content);
  if (change.mode === MODE_EXECUTABLE) {
    await fse.chmod(srcFsPath, 0o755);
  }
  return srcFsPath;
}

function listDeletions(deletes: CommitChange[]): string {
  const lines = deletes.slice(0, MAX_LISTED_DELETIONS).map(change => change.path);
  if (deletes.length > MAX_LISTED_DELETIONS) {
    lines.push(`and ${deletes.length - MAX_LISTED_DELETIONS} more`);
  }
  return lines.join('\n');
}

function runGitBuffer(gitPath: string, cwd: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      gitPath,
      args,
      { cwd, encoding: 'buffer', maxBuffer: 512 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error((stderr && stderr.toString().trim()) || error.message));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

async function runGit(gitPath: string, cwd: string, args: string[]): Promise<string> {
  return (await runGitBuffer(gitPath, cwd, args)).toString('utf8');
}

const LOG_FORMAT = '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ar%x1f%P%x1e';

function parseLog(output: string): CommitInfo[] {
  return output
    .split('\x1e')
    .map(record => record.trim())
    .filter(Boolean)
    .map(record => {
      const [hash, shortHash, subject, author, relativeDate, parents] = record.split('\x1f');
      return {
        hash,
        shortHash,
        subject,
        author,
        relativeDate,
        parents: parents ? parents.split(' ') : [],
      };
    });
}

async function getCommit(gitPath: string, cwd: string, ref: string): Promise<CommitInfo | undefined> {
  // A ref never starts with a dash; git would read it as an option.
  if (ref.startsWith('-')) {
    throw new Error(`Invalid commit '${ref}'`);
  }

  const output = await runGit(gitPath, cwd, ['log', '-1', LOG_FORMAT, ref, '--']);
  return parseLog(output)[0];
}

async function pickBranchAndCommit(gitPath: string, cwd: string): Promise<CommitInfo | undefined> {
  const ref = await pickBranch(gitPath, cwd);
  return ref ? pickCommit(gitPath, cwd, ref) : undefined;
}

async function pickBranch(gitPath: string, cwd: string): Promise<string | undefined> {
  const current = (await runGit(gitPath, cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  const output = await runGit(gitPath, cwd, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)%1f%(refname:short)%1f%(committerdate:relative)%1f%(subject)',
    'refs/heads',
    'refs/remotes',
  ]);

  const others = output
    .split('\n')
    .filter(Boolean)
    .map(line => line.split('\x1f'))
    // Skip symbolic refs like refs/remotes/origin/HEAD.
    .filter(([refname]) => !refname.endsWith('/HEAD'))
    .map(([, name, relativeDate, subject]) => ({ name, relativeDate, subject }))
    .filter(branch => branch.name !== current);

  if (others.length === 0) {
    return 'HEAD';
  }

  // The current branch comes first, so the usual case is to press Enter.
  const picks = [
    {
      label: `$(git-branch) ${current === 'HEAD' ? 'HEAD (detached)' : current}`,
      description: 'current',
      detail: undefined as string | undefined,
      ref: 'HEAD',
    },
    ...others.map(branch => ({
      label: `$(git-branch) ${branch.name}`,
      description: branch.relativeDate,
      detail: branch.subject as string | undefined,
      ref: branch.name,
    })),
  ];

  const pick = await vscode.window.showQuickPick(picks, {
    placeHolder: 'Choose a branch',
    matchOnDescription: true,
  });

  return pick && pick.ref;
}

async function pickCommit(gitPath: string, cwd: string, ref: string): Promise<CommitInfo | undefined> {
  const output = await runGit(gitPath, cwd, ['log', `-${MAX_COMMITS}`, LOG_FORMAT, ref, '--']);
  const picks = parseLog(output).map(commit => ({
    label: commit.subject,
    description: commit.shortHash,
    detail: `${commit.author}, ${commit.relativeDate}`,
    commit,
  }));

  const pick = await vscode.window.showQuickPick(picks, {
    placeHolder: `Choose a commit of ${ref} to upload its files`,
    matchOnDescription: true,
    matchOnDetail: true,
  });

  return pick && pick.commit;
}

async function getCommitChanges(
  gitPath: string,
  cwd: string,
  commit: CommitInfo
): Promise<CommitChange[]> {
  // A merge commit is compared with its first parent, a root commit with the empty
  // tree. Without rename detection, a rename is a deletion and an addition.
  const args = ['diff-tree', '-r', '--no-commit-id', '--raw', '-z', '--no-renames'];
  if (commit.parents.length > 1) {
    args.push(commit.parents[0], commit.hash);
  } else {
    args.push('--root', commit.hash);
  }

  // Each record is ":<old mode> <new mode> <old hash> <new hash> <status>\0<path>\0".
  const fields = (await runGit(gitPath, cwd, args)).split('\0').filter(Boolean);
  const changes: CommitChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, , , status] = fields[i].replace(/^:/, '').split(' ');
    const filePath = fields[i + 1];
    const deleted = status === 'D';
    changes.push({
      path: filePath,
      uri: vscode.Uri.file(path.join(cwd, filePath)),
      deleted,
      mode: deleted ? oldMode : newMode,
      skipReason: getSkipReason(oldMode, newMode),
    });
  }

  return changes;
}

// A symbolic link or a submodule is not a regular file on either side of the
// transfer, so neither upload its git content nor delete what the remote has there.
function getSkipReason(oldMode: string, newMode: string): string | undefined {
  if (oldMode === MODE_SUBMODULE || newMode === MODE_SUBMODULE) {
    return 'submodule';
  }
  if (oldMode === MODE_SYMLINK || newMode === MODE_SYMLINK) {
    return 'symbolic link';
  }
  return undefined;
}

function outputResult(
  commit: CommitInfo,
  uploads: CommitChange[],
  deletes: CommitChange[],
  skipped: CommitChange[],
  failures: Map<CommitChange, string> = new Map()
) {
  const isDone = (change: CommitChange) => !failures.has(change);
  logger.log('');
  logger.log(`------ Upload Commit Files Result (${commit.shortHash} ${commit.subject}) ------`);
  outputGroup('upload', uploads.filter(isDone), change => simplifyPath(change.uri.fsPath));
  outputGroup('deleted', deletes.filter(isDone), change => simplifyPath(change.uri.fsPath));
  outputGroup(
    'skipped',
    skipped,
    change => `${simplifyPath(change.uri.fsPath)} (${change.skipReason})`
  );
  outputGroup('failed', Array.from(failures.values()), failure => failure);
}

function outputGroup<T>(
  label: string,
  items: T[],
  formatItem: (item: T) => string
) {
  if (items.length <= 0) {
    return;
  }

  logger.log(`${label.toUpperCase()}:`);
  logger.log(items.map(formatItem).join('\n'));
  logger.log('');
}
