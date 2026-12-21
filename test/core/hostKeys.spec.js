const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { generateKeyPair } = require('../helper/sshKeys');
const {
  fingerprintOf,
  keyTypeOf,
  parseFingerprint,
  hostKeyEndpoint,
  parseEndpoint,
  parseHostKeyText,
  parseKnownHosts,
  formatKnownHosts,
  keysOf,
  withKeyAdded,
  withKeysRemoved,
  withKeysReplaced,
  readTrustStore,
  updateTrustStore,
  trustStorePath,
  TrustStoreError,
  createStoreVerifier,
} = require('../../src/core/hostKeys');
const { parseAclEntries, entryForOthers, aclRefusal } = require('../../src/core/hostKeys/acl');
const childProcess = require('child_process');

// Keys are generated at test time, so no key is committed.
function publicKey(type, bits) {
  const pair = generateKeyPair(type, bits ? { bits } : undefined);
  const [keyType, base64] = pair.public.split(' ');
  return { type: keyType, base64, blob: Buffer.from(base64, 'base64'), line: `${keyType} ${base64}` };
}

const ed25519 = publicKey('ed25519');
const otherEd25519 = publicKey('ed25519');
const ecdsa256 = publicKey('ecdsa', 256);
const ecdsa384 = publicKey('ecdsa', 384);
const ecdsa521 = publicKey('ecdsa', 521);
const rsa = publicKey('rsa', 2048);

let base;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-hostkeys-')));
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

function hasSshKeygen() {
  try {
    execFileSync('ssh-keygen', ['-?'], { stdio: 'ignore' });
  } catch (error) {
    return error.code !== 'ENOENT';
  }
  return true;
}

describe('fingerprints', () => {
  test.each([
    ['ssh-ed25519', ed25519],
    ['ecdsa-sha2-nistp256', ecdsa256],
    ['ecdsa-sha2-nistp384', ecdsa384],
    ['ecdsa-sha2-nistp521', ecdsa521],
    ['ssh-rsa', rsa],
  ])('%s: the type of the blob and the fingerprint of ssh-keygen -l', (type, key) => {
    expect(key.type).toBe(type);
    expect(keyTypeOf(key.blob)).toBe(type);
    if (hasSshKeygen()) {
      const file = path.join(base, 'key.pub');
      fs.writeFileSync(file, `${key.line}\n`);
      const output = execFileSync('ssh-keygen', ['-l', '-E', 'sha256', '-f', file]).toString();
      expect(output.split(' ')[1]).toBe(fingerprintOf(key.blob));
    }
  });

  test('a fingerprint written by the user', () => {
    const fingerprint = fingerprintOf(ed25519.blob);
    expect(parseFingerprint(fingerprint)).toBe(fingerprint);
    expect(parseFingerprint(`${fingerprint}=`)).toBe(fingerprint);
    for (const text of [
      '',
      fingerprint.slice(7),
      `sha256:${fingerprint.slice(7)}`,
      `SHA256:${fingerprint.slice(8)}`,
      `${fingerprint}A`,
      ` ${fingerprint}`,
      'MD5:16:27:ac:a5:76:28:2d:36:63:1b:56:4d:eb:df:a6:48', // DevSkim: ignore DS126858
      'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB',
    ]) {
      expect(parseFingerprint(text)).toBeNull();
    }
  });
});

describe('server names', () => {
  test('as OpenSSH writes them', () => {
    expect(hostKeyEndpoint('Example.COM', 22)).toBe('example.com');
    expect(hostKeyEndpoint('example.com', 2222)).toBe('[example.com]:2222');
    expect(hostKeyEndpoint('127.0.0.1', 52222)).toBe('[127.0.0.1]:52222'); // DevSkim: ignore DS162092
    expect(hostKeyEndpoint('::1', 22)).toBe('::1');
    expect(hostKeyEndpoint('fe80::1', 2222)).toBe('[fe80::1]:2222');
  });

  test('a name or a port that the store cannot hold', () => {
    for (const [host, port] of [
      ['', 22],
      ['a b', 22],
      ['a,b', 22],
      ['*.example.com', 22],
      ['host?', 22],
      ['!host', 22],
      ['|1|abc', 22],
      ['[host]', 22],
      ['fe80::1%eth0', 22],
      ['host', 0],
      ['host', 65536],
      ['host', '22'],
      [null, 22],
    ]) {
      expect(hostKeyEndpoint(host, port)).toBeNull();
    }
  });

  test('a character outside ASCII is refused, even when its lower case is ASCII', () => {
    // The Kelvin sign (U+212A) is the only character outside ASCII whose lower
    // case is in ASCII: 'k'.
    const kelvin = '\u212A';
    expect(kelvin.toLowerCase()).toBe('k');
    expect(hostKeyEndpoint(`${kelvin}.example`, 22)).toBeNull();
    expect(hostKeyEndpoint(`${kelvin}.example`, 2222)).toBeNull();
    expect(hostKeyEndpoint(`fe80::${kelvin}`, 22)).toBeNull();
    expect(parseEndpoint(`${kelvin}.example`)).toBeNull();
    expect(parseEndpoint(`[${kelvin}.example]:2222`)).toBeNull();
    expect(hostKeyEndpoint('\u0130.example', 22)).toBeNull();
    expect(hostKeyEndpoint('\u00e9.example', 22)).toBeNull();
    // The same name in ASCII is accepted, in lower case.
    expect(hostKeyEndpoint('K.example', 22)).toBe('k.example');
    expect(hostKeyEndpoint('K.example', 2222)).toBe('[k.example]:2222');
    expect(hostKeyEndpoint('FE80::A', 22)).toBe('fe80::a');
    expect(parseEndpoint('[K.example]:2222')).toBe('[k.example]:2222');
  });

  test('read back', () => {
    expect(parseEndpoint('example.com')).toBe('example.com');
    expect(parseEndpoint('[Example.com]:2222')).toBe('[example.com]:2222');
    expect(parseEndpoint('[example.com]:22')).toBeNull();
    expect(parseEndpoint('[example.com]:02222')).toBeNull();
    expect(parseEndpoint('[example.com]:0')).toBeNull();
  });
});

