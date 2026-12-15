import * as vscode from 'vscode';
import { COMMAND_OPEN_CONNECTION_IN_TERMINAL } from '../constants';
import { getAllFileService } from '../modules/serviceManager';
import { ExplorerRoot } from '../modules/remoteExplorer';
import { interpolate } from '../utils';
import { reportError } from '../helper';
import { checkCommand } from './abstract/createCommand';

const isWindows = process.platform === 'win32';

// The command line is typed into the shell of the terminal (sh, bash, zsh,
// fish, PowerShell or cmd), and ssh puts the user and the host unquoted in the
// commands of ~/.ssh/config (%r, %h). Each value is therefore limited to
// characters that none of them interprets.

// A host name, an IPv4 or an IPv6 address (without zone).
const HOST = /^[A-Za-z0-9._:-]+$/;
// A user name, `DOMAIN\user` included. A backslash is never doubled nor last,
// nor first: a shell that removes it must not leave a leading `-`.
const USERNAME = /^(?:[\p{L}\p{M}\p{N}_.@-]|\\(?!\\|$))+$/u;
// A key path between double quotes. A backslash is never doubled nor last,
// so it cannot escape the closing quote in sh or fish.
const QUOTED_PATH = /^(?:[\p{L}\p{M}\p{N} _./:=,@#~'()[\]{}&+-]|\\(?!\\|$))+$/u;
// A remote path that stays a single inert word, quoted or not.
const REMOTE_PATH = /^[\p{L}\p{M}\p{N}_./:+-]+$/u;

function refuse(option: string): never {
  throw new Error(
    `Open SSH in Terminal: "${option}" contains characters that cannot be passed safely to the terminal.`
  );
}

function hasHop(config) {
  const { hop } = config;
  if (Array.isArray(hop)) {
    return hop.length > 0;
  }
  return Boolean(hop && Object.keys(hop).length > 0);
}

function shouldUseAgent(config) {
  return typeof config.agent === 'string' && config.agent.length > 0;
}

// localPrivateKeyPath takes precedence over privateKeyPath
function getKeyPath(config): string | undefined {
  return [config.localPrivateKeyPath, config.privateKeyPath].find(
    keyPath => typeof keyPath === 'string' && keyPath.length > 0
  );
}

function adaptPath(filepath) {
  if (isWindows) {
    return filepath.replace(/\\\\/g, '\\');
  }

  // convert to unix style
  return filepath.replace(/\\\\/g, '/').replace(/\\/g, '/');
}

function getDestination(config) {
  const { host, username } = config;
  if (typeof host !== 'string' || !HOST.test(host) || host.startsWith('-')) {
    refuse('host');
  }
  if (typeof username !== 'string' || !USERNAME.test(username) || /^[-\\]/.test(username)) {
    refuse('username');
  }
  return `"${username}@${host}"`;
}

function getPortOption(port) {
  if (port === undefined || port === null) {
    return undefined;
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    refuse('port');
  }
  return `-p ${port}`;
}

function getKeyOption(config) {
  if (shouldUseAgent(config)) {
    return undefined;
  }
  const keyPath = getKeyPath(config);
  if (keyPath === undefined) {
    return undefined;
  }
  const adapted = adaptPath(keyPath);
  if (!QUOTED_PATH.test(adapted)) {
    refuse(config.localPrivateKeyPath === keyPath ? 'localPrivateKeyPath' : 'privateKeyPath');
  }
  return `-i "${adapted}"`;
}

// sshCustomParams is shell code written by the author of the configuration and
// is passed as is. Only the remote path that it receives is checked.
function getCustomParams(config) {
  const { sshCustomParams, remotePath } = config;
  if (!sshCustomParams) {
    return undefined;
  }
  if (
    sshCustomParams.includes('${remotePath}') &&
    (typeof remotePath !== 'string' ||
      !REMOTE_PATH.test(remotePath) ||
      remotePath.startsWith('-') ||
      remotePath.startsWith('+'))
  ) {
    refuse('remotePath');
  }
  return interpolate(sshCustomParams, { remotePath });
}

export function getSshCommand(config): string {
  if (hasHop(config)) {
    throw new Error(
      'Open SSH in Terminal does not support "hop": the terminal would open the first host instead of the server of this configuration.'
    );
  }

  return [
    'ssh -t',
    getDestination(config),
    getPortOption(config.port),
    getKeyOption(config),
    getCustomParams(config),
  ]
    .filter(part => part !== undefined)
    .join(' ');
}

export default checkCommand({
  id: COMMAND_OPEN_CONNECTION_IN_TERMINAL,

  // The caller does not wait for this command, so it reports its own errors.
  async handleCommand(exploreItem?: ExplorerRoot) {
    try {
      let remoteConfig;
      if (exploreItem && exploreItem.explorerContext) {
        remoteConfig = exploreItem.explorerContext.config;
        if (remoteConfig.protocol !== 'sftp') {
          return;
        }
      } else {
        const remoteItems = getAllFileService().reduce<
          { label: string; description: string; config: any }[]
        >((result, fileService) => {
          const config = fileService.getConfig();
          if (config.protocol === 'sftp') {
            result.push({
              label: config.name || config.remotePath,
              description: config.host,
              config,
            });
          }
          return result;
        }, []);
        if (remoteItems.length <= 0) {
          return;
        }

        const item = await vscode.window.showQuickPick(remoteItems, {
          placeHolder: 'Select a folder...',
        });
        if (item === undefined) {
          return;
        }

        remoteConfig = item.config;
      }

      // Checked before the terminal is created: nothing is typed on a refusal.
      const sshCommand = getSshCommand(remoteConfig);
      const terminal = vscode.window.createTerminal(remoteConfig.name);
      terminal.sendText(sshCommand);
      terminal.show();
    } catch (error) {
      reportError(error);
    }
  },
});
