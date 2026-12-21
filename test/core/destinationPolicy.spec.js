const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  destinationPolicyPath,
  isAllowed,
  parseDestinationPolicy,
  PolicyError,
  readDestinationPolicy,
} = require('../../src/core/policy');
const { readProtectedText, TrustStoreError } = require('../../src/core/hostKeys/store');

// The destination policy: its location, its strict format, and its reading
// with the checks of the trust store.

const ID = `sha256:${'a'.repeat(64)}`;
const OTHER_ID = `sha256:${'b'.repeat(64)}`;

function policyText(destinations, extra = {}) {
  return JSON.stringify({ version: 1, destinations, ...extra });
}

let base;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-policy-')));
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('the location of the policy', () => {
  test('beside the trust store, by system', () => {
    expect(destinationPolicyPath('darwin', { XDG_CONFIG_HOME: '/x' }, '/Users/u')).toBe(
      '/Users/u/Library/Application Support/pigeon-sync/destinations.json'
    );
    expect(destinationPolicyPath('linux', {}, '/home/u')).toBe('/home/u/.config/pigeon-sync/destinations.json');
    expect(destinationPolicyPath('linux', { XDG_CONFIG_HOME: '/cfg' }, '/home/u')).toBe(
      '/cfg/pigeon-sync/destinations.json'
    );
    expect(destinationPolicyPath('linux', { XDG_CONFIG_HOME: 'cfg' }, '/home/u')).toBe(
      '/home/u/.config/pigeon-sync/destinations.json'
    );
    expect(destinationPolicyPath('win32', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'C:\\Users\\u')).toBe(
      'C:\\Users\\u\\AppData\\Roaming\\pigeon-sync\\destinations.json'
    );
  });
});

