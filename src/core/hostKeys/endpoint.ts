// The name of a server in the trust store: `host` for port 22, `[host]:port`
// otherwise, as OpenSSH writes known_hosts. The host is compared in lower case.

const NAME = /^[a-z0-9._-]+$/;
const IPV6 = /^[0-9a-f.:]+$/;

function isHost(host: string): boolean {
  return NAME.test(host) || (host.includes(':') && IPV6.test(host));
}

function isPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

// The name of the server in the trust store, or null when the store cannot
// represent it (a pattern, a list, spaces, a zone of an IPv6 address...).
export function hostKeyEndpoint(host: unknown, port: unknown): string | null {
  if (typeof host !== 'string' || typeof port !== 'number' || !isPort(port)) {
    return null;
  }
  const name = host.toLowerCase();
  if (!isHost(name)) {
    return null;
  }
  return port === 22 ? name : `[${name}]:${port}`;
}

const BRACKETED = /^\[([^\]]+)\]:([0-9]{1,5})$/;

// The canonical name of a server written in the trust store, or null when the
// text is not one: a hashed name, a pattern, a list of names, or `[host]:22`,
// which OpenSSH writes as `host`.
export function parseEndpoint(text: string): string | null {
  const match = BRACKETED.exec(text);
  if (match) {
    const port = Number(match[2]);
    if (port === 22 || String(port) !== match[2]) {
      return null;
    }
    return hostKeyEndpoint(match[1], port);
  }
  return hostKeyEndpoint(text, 22);
}
