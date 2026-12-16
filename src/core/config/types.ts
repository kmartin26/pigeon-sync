// The types of a config: as it is read from sftp.json (FileServiceConfig), and
// as it is resolved for a profile (ServiceConfig).

type Omit<T, U> = Pick<T, Exclude<keyof T, U>>;

export interface Root {
  name: string;
  context: string;
  watcher: WatcherConfig;
  defaultProfile: string;
}

export interface Host {
  host: string;
  port: number;
  username: string;
  password: string;
  remotePath: string;
  connectTimeout: number;
}

export interface ServiceOption {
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

export interface WatcherConfig {
  files: false | string;
  autoUpload: boolean;
  autoDelete: boolean;
}

export interface SftpOption {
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

export interface FtpOption {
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

export type ConfigValidator = (x: any) => { message: string } | undefined;
