// Qualification of the command line interface, as a black box, in plain
// Node.js: no Jest, no mock. Each case runs the command in a separate process,
// in a temporary folder, with a temporary HOME and a minimal environment, and
// with test/cli/watch.js preloaded to record network, process and file
// accesses.
//
//   node test/cli/qualification.js [--bin <file>] [--direct] [--strace]
//
// --bin     the command to test: dist/cli.js by default, or the `pigeon` of an
//           installed package.
// --direct  also run the command through its shebang, with the Node.js of this
//           process first in PATH.
// --strace  Linux: also record the files opened by each process with strace,
//           and check that no key and no sentinel file is opened.
//
// Exits with 1 when a check fails.

'use strict';

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const WATCH = path.join(__dirname, 'watch.js');
const VERSION = require(path.join(ROOT, 'cli/package.json')).version;

const args = process.argv.slice(2);
const option = name => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const BIN = path.resolve(option('--bin') || path.join(ROOT, 'dist/cli.js'));
const DIRECT = args.includes('--direct');
const STRACE = args.includes('--strace');

if (!fs.existsSync(BIN)) {
  console.error(`${BIN} does not exist: build it with npx webpack --mode production --config webpack.cli.config.js.`);
  process.exit(1);
}

// Values that must never appear in an output.
const SENTINELS = {
  password: 'S3NT1NEL-PASSWORD-7f1c',
  passphrase: 'S3NT1NEL-PASSPHRASE-2b9d',
  inlineKey: 'S3NT1NEL-INLINE-KEY-91aa',
  keyContent: 'S3NT1NEL-KEY-CONTENT-c0de',
  keyFolder: 's3nt1nel-key-folder-55e1',
  envValue: 'S3NT1NEL-ENV-VALUE-6d2f',
  agentPath: 's3nt1nel-agent-0a3b',
  sshLine: 'S3NT1NEL-SSH-LINE-8e47',
  remotePath: '987654321123',
  ignoreKey: 'S3NT1NEL-IGNORE-KEY-4c4c',
  argument: 'S3NT1NEL-ARGUMENT-1d1d',
};

const BASE = realTemp('pigeon-qualification-');
const HOME = path.join(BASE, 'home');
const OUTSIDE = path.join(BASE, 'outside');
const LOG = path.join(BASE, 'watch.log');
const STRACE_LOG = path.join(BASE, 'strace.log');
const KEY = path.join(HOME, '.ssh', 'id_test');
const AGENT_SOCKET = path.join(BASE, 'agent.sock');

const outputs = [];
const failures = [];
let passed = 0;
let runs = 0;
const opened = new Set();
// The files that strace saw opened, apart from the records of watch.js.
const openedBySystem = new Set();

function realTemp(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function setUpHome() {
  write(KEY, `-----BEGIN OPENSSH PRIVATE KEY-----\n${SENTINELS.keyContent}\n-----END OPENSSH PRIVATE KEY-----\n`);
  fs.chmodSync(KEY, 0o000);
  write(
    path.join(HOME, '.ssh', 'config'),
    'Host alias-box\n  HostName real.example.test\n  Port 2200\n  User alias-user\n  IdentityFile ~/.ssh/id_test\n'
  );
  write(path.join(OUTSIDE, 'ignore'), 'secret-pattern\n');
  write(path.join(OUTSIDE, 'ssh_config'), 'Host x\n  HostName y.example.test\n');
  write(path.join(OUTSIDE, SENTINELS.keyFolder, 'key'), `${SENTINELS.keyContent}\n`);
  fs.mkdirSync(path.join(OUTSIDE, 'folder'), { recursive: true });
}

let workspaceCount = 0;

// A new workspace with this configuration (a value, or raw text).
function workspace(config, files = {}) {
  workspaceCount += 1;
  const folder = path.join(BASE, `ws${workspaceCount}`);
  fs.mkdirSync(path.join(folder, '.vscode'), { recursive: true });
  if (typeof config === 'function') {
    config = config(folder);
  }
  if (config !== undefined) {
    write(path.join(folder, '.vscode', 'sftp.json'), typeof config === 'string' ? config : JSON.stringify(config, null, 2));
  }
  Object.keys(files).forEach(name => {
    const file = path.join(folder, name);
    const content = files[name];
    if (typeof content === 'function') {
      content(file);
    } else {
      write(file, content);
    }
  });
  return folder;
}

function readLog(file) {
  if (!fs.existsSync(file)) {
    return [];
  }
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  fs.unlinkSync(file);
  return lines.map(line => JSON.parse(line));
}

function environment(extra) {
  const env = {
    PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    HOME,
    USERPROFILE: HOME,
    PIGEON_WATCH_LOG: LOG,
    NODE_OPTIONS: `--require ${WATCH}`,
    UV_USE_IO_URING: '0',
    ...extra,
  };
  Object.keys(env).forEach(name => env[name] === undefined && delete env[name]);
  return env;
}

// Runs the command. Returns its output, and the records of watch.js.
function pigeon(argv, { cwd = BASE, env = {}, direct = false } = {}) {
  runs += 1;
  let command = process.execPath;
  let commandArgs = [BIN, ...argv];
  if (direct) {
    command = BIN;
    commandArgs = argv;
  }
  if (STRACE) {
    commandArgs = ['-f', '-qq', '-e', 'trace=open,openat,openat2', '-o', STRACE_LOG, command, ...commandArgs];
    command = 'strace';
  }
  const child = spawnSync(command, commandArgs, {
    cwd,
    env: environment(env),
    encoding: 'utf8',
    timeout: 20000,
  });
  if (child.error) {
    throw child.error;
  }
  const result = {
    argv,
    cwd,
    stdout: child.stdout,
    stderr: child.stderr,
    status: child.status,
    signal: child.signal,
    watch: readLog(LOG),
    syscalls: STRACE ? readStrace() : [],
  };
  outputs.push(result.stdout, result.stderr);
  checkEveryRun(result);
  return result;
}

function readStrace() {
  if (!fs.existsSync(STRACE_LOG)) {
    return [];
  }
  const files = [];
  fs.readFileSync(STRACE_LOG, 'utf8')
    .split('\n')
    .forEach(line => {
      const match = /open(?:at2?)?\((?:[^,]*, )?"((?:[^"\\]|\\.)*)"/.exec(line);
      if (match) {
        // A failed open is kept: a key in chmod 000 fails to open.
        files.push({ file: decodeStrace(match[1]), failed: /= -1 /.test(line), system: true });
      }
    });
  fs.unlinkSync(STRACE_LOG);
  return files;
}

