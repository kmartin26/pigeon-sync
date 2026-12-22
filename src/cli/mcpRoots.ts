// The workspaces that `pigeon mcp` serves: the folders given with --root when
// it starts, and no other one. A client names them by an identifier, never by
// a path. Each call checks that the folder is still the one that was given.
import * as fs from 'fs';
import * as path from 'path';
import { wouldBeRealPath } from './connected';
import { CliError, EXIT_CONFIG, usageError } from './errors';
import { isInside } from './realPath';
import { destinationPolicyPath } from '../core/policy';
import { trustStorePath } from '../core/hostKeys/protectedFile';

export interface Root {
  // The identifier of the workspace, for this server only.
  id: string;
  // The real path of the folder.
  folder: string;
  // The path as it was given, before its links are resolved.
  alias: string;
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
    if (roots.some(root => root.folder === folder || (root.dev === stats.dev && root.ino === stats.ino))) {
      throw refused(index, 'it is given more than once');
    }
    roots.push({ id: identifier(folder, taken), folder, alias, dev: stats.dev, ino: stats.ino });
  });
  return roots;
}

// The folder is still the one that was checked when the server started: it was
// not moved, nor replaced by another folder or by a link.
export function checkUnchanged(root: Root) {
  let same = false;
  try {
    const stats = fs.lstatSync(root.folder, { bigint: true });
    same =
      stats.isDirectory() &&
      stats.dev === root.dev &&
      stats.ino === root.ino &&
      fs.realpathSync.native(root.folder) === root.folder;
  } catch (error) {
    same = false;
  }
  if (!same) {
    throw new CliError('WORKSPACE_CHANGED', 'The folder of the workspace changed since the server started.');
  }
}