describe('the format of the store', () => {
  const store = [
    '# Pigeon trust store',
    '',
    `example.com ${ed25519.line}`,
    `[example.com]:2222 ${rsa.line} a comment`,
    `example.com ${ecdsa256.line}`,
  ].join('\n');

  test('keys of each server, comments kept', () => {
    const parsed = parseKnownHosts(`${store}\n`);
    expect(keysOf(parsed, 'example.com').map(key => key.type)).toEqual(['ssh-ed25519', 'ecdsa-sha2-nistp256']);
    expect(keysOf(parsed, '[example.com]:2222')[0].blob.equals(rsa.blob)).toBe(true);
    expect(keysOf(parsed, 'other')).toEqual([]);
    expect(formatKnownHosts(parsed)).toBe(`${store}\n`);
  });

  test('CRLF and a last line without a line break', () => {
    const parsed = parseKnownHosts(store.split('\n').join('\r\n'));
    expect(keysOf(parsed, 'example.com')).toHaveLength(2);
    expect(formatKnownHosts(parsed)).toBe(`${store}\n`);
  });

  test('changes', () => {
    let parsed = parseKnownHosts(`${store}\n`);
    parsed = withKeyAdded(parsed, 'new.example.com', parseHostKeyText(ed25519.line));
    expect(formatKnownHosts(parsed)).toBe(`${store}\nnew.example.com ${ed25519.line}\n`);
    parsed = withKeysReplaced(parsed, 'example.com', parseHostKeyText(otherEd25519.line));
    expect(keysOf(parsed, 'example.com').map(key => key.blob.toString('base64'))).toEqual([otherEd25519.base64]);
    parsed = withKeysRemoved(parsed, 'example.com');
    expect(keysOf(parsed, 'example.com')).toEqual([]);
    expect(formatKnownHosts(parsed)).toContain('# Pigeon trust store');
  });

  test('the lines written are read by OpenSSH', () => {
    if (!hasSshKeygen()) {
      return;
    }
    const file = path.join(base, 'known_hosts');
    fs.writeFileSync(file, formatKnownHosts(withKeyAdded(parseKnownHosts(store), '[127.0.0.1]:52222', parseHostKeyText(ed25519.line)))); // DevSkim: ignore DS162092
    const found = execFileSync('ssh-keygen', ['-F', '[127.0.0.1]:52222', '-f', file]).toString(); // DevSkim: ignore DS162092
    expect(found).toContain(ed25519.base64);
    expect(execFileSync('ssh-keygen', ['-F', 'example.com', '-f', file]).toString()).toContain(ecdsa256.base64);
  });

  test.each([
    ['a hashed name', `|1|F1E1KeoE/eEWhi10WpGv4OdiO6Y=|3988QV0VE8wmZL7suNrYQLITLCg= ${ed25519.line}`],
    ['a revoked key', `@revoked example.com ${ed25519.line}`],
    ['a certificate authority', `@cert-authority *.example.com ${ed25519.line}`],
    ['a list of names', `a.example.com,b.example.com ${ed25519.line}`],
    ['a pattern', `*.example.com ${ed25519.line}`],
    ['a negation', `!example.com ${ed25519.line}`],
    ['the port 22 in brackets', `[example.com]:22 ${ed25519.line}`],
    ['an unknown type', `example.com ssh-foo ${ed25519.base64}`],
    ['a DSA key', `example.com ssh-dss ${ed25519.base64}`],
    ['a certificate', `example.com ssh-ed25519-cert-v01@openssh.com ${ed25519.base64}`],
    ['a type that is not the one of the blob', `example.com ssh-rsa ${ed25519.base64}`],
    ['invalid base64', `example.com ssh-ed25519 ${ed25519.base64.slice(1)}`],
    ['base64 that is not canonical', `example.com ssh-ed25519 ${ed25519.base64.slice(0, -2)}x=`],
    ['a missing key', 'example.com ssh-ed25519'],
    ['a name alone', 'example.com'],
    ['a repeated key type', `example.com ${ed25519.line}\nExample.com ${otherEd25519.line}`],
    ['a name with the Kelvin sign', `\u212A.example ${ed25519.line}`],
    ['a name with the Kelvin sign and a port', `[\u212A.example]:2222 ${ed25519.line}`],
  ])('%s makes the whole store invalid', (label, text) => {
    expect(() => parseKnownHosts(`# comment\n${text}\n`)).toThrow(/^line [0-9]+ /);
    try {
      parseKnownHosts(`# comment\n${text}\n`);
    } catch (error) {
      // The message never quotes the line.
      expect(error.message).not.toContain(ed25519.base64.slice(0, 20));
      expect(error.message).not.toContain('example');
    }
  });

  test('a byte order mark makes the store invalid', () => {
    expect(() => parseKnownHosts(`\uFEFFexample.com ${ed25519.line}\n`)).toThrow('byte order mark');
  });

  test('a public key given by the user', () => {
    expect(parseHostKeyText(`${ed25519.line} user@host`).type).toBe('ssh-ed25519');
    expect(parseHostKeyText(`  ${rsa.line}  `).type).toBe('ssh-rsa');
    const privateKey = generateKeyPair('ed25519').private;
    for (const text of ['', ed25519.base64, `ssh-rsa ${ed25519.base64}`, privateKey, `ssh-dss ${ed25519.base64}`]) {
      expect(parseHostKeyText(text)).toBeNull();
    }
  });
});

