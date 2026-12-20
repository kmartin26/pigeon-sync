import { utils as sshUtils } from 'ssh2';
import { parseEndpoint } from './endpoint';
import { keyTypeOf } from './fingerprint';

// The trust store has the format of an OpenSSH known_hosts file, restricted to
// what Pigeon writes: one plain server name and one key per line. Any other
// line makes the whole store invalid; nothing falls back to a looser reading.

export const HOST_KEY_TYPES = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'ssh-rsa',
];

export interface HostKey {
  type: string;
  // The public key blob, as the server sends it.
  blob: Buffer;
}

interface Line {
  // The text of the line, without its line break.
  text: string;
  endpoint?: string;
  key?: HostKey;
}

export interface KnownHosts {
  readonly lines: ReadonlyArray<Line>;
}

// A trust store that cannot be used. The message cites a line number, never the
// content of the line.
export class KnownHostsError extends Error {}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

// The public key of a type and a base64 blob, or null when they do not form one
// that Pigeon accepts.
export function parseHostKey(type: string, base64: string): HostKey | null {
  if (!HOST_KEY_TYPES.includes(type) || !BASE64.test(base64) || base64.length % 4 !== 0) {
    return null;
  }
  const blob = Buffer.from(base64, 'base64');
  if (blob.toString('base64') !== base64 || keyTypeOf(blob) !== type) {
    return null;
  }
  const parsed: any = sshUtils.parseKey(`${type} ${base64}`);
  if (!parsed || parsed instanceof Error || Array.isArray(parsed) || parsed.type !== type || parsed.isPrivateKey()) {
    return null;
  }
  if (!Buffer.from(parsed.getPublicSSH()).equals(blob)) {
    return null;
  }
  return { type, blob };
}

// A key written as `<type> <base64>[ <comment>]` (a line of a public key file,
// or the end of a known_hosts line), or null.
export function parseHostKeyText(text: string): HostKey | null {
  const fields = text.trim().split(/[ \t]+/);
  if (fields.length < 2) {
    return null;
  }
  return parseHostKey(fields[0], fields[1]);
}

function parseLine(text: string, number: number): Line {
  const content = text.replace(/^[ \t]+/, '');
  if (content === '' || content.startsWith('#')) {
    return { text };
  }
  const fields = content.split(/[ \t]+/);
  const endpoint = fields.length >= 3 ? parseEndpoint(fields[0]) : null;
  const key = endpoint !== null ? parseHostKey(fields[1], fields[2]) : null;
  if (endpoint === null || key === null) {
    throw new KnownHostsError(`line ${number} is not a server name followed by a supported host key`);
  }
  return { text, endpoint, key };
}

// Reads the content of a trust store. Throws a KnownHostsError.
export function parseKnownHosts(content: string): KnownHosts {
  if (content.startsWith('\uFEFF')) {
    throw new KnownHostsError('it starts with a byte order mark');
  }
  const texts = content.split('\n');
  if (texts[texts.length - 1] === '') {
    texts.pop();
  }
  const seen = new Set<string>();
  const lines = texts.map((text, index) => {
    const line = parseLine(text.endsWith('\r') ? text.slice(0, -1) : text, index + 1);
    if (line.endpoint !== undefined) {
      const id = `${line.endpoint} ${line.key!.type}`;
      if (seen.has(id)) {
        throw new KnownHostsError(`line ${index + 1} repeats a key type of a server`);
      }
      seen.add(id);
    }
    return line;
  });
  return { lines };
}

export function formatKnownHosts(store: KnownHosts): string {
  return store.lines.map(line => `${line.text}\n`).join('');
}

// The keys trusted for a server (a name given by hostKeyEndpoint).
export function keysOf(store: KnownHosts, endpoint: string): HostKey[] {
  return store.lines.filter(line => line.endpoint === endpoint).map(line => line.key!);
}

function keyLine(endpoint: string, key: HostKey): Line {
  return { text: `${endpoint} ${key.type} ${key.blob.toString('base64')}`, endpoint, key };
}

export function withKeyAdded(store: KnownHosts, endpoint: string, key: HostKey): KnownHosts {
  return { lines: [...store.lines, keyLine(endpoint, key)] };
}

// Every key of the server is removed; the other lines stay as they are.
export function withKeysRemoved(store: KnownHosts, endpoint: string): KnownHosts {
  return { lines: store.lines.filter(line => line.endpoint !== endpoint) };
}

export function withKeysReplaced(store: KnownHosts, endpoint: string, key: HostKey): KnownHosts {
  return withKeyAdded(withKeysRemoved(store, endpoint), endpoint, key);
}
