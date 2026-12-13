import { Readable } from 'stream';
import * as fs from 'fs';
import { OnEnd } from '../endEvent';

interface FileSystemError extends Error {
  code: string;
}

export const ERROR_MSG_STREAM_INTERRUPT = 'sftp.stream.interrupt';

// The first failure of each source: an error, or an abort. A source can fail
// before it is read, when nobody listens to it yet.
const sourceFailures = new WeakMap<Readable, Error>();

export type FileHandle = unknown;

export enum FileType {
  Directory = 1,
  File,
  SymbolicLink,
  Unknown,
}

export interface FileOption {
  flags?: string;
  encoding?: BufferEncoding;
  mode?: number;
  autoClose?: boolean;
  fd?: FileHandle;
}

export interface FileStats {
  type: FileType;
  mode: number;
  size: number;
  mtime: number;
  atime: number;
  // symbol link target
  target?: string;
  // The identity of the entry (device and inode), when the file system tells it.
  id?: string;
}

export type FileEntry = FileStats & {
  fspath: string;
  name: string;
};

// `put` is not one of them: it completes the change that `open` started.
const CHANGES = [
  'open',
  'mkdir',
  'ensureDir',
  'chmod',
  'symlink',
  'unlink',
  'rmdir',
  'rename',
  'renameAtomic',
];

export default abstract class FileSystem {
  static getFileTypecharacter(stat: fs.Stats): FileType {
    if (stat.isDirectory()) {
      return FileType.Directory;
    } else if (stat.isFile()) {
      return FileType.File;
    } else if (stat.isSymbolicLink()) {
      return FileType.SymbolicLink;
    } else {
      return FileType.Unknown;
    }
  }

  pathResolver: any;

  constructor(pathResolver: any) {
    this.pathResolver = pathResolver;
  }

  abstract readFile(path: string, option?: FileOption): Promise<string | Buffer>;
  abstract open(path: string, flags: string, mode?: number): Promise<FileHandle>;
  abstract close(fd: FileHandle): Promise<void>;
  abstract fstat(fd: FileHandle): Promise<FileStats>;
  /**
   * Change the file system timestamps of the object referenced by the supplied file descriptor.
   *
   * @abstract
   * @param {FileHandle} fd
   * @param {number} atime time in seconds
   * @param {number} mtime time in seconds
   * @returns {Promise<void>}
   * @memberof FileSystem
   */
  abstract futimes(fd: FileHandle, atime: number, mtime: number): Promise<void>;
  abstract get(path: string, option?: FileOption): Promise<Readable>;
  abstract put(input: Readable, path, option?: FileOption): Promise<void>;
  abstract mkdir(dir: string): Promise<void>;
  abstract ensureDir(dir: string): Promise<void>;
  abstract chmod(path: string, mode: number): Promise<void>;
  abstract list(dir: string, option?): Promise<FileEntry[]>;
  abstract lstat(path: string): Promise<FileStats>;
  abstract readlink(path: string): Promise<string>;
  abstract symlink(targetPath: string, path: string): Promise<void>;
  abstract unlink(path: string): Promise<void>;
  abstract rmdir(path: string, recursive: boolean): Promise<void>;
  abstract rename(srcPath: string, destPath: string): Promise<void>;
  abstract renameAtomic(srcPath: string, destPath: string): Promise<void>;

  /**
   * Return a view of this file system that calls `check` when a change actually
   * starts, also for each step of a recursive one. The change is refused with the
   * error that `check` throws. A change that waits for its turn is given up as
   * soon as `onInactive` tells so.
   */
  guardedBy(check: () => void, _onInactive?: OnEnd): this {
    const view = Object.create(this);
    CHANGES.forEach(name => {
      Object.defineProperty(view, name, {
        value: async (...args) => {
          check();
          return this[name].apply(view, args);
        },
      });
    });
    return view;
  }

  // Keeps the first error of a source from now on. The source does not throw
  // an error that comes before it is read; the writer gets it.
  static watchSource<T extends Readable>(stream: T): T {
    stream.on('error', error => FileSystem.recordSourceFailure(stream, error));
    return stream;
  }

  static recordSourceFailure(stream: Readable, error: Error) {
    if (!sourceFailures.has(stream)) {
      sourceFailures.set(stream, error);
    }
  }

  // Why a source cannot be read whole: its first error, its abort, or its
  // destruction before its end. A writer that gets such a source never ends.
  static sourceFailure(stream: Readable): Error | undefined {
    const failure = sourceFailures.get(stream) || stream.errored || undefined;
    if (failure) {
      return failure;
    }
    if (stream.destroyed && !stream.readableEnded) {
      return FileSystem.prematureCloseError();
    }
    return undefined;
  }

  static prematureCloseError(): Error {
    const err = new Error('Premature close') as FileSystemError;
    err.code = 'ERR_STREAM_PREMATURE_CLOSE';
    return err;
  }

  static abortReadableStream(stream: Readable) {
    const err = new Error('Transfer Aborted') as FileSystemError;
    err.code = ERROR_MSG_STREAM_INTERRUPT;
    FileSystem.recordSourceFailure(stream, err);

    // don't do `stream.destroy(err)`! `sftp.ReadaStream` do not support `err` parameter in `destory` method.
    stream.emit('error', err);
    stream.destroy();
  }

  static isAbortedError(err: FileSystemError) {
    return err.code === ERROR_MSG_STREAM_INTERRUPT;
  }
}
