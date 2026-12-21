import {
  FileSystem,
  FileEntry,
  FileType,
  TransferTask,
  TransferOption as TransferTaskTransferOption,
  TransferDirection,
} from '../../core';
import { OnEnd } from '../../core/endEvent';
import { DocumentHost } from '../../core/ports';
import { IgnoreSide } from '../../core/fileService';
import { FileHandleOption } from '../option';
import logger from '../../logger';
import { isConfigTransfer, realLocalPath } from '../../core/configFile';
import { isSafeName, isWindowsName, unsafeNameError } from '../../core/fileName';

interface InternalTransferOption extends FileHandleOption, TransferTaskTransferOption {}

type ExternalTransferOption<T extends InternalTransferOption> = Pick<
  T,
  Exclude<keyof T, 'mtime' | 'atime' | 'mode' | 'fallbackMode'>
>;

type TransferOption = ExternalTransferOption<InternalTransferOption>;
interface BaseTransferHandleConfig {
  srcFsPath: string;
  targetFsPath: string;
  dirPerm?: number,
  filePerm?: number,
  srcFs: FileSystem;
  targetFs: FileSystem;
  transferDirection: TransferDirection;
  // Throws when no change may start any more.
  assertActive?: () => void;
  // Tells when it begins to throw.
  onInactive?: OnEnd;
  // Gets the changes that the transfer does not wait for.
  trackChange?: (change: Promise<void>) => void;
  // A modified document is saved before its upload.
  documents: DocumentHost;
}

interface TransferHandleConfig<T> extends BaseTransferHandleConfig {
  transferOption: T;
}

function assertActive({ assertActive: check }: BaseTransferHandleConfig) {
  if (check) {
    check();
  }
}

// For the changes other than the transfer of a file, which has its own check.
function getGuardedTargetFs(config: BaseTransferHandleConfig) {
  const { targetFs, assertActive: check, onInactive } = config;
  return check ? targetFs.guardedBy(check, onInactive) : targetFs;
}

function trackChange({ trackChange: track }: BaseTransferHandleConfig, change: Promise<void>) {
  if (track) {
    track(change);
  }
}

// The side of the files that a transfer reads.
function srcSideOf({ transferDirection }: BaseTransferHandleConfig): IgnoreSide {
  return transferDirection === TransferDirection.LOCAL_TO_REMOTE ? 'local' : 'remote';
}

// Whether a transfer would read or write a config file, under the computed path
// of either end or the real path of the local one, whatever the ignore setting.
// Logs the skipped path.
async function isConfigEnd(config: BaseTransferHandleConfig): Promise<boolean> {
  const isUpload = config.transferDirection === TransferDirection.LOCAL_TO_REMOTE;
  const localFsPath = isUpload ? config.srcFsPath : config.targetFsPath;
  const remoteFsPath = isUpload ? config.targetFsPath : config.srcFsPath;
  if (!isConfigTransfer(localFsPath, remoteFsPath, await realLocalPath(localFsPath))) {
    return false;
  }
  logger.info(`${localFsPath} is not transferred: a config file can contain credentials.`);
  return true;
}

export function isFileModified(
  a: Pick<FileEntry, 'mtime' | 'size'>,
  b: Pick<FileEntry, 'mtime' | 'size'>
): boolean {
  // compare time at seconds
  return Math.floor(a.mtime / 1000) !== Math.floor(b.mtime / 1000) || a.size !== b.size;
}

// The types that `transferWithType` transfers; it only warns about the others.
const TRANSFERRED_TYPES = [FileType.Directory, FileType.File, FileType.SymbolicLink];

// Whether a download leaves an entry out: its type is not transferred, the
// ignore setting excludes it, or it is a config file under its computed path.
function isLeftOut(
  config: TransferHandleConfig<TransferOption>,
  file: FileEntry,
  targetFsPath: string
): boolean {
  const { ignore } = config.transferOption;
  const localFsPath = config.targetFs.pathResolver.join(targetFsPath, file.name);
  return (
    !TRANSFERRED_TYPES.includes(file.type) ||
    (!!ignore && ignore(file.fspath, srcSideOf(config), file.type === FileType.Directory)) ||
    isConfigTransfer(localFsPath, file.fspath)
  );
}

