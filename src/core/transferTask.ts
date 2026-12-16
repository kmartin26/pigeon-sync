import { Readable } from 'stream';
import { FileSystem, FileType } from './fs';
import { ERROR_MSG_STREAM_INTERRUPT } from './fs/fileSystem';
import { Task } from './scheduler';
import EndEvent, { OnEnd } from './endEvent';
import { Logger } from './ports';

let hasWarnedModifedTimePermission = false;

export enum TransferDirection {
  LOCAL_TO_REMOTE = 'local ➞ remote',
  REMOTE_TO_LOCAL = 'remote ➞ local',
}

interface FileHandle {
  fsPath: string;
  fileSystem: FileSystem;
}

// Write to a new temporary file, and replace the target only once the whole
// file is written and `verify` accepts it. The target keeps its content when
// the source fails to be read.
export interface SafeReplaceOption {
  tempFsPath: string;
  // The mode of the file that is replaced. A new file gets the default mode of
  // the target file system.
  mode?: number;
  // Throws when nothing must be written any more, before the temporary file.
  beforeWrite?: () => Promise<void>;
  // Throws when the target must not be replaced any more.
  verify: () => Promise<void>;
  // Moves the temporary file to the target. A rename by default.
  publish?: () => Promise<void>;
}

export interface TransferOption {
  atime: number;
  mtime: number;
  mode?: number;
  filePerm?: number;
  dirPerm?: number;
  fallbackMode?: number;
  perserveTargetMode: boolean;
  useTempFile?: boolean;
  openSsh?: boolean;
  safeReplace?: SafeReplaceOption;
  // Throws when the target must not be written, just before it is created or
  // opened. Not used with `safeReplace`, which has its own checks.
  beforeWrite?: () => Promise<void>;
  // The file is written only if it does not exist yet. A file that is left
  // after a failure is not removed: it may not be the one of this transfer.
  exclusive?: boolean;
}

interface FileOption {
  mode?: number;
}

function transferSymlink(
  src: string,
  des: string,
  srcFs: FileSystem,
  desFs: FileSystem,
  option: FileOption,
  // Throws when the link must not be created, just before its creation.
  beforeCreate?: () => Promise<void>
): Promise<void> {
  return srcFs.readlink(src).then(async targetPath => {
    if (beforeCreate) {
      await beforeCreate();
    }
    return desFs.symlink(targetPath, des).catch(async err => {
      // A link that exists already is a success only if it is the same link.
      // SFTP uses `4` for any failure, not only for an existing file.
      if (err.code === 4 || err.code === 'EEXIST') {
        const existing = await desFs.readlink(des).catch(() => undefined);
        if (existing === targetPath) {
          return;
        }
      }
      throw err;
    });
  });
}

function cancelledError(): Error {
  const err = new Error('Transfer Aborted') as Error & { code: string };
  err.code = ERROR_MSG_STREAM_INTERRUPT;
  return err;
}

// Follows the failures of a source from now on. Gives its first one: one that
// it had already, or the first error it emits, which can be the abort of a
// cancellation. A failure that comes before a cancellation comes first.
function followFailure(handle: Readable): () => Error | undefined {
  let failure = FileSystem.sourceFailure(handle);
  handle.on('error', error => {
    failure = failure || error;
  });
  return () => failure;
}

const abandoned = new WeakSet<Readable>();

// Aborts a source that will not be read. Only once: each abort emits an error.
function abandon(handle: Readable) {
  if (abandoned.has(handle)) {
    return;
  }
  abandoned.add(handle);
  handle.on('error', () => undefined);
  FileSystem.abortReadableStream(handle);
}

export default class TransferTask implements Task {
  readonly fileType: FileType;
  private readonly _srcFsPath: string;
  private readonly _targetFsPath: string;
  private readonly _srcFs: FileSystem;
  private readonly _targetFs: FileSystem;
  private readonly _transferDirection: TransferDirection;
  private readonly _TransferOption: TransferOption;
  private readonly _assertActive?: () => void;
  private readonly _onInactive?: OnEnd;
  private readonly _logger: Logger;
  private readonly _cancellation = new EndEvent();
  private _handle: Readable;
  private _cancelled: boolean;
  // private _fileStatus: FileStatus;

