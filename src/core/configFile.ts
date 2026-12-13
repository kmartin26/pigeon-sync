import * as fs from 'fs';
import * as path from 'path';
import { CONFIG_PATH } from '../constants';

// The config file can contain credentials: no command transfers or reads any
// `.vscode/sftp.json` file, whatever the ignore setting, in the workspace folder
// or in a subfolder (another workspace folder can be there).

const CONFIG_NAMES = CONFIG_PATH.split(/[\\/]/);

// The name under which the local file system finds a file. A remote name
// becomes a local name on download. Windows and macOS ignore the case and the
// Unicode form; Windows also drops trailing dots and spaces, and takes what
// follows a colon for the name of a data stream of the file.
function localNameKey(name: string): string {
  if (process.platform === 'win32') {
    return name
      .replace(/:.*$/, '')
      .replace(/[. ]+$/, '')
      .normalize('NFC')
      .toLowerCase();
  }
  if (process.platform === 'darwin') {
    return name.normalize('NFC').toLowerCase();
  }
  return name;
}

export function isConfigFile(fsPath: string): boolean {
  const names = fsPath.split(/[\\/]/).filter(name => name !== '');
  if (names.length < CONFIG_NAMES.length) {
    return false;
  }

  return names
    .slice(-CONFIG_NAMES.length)
    .every((name, index) => localNameKey(name) === CONFIG_NAMES[index]);
}

export function configFileError(fsPath: string): Error {
  return new Error(`${fsPath} is not transferred: a config file can contain credentials.`);
}

export function assertNotConfigFile(fsPath: string) {
  if (isConfigFile(fsPath)) {
    throw configFileError(fsPath);
  }
}

// Whether a transfer reads or writes a config file. Both ends count: the
// paths are computed from `context` and `remotePath`, so an ordinary file can
// be the source or the target of a config file. The local end also counts
// under its real path, when a folder on the way is a link.
export function isConfigTransfer(
  localFsPath: string,
  remoteFsPath: string,
  realLocalFsPath?: string
): boolean {
  return (
    isConfigFile(localFsPath) ||
    isConfigFile(remoteFsPath) ||
    (!!realLocalFsPath && isConfigFile(realLocalFsPath))
  );
}

function call<T>(run: (callback: (error, result?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    run((error, result) => (error ? reject(error) : resolve(result as T)));
  });
}

// Links that a real path goes through, at most: more is a loop.
const MAX_LINKS = 40;

// The real path of an existing local path, for every check that follows links.
// The native resolution follows the components in order, so a `..` after a
// link leaves the target of the link. Windows itself removes such a `..`
// before it follows any link, and its native resolution fails on some drives.
export function realpath(fsPath: string): Promise<string> {
  const resolve = process.platform === 'win32' ? fs.realpath : fs.realpath.native;
  return call<string>(cb => resolve(fsPath, cb));
}

function checkError(fsPath: string, reason: string): Error {
  return new Error(`Can't check whether ${fsPath} is a config file: ${reason}`);
}

// The errors that show that a path does not exist.
function isMissing(error): boolean {
  return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

// The target of a link, or undefined when the path exists and is not a link
// (EINVAL) or does not exist.
async function readLink(fsPath: string, current: string): Promise<string | undefined> {
  try {
    return await call<string>(cb => fs.readlink(current, cb));
  } catch (error) {
    if (error.code === 'EINVAL' || isMissing(error)) {
      return undefined;
    }
    throw checkError(fsPath, error.message);
  }
}

// The real path of a local file, through the links on its way. For a path that
// does not exist yet, the real path of its nearest existing folder followed by
// the rest of the path; a link to a missing file counts as its target, which
// writing to the link would create. Any other failure is thrown, so that the
// check of a config file is never skipped.
export async function realLocalPath(fsPath: string): Promise<string> {
  const rest: string[] = [];
  let current = fsPath;
  let links = 0;
  for (;;) {
    try {
      return path.join(await realpath(current), ...rest.reverse());
    } catch (error) {
      const parent = path.dirname(current);
      if (!isMissing(error) || parent === current) {
        throw checkError(fsPath, error.message);
      }
      const link = await readLink(fsPath, current);
      if (link !== undefined) {
        if (++links > MAX_LINKS) {
          throw checkError(fsPath, 'too many links');
        }
        // Not normalized: the native resolution handles a `..` of the target.
        current = path.isAbsolute(link) ? link : `${parent}${path.sep}${link}`;
        continue;
      }
      rest.push(path.basename(current));
      current = parent;
    }
  }
}
