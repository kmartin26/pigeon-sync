// The options that a command that connects lets a configuration give to ssh2.
// Every key of an entry reaches `Client.connect` of ssh2 (the configuration
// keeps unknown keys, and the file service passes them on): an option that
// ssh2 reads can change the user that authenticates, the agent that signs,
// or the checks of the connection. This module does not load ssh2.
import { CliError, EXIT_CONFIG } from './errors';

// The options that `Client.connect` of ssh2 reads, as the configuration may
// give them.
export const ALLOWED_OPTIONS = [
  'host',
  'hostname',
  'port',
  'username',
  'password',
  'passphrase',
  'privateKey',
  // Limited to the agent of SSH_AUTH_SOCK by the policy of the configuration.
  'agent',
  'forceIPv4',
  'forceIPv6',
  // Only { serverHostKey: [...] }: see checkAlgorithms.
  'algorithms',
];

// The options that `Client.connect` of ssh2 reads and that a configuration
// may not give: another user or agent than the ones of the destination id
// (`authHandler`, `user`), the forwarding of the agent, the end of the
// timeouts, or what the program itself sets.
export const REFUSED_OPTIONS = [
  'authHandler',
  'user',
  'agentForward',
  'debug',
  'hostHash',
  'hostVerifier',
  'ident',
  'keepaliveInterval',
  'keepaliveCountMax',
  'localAddress',
  'localPort',
  'localHostname',
  'localUsername',
  'readyTimeout',
  'sock',
  'strictVendor',
  'timeout',
  'tryKeyboard',
];

// The host key algorithms of ssh2 (SUPPORTED_SERVER_HOST_KEY of
// ssh2/lib/protocol/constants.js), written here so that this module does not
// load ssh2. A test compares them with the library.
export const SERVER_HOST_KEY_ALGORITHMS = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-512',
  'rsa-sha2-256',
  'ssh-rsa',
  'ssh-dss',
];

const MAX_CONNECT_TIMEOUT = 600000;

const hasOwn = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

function unsupported(connection: number, message: string): CliError {
  return new CliError('CONFIG_UNSUPPORTED', `Connection ${connection} of the configuration ${message}`, EXIT_CONFIG);
}

function isPlainObject(value: any): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkAlgorithms(value: any, connection: number) {
  const keys = isPlainObject(value) ? Object.keys(value) : null;
  const list = keys && keys.length === 1 && keys[0] === 'serverHostKey' ? value.serverHostKey : null;
  if (
    !Array.isArray(list) ||
    list.length === 0 ||
    !list.every(name => typeof name === 'string' && SERVER_HOST_KEY_ALGORITHMS.includes(name)) ||
    new Set(list).size !== list.length
  ) {
    throw unsupported(
      connection,
      'gives "algorithms" other than { "serverHostKey": [...] } with known host key types, without repetition.'
    );
  }
}

// The entries of a resolved configuration, one per connection: the entry, then
// its hop. The targets have at most one hop, without hops of its own.
export function connectionEntries(config: any): any[] {
  const hop = config.hop;
  if (Array.isArray(hop)) {
    return hop.length > 0 ? [config, hop[0]] : [config];
  }
  return isPlainObject(hop) && Object.keys(hop).length > 0 ? [config, hop] : [config];
}

// Refuses, before any connection, an option of an entry that a command that
// connects does not let a configuration give. Looks at the own keys of the
// entries, whatever their value.
export function checkConnectOptions(config: any) {
  connectionEntries(config).forEach((entry, index) => {
    const connection = index + 1;
    const refused = REFUSED_OPTIONS.find(key => hasOwn(entry, key));
    if (refused !== undefined) {
      throw unsupported(connection, `gives the option "${refused}", which the command line interface does not support.`);
    }
    if (hasOwn(entry, 'algorithms')) {
      checkAlgorithms(entry.algorithms, connection);
    }
    if (hasOwn(entry, 'connectTimeout') || index === 0) {
      const timeout = entry.connectTimeout;
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_CONNECT_TIMEOUT) {
        throw unsupported(connection, `needs a "connectTimeout" from 1 to ${MAX_CONNECT_TIMEOUT} milliseconds.`);
      }
    }
  });
}
