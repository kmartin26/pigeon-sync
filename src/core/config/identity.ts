import { connectionEntries, hasHops } from './resolve';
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

function endpoint(entry, withHops: boolean): DestinationEndpoint {
  // The SSH client gives the port 22 to every entry of a chain with hops.
  const port = entry.port === undefined && withHops ? 22 : entry.port;
  // The keys are always in this order, so the JSON text of two identical
  // identities is the same.
  return {
    host: entry.host === undefined ? null : entry.host,
    port,
    username: entry.username === undefined ? null : entry.username,
  };
}

// The destination of a config resolved by resolveServiceConfig, with the
// rules of the clients: the SSH client connects to the root entry, then
// through each hop (sshClient.ts, `_doConnect`); the FTP client ignores the
// hops.
export function destinationIdentity(config: ServiceConfig): DestinationIdentity {
  const protocol = config.protocol as DestinationIdentity['protocol'];
  let chain: DestinationEndpoint[];
  if (protocol === 'local') {
    chain = [];
  } else if (protocol === 'sftp') {
    const withHops = hasHops(config.hop);
    chain = connectionEntries(config).map(entry => endpoint(entry, withHops));
  } else {
    chain = [endpoint(config, false)];
  }
  return {
    protocol,
    chain,
    remotePath: config.remotePath,
  };
}
