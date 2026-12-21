import { Readable, Writable } from 'stream';
import FileSystem, {
  FileEntry,
  FileType,
  FileStats,
  FileOption,
} from './fileSystem';
import RemoteFileSystem from './remoteFileSystem';
import { SSHClient } from '../remote-client';
import { OnEnd } from '../endEvent';
import { openGuarded, OpenGuard } from '../remote-client/openHandleLimit';

type FileHandle = Buffer;

interface SFTPFileDescriptor {
  handle: FileHandle;
  path: string;
}

interface WriteStream extends Writable {
  handle: Buffer;
  path: string;
  flags: string;
  mode: number;
  close(): void;
}

function toSimpleFileMode(mode: number) {
  return mode & parseInt('777', 8);
}

export default class SFTPFileSystem extends RemoteFileSystem {
  get sftp() {
    return this.getClient().getFsClient();
  }

  toFileStat(stat): FileStats {
    return {
      type: FileSystem.getFileTypecharacter(stat),
      mode: toSimpleFileMode(stat.mode),
      size: stat.size,
      mtime: this.toLocalTime(stat.mtime * 1000),
      atime: this.toLocalTime(stat.atime * 1000),
    };
  }

  toFileEntry(fullPath, item): FileEntry {
    return {
      fspath: fullPath,
      name: item.filename,
      ...this.toFileStat(item.attrs),
    };
  }

  _createClient(option) {
    return new SSHClient(option);
  }

  // With `limitOpenFilesOnRemote`, an opening can wait for a free handle. It is
  // checked again when it is sent, and given up while it waits.
  private _openGuard?: OpenGuard;

  guardedBy(check: () => void, onInactive?: OnEnd): this {
    const view = super.guardedBy(check);
    view._openGuard = {
      beforeSend: this.refusingWhenClosed(check),
      onInactive,
    };
    return view;
  }

  lstat(path: string): Promise<FileStats> {
    return new Promise((resolve, reject) => {
      this.sftp.lstat(path, (err, stat) => {
        if (err) {
          reject(err);
          return;
        }

        resolve(this.toFileStat(stat));
      });
    });
  }

  open(
    path: string,
    flags: string,
    mode?: number
  ): Promise<SFTPFileDescriptor> {
    return new Promise((resolve, reject) => {
      openGuarded(
        this.sftp,
        [path, flags, mode],
        (err, handle) => {
          if (err) {
            return reject(err);
          }

          resolve({
            path,
            handle,
          });
        },
        this._openGuard
      );
    });
  }

