import { isSafeName } from '../fileName';

/*
 * The selection of a plan, checked without loading the rest of the core: the
 * command line interface checks its arguments before anything else.
 */

export class SelectionError extends Error {
  readonly code = 'PATH_INVALID';

  // The message never quotes the path.
  constructor(readonly index: number, reason: string) {
    super(index < 0 ? reason : `Path ${index + 1} of the selection ${reason}.`);
  }
}

// More would make the scope of each entry slow to compute.
const MAX_SELECTED_PATHS = 1000;

/**
 * The selection of a plan: relative paths with `/` separators, each one a
 * name of a file or of a folder of the source. A single final `/` is removed.
 * The result is sorted by code units, without duplicates nor paths that
 * another one contains (`a` contains `a/b`, not `ab`).
 */
export function normalizeSelection(paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new SelectionError(-1, 'The selection must give at least one path.');
  }
  if (paths.length > MAX_SELECTED_PATHS) {
    throw new SelectionError(-1, `The selection must give at most ${MAX_SELECTED_PATHS} paths.`);
  }
  const normalized = paths.map((value, index) => {
    if (typeof value !== 'string') {
      throw new SelectionError(index, 'is not a string');
    }
    const relative = value.endsWith('/') ? value.slice(0, -1) : value;
    if (relative === '' || relative.startsWith('/')) {
      throw new SelectionError(index, 'is not a relative path');
    }
    if (!relative.split('/').every(isSafeName)) {
      throw new SelectionError(index, 'is not a path inside the folder: it has an empty part, ".", "..", a backslash or a null character');
    }
    return relative;
  });
  const sorted = Array.from(new Set(normalized)).sort();
  const kept: string[] = [];
  sorted.forEach(item => {
    if (!kept.some(other => item.startsWith(`${other}/`))) {
      kept.push(item);
    }
  });
  return kept;
}
