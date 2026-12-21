// Unit tests of the command line interface. The black box qualification of the
// built command is test/cli/qualification.js; these tests exercise the modules
// directly, on temporary folders, with a temporary home folder.
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseCommandLine, wantsJson } = require('../../src/cli/args');
const { printable, toJson } = require('../../src/cli/text');
const { realPathOf, isInside, RealPathError } = require('../../src/cli/realPath');
const { isSupportedNode, internalErrorOutput, run } = require('../../src/cli/run');
const { createCliPorts } = require('../../src/cli/policy');

// The real home folder, taken before any mock, and the repository, which Jest
// reads from.
const REAL_HOME = os.homedir();
const REPOSITORY = path.resolve(__dirname, '../..');
const GUARDED = ['lstatSync', 'statSync', 'openSync', 'readFileSync', 'readlinkSync', 'existsSync', 'accessSync', 'readdirSync'];

let base;
let homeAccesses;

function isUnder(file, folder) {
  return typeof file === 'string' && (file === folder || file.startsWith(folder + path.sep));
}

// Refuses and records any access to the real home folder, outside the
// repository and the temporary folder of the test.
function guard(object, name) {
  const original = object[name];
  jest.spyOn(object, name).mockImplementation((file, ...rest) => {
    if (isUnder(file, REAL_HOME) && !isUnder(file, REPOSITORY) && !isUnder(file, base)) {
      homeAccesses.push(`${name} ${file}`);
      throw Object.assign(new Error('access to the real home folder'), { code: 'EACCES' });
    }
    return original.call(object, file, ...rest);
  });
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-cli-spec-')));
  homeAccesses = [];
  // The core takes ~ from os.homedir(): never the real home folder here.
  jest.spyOn(os, 'homedir').mockReturnValue(path.join(base, 'home'));
  GUARDED.forEach(name => guard(fs, name));
  guard(fs.realpathSync, 'native');
});

afterEach(() => {
  jest.restoreAllMocks();
  expect(homeAccesses).toEqual([]);
  fs.rmSync(base, { recursive: true, force: true });
});

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function execute(argv, config, env = {}) {
  const workspace = path.join(base, 'ws');
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  write(path.join(workspace, '.vscode', 'sftp.json'), JSON.stringify(config));
  return run({ argv: argv.concat('--workspace', workspace), cwd: base, home, env, nodeVersion: 'v22.18.0', platform: 'linux' });
}

describe('command line', () => {
  test('reads the commands and the options', () => {
    expect(parseCommandLine(['targets', '--json', '--profile', 'dev'])).toEqual(
      expect.objectContaining({ action: 'run', command: 'targets', json: true, profile: 'dev' })
    );
    expect(parseCommandLine(['config', 'check', '--context=site'])).toEqual(
      expect.objectContaining({ action: 'run', command: 'config check', json: false, context: 'site' })
    );
    expect(parseCommandLine(['--help', 'targets'])).toEqual(expect.objectContaining({ action: 'help', command: 'targets' }));
    expect(parseCommandLine(['-h'])).toEqual(expect.objectContaining({ action: 'help', command: null }));
    expect(parseCommandLine(['--version'])).toEqual(expect.objectContaining({ action: 'version' }));
  });

  test.each([
    [['targets', '--profile', 'a', '--profile', 'b'], 'The option --profile is given more than once.'],
    [['targets', '--password=hunter2'], 'Unknown option --password.'],
    [['targets', '--a.b'], 'Unknown option.'],
    [['hunter2!'], 'Unknown command.'],
    [['targets', '--', 'x'], expect.stringContaining('-- argument')],
    [[], expect.stringContaining('No command given.')],
  ])('refuses %j with a usage error', (argv, message) => {
    let error;
    try {
      parseCommandLine(argv);
    } catch (e) {
      error = e;
    }
    expect(error).toEqual(expect.objectContaining({ code: 'USAGE', exitCode: 64, message }));
    expect(error.message).not.toContain('hunter2');
  });

  test('finds --json even when the command line is invalid', () => {
    expect(wantsJson(['--bogus', '--json'])).toBe(true);
    expect(wantsJson(['targets'])).toBe(false);
  });
});