  constructor(
    src: FileHandle,
    target: FileHandle,
    option: {
      fileType: FileType;
      transferDirection: TransferDirection;
      transferOption: TransferOption;
      // Throws when the transfer must not start any more.
      assertActive?: () => void;
      // Gives up the openings of the target that wait for their turn.
      onInactive?: OnEnd;
      logger: Logger;
    }
  ) {
    this._srcFsPath = src.fsPath;
    this._targetFsPath = target.fsPath;
    this._srcFs = src.fileSystem;
    this._targetFs = target.fileSystem;
    this._TransferOption = option.transferOption;
    this._transferDirection = option.transferDirection;
    this._assertActive = option.assertActive;
    this._onInactive = option.onInactive;
    this._logger = option.logger;
    this.fileType = option.fileType;
  }

  get localFsPath() {
    if (this._transferDirection === TransferDirection.REMOTE_TO_LOCAL) {
      return this._targetFsPath;
    } else {
      return this._srcFsPath;
    }
  }

  get srcFsPath() {
    return this._srcFsPath;
  }

  get targetFsPath() {
    return this._targetFsPath;
  }

  get transferType() {
    return this._transferDirection;
  }

  async run() {
    const src = this._srcFsPath;
    const target = this._targetFsPath;
    const srcFs = this._srcFs;
    if (this._cancelled) {
      throw cancelledError();
    }
    if (this._assertActive) {
      this._assertActive();
    }
    switch (this.fileType) {
      case FileType.File:
        if (this._TransferOption.safeReplace) {
          await this._replaceFile(this._TransferOption.safeReplace);
        } else {
          await this._transferFile();
        }
        break;
      case FileType.SymbolicLink:
        await transferSymlink(
          src,
          target,
          srcFs,
          this._getGuardedTargetFs(),
          this._TransferOption,
          this._TransferOption.beforeWrite
        );
        break;
      default:
        this._logger.warn(`Unsupported file type (type = ${this.fileType}). File ${src}`);
    }
  }

  // A task that has no stream yet is cancelled too: it stops once it gets one.
  cancel() {
    if (this._cancelled) {
      return;
    }

    this._cancelled = true;
    this._cancellation.emit(cancelledError());
    if (this._handle) {
      abandon(this._handle);
    }
  }

  isCancelled(): boolean {
    return this._cancelled;
  }

  private async _replaceFile({ tempFsPath, mode, beforeWrite, verify, publish }: SafeReplaceOption) {
    const target = this._targetFsPath;
    const targetFs = this._getGuardedTargetFs();
    const { atime, mtime } = this._TransferOption;
    // Nothing is written before the source can be read.
    const handle = await this._srcFs.get(this._srcFsPath);
    this._handle = handle;
    // The source can fail before its content is read: keep the error for later.
    const failureOfSource = followFailure(handle);
    const assertGoesOn = () => {
      const failure = failureOfSource();
      if (failure) {
        throw failure;
      }
      if (this._cancelled) {
        throw cancelledError();
      }
    };

    let fd;
    try {
      if (beforeWrite) {
        await beforeWrite();
      }
      assertGoesOn();
      // A file that replaces another stays private until it gets its mode.
      fd = await this._getOpeningTargetFs(assertGoesOn).open(
        tempFsPath,
        'wx',
        mode === undefined ? 0o666 : 0o600
      );
    } catch (error) {
      const failure = failureOfSource() || error;
      abandon(handle);
      throw failure;
    }

    let isReplaced = false;
    try {
      try {
        assertGoesOn();
        await targetFs.put(handle, tempFsPath, { fd, autoClose: false });
        if (atime && mtime) {
          await targetFs
            .futimes(fd, Math.floor(atime / 1000), Math.floor(mtime / 1000))
            .catch(error => {
              if (!hasWarnedModifedTimePermission) {
                hasWarnedModifedTimePermission = true;
                this._logger.warn(`Can't set modified time to the file because ${error.message}`);
              }
            });
        }
      } finally {
        await this._targetFs.close(fd);
      }

      assertGoesOn();
      if (mode !== undefined) {
        await targetFs.chmod(tempFsPath, mode);
      }
      await verify();
      // The user can cancel during the checks.
      assertGoesOn();
      if (publish) {
        await publish();
      } else {
        await targetFs.rename(tempFsPath, target);
      }
      isReplaced = true;
    } catch (error) {
      if (!handle.destroyed) {
        FileSystem.abortReadableStream(handle);
      }
      throw error;
    } finally {
      if (!isReplaced) {
        await this._targetFs.unlink(tempFsPath).catch(error => {
          this._logger.warn(`Can't remove the temporary file ${tempFsPath}: ${error.message}`);
        });
      }
    }
  }

