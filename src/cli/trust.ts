// `pigeon trust`: adds the host key of a server to the trust store once the
// user has given its fingerprint, obtained from another channel. This module
// loads ssh2: run.ts requires it only for this command, so that the offline
// commands never load it.
import * as fs from 'fs';
import * as path from 'path';
import { TrustOptions } from './args';
import { CliError, EXIT_NETWORK, EXIT_OK, usageError } from './errors';
import { document, Output } from './output';
import { Evaluation, TargetResult } from './targets';
import { printable } from './text';
import { hostKeyEndpoint } from '../core/hostKeys/endpoint';
import { fingerprintOf, parseFingerprint } from '../core/hostKeys/fingerprint';
import {
  HOST_KEY_TYPES,
  HostKey,
  keysOf,
  parseHostKeyText,
  withKeyAdded,
  withKeysRemoved,
  withKeysReplaced,
} from '../core/hostKeys/knownHosts';
import { probeHostKey } from '../core/hostKeys/probe';
import { readTrustStore, TrustStoreError, trustStorePath, updateTrustStore } from '../core/hostKeys/store';

// How long the key exchange may take.
export const PROBE_TIMEOUT = 15000;

export interface TrustRequest {
  // 1 for the first connection of the chain, 2 for the second.
  hop: number;
  fingerprint: string | null;
  key: HostKey | null;
  keyType: string | null;
  replace: boolean;
  remove: boolean;
}

// Checks the options of `trust`, before any file is read. Throws a usage
// error, which never quotes a value.
export function checkTrustOptions(options: TrustOptions): TrustRequest {
  if (options.hop !== undefined && options.hop !== '1' && options.hop !== '2') {
    throw usageError('--hop takes 1 or 2.');
  }
  const hop = options.hop === '2' ? 2 : 1;
  if (options.remove) {
    if (options.fingerprint !== undefined || options.key !== undefined || options.keyType !== undefined || options.replace) {
      throw usageError('--remove takes no --fingerprint, --key, --key-type or --replace.');
    }
    return { hop, fingerprint: null, key: null, keyType: null, replace: false, remove: true };
  }
  if (options.fingerprint === undefined) {
    throw usageError(
      'pigeon trust needs --fingerprint SHA256:<base64>: the fingerprint of the host key, ' +
        'obtained from the administrator of the server or another trusted channel.'
    );
  }
  const fingerprint = parseFingerprint(options.fingerprint);
  if (fingerprint === null) {
    throw usageError('The fingerprint must be SHA256: followed by 43 base64 characters, as ssh-keygen -l shows it.');
  }
  let key: HostKey | null = null;
  if (options.key !== undefined) {
    if (options.keyType !== undefined) {
      throw usageError('--key-type applies to the key exchange: it takes no --key.');
    }
    key = parseHostKeyText(options.key);
    if (key === null) {
      throw usageError(`--key needs a public host key: <type> <base64>, of type ${HOST_KEY_TYPES.join(', ')}.`);
    }
  }
  if (options.keyType !== undefined && !HOST_KEY_TYPES.includes(options.keyType)) {
    throw usageError(`--key-type takes one of ${HOST_KEY_TYPES.join(', ')}.`);
  }
  if (hop === 2 && key === null) {
    throw usageError('--hop 2 needs --key: pigeon trust connects only to the first server of the chain.');
  }
  return { hop, fingerprint, key, keyType: options.keyType || null, replace: options.replace, remove: false };
}

export interface TrustContext {
  json: boolean;
  workspace: string;
  configFile: string;
  evaluation: Evaluation;
  // Where the trust store is: the system, the environment and the home folder
  // of the process, never the configuration.
  platform: string;
  env: { [name: string]: string | undefined };
  home: string;
}

interface Endpoint {
  host: string;
  port: number;
  hop: number;
  // The name of the server in the trust store.
  name: string;
}

