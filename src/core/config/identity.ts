import { Connection, connectionChain } from './resolve';
import { ServiceConfig } from './types';

// One connection of the chain to a destination.
export interface DestinationEndpoint {
  host: string | null;
  // A number, whatever its form in the config (see `port`).
  port: number;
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

const DIGITS = /^[0-9]{1,5}$/;

// The port of a connection, as a number: the same port written as a number or
// as a string of digits gives the same identity. The clients convert other
// strings in their own ways (ssh2 with `>>>` in ssh2/lib/protocol/utils.js,
// `net` with `+port`: " 2222" or "0x8AE" give 2222), so the forms that are not
// plainly a port from 1 to 65535 are refused. On a connection opened from this
// machine, a missing port or the number 0 is the default port, as ssh2
// (`cfg.port || 22`) and the ftp package (`port || 21`) use it; a forwarded
// connection sends the port as it is, so 0 is refused there.
function port(value, position: number, defaultPort?: number): number {
  if (defaultPort !== undefined && (value === undefined || value === 0)) {
    return defaultPort;
  }
  const number = typeof value === 'number' ? value : typeof value === 'string' && DIGITS.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(number) || number < 1 || number > 65535) {
    throw invalid(position, 'port');
  }
  return number;
}

// The port of a connection as `destinationIdentity` normalizes it, or null when
// it refuses the value. The verification of the host keys uses it, so that a
// trusted key and a destination name the same server.
export function normalizedPort(value, defaultPort?: number): number | null {
  try {
    return port(value, 0, defaultPort);
  } catch (error) {
    return null;
  }
}

// The keys are always in this order, so the JSON text of two identical
// identities is the same.
function endpoint(host: string | null, portValue: number, username: string | null): DestinationEndpoint {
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
  return endpoint(hostname || host || 'localhost', port(entry.port, position, 22), sshUsername(entry, position));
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
    chain = [endpoint(optionalText(config.host, 1, 'host'), port(config.port, 1, 21), optionalText(config.username, 1, 'username'))];
  }
  return {
    protocol,
    chain,
    remotePath: config.remotePath,
  };
}
