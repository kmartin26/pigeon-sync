import { FileEntry } from './fs';
import { Logger } from './ports';

// A name that a listing gives must be a single entry of its folder. The path
// helpers of both sides take a backslash for a separator too.
export function isSafeName(name: string): boolean {
  return !!name && name !== '.' && name !== '..' && !/[/\\\0]/.test(name);
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

// Windows writes another file, or none, for these names.
export function isWindowsName(name: string): boolean {
  return (
    !/[\\:<>"|?*\x00-\x1f]/.test(name) && !/[. ]$/.test(name) && !WINDOWS_RESERVED.test(name)
  );
}

export function unsafeNameError(dir: string, name: string): Error {
  return new Error(`${dir} lists an entry named "${name}", which is not a file name`);
}

// The entries that a command can show and act on: the others would lead to
// another path than an entry of the folder.
export function withSafeNames<T extends Pick<FileEntry, 'name'>>(
  dir: string,
  entries: T[],
  logger: Logger
): T[] {
  return entries.filter(entry => {
    if (isSafeName(entry.name)) {
      return true;
    }
    logger.warn(`${dir} lists an entry named "${entry.name}", which is not a file name: it is left out.`);
    return false;
  });
}
