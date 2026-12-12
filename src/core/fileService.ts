import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as sshConfig from 'ssh-config';
import app from '../app';
import logger from '../logger';
import { getUserSetting } from '../host';
import { replaceHomePath, resolvePath } from '../helper';
import { CONFIG_PATH, SETTING_KEY_REMOTE } from '../constants';
import upath from './upath';
import Ignore from './ignore';
import EndEvent, { OnEnd } from './endEvent';
import { FileSystem } from './fs';
import Scheduler from './scheduler';
import { createRemoteIfNoneExist, releaseRemoteFs } from './remoteFs';
import TransferTask from './transferTask';
import localFs from './localFs';

type Omit<T, U> = Pick<T, Exclude<keyof T, U>>;

interface Root {
  name: string;
  context: string;
  watcher: WatcherConfig;
  defaultProfile: string;
}

interface Host {
  host: string;
  port: number;
  username: string;
  password: string;
  remotePath: string;
  connectTimeout: number;
}

interface ServiceOption {
  protocol: string;
  remote?: string;
  uploadOnSave: boolean;
  useTempFile: boolean;
  openSsh: boolean;
  downloadOnOpen: boolean | 'confirm';
  filePerm?: number;
  dirPerm?: number;
  syncOption: {
    delete: boolean;
    skipCreate: boolean;
    ignoreExisting: boolean;
    update: boolean;
  };
  ignore: string[];
  ignoreFile: string;
  remoteExplorer: {
    filesExclude?: string[];
    order: number;
  };
  remoteTimeOffsetInHours: number;
  limitOpenFilesOnRemote: number | true;
}

interface WatcherConfig {
  files: false | string;
  autoUpload: boolean;
  autoDelete: boolean;
}

interface SftpOption {
  // sftp
  agent?: string;
  privateKeyPath?: string;
  localPrivateKeyPath?: string;
  passphrase: string | true;
  interactiveAuth: boolean | string[];
  algorithms: any;
  sshConfigPath?: string;
  concurrency: number;
  sshCustomParams?: string;
  hop: (Host & SftpOption)[] | (Host & SftpOption);
}

interface FtpOption {
  secure: boolean | 'control' | 'implicit';
  secureOptions: any;
}

export interface FileServiceConfig
  extends Root,
    Host,
    ServiceOption,
    SftpOption,
    FtpOption {
  profiles?: {
    [x: string]: FileServiceConfig;
  };
}

// The side tells which context a path is relative to: a remote path can look
// like a local one, for example `/var/www/app-prod` beside `/var/www/app`.
export type IgnoreSide = 'local' | 'remote';
// `side` is required for the callers, which know it. Without it, the side is
// guessed from the path, for the callers that are not typed.
export type IgnoreFn = (fsPath: string, side: IgnoreSide, isDirectory?: boolean) => boolean;

export interface ServiceConfig
  extends Root,
    Host,
    Omit<ServiceOption, 'ignore'>,
    SftpOption,
    FtpOption {
  ignore?: IgnoreFn | null;
}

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

type ConfigValidator = (x: any) => { message: string } | undefined;

const DEFAULT_SSHCONFIG_FILE = '~/.ssh/config';

function filesIgnoredFromConfig(config: FileServiceConfig): string[] {
  const cache = app.fsCache;
  const ignore: string[] =
    config.ignore && config.ignore.length ? config.ignore : [];

  const ignoreFile = config.ignoreFile;
  if (!ignoreFile) {
    return ignore;
  }

  let ignoreFromFile;
  if (cache.has(ignoreFile)) {
    ignoreFromFile = cache.get(ignoreFile);
  } else if (fs.existsSync(ignoreFile)) {
    ignoreFromFile = fs.readFileSync(ignoreFile).toString();
    cache.set(ignoreFile, ignoreFromFile);
  } else {
    throw new Error(
      `File ${ignoreFile} not found. Check your config of "ignoreFile"`
    );
  }

  return ignore.concat(ignoreFromFile.split(/\r?\n/g));
}

// The base directory has a lower-case drive letter on Windows, but a local
// path can have an upper-case one.
// Whether a path is in the local context, when its side is not given.
function isLocalPath(fsPath: string, localContext: string): boolean {
  // vscode will always return path with / as separator
  const normalizedPath = lowerCaseDriveLetter(path.normalize(fsPath));
  const context = lowerCaseDriveLetter(localContext);
  if (normalizedPath === context) {
    return true;
  }

  // `/var/www/app` does not contain `/var/www/app-prod`.
  const prefix = context.endsWith(path.sep) ? context : context + path.sep;
  return normalizedPath.startsWith(prefix);
}

