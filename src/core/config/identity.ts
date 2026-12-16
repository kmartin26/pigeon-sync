import { connectionChain, hasHops } from './resolve';
import { ServiceConfig } from './types';

// One connection of the chain to a destination.
export interface DestinationEndpoint {
  host: string | null;
  // As in the config: the hops are not validated, a port can be a string.
  port: number | string;
  username: string | null;
}

// Where a resolved config sends the files. It names no credential and no key
// path, but it contains user names: do not log it.
export interface DestinationIdentity {
  protocol: 'sftp' | 'ftp' | 'local';
  // The connections in their order: the first one is opened from this
  // machine, the last one serves the files. Empty for the local protocol.
  chain: DestinationEndpoint[];
  remotePath: string;
}

// The hops are not validated: a value that is not of the expected type is
// refused, without quoting it, since it can hold anything.
function invalid(position: number, field: string): Error {
  return new Error(`Connection ${position} of the config has an invalid "${field}".`);
}

function optionalText(value, position: number, field: string): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw invalid(position, field);
  }
  return value;
}

function endpoint(entry, position: number, withHops: boolean): DestinationEndpoint {
  // The SSH client gives the port 22 to every entry of a chain with hops.
  const port = entry.port === undefined && withHops ? 22 : entry.port;
  if (typeof port !== 'number' && typeof port !== 'string') {
    throw invalid(position, 'port');
  }
  // The keys are always in this order, so the JSON text of two identical
  // identities is the same.
  return {
    host: optionalText(entry.host, position, 'host'),
    port,
    username: optionalText(entry.username, position, 'username'),
  };
}

// The destination of a config resolved by resolveServiceConfig, with the
// rules of the clients: the SSH client connects to the root entry, then
// through each hop, nested hops included (connectionChain); the FTP client
// ignores the hops. A host, a port or a user name of an unexpected type is
// refused.
export function destinationIdentity(config: ServiceConfig): DestinationIdentity {
  const protocol = config.protocol as DestinationIdentity['protocol'];
  let chain: DestinationEndpoint[];
  if (protocol === 'local') {
    chain = [];
  } else if (protocol === 'sftp') {
    const withHops = hasHops(config.hop);
    chain = connectionChain(config).map(({ entry }, index) => endpoint(entry, index + 1, withHops));
  } else {
    chain = [endpoint(config, 1, false)];
  }
  return {
    protocol,
    chain,
    remotePath: config.remotePath,
  };
}
