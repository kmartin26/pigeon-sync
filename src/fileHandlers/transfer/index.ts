import { Uri } from 'vscode';
import { FileService, FileStats, FileSystem, RemoteFileSystem } from '../../core';
import logger from '../../logger';
import { refreshRemoteExplorer } from '../shared';
import createFileHandler, { FileHandlerContext, handleCtxFromUri } from '../createFileHandler';
import {
  transfer,
  sync,
  isFileModified,
  TransferOption,
  SyncOption,
  TransferDirection,
} from './transfer';

// Some changes run beside the transfer: the deletions of a sync and the
// permissions of the folders. The command must fail when they are given up
// because the service is disposed or the connection is closed.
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
          }
        }
      );
      pending.add(ended);
      ended.then(() => pending.delete(ended));

      // Nothing handles the other failures.
      change.catch(error => {
        if (!isGivenUp()) {
          throw error;
        }
      });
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
    const scheduler = this.fileService.createTransferScheduler(this.config.concurrency);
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
      };
    } else {
      // `srcFsPath` uploads another local file, for example a file extracted from a
      // git commit, to the remote path of the target. The file handler has already
      // applied the ignore rules to the target path; they have no meaning for the
      // source path.
      const { srcFsPath, ...transferOption } = option;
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
      };
    }
    // todo: abort at here. we should stop collect task
    await transfer(transferConfig, t => scheduler.add(t));
    await scheduler.run();
    await changes.finish();
  };
}

const uploadHandle = createTransferHandle(TransferDirection.LOCAL_TO_REMOTE);
const downloadHandle = createTransferHandle(TransferDirection.REMOTE_TO_LOCAL);

export const sync2Remote = createFileHandler<SyncOption>({
  name: 'sync local ➞ remote',
  async handle(option) {
    const remoteFs = await this.fileService.getRemoteFileSystem(this.config);
    const localFs = this.fileService.getLocalFileSystem();
    const { localFsPath, remoteFsPath } = this.target;
    const scheduler = this.fileService.createTransferScheduler(this.config.concurrency);
    const changes = createChangeTracker(this.fileService, remoteFs);
    // Attach filePerm and dirPerm to transferOption
    option.filePerm = this.config.filePerm;
    option.dirPerm = this.config.dirPerm;
    await sync(
      {
        srcFsPath: localFsPath,
        srcFs: localFs,
        targetFsPath: remoteFsPath,
        targetFs: remoteFs,
        transferOption: option,
        transferDirection: TransferDirection.LOCAL_TO_REMOTE,
        assertActive: this.fileService.assertActive,
        onInactive: this.fileService.onInactive,
        trackChange: changes.track,
      },
      t => scheduler.add(t)
    );
    await scheduler.run();
    await changes.finish();
  },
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

export const sync2Local = createFileHandler<SyncOption>({
  name: 'sync remote ➞ local',
  async handle(option) {
    const remoteFs = await this.fileService.getRemoteFileSystem(this.config);
    const localFs = this.fileService.getLocalFileSystem();
    const { localFsPath, remoteFsPath } = this.target;
    const scheduler = this.fileService.createTransferScheduler(this.config.concurrency);
    const changes = createChangeTracker(this.fileService, localFs);
    await sync(
      {
        srcFsPath: remoteFsPath,
        srcFs: remoteFs,
        targetFsPath: localFsPath,
        targetFs: localFs,
        transferOption: option,
        transferDirection: TransferDirection.REMOTE_TO_LOCAL,
        assertActive: this.fileService.assertActive,
        onInactive: this.fileService.onInactive,
        trackChange: changes.track,
      },
      t => scheduler.add(t)
    );
    await scheduler.run();
    await changes.finish();
  },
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

  if (config.ignore && config.ignore(localFsPath)) {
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
