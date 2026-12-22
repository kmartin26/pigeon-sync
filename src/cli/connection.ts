// The SFTP connection of a command that connects (pigeon doctor): the checks
// made before any connection (trust store, credentials), the services that the
// core uses, and the translation of a failure into a fixed message. This
// module loads ssh2: doctor.ts requires it only once the destination policy
// allows the destination.
import { utils as sshUtils } from 'ssh2';
import { CliError, EXIT_INTERNAL, EXIT_NETWORK } from './errors';
import { connectionEntries } from './connectOptions';
import CustomError from '../core/customError';
import FileService from '../core/fileService';
import { FileSystem, FileType } from '../core/fs';
import { hostKeyEndpoint } from '../core/hostKeys/endpoint';
import { keysOf } from '../core/hostKeys/knownHosts';
import { readTrustStore, TrustStoreError } from '../core/hostKeys/store';
import { createStoreVerifier } from '../core/hostKeys/verifier';
import { ConfigPorts, HostKeyEndpoint, HostKeyVerifier, ServicePorts } from '../core/ports';
import { hostKeyEndpointOf } from '../core/remote-client/endpointOf';
import { ErrorCode } from '../core/remote-client/remoteClient';
import { isEncryptedKeyWithoutPassphrase } from '../core/remote-client/sshClient';
import { ConnectionSession } from '../core/session';

function networkError(code: string, message: string, details?: object): CliError {
  return new CliError(code, message, EXIT_NETWORK, details);
}

// The server of each connection, as the SSH client verifies it: the first one
// by its `hostname` or `host`, the one behind the bastion by the host and the
// port given to the bastion.
function endpointsOf(config: any): Array<HostKeyEndpoint | null> {
  return connectionEntries(config).map((entry, index) =>
    index === 0
      ? hostKeyEndpointOf({ host: entry.host, hostname: entry.hostname, port: entry.port })
      : hostKeyEndpointOf({ host: entry.host, port: entry.port === undefined ? 22 : entry.port, sock: true })
  );
}

// Reads the trust store once, before any connection: each server of the chain
// must have a trusted key.
export function checkHostKeys(config: any, storePath: string) {
  let store;
  try {
    store = readTrustStore(storePath);
  } catch (error) {
    if (error instanceof TrustStoreError) {
      throw networkError('TRUST_STORE_INVALID', error.message);
    }
    throw error;
  }
  endpointsOf(config).forEach((endpoint, index) => {
    const name = endpoint === null ? null : hostKeyEndpoint(endpoint.host, endpoint.port);
    if (name === null) {
      throw networkError('HOST_KEY_UNKNOWN', `The trust store cannot name the server of connection ${index + 1}.`);
    }
    if (keysOf(store, name).length === 0) {
      throw networkError(
        'HOST_KEY_UNKNOWN',
        `The trust store has no host key for ${name} (connection ${index + 1}). ` +
          'Verify its fingerprint with its administrator, then run pigeon trust.',
        { server: name }
      );
    }
  });
}

function interactiveRequired(connection: number, what: string): CliError {
  return networkError(
    'AUTH_INTERACTIVE_REQUIRED',
    `Connection ${connection} of the configuration needs ${what}, and the command line interface never asks. ` +
      'Use a private key without passphrase prompt, the agent of SSH_AUTH_SOCK, or a password in the configuration.'
  );
}

// The key of one connection, checked as ssh2 will read it. The core asks for a
// passphrase when the key is encrypted and none is given: this is refused
// first.
function checkKey(content: string, passphrase: any, connection: number) {
  if (typeof passphrase !== 'string' && isEncryptedKeyWithoutPassphrase(content)) {
    throw interactiveRequired(connection, 'the passphrase of its private key');
  }
  let parsed: any = sshUtils.parseKey(content, typeof passphrase === 'string' ? passphrase : undefined);
  if (Array.isArray(parsed)) {
    parsed = parsed[0];
  }
  if (!parsed || parsed instanceof Error || typeof parsed.isPrivateKey !== 'function' || !parsed.isPrivateKey()) {
    throw networkError(
      'CREDENTIALS_INVALID',
      `The private key of connection ${connection} cannot be used: it is not a private key, or its passphrase is wrong.`
    );
  }
}

// The credentials of an entry, each one a string when it is given.
const CREDENTIAL_KEYS = ['password', 'agent', 'privateKeyPath', 'localPrivateKeyPath', 'privateKey', 'passphrase'];