  private _getGuardedTargetFs(): FileSystem {
    return this._assertActive ? this._targetFs.guardedBy(this._assertActive) : this._targetFs;
  }

  // For the openings of the target. One that waits for a free handle is checked
  // again when it is sent, and given up on a cancellation or the end of the
  // service.
  private _getOpeningTargetFs(assertGoesOn: () => void): FileSystem {
    if (!this._assertActive && !this._onInactive) {
      return this._targetFs;
    }
    const check = () => {
      if (this._assertActive) {
        this._assertActive();
      }
      assertGoesOn();
    };
    const onInactive: OnEnd = listener => {
      const leaves = [this._cancellation.on(listener)];
      if (this._onInactive) {
        leaves.push(this._onInactive(listener));
      }
      return () => leaves.forEach(leave => leave());
    };
    return this._targetFs.guardedBy(check, onInactive);
  }

  private async _transferFile() {
    const src = this._srcFsPath;
    const target = this._targetFsPath;
    const srcFs = this._srcFs;
    const targetFs = this._targetFs;
    const {
      perserveTargetMode,
      useTempFile,
      openSsh,
      fallbackMode,
      atime,
      mtime,
      filePerm
    } = this._TransferOption;
    // Set the mode if it's specified in the config, otherwise get mode from server.
    let mode = filePerm ? parseInt(String(filePerm), 8) : this._TransferOption.mode;
    let targetFd; // Destination file
    let uploadFd; // Temp file or destination file when no temp file is used
    const uploadTarget = target + (useTempFile ? ".new" : "");
    const { exclusive, beforeWrite } = this._TransferOption;

    if (beforeWrite || exclusive) {
      // A write that has a check reads the source first: a source that fails
      // leaves the target as it is. The target is then checked, and opened
      // only while the transfer may still start. Only the local writes of a
      // sync have a check, and they do not keep the mode of their target.
      const handle = await srcFs.get(src);
      this._handle = handle;
      // The source can fail during the checks: its error comes first.
      const failureOfSource = followFailure(handle);
      const assertGoesOn = () => {
        const known = failureOfSource();
        if (known) {
          throw known;
        }
        if (this._cancelled) {
          throw cancelledError();
        }
      };
      let fd;
      try {
        if (beforeWrite) {
          await beforeWrite();
        }
        assertGoesOn();
        fd = await this._getOpeningTargetFs(assertGoesOn).open(
          uploadTarget,
          exclusive ? 'wx' : 'w'
        );
        const failed = failureOfSource();
        if (failed) {
          throw failed;
        }
      } catch (error) {
        const failure = failureOfSource() || error;
        // A file that the opening created or emptied stays: it may not be the
        // one of this transfer.
        if (fd !== undefined) {
          await targetFs.close(fd).catch(closeError => {
            this._logger.warn(`Can't close ${uploadTarget}: ${closeError.message}`);
          });
        }
        if (!handle.destroyed) {
          FileSystem.abortReadableStream(handle);
        }
        throw failure;
      }
      uploadFd = fd;

    } else {
      // The target is opened only once the source is: a source that cannot be
      // opened, or a transfer cancelled meanwhile, leaves the target as it is.
      const handle = await srcFs.get(src);
      this._handle = handle;
      const failureOfSource = followFailure(handle);
      // Use mode first.
      // Then check perserveTargetMode and fallback to fallbackMode if fail to get mode of target
      const readsTargetMode = mode === undefined && perserveTargetMode;
      const assertGoesOn = () => {
        const known = failureOfSource();
        if (known) {
          throw known;
        }
        if (this._cancelled) {
          throw cancelledError();
        }
      };
      // Not waited for: the channel may no longer answer.
      const closeReadTarget = fd => {
        targetFs.close(fd).catch(closeError => {
          this._logger.warn(`Can't close ${target}: ${closeError.message}`);
        });
      };
      const openingFs = this._getOpeningTargetFs(assertGoesOn);
      try {
        if (readsTargetMode && useTempFile) {
          assertGoesOn();
          // Get handle for reading the target mode. Null if target file doesn't exist.
          // The guarded file system opens nothing on a channel that was closed
          // meanwhile, which would never answer, or for an ended service: the
          // opening below then refuses with that error.
          targetFd = await openingFs.open(target, 'r').catch(() => null);
          // The handle is closed before the temporary file is opened: with a
          // limit of open files, all the transfers could otherwise hold the
          // target and wait for a handle.
          if (targetFd) {
            mode = await targetFs
              .fstat(targetFd)
              .then(stat => stat.mode)
              .catch(() => fallbackMode);
            const readTarget = targetFd;
            targetFd = undefined;
            closeReadTarget(readTarget);
          } else {
            mode = fallbackMode;
          }
        }
        // Nothing waits between these checks and the opening, which empties the
        // target. The guarded file system checks that the service is active.
        assertGoesOn();
        uploadFd = await openingFs.open(uploadTarget, 'w');
      } catch (error) {
        // The first failure of the source comes first.
        const failure = failureOfSource() || error;
        // A source that is not read can hold its connection: an FTP download
        // waits until its content is read.
        abandon(handle);
        if (targetFd) {
          closeReadTarget(targetFd);
        }
        throw failure;
      }

      if (readsTargetMode && !useTempFile) {
        mode = await targetFs
          .fstat(uploadFd)
          .then(stat => stat.mode)
          .catch(() => fallbackMode);
      }
    }

    try {
      if (this._cancelled) {
        // The cancellation can have aborted it already.
        abandon(this._handle);
        throw cancelledError();
      }
      if (useTempFile) {
        this._logger.info("uploading temp file: " + uploadTarget);
      }
      // Over FTP, the writing starts here and can wait for other commands.
      await this._getGuardedTargetFs().put(this._handle, uploadTarget, {
        mode,
        fd: uploadFd,
        autoClose: false,
      });
      if (atime && mtime) {
        try {
          await targetFs.futimes(
            uploadFd,
            Math.floor(atime / 1000),
            Math.floor(mtime / 1000)
          );
        } catch (error) {
          if (!hasWarnedModifedTimePermission) {
            hasWarnedModifedTimePermission = true;
            this._logger.warn(
              `Can't set modified time to the file because ${error.message}`
            );
          }
        }
      }

      if (useTempFile) {
        // A cancelled upload does not replace its target, even when the queue of
        // FTP starts the change later. Its temporary file is kept: another
        // operation may write the same name.
        const publishFs = targetFs.guardedBy(() => {
          if (this._cancelled) {
            this._logger.warn(`The upload was cancelled: ${uploadTarget} is kept and ${target} is unchanged`);
            throw cancelledError();
          }
        });
        this._logger.info("moving from: " + target + ".new" + " to: " + target);
        if(openSsh) {
          await publishFs.renameAtomic(uploadTarget, target);
        } else {
          let removed = false;
          try {
            await publishFs.unlink(target);
            removed = true;
          } catch(error) {
            if (this._cancelled) {
              throw error;
            }
            // Just ignore
          }
          // Once the target is removed, a cancellation does not leave it missing.
          await (removed ? targetFs : publishFs).rename(uploadTarget, target);
        }
      }

    } finally {
      await targetFs.close(uploadFd);
    }
  }
}
