import { Uri } from 'vscode';
import { FileService, FileStats, FileSystem, RemoteFileSystem } from '../../core';
import { InactiveServiceError } from '../../core/fileService';
import { assertNotConfigFile } from '../../core/configFile';
import logger from '../../logger';
import { TransferIncompleteError } from '../../helper';
import { refreshRemoteExplorer } from '../shared';
import createFileHandler, { FileHandlerContext, handleCtxFromUri } from '../createFileHandler';
import { transfer, TransferOption, TransferDirection } from './transfer';
import { isFileModified } from '../../core/sync/compare';
import { planSync, SyncOption, SyncEndpoint } from '../../core/sync/syncPlan';
import { executeSync } from '../../core/sync/syncExecutor';

// The permissions of the folders are set beside the transfer. The command must
// fail when they are given up because the service is disposed or the
// connection is closed. Otherwise, a failure is only a warning.
function createChangeTracker(fileService: FileService, targetFs: FileSystem) {
  const pending = new Set<Promise<void>>();
  let failure: Error | undefined;
  const isGivenUp = () =>
    fileService.isDisposed || (targetFs instanceof RemoteFileSystem && targetFs.isClosed);

  return {
    track(change: Promise<void>) {
      const ended = change.then(
        () => undefined,
        error => {
          if (isGivenUp()) {
            failure = failure || error;
            logger.error(error);
          } else {
            logger.warn(`Can't set the permissions of a folder: ${error.message}`);
          }
        }
      );
      pending.add(ended);
      ended.then(() => pending.delete(ended));
    },
    async finish() {
      // Each of them ends, even when the service or the connection does.
      await Promise.all(pending);
      if (failure) {
        fileService.assertActive();
        throw failure;
      }
    },
  };
}

function createTransferHandle(direction: TransferDirection) {
  return async function handle(this: FileHandlerContext, option) {
    const remoteFs = await this.fileService.getRemoteFileSystem(this.config);
    const localFs = this.fileService.getLocalFileSystem();
    const { localFsPath, remoteFsPath } = this.target;
    // A task that fails, is cancelled or never runs (the queue is emptied when
    // the user cancels) is not transferred.
    let total = 0;
    let succeeded = 0;
    const scheduler = this.fileService.createTransferScheduler(
      this.config.concurrency,
      (err, task) => {
        if (!err && !task.isCancelled()) {
          succeeded += 1;
        }
      }
    );
    const changes = createChangeTracker(
      this.fileService,
      direction === TransferDirection.REMOTE_TO_LOCAL ? localFs : remoteFs
    );
    let transferConfig;

    if (direction === TransferDirection.REMOTE_TO_LOCAL) {
      transferConfig = {
        srcFsPath: remoteFsPath,
        srcFs: remoteFs,
        targetFsPath: localFsPath,
        targetFs: localFs,
        transferOption: option,
        transferDirection: TransferDirection.REMOTE_TO_LOCAL,
        assertActive: this.fileService.assertActive,
        onInactive: this.fileService.onInactive,
        trackChange: changes.track,
        documents: this.fileService.getDocumentHost(),
      };
    } else {
      // `srcFsPath` uploads another local file, for example a file extracted from a
      // git commit, to the remote path of the target. The file handler has already
      // applied the ignore rules to the target path; they have no meaning for the
      // source path.
      const { srcFsPath, ...transferOption } = option;
      if (srcFsPath) {
        assertNotConfigFile(srcFsPath);
      }
      transferConfig = {
        srcFsPath: srcFsPath || localFsPath,
        srcFs: localFs,
        targetFsPath: remoteFsPath,
        targetFs: remoteFs,
        transferOption: srcFsPath ? { ...transferOption, ignore: undefined } : option,
        filePerm: this.config.filePerm,
        dirPerm: this.config.dirPerm,
        transferDirection: TransferDirection.LOCAL_TO_REMOTE,
        assertActive: this.fileService.assertActive,
        onInactive: this.fileService.onInactive,
        trackChange: changes.track,
        documents: this.fileService.getDocumentHost(),
      };
    }
    // todo: abort at here. we should stop collect task
    await transfer(transferConfig, t => {
      total += 1;
      scheduler.add(t);
    });
    await scheduler.run();
    await changes.finish();
    if (succeeded < total) {
      throw new TransferIncompleteError(total - succeeded, total);
    }
  };
}

const uploadHandle = createTransferHandle(TransferDirection.LOCAL_TO_REMOTE);
const downloadHandle = createTransferHandle(TransferDirection.REMOTE_TO_LOCAL);

type SyncHandleOption = SyncOption & {
  perserveTargetMode?: boolean;
  useTempFile?: boolean;
  openSsh?: boolean;
};

