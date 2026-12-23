// The workspaces that `pigeon mcp` serves: the folders given with --root when
// it starts, and no other one. A client names them by an identifier, never by
// a path. Each call checks that the folder is still the one that was given.
import * as fs from 'fs';
import * as path from 'path';
import { wouldBeRealPath } from './connected';
import { CliError, EXIT_CONFIG, usageError } from './errors';
import { isInside, RealPathError, walkOf } from './realPath';
import { firstNotRealFolder } from '../core/fs/realFolders';
import { destinationPolicyPath } from '../core/policy';
import { trustStorePath } from '../core/hostKeys/protectedFile';

export interface Root {
  // The identifier of the workspace, for this server only.
  id: string;
  // The real path of the folder.
  folder: string;
  // The path as it was given, before its links are resolved.
  alias: string;
  // The paths that this path went through when the server started: a link of
  // it that is changed later, in another workspace for instance, is not
  // followed.
  aliasPaths: string[];
  dev: bigint;
  ino: bigint;
}

export interface RootsEnvironment {
  platform: string;
  env: { [name: string]: string | undefined };
  home: string;
}

function refused(index: number, reason: string): CliError {
  return new CliError('ROOT_REFUSED', `The folder number ${index + 1} given with --root is refused: ${reason}.`, EXIT_CONFIG);
}

function contains(folder: string, other: string): boolean {
  return isInside(other, folder);
}

// The paths that lead to a path, links included; none when they cannot be told.
function waysTo(fsPath: string): string[] {
  try {
    return walkOf(path.resolve(fsPath)).paths;
  } catch (error) {
    if (error instanceof RealPathError) {
      return [];
    }
    throw error;
  }
}

// The name of the folder, with the first suffix that gives a free identifier.
function identifier(folder: string, taken: Set<string>): string {
  const name = path.basename(folder);
  let id = name;
  for (let suffix = 2; taken.has(id); suffix += 1) {
    id = `${name}-${suffix}`;
  }
  taken.add(id);
  return id;
}

// Checks the folders before the server starts. A folder that holds the home
// folder, ~/.ssh or the policy of the user, or that is inside one of the last
// two, would let its content choose what the server may reach.
export function checkRoots(given: string[], { platform, env, home }: RootsEnvironment): Root[] {
  const homeFolder = wouldBeRealPath(home);
  const sshFolder = wouldBeRealPath(path.join(home, '.ssh'));
  const userFolders = [destinationPolicyPath(platform, env, home), trustStorePath(platform, env, home)].map(file =>
    wouldBeRealPath(path.dirname(file))
  );
  // A link on the way to one of these files must not be in a workspace either:
  // who writes there could make it lead anywhere.
  const userWays = [
    path.join(home, '.ssh'),
    path.join(home, '.ssh', 'config'),
    destinationPolicyPath(platform, env, home),
    trustStorePath(platform, env, home),
  ].reduce((ways, file) => ways.concat(waysTo(file)), [] as string[]);
  const taken = new Set<string>();
  const roots: Root[] = [];
  given.forEach((alias, index) => {
    if (!path.isAbsolute(alias)) {
      throw usageError('--root needs an absolute path: the current folder of the server is chosen by its client.');
    }
    let folder: string;
    let stats: fs.BigIntStats;
    try {
      folder = fs.realpathSync.native(alias);
      stats = fs.lstatSync(folder, { bigint: true });
    } catch (error) {
      throw refused(index, 'it does not exist or cannot be read');
    }
    if (!stats.isDirectory()) {
      throw refused(index, 'it is not a folder');
    }
    if (contains(folder, homeFolder)) {
      throw refused(index, 'it holds the home folder');
    }
    if (contains(folder, sshFolder) || contains(sshFolder, folder)) {
      throw refused(index, 'it holds ~/.ssh or is inside it');
    }
    if (userFolders.some(other => contains(folder, other) || contains(other, folder))) {
      throw refused(index, 'it holds the folder of the destination policy and of the trust store, or is inside it');
    }
    if (userWays.some(way => contains(folder, way))) {
      throw refused(index, 'it holds a link or a file that ~/.ssh, its configuration, the destination policy or the trust store goes through');
    }
    if (roots.some(root => root.folder === folder || (root.dev === stats.dev && root.ino === stats.ino))) {
      throw refused(index, 'it is given more than once');
    }
    roots.push({ id: identifier(folder, taken), folder, alias, aliasPaths: waysTo(alias), dev: stats.dev, ino: stats.ino });
  });
  return roots;
}

// The folder is still the one that was checked when the server started: it was
// not moved, nor replaced by another folder or by a link.
export function checkUnchanged(root: Root) {
  let same = false;
  try {
    if (firstNotRealFolder(root.folder) === null) {
      const stats = fs.lstatSync(root.folder, { bigint: true });
      same = stats.dev === root.dev && stats.ino === root.ino;
    }
  } catch (error) {
    same = false;
  }
  if (!same) {
    throw new CliError('WORKSPACE_CHANGED', 'The folder of the workspace changed since the server started.');
  }
}
