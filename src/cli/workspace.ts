import * as fs from 'fs';
import * as path from 'path';
import { CONFIG_PATH } from '../constants';
import { CliError } from './errors';
import { isInside, RealPathError, realPathOf } from './realPath';
import { readRegularFile, ReadRefused } from './safeRead';

export interface Workspace {
  // The real path of the workspace folder.
  folder: string;
  // The path of the workspace as the user reached it (--workspace or the
  // current folder), before its links are resolved.
  alias: string;
  // The path of its .vscode/sftp.json.
  configFile: string;
}

function entryExists(fsPath: string): boolean {
  try {
    fs.lstatSync(fsPath);
    return true;
  } catch (error) {
    return false;
  }
}

function realFolder(fsPath: string, code: string, message: string): string {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(fsPath);
  } catch (error) {
    throw new CliError(code, message);
  }
  if (!stats.isDirectory()) {
    throw new CliError(code, message);
  }
  return fs.realpathSync.native(fsPath);
}

// The folders where the configuration is looked for, from the current folder:
// up to the root of the Git repository that contains it, or the current folder
// alone outside a repository.
function searchedFolders(start: string): string[] {
  const folders: string[] = [];
  for (let folder = start; ; folder = path.dirname(folder)) {
    folders.push(folder);
    if (entryExists(path.join(folder, '.git'))) {
      return folders;
    }
    if (path.dirname(folder) === folder) {
      return [start];
    }
  }
}

// Whether a folder has a configuration. `.vscode` is walked as the
// configuration of the folder would be: never outside the folder, so that a
// `.vscode` linked elsewhere (to an automounted or network folder) is not
// looked at. Such a `.vscode`, or one that cannot be checked, counts as a
// configuration: reading it then fails, and the search does not go on to a
// parent folder. A missing `.vscode` or `sftp.json`, a `.vscode` that is not a
// folder, or a dangling link inside the folder, counts as none, except a
// `sftp.json` that is itself a link: it is the configuration.
function hasConfig(folder: string): boolean {
  let vscode;
  try {
    vscode = realPathOf(path.join(folder, path.dirname(CONFIG_PATH)), { folders: [folder], paths: [] });
  } catch (error) {
    if (error instanceof RealPathError) {
      return true;
    }
    throw error;
  }
  if (vscode.outside || (vscode.exists && !isInside(vscode.path, folder))) {
    return true;
  }
  if (!vscode.exists || !vscode.stats!.isDirectory()) {
    return false;
  }
  // The real path of .vscode, in the folder: its entry is looked at without
  // following a link. Only a missing entry is no configuration: another error
  // makes the reading fail, rather than the search go on to a parent folder.
  try {
    fs.lstatSync(path.join(vscode.path, path.basename(CONFIG_PATH)));
    return true;
  } catch (error) {
    return error.code !== 'ENOENT' && error.code !== 'ENOTDIR';
  }
}

// Whether two paths lead to the same folder.
function sameFolder(one: string, other: string): boolean {
  try {
    const first = fs.statSync(one);
    const second = fs.statSync(other);
    return first.dev === second.dev && first.ino === second.ino;
  } catch (error) {
    return false;
  }
}

// The current folder as the user reached it: $PWD, when it names the same
// folder as the current folder of the process (which has no link left), as
// shells keep it.
function logicalFolder(cwd: string, pwd: string | undefined): string {
  if (!pwd || !path.isAbsolute(pwd) || path.resolve(pwd) !== pwd) {
    return cwd;
  }
  try {
    const logical = fs.statSync(pwd);
    const physical = fs.statSync(cwd);
    if (logical.dev === physical.dev && logical.ino === physical.ino) {
      return pwd;
    }
  } catch (error) {
    // Not the current folder.
  }
  return cwd;
}

const UNREADABLE_CWD = 'The current folder cannot be read.';

// The workspace of a command: the folder given with --workspace, or the
// nearest folder that has a .vscode/sftp.json, from the current folder up to
// the root of its Git repository. `cwd` is undefined when the current folder
// cannot be known (deleted); `pwd` is the value of $PWD.
export function findWorkspace(cwd: string | undefined, explicit: string | undefined, pwd?: string): Workspace {
  if (explicit !== undefined) {
    if (cwd === undefined && !path.isAbsolute(explicit)) {
      throw new CliError('WORKSPACE_NOT_FOUND', UNREADABLE_CWD);
    }
    const alias = cwd === undefined ? path.resolve(explicit) : path.resolve(cwd, explicit);
    const folder = realFolder(
      alias,
      'WORKSPACE_NOT_FOUND',
      'The folder given with --workspace does not exist or is not a folder.'
    );
    const configFile = path.join(folder, CONFIG_PATH);
    if (!hasConfig(folder)) {
      throw new CliError('CONFIG_NOT_FOUND', `No configuration found: ${configFile} does not exist.`);
    }
    return { folder, alias, configFile };
  }

  if (cwd === undefined) {
    throw new CliError('WORKSPACE_NOT_FOUND', UNREADABLE_CWD);
  }
  const start = realFolder(cwd, 'WORKSPACE_NOT_FOUND', UNREADABLE_CWD);
  const folders = searchedFolders(start);
  for (let index = 0; index < folders.length; index += 1) {
    const folder = folders[index];
    if (hasConfig(folder)) {
      // The same number of parents from the current folder as the user
      // reached it. The parent of a link is not the parent of its target:
      // an alias that does not lead to the workspace is not kept.
      const up = (start: string) => {
        let alias = path.resolve(start);
        for (let count = 0; count < index; count += 1) {
          alias = path.dirname(alias);
        }
        return alias;
      };
      const logical = up(logicalFolder(cwd, pwd));
      const alias = logical === up(cwd) || sameFolder(logical, folder) ? logical : up(cwd);
      return { folder, alias, configFile: path.join(folder, CONFIG_PATH) };
    }
  }
  const limit = folders[folders.length - 1];
  throw new CliError(
    'CONFIG_NOT_FOUND',
    limit === start
      ? `No configuration found: ${path.join(start, CONFIG_PATH)} does not exist. ` +
          'Outside a Git repository, only the current folder is searched; use --workspace to name the folder.'
      : `No configuration found in ${start} or its parent folders up to the root of its Git repository, ${limit}.`
  );
}

// The text of the configuration file. It must be a regular file whose real
// path is in the workspace: a .vscode folder or a sftp.json linked to another
// place is refused.
export function readConfigFile(workspace: Workspace): string {
  const { folder, configFile } = workspace;
  const unreadable = (reason: string) =>
    new CliError('CONFIG_UNREADABLE', `The configuration ${configFile} cannot be read: ${reason}.`);
  let real;
  try {
    real = realPathOf(configFile, { folders: [folder], paths: [] });
  } catch (error) {
    if (error instanceof RealPathError) {
      throw unreadable(error.message);
    }
    throw error;
  }
  if (real.outside) {
    throw unreadable('it is outside the workspace');
  }
  if (!real.exists) {
    throw new CliError('CONFIG_NOT_FOUND', `No configuration found: ${configFile} leads to no file.`);
  }
  if (!isInside(real.path, folder)) {
    throw unreadable('it is outside the workspace');
  }
  try {
    return readRegularFile(real, false);
  } catch (error) {
    if (error instanceof ReadRefused) {
      throw unreadable(error.message);
    }
    throw error;
  }
}
