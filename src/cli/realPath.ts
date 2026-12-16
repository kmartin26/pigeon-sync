import * as fs from 'fs';
import * as path from 'path';

// Links that a real path goes through, at most: more is a loop.
const MAX_LINKS = 40;

export interface RealPath {
  // The absolute path that the system reaches, without link on its way.
  path: string;
  // Whether the path exists. When it does not, the part that follows the first
  // missing component is kept as written.
  exists: boolean;
  // The `lstat` of the path, when it exists.
  stats?: fs.Stats;
  // Set when the path leaves the allowed folders: `path` is then the first
  // path outside them, and nothing beyond it was looked at.
  outside?: boolean;
}

// Why a real path cannot be computed. Its message names no path.
export class RealPathError extends Error {}

// The names of a path. A final separator becomes a final `.`, so that it
// needs a folder, as the system does.
function components(text: string): string[] {
  const names = text.split(/[\\/]+/).filter(name => name !== '');
  if (names.length > 0 && /[\\/]$/.test(text)) {
    names.push('.');
  }
  return names;
}

// Whether a path is one of the folders or files of `roots`, inside one, or on
// the way to one.
function onTheWay(fsPath: string, roots: string[] | undefined): boolean {
  return roots === undefined || roots.some(root => isInside(fsPath, root) || isInside(root, fsPath));
}

// The real path of an absolute path, as the system follows it: from the root,
// component by component. A folder is replaced by its real path, which gives
// the case that is on the disk; a link is replaced by its target, read with
// `readlink`, and `..` goes to the parent of the real path so far. Only
// `lstat`, `readlink` and the real path of folders are used: the content of a
// file is never read, and the real path of a file is never asked to the system.
//
// With `roots` (real paths), no path that is neither in a root nor on the way to
// one is looked at: the walk stops there, and the result is `outside`. A path
// that a configuration chooses then never reaches an automounted or network
// folder outside the allowed places.
export function realPathOf(target: string, roots?: string[]): RealPath {
  if (!path.isAbsolute(target)) {
    throw new RealPathError('the path is not absolute');
  }
  let current = path.parse(target).root;
  let rest = components(target.slice(current.length));
  let links = 0;
  let exists = true;
  // The `lstat` of `current` while it exists; `current` is never a link.
  let stats: fs.Stats | undefined = lstat(current);

  while (rest.length > 0) {
    const name = rest.shift()!;
    // Nothing follows a file, not even `.`: the system fails with ENOTDIR.
    if (exists && !stats!.isDirectory()) {
      exists = false;
      stats = undefined;
    }
    if (name === '.') {
      continue;
    }
    if (name === '..') {
      current = path.dirname(current);
      stats = exists ? lstat(current) : undefined;
      continue;
    }
    const candidate = path.join(current, name);
    if (!onTheWay(candidate, roots)) {
      return { path: candidate, exists: false, outside: true };
    }
    if (!exists) {
      current = candidate;
      continue;
    }
    let candidateStats: fs.Stats;
    try {
      candidateStats = fs.lstatSync(candidate);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        throw new RealPathError(`the path cannot be checked (${error.code || 'error'})`);
      }
      exists = false;
      stats = undefined;
      current = candidate;
      continue;
    }
    if (candidateStats.isSymbolicLink()) {
      links += 1;
      if (links > MAX_LINKS) {
        throw new RealPathError('the path goes through too many links');
      }
      const link = readlink(candidate);
      if (path.isAbsolute(link)) {
        current = path.parse(link).root;
        rest = components(link.slice(current.length)).concat(rest);
        stats = lstat(current);
      } else {
        rest = components(link).concat(rest);
      }
      continue;
    }
    if (candidateStats.isDirectory()) {
      current = realFolder(candidate);
      stats = lstat(current);
    } else {
      current = candidate;
      stats = candidateStats;
    }
  }

  return { path: current, exists, stats };
}

function lstat(fsPath: string): fs.Stats {
  try {
    return fs.lstatSync(fsPath);
  } catch (error) {
    throw new RealPathError(`the path cannot be checked (${error.code || 'error'})`);
  }
}

function readlink(fsPath: string): string {
  try {
    return fs.readlinkSync(fsPath);
  } catch (error) {
    throw new RealPathError(`the path cannot be checked (${error.code || 'error'})`);
  }
}

function realFolder(fsPath: string): string {
  try {
    return fs.realpathSync.native(fsPath);
  } catch (error) {
    throw new RealPathError(`the path cannot be checked (${error.code || 'error'})`);
  }
}

// Whether a real path is a folder or is inside it.
export function isInside(child: string, folder: string): boolean {
  if (child === folder) {
    return true;
  }
  const prefix = folder.endsWith(path.sep) ? folder : folder + path.sep;
  return child.startsWith(prefix);
}