// A string as strace writes it, in C: \\, \", \n…, \xHH and octal escapes
// stand for bytes.
function decodeStrace(text) {
  const bytes = [];
  const named = { n: 10, t: 9, r: 13, v: 11, f: 12, a: 7, b: 8, '\\': 92, '"': 34, "'": 39, '?': 63 };
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\\') {
      bytes.push(...Buffer.from(text[index], 'utf8'));
      continue;
    }
    index += 1;
    const next = text[index];
    if (next === 'x') {
      bytes.push(parseInt(text.slice(index + 1, index + 3), 16));
      index += 2;
    } else if (/[0-7]/.test(next)) {
      const octal = /^[0-7]{1,3}/.exec(text.slice(index))[0];
      bytes.push(parseInt(octal, 8));
      index += octal.length - 1;
    } else if (next in named) {
      bytes.push(named[next]);
    } else {
      throw new Error(`unknown escape \\${next} in the strace output`);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function isUnder(file, folder) {
  return typeof file === 'string' && (file === folder || file.startsWith(folder + path.sep));
}

// The files that the configuration of a workspace names: its sftp.json, and
// the ignore files and SSH config files of its entries, profiles and hops,
// with their real paths. Read again for each run: a case may rewrite it.
function namedFiles(root) {
  const files = new Set();
  const add = file => {
    files.add(file);
    try {
      files.add(fs.realpathSync.native(file));
    } catch (error) {
      // Missing: only the path itself.
    }
  };
  const config = path.join(root, '.vscode', 'sftp.json');
  add(config);
  let value;
  try {
    // Never a FIFO or a large file.
    const stats = fs.statSync(config);
    value = stats.isFile() && stats.size < 1024 * 1024 ? JSON.parse(fs.readFileSync(config, 'utf8')) : undefined;
  } catch (error) {
    return files;
  }
  const visit = item => {
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (!item || typeof item !== 'object') {
      return;
    }
    ['ignoreFile', 'sshConfigPath'].forEach(key => {
      if (typeof item[key] === 'string' && !item[key].startsWith('~')) {
        add(path.resolve(root, item[key]));
      }
    });
    visit(item.hop);
    if (item.profiles && typeof item.profiles === 'object') {
      Object.keys(item.profiles).forEach(name => visit(item.profiles[name]));
    }
  };
  visit(value);
  return files;
}

function realOrSelf(file) {
  try {
    return fs.realpathSync.native(file);
  } catch (error) {
    return file;
  }
}

// The folder whose configuration a run may read, as the contract defines
// the discovery: the folder of --workspace; or the nearest folder with a
// configuration from the current folder up to the root of its Git repository
// (the current folder alone outside one). A run that ends with no
// configuration or no workspace reads none.
function runRoots(argv, cwd, errorCode) {
  if (errorCode === 'CONFIG_NOT_FOUND' || errorCode === 'WORKSPACE_NOT_FOUND' || errorCode === 'USAGE') {
    return [];
  }
  const index = argv.findIndex(value => value === '--workspace' || value.startsWith('--workspace='));
  if (index !== -1) {
    const value = argv[index].includes('=') ? argv[index].slice('--workspace='.length) : argv[index + 1];
    return typeof value === 'string' ? [realOrSelf(path.resolve(cwd, value))] : [];
  }
  const start = realOrSelf(cwd);
  let searched = [start];
  for (let folder = start; ; folder = path.dirname(folder)) {
    if (folder !== start) {
      searched.push(folder);
    }
    if (lstatOrNull(path.join(folder, '.git'))) {
      break;
    }
    if (path.dirname(folder) === folder) {
      searched = [start];
      break;
    }
  }
  const found = searched.find(hasConfiguration);
  return found ? [found] : [];
}

function lstatOrNull(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? null : error;
  }
}

// Whether the discovery stops at a folder: its .vscode is a link or cannot
// be read, or holds an entry sftp.json.
function hasConfiguration(folder) {
  const vscode = lstatOrNull(path.join(folder, '.vscode'));
  if (!vscode) {
    return false;
  }
  if (vscode instanceof Error || vscode.isSymbolicLink()) {
    return true;
  }
  return vscode.isDirectory() && lstatOrNull(path.join(folder, '.vscode', 'sftp.json')) !== null;
}

// The files under the fixtures that a run may open, even in vain: the files
// that the configurations of the run name.
function allowedOpen(file, roots) {
  const relative = path.relative(BASE, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return true;
  }
  const parts = relative.split(path.sep);
  // The SSH config files of the homes made of links (see "links of the user").
  const linkedHomeConfig = parts[0] === 'homes' && /^(ssh_)?config$/.test(parts[parts.length - 1]);
  return (
    file === LOG ||
    file === path.join(HOME, '.ssh', 'config') ||
    linkedHomeConfig ||
    roots.some(root => isUnder(root, BASE) && namedFiles(root).has(file))
  );
}

// The real path of the folder that holds a path, from its nearest existing
// ancestor: where the system goes for it, through the links on its way.
function realFolderOf(file) {
  for (let folder = path.dirname(file); ; folder = path.dirname(folder)) {
    try {
      return fs.realpathSync.native(folder);
    } catch (error) {
      if (path.dirname(folder) === folder) {
        return folder;
      }
    }
  }
}

// The checks that hold for every run.
function checkEveryRun(result) {
  const context = `pigeon ${result.argv.join(' ')}`;
  assert.strictEqual(result.signal, null, `${context}: killed by ${result.signal}`);
  assert.deepStrictEqual(
    result.watch.filter(entry => entry.kind === 'blocked'),
    [],
    `${context}: network or process call`
  );
  assert.deepStrictEqual(
    result.watch.filter(entry => entry.kind === 'require'),
    [],
    `${context}: module loaded outside the bundle`
  );
  if (result.argv.includes('--json')) {
    assert.strictEqual(result.stderr, '', `${context}: stderr in JSON mode`);
    assert.ok(result.stdout.endsWith('\n'), `${context}: JSON document without a final new line`);
    assert.strictEqual(result.stdout.trimEnd().split('\n').length, 1, `${context}: more than one line`);
    const doc = JSON.parse(result.stdout);
    assert.strictEqual(doc.schemaVersion, 1, `${context}: schemaVersion`);
    assert.strictEqual(doc.exitCode, result.status, `${context}: exitCode`);
    assert.strictEqual(doc.ok, result.status === 0, `${context}: ok`);
    result.doc = doc;
  }
  // No file of a key, of the outside folder or holding a sentinel is opened
  // or read, even in vain. Under the fixtures, only the files of the
  // workspaces, ~/.ssh/config and the log of watch.js are opened.
  const reads = result.watch
    .filter(entry => entry.kind === 'fs' && /open|readFile|createReadStream/.test(entry.name))
    .map(entry => ({ file: entry.path, failed: false }));
  // The code of the error of the run, in JSON or in text.
  const textCode = /\(([A-Z_]+)\)$/m.exec(result.stderr || '');
  const errorCode = result.doc && result.doc.error ? result.doc.error.code : textCode ? textCode[1] : undefined;
  const roots = runRoots(result.argv, result.cwd, errorCode);
  reads.concat(result.syscalls).forEach(({ file: name, failed, system }) => {
    const file = path.resolve(result.cwd, name);
    assert.ok(!file.startsWith(KEY), `${context}: opened the key ${file}`);
    assert.ok(!file.includes(SENTINELS.keyFolder), `${context}: opened ${file}`);
    assert.ok(!isUnder(file, OUTSIDE), `${context}: opened ${file}, outside the workspace`);
    assert.ok(allowedOpen(file, roots), `${context}: opened ${file}, outside the allowed files`);
    if (!failed) {
      (system ? openedBySystem : opened).add(file);
    }
  });
  // Nothing outside the allowed folders is even looked at (lstat, stat,
  // readlink, realpath…): a path chosen by a configuration never reaches an
  // automounted or network folder.
  const chosen = [result.cwd, ...result.argv].some(value => isUnder(value, OUTSIDE));
  result.watch
    .filter(entry => !chosen && entry.kind === 'fs' && isUnder(entry.path, OUTSIDE))
    .forEach(entry => assert.fail(`${context}: ${entry.name} on ${entry.path}, outside the allowed folders`));
  // Nor through a link on its way: a path in a folder linked to OUTSIDE is
  // looked at in OUTSIDE by the system.
  result.watch
    .filter(entry => !chosen && entry.kind === 'fs' && isUnder(path.resolve(result.cwd, entry.path), BASE))
    .filter(entry => isUnder(realFolderOf(path.resolve(result.cwd, entry.path)), OUTSIDE))
    .forEach(entry => assert.fail(`${context}: ${entry.name} on ${entry.path}, through a link outside the allowed folders`));
  // The key itself is never given to realpath, stat or access.
  result.watch
    .filter(entry => entry.kind === 'fs' && entry.path.startsWith(KEY))
    .forEach(entry => {
      assert.ok(/^fs\.(lstat|readlink)/.test(entry.name), `${context}: ${entry.name} on the key`);
    });
}

