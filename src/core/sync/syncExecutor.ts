import * as nodeFs from 'fs';
import { FileSystem, FileStats, FileType, TransferTask, TransferDirection } from '..';
import FileService, {
  CancellableOperation,
  CancelledError,
  InactiveServiceError,
  TransferIncompleteError,
} from '../fileService';
import { RemoteFileSystem } from '../fs';
import { createTempName } from '../tempFile';
import { Logger } from '../ports';
import {
  SyncPlan,
  SyncEndpoint,
  PlannedTransfer,
  PlannedDeletion,
  KeptReason,
  raceEnds,
} from './syncPlan';
import { realpath } from '../configFile';

export type NotRunReason =
  | 'transfer-failed'
  | 'unsupported-link'
  | 'cancelled'
  | 'inactive'
  | 'connection-closed'
  | 'preparation-failed'
  | 'child-failed'
  | 'parent-changed'
  | 'entry-changed';

export interface SyncReport {
  // The files and links to transfer, and those that were transferred.
  transfers: { planned: number; succeeded: number };
  // The deletions, from here on.
  planned: string[];
  succeeded: string[];
  // Tried and refused.
  failed: { fsPath: string; error: Error }[];
  kept: { fsPath: string; reason: KeptReason }[];
  notRun: { fsPath: string; reason: NotRunReason }[];
  unsupported: string[];
}

export interface SyncExecution {
  fileService: FileService;
  operation: CancellableOperation;
  // The connection that the sync uses, whatever its direction.
  remoteFs: FileSystem;
  concurrency: number;
}

const CONNECTION_CLOSED = 'The connection was closed';

class Phase extends Error {
  constructor(readonly reason: NotRunReason, readonly cause: Error) {
    super(cause.message);
  }
}

function isClosed(fs: FileSystem): boolean {
  return fs instanceof RemoteFileSystem && !!fs.isClosed;
}

function reasonOf(error: Error, fallback: NotRunReason): NotRunReason {
  if (error instanceof InactiveServiceError) {
    return 'inactive';
  }
  if (error instanceof CancelledError) {
    return 'cancelled';
  }
  if (error && error.message === CONNECTION_CLOSED) {
    return 'connection-closed';
  }
  return fallback;
}

// A change of permissions that fails is only a warning, unless the command is
// given up.
async function chmodWithWarning(
  fs: FileSystem,
  fsPath: string,
  mode: number,
  isGivenUp: () => boolean,
  logger: Logger
) {
  try {
    await fs.chmod(fsPath, parseInt(String(mode), 8));
  } catch (error) {
    if (isGivenUp()) {
      throw error;
    }
    logger.warn(`Can't set the permissions of ${fsPath}: ${error.message}`);
  }
}

async function runPool<T>(items: T[], concurrency: number, run: (item: T) => Promise<void>) {
  const queue = items.slice();
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency || 1, queue.length)) }, async () => {
    while (queue.length) {
      await run(queue.shift()!);
    }
  });
  await Promise.all(workers);
}

class Executor {
  private readonly report: SyncReport;
  private readonly guarded = new Map<FileSystem, FileSystem>();
  // The logger that the program gives to the file service.
  private readonly logger: Logger;

  constructor(private readonly plan: SyncPlan, private readonly env: SyncExecution) {
    this.logger = env.fileService.getLogger();
    this.report = {
      transfers: { planned: plan.transfers.length, succeeded: 0 },
      planned: plan.deletions.map(d => d.fsPath),
      succeeded: [],
      failed: [],
      kept: plan.kept.slice(),
      notRun: [],
      unsupported: plan.unsupported.slice(),
    };
  }

  // A change starts only while the service is active and the command goes on,
  // even when it waits in the queue of FTP.
  private canChange = () => {
    if (this.env.operation.isCancelled) {
      throw new CancelledError();
    }
    this.env.fileService.assertActive();
  };

  private guard(fs: FileSystem): FileSystem {
    let view = this.guarded.get(fs);
    if (!view) {
      view = fs.guardedBy(this.canChange, this.env.fileService.onInactive);
      this.guarded.set(fs, view);
    }
    return view;
  }

