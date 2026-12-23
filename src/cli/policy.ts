import * as path from 'path';
import { ConfigAccess, ConfigPorts, Logger } from '../core/ports';
import { CliError, EXIT_NETWORK, accessRefused } from './errors';
import { Allowed, isInside, RealPath, RealPathError, realPathOf, walkOf } from './realPath';
import { readRegularFile, ReadRefused } from './safeRead';

export interface CliWarning {
  code: string;
  message: string;
}

export interface CliPortsOptions {
  // The real path of the workspace.
  workspace: string;
  // The path of the workspace as the user reached it, before its links are
  // resolved: a path of the configuration may go through it.
  workspaceAlias?: string;
  // The paths that this path went through when the user gave it, for a process
  // that stays: it is looked at only along them. Undefined: it is given now.
  workspaceAliasPaths?: string[];
  // The home folder, as the core uses it for `~` (os.homedir()).
  home: string;
  // The environment of the process, as the core reads it for `agent: "$VAR"`.
  env: { [name: string]: string | undefined };
}

export interface CliPorts {
  ports: ConfigPorts;
  // Where a path named by the configuration may be looked at to find a folder
  // of the workspace: in its real path, and on the way the user gave.
  workspaceAllowed: Allowed;
  // The warnings recorded since the last call.
  takeWarnings(): CliWarning[];
  // Reads a private key that the configuration names, for a command that
  // connects: its real path, computed again now, must be in ~/.ssh. Throws a
  // CliError CREDENTIALS_INVALID, whose message names no path.
  readPrivateKey(target: string): string;
}

// The only environment variable that a configuration may name.
const AGENT_VARIABLE = 'SSH_AUTH_SOCK';

// The warnings of resolve.ts that quote no value of the configuration.
const KNOWN_WARNINGS = [
  'Config Option Conflicted. You are specifing "agent" and "privateKey" at the same time, the later will be ignored.',
  'Config Option Conflicted. You are specifing "privateKeyPath" and "localPrivateKeyPath" at the same time, the former will be ignored.',
];

function warningOf(message: any): CliWarning {
  if (typeof message === 'string' && KNOWN_WARNINGS.indexOf(message) !== -1) {
    return { code: 'CONFIG_CONFLICT', message };
  }
  // Another message can quote a value or the content of a file.
  return { code: 'RESOLUTION_WARNING', message: 'The resolution reported a warning.' };
}