function lowerCaseDriveLetter(fsPath: string): string {
  if (process.platform === 'win32' && fsPath.charAt(1) === ':') {
    return fsPath.charAt(0).toLowerCase() + fsPath.slice(1);
  }
  return fsPath;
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

function chooseDefaultPort(protocol) {
  return protocol === 'ftp' ? 21 : 22;
}

// Return a copy: the config of the service and of its profiles is reused.
function completeHop<T extends { port?: number }>(hop: T): T {
  const completed = { ...hop };
  // An empty entry means that there is no hop.
  if (Object.keys(hop).length > 0 && completed.port === undefined) {
    completed.port = chooseDefaultPort('sftp');
  }
  return completed;
}

function setConfigValue(config, key, value) {
  if (config[key] === undefined) {
    if (key === 'port') {
      config[key] = parseInt(value, 10);
    } else {
      config[key] = value;
    }
  }
}

function mergeConfigWithExternalRefer(
  config: FileServiceConfig
): FileServiceConfig {
  const copyed = Object.assign({}, config);

  if (config.remote) {
    const remoteMap = getUserSetting(SETTING_KEY_REMOTE);
    const remote = remoteMap.get<Record<string, any>>(config.remote);
    if (!remote) {
      throw new Error(`Can\'t not find remote "${config.remote}"`);
    }
    const remoteKeyMapping = new Map([['scheme', 'protocol']]);

    const remoteKeyIgnored = new Map([['rootPath', 1]]);

    Object.keys(remote).forEach(key => {
      if (remoteKeyIgnored.has(key)) {
        return;
      }

      const targetKey = remoteKeyMapping.has(key)
        ? remoteKeyMapping.get(key)
        : key;
      setConfigValue(copyed, targetKey, remote[key]);
    });
  }

  if (config.protocol !== 'sftp') {
    return copyed;
  }

  const sshConfigPath = replaceHomePath(
    config.sshConfigPath || DEFAULT_SSHCONFIG_FILE
  );

  const cache = app.fsCache;
  let sshConfigContent;
  if (cache.has(sshConfigPath)) {
    sshConfigContent = cache.get(sshConfigPath);
  } else {
    try {
      sshConfigContent = fs.readFileSync(sshConfigPath, 'utf8');
    } catch (error) {
      logger.warn(error.message, `load ${sshConfigPath} failed`);
      sshConfigContent = '';
    }
    cache.set(sshConfigPath, sshConfigContent);
  }

  if (!sshConfigContent) {
    return copyed;
  }

  const parsedSSHConfig = sshConfig.parse(sshConfigContent);
  const section = parsedSSHConfig.find({
    Host: copyed.host,
  });

  if (!section || !('config' in section)) {
    return copyed;
  }

  const mapping = new Map([
    ['hostname', 'host'],
    ['port', 'port'],
    ['user', 'username'],
    ['identityfile', 'privateKeyPath'],
    ['serveraliveinterval', 'keepalive'],
    ['connecttimeout', 'connTimeout'],
  ]);

  section.config.forEach(line => {
    if (!('param' in line) || !line.param) {
      return;
    }

    const key = mapping.get(line.param.toLowerCase());

    if (key !== undefined) {
      // multi-token values (e.g. unquoted spaces) are parsed as an array
      const value =
        typeof line.value === 'string' ? line.value : line.value.map(token => token.val).join(' ');
      if (key === 'host') {
        copyed[key] = value;
      } else {
        setConfigValue(copyed, key, value);
      }
    }
  });

  // Bug introduced in pull request #69 : Fix ssh config resolution
  /* const parsedSSHConfig = sshConfig.parse(sshConfigContent);
  const computed = parsedSSHConfig.compute(copyed.host);

  const mapping = new Map([
    ['hostname', 'host'],
    ['port', 'port'],
    ['user', 'username'],
    ['serveraliveinterval', 'keepalive'],
    ['connecttimeout', 'connTimeout'],
  ]);

  Object.entries<any>(computed).forEach(([param, value]) => {
    if (param.toLowerCase() === 'identityfile') {
      setConfigValue(copyed, 'privateKeyPath', value[0]);
      return;
    }

    const key = mapping.get(param.toLowerCase());

    if (key !== undefined) {
      // don't need consider config priority, always set to the resolve host.
      if (key === 'host') {
        copyed[key] = value;
      } else {
        setConfigValue(copyed, key, value);
      }
    }
  }); */

  return copyed;
}

function getCompleteConfig(
  config: FileServiceConfig,
  workspace: string
): FileServiceConfig {
  const mergedConfig = mergeConfigWithExternalRefer(config);

  if (mergedConfig.agent && mergedConfig.privateKeyPath) {
    logger.warn(
      'Config Option Conflicted. You are specifing "agent" and "privateKey" at the same time, ' +
        'the later will be ignored.'
    );
  }

  // remove the './' part from a relative path
  mergedConfig.remotePath = upath.normalize(mergedConfig.remotePath);
  if (mergedConfig.privateKeyPath) {
    mergedConfig.privateKeyPath = resolvePath(
      workspace,
      mergedConfig.privateKeyPath
    );
  }

  let hops: (Host & SftpOption)[] = [];
  if (Array.isArray(mergedConfig.hop)) {
    mergedConfig.hop = hops = mergedConfig.hop.map(completeHop);
  } else if (mergedConfig.hop) {
    mergedConfig.hop = completeHop(mergedConfig.hop);
    hops = [mergedConfig.hop];
  }
  [mergedConfig, ...hops].forEach(option => {
    if (!option.localPrivateKeyPath) {
      return;
    }

    if (option.privateKeyPath) {
      logger.warn(
        'Config Option Conflicted. You are specifing "privateKeyPath" and "localPrivateKeyPath" at the same time, ' +
          'the former will be ignored.'
      );
    }
    option.localPrivateKeyPath = resolvePath(
      workspace,
      option.localPrivateKeyPath
    );
  });

  if (mergedConfig.ignoreFile) {
    mergedConfig.ignoreFile = resolvePath(workspace, mergedConfig.ignoreFile);
  }

  // convert ingore config to ignore function
  if (mergedConfig.agent && mergedConfig.agent.startsWith('$')) {
    const evnVarName = mergedConfig.agent.slice(1);
    const val = process.env[evnVarName];
    if (!val) {
      throw new Error(`Environment variable "${evnVarName}" not found`);
    }
    mergedConfig.agent = val;
  }

  return mergedConfig;
}

function mergeProfile(
  target: FileServiceConfig,
  source: FileServiceConfig
): FileServiceConfig {
  const res = Object.assign({}, target);
  delete res.profiles;

  const keys = Object.keys(source);
  for (const key of keys) {
    if (key === 'ignore') {
      res.ignore = res.ignore.concat(source.ignore);
    } else {
      res[key] = source[key];
    }
  }

  return res;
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
  id: number;
  baseDir: string;
  workspace: string;

  constructor(baseDir: string, workspace: string, config: FileServiceConfig) {
    this.id = ++id;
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

  getLocalFileSystem(): FileSystem {
    return localFs;
  }

  async getRemoteFileSystem(config: ServiceConfig): Promise<FileSystem> {
    // Nothing would release this connection.
    this.assertActive();
    const remoteFs = await createRemoteIfNoneExist(getHostInfo(config), this);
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

  getConfig(useProfile = app.state.profile): ServiceConfig {
    let config = this._config;
    const hasProfile =
      config.profiles && Object.keys(config.profiles).length > 0;
    if (hasProfile && useProfile) {
      logger.info(`Using profile: ${useProfile}`);
      const profile = config.profiles![useProfile];
      if (!profile) {
        throw new Error(
          `Unkown Profile "${useProfile}".` +
            ' Please check your profile setting.' +
            ' You can set a profile by running command `SFTP: Set Profile`.'
        );
      }
      config = mergeProfile(config, profile);
    }

    const completeConfig = getCompleteConfig(config, this.workspace);
    const error =
      this._configValidator && this._configValidator(completeConfig);
    if (error) {
      let errorMsg = `Config validation fail: ${error.message}.`;
      if (hasProfile && app.state.profile == null) {
        errorMsg += ' You might want to set a profile first.';
      }
      throw new Error(errorMsg);
    }

    return this._resolveServiceConfig(completeConfig);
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

  private _resolveServiceConfig(
    fileServiceConfig: FileServiceConfig
  ): ServiceConfig {
    const serviceConfig: ServiceConfig = fileServiceConfig as any;

    if (serviceConfig.port === undefined) {
      serviceConfig.port = chooseDefaultPort(serviceConfig.protocol);
    }
    if (serviceConfig.protocol === 'ftp') {
      serviceConfig.concurrency = 1;
    }
    serviceConfig.ignore = this._createIgnoreFn(fileServiceConfig);

    return serviceConfig;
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

  private _createIgnoreFn(config: FileServiceConfig): ServiceConfig['ignore'] {
    const localContext = this.baseDir;
    const remoteContext = config.remotePath;

    const ignoreConfig = filesIgnoredFromConfig(config).concat(
      this._configFilePattern()
    );
    if (ignoreConfig.length <= 0) {
      return null;
    }

    const ignore = Ignore.from(ignoreConfig);
    const ignoreFunc: IgnoreFn = (fsPath, side?, isDirectory?) => {
      const isLocal = side ? side === 'local' : isLocalPath(fsPath, localContext);
      const relativePath = isLocal
        ? path.relative(localContext, fsPath)
        : upath.relative(remoteContext, fsPath);

      // skip root
      if (relativePath === '') {
        return false;
      }

      // A pattern that ends with a slash only matches a folder.
      return ignore.ignores(isDirectory ? `${relativePath}/` : relativePath);
    };

    return ignoreFunc;
  }

  // The config file can contain credentials: never transfer it, whatever the
  // ignore setting. Patterns are relative to the context.
  private _configFilePattern(): string[] {
    const configFile = path.relative(
      this.baseDir,
      path.join(this.workspace, CONFIG_PATH)
    );
    if (configFile.startsWith('..') || path.isAbsolute(configFile)) {
      return [];
    }

    return ['/' + configFile.split(path.sep).join('/')];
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