  // A read stops when the service, the user or the connection ends.
  private read<T>(read: () => Promise<T>, fs: FileSystem): Promise<T> {
    const { fileService, operation } = this.env;
    return raceEnds(read, [fileService.onInactive, operation.onCancel], fs);
  }

  private isGivenUp = () => this.env.fileService.isDisposed || isClosed(this.env.remoteFs);

  // Throws when no change may start any more.
  private check() {
    const { operation, fileService, remoteFs } = this.env;
    if (operation.isCancelled) {
      throw new CancelledError();
    }
    fileService.assertActive();
    if (isClosed(remoteFs)) {
      throw new Error(CONNECTION_CLOSED);
    }
  }

  async run(): Promise<SyncReport> {
    try {
      await this.prepare();
      const transferred = await this.transfer();
      await this.delete(transferred);
    } catch (error) {
      const phase = error instanceof Phase ? error : new Phase('preparation-failed', error);
      this.giveUpDeletions(reasonOf(phase.cause, phase.reason));
      this.log();
      throw phase.cause;
    }
    this.log();
    return this.report;
  }

  private giveUpDeletions(reason: NotRunReason) {
    const done = new Set([
      ...this.report.succeeded,
      ...this.report.failed.map(item => item.fsPath),
      ...this.report.notRun.map(item => item.fsPath),
    ]);
    this.plan.deletions.forEach(({ fsPath }) => {
      if (!done.has(fsPath)) {
        this.report.notRun.push({ fsPath, reason });
      }
    });
  }

  private async prepare() {
    const { config, createTargetRoot, folders, transfers } = this.plan;
    try {
      this.check();
      if (createTargetRoot) {
        await this.guard(config.target.fs).ensureDir(config.target.root);
      }
      for (const folder of folders) {
        const fs = this.guard(folder.fs);
        // A folder is created only where the comparison saw its parent. A
        // change between this check and the creation remains possible.
        const end = this.endOf(folder.direction);
        const parent = end.fs.pathResolver.dirname(folder.fsPath);
        if (!(await this.isParentUnchanged(end, parent))) {
          throw new Error(`${parent} changed since the comparison`);
        }
        this.check();
        await fs.ensureDir(folder.fsPath);
        if (folder.chmod) {
          this.logger.info('chmod remote directory as configured by dirPerm, dirPerm is: ', folder.chmod);
          await chmodWithWarning(fs, folder.fsPath, folder.chmod, this.isGivenUp, this.logger);
        }
      }

      // <<< save before upload
      for (const transfer of transfers) {
        if (transfer.saveBeforeUpload) {
          await this.saveBeforeUpload(transfer);
        }
      }
    } catch (error) {
      throw new Phase('preparation-failed', error);
    }
  }

  private async saveBeforeUpload(transfer: PlannedTransfer) {
    const document = this.env.fileService
      .getDocumentHost()
      .openDocuments()
      .find(doc => doc.fileName === transfer.srcFsPath);
    if (!document || document.isClosed || !document.isDirty) {
      return;
    }

    this.check();
    const isSaved = await document.save();
    if (!isSaved) {
      throw new Error(`${transfer.srcFsPath} could not be saved before its upload`);
    }
    // Update mtime after file was saved
    const stat = await transfer.srcFs.lstat(transfer.srcFsPath);
    transfer.option.mtime = stat.mtime;
    this.logger.info('save before upload.');
  }

  // Resolves with whether every transfer succeeded.
  private async transfer(): Promise<boolean> {
    const { fileService, operation, concurrency } = this.env;
    const { transfers } = this.plan;
    const counts = this.report.transfers;
    try {
      this.check();
      const scheduler = fileService.createTransferScheduler(concurrency, (err, task) => {
        if (!err && !task.isCancelled()) {
          counts.succeeded += 1;
        }
      });
      transfers.forEach(transfer => scheduler.add(this.createTask(transfer)));
      await scheduler.run();
    } catch (error) {
      throw new Phase('transfer-failed', error);
    }
    return counts.succeeded === transfers.length && !operation.isCancelled;
  }

