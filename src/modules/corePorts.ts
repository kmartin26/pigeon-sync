import app from '../app';
import logger from '../logger';
import { getOpenTextDocuments, getUserSetting, promptForPassword } from '../host';
import { SETTING_KEY_REMOTE } from '../constants';
import { ServicePorts } from '../core/ports';
import { ConnectionSession } from '../core/session';
import { createHostKeyPolicy } from './hostKeyPolicy';

// The connections of the extension: one session for its whole process, created
// when the first service asks for it. A connection is closed when the last file
// service that uses it is disposed; the session itself is never closed.
let extensionSession: ConnectionSession | undefined;

// The services that the extension gives to the core. Each one reads the module
// that it uses when it is called, as the core did when it imported them: a
// module that is still loading is not read too early.
export function createCorePorts(): ServicePorts {
  if (extensionSession === undefined) {
    extensionSession = new ConnectionSession();
  }
  return {
    logger,
    secretPrompt: prompt => promptForPassword(prompt),
    connectionIndicator: {
      connecting: timeout => app.sftpBarItem.showMsg('connecting...', timeout),
      connected: () => app.sftpBarItem.reset(),
    },
    // The setting is read at each resolution, so that a change applies.
    settings: {
      remote: name => getUserSetting(SETTING_KEY_REMOTE).get<Record<string, any>>(name),
    },
    // One cache for the whole window, emptied of a file when the editor saves
    // it (fileActivityMonitor.ts).
    fileCache: {
      has: fsPath => app.fsCache.has(fsPath),
      get: fsPath => app.fsCache.get(fsPath),
      set: (fsPath, content) => {
        app.fsCache.set(fsPath, content);
      },
    },
    // The profile chosen with `SFTP: Set Profile`, or the `defaultProfile` of
    // the last config loaded: one for the whole window.
    activeProfile: () => app.state.profile,
    // The extension reads what the config asks for, as it always did.
    configAccess: {
      check: () => undefined,
    },
    // The sftp.hostKeyVerification setting, read for each new connection.
    hostKeys: createHostKeyPolicy(),
    // The text documents of the editor, read each time.
    documents: {
      openDocuments: () => getOpenTextDocuments(),
    },
    session: extensionSession,
  };
}
