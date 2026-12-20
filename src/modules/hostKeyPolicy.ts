import * as os from 'os';
import logger from '../logger';
import { executeCommand, getUserSetting, showWarningMessage } from '../host';
import { HostKeyPolicy } from '../core/ports';
import { createStoreVerifier, trustStorePath } from '../core/hostKeys';

// The verification of SSH host keys in the extension, set by the
// `sftp.hostKeyVerification` setting: "off" (the default) keeps the behavior of
// before and warns once per window; "strict" refuses a key that the trust
// store does not hold.

interface Memento {
  get<T>(key: string): T | undefined;
  update(key: string, value: any): Thenable<void>;
}

const DISMISSED = 'pigeon.hostKeyWarning.dismissed';
const OPEN_SETTINGS = 'Open Settings';
const DONT_SHOW_AGAIN = "Don't Show Again";
const WARNING =
  'Pigeon Sync does not verify the host keys of SSH servers (sftp.hostKeyVerification is "off"). ' +
  'A server that impersonates yours could receive your credentials.';

let memento: Memento | undefined;
let warned = false;

// The state where "Don't Show Again" is kept, given at activation.
export function initHostKeyPolicy(state: Memento) {
  memento = state;
}

// Only the value of the user (or of the remote machine) counts: the setting has
// the `machine` scope, and a value that a workspace or a folder would give is
// ignored, so that a cloned repository cannot turn the verification off.
export function hostKeyVerificationMode(): 'off' | 'strict' {
  const inspected = getUserSetting('sftp').inspect<string>('hostKeyVerification');
  return inspected && inspected.globalValue === 'strict' ? 'strict' : 'off';
}

function warnOnce() {
  if (warned) {
    return;
  }
  warned = true;
  if (memento && memento.get<boolean>(DISMISSED) === true) {
    return;
  }
  // The connection does not wait for the answer.
  Promise.resolve(showWarningMessage(WARNING, OPEN_SETTINGS, DONT_SHOW_AGAIN))
    .then(choice => {
      if (choice === OPEN_SETTINGS) {
        return executeCommand('workbench.action.openSettings', 'sftp.hostKeyVerification');
      }
      if (choice === DONT_SHOW_AGAIN && memento) {
        return memento.update(DISMISSED, true);
      }
      return undefined;
    })
    .then(undefined, () => undefined);
}

export function createHostKeyPolicy(): HostKeyPolicy {
  return {
    verifier: () =>
      hostKeyVerificationMode() === 'strict'
        ? createStoreVerifier(trustStorePath(process.platform, process.env, os.homedir()))
        : undefined,
    unverified: () => {
      logger.info('Host key verification is off: the host key of the SSH server is not checked.');
      try {
        warnOnce();
      } catch (error) {
        // A warning never stops a connection.
      }
    },
  };
}

// For the tests.
export function resetHostKeyWarning() {
  warned = false;
  memento = undefined;
}