// Whether the core counts the entry as giving its credentials (sshClient.ts,
// `_hasProvideAuth`): otherwise it asks for a password. An inline key alone
// does not count.
function givesCredentials(entry: any): boolean {
  return ['password', 'agent', 'privateKeyPath', 'localPrivateKeyPath'].some(key => entry[key] != undefined);
}

// Checks the credentials of each connection without any prompt, and gives a
// copy of the configuration where each key is read already, by the command
// line interface: the core then reads no key path. The paths stay in the
// copy, so that the core counts them as given.
export function prepareCredentials(config: any, readPrivateKey: (target: string) => string): any {
  const entries = connectionEntries(config);
  const prepared = entries.map((entry, index) => {
    const connection = index + 1;
    if (entry.interactiveAuth) {
      throw interactiveRequired(connection, 'answers typed by the user (interactiveAuth)');
    }
    if (entry.passphrase === true) {
      throw interactiveRequired(connection, 'a passphrase typed by the user');
    }
    // ssh2 ignores a credential that is not a string: the check would pass
    // and the connection would go on without it.
    const wrongType = CREDENTIAL_KEYS.find(key => entry[key] != undefined && typeof entry[key] !== 'string');
    if (wrongType !== undefined) {
      throw networkError(
        'CREDENTIALS_INVALID',
        `Connection ${connection} of the configuration gives "${wrongType}" as another value than a string.`
      );
    }
    // ssh2 ignores an empty agent or key path too. An empty password is a
    // password.
    const empty = ['agent', 'privateKeyPath', 'localPrivateKeyPath'].find(key => entry[key] === '');
    if (empty !== undefined) {
      throw networkError('CREDENTIALS_INVALID', `Connection ${connection} of the configuration gives an empty "${empty}".`);
    }
    if (!givesCredentials(entry)) {
      throw interactiveRequired(connection, 'a password');
    }
    let content: string | undefined;
    // The order of the core (sshClient.ts, `_loadPrivateKey`).
    if (typeof entry.privateKey === 'string' && entry.privateKey !== '') {
      content = entry.privateKey;
    } else if (entry.localPrivateKeyPath) {
      content = readPrivateKey(entry.localPrivateKeyPath);
    } else if (entry.privateKeyPath) {
      if (index > 0) {
        throw networkError(
          'CREDENTIALS_UNSUPPORTED',
          `Connection ${connection} names its key with privateKeyPath, which is read on the server before it. ` +
            'The command line interface reads keys on this machine only: use localPrivateKeyPath.'
        );
      }
      content = readPrivateKey(entry.privateKeyPath);
    }
    if (content === undefined) {
      return { ...entry };
    }
    checkKey(content, entry.passphrase, connection);
    return { ...entry, privateKey: content };
  });
  const result = prepared[0];
  if (prepared.length > 1) {
    result.hop = Array.isArray(config.hop) ? [prepared[1]] : prepared[1];
  }
  return result;
}

// The last host key refused by the verifier, to tell why the core refused it.
interface Refusal {
  code: 'HOST_KEY_UNKNOWN' | 'HOST_KEY_CHANGED' | 'TRUST_STORE_INVALID';
  message: string;
  server: string | null;
}

function recordingVerifier(verifier: HostKeyVerifier, refusals: Refusal[]): HostKeyVerifier {
  return {
    verify(endpoint, key) {
      const verdict = verifier.verify(endpoint, key);
      if (verdict.trusted !== true) {
        refusals.push({ code: verdict.code, message: verdict.message, server: hostKeyEndpoint(endpoint.host, endpoint.port) });
      }
      return verdict;
    },
  };
}

const MESSAGES = {
  NETWORK_ERROR: 'The connection to the server failed.',
  CONNECTION_TIMEOUT: 'The server did not complete the connection in time.',
  AUTH_FAILED: 'The server refused the authentication.',
  SFTP_UNAVAILABLE: 'The server refused the SFTP subsystem.',
  CONNECTION_LOST: 'The connection to the server was lost.',
};

// The reason NO_MORE_AUTH_METHODS_AVAILABLE of an SSH disconnection.
const NO_MORE_AUTH_METHODS = 14;

