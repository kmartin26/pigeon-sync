import { Connection, connectionChain } from './resolve';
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
  // The servers of the connections, in their order: the last one serves the
  // files. Empty for the local protocol.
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

function port(value, position: number): number | string {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw invalid(position, 'port');
  }
  return value;
}

// The keys are always in this order, so the JSON text of two identical
// identities is the same.
function endpoint(host: string | null, portValue: number | string, username: string | null): DestinationEndpoint {
  return { host, port: portValue, username };
}

// The user name that ssh2 sends (ssh2/lib/client.js, `connect`): `username`,
// or else `user`.
function sshUsername(entry, position: number): string | null {
  const username = optionalText(entry.username, position, 'username');
  const user = optionalText(entry.user, position, 'user');
  return username !== null ? username : user;
}

// The server that ssh2 reaches for a connection (ssh2/lib/client.js,
// `connect`): from this machine, `hostname`, `host` or localhost, on `port`
// or 22; through a forwarded socket, the host and the port given to
// `forwardOut`.
function sshEndpoint({ entry, forwarded }: Connection, position: number): DestinationEndpoint {
  if (forwarded) {
    return endpoint(optionalText(entry.host, position, 'host'), port(entry.port, position), sshUsername(entry, position));
  }
  // A value of an unexpected type is refused, even when ssh2 would ignore it.
  const hostname = optionalText(entry.hostname, position, 'hostname');
  const host = optionalText(entry.host, position, 'host');
  const portValue = entry.port === undefined ? undefined : port(entry.port, position);
  return endpoint(hostname || host || 'localhost', portValue || 22, sshUsername(entry, position));
}

// The destination of a config resolved by resolveServiceConfig, with the
// rules of the clients: the SSH client connects to the root entry, then to
// each hop, nested hops included (connectionChain); the FTP client ignores the
// hops. A host, a port or a user name of an unexpected type is refused.
export function destinationIdentity(config: ServiceConfig): DestinationIdentity {
  const protocol = config.protocol as DestinationIdentity['protocol'];
  let chain: DestinationEndpoint[];
  if (protocol === 'local') {
    chain = [];
  } else if (protocol === 'sftp') {
    chain = connectionChain(config).map((connection, index) => sshEndpoint(connection, index + 1));
  } else {
    // The FTP client sends `username` as `user`; the ftp package connects to
    // `port` or 21 (ftp/lib/connection.js, `connect`).
    chain = [endpoint(optionalText(config.host, 1, 'host'), port(config.port, 1) || 21, optionalText(config.username, 1, 'username'))];
  }
  return {
    protocol,
    chain,
    remotePath: config.remotePath,
  };
}