type Status = 'added' | 'already-trusted' | 'replaced' | 'removed' | 'not-trusted';

function selectTarget(evaluation: Evaluation): TargetResult {
  const { targets } = evaluation;
  if (targets.length !== 1) {
    throw new CliError(
      'TARGET_AMBIGUOUS',
      `pigeon trust needs exactly one target, and the selection has ${targets.length}. ` +
        'Choose one with --profile or --context (pigeon targets lists them).'
    );
  }
  const target = targets[0];
  if (target.status !== 'ok' || !target.destination) {
    const error = target.error || { code: 'CONFIG_INVALID', message: 'The target is not valid.' };
    throw new CliError(error.code, error.message);
  }
  if (target.destination.protocol !== 'sftp') {
    throw new CliError('TRUST_NOT_SSH', 'The target does not use SFTP: it has no SSH host key.');
  }
  return target;
}

function endpointOf(target: TargetResult, hop: number): Endpoint {
  const chain = target.destination!.chain;
  if (hop > chain.length) {
    throw new CliError('HOP_NOT_FOUND', `The target has ${chain.length} connection(s): there is no connection ${hop}.`);
  }
  const { host, port } = chain[hop - 1];
  const name = hostKeyEndpoint(host, port);
  if (host === null || name === null) {
    throw new CliError('TRUST_ENDPOINT_UNSUPPORTED', `The trust store cannot name the server of connection ${hop}.`);
  }
  return { host, port, hop, name };
}

function storeError(error: any): never {
  if (error instanceof TrustStoreError) {
    throw new CliError(error.code, error.message, EXIT_NETWORK);
  }
  throw error;
}

function presented(endpoint: Endpoint, key: { type: string | null; fingerprint: string }) {
  return {
    endpoint: { host: endpoint.host, port: endpoint.port, hop: endpoint.hop, name: endpoint.name },
    presented: key,
  };
}

function mismatch(endpoint: Endpoint, type: string | null, fingerprint: string, withKeyType: boolean): CliError {
  return new CliError(
    'FINGERPRINT_MISMATCH',
    `The ${type || 'unknown'} host key of ${endpoint.name} has the fingerprint ${fingerprint}, ` +
      'not the one given: nothing was trusted.' +
      (withKeyType ? ' If the given fingerprint is of a key of another type, add --key-type <type>.' : ''),
    EXIT_NETWORK,
    presented(endpoint, { type, fingerprint })
  );
}

const PROBE_ERRORS = {
  refused: 'The connection to the server failed.',
  timeout: 'The server did not complete the key exchange in time.',
  handshake: 'The key exchange with the server failed.',
  closed: 'The server closed the connection before the end of the key exchange.',
};

async function candidateKey(request: TrustRequest, endpoint: Endpoint): Promise<HostKey> {
  if (request.key !== null) {
    const fingerprint = fingerprintOf(request.key.blob);
    if (fingerprint !== request.fingerprint) {
      throw mismatch(endpoint, request.key.type, fingerprint, false);
    }
    return request.key;
  }
  const serverHostKey =
    request.keyType === null
      ? undefined
      : request.keyType === 'ssh-rsa'
      ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']
      : [request.keyType];
  const result = await probeHostKey({
    host: endpoint.host,
    port: endpoint.port,
    fingerprint: request.fingerprint!,
    serverHostKey,
    timeout: PROBE_TIMEOUT,
  });
  if (result.status === 'mismatch') {
    throw mismatch(endpoint, result.type, result.fingerprint, request.keyType === null);
  }
  if (result.status === 'error') {
    throw new CliError('NETWORK_ERROR', `${PROBE_ERRORS[result.reason]} (${endpoint.name})`, EXIT_NETWORK);
  }
  return { type: result.type, blob: result.blob };
}