describe('the location of the store', () => {
  test('by system', () => {
    expect(trustStorePath('darwin', { XDG_CONFIG_HOME: '/x' }, '/Users/u')).toBe(
      '/Users/u/Library/Application Support/pigeon-sync/known_hosts'
    );
    expect(trustStorePath('linux', {}, '/home/u')).toBe('/home/u/.config/pigeon-sync/known_hosts');
    expect(trustStorePath('linux', { XDG_CONFIG_HOME: '/cfg' }, '/home/u')).toBe('/cfg/pigeon-sync/known_hosts');
    // A relative value is ignored, as the XDG specification asks.
    expect(trustStorePath('linux', { XDG_CONFIG_HOME: 'cfg' }, '/home/u')).toBe('/home/u/.config/pigeon-sync/known_hosts');
    expect(trustStorePath('win32', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'C:\\Users\\u')).toBe(
      'C:\\Users\\u\\AppData\\Roaming\\pigeon-sync\\known_hosts'
    );
    expect(trustStorePath('win32', { APPDATA: 'relative' }, 'C:\\Users\\u')).toBe(
      'C:\\Users\\u\\AppData\\Roaming\\pigeon-sync\\known_hosts'
    );
  });
});

describe('reading the store', () => {
  let folder;
  let file;
  beforeEach(() => {
    folder = path.join(base, 'config', 'pigeon-sync');
    file = path.join(folder, 'known_hosts');
  });

  function writeStore(content, { folderMode = 0o700, fileMode = 0o600 } = {}) {
    fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(folder, folderMode);
    fs.writeFileSync(file, content);
    fs.chmodSync(file, fileMode);
  }

  function refusal(pattern) {
    let caught;
    try {
      readTrustStore(file);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TrustStoreError);
    expect(caught.code).toBe('TRUST_STORE_INVALID');
    expect(caught.message).toMatch(pattern);
    expect(caught.message).toContain(file);
    return caught;
  }

  test('a missing folder or file is an empty store', () => {
    expect(readTrustStore(file).lines).toEqual([]);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.chmodSync(folder, 0o700);
    expect(readTrustStore(file).lines).toEqual([]);
  });

  test('a valid store', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    expect(keysOf(readTrustStore(file), 'example.com')).toHaveLength(1);
  });

  test('a store with an invalid line', () => {
    writeStore(`example.com ${ed25519.line}\n|1|abc|def ${ed25519.line}\n`);
    const error = refusal(/line 2 /);
    expect(error.message).not.toContain(ed25519.base64);
  });

  test('a file or a folder that other users can reach', () => {
    writeStore(`example.com ${ed25519.line}\n`, { fileMode: 0o644 });
    refusal(/mode must be 600/);
    writeStore(`example.com ${ed25519.line}\n`, { fileMode: 0o620 });
    refusal(/mode must be 600/);
    writeStore(`example.com ${ed25519.line}\n`, { folderMode: 0o755 });
    refusal(/mode must be 700/);
  });

  test('a file or a folder of another user', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    const other = process.getuid() + 1;
    const own = process.getuid();
    jest.spyOn(process, 'getuid').mockReturnValue(other);
    // The folders above the folder of the store belong to the "other" user
    // too (or to root); the folder and the file keep their real owner.
    const as = (target, stats) =>
      String(target).startsWith(folder)
        ? stats
        : Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { uid: stats.uid === own ? other : stats.uid });
    const stat = fs.statSync;
    const lstat = fs.lstatSync;
    jest.spyOn(fs, 'statSync').mockImplementation((target, options) => as(target, stat(target, options)));
    jest.spyOn(fs, 'lstatSync').mockImplementation((target, options) => as(target, lstat(target, options)));
    refusal(/belongs to another user/);
  });

  test('a folder above the store that other users can change', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    const config = path.join(base, 'config');
    for (const mode of [0o777, 0o775, 0o757]) {
      fs.chmodSync(config, mode);
      refusal(new RegExp(`the folder ${config} can be changed by other users`));
    }
    fs.chmodSync(config, 0o755);
    expect(readTrustStore(file).lines).toHaveLength(1);
    // A folder above it, owned by another user.
    const as = (target, stats) =>
      target === base ? Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { uid: process.getuid() + 1 }) : stats;
    const stat = fs.statSync;
    const lstat = fs.lstatSync;
    jest.spyOn(fs, 'statSync').mockImplementation((target, options) => as(target, stat(target, options)));
    jest.spyOn(fs, 'lstatSync').mockImplementation((target, options) => as(target, lstat(target, options)));
    refusal(new RegExp(`the folder ${base} can be changed by other users`));
  });

  test('a missing store under a folder that other users can change: refused, not empty', () => {
    const config = path.join(base, 'config');
    fs.mkdirSync(config, { recursive: true });
    fs.chmodSync(config, 0o777);
    refusal(new RegExp(`the folder ${config} can be changed by other users`));
    fs.chmodSync(config, 0o755);
    expect(readTrustStore(file).lines).toEqual([]);
  });

  test('two links in a row: the folder that holds the second one is checked', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    // safe/first -> shared/second -> config; shared is on neither the path as
    // named nor the real path.
    const safe = path.join(base, 'safe');
    const shared = path.join(base, 'shared2');
    fs.mkdirSync(safe);
    fs.mkdirSync(shared);
    fs.symlinkSync(path.join(base, 'config'), path.join(shared, 'second'));
    fs.symlinkSync(path.join(shared, 'second'), path.join(safe, 'first'));
    const throughLinks = path.join(safe, 'first', 'pigeon-sync', 'known_hosts');
    expect(readTrustStore(throughLinks).lines).toHaveLength(1);
    fs.chmodSync(shared, 0o777);
    try {
      let caught;
      try {
        readTrustStore(throughLinks);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TrustStoreError);
      expect(caught.message).toContain(`the folder ${shared} can be changed by other users`);
      // A relative link resolves from the folder that holds it.
      fs.unlinkSync(path.join(safe, 'first'));
      fs.symlinkSync('../shared2/second', path.join(safe, 'first'));
      expect(() => readTrustStore(throughLinks)).toThrow(`the folder ${shared} can be changed by other users`);
    } finally {
      fs.chmodSync(shared, 0o755);
    }
    expect(readTrustStore(throughLinks).lines).toHaveLength(1);
  });

  test('a symbolic link of another user on the way: refused', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    const link = path.join(base, 'their-link');
    fs.symlinkSync(path.join(base, 'config'), link);
    const throughLink = path.join(link, 'pigeon-sync', 'known_hosts');
    expect(readTrustStore(throughLink).lines).toHaveLength(1);
    // The link belongs to another user; the folders, to the user.
    const lstat = fs.lstatSync;
    jest.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
      const stats = lstat(target, options);
      return target === link ? Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { uid: process.getuid() + 1 }) : stats;
    });
    expect(() => readTrustStore(throughLink)).toThrow(`the symbolic link ${link} belongs to another user`);
    expect(() => updateTrustStore(throughLink, store => ({ store, result: null }))).toThrow(`the symbolic link ${link} belongs to another user`);
    // A link of root is accepted (/tmp on macOS is one).
    jest.restoreAllMocks();
    jest.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
      const stats = lstat(target, options);
      return target === link ? Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { uid: 0 }) : stats;
    });
    expect(readTrustStore(throughLink).lines).toHaveLength(1);
  });

  // Runs `create` when the folder `target` is first looked up, then reports
  // it missing: as if it appeared just after the lookup.
  function appearsAfterLookup(target, create) {
    const lstat = fs.lstatSync;
    let done = false;
    jest.spyOn(fs, 'lstatSync').mockImplementation((name, options) => {
      if (name === target && !done) {
        done = true;
        create();
        throw Object.assign(new Error(`ENOENT: ${name}`), { code: 'ENOENT' });
      }
      return lstat(name, options);
    });
  }

  test('a folder above the store that appears after its lookup: the store is empty, nothing below it is read', () => {
    const config = path.dirname(folder);
    appearsAfterLookup(config, () => {
      // A folder that other users can change, with a valid store below it.
      fs.mkdirSync(config, { mode: 0o777 });
      fs.chmodSync(config, 0o777);
      writeStore(`example.com ${ed25519.line}\n`);
    });
    expect(readTrustStore(file).lines).toEqual([]);
    jest.restoreAllMocks();
    refusal(/can be changed by other users/);
  });

  test('a folder above the store that appears while the folders are created: checked before anything is created below it', () => {
    const open = path.join(base, 'open');
    const above = path.join(base, 'a');
    const deep = path.join(above, 'b', 'pigeon-sync', 'known_hosts');
    appearsAfterLookup(above, () => {
      // A link of the user to a folder that other users can change.
      fs.mkdirSync(open, { mode: 0o777 });
      fs.chmodSync(open, 0o777);
      fs.symlinkSync(open, above);
    });
    expect(() => updateTrustStore(deep, store => ({ store: withKeyAdded(store, 'example.com', parseHostKeyText(ed25519.line)), result: 'added' }))).toThrow(`the folder ${open} can be changed by other users`);
    expect(fs.readdirSync(open)).toEqual([]);
  });

  test('a store replaced while it is read (a change made at the same time): read again once', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    const openSync = fs.openSync;
    let replaced = 0;
    const replace = () => {
      replaced += 1;
      const temporary = `${file}.${replaced}.tmp`;
      fs.writeFileSync(temporary, `example.com ${ed25519.line}\nother${replaced}.example.com ${rsa.line}\n`, { mode: 0o600 });
      fs.renameSync(temporary, file);
    };
    let always = false;
    jest.spyOn(fs, 'openSync').mockImplementation((name, ...rest) => {
      if (name === file && (always || replaced === 0)) {
        replace();
      }
      return openSync(name, ...rest);
    });
    // Replaced once: the store is read again, and the new content is used.
    const store = readTrustStore(file);
    expect(replaced).toBe(1);
    expect(keysOf(store, 'example.com')).toHaveLength(1);
    expect(keysOf(store, 'other1.example.com')).toHaveLength(1);
    // Replaced at each read: refused after the second read.
    always = true;
    replaced = 1;
    refusal(/changed while it was read/);
    expect(replaced).toBe(3);
  });

  // macOS: the access control lists, which the mode does not show.
  const onMac = process.platform === 'darwin' ? test : test.skip;
  const me = os.userInfo().username;
  const addAce = (target, ace) => execFileSync('/bin/chmod', ['+a', ace, target]);

  onMac('an access control list that lets other users change the file: refused', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    addAce(file, 'everyone allow write');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    refusal(/the file: its access control list lets group:everyone change it/);
  });

  onMac('an access control list that lets other users add a file to the folder: refused', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    addAce(folder, 'staff allow add_file');
    refusal(/the folder: its access control list lets group:staff change it/);
  });

  onMac('a folder above whose access control list lets other users change it, or what it creates: refused, nothing created', () => {
    const config = path.dirname(folder);
    fs.mkdirSync(config, { mode: 0o700 });
    // Applies only to what the folder creates (only_inherit).
    addAce(config, 'everyone allow writeattr,directory_inherit,only_inherit');
    expect(() => readTrustStore(file)).toThrow(`the folder ${config}: its access control list lets group:everyone change it`);
    expect(() => updateTrustStore(file, store => ({ store: withKeyAdded(store, 'example.com', parseHostKeyText(ed25519.line)), result: 'added' }))).toThrow(
      `the folder ${config}: its access control list lets group:everyone change it`
    );
    expect(fs.readdirSync(config)).toEqual([]);
  });

  onMac('an access control list that the user may not read: refused', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    addAce(file, 'everyone allow write');
    addAce(file, `user:${me} deny readsecurity`);
    try {
      // The system refuses even the lstat of the file; ls fails on its list.
      refusal(/cannot be read/);
      expect(aclRefusal(file)).toBe('its access control list cannot be read');
    } finally {
      execFileSync('/bin/chmod', ['-N', file]);
    }
  });

  onMac('an entry that denies, or that allows the user: accepted', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    addAce(folder, 'everyone deny delete');
    addAce(file, `user:${me} allow write`);
    try {
      expect(readTrustStore(file).lines).toHaveLength(1);
    } finally {
      // The deny entry would keep the folder from being removed.
      execFileSync('/bin/chmod', ['-N', folder]);
    }
  });

  test('macOS: an access control list that cannot be read is a refusal; other systems start no process', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const ls = jest.spyOn(childProcess, 'execFileSync');
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      ls.mockImplementation(() => {
        throw new Error('ls failed');
      });
      refusal(/its access control list cannot be read/);
      ls.mockImplementation(() => 'drwx------  2 me  staff  64 Dec 20 19:25 x\n 0: something unexpected\n');
      refusal(/its access control list cannot be read/);
      expect(ls).toHaveBeenCalledWith('/bin/ls', ['-lde', '--', '/'], expect.objectContaining({ env: { LC_ALL: 'C' } }));
      ls.mockClear();
      Object.defineProperty(process, 'platform', { value: 'linux' });
      expect(readTrustStore(file).lines).toHaveLength(1);
      expect(ls).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  test('the entries of an access control list', () => {
    const output = [
      '-rw-------+ 1 me  staff  0 Dec 20 19:23 /tmp/f',
      ' 0: group:everyone deny delete',
      ' 1: user:me inherited allow read,write,append',
      ' 2: group:staff allow read,readattr',
      ' 3: group:admin allow list,add_file,file_inherit,only_inherit',
      '',
    ].join('\n');
    const entries = parseAclEntries(output);
    expect(entries).toEqual([
      { principal: 'group:everyone', allow: false, rights: ['delete'] },
      { principal: 'user:me', allow: true, rights: ['read', 'write', 'append'] },
      { principal: 'group:staff', allow: true, rights: ['read', 'readattr'] },
      { principal: 'group:admin', allow: true, rights: ['list', 'add_file', 'file_inherit', 'only_inherit'] },
    ]);
    // Read rights for others, deny entries, the user and root: accepted.
    expect(entryForOthers(entries.slice(0, 3), 'me')).toBeUndefined();
    expect(entryForOthers([{ principal: 'user:root', allow: true, rights: ['write'] }], 'me')).toBeUndefined();
    // A right to change, even only for what a folder creates: refused.
    expect(entryForOthers(entries, 'me')).toEqual(entries[3]);
    expect(entryForOthers(entries.slice(1, 2), 'someone')).toEqual(entries[1]);
    // No ACL: the line of the file only.
    expect(parseAclEntries('-rw-------  1 me  staff  0 Dec 20 19:23 /tmp/f\n')).toEqual([]);
    expect(() => parseAclEntries('')).toThrow();
    expect(() => parseAclEntries('-rw------- f\nnot an entry\n')).toThrow();
    // A first line that is not the line of a file, or a list marked without
    // entries: not trusted. `@` alone (extended attributes): no entry.
    expect(() => parseAclEntries('ls: x: Permission denied\n')).toThrow();
    expect(() => parseAclEntries('-rw-------+ 1 me  staff  0 Dec 20 19:23 /tmp/f\n')).toThrow();
    expect(parseAclEntries('-rw-------@ 1 me  staff  0 Dec 20 19:23 /tmp/f\n')).toEqual([]);
  });

  test('a loop of symbolic links: refused', () => {
    fs.mkdirSync(base, { recursive: true });
    fs.symlinkSync(path.join(base, 'loop-b'), path.join(base, 'loop-a'));
    fs.symlinkSync(path.join(base, 'loop-a'), path.join(base, 'loop-b'));
    expect(() => readTrustStore(path.join(base, 'loop-a', 'pigeon-sync', 'known_hosts'))).toThrow(/too many symbolic links/);
  });

  test('a link to a safe folder, placed in a folder that other users can change: refused', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    const shared = path.join(base, 'shared');
    fs.mkdirSync(shared);
    fs.symlinkSync(path.join(base, 'config'), path.join(shared, 'config'));
    const throughShared = path.join(shared, 'config', 'pigeon-sync', 'known_hosts');
    expect(readTrustStore(throughShared).lines).toHaveLength(1);
    fs.chmodSync(shared, 0o777);
    let caught;
    try {
      readTrustStore(throughShared);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TrustStoreError);
    expect(caught.message).toContain(`the folder ${shared} can be changed by other users`);
    expect(() => updateTrustStore(throughShared, store => ({ store, result: null }))).toThrow(/can be changed by other users/);
    fs.chmodSync(shared, 0o755);
  });

  test('a store named through a link is changed at its real path', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    const link = path.join(base, 'link');
    fs.symlinkSync(path.join(base, 'config'), link);
    updateTrustStore(path.join(link, 'pigeon-sync', 'known_hosts'), current => ({
      store: withKeyAdded(current, 'other.example.com', parseHostKeyText(ed25519.line)),
      result: null,
    }));
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readTrustStore(file).lines).toHaveLength(2);
    expect(fs.readdirSync(folder)).toEqual(['known_hosts']);
  });

  test('a folder above the store reached through a link, and a folder of root with the sticky bit', () => {
    writeStore(`example.com ${ed25519.line}\n`);
    const link = path.join(base, 'link');
    fs.symlinkSync(path.join(base, 'config'), link);
    expect(readTrustStore(path.join(link, 'pigeon-sync', 'known_hosts')).lines).toHaveLength(1);
    const tmp = fs.realpathSync('/tmp');
    const tmpStats = fs.statSync(tmp);
    if (tmpStats.uid === 0 && (tmpStats.mode & 0o1002) === 0o1002) {
      const inTmp = fs.mkdtempSync(path.join(tmp, 'pigeon-hostkeys-'));
      try {
        fs.chmodSync(inTmp, 0o700);
        const stored = path.join(inTmp, 'pigeon-sync', 'known_hosts');
        updateTrustStore(stored, current => ({ store: withKeyAdded(current, 'example.com', parseHostKeyText(ed25519.line)), result: null }));
        expect(readTrustStore(stored).lines).toHaveLength(1);
      } finally {
        fs.rmSync(inTmp, { recursive: true, force: true });
      }
    }
  });

  test('symbolic links', () => {
    const real = path.join(base, 'real');
    fs.writeFileSync(real, `example.com ${ed25519.line}\n`, { mode: 0o600 });
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.chmodSync(folder, 0o700);
    fs.symlinkSync(real, file);
    refusal(/is a symbolic link/);

    fs.rmSync(folder, { recursive: true });
    const realFolder = path.join(base, 'realFolder');
    fs.mkdirSync(realFolder, { mode: 0o700 });
    fs.chmodSync(realFolder, 0o700);
    fs.writeFileSync(path.join(realFolder, 'known_hosts'), `example.com ${ed25519.line}\n`, { mode: 0o600 });
    fs.symlinkSync(realFolder, folder);
    refusal(/folder is a symbolic link/);
  });

  test('a file that cannot be read', () => {
    writeStore(`example.com ${ed25519.line}\n`, { fileMode: 0o000 });
    if (process.getuid() === 0) {
      return;
    }
    refusal(/cannot be read \(EACCES\)/);
  });

  test('a folder in place of the file, a FIFO, a large file, a byte order mark, invalid UTF-8', () => {
    fs.mkdirSync(file, { recursive: true });
    fs.chmodSync(folder, 0o700);
    refusal(/not a regular file/);
    fs.rmdirSync(file);

    execFileSync('mkfifo', ['-m', '600', file]);
    refusal(/not a regular file/);
    fs.unlinkSync(file);

    writeStore(`# ${'x'.repeat(1024 * 1024)}\n`);
    refusal(/larger than 1 MiB/);

    writeStore(`\uFEFFexample.com ${ed25519.line}\n`);
    refusal(/byte order mark/);

    writeStore(Buffer.from([0x23, 0xff, 0xfe, 0x0a]));
    refusal(/not valid UTF-8/);
  });
});

