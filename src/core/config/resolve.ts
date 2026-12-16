import * as fs from 'fs';
import * as path from 'path';
import * as sshConfig from 'ssh-config';
import { replaceHomePath, resolvePath } from '../../helper/paths';
import { isConfigFile } from '../configFile';
import upath from '../upath';
import Ignore from '../ignore';
import { ConfigPorts } from '../ports';
import {
  ConfigValidator,
  FileServiceConfig,
  Host,
  IgnoreFn,
  ServiceConfig,
  SftpOption,
} from './types';

const DEFAULT_SSHCONFIG_FILE = '~/.ssh/config';

export interface ResolveOptions {
  // The profile to use, explicitly: null or undefined for the root entry.
  profile: string | null | undefined;
  // The folder of the config file: relative key and ignore file paths are
  // resolved from it.
  workspace: string;
  // The local folder of the entry (its context): the local paths of the ignore
  // patterns are relative to it.
  localContext: string;
  // Without a validator, the config is not validated.
  validator?: ConfigValidator;
  // Whether a validation error of a config with profiles suggests setting a
  // profile. Called only for such an error.
  suggestProfile: () => boolean;
}

function filesIgnoredFromConfig(config: FileServiceConfig, ports: ConfigPorts): string[] {
  const cache = ports.fileCache;
  const ignore: string[] =
    config.ignore && config.ignore.length ? config.ignore : [];

  const ignoreFile = config.ignoreFile;
  if (!ignoreFile) {
    return ignore;
  }

  ports.configAccess.check({ kind: 'ignoreFile', target: ignoreFile });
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

export function chooseDefaultPort(protocol) {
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

// Whether the connection goes through hops, as the SSH client decides it.
export function hasHops(hop): boolean {
  return (Array.isArray(hop) && hop.length > 0) || (!!hop && Object.keys(hop).length > 0);
}

// One connection that the SSH client opens for a config.
export interface Connection {
  // A copy of the entry of the config (the root entry or a hop), as the SSH
  // client makes it: a missing port is 22.
  entry: any;
  // Whether `privateKeyPath` is read on the preceding connection, not here.
  onPrecedingHop: boolean;
  // Whether the client of this connection connects again through `connect()`.
  // It then reads the key on this machine when the key read so far is empty.
  connectsAgain: boolean;
  // Whether the connection goes through the socket that the preceding
  // connection forwards to the host and the port of the entry. Otherwise the
  // connection is opened from this machine.
  forwarded: boolean;
}

// A copy of each entry, as the SSH client makes it: the own properties only.
function copyEntries(entries: any[]): any[] {
  return entries.map(entry => {
    const copy = { ...entry };
    if (copy.port === undefined) {
      copy.port = 22;
    }
    return copy;
  });
}

// The connections of a list of entries, with the rules of sshClient.ts
// (`_doConnect`, `_loadPrivateKey`): each entry but the last connects through
// its own client, which connects again without the forwarded socket. When such
// an entry, after the first, has hops of its own, its client goes through them
// too. The last entry uses the forwarded socket; its hops are ignored. The
// lists are walked without recursion, whatever their depth.
function connectionsOf(entries: any[]): Connection[] {
  const connections: Connection[] = [];
  const lists = [{ entries: copyEntries(entries), next: 0, nested: false }];
  while (lists.length > 0) {
    const list = lists[lists.length - 1];
    if (list.next === list.entries.length) {
      lists.pop();
      continue;
    }
    const index = list.next++;
    const entry = list.entries[index];
    const last = list.entries.length - 1;
    if (index > 0 && index < last && hasHops(entry.hop)) {
      lists.push({ entries: copyEntries([entry].concat(entry.hop)), next: 0, nested: true });
      continue;
    }
    connections.push({
      entry,
      onPrecedingHop: list.nested || index > 0,
      connectsAgain: index < last,
      forwarded: index === last,
    });
  }
  return connections;
}

// The connections that the SSH client opens for a config, in their order, the
// last one to the server of the files.
export function connectionChain(config: { hop?: any }): Connection[] {
  if (!hasHops(config.hop)) {
    // Like the copies of the entries, and like the options of the connection
    // (fileService.ts, `getHostInfo`): the own properties only.
    return [{ entry: { ...config }, onPrecedingHop: false, connectsAgain: false, forwarded: false }];
  }
  return connectionsOf([config].concat(config.hop));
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
  config: FileServiceConfig,
  ports: ConfigPorts
): FileServiceConfig {
  const { logger } = ports;
  const copyed = Object.assign({}, config);

  if (config.remote) {
    ports.configAccess.check({ kind: 'remoteSetting', target: config.remote });
    const remote = ports.settings.remote(config.remote);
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

  ports.configAccess.check({ kind: 'sshConfig', target: sshConfigPath });
  const cache = ports.fileCache;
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

// Declares the agents and the keys that the SSH client will use for each
// connection of the chain: a key is read even when an agent is given. The
// paths of nested hops are not resolved: they are declared as they are read.
function checkConnectionAccess(config: FileServiceConfig, ports: ConfigPorts) {
  connectionChain(config).forEach(({ entry, onPrecedingHop, connectsAgain }) => {
    if (entry.agent) {
      ports.configAccess.check({ kind: 'agent', target: entry.agent });
    }
    if (entry.privateKey) {
      return;
    }
    if (entry.localPrivateKeyPath) {
      ports.configAccess.check({ kind: 'privateKey', target: entry.localPrivateKeyPath });
    } else if (entry.privateKeyPath) {
      if (!onPrecedingHop) {
        ports.configAccess.check({ kind: 'privateKey', target: entry.privateKeyPath });
        return;
      }
      ports.configAccess.check({ kind: 'privateKey', target: entry.privateKeyPath, onPrecedingHop: true });
      // An empty key read on the preceding connection is read again here.
      if (connectsAgain) {
        ports.configAccess.check({ kind: 'privateKey', target: entry.privateKeyPath });
      }
    }
  });
}

function getCompleteConfig(
  config: FileServiceConfig,
  workspace: string,
  ports: ConfigPorts
): FileServiceConfig {
  const { logger } = ports;
  const mergedConfig = mergeConfigWithExternalRefer(config, ports);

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
    ports.configAccess.check({ kind: 'environment', target: evnVarName });
    const val = process.env[evnVarName];
    if (!val) {
      throw new Error(`Environment variable "${evnVarName}" not found`);
    }
    mergedConfig.agent = val;
  }

  if (mergedConfig.protocol === 'sftp') {
    checkConnectionAccess(mergedConfig, ports);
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

// Whatever the ignore setting, the config files are never transferred.
function createIgnoreFn(
  config: FileServiceConfig,
  localContext: string,
  ports: ConfigPorts
): IgnoreFn {
  const remoteContext = config.remotePath;

  const ignoreConfig = filesIgnoredFromConfig(config, ports);
  if (ignoreConfig.length <= 0) {
    return isConfigFile;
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

  return (fsPath, side, isDirectory) =>
    isConfigFile(fsPath) || ignoreFunc(fsPath, side, isDirectory);
}

function completeServiceConfig(
  fileServiceConfig: FileServiceConfig,
  localContext: string,
  ports: ConfigPorts
): ServiceConfig {
  const serviceConfig: ServiceConfig = fileServiceConfig as any;

  if (serviceConfig.port === undefined) {
    serviceConfig.port = chooseDefaultPort(serviceConfig.protocol);
  }
  if (serviceConfig.protocol === 'ftp') {
    serviceConfig.concurrency = 1;
  }
  serviceConfig.ignore = createIgnoreFn(fileServiceConfig, localContext, ports);

  return serviceConfig;
}

// Resolves a config, as read from sftp.json, for the profile given in the
// options. It reads nothing but its arguments, its ports and the files and
// variables that the config names; the config is not changed.
export function resolveServiceConfig(
  rawConfig: FileServiceConfig,
  options: ResolveOptions,
  ports: ConfigPorts
): ServiceConfig {
  const { profile: useProfile } = options;
  let config = rawConfig;
  const hasProfile =
    config.profiles && Object.keys(config.profiles).length > 0;
  if (hasProfile && useProfile) {
    ports.logger.info(`Using profile: ${useProfile}`);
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

  const completeConfig = getCompleteConfig(config, options.workspace, ports);
  const error = options.validator && options.validator(completeConfig);
  if (error) {
    let errorMsg = `Config validation fail: ${error.message}.`;
    if (hasProfile && options.suggestProfile()) {
      errorMsg += ' You might want to set a profile first.';
    }
    throw new Error(errorMsg);
  }

  return completeServiceConfig(completeConfig, options.localContext, ports);
}

