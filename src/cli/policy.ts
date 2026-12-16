import * as path from 'path';
import { ConfigAccess, ConfigPorts, Logger } from '../core/ports';
import { CliError, accessRefused } from './errors';
import { isInside, RealPath, RealPathError, realPathOf } from './realPath';
import { readRegularFile, ReadRefused } from './safeRead';

export interface CliWarning {
  code: string;
  message: string;
}

export interface CliPortsOptions {
  // The real path of the workspace.
  workspace: string;
  // The home folder, as the core uses it for `~` (os.homedir()).
  home: string;
  // The environment of the process, as the core reads it for `agent: "$VAR"`.
  env: { [name: string]: string | undefined };
}

export interface CliPorts {
  ports: ConfigPorts;
  // The warnings recorded since the last call.
  takeWarnings(): CliWarning[];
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

  const sshFolder = () => realPathOf(path.join(home, '.ssh')).path;
  const defaultSshConfig = () => realPathOf(path.join(home, '.ssh', 'config')).path;

  // The real path of a target. `named` says how a refusal names it: with its
  // path, or without it (a key path).
  function realTarget(target: string, label: string, named: boolean, roots: string[]): RealPath {
    const name = named ? `${label} ${target}` : label;
    if (!path.isAbsolute(target)) {
      throw accessRefused(`The configuration names the ${name} by a relative path, which would depend on the current folder.`);
    }
    try {
      return realPathOf(target, roots);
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
        const real = realTarget(access.target, 'private key', false, [sshFolder()]);
        if (!isInside(real.path, sshFolder())) {
          throw accessRefused('The configuration names a private key outside ~/.ssh.');
        }
        return;
      }
      case 'context': {
        const real = realTarget(access.target, 'context folder', true, [workspace]);
        if (!isInside(real.path, workspace)) {
          throw accessRefused(`The context folder ${access.target} is outside the workspace.`);
        }
        return;
      }
      case 'ignoreFile': {
        const real = realTarget(access.target, 'ignore file', true, [workspace]);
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
        const defaultPath = defaultSshConfig();
        const real = realTarget(access.target, 'SSH config file', true, [workspace, defaultPath]);
        const isDefault = !real.outside && real.path === defaultPath;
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

  return {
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