describe('changing the store', () => {
  let folder;
  let file;
  beforeEach(() => {
    folder = path.join(base, 'config', 'pigeon-sync');
    file = path.join(folder, 'known_hosts');
  });

  const add = (endpoint, key) => store => ({ store: withKeyAdded(store, endpoint, parseHostKeyText(key.line)), result: 'added' });

  test('creates the folder (700) and the file (600) whatever the umask', () => {
    const umask = process.umask(0);
    try {
      expect(updateTrustStore(file, add('example.com', ed25519))).toBe('added');
    } finally {
      process.umask(umask);
    }
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, 'utf8')).toBe(`example.com ${ed25519.line}\n`);
    expect(fs.readdirSync(folder)).toEqual(['known_hosts']);
  });

  test('creates the missing folders above it in 700', () => {
    const umask = process.umask(0);
    try {
      expect(updateTrustStore(file, add('example.com', ed25519))).toBe('added');
    } finally {
      process.umask(umask);
    }
    expect(fs.statSync(path.dirname(folder)).mode & 0o777).toBe(0o700);
  });

  test('a store that would be larger than 1 MiB is not written', () => {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.chmodSync(folder, 0o700);
    // Valid lines, up to just under 1 MiB.
    const line = `example.com ${ed25519.line}\n`;
    const comments = '#'.repeat(1000) + '\n';
    let content = line + comments.repeat(Math.floor((1024 * 1024 - line.length - 2000) / comments.length));
    // 20 bytes under 1 MiB: any new line goes over.
    content += '#'.repeat(1024 * 1024 - 20 - content.length - 1) + '\n';
    expect(Buffer.byteLength(content)).toBe(1024 * 1024 - 20);
    fs.writeFileSync(file, content, { mode: 0o600 });
    expect(readTrustStore(file).lines.length).toBeGreaterThan(1000);
    let caught;
    try {
      updateTrustStore(file, add('other.example.com', ed25519));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TrustStoreError);
    expect(caught.code).toBe('TRUST_STORE_INVALID');
    expect(caught.message).toContain('larger than 1 MiB');
    expect(fs.readFileSync(file, 'utf8')).toBe(content);
    expect(fs.readdirSync(folder)).toEqual(['known_hosts']);
  });

  test('never changes the mode of an existing folder', () => {
    fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(folder, 0o755);
    expect(() => updateTrustStore(file, add('example.com', ed25519))).toThrow(/mode must be 700/);
    expect(fs.statSync(folder).mode & 0o777).toBe(0o755);
    expect(fs.existsSync(file)).toBe(false);
  });

  test('writes a temporary file in the folder, then renames it over the store', () => {
    updateTrustStore(file, add('example.com', ed25519));
    const rename = jest.spyOn(fs, 'renameSync');
    updateTrustStore(file, add('[example.com]:2222', rsa));
    expect(rename).toHaveBeenCalledTimes(1);
    const [from, to] = rename.mock.calls[0];
    expect(path.dirname(from)).toBe(folder);
    expect(path.basename(from)).toMatch(/^known_hosts\.[0-9]+\.[0-9a-f]+\.tmp$/);
    expect(to).toBe(file);
    expect(fs.readdirSync(folder)).toEqual(['known_hosts']);
    expect(keysOf(readTrustStore(file), '[example.com]:2222')).toHaveLength(1);
  });

  test('reads the store again under the lock', () => {
    updateTrustStore(file, add('example.com', ed25519));
    const seen = [];
    updateTrustStore(file, store => {
      seen.push(keysOf(store, 'example.com').length);
      return { store: null, result: null };
    });
    expect(seen).toEqual([1]);
  });

  test('no change, no write', () => {
    updateTrustStore(file, add('example.com', ed25519));
    const before = fs.statSync(file);
    const rename = jest.spyOn(fs, 'renameSync');
    updateTrustStore(file, () => ({ store: null, result: 'already-trusted' }));
    expect(rename).not.toHaveBeenCalled();
    expect(fs.statSync(file).ino).toBe(before.ino);
  });

  test('a lock that exists: refused at once, nothing written, the lock kept', () => {
    updateTrustStore(file, add('example.com', ed25519));
    const content = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(path.join(folder, 'known_hosts.lock'), '');
    let caught;
    try {
      updateTrustStore(file, add('[example.com]:2222', rsa));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TrustStoreError);
    expect(caught.code).toBe('TRUST_STORE_LOCKED');
    expect(caught.message).toContain(path.join(folder, 'known_hosts.lock'));
    expect(fs.readFileSync(file, 'utf8')).toBe(content);
    expect(fs.existsSync(path.join(folder, 'known_hosts.lock'))).toBe(true);
  });

  test('an invalid store is never written', () => {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.chmodSync(folder, 0o700);
    fs.writeFileSync(file, `@revoked example.com ${ed25519.line}\n`, { mode: 0o600 });
    const decide = jest.fn();
    expect(() => updateTrustStore(file, decide)).toThrow(/line 1 /);
    expect(decide).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe(`@revoked example.com ${ed25519.line}\n`);
    expect(fs.readdirSync(folder)).toEqual(['known_hosts']);
  });

  test('an error of the decision passes unchanged, and the lock is removed', () => {
    const error = Object.assign(new Error('refused'), { code: 'HOST_KEY_CHANGED' });
    expect(() =>
      updateTrustStore(file, () => {
        throw error;
      })
    ).toThrow(error);
    expect(fs.readdirSync(folder)).toEqual([]);
  });

  test('a failed write removes the temporary file and the lock', () => {
    updateTrustStore(file, add('example.com', ed25519));
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EIO'), { code: 'EIO', syscall: 'rename' });
    });
    expect(() => updateTrustStore(file, add('[example.com]:2222', rsa))).toThrow(/cannot be written \(EIO\)/);
    expect(fs.readdirSync(folder)).toEqual(['known_hosts']);
    expect(keysOf(readTrustStore(file), '[example.com]:2222')).toHaveLength(0);
  });
});

