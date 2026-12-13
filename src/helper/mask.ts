// Masks credentials before they reach the logs. The masking works by key name:
// a secret stored under another key is not masked.

const MASK = '******';

// Keys whose value is a credential, at any depth: in `hop`, in each profile,
// in `secureOptions` (the TLS `key`, `pfx` and `passphrase`).
const SENSITIVE_KEYS = new Set([
  'username',
  'password',
  'passphrase',
  'privatekey',
  'interactiveauth',
  'key',
  'pfx',
]);

function maskValue(value, seen: Set<object>) {
  // `passphrase: true` or `interactiveAuth: true` only tell how to authenticate.
  if (value === undefined || value === null || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return guard(value, seen, () => value.map(item => maskValue(item, seen)));
  }
  return MASK;
}

function guard(value: object, seen: Set<object>, copy: () => any) {
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  try {
    return copy();
  } finally {
    seen.delete(value);
  }
}

function maskDeep(value, seen: Set<object>) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return guard(value, seen, () => value.map(item => maskDeep(item, seen)));
  }
  return guard(value, seen, () => {
    const copy = {};
    Object.keys(value).forEach(key => {
      // A key such as `__proto__` (a profile name) stays an own property.
      Object.defineProperty(copy, key, {
        value: SENSITIVE_KEYS.has(key.toLowerCase())
          ? maskValue(value[key], seen)
          : maskDeep(value[key], seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    });
    return copy;
  });
}

// A copy of a config for the logs, with every credential masked. The config
// itself is not changed.
export function maskConfig<T>(config: T): T {
  return maskDeep(config, new Set());
}

// The ftp library logs each command quoted by `util.inspect`, such as
// `'PASS argument'`. Everything after the name of a login command is masked;
// the server replies are not, and can show the username.
const FTP_LOGIN_COMMAND = /^(['"`]?)(PASS|USER|ACCT) [\s\S]*$/i;

export function maskFtpCommand(command: string): string {
  return command.replace(FTP_LOGIN_COMMAND, `$1$2 ${MASK}$1`);
}
