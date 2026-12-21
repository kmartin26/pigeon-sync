import { EventEmitter } from 'events';
import EndEvent, { OnEnd } from './endEvent';
import { FileSystem } from './fs';
import Scheduler from './scheduler';
import { createRemoteIfNoneExist, releaseRemoteFs } from './remoteFs';
import TransferTask from './transferTask';
import localFs from './localFs';
import { DocumentHost, Logger, ServicePorts } from './ports';
import {
  ConfigValidator,
  FileServiceConfig,
  IgnoreFn,
  IgnoreSide,
  ServiceConfig,
  WatcherConfig,
} from './config/types';
import { resolveServiceConfig } from './config/resolve';

export { FileServiceConfig, IgnoreFn, IgnoreSide, ServiceConfig };

export interface WatcherService {
  create(watcherBase: string, watcherConfig: WatcherConfig): any;
  dispose(watcherBase: string): void;
}

interface TransferScheduler {
  // readonly _scheduler: Scheduler;
  size: number;
  add(x: TransferTask): void;
  run(): Promise<void>;
  stop(): void;
}

// A command that the user can cancel, beyond its transfers: a sync, from the
// comparison to its deletions.
export interface CancellableOperation {
  readonly isCancelled: boolean;
  // Tells when it is cancelled.
  readonly onCancel: OnEnd;
  end(): void;
}

function getHostInfo(config) {
  const ignoreOptions = [
    'name',
    'remotePath',
    'uploadOnSave',
    'useTempFile',
    'openSsh',
    'downloadOnOpen',
    'ignore',
    'ignoreFile',
    'watcher',
    'concurrency',
    'syncOption',
    'sshConfigPath',
  ];

  return Object.keys(config).reduce((obj, key) => {
    if (ignoreOptions.indexOf(key) === -1) {
      obj[key] = config[key];
    }
    return obj;
  }, {});
}

enum Event {
  BEFORE_TRANSFER = 'BEFORE_TRANSFER',
  AFTER_TRANSFER = 'AFTER_TRANSFER',
}

// The work of a service that is disposed is refused or given up.
export class InactiveServiceError extends Error {
  constructor() {
    super('This configuration is not active any more');
  }
}

export class CancelledError extends Error {
  constructor() {
    super('The command was cancelled');
  }
}

// Some files of a command were not transferred: their transfer failed, was
// cancelled, or never started. The error of each failed transfer is shown when
// it ends, so this one only tells the caller that the command did not succeed.
export class TransferIncompleteError extends Error {
  constructor(readonly notTransferred: number, readonly total: number) {
    super(`${notTransferred} of ${total} file(s) not transferred`);
  }
}

let id = 0;

export default class FileService {
  private _eventEmitter: EventEmitter = new EventEmitter();
  private _name: string;
  private _watcherConfig: WatcherConfig;
  private _profiles: string[];
  private _pendingTransferTasks: Set<TransferTask> = new Set();
  private _transferSchedulers: TransferScheduler[] = [];
  private _operations: Set<{ cancel(): void }> = new Set();
  private _config: FileServiceConfig;
  private _isDisposed: boolean = false;
  private readonly _ending: EndEvent = new EndEvent();
  private _configValidator: ConfigValidator;
  private _watcherService: WatcherService = {
    create() {
      /* do nothing  */
    },
    dispose() {
      /* do nothing  */
    },
  };
  private readonly _ports: ServicePorts;
  id: number;
  baseDir: string;
  workspace: string;

  constructor(
    baseDir: string,
    workspace: string,
    config: FileServiceConfig,
    ports: ServicePorts
  ) {
    this.id = ++id;
    this._ports = ports;
    this.workspace = workspace;
    this.baseDir = baseDir;
    this._watcherConfig = config.watcher;
    this._config = config;
    if (config.profiles) {
      this._profiles = Object.keys(config.profiles);
    }
  }

  get name(): string {
    return this._name ? this._name : '';
  }

  set name(name: string) {
    this._name = name;
  }

  setConfigValidator(configValidator: ConfigValidator) {
    this._configValidator = configValidator;
  }

  setWatcherService(watcherService: WatcherService) {
    if (this._watcherService) {
      this._disposeWatcher();
    }

    this._watcherService = watcherService;
    this._createWatcher();
  }

  getAvailableProfiles(): string[] {
    return this._profiles || [];
  }

  getPendingTransferTasks(): TransferTask[] {
    return Array.from(this._pendingTransferTasks);
  }

  isTransferring() {
    return this._transferSchedulers.length > 0 || this._operations.size > 0;
  }

  startOperation(): CancellableOperation {
    const cancelling = new EndEvent();
    let isCancelled = false;
    const entry = {
      cancel: () => {
        isCancelled = true;
        cancelling.emit(new CancelledError());
      },
    };
    this._operations.add(entry);
    return {
      get isCancelled() {
        return isCancelled;
      },
      onCancel: cancelling.on,
      end: () => {
        this._operations.delete(entry);
      },
    };
  }

  cancelTransferTasks() {
    // keep the order
    // 0. the commands that are not transferring yet, or not any more
    this._operations.forEach(operation => operation.cancel());
    this._operations.clear();

    // 1, remove tasks not start
    this._transferSchedulers.forEach(transfer => transfer.stop());
    this._transferSchedulers.length = 0;

    // 2. cancel running task
    this._pendingTransferTasks.forEach(t => t.cancel());
    this._pendingTransferTasks.clear();
  }

