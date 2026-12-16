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

// The workspace of a command: the folder given with --workspace, or the
// nearest folder that has a .vscode/sftp.json, from the current folder up to
// the root of its Git repository.
export function findWorkspace(cwd: string, explicit: string | undefined): Workspace {
  if (explicit !== undefined) {
    const alias = path.resolve(cwd, explicit);
    const folder = realFolder(
      alias,
      'WORKSPACE_NOT_FOUND',
      'The folder given with --workspace does not exist or is not a folder.'
    );
    const configFile = path.join(folder, CONFIG_PATH);
    if (!entryExists(configFile)) {
      throw new CliError('CONFIG_NOT_FOUND', `No configuration found: ${configFile} does not exist.`);
    }
    return { folder, alias, configFile };
  }

  const start = realFolder(cwd, 'WORKSPACE_NOT_FOUND', 'The current folder cannot be read.');
  const folders = searchedFolders(start);
  for (let index = 0; index < folders.length; index += 1) {
    const folder = folders[index];
    const configFile = path.join(folder, CONFIG_PATH);
    if (entryExists(configFile)) {
      // The same number of parents from the current folder as the user gave it.
      let alias = path.resolve(cwd);
      for (let up = 0; up < index; up += 1) {
        alias = path.dirname(alias);
      }
      return { folder, alias, configFile };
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