function json(argv, options) {
  return pigeon(argv.concat('--json'), options);
}

function check(name, body) {
  try {
    body();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`not ok - ${name}\n  ${String(error && error.stack ? error.stack : error).split('\n').join('\n  ')}`);
  }
}

function target(doc, predicate) {
  const found = doc.targets.filter(predicate);
  assert.strictEqual(found.length, 1, `one target expected, ${found.length} found`);
  return found[0];
}

const server = (extra = {}) => ({ host: 'web.example.test', username: 'deploy', remotePath: '/var/www', ...extra });

// ---------------------------------------------------------------------------

function helpAndVersion() {
  check('--help, -h and the help of a command', () => {
    for (const argv of [['--help'], ['-h']]) {
      const result = pigeon(argv);
      assert.strictEqual(result.status, 0);
      assert.match(result.stdout, /^Usage: pigeon <command>/);
      assert.strictEqual(result.stderr, '');
    }
    const result = pigeon(['targets', '--help']);
    assert.strictEqual(result.status, 0);
    assert.match(result.stdout, /^Usage: pigeon targets/);
    assert.match(pigeon(['config', 'check', '-h']).stdout, /^Usage: pigeon config check/);
  });

  check('--version, as text and as JSON', () => {
    const text = pigeon(['--version']);
    assert.strictEqual(text.status, 0);
    assert.strictEqual(text.stdout, `${VERSION}\n`);
    const doc = json(['--version']).doc;
    assert.deepStrictEqual(doc, { schemaVersion: 1, command: 'version', ok: true, exitCode: 0, version: VERSION });
  });
}

function usageErrors() {
  const cases = [
    [[`--password=${SENTINELS.argument}`, 'targets'], /Unknown option --password\./],
    [['targets', `--${SENTINELS.argument}.x`], /^Unknown option\.$/],
    [['targets', '--S3NT1NEL-SAFE-NAME'], /Unknown option --S3NT1NEL-SAFE-NAME\./],
    [['targets', '-x'], /Unknown option -x\./],
    [['targets', '--profile'], /no value/],
    [['targets', '--json=yes'], /no value|takes none/],
    [['targets', '--profile', 'a', '--profile', 'b'], /--profile is given more than once/],
    [['targets', '--profile='], /--profile needs a value/],
    [['targets', '--', 'x'], /-- argument is not supported/],
    [['deploy'], /Unknown command: deploy\./],
    [[SENTINELS.argument], /^Unknown command\.$/],
    [['config'], /needs a subcommand/],
    [['config', 'check', 'more'], /Too many arguments/],
    [['targets', 'more'], /Too many arguments/],
    [[], /No command given/],
    [['--help', '--json'], /--help takes no other option/],
    [['--help', '--version'], /--help takes no other option/],
    [['--version', 'targets'], /--version takes no command/],
    [['--version', '--workspace', '.'], /--version takes no command/],
  ];
  check('command line errors: code 64, JSON and text, no value quoted', () => {
    for (const [argv, message] of cases) {
      if (!argv.includes('--json')) {
        const text = pigeon(argv);
        assert.strictEqual(text.status, 64, `${argv.join(' ')}: status`);
        assert.strictEqual(text.stdout, '', `${argv.join(' ')}: stdout`);
        assert.match(text.stderr, /\(USAGE\)/);
      }
      const result = argv.includes('--json') ? pigeon(argv) : json(argv);
      assert.strictEqual(result.status, 64, `${argv.join(' ')}: JSON status`);
      assert.strictEqual(result.doc.error.code, 'USAGE');
      assert.match(result.doc.error.message, message, `${argv.join(' ')}: ${result.doc.error.message}`);
    }
  });
}

