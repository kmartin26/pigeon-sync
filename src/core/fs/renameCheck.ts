import { FileEntry, FileType } from './fileSystem';

// The checks of a rename that must not replace anything on the server. They
// read the listings of the folders of both names: a folder that does not exist
// has no entries.

// Two names that a file system can take for the same file. The sync uses the
// same rules (`fileHandlers/transfer/syncPlan.ts`).
function collisionKey(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

function isAsciiName(name: string): boolean {
  return /^[\x20-\x7e]*$/.test(name);
}

export function hasControlCharacter(fsPath: string): boolean {
  return /[\x00-\x1f\x7f]/.test(fsPath);
}

export interface RenameCheck {
  src: string;
  dest: string;
  srcName: string;
  destName: string;
  srcEntries: FileEntry[];
  destEntries: FileEntry[];
  // Whether the names come from an FTP listing, which can hide or alter some of
  // them.
  isFtp: boolean;
  // Whether both names are in the same folder.
  isSameFolder: boolean;
}

// The library reads the listing as text: a name with spaces at its ends or with
// ` -> ` (the separator of a link and its target) can be read as another name.
function ftpNameError(fsPath: string, name: string): string | undefined {
  if (name.startsWith('.')) {
    return `FTP cannot tell whether ${fsPath} exists: the server may hide it`;
  }
  if (!isAsciiName(name)) {
    return (
      `FTP cannot tell whether ${fsPath} exists: its name has characters other than ` +
      'printable ASCII, which FTP may not read correctly'
    );
  }
  if (/^\s|\s$/.test(name) || name.includes('->')) {
    return `FTP cannot tell whether ${fsPath} exists: its name cannot be read reliably from a listing`;
  }
  return undefined;
}

// Some servers take the argument of LIST for a pattern, or for options when it
// starts with "-": such a folder could be listed as another one. A relative path
// without "/" is in the current folder.
function ftpFolderError(fsPath: string): string | undefined {
  const slash = fsPath.lastIndexOf('/');
  const folder = slash < 0 ? '' : fsPath.slice(0, slash);
  if (/[*?[{]/.test(folder)) {
    return (
      `FTP cannot tell whether ${fsPath} exists: some servers take a folder whose path has ` +
      '"*", "?", "[" or "{" for a pattern'
    );
  }
  if (folder.startsWith('-')) {
    return (
      `FTP cannot tell whether ${fsPath} exists: some servers take a folder whose path starts ` +
      'with "-" for options'
    );
  }
  return undefined;
}

/**
 * Throw why the rename of `src` to `dest` is refused: the source is not a file
 * of the server, the destination exists, or the listing cannot tell.
 */
export function assertRenameAllowed(check: RenameCheck): void {
  const { src, dest, srcName, destName, srcEntries, destEntries, isFtp, isSameFolder } = check;
  if (isFtp) {
    const error =
      ftpNameError(src, srcName) ||
      ftpNameError(dest, destName) ||
      ftpFolderError(src) ||
      ftpFolderError(dest);
    if (error) {
      throw new Error(error);
    }
  }

  const sources = srcEntries.filter(entry => entry.name === srcName);
  if (sources.length > 1) {
    throw new Error(`${src} is listed more than once on the remote`);
  }
  if (sources.length === 0) {
    throw new Error(`${src} does not exist on the remote`);
  }
  if (sources[0].type !== FileType.File && sources[0].type !== FileType.SymbolicLink) {
    throw new Error(`${src} is not a file on the remote`);
  }

  if (destEntries.some(entry => entry.name === destName)) {
    throw new Error(`${dest} already exists on the remote: it is not replaced`);
  }
  if (!isFtp) {
    return;
  }
  // A server that compares the names in Unicode could take such an entry for the
  // destination: the library reads the names as Latin-1.
  const unsure = destEntries.find(entry => !isAsciiName(entry.name));
  if (unsure) {
    throw new Error(
      `FTP cannot tell whether ${dest} exists: "${unsure.name}" has characters other than ` +
        'printable ASCII, which FTP may not read correctly'
    );
  }
  // A server that ignores the case would replace this entry. The source itself
  // is the entry of a rename that only changes the case.
  const variant = destEntries.find(
    entry =>
      collisionKey(entry.name) === collisionKey(destName) &&
      !(isSameFolder && entry.name === srcName)
  );
  if (variant) {
    throw new Error(
      `${dest} does not exist, but ${variant.fspath} does: the server may take one for the other`
    );
  }
}