  close(fd: SFTPFileDescriptor): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.close(fd.handle, err => {
        if (err) {
          reject(err);
          return;
        }

        resolve();
      });
    });
  }

  fstat(fd: SFTPFileDescriptor): Promise<FileStats> {
    return new Promise((resolve, reject) => {
      this.sftp.fstat(fd.handle, (err, stat) => {
        if (err) {
          // Try stat() for sftp servers that may not support fstat() for
          // whatever reason
          // see WriteStream.prototype.open in ssh2-streams.
          this.sftp.stat(fd.path, (_err, _stat) => {
            if (_err) {
              reject(err);
              return;
            }

            resolve(this.toFileStat(_stat));
          });
          return;
        }

        resolve(this.toFileStat(stat));
      });
    });
  }

  futimes(fd: SFTPFileDescriptor, atime: number, mtime: number): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.futimes(
        fd.handle,
        this.toRemoteTimeInSecnonds(atime),
        this.toRemoteTimeInSecnonds(mtime),
        err => {
          if (err) {
            reject(err);
            return;
          }

          resolve();
        }
      );
    });
  }

  // `canFallBack` tells whether chmod may still be tried when fchmod fails.
  fchmod(fd: SFTPFileDescriptor, mode: number, canFallBack: () => boolean = () => true): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.fchmod(fd.handle, mode, err => {
        if (err) {
          if (!canFallBack()) {
            reject(err);
            return;
          }
          // Try chmod() for sftp servers that may not support fchmod() for
          // whatever reason
          // see WriteStream.prototype.open in ssh2-streams.
          this.sftp.chmod(fd.path, mode, _err => {
            if (_err) {
              reject(err);
              return;
            }

            resolve();
          });
          return;
        }

        resolve();
      });
    });
  }

  async chmod(path: string, mode: number): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.chmod(path, mode, err => {
        if(err) {
          reject(err)
          return
        }
        resolve();
      });
    })
  }

  // A dropped connection fails its streams: a stream that waits for its reader
  // or its source sends no request, and would never end. A stream that ended
  // or failed leaves the connection: ssh2 does not close a stream whose file
  // the caller keeps open (`autoClose: false`).
  private failWhenDropped(stream: Readable | Writable) {
    const leave = this.onDropped(error => stream.destroy(error));
    ['end', 'finish', 'error', 'close'].forEach(event => stream.once(event, leave));
  }

  // Resolves once the remote file is open: a file that cannot be opened
  // rejects, so a transfer does not touch its target.
  get(path, option?: FileOption & { handle?: Buffer }): Promise<Readable> {
    return new Promise((resolve, reject) => {
      // const opt = { ...option, autoDestroy: false };
      try {
        // const stream = this.sftp.createReadStream(path, opt);
        const stream = this.sftp.createReadStream(path, option);
        // ssh2 emits an error before it closes the stream: when it comes
        // before a reader listens (a file that is gone, or a read that fails
        // just after the opening), it would be thrown and the stream left
        // open. Keep the first one for the writer, and take the next ones,
        // such as a failed close. The readers still get them.
        stream.on('error', error => {
          FileSystem.recordSourceFailure(stream, error);
          reject(error);
        });
        this.failWhenDropped(stream);
        // A file that is already open emits no `open`.
        if (option && Buffer.isBuffer(option.handle)) {
          resolve(stream);
          return;
        }
        stream.once('open', () => resolve(stream));
      } catch (err) {
        reject(err);
      }
    });
  }

  rename(srcPath: string, destPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.rename(srcPath, destPath, err => {
        if (err) {
          return reject(err);
        }

        resolve();
      });
    });
  }

  // See: https://github.com/mscdex/ssh2/issues/1054
  renameAtomic(srcPath: string, destPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.ext_openssh_rename(srcPath, destPath, err => {
        if (err) {
          return reject(err);
        }

        resolve();
      });
    });
  }

  async put(input: Readable, path, option?: FileOption): Promise<void> {
    const failure = FileSystem.refuseFailedSource(input);
    if (failure) {
      throw failure;
    }
    if (option && option.fd) {
      const fd = option.fd as SFTPFileDescriptor;
      // const opt = { ...option, handle: fd.handle, autoDestroy: false };
      const opt = { ...option, handle: fd.handle };
      delete opt.fd;

      if (opt.mode) {
        // mode will get ignored if handle passed in.
        // call chmod manunally.
        try {
          // The source can fail meanwhile: the mode is then left alone.
          await this.fchmod(fd, opt.mode, () => !FileSystem.sourceFailure(input));
        } catch {
          // ignore error
        }
      }

      return this._put(input, path, opt);
    }

    return this._put(input, path, option);
  }

  readlink(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.sftp.readlink(path, (err, linkString) => {
        if (err) {
          reject(err);
          return;
        }

        resolve(linkString);
      });
    });
  }

  symlink(targetPath: string, path: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.sftp.symlink(targetPath, path, err => {
        if (err) {
          reject(err);
        }
        resolve();
      });
    });
  }

  mkdir(dir: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.sftp.mkdir(dir, err => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  async ensureDir(dir: string): Promise<void> {
    // test is root path
    // win: c:/, c://, c:\, c:\\
    // *nix: /
    if (dir === '/' || dir.match(/^[a-zA-Z]:(\/|\\)\1?$/)) {
      return;
    }

    let err;
    try {
      await this.mkdir(dir);
      return;
    } catch (error) {
      // avoid nested code block
      err = error;
    }

    switch (err.code) {
      case 2:
        const parentPath = this.pathResolver.dirname(dir);
        if (parentPath === dir) throw err;
        await this.ensureDir(parentPath);
        await this.mkdir(dir);
        break;

      // In the case of any other error, just see if there's a dir
      // there already.  If so, then hooray!  If not, then something
      // is borked.
      default:
        try {
          const stat = await this.lstat(dir);
          if (stat.type !== FileType.Directory) throw err;
        } catch {
          // if the stat fails, then that's super weird.
          // let the original error be the failure reason
          throw err;
        }
        break;
    }
  }

  list(dir: string, { showHiddenFiles = true } = {}): Promise<FileEntry[]> {
    return new Promise((resolve, reject) => {
      this.sftp.readdir(dir, (err, result) => {
        if (err) {
          reject(err);
          return;
        }

        const fileEntries = result.map(item =>
          this.toFileEntry(this.pathResolver.join(dir, item.filename), item)
        );
        resolve(fileEntries);
      });
    });
  }

  unlink(path: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.sftp.unlink(path, err => {
        if (err) {
          reject(err);
          return;
        }

        resolve();
      });
    });
  }

  // ssh2 lists a folder with several commands, and sends the last one even if the
  // connection is closed: it is never answered. The end of the connection can
  // also overtake an answer here, as the deletions that follow would be refused.
  private listToDelete(path: string): Promise<FileEntry[]> {
    return new Promise((resolve, reject) => {
      const leaveClient = this.getClient().onEnd(reject);
      this.list(path).then(
        fileEntries => {
          leaveClient();
          resolve(fileEntries);
        },
        err => {
          leaveClient();
          reject(err);
        }
      );
    });
  }

  // OpenSSH refuses itself to rename onto an existing file.
  protected async listForRename(dir: string): Promise<FileEntry[]> {
    try {
      return await this.listToDelete(dir);
    } catch (error) {
      // `2` is the status of SFTP for a file that does not exist.
      if (error && error.code === 2) {
        return [];
      }
      throw error;
    }
  }

  rmdir(path: string, recursive: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!recursive) {
        this.sftp.rmdir(path, err => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
        return;
      }

      this.listToDelete(path).then(
        fileEntries => {
          if (!fileEntries.length) {
            this.rmdir(path, false).then(resolve, e => {
              reject(e);
            });
            return;
          }

          const rmPromises = fileEntries.map(file => {
            if (file.type === FileType.Directory) {
              return this.rmdir(file.fspath, true);
            }
            return this.unlink(file.fspath);
          });

          Promise.all(rmPromises)
            .then(() => this.rmdir(path, false))
            .then(resolve, e => {
              // BUG just reject will occur weird bug.
              reject(e);
            });
        },
        err => {
          reject(err);
        }
      );
    });
  }

  private _put(
    input: Readable,
    path,
    option?: {
      flags?: string;
      encoding?: string;
      mode?: number;
      autoClose?: boolean;
      handle?: FileHandle;
    }
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const failure = FileSystem.refuseFailedSource(input);
      if (failure) {
        return reject(failure);
      }
      const writer: WriteStream = this.sftp.createWriteStream(path, option);
      // ssh2 can emit more than one error, for example when a dropped
      // connection fails the opening of a file to append to: take them all.
      writer.on('error', reject).once('finish', resolve); // transffered
      // A source that sends nothing more would keep the upload waiting.
      this.failWhenDropped(writer);

      input.once('error', err => {
        reject(err);
        writer.end();
      });
      input.pipe(writer);
    });
  }
}