async function transferFolder(
  config: TransferHandleConfig<TransferOption>,
  collect: (t: TransferTask) => void
) {
  const { srcFsPath, targetFsPath, srcFs, transferOption } = config;
  const targetFs = getGuardedTargetFs(config);

  if (transferOption.ignore && transferOption.ignore(srcFsPath, srcSideOf(config), true)) {
    return;
  }

  // Before the folder is created or listed.
  if (await isConfigEnd(config)) {
    return;
  }

  // Need this to make sure file can correct transfer
  await targetFs.ensureDir(targetFsPath);

  // If dirPerm is configured, we chmod the remote directory after creation.
  if(config.transferOption.dirPerm) {
    assertActive(config);
    logger.info("chmod remote directory as configured by dirPerm, dirPerm is: ", config.transferOption.dirPerm)
    trackChange(
      config,
      targetFs.chmod(targetFsPath, parseInt(String(config.transferOption.dirPerm), 8))
    );
  }

  const fileEntries = await srcFs.list(srcFsPath);
  // Before any entry of the folder is transferred: a name that is not a file
  // name would lead outside the folder, and Windows writes some names under
  // another name. Only the entries that are written count for Windows.
  const toWindows =
    process.platform === 'win32' && config.transferDirection === TransferDirection.REMOTE_TO_LOCAL;
  fileEntries.forEach(file => {
    if (!isSafeName(file.name)) {
      throw unsafeNameError(srcFsPath, file.name);
    }
    if (toWindows && !isWindowsName(file.name) && !isLeftOut(config, file, targetFsPath)) {
      throw new Error(`${file.fspath} cannot be written on Windows under this name`);
    }
  });
  await Promise.all(
    fileEntries.map(file =>
      transferWithType(
        {
          ...config,
          transferOption: {
            ...config.transferOption,
            mtime: file.mtime,
            atime: file.atime,
          },
          srcFsPath: file.fspath,
          targetFsPath: targetFs.pathResolver.join(targetFsPath, file.name),
          ensureDirExist: false,
        },
        file.type,
        collect
      )
    )
  );

  logger.info('folder transfered.');
}

async function transferFile(
  config: TransferHandleConfig<InternalTransferOption>,
  fileType: FileType,
  collect: (t: TransferTask) => void
) {
  if (
    config.transferOption.ignore &&
    config.transferOption.ignore(config.srcFsPath, srcSideOf(config), false)
  ) {
    return;
  }

  if (await isConfigEnd(config)) {
    return;
  }

  collect(
    new TransferTask(
      {
        fsPath: config.srcFsPath,
        fileSystem: config.srcFs,
      },
      {
        fsPath: config.targetFsPath,
        fileSystem: config.targetFs,
      },
      {
        fileType,
        transferDirection: config.transferDirection,
        transferOption: config.transferOption,
        assertActive: config.assertActive,
        onInactive: config.onInactive,
        logger,
      }
    )
  );
}

async function transferWithType(
  config: TransferHandleConfig<InternalTransferOption> & {
    ensureDirExist: boolean;
  },
  fileType: FileType,
  collect: (t: TransferTask) => void
) {
  switch (fileType) {
    case FileType.Directory:
      await transferFolder(config, collect);
      break;
    case FileType.File:
    case FileType.SymbolicLink:
      if (config.ensureDirExist) {
        const { targetFsPath } = config;
        const targetFs = getGuardedTargetFs(config);
        await targetFs.ensureDir(targetFs.pathResolver.dirname(targetFsPath));
        // If dirPerm is configured, we chmod the remote directory after creation.
        if(config.transferOption.dirPerm) {
          assertActive(config);
          logger.info("Running chmod on remote directory with perm: ", config.transferOption.dirPerm)
          trackChange(
            config,
            targetFs.chmod(
              targetFs.pathResolver.dirname(targetFsPath),
              parseInt(String(config.transferOption.dirPerm), 8)
            )
          );
        }
      }
      // <<< save before upload: start
      if (config.transferDirection === TransferDirection.LOCAL_TO_REMOTE) {
        const textDocuments = config.documents.openDocuments();
        const document = textDocuments.find(doc => doc.fileName === config.srcFsPath);
        if (document && !document.isClosed && document.isDirty) {
          assertActive(config);
          await document.save();
          // Update mtime after file was saved
          const stat = await config.srcFs.lstat(config.srcFsPath);
          config.transferOption.mtime = stat.mtime;
          logger.info('save before upload.');
        }
      }
      // save before upload: end >>>
      await transferFile(config, fileType, collect);
      break;
    default:
      logger.warn(`Unsupported file type (type = ${fileType}). File ${config.srcFsPath}`);
  }
}

export { TransferOption, TransferDirection };

export async function transfer(
  config: TransferHandleConfig<TransferOption>,
  collect: (t: TransferTask) => void
) {
  const stat = await config.srcFs.lstat(config.srcFsPath);
  const transferOption = {
    ...config.transferOption,
    fallbackMode: stat.mode,
    mtime: stat.mtime,
    atime: stat.atime,
    filePerm: config?.filePerm,
    dirPerm: config?.dirPerm
  };
  await transferWithType({ ...config, transferOption, ensureDirExist: true }, stat.type, collect);
}
