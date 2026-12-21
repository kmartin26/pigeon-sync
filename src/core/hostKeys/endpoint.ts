// The name of a server in the trust store: `host` for port 22, `[host]:port`
// otherwise, as OpenSSH writes known_hosts. The host is compared in lower case.

// The characters are checked on the host as written, before the conversion to
// lower case: toLowerCase() maps the Kelvin sign (U+212A) to an ASCII 'k'.
const NAME = /^[A-Za-z0-9._-]+$/;
const IPV6 = /^[0-9A-Fa-f.:]+$/;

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
  if (!isHost(host)) {
    return null;
  }
  const name = host.toLowerCase();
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