  private createTask(transfer: PlannedTransfer): TransferTask {
    const option = { ...transfer.option };
    if (transfer.safeWrite) {
      option.safeReplace = this.safeWriteOf(transfer);
    } else if (this.endOf(transfer.direction).side === 'local') {
      option.beforeWrite = () => this.assertLocalWrite(transfer);
      // A new local file never replaces one that appeared since the comparison.
      option.exclusive = transfer.fileType === FileType.File && !transfer.replaces;
    }

    return new TransferTask(
      { fsPath: transfer.srcFsPath, fileSystem: transfer.srcFs },
      { fsPath: transfer.targetFsPath, fileSystem: transfer.targetFs },
      {
        fileType: transfer.fileType,
        transferDirection: transfer.direction,
        transferOption: option,
        assertActive: this.canChange,
        onInactive: this.env.fileService.onInactive,
        logger: this.logger,
      }
    );
  }

  private async delete(transferred: boolean) {
    const { deletions, unsupported } = this.plan;
    if (!deletions.length) {
      return;
    }

    if (!transferred) {
      this.giveUpDeletions(this.env.operation.isCancelled ? 'cancelled' : 'transfer-failed');
      return;
    }
    if (unsupported.length) {
      this.giveUpDeletions('unsupported-link');
      return;
    }

    const files = deletions.filter(d => d.type !== FileType.Directory);
    const folders = deletions
      .filter(d => d.type === FileType.Directory)
      .sort((a, b) => depth(b.fsPath) - depth(a.fsPath));
    const failedIn = new Set<string>();

    const deleteOne = async (deletion: PlannedDeletion) => {
      const { fsPath, parent } = deletion;
      if (failedIn.has(fsPath)) {
        this.report.notRun.push({ fsPath, reason: 'child-failed' });
        failedIn.add(parent);
        return;
      }
      try {
        this.check();
      } catch (error) {
        this.report.notRun.push({ fsPath, reason: reasonOf(error, 'inactive') });
        failedIn.add(parent);
        return;
      }
      let isUnchanged: boolean;
      try {
        isUnchanged = await this.isParentUnchanged(this.plan.config.target, parent);
        // The command can end during the reads.
        this.check();
      } catch (error) {
        this.report.notRun.push({ fsPath, reason: reasonOf(error, 'parent-changed') });
        failedIn.add(parent);
        return;
      }
      if (!isUnchanged) {
        this.report.notRun.push({ fsPath, reason: 'parent-changed' });
        failedIn.add(parent);
        return;
      }
      try {
        await this.assertUnchanged(this.plan.config.target, fsPath, deletion.expected);
        this.check();
      } catch (error) {
        const reason = reasonOf(error, 'entry-changed');
        if (reason === 'entry-changed') {
          this.logger.warn(`[sync] ${error.message}`);
        }
        this.report.notRun.push({ fsPath, reason });
        failedIn.add(parent);
        return;
      }

      const fs = this.guard(this.plan.config.target.fs);
      try {
        if (deletion.type === FileType.Directory) {
          await fs.rmdir(fsPath, false);
          this.logger.info('folder removed.');
        } else {
          await fs.unlink(fsPath);
          this.logger.info('file removed.');
        }
        this.report.succeeded.push(fsPath);
      } catch (error) {
        this.report.failed.push({ fsPath, error });
        failedIn.add(parent);
      }
    };

    await runPool(files, this.env.concurrency, deleteOne);
    for (const folder of folders) {
      await deleteOne(folder);
    }
  }

  // Any other local write, a file or a link, happens only where the comparison
  // saw its folder, and only where it saw the file, or saw none. A link is
  // never created over an existing entry. A change between this check and the
  // write remains possible.
  private async assertLocalWrite(transfer: PlannedTransfer) {
    const end = this.endOf(transfer.direction);
    const { targetFsPath } = transfer;
    const folder = end.fs.pathResolver.dirname(targetFsPath);
    if (!(await this.isParentUnchanged(end, folder))) {
      throw new Error(`${folder} changed since the comparison`);
    }
    if (transfer.fileType === FileType.File) {
      await this.assertUnchanged(end, targetFsPath, transfer.replaces);
    }
    this.check();
  }