describe('text', () => {
  test('escapes the terminal controls and the bidirectional marks', () => {
    expect(printable('a\u001b[31m\u202eb\u2028c\u0085\n')).toBe('a\\u{001b}[31m\\u{202e}b\\u{2028}c\\u{0085}\\u{000a}');
    expect(printable('déjà vu')).toBe('déjà vu');
  });

  test('writes JSON without raw controls, and it reads back the same', () => {
    const value = { name: 'x\u202e\u2028\u0085\u001b' };
    const text = toJson(value);
    expect(text).not.toMatch(/[\u001b\u0085\u202e\u2028]/);
    expect(JSON.parse(text)).toEqual(value);
  });
});

describe('real paths', () => {
  test('follows the links of every component, without resolving the target', () => {
    fs.mkdirSync(path.join(base, 'real', 'deep'), { recursive: true });
    write(path.join(base, 'real', 'deep', 'file'), 'x');
    fs.symlinkSync(path.join(base, 'real'), path.join(base, 'link'));
    fs.symlinkSync('deep/file', path.join(base, 'real', 'relative'));
    expect(realPathOf(path.join(base, 'link', 'deep', 'file'))).toEqual(
      expect.objectContaining({ path: path.join(base, 'real', 'deep', 'file'), exists: true })
    );
    expect(realPathOf(path.join(base, 'link', 'relative')).path).toBe(path.join(base, 'real', 'deep', 'file'));
    expect(realPathOf(path.join(base, 'link', 'deep', '..', 'missing'))).toEqual(
      expect.objectContaining({ path: path.join(base, 'real', 'missing'), exists: false })
    );
  });

  test('treats ".." after a link as the parent of its target', () => {
    fs.mkdirSync(path.join(base, 'a', 'b'), { recursive: true });
    fs.symlinkSync(path.join(base, 'a', 'b'), path.join(base, 'jump'));
    expect(realPathOf(`${path.join(base, 'jump')}/..`).path).toBe(path.join(base, 'a'));
  });

  test('a path under a file does not exist', () => {
    write(path.join(base, 'file'), 'x');
    expect(realPathOf(path.join(base, 'file', 'below')).exists).toBe(false);
  });

  test('refuses relative paths and loops of links', () => {
    expect(() => realPathOf('relative/path')).toThrow(RealPathError);
    fs.symlinkSync(path.join(base, 'two'), path.join(base, 'one'));
    fs.symlinkSync(path.join(base, 'one'), path.join(base, 'two'));
    expect(() => realPathOf(path.join(base, 'one'))).toThrow(RealPathError);
  });

  test('treats a final separator or "." after a file as the system does', () => {
    write(path.join(base, 'file'), 'x');
    expect(realPathOf(path.join(base, 'file')).exists).toBe(true);
    expect(realPathOf(`${path.join(base, 'file')}/`).exists).toBe(false);
    expect(realPathOf(`${path.join(base, 'file')}/.`).exists).toBe(false);
    expect(realPathOf(`${base}/`)).toEqual(expect.objectContaining({ path: base, exists: true }));
  });

  test('never looks at a path that leaves the allowed folders', () => {
    const allowed = path.join(base, 'ws');
    fs.mkdirSync(path.join(allowed, 'in'), { recursive: true });
    fs.mkdirSync(path.join(base, 'out', 'deep'), { recursive: true });
    fs.symlinkSync(path.join(base, 'out', 'deep'), path.join(allowed, 'link'));
    // fs.lstatSync is already a spy (see guard).
    fs.lstatSync.mockClear();
    expect(realPathOf(path.join(base, 'out', 'deep', 'x'), { folders: [allowed], paths: [] })).toEqual({
      path: path.join(base, 'out'),
      exists: false,
      outside: true,
    });
    expect(realPathOf(path.join(allowed, 'link', 'x'), { folders: [allowed], paths: [] })).toEqual(
      expect.objectContaining({ path: path.join(base, 'out'), outside: true })
    );
    expect(realPathOf(path.join(allowed, 'in'), { folders: [allowed], paths: [] })).toEqual(
      expect.objectContaining({ path: path.join(allowed, 'in'), exists: true })
    );
    const looked = fs.lstatSync.mock.calls.map(call => call[0]);
    expect(looked).toContain(path.join(allowed, 'in'));
    expect(looked.filter(file => isUnder(file, path.join(base, 'out')))).toEqual([]);
  });

  test('checks the real path of a folder before looking at it', () => {
    // A folder replaced by a link to another place between its lstat and its
    // real path: the real path is refused before any other call.
    const allowed = path.join(base, 'ws');
    const swapped = path.join(allowed, 'swapped');
    const outside = path.join(base, 'out');
    fs.mkdirSync(swapped, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    // fs.realpathSync.native is already a spy (see guard).
    fs.realpathSync.native.mockImplementation(file => (file === swapped ? outside : fs.realpathSync(file)));
    fs.lstatSync.mockClear();
    expect(realPathOf(path.join(swapped, 'x'), { folders: [allowed], paths: [] })).toEqual({
      path: outside,
      exists: false,
      outside: true,
    });
    expect(fs.lstatSync.mock.calls.map(call => call[0]).filter(file => isUnder(file, outside))).toEqual([]);
  });

  (path.sep === '/' ? test : test.skip)('keeps a backslash as a character of a name', () => {
    write(path.join(base, 'back\\slash'), 'x');
    fs.symlinkSync('back\\slash', path.join(base, 'to-back'));
    expect(realPathOf(path.join(base, 'back\\slash'))).toEqual(
      expect.objectContaining({ path: path.join(base, 'back\\slash'), exists: true })
    );
    expect(realPathOf(path.join(base, 'to-back'))).toEqual(
      expect.objectContaining({ path: path.join(base, 'back\\slash'), exists: true })
    );
    expect(realPathOf(`${base}\\`).exists).toBe(false);
  });

  test('compares folders by whole components', () => {
    expect(isInside('/a/b', '/a/b')).toBe(true);
    expect(isInside('/a/b/c', '/a/b')).toBe(true);
    expect(isInside('/a/bc', '/a/b')).toBe(false);
    expect(isInside('/a', '/a/b')).toBe(false);
  });
});

describe('policy', () => {
  test('keeps an alias of the workspace only when it leads to the workspace', () => {
    const workspace = path.join(base, 'ws');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(path.join(base, 'other'));
    fs.symlinkSync(workspace, path.join(base, 'alias'));
    const allowed = alias => createCliPorts({ workspace, workspaceAlias: alias, home: path.join(base, 'home'), env: {} }).workspaceAllowed;
    expect(allowed(path.join(base, 'alias')).paths).toEqual(expect.arrayContaining([path.join(base, 'alias'), workspace]));
    expect(allowed(path.join(base, 'other')).paths).toEqual([]);
    expect(allowed(path.join(base, 'missing')).paths).toEqual([]);
  });
});

describe('run', () => {
  test('refuses the versions of Node.js before 22', async () => {
    expect(isSupportedNode('v20.9.0')).toBe(false);
    expect(isSupportedNode('v21.7.3')).toBe(false);
    expect(isSupportedNode('v22.0.0')).toBe(true);
    expect(isSupportedNode('v26.14.0')).toBe(true);
    expect(isSupportedNode('nonsense')).toBe(false);
    const output = await run({ argv: ['targets', '--json'], cwd: base, home: base, env: {}, nodeVersion: 'v20.9.0' });
    expect(output.exitCode).toBe(1);
    expect(output.stderr).toBe('');
    expect(JSON.parse(output.stdout).error.code).toBe('NODE_UNSUPPORTED');
  });

  test('without a current folder, needs an absolute --workspace', async () => {
    const command = async argv => JSON.parse((await run({ argv, cwd: undefined, home: base, env: {}, nodeVersion: 'v22.18.0' })).stdout);
    expect((await command(['targets', '--json'])).error.code).toBe('WORKSPACE_NOT_FOUND');
    expect((await command(['targets', '--json', '--workspace', 'relative'])).error.code).toBe('WORKSPACE_NOT_FOUND');
    expect((await command(['targets', '--json', '--workspace', base])).error.code).toBe('CONFIG_NOT_FOUND');
  });

  test('gives a fixed message for an internal error', () => {
    expect(JSON.parse(internalErrorOutput(true).stdout)).toEqual({
      schemaVersion: 1,
      command: null,
      ok: false,
      exitCode: 1,
      error: { code: 'INTERNAL_ERROR', message: 'Internal error.' },
    });
    expect(internalErrorOutput(false)).toEqual(expect.objectContaining({ stdout: '', exitCode: 1 }));
  });

  test('gives the same destination to the two forms of a port', async () => {
    const entry = (context, port) => ({
      context,
      protocol: 'sftp',
      host: 'jump.example.test',
      username: 'j',
      remotePath: '/r',
      hop: { host: 'h.example.test', username: 'u', port },
    });
    fs.mkdirSync(path.join(base, 'ws', 'a'), { recursive: true });
    fs.mkdirSync(path.join(base, 'ws', 'b'), { recursive: true });
    const output = await execute(['targets', '--json'], [entry('a', '2222'), entry('b', 2222)]);
    const doc = JSON.parse(output.stdout);
    expect(output.exitCode).toBe(0);
    const [a, b] = doc.targets.map(target => target.destination);
    expect(a.chain).toEqual([
      { host: 'jump.example.test', port: 22, username: 'j' },
      { host: 'h.example.test', port: 2222, username: 'u' },
    ]);
    expect(a.id).toBe(b.id);
  });

  test('never prints a password or a passphrase', async () => {
    const config = { protocol: 'sftp', host: 'h.example.test', username: 'u', password: 'hunter2-secret', passphrase: 'pass-secret', remotePath: '/r' };
    for (const argv of [['targets'], ['targets', '--json'], ['config', 'check'], ['config', 'check', '--json']]) {
      const output = await execute(argv, config);
      expect(output.exitCode).toBe(0);
      expect(output.stdout + output.stderr).not.toMatch(/hunter2|pass-secret/);
    }
  });

  test('refuses the "remote" key explicitly', async () => {
    const output = await execute(['config', 'check', '--json'], { protocol: 'sftp', host: 'h', username: 'u', remote: 'x', remotePath: '/r' });
    expect(output.exitCode).toBe(2);
    expect(JSON.parse(output.stdout).targets[0].error.code).toBe('REMOTE_UNSUPPORTED');
  });
});

describe('trust', () => {
  const { Client } = require('ssh2');
  const { generateKeyPair } = require('../helper/sshKeys');
  const net = require('net');
  const { fingerprintOf } = require('../../src/core/hostKeys/fingerprint');

  // Keys are generated at test time.
  const publicKey = () => generateKeyPair('ed25519').public;
  const keyA = publicKey();
  const keyB = publicKey();
  const fingerprint = key => fingerprintOf(Buffer.from(key.split(' ')[1], 'base64'));
  const direct = { protocol: 'sftp', host: 'ssh.example.test', port: 2222, username: 'u', password: 'secret', remotePath: '/r' };
  const chain = { ...direct, hop: { host: '10.0.0.5', username: 'u' } };
  const store = () => path.join(base, 'home', '.config', 'pigeon-sync', 'known_hosts');
  let connects;

  beforeEach(() => {
    // pigeon trust with --key, or refused before the network, never connects.
    connects = [];
    jest.spyOn(Client.prototype, 'connect').mockImplementation(cfg => connects.push(cfg));
    jest.spyOn(net, 'connect').mockImplementation(() => connects.push('net'));
  });

  afterEach(() => {
    expect(connects).toEqual([]);
  });

  const trust = async (argv, config = direct) => {
    const output = await execute(['trust', '--json', ...argv], config);
    expect(output.stderr).toBe('');
    return { exitCode: output.exitCode, doc: JSON.parse(output.stdout) };
  };

  test.each([
    [['--hop', '3', '--fingerprint', fingerprint(keyA)], '--hop takes 1 or 2.'],
    [[], 'needs --fingerprint'],
    [['--fingerprint', 'MD5:aa:bb'], 'The fingerprint must be'], // DevSkim: ignore DS126858
    [['--fingerprint', fingerprint(keyA), '--remove'], '--remove takes no'],
    [['--remove', '--replace'], '--remove takes no'],
    [['--hop', '2', '--fingerprint', fingerprint(keyA)], '--hop 2 needs --key'],
    [['--fingerprint', fingerprint(keyA), '--key', 'ssh-ed25519 not-base64!'], '--key needs a public host key'],
    [['--fingerprint', fingerprint(keyA), `--key=${generateKeyPair('ed25519').private}`], '--key needs a public host key'],
    [['--fingerprint', fingerprint(keyA), '--key', keyA, '--key-type', 'ssh-ed25519'], '--key-type applies'],
    [['--fingerprint', fingerprint(keyA), '--key-type', 'ssh-dss'], '--key-type takes one of'],
  ])('usage error %#', async (argv, message) => {
    const { exitCode, doc } = await trust(argv);
    expect(exitCode).toBe(64);
    expect(doc.error.code).toBe('USAGE');
    expect(doc.error.message).toContain(message);
    expect(doc.error.message).not.toContain('PRIVATE KEY');
    expect(doc.error.message).not.toContain('not-base64');
    expect(fs.existsSync(store())).toBe(false);
  });

  test('the options of trust belong to trust only', async () => {
    for (const option of [['--fingerprint', fingerprint(keyA)], ['--remove'], ['--hop', '1'], ['--key', keyA], ['--replace'], ['--key-type', 'ssh-rsa']]) {
      const output = await execute(['targets', '--json', ...option], direct);
      expect(output.exitCode).toBe(64);
      expect(JSON.parse(output.stdout).error.message).toContain('option of pigeon trust only');
    }
  });

  test('a key given with --key: added, then already trusted, without any connection', async () => {
    const first = await trust(['--fingerprint', fingerprint(keyA), '--key', keyA]);
    expect(first.exitCode).toBe(0);
    expect(first.doc).toMatchObject({
      command: 'trust',
      ok: true,
      status: 'added',
      endpoint: { host: 'ssh.example.test', port: 2222, hop: 1, name: '[ssh.example.test]:2222' },
      key: { type: 'ssh-ed25519', fingerprint: fingerprint(keyA) },
      store: store(),
    });
    expect(fs.readFileSync(store(), 'utf8')).toBe(`[ssh.example.test]:2222 ${keyA.split(' ').slice(0, 2).join(' ')}\n`);
    expect(fs.statSync(store()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(store())).mode & 0o777).toBe(0o700);
    const second = await trust(['--fingerprint', fingerprint(keyA), '--key', keyA]);
    expect(second.doc.status).toBe('already-trusted');
  });

  test('a wrong fingerprint: refused, nothing written', async () => {
    const { exitCode, doc } = await trust(['--fingerprint', fingerprint(keyB), '--key', keyA]);
    expect(exitCode).toBe(3);
    expect(doc.error.code).toBe('FINGERPRINT_MISMATCH');
    expect(doc.error.details.presented).toEqual({ type: 'ssh-ed25519', fingerprint: fingerprint(keyA) });
    expect(fs.existsSync(path.dirname(store()))).toBe(false);
  });

  test('another key of the same type: refused without --replace, replaced with it; removed', async () => {
    await trust(['--fingerprint', fingerprint(keyA), '--key', keyA]);
    const content = fs.readFileSync(store(), 'utf8');
    const changed = await trust(['--fingerprint', fingerprint(keyB), '--key', keyB]);
    expect(changed.exitCode).toBe(3);
    expect(changed.doc.error.code).toBe('HOST_KEY_CHANGED');
    expect(fs.readFileSync(store(), 'utf8')).toBe(content);
    const replaced = await trust(['--fingerprint', fingerprint(keyB), '--key', keyB, '--replace']);
    expect(replaced.doc.status).toBe('replaced');
    expect(fs.readFileSync(store(), 'utf8')).toContain(keyB.split(' ')[1]);
    expect(fs.readFileSync(store(), 'utf8')).not.toContain(keyA.split(' ')[1]);
    const removed = await trust(['--remove']);
    expect(removed.doc).toMatchObject({ status: 'removed', removed: 1, key: null });
    expect((await trust(['--remove'])).doc.status).toBe('not-trusted');
  });

  test('a missing store under a folder that other users can change: refused (3) before any connection', async () => {
    const config = path.dirname(path.dirname(store()));
    fs.mkdirSync(config, { recursive: true });
    fs.chmodSync(config, 0o777);
    try {
      // Without --key, the command would connect: the store is checked first.
      const result = await trust(['--fingerprint', fingerprint(keyA)]);
      expect(result.exitCode).toBe(3);
      expect(result.doc.error.code).toBe('TRUST_STORE_INVALID');
      expect(result.doc.error.message).toContain('can be changed by other users');
      expect(fs.existsSync(path.dirname(store()))).toBe(false);
    } finally {
      fs.chmodSync(config, 0o755);
    }
  });

  test('--replace on a store without a key for the server: replaced', async () => {
    const result = await trust(['--fingerprint', fingerprint(keyA), '--key', keyA, '--replace']);
    expect(result.doc.status).toBe('replaced');
    expect(fs.readFileSync(store(), 'utf8')).toContain(keyA.split(' ')[1]);
    expect((await trust(['--fingerprint', fingerprint(keyA), '--key', keyA, '--replace'])).doc.status).toBe('already-trusted');
  });

  test('a store reached through two links, the second one in a folder that other users can change: refused (3) before any connection', async () => {
    const config = path.join(base, 'real-config');
    const safe = path.join(base, 'safe');
    const shared = path.join(base, 'shared');
    [config, safe, shared].forEach(folder => fs.mkdirSync(folder, { recursive: true }));
    fs.symlinkSync(config, path.join(shared, 'second'));
    fs.symlinkSync(path.join(shared, 'second'), path.join(safe, 'first'));
    fs.chmodSync(shared, 0o777);
    try {
      const output = await execute(['trust', '--json', '--fingerprint', fingerprint(keyA)], direct, { XDG_CONFIG_HOME: path.join(safe, 'first') });
      const doc = JSON.parse(output.stdout);
      expect(output.exitCode).toBe(3);
      expect(doc.error.code).toBe('TRUST_STORE_INVALID');
      expect(doc.error.message).toContain(`the folder ${shared} can be changed by other users`);
      expect(fs.readdirSync(config)).toEqual([]);
    } finally {
      fs.chmodSync(shared, 0o755);
    }
  });

  test('--remove counts the keys under the lock; without any store, creates nothing', async () => {
    const none = await trust(['--remove']);
    expect(none.doc).toMatchObject({ status: 'not-trusted', removed: 0 });
    expect(fs.existsSync(path.dirname(store()))).toBe(false);

    // A store without a key for the server, while another change holds the
    // lock: that change may be adding one, so the removal waits for no stale
    // answer and is refused.
    await trust(['--fingerprint', fingerprint(keyA), '--key', keyA], { ...direct, host: 'other.example.test' });
    const lock = `${store()}.lock`;
    fs.writeFileSync(lock, '', { mode: 0o600 });
    const locked = await trust(['--remove']);
    expect(locked.exitCode).toBe(3);
    expect(locked.doc.error.code).toBe('TRUST_STORE_LOCKED');
    expect(fs.existsSync(lock)).toBe(true);
    fs.unlinkSync(lock);
    expect((await trust(['--remove'])).doc).toMatchObject({ status: 'not-trusted', removed: 0 });
  });

  test('the second connection of a chain, named as forwardOut reaches it', async () => {
    const { doc } = await trust(['--hop', '2', '--fingerprint', fingerprint(keyA), '--key', keyA], chain);
    expect(doc.endpoint).toEqual({ host: '10.0.0.5', port: 22, hop: 2, name: '10.0.0.5' });
    const hopOfDirect = await trust(['--hop', '2', '--fingerprint', fingerprint(keyA), '--key', keyA]);
    expect(hopOfDirect.exitCode).toBe(2);
    expect(hopOfDirect.doc.error.code).toBe('HOP_NOT_FOUND');
  });

  test.each([
    ['two targets', [direct, { ...direct, host: 'other.example.test' }], 'TARGET_AMBIGUOUS', 2],
    ['FTP', { ...direct, protocol: 'ftp' }, 'TRUST_NOT_SSH', 2],
    ['remote', { ...direct, remote: 'x' }, 'REMOTE_UNSUPPORTED', 2],
    ['three connections', { ...direct, hop: [{ host: 'a', username: 'u' }, { host: 'b', username: 'u' }] }, 'HOP_CHAIN_UNSUPPORTED', 2],
  ])('%s: refused before the network', async (label, config, code, exitCode) => {
    const { exitCode: got, doc } = await trust(['--fingerprint', fingerprint(keyA)], config);
    expect(got).toBe(exitCode);
    expect(doc.error.code).toBe(code);
  });

  test('an invalid trust store: refused before the network', async () => {
    fs.mkdirSync(path.dirname(store()), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(store()), 0o700);
    fs.writeFileSync(store(), 'not a known_hosts line\n', { mode: 0o600 });
    const { exitCode, doc } = await trust(['--fingerprint', fingerprint(keyA)]);
    expect(exitCode).toBe(3);
    expect(doc.error.code).toBe('TRUST_STORE_INVALID');
    expect(doc.error.message).not.toContain('not a known_hosts line');
  });

  test('text output', async () => {
    const output = await execute(['trust', '--fingerprint', fingerprint(keyA), '--key', keyA], direct);
    expect(output.exitCode).toBe(0);
    expect(output.stdout).toContain('is now trusted');
    expect(output.stderr).toBe('');
    const refused = await execute(['trust', '--fingerprint', fingerprint(keyB), '--key', keyB], direct);
    expect(refused.exitCode).toBe(3);
    expect(refused.stdout).toBe('');
    expect(refused.stderr).toContain('(HOST_KEY_CHANGED)');
    expect(refused.stdout + refused.stderr).not.toContain('secret');
  });
});
