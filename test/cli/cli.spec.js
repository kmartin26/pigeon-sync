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
  return run({ argv: argv.concat('--workspace', workspace), cwd: base, home, env, nodeVersion: 'v22.18.0' });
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
  test('refuses the versions of Node.js before 22', () => {
    expect(isSupportedNode('v20.9.0')).toBe(false);
    expect(isSupportedNode('v21.7.3')).toBe(false);
    expect(isSupportedNode('v22.0.0')).toBe(true);
    expect(isSupportedNode('v26.14.0')).toBe(true);
    expect(isSupportedNode('nonsense')).toBe(false);
    const output = run({ argv: ['targets', '--json'], cwd: base, home: base, env: {}, nodeVersion: 'v20.9.0' });
    expect(output.exitCode).toBe(1);
    expect(output.stderr).toBe('');
    expect(JSON.parse(output.stdout).error.code).toBe('NODE_UNSUPPORTED');
  });

  test('without a current folder, needs an absolute --workspace', () => {
    const command = argv => JSON.parse(run({ argv, cwd: undefined, home: base, env: {}, nodeVersion: 'v22.18.0' }).stdout);
    expect(command(['targets', '--json']).error.code).toBe('WORKSPACE_NOT_FOUND');
    expect(command(['targets', '--json', '--workspace', 'relative']).error.code).toBe('WORKSPACE_NOT_FOUND');
    expect(command(['targets', '--json', '--workspace', base]).error.code).toBe('CONFIG_NOT_FOUND');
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

  test('gives the same destination to the two forms of a port', () => {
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
    const output = execute(['targets', '--json'], [entry('a', '2222'), entry('b', 2222)]);
    const doc = JSON.parse(output.stdout);
    expect(output.exitCode).toBe(0);
    const [a, b] = doc.targets.map(target => target.destination);
    expect(a.chain).toEqual([
      { host: 'jump.example.test', port: 22, username: 'j' },
      { host: 'h.example.test', port: 2222, username: 'u' },
    ]);
    expect(a.id).toBe(b.id);
  });

  test('never prints a password or a passphrase', () => {
    const config = { protocol: 'sftp', host: 'h.example.test', username: 'u', password: 'hunter2-secret', passphrase: 'pass-secret', remotePath: '/r' };
    for (const argv of [['targets'], ['targets', '--json'], ['config', 'check'], ['config', 'check', '--json']]) {
      const output = execute(argv, config);
      expect(output.exitCode).toBe(0);
      expect(output.stdout + output.stderr).not.toMatch(/hunter2|pass-secret/);
    }
  });

  test('refuses the "remote" key explicitly', () => {
    const output = execute(['config', 'check', '--json'], { protocol: 'sftp', host: 'h', username: 'u', remote: 'x', remotePath: '/r' });
    expect(output.exitCode).toBe(2);
    expect(JSON.parse(output.stdout).targets[0].error.code).toBe('REMOTE_UNSUPPORTED');
  });
});