  beforeTransfer(listener: (task: TransferTask) => void) {
    this._eventEmitter.on(Event.BEFORE_TRANSFER, listener);
  }

  afterTransfer(listener: (err: Error | null, task: TransferTask) => void) {
    this._eventEmitter.on(Event.AFTER_TRANSFER, listener);
  }

  // `onTaskDone` gets the end of each task of this scheduler only.
  createTransferScheduler(
    concurrency,
    onTaskDone?: (err: Error | null, task: TransferTask) => void
  ): TransferScheduler {
    const fileService = this;
    const scheduler = new Scheduler({
      autoStart: false,
      concurrency,
    });
    if (onTaskDone) {
      scheduler.onTaskDone((err, task) => onTaskDone(err, task as TransferTask));
    }
    scheduler.onTaskStart(task => {
      this._pendingTransferTasks.add(task as TransferTask);
      this._eventEmitter.emit(Event.BEFORE_TRANSFER, task);
    });
    scheduler.onTaskDone((err, task) => {
      this._pendingTransferTasks.delete(task as TransferTask);
      if (err instanceof InactiveServiceError) {
        isIncomplete = true;
      }
      this._eventEmitter.emit(Event.AFTER_TRANSFER, err, task);
    });

    let runningPromise: Promise<void> | null = null;
    let isStopped: boolean = this._isDisposed;
    // Files are left out because the service is disposed, not because the user
    // cancelled: the caller must not take it for a success.
    let isIncomplete: boolean = false;
    const transferScheduler: TransferScheduler = {
      get size() {
        return scheduler.size;
      },
      stop() {
        isStopped = true;
        if (fileService._isDisposed && scheduler.size > 0) {
          isIncomplete = true;
        }
        scheduler.empty();
      },
      add(task: TransferTask) {
        if (isStopped) {
          isIncomplete = isIncomplete || fileService._isDisposed;
          return;
        }

        scheduler.add(task);
      },
      run() {
        if (isStopped) {
          fileService._removeScheduler(transferScheduler);
          return isIncomplete ? Promise.reject(new InactiveServiceError()) : Promise.resolve();
        }

        if (scheduler.size <= 0) {
          fileService._removeScheduler(transferScheduler);
          return Promise.resolve();
        }

        if (!runningPromise) {
          runningPromise = new Promise((resolve, reject) => {
            scheduler.onIdle(() => {
              runningPromise = null;
              fileService._removeScheduler(transferScheduler);
              if (isIncomplete) {
                reject(new InactiveServiceError());
                return;
              }
              resolve();
            });
            scheduler.start();
          });
        }
        return runningPromise;
      },
    };
    fileService._storeScheduler(transferScheduler);

    return transferScheduler;
  }

  // The documents open in the editor, if any.
  getDocumentHost(): DocumentHost {
    return this._ports.documents;
  }

  // The logger of the program.
  getLogger(): Logger {
    return this._ports.logger;
  }

  getLocalFileSystem(): FileSystem {
    return localFs;
  }

  async getRemoteFileSystem(config: ServiceConfig): Promise<FileSystem> {
    // Nothing would release this connection.
    this.assertActive();
    const remoteFs = await createRemoteIfNoneExist(getHostInfo(config), this, this._ports);
    // Another service can keep the connection open.
    this.assertActive();
    return remoteFs;
  }

  // To call when a change actually starts: the service can be disposed between
  // the request and that time. A change that has started is not interrupted.
  readonly assertActive = () => {
    if (this._isDisposed) {
      throw new InactiveServiceError();
    }
  };

  // For the changes that have not started yet.
  readonly onInactive: OnEnd = this._ending.on;

  get isDisposed(): boolean {
    return this._isDisposed;
  }

  // Without a profile, the active one; null for the root entry.
  getConfig(useProfile: string | null | undefined = this._ports.activeProfile()): ServiceConfig {
    return resolveServiceConfig(
      this._config,
      {
        profile: useProfile,
        workspace: this.workspace,
        localContext: this.baseDir,
        validator: this._configValidator,
        // The hint depends on the active profile, even when one is given.
        suggestProfile: () => this._ports.activeProfile() == null,
      },
      this._ports
    );
  }

  getAllConfig(): Array<ServiceConfig> {
    const profiles = this._config.profiles;
    return profiles ? Object.keys(profiles).map(p => this.getConfig(p)) : [];
  }

  dispose() {
    this._isDisposed = true;
    this._ending.emit(new InactiveServiceError());
    // Leave the running transfers alone, unlike `cancelTransferTasks()`: they
    // would leave partial files.
    this._transferSchedulers.forEach(scheduler => scheduler.stop());
    this._disposeWatcher();
    this._disposeFileSystem();
  }

  private _storeScheduler(scheduler: TransferScheduler) {
    this._transferSchedulers.push(scheduler);
  }

  private _removeScheduler(scheduler: TransferScheduler) {
    const index = this._transferSchedulers.findIndex(s => s === scheduler);
    if (index !== -1) {
      this._transferSchedulers.splice(index, 1);
    }
  }

  private _createWatcher() {
    this._watcherService.create(this.baseDir, this._watcherConfig);
  }

  private _disposeWatcher() {
    this._watcherService.dispose(this.baseDir);
  }

  // Whatever the active profile is.
  private _disposeFileSystem() {
    releaseRemoteFs(this);
  }
}