// Plan the whole sync, then run it. Nothing is changed when the plan fails.
function createSyncHandle(direction: TransferDirection) {
  return async function handle(this: FileHandlerContext, option: SyncHandleOption) {
    const { fileService, config, target } = this;
    const remoteFs = await fileService.getRemoteFileSystem(config);
    const local: SyncEndpoint = {
      fs: fileService.getLocalFileSystem(),
      root: target.localFsPath,
      side: 'local',
    };
    const remote: SyncEndpoint = { fs: remoteFs, root: target.remoteFsPath, side: 'remote' };
    const isUpload = direction === TransferDirection.LOCAL_TO_REMOTE;
    const uploadSettings = {
      perserveTargetMode: !!option.perserveTargetMode,
      useTempFile: option.useTempFile,
      openSsh: option.openSsh,
      filePerm: config.filePerm,
    };
    // A download does not take the settings of the remote files.
    const downloadSettings = { perserveTargetMode: false };

    const operation = fileService.startOperation();
    try {
      const plan = await planSync({
        source: isUpload ? local : remote,
        target: isUpload ? remote : local,
        direction,
        option,
        transferSettings: isUpload ? uploadSettings : downloadSettings,
        reverseTransferSettings: isUpload ? downloadSettings : uploadSettings,
        dirPerm: isUpload ? config.dirPerm : undefined,
        ends: [fileService.onInactive, operation.onCancel],
        documents: fileService.getDocumentHost(),
      });
      if (plan.excludedRoot) {
        logger.info(`[sync] ${target.localFsPath} is excluded by the ignore setting`);
        return;
      }
      await executeSync(plan, {
        fileService,
        operation,
        remoteFs,
        concurrency: config.concurrency,
      });
    } catch (error) {
      // The end of the service explains the failure.
      if (fileService.isDisposed && !(error instanceof InactiveServiceError)) {
        logger.error(error);
      }
      fileService.assertActive();
      throw error;
    } finally {
      operation.end();
    }
  };
}

export const sync2Remote = createFileHandler<SyncHandleOption>({
  name: 'sync local ➞ remote',
  handle: createSyncHandle(TransferDirection.LOCAL_TO_REMOTE),
  transformOption() {
    const config = this.config;
    const syncOption = config.syncOption || {};
    return {
      perserveTargetMode: config.protocol === 'sftp' && !config.filePerm && !config.dirPerm,
      useTempFile: config.useTempFile,
      openSsh: config.openSsh,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
      delete: syncOption.delete,
      skipCreate: syncOption.skipCreate,
      ignoreExisting: syncOption.ignoreExisting,
      update: syncOption.update,
    };
  },
  afterHandle() {
    refreshRemoteExplorer(this.target, true);
  },
});

export const sync2Local = createFileHandler<SyncHandleOption>({
  name: 'sync remote ➞ local',
  handle: createSyncHandle(TransferDirection.REMOTE_TO_LOCAL),
  transformOption() {
    const config = this.config;
    const syncOption = config.syncOption || {};
    return {
      perserveTargetMode: false,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
      delete: syncOption.delete,
      skipCreate: syncOption.skipCreate,
      ignoreExisting: syncOption.ignoreExisting,
      update: syncOption.update,
    };
  },
});

export const upload = createFileHandler<TransferOption>({
  name: 'upload',
  handle: uploadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: config.protocol === 'sftp' && !config.filePerm && !config.dirPerm,
      useTempFile: config.useTempFile,
      openSsh: config.openSsh,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
    };
  },
  afterHandle() {
    refreshRemoteExplorer(this.target, this.fileService);
  },
});

export const uploadFile = createFileHandler<TransferOption & { srcFsPath?: string }>({
  name: 'upload file',
  handle: uploadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: config.protocol === 'sftp' && !config.filePerm,
      useTempFile: config.useTempFile,
      openSsh: config.openSsh,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
    };
  },
  afterHandle() {
    refreshRemoteExplorer(this.target, false);
  },
});

export const uploadFolder = createFileHandler<TransferOption>({
  name: 'upload folder',
  handle: uploadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: config.protocol === 'sftp' && !config.dirPerm,
      useTempFile: config.useTempFile,
      openSsh: config.openSsh,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
    };
  },
  afterHandle() {
    refreshRemoteExplorer(this.target, true);
  },
});

export const download = createFileHandler<TransferOption>({
  name: 'download',
  handle: downloadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: false,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
    };
  },
});

export const downloadFile = createFileHandler<TransferOption>({
  name: 'download file',
  handle: downloadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: false,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
    };
  },
});

export const downloadFolder = createFileHandler<TransferOption>({
  name: 'download folder',
  handle: downloadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: false,
      // remoteTimeOffsetInHours: config.remoteTimeOffsetInHours,
      ignore: config.ignore,
    };
  },
});

export type RemoteComparison =
  | 'ignored'
  | 'same'
  | 'remote-newer'
  | 'local-newer'
  | 'local-missing'
  | 'unknown';

export interface RemoteComparisonResult {
  state: RemoteComparison;
  // Stats of the local file at the time of the comparison.
  local?: FileStats;
  // Why the remote file could not be inspected, for the `unknown` state.
  error?: Error;
}

/**
 * Compare a local file with its remote copy, on modification time (in seconds)
 * and size. The remote copy is newer only when its modification time is later.
 */
export async function compareWithRemote(
  ctx: FileHandlerContext | Uri
): Promise<RemoteComparisonResult> {
  const { target, fileService, config } = ctx instanceof Uri ? handleCtxFromUri(ctx) : ctx;
  const { localFsPath, remoteFsPath } = target;

  if (config.ignore && config.ignore(localFsPath, 'local')) {
    return { state: 'ignored' };
  }

  let local: FileStats | undefined;
  try {
    local = await fileService.getLocalFileSystem().lstat(localFsPath);
  } catch (error) {
    local = undefined;
  }

  let remote: FileStats;
  try {
    const remoteFs = await fileService.getRemoteFileSystem(config);
    remote = await remoteFs.lstat(remoteFsPath);
  } catch (error) {
    return { state: 'unknown', local, error };
  }

  if (!local) {
    return { state: 'local-missing' };
  }

  if (!isFileModified(local, remote)) {
    return { state: 'same', local };
  }

  const isRemoteNewer = Math.floor(remote.mtime / 1000) > Math.floor(local.mtime / 1000);
  return { state: isRemoteNewer ? 'remote-newer' : 'local-newer', local };
}
