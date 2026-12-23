import * as fs from 'fs';
import * as path from 'path';

// The first path, from below `start` down to `folder`, that is not a folder: a
// link for instance; or null. Each one is looked at only after the one that
// holds it, so that no link is ever followed. It is synchronous: a read that
// starts right after it, before anything else runs, follows no link that was
// there, and no cancellation comes in between. Throws the error of the system
// when a path cannot be looked at.
export function firstNotFolder(start: string, folder: string): string | null {
  let current = start;
  for (const name of path.relative(start, folder).split(path.sep)) {
    if (name === '') {
      continue;
    }
    current = path.join(current, name);
    if (!fs.lstatSync(current).isDirectory()) {
      return current;
    }
  }
  return null;
}

// The same, from the root of the file system: null tells that an absolute path
// goes through no link and leads to a folder.
export function firstNotRealFolder(folder: string): string | null {
  return firstNotFolder(path.parse(folder).root, folder);
}