// The services that the core uses to resolve a configuration in the command
// line interface. The policy is fixed: it reads only in the workspace and in
// the SSH files of the user, and nothing that the configuration says can
// widen it. See cli/README.md, "Security policy".
export function createCliPorts(options: CliPortsOptions): CliPorts {
  const { workspace, home, env } = options;
  // A path named by the configuration is looked at only where these allow it
  // (see realPathOf): in the real folders, and along the walk of the paths
  // that the user chose (the workspace as given, ~/.ssh, ~/.ssh/config), so
  // that the links of the user are followed. The final checks still compare
  // real paths.
  const walk = (target: string, known?: string[]) => {
    try {
      return known ? { paths: known, real: realPathOf(target, { folders: [workspace], paths: known }) } : walkOf(target);
    } catch (error) {
      if (error instanceof RealPathError) {
        return undefined;
      }
      throw error;
    }
  };
  const aliasWalk = options.workspaceAlias ? walk(path.resolve(options.workspaceAlias), options.workspaceAliasPaths) : undefined;
  // An alias is kept only if it leads to the workspace.
  const aliasPaths = aliasWalk && aliasWalk.real.exists && aliasWalk.real.path === workspace ? aliasWalk.paths : [];
  const workspaceAllowed: Allowed = { folders: [workspace], paths: aliasPaths };
  const sshFolderWalk = walk(path.join(home, '.ssh'));
  const sshConfigWalk = walk(path.join(home, '.ssh', 'config'));
  const files = new Map<string, string>();
  const contents = new Map<string, string>();
  let warnings: CliWarning[] = [];

  const record = (message: any) => {
    warnings.push(warningOf(message));
  };
  const logger: Logger = {
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: record,
    error: record,
    critical: record,
  };

  // The real paths of ~/.ssh and ~/.ssh/config; nothing when they cannot be
  // checked.
  const sshFolder = sshFolderWalk ? sshFolderWalk.real.path : undefined;
  const defaultSshConfig = sshConfigWalk ? sshConfigWalk.real.path : undefined;

  // The real path of a target. `named` says how a refusal names it: with its
  // path, or without it (a key path).
  function realTarget(target: string, label: string, named: boolean, allowed: Allowed): RealPath {
    const name = named ? `${label} ${target}` : label;
    if (!path.isAbsolute(target)) {
      throw accessRefused(`The configuration names the ${name} by a relative path, which would depend on the current folder.`);
    }
    try {
      return realPathOf(target, allowed);
    } catch (error) {
      if (error instanceof RealPathError) {
        throw accessRefused(`The ${name} is refused: ${error.message}.`);
      }
      throw error;
    }
  }

  // Reads a file that the policy allows, and gives its content to the core
  // through the cache, under the target that the core will look for: the core
  // then never reads the file itself.
  function provide(access: ConfigAccess, real: RealPath, label: string) {
    const key = `${access.kind}\u0000${real.path}`;
    let content = contents.get(key);
    if (content === undefined) {
      try {
        content = readRegularFile(real, true);
      } catch (error) {
        if (error instanceof ReadRefused) {
          throw accessRefused(`The ${label} ${access.target} is refused: ${error.message}.`);
        }
        throw error;
      }
      contents.set(key, content);
    }
    files.set(access.target, content);
  }

  function check(access: ConfigAccess) {
    switch (access.kind) {
      case 'remoteSetting':
        throw new CliError('REMOTE_UNSUPPORTED', 'The "remote" key is not supported by the command line interface.');
      case 'environment':
        if (access.target !== AGENT_VARIABLE) {
          throw accessRefused(`The configuration names an environment variable other than ${AGENT_VARIABLE}.`);
        }
        return;
      case 'agent': {
        const agent = env[AGENT_VARIABLE];
        if (!agent || access.target !== agent) {
          throw accessRefused(`The configuration names an SSH agent other than the one of ${AGENT_VARIABLE}.`);
        }
        return;
      }
      case 'privateKey': {
        // A path on the server of the preceding connection: nothing is read
        // here. Only chains of two connections reach this point.
        if (access.onPrecedingHop) {
          return;
        }
        const real = realTarget(access.target, 'private key', false, {
          folders: sshFolder ? [sshFolder] : [],
          paths: sshFolderWalk ? sshFolderWalk.paths : [],
        });
        if (!sshFolder || !isInside(real.path, sshFolder)) {
          throw accessRefused('The configuration names a private key outside ~/.ssh.');
        }
        return;
      }
      case 'context': {
        const real = realTarget(access.target, 'context folder', true, workspaceAllowed);
        if (!isInside(real.path, workspace)) {
          throw accessRefused(`The context folder ${access.target} is outside the workspace.`);
        }
        return;
      }
      case 'ignoreFile': {
        const real = realTarget(access.target, 'ignore file', true, workspaceAllowed);
        if (!isInside(real.path, workspace)) {
          throw accessRefused(`The ignore file ${access.target} is outside the workspace.`);
        }
        if (!real.exists) {
          throw accessRefused(`The ignore file ${access.target} does not exist.`);
        }
        provide(access, real, 'ignore file');
        return;
      }
      case 'sshConfig': {
        const real = realTarget(access.target, 'SSH config file', true, {
          folders: workspaceAllowed.folders,
          paths: workspaceAllowed.paths.concat(sshConfigWalk ? sshConfigWalk.paths : []),
        });
        const isDefault = !real.outside && defaultSshConfig !== undefined && real.path === defaultSshConfig;
        if (!isDefault && !isInside(real.path, workspace)) {
          throw accessRefused(`The SSH config file ${access.target} is neither ~/.ssh/config nor in the workspace.`);
        }
        if (!real.exists) {
          if (!isDefault) {
            warnings.push({ code: 'SSH_CONFIG_MISSING', message: `The SSH config file ${access.target} does not exist.` });
          }
          files.set(access.target, '');
          return;
        }
        provide(access, real, 'SSH config file');
        return;
      }
      default:
        throw accessRefused('The configuration asks for an access that the command line interface does not know.');
    }
  }

  function readPrivateKey(target: string): string {
    const refused = (reason: string) =>
      new CliError('CREDENTIALS_INVALID', `A private key of the configuration cannot be used: ${reason}.`, EXIT_NETWORK);
    if (!path.isAbsolute(target)) {
      throw refused('it is named by a relative path');
    }
    let real: RealPath;
    try {
      real = realPathOf(target, {
        folders: sshFolder ? [sshFolder] : [],
        paths: sshFolderWalk ? sshFolderWalk.paths : [],
      });
    } catch (error) {
      if (error instanceof RealPathError) {
        throw refused(error.message);
      }
      throw error;
    }
    if (!sshFolder || real.outside || !isInside(real.path, sshFolder)) {
      throw refused('it is outside ~/.ssh');
    }
    try {
      return readRegularFile(real, false);
    } catch (error) {
      if (error instanceof ReadRefused) {
        throw refused(error.message);
      }
      throw error;
    }
  }

  return {
    workspaceAllowed,
    readPrivateKey,
    ports: {
      logger,
      // Never reached: the policy refuses `remote` first.
      settings: { remote: () => undefined },
      fileCache: {
        has: fsPath => files.has(fsPath),
        get: fsPath => files.get(fsPath),
        set: (fsPath, content) => {
          files.set(fsPath, content);
        },
      },
      configAccess: { check },
    },
    takeWarnings() {
      const taken = warnings;
      warnings = [];
      return taken;
    },
  };
}
