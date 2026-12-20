import * as fs from 'fs';
import { RealPath } from './realPath';

// The largest file that the command line interface reads.
export const MAX_FILE_SIZE = 1024 * 1024;

// Opens a file without following a link in its last component and without
// waiting on a FIFO. The constants that a system lacks count for nothing.
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

// Why a file is not read. Its message names no path and quotes no content.
export class ReadRefused extends Error {}

// Reads the file at a real path computed by realPathOf. The file must still
// be the one that was checked (same device and inode), be a regular file and
// hold at most MAX_FILE_SIZE bytes. With `refusePrivateKey`, a file that holds
// a private key is refused, so that its content is never kept: for the files
// that a configuration names (ignore file, SSH config), not for sftp.json,
// which can hold a key in its `privateKey` option.
export function readRegularFile(real: RealPath, refusePrivateKey: boolean): string {
  const checked = real.stats;
  if (!real.exists || !checked) {
    throw new ReadRefused('the file does not exist');
  }
  if (!checked.isFile()) {
    throw new ReadRefused('it is not a regular file');
  }
  if (checked.size > MAX_FILE_SIZE) {
    throw new ReadRefused('the file is too large');
  }

  let fd: number;
  try {
    fd = fs.openSync(real.path, OPEN_FLAGS);
  } catch (error) {
    throw new ReadRefused(`the file cannot be opened (${error.code || 'error'})`);
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== checked.dev || opened.ino !== checked.ino) {
      throw new ReadRefused('the file changed while it was checked');
    }
    const buffer = Buffer.alloc(MAX_FILE_SIZE + 1);
    let length = 0;
    for (;;) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) {
        break;
      }
      length += count;
      if (length > MAX_FILE_SIZE) {
        throw new ReadRefused('the file is too large');
      }
    }
    const content = buffer.toString('utf8', 0, length);
    if (refusePrivateKey && PRIVATE_KEY.test(content)) {
      throw new ReadRefused('the file holds a private key');
    }
    return content;
  } catch (error) {
    if (error instanceof ReadRefused) {
      throw error;
    }
    throw new ReadRefused(`the file cannot be read (${error.code || 'error'})`);
  } finally {
    fs.closeSync(fd);
  }
}
