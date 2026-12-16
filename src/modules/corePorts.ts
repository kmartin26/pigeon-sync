import app from '../app';
import logger from '../logger';
import { promptForPassword } from '../host';
import { ServicePorts } from '../core/ports';

// The services that the extension gives to the core. Each one reads the module
// that it uses when it is called, as the core did when it imported them: a
// module that is still loading is not read too early.
export function createCorePorts(): ServicePorts {
  return {
    logger,
    secretPrompt: prompt => promptForPassword(prompt),
    connectionIndicator: {
      connecting: timeout => app.sftpBarItem.showMsg('connecting...', timeout),
      connected: () => app.sftpBarItem.reset(),
    },
  };
}