describe('the format of the policy', () => {
  test('a valid policy', () => {
    const policy = parseDestinationPolicy(
      policyText([
        { id: ID, allow: ['read'], comment: 'staging' },
        { id: OTHER_ID, allow: ['read'] },
      ])
    );
    expect(policy).toEqual({
      destinations: [
        { id: ID, allow: ['read'] },
        { id: OTHER_ID, allow: ['read'] },
      ],
    });
  });

  test('an empty list allows nothing', () => {
    const policy = parseDestinationPolicy(policyText([]));
    expect(isAllowed(policy, ID, 'read')).toBe(false);
  });

  test('the exact id only', () => {
    const policy = parseDestinationPolicy(policyText([{ id: ID, allow: ['read'] }]));
    expect(isAllowed(policy, ID, 'read')).toBe(true);
    expect(isAllowed(policy, OTHER_ID, 'read')).toBe(false);
    expect(isAllowed(policy, ID.toUpperCase(), 'read')).toBe(false);
    expect(isAllowed(policy, ID.slice(7), 'read')).toBe(false);
    expect(isAllowed(policy, 'write', 'read')).toBe(false);
  });

  test('an access that the policy does not give is refused', () => {
    const policy = parseDestinationPolicy(policyText([{ id: ID, allow: ['read'] }]));
    expect(isAllowed(policy, ID, 'write')).toBe(false);
  });

  const SECRET = 'value-that-must-not-be-quoted';
  test.each([
    ['not JSON', 'not json', /not valid JSON/],
    ['an array', '[]', /must be an object/],
    ['null', 'null', /must be an object/],
    ['an unknown key', policyText([], { [SECRET]: 1 }), /must be an object/],
    ['a key __proto__', `{"version":1,"destinations":[],"__proto__":{"x":1}}`, /must be an object/],
    ['version 2', JSON.stringify({ version: 2, destinations: [] }), /"version" must be 1/],
    ['version as text', JSON.stringify({ version: '1', destinations: [] }), /"version" must be 1/],
    ['no version', JSON.stringify({ destinations: [] }), /"version" must be 1/],
    ['no destinations', JSON.stringify({ version: 1 }), /"destinations" must be an array/],
    ['destinations as an object', JSON.stringify({ version: 1, destinations: {} }), /"destinations" must be an array/],
    ['an entry that is not an object', policyText([SECRET]), /destination 1 must be an object/],
    ['an entry with an unknown key', policyText([{ id: ID, allow: ['read'], [SECRET]: true }]), /destination 1 must be an object/],
    ['an entry with __proto__', `{"version":1,"destinations":[{"id":"${ID}","allow":["read"],"__proto__":{}}]}`, /destination 1 must be an object/],
    ['an id in capitals', policyText([{ id: ID.toUpperCase().replace('SHA256', 'sha256'), allow: ['read'] }]), /destination 1 must have an "id"/],
    ['a short id', policyText([{ id: `sha256:${'a'.repeat(63)}`, allow: ['read'] }]), /destination 1 must have an "id"/],
    ['an id without its prefix', policyText([{ id: 'a'.repeat(64), allow: ['read'] }]), /destination 1 must have an "id"/],
    ['an id with a line break', policyText([{ id: `${ID}\n`, allow: ['read'] }]), /destination 1 must have an "id"/],
    ['an id that is not text', policyText([{ id: 1, allow: ['read'] }]), /destination 1 must have an "id"/],
    ['a repeated id', policyText([{ id: ID, allow: ['read'] }, { id: ID, allow: ['read'] }]), /destination 2 repeats the id/],
    ['an empty allow list', policyText([{ id: ID, allow: [] }]), /destination 1 must have an "allow" list/],
    ['an unknown access', policyText([{ id: ID, allow: ['read', 'write'] }]), /destination 1 must have an "allow" list/],
    ['an access in capitals', policyText([{ id: ID, allow: ['READ'] }]), /destination 1 must have an "allow" list/],
    ['a repeated access', policyText([{ id: ID, allow: ['read', 'read'] }]), /destination 1 must have an "allow" list/],
    ['allow as text', policyText([{ id: ID, allow: 'read' }]), /destination 1 must have an "allow" list/],
    ['no allow', policyText([{ id: ID }]), /destination 1 must have an "allow" list/],
    ['a comment that is not text', policyText([{ id: ID, allow: ['read'], comment: 1 }]), /destination 1 must have a "comment"/],
    ['a comment too long', policyText([{ id: ID, allow: ['read'], comment: 'x'.repeat(1001) }]), /destination 1 must have a "comment"/],
  ])('%s is refused, without quoting the file', (name, text, pattern) => {
    let caught;
    try {
      parseDestinationPolicy(text);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught.message).toMatch(pattern);
    expect(caught.message).not.toContain(SECRET);
  });

  test.each([
    ['a repeated version', `{"version":2,"version":1,"destinations":[]}`],
    ['repeated destinations', `{"version":1,"destinations":[{"id":"${ID}","allow":["read"]}],"destinations":[]}`],
    ['a repeated allow, the empty list hidden', `{"version":1,"destinations":[{"id":"${ID}","allow":[],"allow":["read"]}]}`],
    ['a repeated id in one entry', `{"version":1,"destinations":[{"id":"${OTHER_ID}","id":"${ID}","allow":["read"]}]}`],
    ['a key repeated through an escape', `{"version":1,"destinations":[{"id":"${ID}","allow":[],"\\u0061llow":["read"]}]}`],
  ])('%s is refused, without quoting the file', (name, text) => {
    expect(() => JSON.parse(text)).not.toThrow();
    if (name.includes('escape')) {
      // The escape reaches the parser: the two names differ as written.
      expect(text).toContain('"\\u0061llow"');
    }
    let caught;
    try {
      parseDestinationPolicy(text);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught.message).toBe('an object repeats a key');
  });

  test('the same key in two objects, and braces or quotes inside a comment, are not a repetition', () => {
    const text = policyText([
      { id: ID, allow: ['read'], comment: '{"allow": [], "id": "x"} \\" ,' },
      { id: OTHER_ID, allow: ['read'], comment: '[{' },
    ]);
    expect(parseDestinationPolicy(text).destinations).toHaveLength(2);
  });

  test('a comment of 1000 characters is accepted', () => {
    expect(() => parseDestinationPolicy(policyText([{ id: ID, allow: ['read'], comment: 'x'.repeat(1000) }]))).not.toThrow();
  });
});