// A failure of the connection, as a fixed message: never the text of ssh2 or
// of the server.
export function connectionFailure(error: any, refusals: Refusal[]): CliError {
  if (error instanceof CustomError) {
    const code = error.code as unknown;
    if (code === ErrorCode.HOST_KEY_REFUSED) {
      const refusal = refusals[refusals.length - 1];
      if (refusal) {
        return networkError(refusal.code, refusal.message, refusal.server === null ? undefined : { server: refusal.server });
      }
      return networkError('HOST_KEY_CHANGED', 'The server presented another host key during the connection.');
    }
    if (code === ErrorCode.CONNECT_CANCELLED) {
      return networkError('AUTH_INTERACTIVE_REQUIRED', 'The connection needs an answer typed by the user, and the command line interface never asks.');
    }
  }
  const level = error && typeof error.level === 'string' ? error.level : null;
  switch (level) {
    case 'client-socket':
    case 'client-dns':
    case 'protocol':
    case 'handshake':
    case 'hop-forward':
    case 'connection-closed':
      return networkError('NETWORK_ERROR', MESSAGES.NETWORK_ERROR);
    case 'client-timeout':
      return networkError('CONNECTION_TIMEOUT', MESSAGES.CONNECTION_TIMEOUT);
    case 'client-authentication':
    case 'agent':
      return networkError('AUTH_FAILED', MESSAGES.AUTH_FAILED);
    case 'sftp-subsystem':
      return networkError('SFTP_UNAVAILABLE', MESSAGES.SFTP_UNAVAILABLE);
    default:
  }
  // A disconnection by the server: its reason, without a level.
  if (level === null && error && typeof error.sshCode === 'number') {
    return error.sshCode === NO_MORE_AUTH_METHODS
      ? networkError('AUTH_FAILED', MESSAGES.AUTH_FAILED)
      : networkError('NETWORK_ERROR', MESSAGES.NETWORK_ERROR);
  }
  return new CliError('INTERNAL_ERROR', 'Internal error.', EXIT_INTERNAL);
}

// The status of SFTP for a missing file and for a refused access.
const NO_SUCH_FILE = 2;
const PERMISSION_DENIED = 3;

export type RemotePathState = 'folder' | 'missing' | 'not-folder';

// The remote root, by lstat: a link is not followed. Without its final
// separators: a server follows a link named with a final "/".
export async function inspectRemotePath(fs: FileSystem, remotePath: string): Promise<RemotePathState> {
  const target = remotePath.replace(/\/+$/, '') || '/';
  let stats;
  try {
    stats = await fs.lstat(target);
  } catch (error) {
    const code = error && typeof error.code === 'number' ? error.code : null;
    if (code === NO_SUCH_FILE) {
      return 'missing';
    }
    if (code !== null) {
      throw networkError(
        'REMOTE_PATH_UNREADABLE',
        code === PERMISSION_DENIED
          ? 'The server refused to read the remote path.'
          : 'The server could not read the remote path.'
      );
    }
    throw networkError('CONNECTION_LOST', MESSAGES.CONNECTION_LOST);
  }
  return stats.type === FileType.Directory ? 'folder' : 'not-folder';
}

export interface Connection {
  // Resolves with the remote file system, or rejects with a CliError.
  open(): Promise<FileSystem>;
  // Closes every connection, also while it opens; returns at once.
  close(): void;
  // Destroys what a closed connection left open: its server may never close
  // its side. For a `persistent` connection only.
  drop(): void;
}

// One session and one file service for the command. Nothing is asked to the
// user: the prompt of the core gets no answer, which it reads as cancelled.
export function createConnection(options: {
  config: any;
  prepared: any;
  baseDir: string;
  workspace: string;
  storePath: string;
  configPorts: ConfigPorts;
  // For a program that goes on after the command: see `drop`.
  persistent?: boolean;
}): Connection {
  const session = new ConnectionSession({ retain: options.persistent === true });
  const refusals: Refusal[] = [];
  const verifier = recordingVerifier(createStoreVerifier(options.storePath), refusals);
  const ports: ServicePorts = {
    ...options.configPorts,
    secretPrompt: async () => undefined,
    connectionIndicator: { connecting: () => undefined, connected: () => undefined },
    activeProfile: () => null,
    hostKeys: { verifier: () => verifier },
    documents: { openDocuments: () => [] },
    session,
  };
  const service = new FileService(options.baseDir, options.workspace, options.config, ports);
  let closed = false;
  return {
    async open() {
      try {
        return await service.getRemoteFileSystem(options.prepared);
      } catch (error) {
        throw connectionFailure(error, refusals);
      }
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      // Forced first: a release would end the connection as usual, and wait
      // for the server.
      try {
        session.close();
      } finally {
        service.dispose();
      }
    },
    drop() {
      session.drop();
    },
  };
}
