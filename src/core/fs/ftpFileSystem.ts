import * as PQueue from 'p-queue';
import { PassThrough, Readable } from 'stream';
import { Logger } from '../ports';
import FileSystem, { FileEntry, FileType, FileStats, FileOption } from './fileSystem';
import RemoteFileSystem, { RFSOption } from './remoteFileSystem';
import { FTPClient } from '../remote-client';
import { hasLineBreakOrNul } from '../remote-client/ftpClient';
import { OnEnd } from '../endEvent';

interface FtpFileHandle {
  path: string;
  flags: string;
  mode?: number;
}

const numMap = {
  r: 4,
  w: 2,
  x: 1,
};

function toNumMode(rightObj) {
  // some ftp server would reusult rightObj undefined.
  if (!rightObj) return 0o666;

  const modeStr = Object.keys(rightObj).reduce((modeStr, key) => {
    const rightStr = rightObj[key];
    let cur = 0;
    for (const char of rightStr) {
      cur += numMap[char];
    }
    return modeStr + cur;
  }, '');

  return parseInt(modeStr, 8);
}

// FTP sends a path in a line of text: a path with a line break or a NUL would
// send another command, or another path.
function assertSendable(...paths: string[]) {
  const path = paths.find(hasLineBreakOrNul);
  if (path !== undefined) {
    throw new Error(
      `FTP cannot send the path ${JSON.stringify(path)}: it contains a line break or NUL`
    );
  }
}

// The library lets the content of a download flow as soon as it gives its
// stream, and a reader that starts later loses the start of the file. Read
// it at once into a stream that holds it until it is read: the download
// waits while that stream is full. Ending that stream early aborts the
// download.
function readAtOnce(download: Readable): Readable {
  const content = new PassThrough();
  // An abort or an error can come before the reader listens: it must not
  // throw, and the reader gets the error of the download once it listens.
  content.on('error', () => undefined);
  let isListened = false;
  let failure: Error | undefined;
  const fail = () => {
    if (failure && !content.destroyed) {
      content.destroy(failure);
    }
  };
  download.on('error', error => {
    failure = failure || error;
    // A writer that does not listen yet must know it.
    FileSystem.recordSourceFailure(content, error);
    if (isListened) {
      fail();
    }
  });
  content.on('close', () => {
    if (!download.readableEnded) {
      FileSystem.abortReadableStream(download);
    }
  });
  download.pipe(content);
  content.on('newListener', event => {
    if (event === 'error' && !isListened) {
      isListened = true;
      process.nextTick(fail);
    }
  });
  return content;
}

// The deletion of a folder by the library sends several commands. Call `check`
// before each of them, in the same turn of the queue.
function guardRemoval(ftp, check: () => void) {
  const guarded = Object.create(ftp);
  const guard = (cb: (err: Error) => void, send: () => void) => {
    try {
      check();
    } catch (error) {
      cb(error);
      return;
    }
    send();
  };
  // The commands themselves belong to the real client, which keeps their state.
  guarded.list = (path, cb) => ftp.list(path, cb);
  guarded.delete = (path, cb) => guard(cb, () => ftp.delete(path, cb));
  guarded.rmdir = (path, ...args) => {
    const cb = args.pop();
    if (args[0]) {
      guard(cb, () => ftp.rmdir.call(guarded, path, true, cb));
    } else {
      guard(cb, () => ftp.rmdir(path, cb));
    }
  };
  return guarded;
}

type FTPFileSystemOption = RFSOption & {
  logger: Logger;
};

export default class FTPFileSystem extends RemoteFileSystem {
  private readonly logger: Logger;
  private _supportMFMT: boolean = true;

  constructor(pathResolver, option: FTPFileSystemOption) {
    super(pathResolver, option);
    this.logger = option.logger;
  }

  static getFileType(type) {
    if (type === 'd') {
      return FileType.Directory;
    } else if (type === '-') {
      return FileType.File;
    } else if (type === 'l') {
      return FileType.SymbolicLink;
    } else {
      return FileType.Unknown;
    }
  }

  private queue: any = new PQueue({ concurrency: 1 });