describe('reading the policy', () => {
  let folder;
  let file;
  beforeEach(() => {
    folder = path.join(base, 'config', 'pigeon-sync');
    file = path.join(folder, 'destinations.json');
  });

  function writePolicy(content, { folderMode = 0o700, fileMode = 0o600 } = {}) {
    fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(folder, folderMode);
    fs.writeFileSync(file, content);
    fs.chmodSync(file, fileMode);
  }

  function refusal(pattern) {
    let caught;
    try {
      readDestinationPolicy(file);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PolicyError);
    expect(caught.code).toBe('POLICY_INVALID');
    expect(caught.message).toContain(`The destination policy ${file} cannot be used: `);
    expect(caught.message).toMatch(pattern);
    expect(caught.message).not.toContain('trust store');
    return caught;
  }

  test('a missing folder or file is an empty policy', () => {
    expect(readDestinationPolicy(file)).toEqual({ destinations: [] });
    fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(folder, 0o700);
    expect(readDestinationPolicy(file)).toEqual({ destinations: [] });
  });

  test('a valid policy', () => {
    writePolicy(policyText([{ id: ID, allow: ['read'] }]));
    expect(isAllowed(readDestinationPolicy(file), ID, 'read')).toBe(true);
  });

  test('a policy that does not read as one', () => {
    writePolicy(policyText([{ id: ID, allow: ['write'] }]));
    refusal(/"allow" list/);
  });

  test('a file or a folder that other users can reach', () => {
    writePolicy(policyText([]), { fileMode: 0o644 });
    refusal(/mode must be 600/);
    writePolicy(policyText([]), { folderMode: 0o755 });
    refusal(/mode must be 700/);
  });

  test('a symbolic link instead of the file', () => {
    fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(folder, 0o700);
    const target = path.join(base, 'elsewhere.json');
    fs.writeFileSync(target, policyText([{ id: ID, allow: ['read'] }]));
    fs.chmodSync(target, 0o600);
    fs.symlinkSync(target, file);
    refusal(/symbolic link|not a regular file/);
  });

  test('a file larger than 1 MiB', () => {
    writePolicy(policyText([{ id: ID, allow: ['read'], comment: 'x' }]).padEnd(1024 * 1024 + 1, ' '));
    refusal(/larger than/);
  });

  test('a file that is not UTF-8', () => {
    writePolicy(Buffer.from([0x7b, 0xff, 0x7d]));
    refusal(/not valid UTF-8/);
  });

  test('a file that cannot be opened: POLICY_INVALID, without the message of the system', () => {
    writePolicy(policyText([{ id: ID, allow: ['read'] }]), { fileMode: 0o000 });
    if (process.getuid() === 0) {
      return;
    }
    const error = refusal(/cannot be read \(EACCES\)/);
    expect(error.message).not.toContain('permission denied');
  });

  test('an error of the system while the file is read: POLICY_INVALID with its code only', () => {
    writePolicy(policyText([{ id: ID, allow: ['read'] }]));
    const readSync = fs.readSync;
    jest.spyOn(fs, 'readSync').mockImplementation(() => {
      throw Object.assign(new Error('EIO: i/o error, read /secret/path'), { code: 'EIO', syscall: 'read' });
    });
    const error = refusal(/cannot be read \(EIO\)/);
    expect(error.message).not.toContain('/secret/path');
    fs.readSync = readSync;
  });

  test('a folder instead of the file', () => {
    fs.mkdirSync(file, { recursive: true });
    fs.chmodSync(folder, 0o700);
    refusal(/./);
  });
});

describe('the protected reading of a file beside the trust store', () => {
  test('gives the text, or null when the file or a folder above it is missing', () => {
    const folder = path.join(base, 'config', 'pigeon-sync');
    const file = path.join(folder, 'any.txt');
    expect(readProtectedText(file)).toBeNull();
    fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(folder, 0o700);
    expect(readProtectedText(file)).toBeNull();
    fs.writeFileSync(file, 'text');
    fs.chmodSync(file, 0o600);
    expect(readProtectedText(file)).toBe('text');
  });

  test('a refusal names the file and gives its reason apart', () => {
    const folder = path.join(base, 'config', 'pigeon-sync');
    const file = path.join(folder, 'any.txt');
    fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(folder, 0o700);
    fs.writeFileSync(file, 'text');
    fs.chmodSync(file, 0o644);
    let caught;
    try {
      readProtectedText(file);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TrustStoreError);
    expect(caught.code).toBe('TRUST_STORE_INVALID');
    expect(caught.reason).toMatch(/mode must be 600/);
    expect(caught.message).toBe(`The trust store ${file} cannot be used: ${caught.reason}.`);
  });
});