function discovery() {
  check('finds the configuration up to the root of the Git repository', () => {
    const root = workspace([server()], { '.git/HEAD': 'ref: refs/heads/main\n', 'src/deep/file.txt': 'x' });
    const doc = json(['targets'], { cwd: path.join(root, 'src', 'deep') }).doc;
    assert.strictEqual(doc.workspace, root);
    assert.strictEqual(doc.configFile, path.join(root, '.vscode', 'sftp.json'));
    assert.strictEqual(doc.targets.length, 1);
  });

  check('does not look above the root of the Git repository', () => {
    const outer = workspace([server()], { 'repo/.git': 'gitdir: elsewhere\n', 'repo/sub/file.txt': 'x' });
    const result = json(['targets'], { cwd: path.join(outer, 'repo', 'sub') });
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.doc.error.code, 'CONFIG_NOT_FOUND');
  });

  check('a configuration that cannot be checked stops the search', () => {
    const root = workspace([server()], { '.git/HEAD': 'ref: refs/heads/main\n', 'sub/.vscode/sftp.json': JSON.stringify(server()) });
    const locked = path.join(root, 'sub', '.vscode');
    fs.chmodSync(locked, 0o000);
    try {
      const doc = json(['targets'], { cwd: path.join(root, 'sub') }).doc;
      assert.strictEqual(doc.error && doc.error.code, 'CONFIG_UNREADABLE', JSON.stringify(doc));
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  check('the current folder through a link: only an alias of the workspace is kept', () => {
    // A link to a subfolder of the repository: the parent of the link is not
    // the workspace, and is never walked.
    const root = workspace(undefined, { '.git/HEAD': 'ref: refs/heads/main\n', 'sub/x': '', '.ignore-file': 'x\n' });
    const elsewhere = path.join(BASE, `elsewhere-${workspaceCount}`);
    fs.mkdirSync(elsewhere);
    const toSub = path.join(elsewhere, 'to-sub');
    fs.symlinkSync(path.join(root, 'sub'), toSub);
    write(path.join(root, '.vscode', 'sftp.json'), JSON.stringify(server({ context: 'sub', ignoreFile: path.join(elsewhere, '.ignore-file') })));
    const viaSub = json(['targets'], { cwd: toSub, env: { PWD: toSub } });
    assert.strictEqual(viaSub.doc.workspace, root);
    assert.strictEqual(viaSub.doc.targets[0].error.code, 'ACCESS_REFUSED', JSON.stringify(viaSub.doc));
    viaSub.watch
      .filter(entry => entry.kind === 'fs' && entry.path === elsewhere && !/^fs\.statSync$/.test(entry.name))
      .forEach(entry => assert.fail(`${entry.name} on ${elsewhere}, which is not the workspace`));
    // A link to the repository itself: its parents lead to the workspace, and
    // the configuration may name it through the link.
    const toRoot = path.join(elsewhere, 'to-root');
    fs.symlinkSync(root, toRoot);
    write(path.join(root, '.vscode', 'sftp.json'), JSON.stringify(server({ context: 'sub', ignoreFile: path.join(toRoot, '.ignore-file') })));
    const viaRoot = json(['targets'], { cwd: path.join(toRoot, 'sub'), env: { PWD: path.join(toRoot, 'sub') } });
    assert.strictEqual(viaRoot.status, 0, JSON.stringify(viaRoot.doc));
  });

  check('outside a Git repository, searches the current folder only', () => {
    const folder = workspace([server()], { 'sub/file.txt': 'x' });
    assert.strictEqual(json(['targets'], { cwd: path.join(folder, 'sub') }).doc.error.code, 'CONFIG_NOT_FOUND');
    assert.strictEqual(json(['targets'], { cwd: folder }).status, 0);
  });

  check('--workspace: relative, missing, not a folder; no configuration', () => {
    const folder = workspace([server()]);
    assert.strictEqual(json(['targets', '--workspace', path.basename(folder)], { cwd: BASE }).doc.workspace, folder);
    assert.strictEqual(json(['targets', '--workspace', path.join(BASE, 'missing')]).doc.error.code, 'WORKSPACE_NOT_FOUND');
    assert.strictEqual(json(['targets', '--workspace', path.join(OUTSIDE, 'ignore')]).doc.error.code, 'WORKSPACE_NOT_FOUND');
    const empty = workspace(undefined);
    const text = pigeon(['config', 'check', '--workspace', empty]);
    assert.strictEqual(text.status, 2);
    assert.strictEqual(text.stdout, '');
    assert.match(text.stderr, /No configuration found.*\(CONFIG_NOT_FOUND\)/);
    assert.strictEqual(json(['config', 'check', '--workspace', empty]).doc.error.code, 'CONFIG_NOT_FOUND');
  });
}

function validity() {
  check('a valid configuration: code 0', () => {
    const folder = workspace(server({ password: SENTINELS.password, passphrase: SENTINELS.passphrase, privateKey: SENTINELS.inlineKey }));
    const check = json(['config', 'check', '--workspace', folder]);
    assert.strictEqual(check.status, 0);
    assert.deepStrictEqual(check.doc.summary, { targets: 1, valid: 1, invalid: 0, problems: 0 });
    const text = pigeon(['config', 'check', '--workspace', folder]);
    assert.strictEqual(text.status, 0);
    assert.strictEqual(text.stderr, '');
    assert.match(text.stdout, /^\[ok\] \./m);
    const targets = json(['targets', '--workspace', folder]).doc;
    assert.deepStrictEqual(targets.targets[0].destination.chain, [{ host: 'web.example.test', port: 22, username: 'deploy' }]);
    assert.strictEqual(targets.targets[0].destination.remotePath, '/var/www');
    assert.match(targets.targets[0].destination.id, /^sha256:[0-9a-f]{64}$/);
  });

  check('invalid JSON: line and column, no content', () => {
    const folder = workspace(`{\n  "host": "${SENTINELS.password}",\n  oops\n}`);
    const result = json(['targets', '--workspace', folder]);
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.doc.error.code, 'CONFIG_INVALID_JSON');
    assert.match(result.doc.error.message, /is not valid JSON \(line 3, column 3\)\.$/);
  });

  check('invalid root and entries', () => {
    for (const text of ['null', '42', '"x"', '[]']) {
      const result = json(['targets', '--workspace', workspace(text)]);
      assert.strictEqual(result.status, 2, text);
      assert.strictEqual(result.doc.error.code, 'CONFIG_INVALID', text);
    }
    const folder = workspace([
      server(),
      null,
      'text',
      [server()],
      server({ hop: 'bastion' }),
      server({ hop: [server(), 'x'] }),
      server({ profiles: [] }),
      server({ profiles: { dev: 'x' } }),
      server({ profiles: { '': {} } }),
      server({ profiles: { dev: {} }, defaultProfile: 'prod' }),
      server({ context: 3 }),
      server({ profiles: { dev: { hop: 7 } } }),
      server({ profiles: { dev: {} }, defaultProfile: null }),
      server({ profiles: { dev: {} }, defaultProfile: '' }),
    ]);
    const doc = json(['config', 'check', '--workspace', folder]).doc;
    assert.strictEqual(doc.exitCode, 2);
    assert.deepStrictEqual(doc.problems.map(problem => [problem.entry, problem.code]), [
      [1, 'CONFIG_INVALID'], [2, 'CONFIG_INVALID'], [3, 'CONFIG_INVALID'], [4, 'CONFIG_INVALID'], [5, 'CONFIG_INVALID'],
      [6, 'CONFIG_INVALID'], [7, 'CONFIG_INVALID'], [8, 'CONFIG_INVALID'], [9, 'CONFIG_INVALID'], [10, 'CONFIG_INVALID'],
      [11, 'CONFIG_INVALID'], [12, 'CONFIG_INVALID'], [13, 'CONFIG_INVALID'],
    ]);
    // The valid entry is still checked, and the document says ok: false.
    assert.strictEqual(doc.targets.length, 1);
    assert.strictEqual(doc.targets[0].status, 'ok');
    assert.strictEqual(doc.ok, false);
  });

  check('a "__proto__" key is refused before any access', () => {
    const raw = `{"host":"h.example.test","username":"u","remotePath":"/","__proto__":{"hop":[{"host":"a","privateKeyPath":"${KEY}"},{"host":"b"}]}}`;
    const result = json(['targets', '--workspace', workspace(raw)]);
    assert.deepStrictEqual(result.doc.problems.map(problem => problem.code), ['CONFIG_INVALID']);
    assert.deepStrictEqual(result.watch.filter(entry => entry.kind === 'fs' && entry.path.startsWith(KEY)), []);
  });

  check('validation errors of a target', () => {
    const folder = workspace([{ username: 'u', remotePath: '/' }, server({ port: 'abc', password: { secret: SENTINELS.password } })]);
    const doc = json(['config', 'check', '--workspace', folder]).doc;
    assert.deepStrictEqual(doc.targets.map(t => t.error.code), ['CONFIG_INVALID', 'CONFIG_INVALID']);
    assert.match(doc.targets[0].error.message, /^Config validation fail: "host" is required/);
    assert.deepStrictEqual(doc.summary, { targets: 2, valid: 0, invalid: 2, problems: 0 });
  });

  check('a remote path that is not a string: fixed message', () => {
    const doc = json(['targets', '--workspace', workspace(server({ remotePath: Number(SENTINELS.remotePath) }))]).doc;
    assert.deepStrictEqual(doc.targets[0].error, { code: 'CONFIG_INVALID', message: 'The entry could not be resolved.' });
  });
}

function profilesAndContexts() {
  const config = [
    server({ name: 'Main', defaultProfile: 'dev', profiles: { dev: { remotePath: '/var/dev' }, prod: { host: 'prod.example.test' } } }),
    server({ context: 'sub', name: 'Sub' }),
    server({ context: 'other', profiles: { dev: { remotePath: '/srv/other' } } }),
  ];
  check('lists every profile without choosing one, and marks the default', () => {
    const folder = workspace(config, { 'sub/a': 'x', 'other/a': 'x' });
    const doc = json(['targets', '--workspace', folder]).doc;
    assert.strictEqual(doc.exitCode, 0);
    assert.deepStrictEqual(
      doc.targets.map(t => [t.entry, t.context, t.profile, t.isDefaultProfile]),
      [[0, '.', 'dev', true], [0, '.', 'prod', false], [1, 'sub', null, false], [2, 'other', 'dev', false]]
    );
    assert.strictEqual(target(doc, t => t.profile === 'prod').destination.chain[0].host, 'prod.example.test');
  });

  check('--profile and --context select; unknown ones are errors', () => {
    const folder = workspace(config, { 'sub/a': 'x', 'other/a': 'x' });
    const dev = json(['targets', '--workspace', folder, '--profile', 'dev']).doc;
    assert.deepStrictEqual(dev.targets.map(t => [t.entry, t.profile]), [[0, 'dev'], [2, 'dev']]);
    const sub = json(['targets', '--workspace', folder, '--context', 'sub']).doc;
    assert.deepStrictEqual(sub.targets.map(t => t.entry), [1]);
    const both = json(['targets', '--workspace', folder, '--context', '.', '--profile', 'prod']).doc;
    assert.deepStrictEqual(both.targets.map(t => [t.entry, t.profile]), [[0, 'prod']]);
    assert.strictEqual(json(['targets', '--workspace', folder, '--profile', 'nope']).doc.error.code, 'PROFILE_NOT_FOUND');
    assert.strictEqual(json(['targets', '--workspace', folder, '--context', 'sub', '--profile', 'dev']).doc.error.code, 'PROFILE_NOT_FOUND');
    assert.strictEqual(json(['targets', '--workspace', folder, '--context', 'nope']).doc.error.code, 'CONTEXT_NOT_FOUND');
    assert.strictEqual(json(['config', 'check', '--workspace', folder, '--profile', 'prod']).doc.summary.targets, 1);
  });

  check('--context and context folders compared by their real paths', () => {
    const folder = workspace([server({ context: 'sub' })], { 'sub/a': 'x' });
    const link = path.join(BASE, `link-to-ws${workspaceCount}`);
    fs.symlinkSync(folder, link);
    const doc = json(['targets', '--workspace', link, '--context', path.join(link, 'sub')]).doc;
    assert.strictEqual(doc.workspace, folder);
    assert.deepStrictEqual(doc.targets.map(t => [t.context, t.localPath]), [['sub', path.join(folder, 'sub')]]);
    const absolute = workspace([server({ context: path.join(link, 'x') })]);
    assert.strictEqual(json(['targets', '--workspace', absolute]).doc.problems[0].code, 'ACCESS_REFUSED');
  });
}

function portsAndHops() {
  check('equivalent ports give the same destination', () => {
    const hop = port => ({ host: 'inner.example.test', username: 'inner', port });
    const folder = workspace([
      server({ context: 'a', hop: hop('2222') }),
      server({ context: 'b', hop: hop(2222) }),
      server({ context: 'c', hop: hop('02222') }),
      server({ context: 'd', hop: hop('0x8AE') }),
      server({ context: 'e', hop: hop(0) }),
      server({ context: 'f', port: 0 }),
    ], { 'a/x': '', 'b/x': '', 'c/x': '', 'd/x': '', 'e/x': '', 'f/x': '' });
    const doc = json(['targets', '--workspace', folder]).doc;
    const [a, b, c, d, e, f] = doc.targets;
    assert.strictEqual(a.destination.id, b.destination.id);
    assert.strictEqual(a.destination.id, c.destination.id);
    assert.deepStrictEqual(a.destination.chain[1], { host: 'inner.example.test', port: 2222, username: 'inner' });
    assert.deepStrictEqual(d.error, { code: 'CONFIG_INVALID', message: 'Connection 2 of the config has an invalid "port".' });
    assert.strictEqual(e.error.code, 'CONFIG_INVALID');
    assert.strictEqual(f.destination.chain[0].port, 22);
  });

  check('one hop is supported; longer and nested chains are not', () => {
    const middle = { host: 'mid.example.test', username: 'mid', privateKeyPath: KEY, agent: AGENT_SOCKET };
    const last = { host: 'last.example.test', username: 'last' };
    const folder = workspace([
      server({ context: 'one', hop: last }),
      server({ context: 'two', hop: [middle, last] }),
      server({ context: 'nested', hop: [{ ...last, hop: [middle] }] }),
      server({ context: 'profile', hop: last, profiles: { long: { hop: [middle, last] }, none: { hop: null } } }),
      server({ context: 'ftp', protocol: 'ftp', hop: [middle, last] }),
      server({ context: 'empty', hop: {} }),
      server({ context: 'nohost', hop: [{}] }),
    ], ['one', 'two', 'nested', 'profile', 'ftp', 'empty', 'nohost'].reduce((files, name) => ({ ...files, [`${name}/x`]: '' }), {}));
    const result = json(['targets', '--workspace', folder], { env: { SSH_AUTH_SOCK: AGENT_SOCKET } });
    const doc = result.doc;
    const by = (context, profile = null) => target(doc, t => t.context === context && t.profile === profile);
    assert.deepStrictEqual(by('one').destination.chain.map(c => c.host), ['web.example.test', 'last.example.test']);
    for (const t of [by('two'), by('nested'), by('profile', 'long')]) {
      assert.strictEqual(t.error.code, 'HOP_CHAIN_UNSUPPORTED');
      assert.strictEqual(t.destination, undefined);
    }
    assert.strictEqual(by('profile', 'none').destination.chain.length, 1);
    assert.deepStrictEqual(by('ftp').destination.chain, [{ host: 'web.example.test', port: 21, username: 'deploy' }]);
    assert.strictEqual(by('empty').destination.chain.length, 1);
    assert.deepStrictEqual(by('nohost').error, { code: 'CONFIG_INVALID', message: 'Connection 2 of the configuration has no host.' });
    // The chains refused before the resolution never reach the key.
    const twoOnly = json(['targets', '--workspace', folder, '--context', 'two'], { env: { SSH_AUTH_SOCK: AGENT_SOCKET } });
    assert.deepStrictEqual(twoOnly.watch.filter(entry => entry.kind === 'fs' && entry.path.startsWith(KEY)), []);
  });

  check('the "remote" key is not supported', () => {
    const folder = workspace([server({ remote: 'box' }), server({ context: 'p', profiles: { dev: { remote: 'box' } } })], { 'p/x': '' });
    const doc = json(['targets', '--workspace', folder]).doc;
    assert.deepStrictEqual(doc.targets.map(t => t.error.code), ['REMOTE_UNSUPPORTED', 'REMOTE_UNSUPPORTED']);
    assert.strictEqual(doc.exitCode, 2);
  });
}

function policy() {
  check('private keys: in ~/.ssh only, never opened, path never shown', () => {
    const keyOutside = path.join(OUTSIDE, SENTINELS.keyFolder, 'key');
    const link = path.join(HOME, '.ssh', 'link-out');
    if (!fs.existsSync(link)) {
      fs.symlinkSync(keyOutside, link);
    }
    const folder = workspace(root => [
      server({ context: 'home', privateKeyPath: '~/.ssh/id_test', passphrase: SENTINELS.passphrase }),
      server({ context: 'outside', privateKeyPath: keyOutside }),
      server({ context: 'link', privateKeyPath: link }),
      server({ context: 'ws', privateKeyPath: path.join(root, SENTINELS.keyFolder, 'deploy') }),
      server({ context: 'hop', hop: { host: 'inner.example.test', username: 'u', localPrivateKeyPath: keyOutside } }),
      server({ context: 'remote', hop: { host: 'inner.example.test', username: 'u', privateKeyPath: '/home/u/.ssh/remote-key' } }),
    ], { 'home/x': '', 'outside/x': '', 'link/x': '', 'ws/x': '', 'hop/x': '', 'remote/x': '', [`${SENTINELS.keyFolder}/deploy`]: `${SENTINELS.keyContent}\n` });
    const result = json(['targets', '--workspace', folder]);
    const by = context => target(result.doc, t => t.context === context);
    assert.strictEqual(by('home').status, 'ok');
    assert.strictEqual(by('remote').status, 'ok');
    for (const context of ['outside', 'link', 'ws', 'hop']) {
      assert.deepStrictEqual(by(context).error, { code: 'ACCESS_REFUSED', message: 'The configuration names a private key outside ~/.ssh.' });
    }
    assert.ok(result.watch.some(entry => entry.kind === 'fs' && entry.path === KEY && /lstat/.test(entry.name)), 'the key is checked by lstat');
  });

  check('SSH config: ~/.ssh/config and the workspace only', () => {
    const fifo = (file) => spawnSync('mkfifo', [file]);
    const folder = workspace(root => [
      server({ context: 'default', host: 'alias-box', username: undefined }),
      server({ context: 'ws', sshConfigPath: path.join(root, 'conf/ssh'), host: 'box' }),
      server({ context: 'outside', sshConfigPath: path.join(OUTSIDE, 'ssh_config') }),
      server({ context: 'link', sshConfigPath: path.join(root, 'conf/link') }),
      server({ context: 'relative', sshConfigPath: './conf/ssh' }),
      server({ context: 'fifo', sshConfigPath: path.join(root, 'conf/fifo') }),
      server({ context: 'locked', sshConfigPath: path.join(root, 'conf/locked') }),
      server({ context: 'broken', sshConfigPath: path.join(root, 'conf/broken'), host: 'broken' }),
      server({ context: 'key', sshConfigPath: path.join(root, 'conf/key') }),
      server({ context: 'missing', sshConfigPath: path.join(root, 'conf/missing') }),
      server({ context: 'slash', sshConfigPath: `${path.join(root, 'conf/ssh')}/`, host: 'box' }),
      server({ context: 'dot', sshConfigPath: `${path.join(root, 'conf/ssh')}/.`, host: 'box' }),
    ], {
      'default/x': '', 'ws/x': '', 'outside/x': '', 'link/x': '', 'relative/x': '', 'fifo/x': '', 'locked/x': '',
      'broken/x': '', 'key/x': '', 'missing/x': '', 'slash/x': '', 'dot/x': '',
      'conf/ssh': 'Host box\n  HostName box.example.test\n  Port 2022\n',
      'conf/link': file => fs.symlinkSync(path.join(OUTSIDE, 'ssh_config'), file),
      'conf/fifo': file => fifo(file),
      'conf/locked': file => { write(file, 'Host x\n'); fs.chmodSync(file, 0o000); },
      'conf/broken': `Host broken\n  HostName "${SENTINELS.sshLine}\n`,
      'conf/key': `-----BEGIN RSA PRIVATE KEY-----\n${SENTINELS.keyContent}\n`,
    });
    const result = json(['targets', '--workspace', folder]);
    const by = context => target(result.doc, t => t.context === context);
    assert.deepStrictEqual(by('default').destination.chain, [{ host: 'real.example.test', port: 2200, username: 'alias-user' }]);
    assert.deepStrictEqual(by('ws').destination.chain, [{ host: 'box.example.test', port: 2022, username: 'deploy' }]);
    for (const context of ['outside', 'link', 'relative', 'fifo', 'locked', 'key']) {
      assert.strictEqual(by(context).error.code, 'ACCESS_REFUSED', context);
    }
    assert.match(by('relative').error.message, /relative path/);
    assert.match(by('fifo').error.message, /not a regular file/);
    assert.match(by('key').error.message, /holds a private key/);
    assert.deepStrictEqual(by('broken').error, { code: 'CONFIG_INVALID', message: 'The entry could not be resolved.' });
    assert.strictEqual(by('missing').status, 'ok');
    assert.deepStrictEqual(by('missing').warnings.map(w => w.code), ['SSH_CONFIG_MISSING']);
    // A file followed by a separator or by "." is not read, as the system
    // fails with ENOTDIR: the extension then uses an empty SSH config too.
    for (const context of ['slash', 'dot']) {
      assert.deepStrictEqual(by(context).destination.chain, [{ host: 'box', port: 22, username: 'deploy' }], context);
      assert.deepStrictEqual(by(context).warnings.map(w => w.code), ['SSH_CONFIG_MISSING'], context);
    }
  });

  check('links of the user: home folder, ~/.ssh, ~/.ssh/config, workspace', () => {
    // Homes made of links, outside the folder OUTSIDE: they are the choice of
    // the user, not of the configuration, and are followed.
    const homes = path.join(BASE, 'homes');
    const sshConfig = 'Host alias-box\n  HostName real.example.test\n  Port 2200\n  User alias-user\n';
    // ~/.ssh/config is a link to a dotfiles folder.
    write(path.join(homes, 'dotfiles-home', 'dotfiles', 'ssh_config'), sshConfig);
    fs.mkdirSync(path.join(homes, 'dotfiles-home', '.ssh'));
    fs.symlinkSync(path.join(homes, 'dotfiles-home', 'dotfiles', 'ssh_config'), path.join(homes, 'dotfiles-home', '.ssh', 'config'));
    // ~/.ssh is a link.
    write(path.join(homes, 'linked-ssh', 'keys', 'config'), sshConfig);
    write(path.join(homes, 'linked-ssh', 'keys', 'id_link'), '');
    fs.chmodSync(path.join(homes, 'linked-ssh', 'keys', 'id_link'), 0o000);
    fs.symlinkSync('keys', path.join(homes, 'linked-ssh', '.ssh'));
    // The home folder itself is reached through a link.
    fs.symlinkSync(path.join(homes, 'dotfiles-home'), path.join(homes, 'home-link'));

    const folder = workspace(root => [
      server({ context: 'alias', host: 'alias-box', username: undefined }),
      server({ context: 'key', privateKeyPath: '~/.ssh/id_link' }),
    ], { 'alias/x': '', 'key/x': '' });
    for (const home of ['dotfiles-home', 'linked-ssh', 'home-link']) {
      const doc = json(['targets', '--workspace', folder], { env: { HOME: path.join(homes, home), USERPROFILE: undefined } }).doc;
      const by = context => target(doc, t => t.context === context);
      assert.ok(by('alias').destination, `${home}: ${JSON.stringify(by('alias'))}`);
      assert.deepStrictEqual(by('alias').destination.chain, [{ host: 'real.example.test', port: 2200, username: 'alias-user' }], home);
      if (home === 'linked-ssh') {
        assert.strictEqual(by('key').status, 'ok', home);
      }
    }

    // A path of the configuration that goes through the workspace as the
    // user named it (a link) is followed too.
    const real = workspace(undefined, { 'sub/a': 'x', '.ignore-file': 'x\n' });
    const alias = path.join(BASE, `alias-of-ws${workspaceCount}`);
    fs.symlinkSync(real, alias);
    write(
      path.join(real, '.vscode', 'sftp.json'),
      JSON.stringify(server({ context: path.join(alias, 'sub'), ignoreFile: path.join(alias, '.ignore-file') }))
    );
    const viaAlias = json(['targets', '--workspace', alias]);
    assert.strictEqual(viaAlias.status, 0);
    assert.strictEqual(viaAlias.doc.targets[0].localPath, path.join(real, 'sub'));
    // Through its real path, the alias is not the workspace: refused.
    assert.strictEqual(json(['targets', '--workspace', real]).doc.problems[0].code, 'ACCESS_REFUSED');
    // From the current folder reached through the alias, as a shell keeps it
    // in $PWD; a $PWD that names another folder is ignored.
    const fromAlias = json(['targets'], { cwd: alias, env: { PWD: alias } });
    assert.strictEqual(fromAlias.status, 0, JSON.stringify(fromAlias.doc));
    assert.strictEqual(fromAlias.doc.targets[0].localPath, path.join(real, 'sub'));
    assert.strictEqual(json(['targets'], { cwd: alias, env: { PWD: BASE } }).doc.problems[0].code, 'ACCESS_REFUSED');
    assert.strictEqual(json(['targets'], { cwd: alias }).doc.problems[0].code, 'ACCESS_REFUSED');
  });

  check('ignore files: in the workspace only', () => {
    const folder = workspace([
      server({ context: 'ok', ignoreFile: 'ignore/ok' }),
      server({ context: 'outside', ignoreFile: path.join(OUTSIDE, 'ignore') }),
      server({ context: 'link', ignoreFile: 'ignore/link' }),
      server({ context: 'missing', ignoreFile: 'ignore/missing' }),
      server({ context: 'fifo', ignoreFile: 'ignore/fifo' }),
      server({ context: 'large', ignoreFile: 'ignore/large' }),
      server({ context: 'key', ignoreFile: 'ignore/key' }),
      server({ context: 'locked', ignoreFile: 'ignore/locked' }),
      // A backslash is a character of a name, not a separator.
      server({ context: 'back\\slash', ignoreFile: 'ignore/back\\slash' }),
      server({ context: 'to-back', ignoreFile: 'ignore/to-back' }),
    ], {
      'ok/x': '', 'outside/x': '', 'link/x': '', 'missing/x': '', 'fifo/x': '', 'large/x': '', 'key/x': '', 'locked/x': '',
      'ignore/ok': 'node_modules\n',
      'ignore/link': file => fs.symlinkSync(path.join(OUTSIDE, 'ignore'), file),
      'ignore/fifo': file => spawnSync('mkfifo', [file]),
      'ignore/large': 'x'.repeat(1024 * 1024 + 1),
      'ignore/key': `-----BEGIN OPENSSH PRIVATE KEY-----\n${SENTINELS.ignoreKey}\n`,
      'ignore/locked': file => { write(file, 'x\n'); fs.chmodSync(file, 0o000); },
      'ignore/back\\slash': 'node_modules\n',
      'ignore/to-back': file => fs.symlinkSync('back\\slash', file),
      'back\\slash/x': '',
    });
    const doc = json(['targets', '--workspace', folder]).doc;
    const by = context => target(doc, t => t.context === context);
    assert.strictEqual(by('ok').status, 'ok');
    if (path.sep === '/') {
      assert.strictEqual(by('back\\slash').status, 'ok', JSON.stringify(by('back\\slash')));
      assert.strictEqual(by('to-back').status, 'ok', JSON.stringify(by('to-back')));
    }
    for (const context of ['outside', 'link', 'missing', 'fifo', 'large', 'key', 'locked']) {
      assert.strictEqual(by(context).error.code, 'ACCESS_REFUSED', context);
    }
  });

  check('contexts: inside the workspace only, links followed', () => {
    const folder = workspace([
      server({ context: 'in' }),
      server({ context: OUTSIDE }),
      server({ context: '../outside' }),
      server({ context: 'out-link' }),
    ], { 'in/x': '', 'out-link': file => fs.symlinkSync(path.join(OUTSIDE, 'folder'), file) });
    const doc = json(['config', 'check', '--workspace', folder]).doc;
    assert.strictEqual(doc.targets.length, 1);
    assert.deepStrictEqual(doc.problems.map(p => [p.entry, p.code]), [[1, 'ACCESS_REFUSED'], [2, 'ACCESS_REFUSED'], [3, 'ACCESS_REFUSED']]);
    const absoluteInside = workspace(root => [server({ context: path.join(root, 'in') })], { 'in/x': '' });
    assert.strictEqual(json(['targets', '--workspace', absoluteInside]).status, 0);
  });

  check('the configuration file itself: links, FIFO, size', () => {
    const linkedVscode = workspace(undefined);
    fs.rmSync(path.join(linkedVscode, '.vscode'), { recursive: true });
    write(path.join(OUTSIDE, 'vscode', 'sftp.json'), JSON.stringify(server()));
    fs.symlinkSync(path.join(OUTSIDE, 'vscode'), path.join(linkedVscode, '.vscode'));
    const linkedFile = workspace(undefined);
    fs.symlinkSync(path.join(OUTSIDE, 'vscode', 'sftp.json'), path.join(linkedFile, '.vscode', 'sftp.json'));
    const fifoFile = workspace(undefined);
    spawnSync('mkfifo', [path.join(fifoFile, '.vscode', 'sftp.json')]);
    const large = workspace(' '.repeat(1024 * 1024 + 1));
    // .vscode linked to a missing folder outside, or to the parent folder.
    const danglingVscode = workspace(undefined);
    fs.rmSync(path.join(danglingVscode, '.vscode'), { recursive: true });
    fs.symlinkSync(path.join(OUTSIDE, 'missing-vscode'), path.join(danglingVscode, '.vscode'));
    const parentVscode = workspace(undefined);
    fs.rmSync(path.join(parentVscode, '.vscode'), { recursive: true });
    fs.symlinkSync('..', path.join(parentVscode, '.vscode'));
    for (const folder of [linkedVscode, linkedFile, fifoFile, large, danglingVscode, parentVscode]) {
      const result = json(['targets', '--workspace', folder]);
      assert.strictEqual(result.doc.error.code, 'CONFIG_UNREADABLE', folder);
      // Found while searching from the current folder too, and never looked
      // at through the link.
      assert.strictEqual(json(['targets'], { cwd: folder }).doc.error.code, 'CONFIG_UNREADABLE', folder);
    }
    // A dangling link in the workspace is no configuration.
    const danglingInside = workspace(undefined);
    fs.rmSync(path.join(danglingInside, '.vscode'), { recursive: true });
    fs.symlinkSync('missing', path.join(danglingInside, '.vscode'));
    assert.strictEqual(json(['targets'], { cwd: danglingInside }).doc.error.code, 'CONFIG_NOT_FOUND');
    const inside = workspace(undefined, { 'conf/real.json': JSON.stringify(server()) });
    fs.symlinkSync(path.join(inside, 'conf', 'real.json'), path.join(inside, '.vscode', 'sftp.json'));
    assert.strictEqual(json(['targets', '--workspace', inside]).status, 0);
  });

  check('agents and environment variables', () => {
    const folder = workspace([
      server({ context: 'sock', agent: '$SSH_AUTH_SOCK' }),
      server({ context: 'same', agent: AGENT_SOCKET }),
      server({ context: 'other', agent: path.join(BASE, SENTINELS.agentPath) }),
      server({ context: 'variable', agent: '$PIGEON_SECRET' }),
    ], { 'sock/x': '', 'same/x': '', 'other/x': '', 'variable/x': '' });
    const env = { SSH_AUTH_SOCK: AGENT_SOCKET, PIGEON_SECRET: SENTINELS.envValue };
    const doc = json(['targets', '--workspace', folder], { env }).doc;
    const by = context => target(doc, t => t.context === context);
    assert.strictEqual(by('sock').status, 'ok');
    assert.strictEqual(by('same').status, 'ok');
    assert.strictEqual(by('other').error.code, 'ACCESS_REFUSED');
    assert.strictEqual(by('variable').error.code, 'ACCESS_REFUSED');
    const unset = json(['targets', '--workspace', folder, '--context', 'sock']).doc;
    assert.strictEqual(unset.targets[0].status, 'error');
    const noAgent = json(['targets', '--workspace', folder, '--context', 'same']).doc;
    assert.strictEqual(noAgent.targets[0].error.code, 'ACCESS_REFUSED');
  });
}

function outputs_() {
  check('text output escapes terminal controls; JSON escapes them too', () => {
    const name = 'evil\u001b[31m\u202e\u2028name\u0085';
    const folder = workspace([server({ name })]);
    const text = pigeon(['targets', '--workspace', folder]);
    assert.ok(!/[\u001b\u202e\u2028\u0085]/.test(text.stdout));
    assert.match(text.stdout, /evil\\u\{001b\}\[31m\\u\{202e\}\\u\{2028\}name\\u\{0085\}/);
    const result = json(['targets', '--workspace', folder]);
    assert.ok(!/[\u001b\u202e\u2028\u0085]/.test(result.stdout));
    assert.strictEqual(result.doc.targets[0].name, name);
  });

  check('a partial failure in text mode: report on stdout, code 2', () => {
    const folder = workspace([server(), server({ context: 'x', remote: 'r' })], { 'x/a': '' });
    const text = pigeon(['targets', '--workspace', folder]);
    assert.strictEqual(text.status, 2);
    assert.strictEqual(text.stderr, '');
    assert.match(text.stdout, /\[error\] x\n  error REMOTE_UNSUPPORTED/);
  });

  if (DIRECT) {
    check('the command runs through its shebang', () => {
      const result = pigeon(['--version'], { direct: true });
      assert.strictEqual(result.status, 0);
      assert.strictEqual(result.stdout, `${VERSION}\n`);
    });
  }
}

function secrets() {
  check('no secret in any output', () => {
    const all = outputs.join('\n');
    Object.keys(SENTINELS).forEach(name => {
      assert.ok(!all.toLowerCase().includes(SENTINELS[name].toLowerCase()), `${name} found in an output`);
    });
    assert.ok(!all.includes('PRIVATE KEY'), 'a key header found in an output');
  });

  check('the configuration files are read (control of the trace)', () => {
    const config = file => file.endsWith(path.join('.vscode', 'sftp.json'));
    assert.ok([...opened].some(config), 'no sftp.json in the trace of watch.js');
    if (STRACE) {
      assert.ok([...openedBySystem].some(config), 'no sftp.json in the trace of strace');
      // The name with a backslash of "ignore files", decoded.
      assert.ok([...openedBySystem].some(file => file.endsWith(path.join('ignore', 'back\\slash'))), 'no ignore/back\\slash in the trace of strace');
    }
  });

  check('the preload blocks every function that resolves a name', () => {
    // Read without calling them: no query leaves the machine.
    const probe = `
      const dns = require('dns');
      const names = [];
      const missing = [];
      for (const [object, label] of [[dns, 'dns'], [dns.promises, 'dns.promises'], [new dns.Resolver(), 'Resolver'], [new dns.promises.Resolver(), 'promises.Resolver']]) {
        const own = new Set();
        for (let level = object; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
          Object.getOwnPropertyNames(level).forEach(name => own.add(name));
        }
        own.forEach(name => {
          if (/^(resolve|lookup|reverse)/.test(name) && typeof object[name] === 'function') {
            names.push(label + '.' + name);
            if (!object[name].blockedByQualification) missing.push(label + '.' + name);
          }
        });
      }
      process.stdout.write(JSON.stringify({ names, missing }));
    `;
    const child = spawnSync(process.execPath, ['-e', probe], { cwd: BASE, env: environment({}), encoding: 'utf8' });
    readLog(LOG);
    const { names, missing } = JSON.parse(child.stdout);
    assert.ok(['dns.lookup', 'dns.resolveSoa', 'dns.promises.resolvePtr', 'Resolver.resolveCaa'].every(name => names.includes(name)), names.join(' '));
    assert.deepStrictEqual(missing, []);
  });

  check('the strace decoder reads the escapes of C', () => {
    assert.strictEqual(decodeStrace('/a/back\\\\slash'), '/a/back\\slash');
    assert.strictEqual(decodeStrace('/a/\\"q\\"'), '/a/"q"');
    assert.strictEqual(decodeStrace('/a/\\303\\251t\\xc3\\xa9'), '/a/\u00e9t\u00e9');
    assert.strictEqual(decodeStrace('/a/\\n'), '/a/\n');
  });
}

// ---------------------------------------------------------------------------

setUpHome();
console.log(`# ${BIN}`);
console.log(`# Node.js ${process.version}, ${process.platform}${STRACE ? ', strace' : ''}`);
try {
  helpAndVersion();
  usageErrors();
  discovery();
  validity();
  profilesAndContexts();
  portsAndHops();
  policy();
  outputs_();
  secrets();
} finally {
  // Make the locked files removable.
  spawnSync('chmod', ['-R', 'u+rwX', BASE]);
  fs.rmSync(BASE, { recursive: true, force: true });
}

console.log(`# ${passed} passed, ${failures.length} failed, ${runs} runs`);
if (failures.length > 0) {
  process.exitCode = 1;
}