describe('the verifier of the store', () => {
  let file;
  beforeEach(() => {
    file = path.join(base, 'pigeon-sync', 'known_hosts');
    updateTrustStore(file, store => ({
      store: withKeyAdded(
        withKeyAdded(store, '[ssh.example.com]:2222', parseHostKeyText(ed25519.line)),
        'only-ecdsa.example.com',
        parseHostKeyText(ecdsa256.line)
      ),
      result: null,
    }));
  });

  const verify = (host, port, key) => createStoreVerifier(file).verify({ host, port }, key.blob);

  test('the trusted key, the name compared in lower case', () => {
    expect(verify('ssh.example.com', 2222, ed25519)).toEqual({ trusted: true });
    expect(verify('SSH.Example.com', 2222, ed25519)).toEqual({ trusted: true });
  });

  test('another key of the same type: changed', () => {
    const verdict = verify('ssh.example.com', 2222, otherEd25519);
    expect(verdict.trusted).toBe(false);
    expect(verdict.code).toBe('HOST_KEY_CHANGED');
    expect(verdict.message).toContain(fingerprintOf(otherEd25519.blob));
    expect(verdict.message).toContain('[ssh.example.com]:2222');
  });

  test('another port, another server: unknown', () => {
    expect(verify('ssh.example.com', 22, ed25519).code).toBe('HOST_KEY_UNKNOWN');
    expect(verify('other.example.com', 2222, ed25519).code).toBe('HOST_KEY_UNKNOWN');
  });

  test('a key of a type that the store does not hold for the server: unknown, with the types it holds', () => {
    const verdict = verify('only-ecdsa.example.com', 22, ed25519);
    expect(verdict.code).toBe('HOST_KEY_UNKNOWN');
    expect(verdict.message).toContain('ecdsa-sha2-nistp256');
    expect(verdict.message).toContain('algorithms.serverHostKey');
    expect(verdict.message).toContain('--key-type');
  });

  test('a host with the Kelvin sign is not the server of its ASCII lower case', () => {
    updateTrustStore(file, store => ({
      store: withKeyAdded(store, 'k.example', parseHostKeyText(ed25519.line)),
      result: null,
    }));
    expect(verify('K.example', 22, ed25519)).toEqual({ trusted: true });
    const verdict = verify('\u212A.example', 22, ed25519);
    expect(verdict.trusted).toBe(false);
    expect(verdict.code).toBe('HOST_KEY_UNKNOWN');
  });

  test('a store line with the Kelvin sign refuses every key', () => {
    fs.appendFileSync(file, `\u212A.example ${ed25519.line}\n`);
    expect(verify('k.example', 22, ed25519)).toMatchObject({ trusted: false, code: 'TRUST_STORE_INVALID' });
    expect(verify('ssh.example.com', 2222, ed25519)).toMatchObject({ trusted: false, code: 'TRUST_STORE_INVALID' });
  });

  test('an invalid store refuses every key', () => {
    fs.appendFileSync(file, 'garbage\n');
    const verdict = verify('ssh.example.com', 2222, ed25519);
    expect(verdict).toMatchObject({ trusted: false, code: 'TRUST_STORE_INVALID' });
  });

  test('the store is read again at each verification', () => {
    const verifier = createStoreVerifier(file);
    expect(verifier.verify({ host: 'ssh.example.com', port: 2222 }, ed25519.blob).trusted).toBe(true);
    updateTrustStore(file, store => ({ store: withKeysRemoved(store, '[ssh.example.com]:2222'), result: null }));
    expect(verifier.verify({ host: 'ssh.example.com', port: 2222 }, ed25519.blob).trusted).toBe(false);
  });

  test('an unexpected error refuses the key', () => {
    jest.spyOn(fs, 'lstatSync').mockImplementation(() => {
      throw new TypeError('unexpected');
    });
    expect(verify('ssh.example.com', 2222, ed25519)).toMatchObject({ trusted: false, code: 'TRUST_STORE_INVALID' });
  });

  test('a server that the store cannot name', () => {
    expect(verify('a b', 22, ed25519).trusted).toBe(false);
  });
});