  // Every change of an existing entry, and every new local file, first checks
  // that the entry is still as the comparison saw it: absent when `expected`
  // is undefined. An entry that differs, or that cannot be read, is not
  // changed. This is not atomic: a change between this check and the change
  // itself remains possible.
  private async assertUnchanged(end: SyncEndpoint, fsPath: string, expected?: FileStats) {
    let stats: FileStats;
    try {
      stats = await this.read(() => end.fs.lstat(fsPath), end.fs);
    } catch (error) {
      if (!expected && error.code === 'ENOENT') {
        return;
      }
      if (reasonOf(error, 'entry-changed') !== 'entry-changed') {
        throw error;
      }
      throw new Error(`${fsPath} could not be checked: ${error.message}`);
    }
    if (!expected) {
      throw new Error(`${fsPath} was created since the comparison`);
    }
    if (!isSameEntry(stats, expected)) {
      throw new Error(`${fsPath} changed since the comparison`);
    }
  }

  // A download of a sync both ways writes only inside the local folder, and
  // only where the comparison saw the local file, or saw none.
  private safeWriteOf(transfer: PlannedTransfer) {
    const { replaces, targetFsPath } = transfer;
    const end = this.endOf(transfer.direction);
    const resolver = transfer.targetFs.pathResolver;
    const folder = resolver.dirname(targetFsPath);
    const tempFsPath = resolver.join(folder, createTempName(resolver.basename(targetFsPath)));
    const assertFolderUnchanged = async () => {
      if (!(await this.isParentUnchanged(end, folder))) {
        throw new Error(`${folder} changed since the comparison`);
      }
    };

    return {
      tempFsPath,
      // A new file gets the default mode of a new local file.
      mode: replaces ? replaces.mode : undefined,
      beforeWrite: assertFolderUnchanged,
      verify: async () => {
        const document = this.env.fileService
          .getDocumentHost()
          .openDocuments()
          .find(doc => doc.fileName === targetFsPath);
        if (document && !document.isClosed && document.isDirty) {
          throw new Error(`${targetFsPath} has unsaved changes`);
        }
        await assertFolderUnchanged();
        await this.assertUnchanged(end, targetFsPath, replaces);
      },
      // A new file never replaces one that appeared after the checks.
      publish: replaces ? undefined : () => this.publishNew(tempFsPath, targetFsPath),
    };
  }

  // A new local file never replaces another one: a hard link fails when the
  // target exists. Without hard links, no other way is both exclusive and able
  // to remove what it left after a failure, so the file is not created.
  private async publishNew(tempFsPath: string, targetFsPath: string) {
    // The last point where the user can cancel: a link, once started, is done.
    this.canChange();
    try {
      await callFs(cb => nodeFs.link(tempFsPath, targetFsPath, cb));
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new Error(`${targetFsPath} was created since the comparison`);
      }
      if (['EPERM', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP'].indexOf(error.code) !== -1) {
        throw new Error(
          `${targetFsPath} was not created: this file system has no hard links, without which ` +
            'a new file could replace one created at the same time. Download it with a one-way sync.'
        );
      }
      throw error;
    }
    // The temporary file has a unique name and was created by this transfer.
    await nodeFsUnlink(tempFsPath).catch(error => {
      this.logger.warn(`Can't remove the temporary file ${tempFsPath}: ${error.message}`);
    });
  }

  // The side that a transfer in this direction writes to.
  private endOf(direction: TransferDirection): SyncEndpoint {
    const { config } = this.plan;
    return direction === config.direction ? config.target : config.source;
  }

  private rootRealpathOf(end: SyncEndpoint): string | undefined {
    const { config, targetRootRealpath, sourceRootRealpath } = this.plan;
    return end === config.target ? targetRootRealpath : sourceRootRealpath;
  }

  // The folders between the root of a side and an entry must still be
  // folders, and the root must still be the one of the comparison: a link that
  // replaced one would lead the change elsewhere. Only their type is checked:
  // a folder replaced by another folder keeps the change at the same path. On
  // a local disk, the inode check of the entry itself then refuses to change
  // what the new folder holds. On the server, which gives no inode, an entry
  // of the new folder with the same name, size and date is changed: a
  // documented limit. Each change checks again, as close to it as possible. A
  // change between the check and the change itself remains possible.
  private async isParentUnchanged(end: SyncEndpoint, parent: string): Promise<boolean> {
    const resolver = end.fs.pathResolver;
    if (parent === end.root) {
      return this.isRootUnchanged(end);
    }
    // A change is always inside the folder of its side.
    if (!isInside(resolver, end.root, parent)) {
      return false;
    }
    if (!(await this.isParentUnchanged(end, resolver.dirname(parent)))) {
      return false;
    }
    return this.isFolder(end, parent);
  }

