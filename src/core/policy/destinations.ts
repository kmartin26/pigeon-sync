import * as path from 'path';
import { readProtectedText, TrustStoreError, trustStorePath } from '../hostKeys/protectedFile';

// The destination policy: the destinations that the user lets the command line
// interface reach, in `destinations.json` beside the trust store, outside of
// any workspace. It is edited by the user; nothing in the program writes it,
// and a missing file allows nothing.

export const POLICY_FILE = 'destinations.json';

// What a destination allows. `read`: connections that change nothing on the
// server (doctor, plan).
export type DestinationAccess = 'read';

const ACCESSES: readonly string[] = ['read'];

export interface PolicyEntry {
  id: string;
  allow: DestinationAccess[];
}

export interface DestinationPolicy {
  destinations: PolicyEntry[];
}

export type PolicyErrorCode = 'POLICY_INVALID';

// The message names the file, never its content.
export class PolicyError extends Error {
  constructor(readonly code: PolicyErrorCode, message: string) {
    super(message);
  }
}

// The path of the policy, by the conventions of each system: the folder of the
// trust store.
export function destinationPolicyPath(
  platform: string,
  env: { [name: string]: string | undefined },
  home: string
): string {
  const store = trustStorePath(platform, env, home);
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const dirname = platform === 'win32' ? path.win32.dirname : path.posix.dirname;
  return join(dirname(store), POLICY_FILE);
}

const ID = /^sha256:[0-9a-f]{64}$/;
const MAX_COMMENT = 1000;

const hasOwn = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
  );
}

function onlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key)) && !hasOwn(value, '__proto__');
}

class FormatError extends Error {}

// Whether an object of a valid JSON text repeats a key: JSON.parse keeps the
// last value of a repeated key, so a policy could hide a value behind another
// one. The names are compared once decoded ("a" and "\u0061" are the same).
function repeatsKey(text: string): boolean {
  const frames: Array<{ keys: Set<string> | null; expectKey: boolean }> = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      while (text[end] !== '"') {
        end += text[end] === '\\' ? 2 : 1;
      }
      const frame = frames[frames.length - 1];
      if (frame && frame.keys !== null && frame.expectKey) {
        const key = JSON.parse(text.slice(index, end + 1));
        if (frame.keys.has(key)) {
          return true;
        }
        frame.keys.add(key);
        frame.expectKey = false;
      }
      index = end;
    } else if (char === '{') {
      frames.push({ keys: new Set(), expectKey: true });
    } else if (char === '[') {
      frames.push({ keys: null, expectKey: false });
    } else if (char === '}' || char === ']') {
      frames.pop();
    } else if (char === ',') {
      const frame = frames[frames.length - 1];
      if (frame && frame.keys !== null) {
        frame.expectKey = true;
      }
    }
  }
  return false;
}

// Reads the text of a policy. Throws a FormatError, whose message quotes no
// value of the file.
export function parseDestinationPolicy(text: string): DestinationPolicy {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    throw new FormatError('it is not valid JSON');
  }
  if (repeatsKey(text)) {
    throw new FormatError('an object repeats a key');
  }
  if (!isPlainObject(document) || !onlyKeys(document, ['version', 'destinations'])) {
    throw new FormatError('it must be an object with the keys "version" and "destinations" only');
  }
  if (document.version !== 1) {
    throw new FormatError('its "version" must be 1');
  }
  if (!Array.isArray(document.destinations)) {
    throw new FormatError('its "destinations" must be an array');
  }
  const seen = new Set<string>();
  const destinations = document.destinations.map((entry: unknown, index: number) => {
    const where = `destination ${index + 1}`;
    if (!isPlainObject(entry) || !onlyKeys(entry, ['id', 'allow', 'comment'])) {
      throw new FormatError(`${where} must be an object with the keys "id", "allow" and "comment" only`);
    }
    if (typeof entry.id !== 'string' || !ID.test(entry.id)) {
      throw new FormatError(`${where} must have an "id" of the form sha256:<64 lower case hex digits>`);
    }
    if (seen.has(entry.id)) {
      throw new FormatError(`${where} repeats the id of another destination`);
    }
    seen.add(entry.id);
    const { allow } = entry;
    if (
      !Array.isArray(allow) ||
      allow.length === 0 ||
      !allow.every(access => typeof access === 'string' && ACCESSES.includes(access)) ||
      new Set(allow).size !== allow.length
    ) {
      throw new FormatError(`${where} must have an "allow" list of ${ACCESSES.map(a => `"${a}"`).join(', ')}, without repetition`);
    }
    if (hasOwn(entry, 'comment') && (typeof entry.comment !== 'string' || entry.comment.length > MAX_COMMENT)) {
      throw new FormatError(`${where} must have a "comment" that is a text of ${MAX_COMMENT} characters at most`);
    }
    return { id: entry.id, allow: allow as DestinationAccess[] };
  });
  return { destinations };
}

// Reads the policy, with the checks of the trust store (owner, modes, links,
// folders above, size, UTF-8). A missing file is an empty policy. Throws a
// PolicyError.
export function readDestinationPolicy(file: string): DestinationPolicy {
  let text: string | null;
  try {
    text = readProtectedText(file);
  } catch (error) {
    if (error instanceof TrustStoreError) {
      throw new PolicyError('POLICY_INVALID', `The destination policy ${file} cannot be used: ${error.reason || 'it cannot be read'}.`);
    }
    throw error;
  }
  if (text === null) {
    return { destinations: [] };
  }
  try {
    return parseDestinationPolicy(text);
  } catch (error) {
    if (error instanceof FormatError) {
      throw new PolicyError('POLICY_INVALID', `The destination policy ${file} cannot be used: ${error.message}.`);
    }
    throw error;
  }
}

export function isAllowed(policy: DestinationPolicy, id: string, access: DestinationAccess): boolean {
  return policy.destinations.some(entry => entry.id === id && entry.allow.includes(access));
}