  // The commands wait for the previous ones, of any user of the connection.
  guardedBy(check: () => void, onInactive?: OnEnd): this {
    const view = super.guardedBy(check);
    const guard = this.refusingWhenClosed(check);
    view.queue = {
      add: async task => {
        guard();
        return new Promise((resolve, reject) => {
          // The previous commands may never be answered.
          const subscriptions: (() => void)[] = [];
          const leave = () => subscriptions.forEach(unsubscribe => unsubscribe());
          const giveUp = (error: Error) => {
            leave();
            reject(error);
          };
          subscriptions.push(this.getClient().onEnd(giveUp));
          if (onInactive) {
            subscriptions.push(onInactive(giveUp));
          }
          this.queue
            .add(async () => {
              leave();
              guard();
              return task();
            })
            .then(resolve, reject);
        });
      },
    };
    Object.defineProperty(view, 'removalClient', { get: () => guardRemoval(this.ftp, guard) });
    return view;
  }

  private get removalClient() {
    return this.ftp;
  }

  // The library drops the commands of a closed connection without an answer.
  // Its answer and the end of the connection settle the promise as they come, so
  // the first of them counts, however long its callers take to be notified.
  private answerOf(send: (cb: (err?: Error | null) => void) => void): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const leaveClient = this.getClient().onEnd(reject);
      send(err => {
        leaveClient();
        if (err) {
          reject(err);
          return;
        }

        resolve();
      });
    });
  }

  get ftp() {
    return this.getClient().getFsClient();
  }

  toFileStat(stat): FileStats {
    const mtime = this.toLocalTime(stat.date.getTime());
    return {
      type: FTPFileSystem.getFileType(stat.type),
      mode: toNumMode(stat.rights), // Caution: windows will always get 0o666
      size: stat.size,
      mtime,
      atime: mtime,
      target: stat.target,
    };
  }

  toFileEntry(fullPath, stat): FileEntry {
    return {
      fspath: fullPath,
      name: stat.name,
      ...this.toFileStat(stat),
    };
  }

  _createClient(option) {
    return new FTPClient(option);
  }

  async lstat(path: string): Promise<FileStats> {
    // The listing of the parent would not tell why the name cannot be found.
    assertSendable(path);
    if (path === '/') {
      return {
        type: FileType.Directory,
        mode: 0o666,
        size: 0,
        mtime: 0,
        atime: 0,
      };
    }

    const parentPath = this.pathResolver.dirname(path);
    const nameIdentity = this.pathResolver.basename(path);
    const stats = await this.list(parentPath);

    const fileStat = stats.find(ns => ns.name === nameIdentity);

    if (!fileStat) {
      throw new Error('file not exist');
    }

    return fileStat;
  }

  open(path: string, flags: string, mode?: number): Promise<FtpFileHandle> {
    return Promise.resolve({
      path,
      flags,
      mode,
    });
  }

  close(_fd: FtpFileHandle): Promise<void> {
    return Promise.resolve();
  }

  fstat(fd: FtpFileHandle): Promise<FileStats> {
    return this.lstat(fd.path);
  }

  async futimes(fd: FtpFileHandle, _atime: number, mtime: number): Promise<void> {
    // A path that cannot be sent is not an MFMT that the server does not support.
    assertSendable(fd.path);
    if (!this._supportMFMT) return;

    return this.atomicSetLastMod(fd.path, new Date(mtime * 1000)).catch(_ => {
      this.logger.info('Don\'t Support MFMT');
      this._supportMFMT = false;
    });
  }

  async get(path, _option?: FileOption): Promise<Readable> {
    const stream = await this.atomicGet(path);

    if (!stream) {
      throw new Error('create ReadStream failed');
    }

    return stream;
  }

  async chmod(path: string, mode: number): Promise<void> {
    assertSendable(path);
    const command = `CHMOD ${mode.toString(8)} ${path}`;
    return await this.atomicSite(command);
  }

  async put(input: Readable, path, _option?: FileOption): Promise<void> {
    try {
      assertSendable(path);
    } catch (error) {
      // Nothing reads it when the command is refused.
      input.destroy();
      throw error;
    }
    const failure = FileSystem.refuseFailedSource(input);
    if (failure) {
      throw failure;
    }
    let inputError: Error | undefined;
    // An ABOR is sent at once, whatever the current command: only the upload
    // that is being sent may send one. A source that fails before is refused
    // when the turn comes; one that fails after has nothing to abort.
    let isSending = false;
    input.once('error', err => {
      inputError = err;
      if (!isSending) {
        return;
      }
      this.ftp.abort(abortErr => {
        if (abortErr) {
          this.logger.error(abortErr, 'fail to abort');
        }
      });
    });

    try {
      await this.atomicPut(input, path, sending => {
        isSending = sending;
      });
    } catch (error) {
      // Nothing reads it when the command is refused.
      input.destroy();
      throw inputError || error;
    }
    // The library ends without an error a command that the abort stopped before
    // it sent anything: the file was not written.
    if (inputError) {
      throw inputError;
    }
  }

  readlink(path: string): Promise<string> {
    return this.lstat(path).then(stat => stat.target!);
  }

  symlink(_targetPath: string, _path: string): Promise<void> {
    // TO-DO implement
    return Promise.resolve();
  }

  async mkdir(dir: string): Promise<void> {
    return await this.atomicMakeDir(dir);
  }

  async ensureDir(dir: string): Promise<void> {
    assertSendable(dir);
    return await this._ensureDir(dir, true);
  }

  async _ensureDir(dir: string, checkExistFirst: boolean): Promise<void> {
    // check if exist first.
    // `ls` command can't make sure to return dotfiles, so this not work for dotfiles,
    // cause ftp don't return distinct error code for dir not exists and dir exists
    if (checkExistFirst) {
      let stat;
      try {
        stat = await this.lstat(dir);
      } catch {
        // ignore error
      }

      if (stat) {
        if (stat.type !== FileType.Directory) {
          this.logger.error(`${dir} (type = ${stat.type})is not a directory`);
          throw new Error(`${dir} is not a valid directory path`);
        }

        return;
      }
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
      case 550:
        // Hooray, exists!
        if (err.message.toLowerCase().indexOf('file exists') >= 0) {
          return;
        }

        const parentPath = this.pathResolver.dirname(dir);
        // We are trying to create the root dir, something must go wrong.
        if (parentPath === dir) {
          throw err;
        }

        // If goes here, we can assume the file doesn't exist
        await this._ensureDir(parentPath, false);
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

  /**
   * With `strict`, a listing that may be incomplete is an error: the library
   * gives no result when the listing is aborted, and a line that it fails to
   * parse would hide an entry. A sync must not take a missing entry for one
   * that does not exist.
   */
  async list(
    dir: string,
    { showHiddenFiles = false, strict = false } = {}
  ): Promise<FileEntry[]> {
    // -al flag only get partially support
    const stats = await this.atomicList(dir);
    return this.toEntries(dir, stats, strict);
  }

  private toEntries(dir: string, stats: any[] | undefined, strict: boolean): FileEntry[] {
    if (!Array.isArray(stats)) {
      if (strict) {
        throw new Error(`The listing of ${dir} is incomplete`);
      }
      return [];
    }

    // item will be a string if ftp fail to parse it (https://github.com/liximomo/vscode-sftp/issues/308)
    // we simply ignore it by check whether it has a name property
    if (strict && stats.some(item => !item || !item.name)) {
      throw new Error(`The listing of ${dir} has an entry that cannot be read`);
    }

    return stats
      .filter(item => item.name && item.name !== '.' && item.name !== '..')
      .map(item => this.toFileEntry(this.pathResolver.join(dir, item.name), item));
  }

  protected get listingCanHideNames(): boolean {
    return true;
  }

  // Some servers refuse to list a folder that does not exist (550). This first
  // check takes it for an empty folder: the check that comes just before the
  // rename does not, and the folder of the destination exists by then.
  protected async listForRename(dir: string): Promise<FileEntry[]> {
    try {
      return await this.list(dir, { strict: true });
    } catch (error) {
      if (error && error.code === 550) {
        return [];
      }
      throw error;
    }
  }

  // The check and the rename take a single turn of the queue: no change of
  // another operation comes between them. The server replaces the destination of
  // a rename.
  async renameNoReplace(src: string, dest: string, onSend?: () => void): Promise<void> {
    assertSendable(src, dest);
    const task = async () => {
      const resolver = this.pathResolver;
      const srcEntries = await this.listNow(resolver.dirname(src));
      this.assertCanContinue();
      const destEntries = await this.listNow(resolver.dirname(dest));
      this.assertRenameAllowed(src, dest, srcEntries, destEntries);
      this.assertCanContinue();
      if (onSend) {
        onSend();
      }
      // The library sends RNTO on the answer to RNFR.
      await this.answerOf(cb => this.ftp.rename(src, dest, cb));
    };

    return this.queue.add(task);
  }

  // A strict listing sent within the current turn of the queue. The library drops
  // the commands of a closed connection without an answer.
  private listNow(dir: string): Promise<FileEntry[]> {
    return new Promise<FileEntry[]>((resolve, reject) => {
      assertSendable(dir);
      const leaveClient = this.getClient().onEnd(reject);
      this.ftp.list(dir, (err, stats) => {
        leaveClient();
        if (err) {
          reject(err);
          return;
        }
        try {
          resolve(this.toEntries(dir, stats, true));
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  async unlink(path: string): Promise<void> {
    return await this.atomicDeleteFile(path);
  }

  async rmdir(path: string, recursive: boolean): Promise<void> {
    return await this.atomicRemoveDir(path, recursive);
  }

  async rename(srcPath: string, destPath: string): Promise<void> {
    return await this.renameAtomic(srcPath, destPath);
  }

  async renameAtomic(srcPath: string, destPath: string): Promise<void> {
    assertSendable(srcPath, destPath);
    const task = () =>
      new Promise<void>((resolve, reject) => {
        this.ftp.rename(srcPath, destPath, err => {
          if (err) {
            return reject(err);
          }

          resolve();
        });
      });

    return this.queue.add(task);
  }

  // The result is undefined when the listing is aborted.
  private async atomicList(path: string): Promise<any[] | undefined> {
    assertSendable(path);
    const task = () =>
      new Promise<any[] | undefined>((resolve, reject) => {
        this.ftp.list(path, (err, stats) => {
          if (err) {
            return reject(err);
          }

          resolve(stats);
        });
      });

    return this.queue.add(task);
  }

  private async atomicGet(path: string): Promise<Readable> {
    assertSendable(path);
    const task = () =>
      new Promise<Readable>((resolve, reject) => {
        this.ftp.get(path, (err, stream) => {
          if (err) {
            return reject(err);
          }

          resolve(stream && readAtOnce(stream));
        });
      });

    return this.queue.add(task);
  }

  private async atomicPut(
    input: Readable,
    path: string,
    setSending: (isSending: boolean) => void
  ): Promise<void> {
    assertSendable(path);
    const task = () =>
      new Promise<void>((resolve, reject) => {
        // The source can fail while the upload waits for the connection: the
        // library would then wait for it forever.
        const failure = FileSystem.refuseFailedSource(input);
        if (failure) {
          return reject(failure);
        }
        setSending(true);
        this.ftp.put(input, path, err => {
          setSending(false);
          if (err) {
            return reject(err);
          }

          resolve();
        });
      });

    return this.queue.add(task);
  }

  private async atomicDeleteFile(path: string): Promise<void> {
    assertSendable(path);
    const task = () => this.answerOf(cb => this.ftp.delete(path, cb));

    return this.queue.add(task);
  }

  private async atomicMakeDir(path: string): Promise<void> {
    assertSendable(path);
    const task = () =>
      new Promise<void>((resolve, reject) => {
        this.ftp.mkdir(path, err => {
          if (err) {
            return reject(err);
          }

          resolve();
        });
      });

    return this.queue.add(task);
  }

  private async atomicRemoveDir(
    path: string,
    recursive: boolean
  ): Promise<void> {
    assertSendable(path);
    const task = () => this.answerOf(cb => this.removalClient.rmdir(path, recursive, cb));

    return this.queue.add(task);
  }

  private async atomicSite(command: string): Promise<void> {
    const task = () => this.answerOf(cb => this.ftp.site(command, cb));

    return this.queue.add(task);
  }

  private async atomicSetLastMod(path: string, date: Date): Promise<void> {
    assertSendable(path);
    const task = () =>
      new Promise<void>((resolve, reject) => {
        this.ftp.setLastMod(path, date, err => {
          if (err) {
            return reject(err);
          }

          resolve();
        });
      });

    return this.queue.add(task);
  }
}