  private async isRootUnchanged(end: SyncEndpoint): Promise<boolean> {
    const rootRealpath = this.rootRealpathOf(end);
    if (!rootRealpath) {
      return this.isFolder(end, end.root);
    }
    try {
      return (await this.read(() => realpath(end.root), end.fs)) === rootRealpath;
    } catch (error) {
      if (reasonOf(error, 'parent-changed') !== 'parent-changed') {
        throw error;
      }
      return false;
    }
  }

  private async isFolder(end: SyncEndpoint, fsPath: string): Promise<boolean> {
    try {
      const stats = await this.read(() => end.fs.lstat(fsPath), end.fs);
      return stats.type === FileType.Directory;
    } catch (error) {
      // The end of the command is not a change of the folder.
      if (reasonOf(error, 'parent-changed') !== 'parent-changed') {
        throw error;
      }
      return false;
    }
  }

  private log() {
    const { planned, succeeded, failed, kept, notRun, unsupported } = this.report;
    unsupported.forEach(fsPath =>
      this.logger.warn(`${fsPath} is a symbolic link, which the target cannot create`)
    );
    kept.forEach(({ fsPath, reason }) =>
      this.logger.info(
        reason === 'ftp-hidden'
          ? `[sync] kept ${fsPath}: FTP may not list it on the source`
          : `[sync] kept ${fsPath}: excluded`
      )
    );
    if (!planned.length) {
      return;
    }

    failed.forEach(({ fsPath, error }) => this.logger.error(error, `[sync] delete ${fsPath}`));
    notRun.forEach(({ fsPath, reason }) => this.logger.warn(`[sync] not deleted ${fsPath}: ${reason}`));
    this.logger.info(
      `[sync] deletions: ${planned.length} planned, ${succeeded.length} done, ` +
        `${failed.length} failed, ${notRun.length} not run, ${kept.length} kept`
    );
  }
}

// A folder is compared by its identity only: its size and date change with its
// content. Without an identity, only its type can be compared.
function isSameEntry(stats: FileStats, expected: FileStats): boolean {
  if (stats.type !== expected.type) {
    return false;
  }
  if (stats.id !== undefined && expected.id !== undefined && stats.id !== expected.id) {
    return false;
  }
  if (stats.type === FileType.Directory) {
    return true;
  }
  return stats.size === expected.size && stats.mtime === expected.mtime;
}

function nodeFsUnlink(fsPath: string): Promise<void> {
  return callFs(cb => nodeFs.unlink(fsPath, cb));
}

function callFs<T = void>(call: (cb: (error: Error | null, value?: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) =>
    call((error, value) => (error ? reject(error) : resolve(value as T)))
  );
}

function isInside(
  resolver: { relative(from: string, to: string): string; isAbsolute(p: string): boolean },
  root: string,
  fsPath: string
): boolean {
  const relative = resolver.relative(root, fsPath);
  const [first] = relative.split(/[\\/]/);
  return relative !== '' && first !== '..' && !resolver.isAbsolute(relative);
}

function depth(fsPath: string): number {
  return fsPath.split(/[\\/]/).length;
}

/**
 * Run a plan. Fails, after the transfers and the deletions that could start,
 * when a deletion is not done, or else when a file is not transferred.
 */
export async function executeSync(plan: SyncPlan, env: SyncExecution): Promise<SyncReport> {
  const report = await new Executor(plan, env).run();
  const { failed, notRun, transfers } = report;
  if (!failed.length && !notRun.length) {
    // As for an upload or a download: each failed transfer is already shown.
    if (transfers.succeeded < transfers.planned) {
      throw new TransferIncompleteError(transfers.planned - transfers.succeeded, transfers.planned);
    }
    return report;
  }

  env.fileService.assertActive();
  if (isClosed(env.remoteFs)) {
    throw new Error(CONNECTION_CLOSED);
  }
  if (env.operation.isCancelled) {
    throw new CancelledError();
  }
  throw new Error(
    `Sync: ${failed.length + notRun.length} of ${report.planned.length} deletion(s) not done. ` +
      'See the output for details.'
  );
}

export { TransferDirection };