function trustKey(storePath: string, request: TrustRequest, endpoint: Endpoint, key: HostKey): Status {
  return updateTrustStore<Status>(storePath, store => {
    const keys = keysOf(store, endpoint.name);
    if (request.replace) {
      if (keys.length === 1 && keys[0].blob.equals(key.blob)) {
        return { store: null, result: 'already-trusted' };
      }
      return { store: withKeysReplaced(store, endpoint.name, key), result: keys.length > 0 ? 'replaced' : 'added' };
    }
    const sameType = keys.find(trusted => trusted.type === key.type);
    if (sameType && sameType.blob.equals(key.blob)) {
      return { store: null, result: 'already-trusted' };
    }
    if (sameType) {
      throw new CliError(
        'HOST_KEY_CHANGED',
        `The trust store already has another ${key.type} key for ${endpoint.name}. ` +
          'If the key of the server changed, add --replace.',
        EXIT_NETWORK,
        presented(endpoint, { type: key.type, fingerprint: fingerprintOf(key.blob) })
      );
    }
    return { store: withKeyAdded(store, endpoint.name, key), result: 'added' };
  });
}

function textOf(status: Status, endpoint: Endpoint, key: HostKey | null, removed: number, storePath: string): string {
  const name = printable(endpoint.name);
  const described = key ? `${key.type} host key ${fingerprintOf(key.blob)}` : '';
  switch (status) {
    case 'added':
      return `The ${described} of ${name} is now trusted (${printable(storePath)}).`;
    case 'already-trusted':
      return `The ${described} of ${name} was already trusted.`;
    case 'replaced':
      return `The host keys of ${name} were replaced by the ${described} (${printable(storePath)}).`;
    case 'removed':
      return `${removed} host key(s) of ${name} removed from the trust store (${printable(storePath)}).`;
    default:
      return `The trust store has no host key for ${name}.`;
  }
}

export async function runTrust(request: TrustRequest, trustContext: TrustContext): Promise<Output> {
  const context = { ...trustContext, storePath: trustStorePath(trustContext.platform, trustContext.env, trustContext.home) };
  const target = selectTarget(context.evaluation);
  const endpoint = endpointOf(target, request.hop);

  // A store that cannot be used stops the command before any connection.
  let trusted: HostKey[];
  try {
    trusted = keysOf(readTrustStore(context.storePath), endpoint.name);
  } catch (error) {
    storeError(error);
  }

  let status: Status;
  let key: HostKey | null = null;
  let removed = 0;
  if (request.remove) {
    // The count is taken again under the lock, unless there is no store at
    // all: then nothing is created.
    if (trusted!.length === 0 && !fs.existsSync(path.dirname(context.storePath))) {
      status = 'not-trusted';
    } else {
      try {
        removed = updateTrustStore<number>(context.storePath, store => {
          const count = keysOf(store, endpoint.name).length;
          return { store: count > 0 ? withKeysRemoved(store, endpoint.name) : null, result: count };
        });
      } catch (error) {
        storeError(error);
      }
      status = removed > 0 ? 'removed' : 'not-trusted';
    }
  } else {
    key = await candidateKey(request, endpoint);
    try {
      status = trustKey(context.storePath, request, endpoint, key);
    } catch (error) {
      storeError(error);
    }
  }

  const fields: any = {
    workspace: context.workspace,
    configFile: context.configFile,
    target: { entry: target.entry, name: target.name, profile: target.profile, context: target.context },
    endpoint: { host: endpoint.host, port: endpoint.port, hop: endpoint.hop, name: endpoint.name },
    key: key ? { type: key.type, fingerprint: fingerprintOf(key.blob) } : null,
    status: status!,
    store: context.storePath,
  };
  if (request.remove) {
    fields.removed = removed;
  }
  return {
    stdout: context.json
      ? document('trust', EXIT_OK, fields)
      : textOf(status!, endpoint, key, removed, context.storePath) + '\n',
    stderr: '',
    exitCode: EXIT_OK,
  };
}
