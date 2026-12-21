import { HostKeyEndpoint } from '../ports';
import { normalizedPort } from '../config/identity';
import { hostKeyEndpoint } from '../hostKeys/endpoint';

// The server that ssh2 reaches with these options (ssh2/lib/client.js,
// `connect`), named as destinationIdentity names it: through a forwarded
// socket, the host and the port given to `forwardOut`; otherwise `hostname`,
// `host` or localhost, on `port` or 22. Null when the trust store cannot name
// it. Kept apart from sshClient.ts, so that it can be used without loading
// ssh2.
export function hostKeyEndpointOf(option: any): HostKeyEndpoint | null {
  const forwarded = option.sock !== undefined && option.sock !== null;
  const host = forwarded ? option.host : option.hostname || option.host || 'localhost'; // DevSkim: ignore DS162092
  const port = forwarded ? normalizedPort(option.port) : normalizedPort(option.port, 22);
  if (typeof host !== 'string' || port === null || hostKeyEndpoint(host, port) === null) {
    return null;
  }
  return { host, port };
}
