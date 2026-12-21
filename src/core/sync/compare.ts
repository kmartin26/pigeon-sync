import { FileEntry } from '../fs';

export function isFileModified(
  a: Pick<FileEntry, 'mtime' | 'size'>,
  b: Pick<FileEntry, 'mtime' | 'size'>
): boolean {
  // compare time at seconds
  return Math.floor(a.mtime / 1000) !== Math.floor(b.mtime / 1000) || a.size !== b.size;
}
