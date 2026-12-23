// Qualification of the command line interface, as a black box, in plain
// Node.js: no Jest, no mock. Each case runs the command in a separate process,
// in a temporary folder, with a temporary HOME and a minimal environment, and
// with test/cli/watch.js preloaded to record network, process and file
// accesses.
//
//   node test/cli/qualification.js [--bin <file>] [--direct] [--strace]
//                                  [--ssh-servers <file>]
//
// --bin     the command to test: dist/cli.js by default, or the `pigeon` of an
//           installed package.
// --direct  also run the command through its shebang, with the Node.js of this
//           process first in PATH.
// --strace  Linux: also record the files opened and the connections made by
//           each process with strace, and check that no key and no sentinel
//           file is opened, and that no connection goes elsewhere than to the
//           test servers.
// --ssh-servers
//           the JSON file that test/cli/ssh-servers.js writes: the disposable
//           SSH servers of test/integration/docker-compose.yml (the sftp
//           service first, then the bastion), with the fingerprints and the
//           public keys of their hosts, and their test client keys. Adds the
//           cases of pigeon trust and pigeon doctor that connect; only these
//           addresses and the fake servers of test/cli/runner.js can be
//           reached, by IP address (no name is resolved). When `docker` can
//           reach the containers, also checks their SSH logs, processes and
//           trees (not under strace in a container).
//
// pigeon doctor runs through test/cli/runner.js: asynchronously, in a new
// session, with an open stdin that receives nothing, and with the times of
// its output and of its end.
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
const SSH_SERVERS = option('--ssh-servers') ? JSON.parse(fs.readFileSync(option('--ssh-servers'), 'utf8')) : [];
// A port where no server listens, for a connection that fails.
const CLOSED_PORT = '127.0.0.1:52299'; // DevSkim: ignore DS162092
// The fake servers of test/cli/runner.js: one that never answers, one that
// closes after its banner, and a proxy to the sftp service that never closes
// the side of the command.
const MUTE_PORT = 52297;
const BANNER_PORT = 52296;
const PROXY_PORT = 52295;
const FAKE_ADDRESSES = [MUTE_PORT, BANNER_PORT, PROXY_PORT].map(port => `127.0.0.1:${port}`); // DevSkim: ignore DS162092
const ALLOWED_ADDRESSES = SSH_SERVERS.map(server => `${server.host}:${server.port}`).concat(SSH_SERVERS.length > 0 ? [CLOSED_PORT, ...FAKE_ADDRESSES] : []);
const RUNNER = path.join(__dirname, 'runner.js');
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);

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
// The folder of the trust store of the runs: their environment has HOME and no
// XDG_CONFIG_HOME.
const STORE_FOLDER =
  process.platform === 'darwin'
    ? path.join(HOME, 'Library', 'Application Support', 'pigeon-sync')
    : path.join(HOME, '.config', 'pigeon-sync');
const STORE = path.join(STORE_FOLDER, 'known_hosts');
// The trust store at its real path (BASE may be reached through a link, as
// /var -> /private/var on macOS).
const REAL_STORE = path.join(fs.realpathSync.native(BASE), path.relative(BASE, STORE));
const POLICY = path.join(STORE_FOLDER, 'destinations.json');
const REAL_POLICY = path.join(path.dirname(REAL_STORE), 'destinations.json');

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
    PIGEON_WATCH_ALLOW: ALLOWED_ADDRESSES.join(','),
    UV_USE_IO_URING: '0',
    ...extra,
  };
  Object.keys(env).forEach(name => env[name] === undefined && delete env[name]);
  return env;
}

// Runs the command. Returns its output, and the records of watch.js.
// pigeon doctor and pigeon plan, or a run with `runner` options, go through
// test/cli/runner.js: `runner.servers` are its fake servers, `runner.signal`
// the signal to send ({ name, after: 'start' | 'connect', delay }).
// `expectSignal`: the run may end by this signal (pigeon trust on Ctrl-C).
function pigeon(argv, { cwd = BASE, env = {}, direct = false, runner, expectSignal } = {}) {
  runs += 1;
  let command = process.execPath;
  let commandArgs = [BIN, ...argv];
  if (direct) {
    command = BIN;
    commandArgs = argv;
  }
  if (STRACE) {
    commandArgs = ['-f', '-qq', '-e', 'trace=open,openat,openat2,connect,rename,renameat,renameat2', '-o', STRACE_LOG, command, ...commandArgs];
    command = 'strace';
  }
  let child;
  let times = null;
  if (runner || argv[0] === 'doctor' || argv[0] === 'plan') {
    const spec = { command, args: commandArgs, cwd, env: environment(env), timeout: 20000, ...(runner || {}) };
    const outer = spawnSync(process.execPath, [RUNNER, JSON.stringify(spec)], { cwd: BASE, encoding: 'utf8', timeout: spec.timeout + 10000 });
    if (outer.error || outer.status !== 0) {
      throw outer.error || new Error(`runner.js: ${outer.stderr}`);
    }
    child = JSON.parse(outer.stdout);
    if (child.error) {
      throw new Error(`runner.js: ${child.error}`);
    }
    assert.ok(!child.timedOut, `pigeon ${argv.join(' ')}: still running after ${spec.timeout} ms`);
    times = {
      lastOutputAt: child.lastOutputAt,
      signalAt: child.signalAt,
      exitAt: child.exitAt,
      proxyBytes: child.proxyBytes,
      actionAt: child.actionAt,
    };
  } else {
    child = spawnSync(command, commandArgs, {
      cwd,
      env: environment(env),
      encoding: 'utf8',
      timeout: 20000,
    });
    if (child.error) {
      throw child.error;
    }
  }
  const result = {
    argv,
    cwd,
    stdout: child.stdout,
    stderr: child.stderr,
    status: child.status,
    signal: child.signal,
    expectSignal,
    times,
    watch: readLog(LOG),
    syscalls: [],
    connects: [],
    renames: [],
  };
  if (STRACE) {
    const traced = readStrace();
    result.syscalls = traced.files;
    result.connects = traced.connects;
    result.renames = traced.renames;
  }
  outputs.push(result.stdout, result.stderr);
  checkEveryRun(result);
  return result;
}

function readStrace() {
  if (!fs.existsSync(STRACE_LOG)) {
    return { files: [], connects: [], renames: [] };
  }
  const files = [];
  const connects = [];
  const renames = [];
  fs.readFileSync(STRACE_LOG, 'utf8')
    .split('\n')
    .forEach(line => {
      const match = /open(?:at2?)?\((?:[^,]*, )?"((?:[^"\\]|\\.)*)"(?:, ([A-Z_|]+))?/.exec(line);
      if (match) {
        // A failed open is kept: a key in chmod 000 fails to open.
        files.push({ file: decodeStrace(match[1]), failed: /= -1 /.test(line), system: true, flags: match[2] || '' });
        return;
      }
      const renamed = /rename(?:at2?)?\((?:[^,"]*, )?"((?:[^"\\]|\\.)*)", (?:[^,"]*, )?"((?:[^"\\]|\\.)*)"/.exec(line);
      if (renamed) {
        renames.push({ from: decodeStrace(renamed[1]), to: decodeStrace(renamed[2]), failed: /= -1 /.test(line) });
        return;
      }
      if (/(^|\s)connect\(/.test(line)) {
        const inet = /sin_port=htons\(([0-9]+)\), sin_addr=inet_addr\("([^"]+)"\)/.exec(line);
        const inet6 = /sin6_port=htons\(([0-9]+)\).*inet_pton\(AF_INET6, "([^"]+)"/.exec(line);
        const found = inet || inet6;
        connects.push(found ? `${found[2]}:${found[1]}` : line.replace(/^[0-9]+\s+/, ''));
      }
    });
  fs.unlinkSync(STRACE_LOG);
  return { files, connects, renames };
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
// with their real paths; with `withKeys`, also their private keys (~ is the
// home folder of the runs). Read again for each run: a case may rewrite it.
function namedFiles(root, withKeys = false) {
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
    ['privateKeyPath', 'localPrivateKeyPath'].forEach(key => {
      if (withKeys && typeof item[key] === 'string') {
        add(item[key].startsWith('~/') ? path.join(HOME, item[key].slice(2)) : path.resolve(root, item[key]));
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
function allowedOpen(file, roots, withKeys = false) {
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
    isUnder(file, STORE_FOLDER) ||
    linkedHomeConfig ||
    roots.some(root => isUnder(root, BASE) && namedFiles(root, withKeys).has(file))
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
  if (!(result.expectSignal && result.signal === result.expectSignal)) {
    assert.strictEqual(result.signal, null, `${context}: killed by ${result.signal}`);
  }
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
  // Only pigeon trust, pigeon doctor and pigeon plan load ssh2, and only they
  // connect: once at most (the server behind a bastion is reached through the
  // bastion); pigeon trust to the first server, without --key or --remove.
  const isHelp = result.argv.includes('--help') || result.argv.includes('-h');
  const isTrust = result.argv[0] === 'trust' && !isHelp;
  const isDoctor = result.argv[0] === 'doctor' && !isHelp;
  const isPlan = result.argv[0] === 'plan' && !isHelp;
  // The commands that read the destination policy and connect to the
  // destinations that it allows.
  const isConnected = isDoctor || isPlan;
  if (!isTrust && !isConnected) {
    assert.deepStrictEqual(result.watch.filter(entry => entry.kind === 'ssh2'), [], `${context}: ssh2 loaded`);
  }
  // The only process: on macOS, `/bin/ls -lde --` for the access control list
  // of the trust store or of the destination policy, of their folder or of a
  // folder above it, and only for the commands that read them.
  result.watch
    .filter(entry => entry.kind === 'process')
    .forEach(entry => {
      const target = entry.args[2];
      assert.ok((isTrust || isConnected) && process.platform === 'darwin', `${context}: process ${entry.file} ${entry.args.join(' ')}`);
      const protectedFiles = isConnected ? [REAL_STORE, REAL_POLICY] : [REAL_STORE];
      assert.ok(
        protectedFiles.some(file => target === file || file.startsWith(target === '/' ? '/' : `${target}/`)),
        `${context}: access control list of ${target}`
      );
    });
  // Each attempt counts: two connections to the same server are two.
  const connections = result.watch.filter(entry => entry.kind === 'connect').map(entry => entry.address);
  const mayConnect =
    isConnected || (isTrust && !result.argv.includes('--key') && !result.argv.some(arg => arg.startsWith('--key=')) && !result.argv.includes('--remove'));
  assert.ok(connections.length <= (mayConnect ? 1 : 0), `${context}: connections to ${connections.join(', ')}`);
  result.connections = connections;
  // The system calls agree: one connect() at most, to an allowed address
  // (strace).
  assert.ok(result.connects.length <= (mayConnect ? 1 : 0), `${context}: connect() ${result.connects.join(', ')}`);
  result.connects.forEach(address => {
    assert.ok(mayConnect && ALLOWED_ADDRESSES.includes(address), `${context}: connect() to ${address}`);
  });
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
  // The trust store changes only by the rename of a new file, opened with
  // O_CREAT|O_EXCL|O_NOFOLLOW in its folder, under a lock opened the same way;
  // and only when the command reports a change (strace).
  if (STRACE) {
    const renames = result.renames.filter(entry => entry.to === STORE || entry.from === STORE);
    const changed = result.status === 0 && result.doc && ['added', 'replaced', 'removed'].includes(result.doc.status);
    const exclusive = file => {
      const open = result.syscalls.find(entry => entry.file === file && !entry.failed);
      return open !== undefined && ['O_CREAT', 'O_EXCL', 'O_NOFOLLOW'].every(flag => open.flags.split('|').includes(flag));
    };
    if (changed) {
      assert.strictEqual(renames.length, 1, `${context}: ${renames.length} rename(s) of the trust store`);
      const [{ from, to, failed }] = renames;
      assert.ok(to === STORE && !failed, `${context}: the trust store is not replaced by a rename`);
      assert.ok(path.dirname(from) === STORE_FOLDER && /^known_hosts\.[0-9]+\.[0-9a-f]+\.tmp$/.test(path.basename(from)), `${context}: renamed from ${from}`);
      assert.ok(exclusive(from), `${context}: the new file is not created with O_CREAT|O_EXCL|O_NOFOLLOW`);
      assert.ok(exclusive(`${STORE}.lock`), `${context}: the lock is not created with O_CREAT|O_EXCL|O_NOFOLLOW`);
    } else if (result.argv.includes('--json')) {
      assert.deepStrictEqual(renames, [], `${context}: the trust store is renamed without a change`);
    }
  }
  // No file of a key, of the outside folder or holding a sentinel is opened
  // or read, even in vain. Under the fixtures, only the files of the
  // workspaces, ~/.ssh/config and the log of watch.js are opened.
  const reads = result.watch
    .filter(entry => entry.kind === 'fs' && /open|readFile|createReadStream/.test(entry.name))
    .map(entry => ({ file: entry.path, failed: false, name: entry.name, flags: entry.flags }));
  // The code of the error of the run, in JSON or in text.
  const textCode = /\(([A-Z_]+)\)$/m.exec(result.stderr || '');
  const errorCode = result.doc && result.doc.error ? result.doc.error.code : textCode ? textCode[1] : undefined;
  const roots = runRoots(result.argv, result.cwd, errorCode);
  // A plan made: only the files of its uploads are opened, and only folders
  // under its local root are listed.
  const madePlan = isPlan && result.doc && result.doc.ok ? result.doc.plan : null;
  const plannedFiles = new Set(
    madePlan ? madePlan.operations.filter(op => op.action === 'upload' && op.type === 'file').map(op => path.join(madePlan.localRoot, op.path)) : []
  );
  const checkPlanned = (file, what) => {
    const real = realOrSelf(file);
    const stats = lstatOrNull(real);
    const folder = stats !== null && !(stats instanceof Error) && stats.isDirectory();
    assert.ok(
      folder ? isUnder(real, madePlan.localRoot) : plannedFiles.has(real),
      `${context}: ${what} ${file}, which is not ${folder ? 'under the local root' : 'a file'} of the plan`
    );
  };
  reads.concat(result.syscalls).forEach(({ file: name, failed, system, name: call, flags }) => {
    const file = path.resolve(result.cwd, name);
    // Node.js 26 looks for a package.json from the current folder up when it
    // starts, before any script.
    if (system && failed && NODE_MAJOR >= 26 && path.basename(file) === 'package.json' && isUnder(realOrSelf(result.cwd), path.dirname(file))) {
      return;
    }
    assert.ok(!file.startsWith(KEY), `${context}: opened the key ${file}`);
    assert.ok(!file.includes(SENTINELS.keyFolder), `${context}: opened ${file}`);
    assert.ok(!isUnder(file, OUTSIDE), `${context}: opened ${file}, outside the workspace`);
    // pigeon plan also reads its workspace: the folders that it lists, and
    // the files of its plan, read-only, without following a link and without
    // waiting on a FIFO. Never a file that a case marks as excluded.
    const planRead = isPlan && roots.some(root => isUnder(file, root)) && isPlanRead(file, call, flags, system);
    const named = allowedOpen(file, roots, isConnected);
    assert.ok(planRead || named, `${context}: opened ${file}, outside the allowed files`);
    if (planRead && !named && madePlan) {
      checkPlanned(file, 'opened');
    }
    assert.ok(!(isPlan && NEVER_OPENED_BY_PLAN.has(file)), `${context}: opened ${file}, which the ignore setting excludes`);
    assert.ok(file !== '/dev/tty', `${context}: opened /dev/tty`);
    if (!failed) {
      (system ? openedBySystem : opened).add(file);
    }
  });
  if (madePlan) {
    result.watch
      .filter(entry => entry.kind === 'fs' && /readdir|opendir/.test(entry.name))
      .map(entry => path.resolve(result.cwd, entry.path))
      .filter(folder => roots.some(root => isUnder(realOrSelf(folder), root)))
      .forEach(folder => checkPlanned(folder, 'listed'));
  }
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
  // Nothing written, created, removed or changed, except the trust store by
  // pigeon trust (checked above, under strace).
  if (!isTrust) {
    const writes = result.watch.filter(
      entry => entry.kind === 'fs-write' || (entry.kind === 'fs' && entry.flags !== undefined && isWriteFlags(entry.flags))
    );
    assert.deepStrictEqual(writes, [], `${context}: writes`);
    result.syscalls
      .filter(entry => !entry.failed && entry.file !== LOG && isWriteFlags(entry.flags.split('|').filter(Boolean).join('|') || 'r'))
      .forEach(entry => assert.fail(`${context}: opened ${entry.file} with ${entry.flags}`));
  }
  // The key itself is never given to realpath, stat or access.
  result.watch
    .filter(entry => entry.kind === 'fs' && entry.path.startsWith(KEY))
    .forEach(entry => {
      assert.ok(/^fs\.(lstat|readlink)/.test(entry.name), `${context}: ${entry.name} on the key`);
    });
}

// The files that no run of pigeon plan may open: excluded by the ignore
// setting of their workspace.
const NEVER_OPENED_BY_PLAN = new Set();

// An open of pigeon plan in its workspace: the listing of a folder, or the
// read of a file of the plan (O_RDONLY|O_NOFOLLOW|O_NONBLOCK).
function isPlanRead(file, call, flags, system) {
  if (system) {
    const list = flags.split('|');
    return !isWriteFlags(flags || 'r') && (list.includes('O_NOFOLLOW') || list.includes('O_DIRECTORY'));
  }
  if (call === 'fs.promises.open') {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    return flags === (O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  }
  if (/opendir/.test(call)) {
    const stats = lstatOrNull(file);
    return stats !== null && !(stats instanceof Error) && stats.isDirectory();
  }
  return false;
}

// Whether open flags, as fs takes them or as strace prints them, write.
function isWriteFlags(flags) {
  if (typeof flags === 'number') {
    const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
    return (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) !== 0;
  }
  if (/^[A-Z_|]+$/.test(flags)) {
    return flags.split('|').some(flag => ['O_WRONLY', 'O_RDWR', 'O_CREAT', 'O_TRUNC', 'O_APPEND'].includes(flag));
  }
  return /[wa+]/.test(flags);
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
    DOCTOR_SECRETS.forEach(value => assert.ok(!all.includes(value), 'a secret of the test servers found in an output'));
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

  check('the preload starts only /bin/ls -lde -- <absolute path>, on macOS, without a shell', () => {
    const probe = `
      const childProcess = require('child_process');
      const calls = {
        ls: () => childProcess.execFileSync('/bin/ls', ['-lde', '--', '/'], { stdio: 'ignore' }),
        shell: () => childProcess.execFileSync('/bin/ls', ['-lde', '--', '/'], { stdio: 'ignore', shell: true }),
        options: () => childProcess.execFileSync('/bin/ls', ['-l', '/'], { stdio: 'ignore' }),
        relative: () => childProcess.execFileSync('/bin/ls', ['-lde', '--', 'x'], { stdio: 'ignore' }),
        other: () => childProcess.execFileSync('/bin/echo', ['-lde', '--', '/'], { stdio: 'ignore' }),
        spawnSync: () => childProcess.spawnSync('/bin/ls', ['-lde', '--', '/']),
        execSync: () => childProcess.execSync('/bin/ls -lde -- /'),
      };
      const allowed = Object.keys(calls).filter(name => {
        try { calls[name](); return true; } catch (error) { return false; }
      });
      process.stdout.write(JSON.stringify(allowed));
    `;
    const child = spawnSync(process.execPath, ['-e', probe], { cwd: BASE, env: environment({}), encoding: 'utf8' });
    readLog(LOG);
    assert.deepStrictEqual(JSON.parse(child.stdout), process.platform === 'darwin' ? ['ls'] : []);
  });

  check('the strace decoder reads the escapes of C', () => {
    assert.strictEqual(decodeStrace('/a/back\\\\slash'), '/a/back\\slash');
    assert.strictEqual(decodeStrace('/a/\\"q\\"'), '/a/"q"');
    assert.strictEqual(decodeStrace('/a/\\303\\251t\\xc3\\xa9'), '/a/\u00e9t\u00e9');
    assert.strictEqual(decodeStrace('/a/\\n'), '/a/\n');
  });

  check('the strace reader finds the opens with their flags, the renames and the connections', () => {
    fs.writeFileSync(
      STRACE_LOG,
      [
        '12 openat(AT_FDCWD, "/s/known_hosts.12.ab.tmp", O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC, 0600) = 21',
        '12 openat(AT_FDCWD, "/s/x", O_RDONLY|O_CLOEXEC) = -1 ENOENT (No such file or directory)',
        '12 rename("/s/known_hosts.12.ab.tmp", "/s/known_hosts") = 0',
        '12 renameat2(AT_FDCWD, "/s/a", AT_FDCWD, "/s/b", 0) = -1 EXDEV (Invalid cross-device link)',
        '12 connect(22, {sa_family=AF_INET, sin_port=htons(52222), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 EINPROGRESS', // DevSkim: ignore DS162092
      ].join('\n')
    );
    const traced = readStrace();
    assert.deepStrictEqual(traced.files, [
      { file: '/s/known_hosts.12.ab.tmp', failed: false, system: true, flags: 'O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC' },
      { file: '/s/x', failed: true, system: true, flags: 'O_RDONLY|O_CLOEXEC' },
    ]);
    assert.deepStrictEqual(traced.renames, [
      { from: '/s/known_hosts.12.ab.tmp', to: '/s/known_hosts', failed: false },
      { from: '/s/a', to: '/s/b', failed: true },
    ]);
    assert.deepStrictEqual(traced.connects, ['127.0.0.1:52222']); // DevSkim: ignore DS162092
  });
}

// ---------------------------------------------------------------------------
// pigeon trust

const crypto = require('crypto');

function sshString(value) {
  const buffer = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(buffer.length);
  return Buffer.concat([length, buffer]);
}

// A public ed25519 host key, generated here, as `<type> <base64>`.
function newHostKey() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const blob = Buffer.concat([sshString('ssh-ed25519'), sshString(raw)]);
  return { line: `ssh-ed25519 ${blob.toString('base64')}`, base64: blob.toString('base64'), fingerprint: fingerprintOf(blob) };
}

function fingerprintOf(blob) {
  return 'SHA256:' + crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
}

function resetStore() {
  fs.rmSync(STORE_FOLDER, { recursive: true, force: true });
}

function storeContent() {
  return fs.existsSync(STORE) ? fs.readFileSync(STORE, 'utf8') : null;
}

function makeStore(content, { folderMode = 0o700, fileMode = 0o600 } = {}) {
  resetStore();
  fs.mkdirSync(STORE_FOLDER, { recursive: true });
  fs.chmodSync(STORE_FOLDER, folderMode);
  fs.writeFileSync(STORE, content);
  fs.chmodSync(STORE, fileMode);
}

function trustOffline() {
  const keyA = newHostKey();
  const keyB = newHostKey();
  const ws = workspace(server({ port: 2222, password: SENTINELS.password }));
  const chainWs = workspace(server({ hop: { host: '10.0.0.5', username: 'u' } }));
  const trust = (argv, folder = ws) => json(['trust', '--workspace', folder, ...argv]);

  check('trust: usage errors, before any file', () => {
    resetStore();
    for (const argv of [
      ['--hop', '3', '--fingerprint', keyA.fingerprint],
      [],
      ['--fingerprint', 'MD5:16:27:ac:a5:76:28:2d:36:63:1b:56:4d:eb:df:a6:48'], // DevSkim: ignore DS126858
      ['--remove', '--fingerprint', keyA.fingerprint],
      ['--hop', '2', '--fingerprint', keyA.fingerprint],
      ['--fingerprint', keyA.fingerprint, `--key=ssh-ed25519 ${SENTINELS.argument}`],
      ['--fingerprint', keyA.fingerprint, `--key=-----BEGIN OPENSSH PRIVATE KEY-----\n${SENTINELS.argument}`],
      ['--fingerprint', keyA.fingerprint, '--key-type', 'ssh-dss'],
    ]) {
      const result = trust(argv);
      assert.strictEqual(result.status, 64, argv.join(' '));
      assert.strictEqual(result.doc.error.code, 'USAGE');
    }
    for (const argv of [['targets', '--fingerprint', keyA.fingerprint], ['config', 'check', '--remove']]) {
      assert.strictEqual(json(argv.concat('--workspace', ws)).status, 64);
    }
    assert.strictEqual(fs.existsSync(STORE_FOLDER), false);
  });

  check('trust --key: added, then already trusted, without any connection; modes 700 and 600', () => {
    resetStore();
    const added = trust(['--fingerprint', keyA.fingerprint, '--key', keyA.line]);
    assert.strictEqual(added.status, 0);
    assert.strictEqual(added.doc.status, 'added');
    assert.deepStrictEqual(added.doc.endpoint, { host: 'web.example.test', port: 2222, hop: 1, name: '[web.example.test]:2222' });
    assert.deepStrictEqual(added.doc.key, { type: 'ssh-ed25519', fingerprint: keyA.fingerprint });
    assert.strictEqual(added.doc.store, STORE);
    assert.strictEqual(storeContent(), `[web.example.test]:2222 ${keyA.line}\n`);
    assert.strictEqual(fs.statSync(STORE).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(STORE_FOLDER).mode & 0o777, 0o700);
    assert.deepStrictEqual(fs.readdirSync(STORE_FOLDER), ['known_hosts']);
    if (process.platform === 'darwin') {
      // The access control lists of the folder of the store and of the
      // folders above it are checked.
      const listed = added.watch.filter(entry => entry.kind === 'process').map(entry => entry.args[2]);
      assert.ok(listed.includes(path.dirname(REAL_STORE)), `access control lists checked: ${listed.join(', ')}`);
      assert.ok(listed.includes('/'), `access control lists checked: ${listed.join(', ')}`);
    }
    assert.strictEqual(trust(['--fingerprint', keyA.fingerprint, '--key', keyA.line]).doc.status, 'already-trusted');
  });

  check('trust --key: a host with ASCII capitals is named in lower case', () => {
    resetStore();
    const upper = workspace(server({ host: 'Web.Example.TEST', port: 2222 }));
    const added = trust(['--fingerprint', keyA.fingerprint, '--key', keyA.line], upper);
    assert.strictEqual(added.status, 0);
    assert.strictEqual(added.doc.status, 'added');
    assert.deepStrictEqual(added.doc.endpoint, { host: 'Web.Example.TEST', port: 2222, hop: 1, name: '[web.example.test]:2222' });
    assert.deepStrictEqual(added.connections, []);
    assert.strictEqual(storeContent(), `[web.example.test]:2222 ${keyA.line}\n`);
    // The same server, named in lower case, finds the key.
    assert.strictEqual(trust(['--fingerprint', keyA.fingerprint, '--key', keyA.line]).doc.status, 'already-trusted');
    resetStore();
  });

  check('trust --key with another fingerprint: refused (3), nothing written', () => {
    resetStore();
    const result = trust(['--fingerprint', keyB.fingerprint, '--key', keyA.line]);
    assert.strictEqual(result.status, 3);
    assert.strictEqual(result.doc.error.code, 'FINGERPRINT_MISMATCH');
    assert.deepStrictEqual(result.doc.error.details.presented, { type: 'ssh-ed25519', fingerprint: keyA.fingerprint });
    assert.strictEqual(fs.existsSync(STORE_FOLDER), false);
  });

  check('trust: a changed key is refused without --replace; --replace; --remove', () => {
    resetStore();
    trust(['--fingerprint', keyA.fingerprint, '--key', keyA.line]);
    const before = storeContent();
    const mtime = fs.statSync(STORE).mtimeMs;
    const changed = trust(['--fingerprint', keyB.fingerprint, '--key', keyB.line]);
    assert.strictEqual(changed.status, 3);
    assert.strictEqual(changed.doc.error.code, 'HOST_KEY_CHANGED');
    assert.strictEqual(storeContent(), before);
    assert.strictEqual(fs.statSync(STORE).mtimeMs, mtime);
    const replaced = trust(['--fingerprint', keyB.fingerprint, '--key', keyB.line, '--replace']);
    assert.strictEqual(replaced.doc.status, 'replaced');
    assert.strictEqual(storeContent(), `[web.example.test]:2222 ${keyB.line}\n`);
    const removed = trust(['--remove']);
    assert.strictEqual(removed.doc.status, 'removed');
    assert.strictEqual(removed.doc.removed, 1);
    assert.strictEqual(storeContent(), '');
    assert.strictEqual(trust(['--remove']).doc.status, 'not-trusted');
  });

  check('trust --hop 2 --key: the second server, named as forwardOut reaches it', () => {
    resetStore();
    const result = trust(['--hop', '2', '--fingerprint', keyA.fingerprint, '--key', keyA.line], chainWs);
    assert.strictEqual(result.status, 0);
    assert.deepStrictEqual(result.doc.endpoint, { host: '10.0.0.5', port: 22, hop: 2, name: '10.0.0.5' });
    assert.strictEqual(storeContent(), `10.0.0.5 ${keyA.line}\n`);
    assert.strictEqual(trust(['--hop', '2', '--fingerprint', keyA.fingerprint, '--key', keyA.line]).doc.error.code, 'HOP_NOT_FOUND');
  });

  check('trust: targets refused before any connection', () => {
    resetStore();
    const cases = [
      [workspace([server(), server({ host: 'other.example.test', context: 'sub' })]), 'TARGET_AMBIGUOUS', 2],
      [workspace(server({ protocol: 'ftp' })), 'TRUST_NOT_SSH', 2],
      [workspace(server({ remote: 'x' })), 'REMOTE_UNSUPPORTED', 2],
      [workspace(server({ hop: [{ host: 'a.example.test', username: 'u' }, { host: 'b.example.test', username: 'u' }] })), 'HOP_CHAIN_UNSUPPORTED', 2],
      [workspace(server({ profiles: { a: {}, b: {} } })), 'TARGET_AMBIGUOUS', 2],
      // The Kelvin sign (U+212A) is not ASCII, although its lower case is 'k'.
      [workspace(server({ host: '\u212A.example.test' })), 'TRUST_ENDPOINT_UNSUPPORTED', 2],
    ];
    for (const [folder, code, status] of cases) {
      const result = trust(['--fingerprint', keyA.fingerprint], folder);
      assert.strictEqual(result.status, status, code);
      assert.strictEqual(result.doc.error.code, code);
      assert.deepStrictEqual(result.connections, []);
    }
    assert.strictEqual(fs.existsSync(STORE_FOLDER), false);
  });

  check('trust --hop 2 --key: a second server named with the Kelvin sign is refused, nothing written', () => {
    resetStore();
    const kelvinChain = workspace(server({ hop: { host: '\u212A.example.test', username: 'u' } }));
    const result = trust(['--hop', '2', '--fingerprint', keyA.fingerprint, '--key', keyA.line], kelvinChain);
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.doc.error.code, 'TRUST_ENDPOINT_UNSUPPORTED');
    assert.deepStrictEqual(result.connections, []);
    assert.strictEqual(storeContent(), null);
  });

  check('trust: a trust store that cannot be used is refused (3) before any connection', () => {
    const valid = `[web.example.test]:2222 ${keyA.line}\n`;
    const cases = [
      () => makeStore('not a known_hosts line\n'),
      () => makeStore(`|1|abc=|def= ${keyA.line}\n`),
      () => makeStore(`@revoked web.example.test ${keyA.line}\n`),
      // A name with the Kelvin sign (U+212A) is not the one of web.example.test
      // in lower case: the line is invalid, so is the store.
      () => makeStore(`[web.example.test]:2222 ${keyA.line}\n[\u212A.example.test]:2222 ${keyB.line}\n`),
      () => makeStore(valid, { fileMode: 0o644 }),
      () => makeStore(valid, { folderMode: 0o755 }),
      () => {
        makeStore(valid);
        fs.renameSync(STORE, `${STORE}.real`);
        fs.symlinkSync(`${STORE}.real`, STORE);
      },
      () => {
        resetStore();
        const real = path.join(BASE, 'store-elsewhere');
        fs.rmSync(real, { recursive: true, force: true });
        fs.mkdirSync(real, { mode: 0o700 });
        fs.chmodSync(real, 0o700);
        fs.writeFileSync(path.join(real, 'known_hosts'), valid, { mode: 0o600 });
        fs.mkdirSync(path.dirname(STORE_FOLDER), { recursive: true });
        fs.symlinkSync(real, STORE_FOLDER);
      },
      () => makeStore(valid, { fileMode: 0o000 }),
    ];
    if (process.platform === 'darwin') {
      // A store in 600 that other users can still change, through its access
      // control list.
      cases.push(() => {
        makeStore(valid);
        spawnSync('/bin/chmod', ['+a', 'everyone allow write', STORE]);
      });
    }
    cases.forEach((prepare, index) => {
      prepare();
      const before = fs.existsSync(STORE) ? fs.lstatSync(STORE).mtimeMs : null;
      const result = trust(['--fingerprint', keyA.fingerprint]);
      assert.strictEqual(result.status, 3, `case ${index}`);
      assert.strictEqual(result.doc.error.code, 'TRUST_STORE_INVALID', `case ${index}`);
      assert.deepStrictEqual(result.connections, [], `case ${index}`);
      assert.ok(!result.doc.error.message.includes(keyA.base64), `case ${index}: the message quotes the store`);
      if (before !== null) {
        assert.strictEqual(fs.lstatSync(STORE).mtimeMs, before, `case ${index}: written`);
      }
      spawnSync('chmod', ['-R', 'u+rwX', path.dirname(STORE_FOLDER)]);
    });
    resetStore();
  });

  check('trust: a locked trust store is refused (3), the lock kept', () => {
    makeStore('');
    fs.writeFileSync(path.join(STORE_FOLDER, 'known_hosts.lock'), '');
    const result = trust(['--fingerprint', keyA.fingerprint, '--key', keyA.line]);
    assert.strictEqual(result.status, 3);
    assert.strictEqual(result.doc.error.code, 'TRUST_STORE_LOCKED');
    assert.strictEqual(storeContent(), '');
    assert.ok(fs.existsSync(path.join(STORE_FOLDER, 'known_hosts.lock')));
    resetStore();
  });

  check('trust: text output, errors on stderr', () => {
    resetStore();
    const ok = pigeon(['trust', '--workspace', ws, '--fingerprint', keyA.fingerprint, '--key', keyA.line]);
    assert.strictEqual(ok.status, 0);
    assert.match(ok.stdout, /is now trusted/);
    assert.strictEqual(ok.stderr, '');
    const refused = pigeon(['trust', '--workspace', ws, '--fingerprint', keyA.fingerprint, '--key', keyB.line]);
    assert.strictEqual(refused.status, 3);
    assert.strictEqual(refused.stdout, '');
    assert.match(refused.stderr, /\(FINGERPRINT_MISMATCH\)\n$/);
    const help = pigeon(['trust', '--help']);
    assert.strictEqual(help.status, 0);
    assert.match(help.stdout, /--fingerprint/);
    resetStore();
  });
}

function trustNetwork() {
  if (SSH_SERVERS.length === 0) {
    console.log('# pigeon trust: no --ssh-servers, the cases that connect are skipped');
    return;
  }
  const [first] = SSH_SERVERS;
  const address = `${first.host}:${first.port}`;
  const ws = workspace({ protocol: 'sftp', host: first.host, port: first.port, username: 'tester', password: SENTINELS.password, remotePath: '/upload' });
  const closed = workspace({ protocol: 'sftp', host: CLOSED_PORT.split(':')[0], port: Number(CLOSED_PORT.split(':')[1]), username: 'tester', remotePath: '/upload' });
  const trust = (argv, folder = ws) => json(['trust', '--workspace', folder, ...argv]);
  const other = newHostKey();

  check('trust (network): another fingerprint is refused (3), nothing written', () => {
    resetStore();
    const result = trust(['--fingerprint', other.fingerprint]);
    assert.strictEqual(result.status, 3);
    assert.strictEqual(result.doc.error.code, 'FINGERPRINT_MISMATCH');
    assert.deepStrictEqual(result.doc.error.details.presented, { type: 'ssh-ed25519', fingerprint: first.ed25519 });
    assert.deepStrictEqual(result.connections, [address]);
    assert.strictEqual(fs.existsSync(STORE_FOLDER), false);
  });

  check('trust (network): the right fingerprint is added, then already trusted', () => {
    resetStore();
    const added = trust(['--fingerprint', first.ed25519]);
    assert.strictEqual(added.status, 0, added.stdout);
    assert.strictEqual(added.doc.status, 'added');
    assert.deepStrictEqual(added.connections, [address]);
    assert.ok(storeContent().startsWith(`[${first.host}]:${first.port} ssh-ed25519 `));
    assert.strictEqual(trust(['--fingerprint', first.ed25519]).doc.status, 'already-trusted');
  });

  check('trust (network): --key-type chooses the key of another type', () => {
    if (!first.rsa) {
      return;
    }
    const mismatch = trust(['--fingerprint', first.ed25519, '--key-type', 'ssh-rsa']);
    assert.strictEqual(mismatch.status, 3);
    assert.strictEqual(mismatch.doc.error.details.presented.type, 'ssh-rsa');
    const rsa = trust(['--fingerprint', first.rsa, '--key-type', 'ssh-rsa']);
    assert.strictEqual(rsa.doc.status, 'added');
    assert.strictEqual(storeContent().trim().split('\n').length, 2);
  });

  check('trust (network): a server whose trusted key changed is refused without --replace', () => {
    resetStore();
    trust(['--fingerprint', other.fingerprint, '--key', other.line]);
    const before = storeContent();
    const changed = trust(['--fingerprint', first.ed25519]);
    assert.strictEqual(changed.status, 3);
    assert.strictEqual(changed.doc.error.code, 'HOST_KEY_CHANGED');
    assert.strictEqual(storeContent(), before);
    assert.strictEqual(trust(['--fingerprint', first.ed25519, '--replace']).doc.status, 'replaced');
    resetStore();
  });

  check('trust (network): a missing store under a folder that other users can change: refused (3), no connection', () => {
    resetStore();
    const config = path.dirname(STORE_FOLDER);
    fs.mkdirSync(config, { recursive: true });
    const mode = fs.statSync(config).mode & 0o7777;
    fs.chmodSync(config, 0o777);
    try {
      const result = trust(['--fingerprint', first.ed25519]);
      assert.strictEqual(result.status, 3);
      assert.strictEqual(result.doc.error.code, 'TRUST_STORE_INVALID');
      assert.deepStrictEqual(result.connections, []);
      assert.deepStrictEqual(result.connects, []);
      assert.strictEqual(fs.existsSync(STORE_FOLDER), false);
    } finally {
      fs.chmodSync(config, mode);
    }
  });

  check('trust (network): a closed port is a network error (3)', () => {
    resetStore();
    const result = trust(['--fingerprint', first.ed25519], closed);
    assert.strictEqual(result.status, 3);
    assert.strictEqual(result.doc.error.code, 'NETWORK_ERROR');
    assert.deepStrictEqual(result.connections, [CLOSED_PORT]);
    assert.strictEqual(fs.existsSync(STORE_FOLDER), false);
  });
}

// ---------------------------------------------------------------------------
// pigeon doctor

// Other values that no output may hold: the passwords and passphrases of the
// test servers, and the test keys.
const DOCTOR_SECRETS = [];
const DOCTOR_HOST = 'doctor.example.test';
const SSH_FOLDER = path.join(HOME, '.ssh');

const lineFingerprint = line => fingerprintOf(Buffer.from(line.split(' ')[1], 'base64'));
const doctorStatuses = doc => doc.checks.map(item => `${item.check} ${item.status}${item.code ? ` ${item.code}` : ''}`);

function doctor(ws, options) {
  return json(['doctor', '--workspace', ws], options);
}

function destinationIdOf(ws) {
  const result = json(['targets', '--workspace', ws]);
  assert.strictEqual(result.status, 0, result.stdout);
  return result.doc.targets[0].destination.id;
}

function writePolicy(text, { fileMode = 0o600, folderMode = 0o700 } = {}) {
  fs.mkdirSync(STORE_FOLDER, { recursive: true });
  fs.chmodSync(STORE_FOLDER, folderMode);
  fs.rmSync(POLICY, { force: true });
  fs.writeFileSync(POLICY, text);
  fs.chmodSync(POLICY, fileMode);
}

// A policy that allows reading these workspaces only.
function allowOnly(...folders) {
  writePolicy(JSON.stringify({ version: 1, destinations: folders.map(folder => ({ id: destinationIdOf(folder), allow: ['read'] })) }));
}

// Trusts a host key without any connection (--key).
function trustLine(ws, line, hop = 1) {
  const result = json(['trust', '--workspace', ws, '--hop', String(hop), '--fingerprint', lineFingerprint(line), '--key', line]);
  assert.strictEqual(result.status, 0, result.stdout);
}

function writeKey(name, content, mode = 0o600) {
  const file = path.join(SSH_FOLDER, name);
  write(file, content);
  fs.chmodSync(SSH_FOLDER, 0o700);
  fs.chmodSync(file, mode);
  return file;
}

// The run stopped at `check` with `code` and `exitCode`; the checks before
// passed and the ones after were skipped.
function failedAt(result, check, code, exitCode) {
  assert.strictEqual(result.status, exitCode, result.stdout);
  assert.strictEqual(result.doc.error.code, code, result.stdout);
  const names = result.doc.checks.map(item => item.check);
  const index = names.indexOf(check);
  result.doc.checks.forEach((item, position) => {
    const expected = position < index ? 'ok' : position === index ? 'failed' : 'skipped';
    assert.strictEqual(item.status, expected, `${item.check}: ${item.status}, ${expected} expected (${result.stdout})`);
  });
  assert.strictEqual(result.doc.checks[index].code, code);
}

const opensOf = (result, file) =>
  result.watch.filter(entry => entry.kind === 'fs' && /open|readFile|createReadStream/.test(entry.name) && entry.path === file);
const touches = (result, file) => result.watch.filter(entry => entry.kind === 'fs' && entry.path === file);
const loadsSsh2 = result => result.watch.some(entry => entry.kind === 'ssh2');

function doctorOffline() {
  const base = { protocol: 'sftp', host: DOCTOR_HOST, port: 2222, username: 'tester', remotePath: '/upload', connectTimeout: 5000 };
  const ws = workspace({ ...base, password: SENTINELS.password });
  const hostKey = newHostKey();
  const hopKey = newHostKey();

  // Client keys made here: RSA in PEM, which ssh2 reads, one of them
  // encrypted with the passphrase sentinel.
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const plainKey = writeKey('doctor_rsa', privateKey.export({ type: 'pkcs1', format: 'pem' }));
  const encryptedKey = writeKey(
    'doctor_rsa_encrypted',
    privateKey.export({ type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase: SENTINELS.passphrase })
  );
  const publicKeyFile = writeKey('doctor_rsa.pub', `${hostKey.line}\n`);
  const textFile = writeKey('doctor_text', `${SENTINELS.keyContent}\n`);
  const outsideKey = path.join(BASE, 'keys', 'doctor_rsa');
  write(outsideKey, privateKey.export({ type: 'pkcs1', format: 'pem' }));
  fs.chmodSync(outsideKey, 0o600);
  const linkedKey = path.join(SSH_FOLDER, 'doctor_link');
  fs.symlinkSync(outsideKey, linkedKey);

  check('doctor: without a policy, an empty one or another id: refused (5), no trust store read, no ssh2, no connection', () => {
    resetStore();
    trustLine(ws, hostKey.line);
    const other = workspace({ ...base, host: 'other.example.test', password: SENTINELS.password });
    const policies = [
      null,
      JSON.stringify({ version: 1, destinations: [] }),
      JSON.stringify({ version: 1, destinations: [{ id: destinationIdOf(other), allow: ['read'] }] }),
    ];
    policies.forEach(text => {
      if (text === null) {
        fs.rmSync(POLICY, { force: true });
      } else {
        writePolicy(text);
      }
      const result = doctor(ws);
      failedAt(result, 'policy', 'DESTINATION_NOT_ALLOWED', 5);
      assert.deepStrictEqual(result.doc.policy, { file: POLICY, allowed: false });
      assert.strictEqual(loadsSsh2(result), false);
      assert.deepStrictEqual(touches(result, STORE), []);
      assert.deepStrictEqual(result.connections, []);
    });
  });

  check('doctor: an invalid policy is refused (5) without any of its values', () => {
    resetStore();
    trustLine(ws, hostKey.line);
    const id = destinationIdOf(ws);
    const valid = JSON.stringify({ version: 1, destinations: [{ id, allow: ['read'], comment: SENTINELS.argument }] });
    const cases = [
      ['not JSON', () => writePolicy(`${SENTINELS.argument} {`)],
      ['unknown access', () => writePolicy(JSON.stringify({ version: 1, destinations: [{ id, allow: ['write'] }] }))],
      ['repeated key', () => writePolicy(`{"version": 1, "version": 1, "destinations": [{"id": "${id}", "allow": ["read"]}]}`)],
      ['file writable by others', () => writePolicy(valid, { fileMode: 0o666 })],
      ['folder writable by others', () => writePolicy(valid, { folderMode: 0o777 })],
      ['link', () => {
        const target = path.join(BASE, 'policy-target.json');
        write(target, valid);
        fs.chmodSync(target, 0o600);
        writePolicy(valid);
        fs.rmSync(POLICY);
        fs.symlinkSync(target, POLICY);
      }],
      ['too large', () => writePolicy(`${valid}${' '.repeat(1024 * 1024)}`)],
      ['not UTF-8', () => writePolicy(Buffer.concat([Buffer.from(valid.slice(0, -2)), Buffer.from([0xff, 0xfe]), Buffer.from(']}')]))],
    ];
    cases.forEach(([name, make]) => {
      make();
      const result = doctor(ws);
      try {
        failedAt(result, 'policy', 'POLICY_INVALID', 5);
        assert.ok(!result.stdout.includes(SENTINELS.argument), 'a value of the policy in the output');
        assert.strictEqual(loadsSsh2(result), false);
        assert.deepStrictEqual(result.connections, []);
      } catch (error) {
        error.message = `${name}: ${error.message}`;
        throw error;
      } finally {
        fs.chmodSync(STORE_FOLDER, 0o700);
        fs.rmSync(POLICY, { force: true });
      }
    });
  });

  check('doctor: a policy inside the workspace (HOME = workspace) is refused (5) and not read', () => {
    const home = workspace({ ...base, password: SENTINELS.password });
    const result = doctor(home, { env: { HOME: home, USERPROFILE: home } });
    failedAt(result, 'policy', 'POLICY_INSIDE_WORKSPACE', 5);
    assert.ok(isUnder(result.doc.policy.file, home));
    assert.deepStrictEqual(touches(result, result.doc.policy.file), []);
    assert.strictEqual(loadsSsh2(result), false);
  });

  check('doctor: FTP and a chain of three connections are refused (2) before the policy', () => {
    const ftp = doctor(workspace({ ...base, protocol: 'ftp', port: 21, password: SENTINELS.password }));
    failedAt(ftp, 'protocol', 'PROTOCOL_UNSUPPORTED', 2);
    const chain = doctor(workspace({ ...base, password: SENTINELS.password, hop: [{ host: 'a.example.test' }, { host: 'b.example.test' }] }));
    failedAt(chain, 'protocol', 'HOP_CHAIN_UNSUPPORTED', 2);
    [ftp, chain].forEach(result => {
      assert.strictEqual(result.doc.policy.allowed, null);
      assert.strictEqual(loadsSsh2(result), false);
      assert.deepStrictEqual(result.connections, []);
    });
  });

  check('doctor: options that change the user, the agent or the timeouts are refused (2) before the policy', () => {
    const refused = [
      { authHandler: [{ type: 'agent', username: 'root', agent: '/tmp/agent' }] },
      { authHandler: ['password'] },
      { user: 'root' },
      { agentForward: true },
      { readyTimeout: 1000 },
      { connectTimeout: 0 },
      { hop: { host: '10.0.0.5', username: 'tester', password: SENTINELS.password, tryKeyboard: true } },
    ];
    refused.forEach(extra => {
      const result = doctor(workspace({ ...base, password: SENTINELS.password, ...extra }));
      failedAt(result, 'protocol', 'CONFIG_UNSUPPORTED', 2);
      assert.strictEqual(loadsSsh2(result), false);
      assert.deepStrictEqual(result.connections, []);
    });
  });

  check('doctor: without a trusted host key, for the server or for the one behind the bastion: refused (3), no connection', () => {
    resetStore();
    allowOnly(ws);
    const unknown = doctor(ws);
    failedAt(unknown, 'hostKeys', 'HOST_KEY_UNKNOWN', 3);
    assert.deepStrictEqual(unknown.doc.error.details, { server: `[${DOCTOR_HOST}]:2222` });
    assert.deepStrictEqual(unknown.connections, []);
    const chain = workspace({ ...base, password: SENTINELS.password, hop: { host: '10.0.0.5', username: 'tester', password: SENTINELS.password } });
    trustLine(chain, hostKey.line);
    allowOnly(chain);
    const behind = doctor(chain);
    failedAt(behind, 'hostKeys', 'HOST_KEY_UNKNOWN', 3);
    assert.deepStrictEqual(behind.doc.error.details, { server: '10.0.0.5' });
    assert.deepStrictEqual(behind.connections, []);
  });

  check('doctor: credentials that need a prompt are refused (3) without any connection or read of stdin', () => {
    resetStore();
    const cases = [
      {},
      { privateKey: `-----BEGIN RSA PRIVATE KEY-----\n${SENTINELS.inlineKey}\n-----END RSA PRIVATE KEY-----\n` },
      { privateKeyPath: plainKey, passphrase: true },
      { privateKeyPath: encryptedKey },
      { password: SENTINELS.password, interactiveAuth: true },
      { password: SENTINELS.password, hop: { host: '10.0.0.5', username: 'tester' } },
    ];
    cases.forEach(extra => {
      const folder = workspace({ ...base, ...extra });
      trustLine(folder, hostKey.line);
      if (extra.hop) {
        trustLine(folder, hopKey.line, 2);
      }
      allowOnly(folder);
      const result = doctor(folder);
      failedAt(result, 'credentials', 'AUTH_INTERACTIVE_REQUIRED', 3);
      assert.deepStrictEqual(result.connections, []);
    });
  });

  check('doctor: a key that cannot be used is refused (3) without any connection; a key outside ~/.ssh is not opened', () => {
    resetStore();
    const cases = [
      [{ privateKeyPath: encryptedKey, passphrase: 'wrong-passphrase' }, 'CREDENTIALS_INVALID'],
      [{ privateKeyPath: textFile }, 'CREDENTIALS_INVALID'],
      [{ privateKeyPath: publicKeyFile }, 'CREDENTIALS_INVALID'],
      [{ password: SENTINELS.password, hop: { host: '10.0.0.5', username: 'tester', privateKeyPath: plainKey } }, 'CREDENTIALS_UNSUPPORTED'],
    ];
    cases.forEach(([extra, code]) => {
      const folder = workspace({ ...base, ...extra });
      trustLine(folder, hostKey.line);
      if (extra.hop) {
        trustLine(folder, hopKey.line, 2);
      }
      allowOnly(folder);
      const result = doctor(folder);
      failedAt(result, 'credentials', code, 3);
      assert.deepStrictEqual(result.connections, []);
      assert.ok(!result.stdout.includes(SENTINELS.passphrase));
    });
    // Refused by the configuration itself, before the policy.
    [outsideKey, linkedKey, 'doctor_rsa'].forEach(privateKeyPath => {
      const result = doctor(workspace({ ...base, privateKeyPath }));
      failedAt(result, 'configuration', 'ACCESS_REFUSED', 2);
      assert.deepStrictEqual(opensOf(result, outsideKey), []);
      assert.deepStrictEqual(result.connections, []);
    });
  });

  check('doctor: text output', () => {
    resetStore();
    const result = pigeon(['doctor', '--workspace', ws]);
    assert.strictEqual(result.status, 5);
    assert.match(result.stdout, /\[failed\] policy DESTINATION_NOT_ALLOWED: /);
    assert.match(result.stdout, /\[skipped\] connection\n/);
    assert.match(result.stdout, /pigeon doctor failed \(DESTINATION_NOT_ALLOWED\)\.\n$/);
    assert.strictEqual(result.stderr, '');
  });

  check('doctor: help', () => {
    const result = pigeon(['doctor', '--help']);
    assert.strictEqual(result.status, 0);
    assert.match(result.stdout, /destinations\.json/);
  });
  resetStore();
}

// The disposable servers, through docker: their logs, processes and trees.
const DOCKER =
  SSH_SERVERS.length > 1 &&
  SSH_SERVERS.every(server => server.container) &&
  SSH_SERVERS.every(server => {
    const inspected = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', server.container], { encoding: 'utf8' });
    return inspected.status === 0 && inspected.stdout.trim() === 'true';
  });

function dockerOut(args) {
  const result = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.strictEqual(result.status, 0, `docker ${args.join(' ')}: ${result.stderr}`);
  return result.stdout + result.stderr;
}

const sshLog = server => dockerOut(['logs', server.container]).split('\n');

// The tree of the account: types, modes, owners, sizes, inodes, modification
// and change times, link targets and contents.
function remoteTree(server) {
  return dockerOut([
    'exec', server.container, 'sh', '-c',
    "find /home/tester -xdev -printf '%y %m %U %G %s %i %T@ %C@ %p -> %l\\n' | sort; find /home/tester -xdev -type f -exec sha256sum {} + | sort",
  ]);
}

// The lines that each server logged during `body`, once every SSH connection
// that it opened is closed (within two seconds).
function withSshLogs(body) {
  if (!DOCKER) {
    return { result: body(), logs: null };
  }
  const before = SSH_SERVERS.map(server => sshLog(server).length);
  const result = body();
  const deadline = Date.now() + 2000;
  for (;;) {
    const logs = SSH_SERVERS.map((server, index) => sshLog(server).slice(before[index] - 1));
    const open = logs.map(lines => unclosedConnections(lines));
    if (open.every(ports => ports.length === 0)) {
      return { result, logs: Object.fromEntries(SSH_SERVERS.map((server, index) => [server.name, logs[index]])) };
    }
    assert.ok(Date.now() < deadline, `SSH connections still open: ${JSON.stringify(open)}`);
    spawnSync('sleep', ['0.2']);
  }
}

// The client ports of the connections that a log opens and does not close.
function unclosedConnections(lines) {
  const opened = lines.map(line => /^Connection from \S+ port ([0-9]+) on /.exec(line)).filter(Boolean).map(match => match[1]);
  const closing = /^(Closing connection to|Connection closed by|Connection reset by|Disconnected from|Received disconnect from|Timeout before authentication for)\b.* port ([0-9]+)\b/;
  const closed = new Set(lines.map(line => closing.exec(line)).filter(Boolean).map(match => match[2]));
  return opened.filter(port => !closed.has(port));
}

// The authentications that a server accepted.
const acceptedLines = lines => lines.filter(line => /^Accepted (password|publickey) for /.test(line));
const authenticationLines = lines => lines.filter(line => /userauth-request|^Accepted |^Failed |^Postponed /.test(line));

// pigeon doctor against the servers: the logs of the servers, and the times
// of the process (A11: it ends by itself within 2 seconds of its output).
function doctorOn(ws, options = {}) {
  const { result, logs } = withSshLogs(() => doctor(ws, options));
  result.logs = logs;
  if (result.times && result.times.lastOutputAt !== null) {
    assert.ok(result.times.exitAt - result.times.lastOutputAt < 2000, `ended ${result.times.exitAt - result.times.lastOutputAt} ms after its output`);
  }
  return result;
}

function doctorNetwork() {
  if (SSH_SERVERS.length < 2 || !SSH_SERVERS[1].clientKeys) {
    console.log('# pigeon doctor: no --ssh-servers with the bastion, the cases that connect are skipped');
    return;
  }
  if (!DOCKER) {
    console.log('# pigeon doctor: docker cannot reach the servers, their logs and trees are not checked');
  }
  const [sftp, bastion] = SSH_SERVERS;
  const PASSWORD = 'it-fake-password';
  DOCTOR_SECRETS.push(PASSWORD, sftp.clientKeys.passphrase);
  [sftp, bastion].forEach(server => {
    DOCTOR_SECRETS.push(server.clientKeys.plain.split('\n')[1], server.clientKeys.encrypted.split('\n')[1]);
  });
  const sftpKey = writeKey('doctor_sftp_ed25519', sftp.clientKeys.plain);
  const sftpEncrypted = writeKey('doctor_sftp_encrypted', sftp.clientKeys.encrypted);
  const bastionKey = writeKey('doctor_bastion_ed25519', bastion.clientKeys.plain);
  const direct = (extra = {}) => ({
    protocol: 'sftp',
    host: sftp.host,
    port: sftp.port,
    username: 'tester',
    password: PASSWORD,
    remotePath: '/upload/site',
    connectTimeout: 10000,
    ...extra,
  });
  const throughBastion = (hop = {}, extra = {}) => ({
    ...direct({ host: bastion.host, port: bastion.port, ...extra }),
    hop: { host: sftp.internal.host, port: sftp.internal.port, username: 'tester', password: PASSWORD, ...hop },
  });
  // A workspace allowed by the policy, with the host keys trusted: a new
  // trust store each time.
  const ready = (config, keys) => {
    resetStore();
    const folder = workspace(config);
    keys.forEach((line, index) => trustLine(folder, line, index + 1));
    allowOnly(folder);
    return folder;
  };
  const trees = DOCKER ? SSH_SERVERS.map(remoteTree) : null;

  check('doctor (network): a password, a key, an encrypted key with its passphrase: every check passes (0)', () => {
    resetStore();
    [direct(), direct({ password: undefined, privateKeyPath: sftpKey }), direct({ password: undefined, privateKeyPath: '~/.ssh/doctor_sftp_encrypted', passphrase: sftp.clientKeys.passphrase })].forEach(config => {
      const result = doctorOn(ready(config, [sftp.hostKey]));
      assert.strictEqual(result.status, 0, result.stdout);
      assert.deepStrictEqual(doctorStatuses(result.doc), ['configuration ok', 'protocol ok', 'policy ok', 'hostKeys ok', 'credentials ok', 'connection ok', 'remotePath ok']);
      assert.deepStrictEqual(result.connections, [`${sftp.host}:${sftp.port}`]);
      if (result.logs) {
        assert.strictEqual(acceptedLines(result.logs.sftp).length, 1);
      }
    });
    assert.ok(fs.existsSync(sftpEncrypted));
  });

  check('doctor (network): through the bastion, each server verified and authenticated (0)', () => {
    resetStore();
    const configs = [throughBastion(), throughBastion({ password: undefined, localPrivateKeyPath: sftpKey }, { password: undefined, privateKeyPath: bastionKey })];
    configs.forEach(config => {
      const result = doctorOn(ready(config, [bastion.hostKey, sftp.hostKey]));
      assert.strictEqual(result.status, 0, result.stdout);
      assert.ok(result.doc.checks.every(item => item.status === 'ok'));
      assert.deepStrictEqual(result.connections, [`${bastion.host}:${bastion.port}`]);
      assert.strictEqual(result.doc.destination.chain.length, 2);
      if (result.logs) {
        assert.strictEqual(acceptedLines(result.logs.bastion).length, 1);
        assert.deepStrictEqual(acceptedLines(result.logs.sftp).map(line => / from (\S+) /.exec(line)[1]), [bastion.internal.host]);
      }
    });
  });

  check('doctor (network): a missing remote path is a warning (0); a file or a link is refused (2)', () => {
    resetStore();
    const missing = doctorOn(ready(direct({ remotePath: '/upload/missing' }), [sftp.hostKey]));
    assert.strictEqual(missing.status, 0, missing.stdout);
    assert.deepStrictEqual(missing.doc.checks[6], {
      check: 'remotePath',
      status: 'warning',
      code: 'REMOTE_PATH_MISSING',
      message: 'The remote path does not exist yet: a first upload will create it.',
    });
    ['/upload/file.txt', '/upload/link', '/upload/outside-link', '/upload/link/', '/upload/outside-link//'].forEach(remotePath => {
      const result = doctorOn(ready(direct({ remotePath }), [sftp.hostKey]));
      failedAt(result, 'remotePath', 'REMOTE_PATH_NOT_FOLDER', 2);
    });
  });

  check('doctor (network): a wrong password is refused (3) without the password in the output', () => {
    resetStore();
    const result = doctorOn(ready(direct({ password: SENTINELS.password }), [sftp.hostKey]));
    failedAt(result, 'connection', 'AUTH_FAILED', 3);
    assert.strictEqual(result.doc.error.message, 'The server refused the authentication.');
    if (result.logs) {
      assert.ok(result.logs.sftp.some(line => line.startsWith('Failed password for tester')));
    }
  });

  check('doctor (network): a changed host key is refused (3) before any authentication, also behind the bastion', () => {
    resetStore();
    const other = newHostKey();
    const changed = doctorOn(ready(direct(), [other.line]));
    failedAt(changed, 'connection', 'HOST_KEY_CHANGED', 3);
    assert.deepStrictEqual(changed.doc.error.details, { server: `[${sftp.host}]:${sftp.port}` });
    const behind = doctorOn(ready(throughBastion(), [bastion.hostKey, other.line]));
    failedAt(behind, 'connection', 'HOST_KEY_CHANGED', 3);
    assert.deepStrictEqual(behind.doc.error.details, { server: sftp.internal.host });
    const ofBastion = doctorOn(ready(throughBastion(), [other.line, sftp.hostKey]));
    failedAt(ofBastion, 'connection', 'HOST_KEY_CHANGED', 3);
    assert.deepStrictEqual(ofBastion.doc.error.details, { server: `[${bastion.host}]:${bastion.port}` });
    if (changed.logs) {
      assert.deepStrictEqual(authenticationLines(changed.logs.sftp), []);
      assert.deepStrictEqual(authenticationLines(behind.logs.sftp), []);
      assert.strictEqual(acceptedLines(behind.logs.bastion).length, 1);
      assert.deepStrictEqual(authenticationLines(ofBastion.logs.bastion), []);
      assert.ok(!ofBastion.logs.sftp.some(line => line.startsWith('Connection from')));
    }
  });

  check('doctor (network): a bastion that refuses to forward, a closed port, a server that closes after its banner: NETWORK_ERROR (3)', () => {
    resetStore();
    const noForward = doctorOn(
      ready(direct({ hop: { host: bastion.internal.host, port: bastion.internal.port, username: 'tester', password: PASSWORD } }), [sftp.hostKey, bastion.hostKey])
    );
    failedAt(noForward, 'connection', 'NETWORK_ERROR', 3);
    const [closedHost, closedPort] = CLOSED_PORT.split(':');
    const closed = doctorOn(ready(direct({ host: closedHost, port: Number(closedPort) }), [newHostKey().line]));
    failedAt(closed, 'connection', 'NETWORK_ERROR', 3);
    assert.deepStrictEqual(closed.connections, [CLOSED_PORT]);
    const banner = doctorOn(ready(direct({ host: '127.0.0.1', port: BANNER_PORT }), [newHostKey().line]), { runner: { servers: { banner: BANNER_PORT } } }); // DevSkim: ignore DS162092
    failedAt(banner, 'connection', 'NETWORK_ERROR', 3);
    [noForward, closed, banner].forEach(result => assert.strictEqual(result.doc.error.message, 'The connection to the server failed.'));
  });

  check('doctor (network): a server that never answers: CONNECTION_TIMEOUT (3) after connectTimeout', () => {
    resetStore();
    const result = doctorOn(ready(direct({ host: '127.0.0.1', port: MUTE_PORT, connectTimeout: 1500 }), [newHostKey().line]), { runner: { servers: { mute: MUTE_PORT } } }); // DevSkim: ignore DS162092
    failedAt(result, 'connection', 'CONNECTION_TIMEOUT', 3);
    assert.ok(result.times.exitAt < 6000, `ended after ${result.times.exitAt} ms`);
  });

  check('doctor (network): SIGINT, SIGTERM or SIGHUP while it connects: CANCELLED (130) within 5 seconds', () => {
    resetStore();
    const folder = ready(direct({ host: '127.0.0.1', port: MUTE_PORT, connectTimeout: 60000 }), [newHostKey().line]); // DevSkim: ignore DS162092
    ['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(name => {
      const result = doctorOn(folder, { runner: { servers: { mute: MUTE_PORT }, signal: { name, after: 'connect', delay: 300 } } });
      failedAt(result, 'connection', 'CANCELLED', 130);
      assert.ok(result.times.signalAt !== null, 'no signal sent');
      assert.ok(result.times.exitAt - result.times.signalAt < 5000, `${name}: ended ${result.times.exitAt - result.times.signalAt} ms after the signal`);
    });
  });

  check('doctor (network): a server that never closes its side: the process ends by itself after a success (0), by the timer after a failure (3)', () => {
    resetStore();
    const result = doctorOn(ready(direct({ host: '127.0.0.1', port: PROXY_PORT }), [sftp.hostKey]), { // DevSkim: ignore DS162092
      runner: { servers: { proxy: { port: PROXY_PORT, target: { host: sftp.host, port: sftp.port } } } },
    });
    assert.strictEqual(result.status, 0, result.stdout);
    assert.ok(result.times.exitAt < 5000, `ended after ${result.times.exitAt} ms`);
    // A connection that fails behind such a server is ended politely by the
    // core, and the server keeps its side open: the timer that follows the
    // output ends the process, with the exit code of the document.
    const { result: failed } = withSshLogs(() =>
      doctor(ready(direct({ host: '127.0.0.1', port: PROXY_PORT, password: SENTINELS.password }), [sftp.hostKey]), { // DevSkim: ignore DS162092
        runner: { servers: { proxy: { port: PROXY_PORT, target: { host: sftp.host, port: sftp.port } } } },
      })
    );
    failedAt(failed, 'connection', 'AUTH_FAILED', 3);
    const after = failed.times.exitAt - failed.times.lastOutputAt;
    assert.ok(after >= 4500 && after < 6000, `ended ${after} ms after its output`);
  });

  check('trust (network): SIGINT while it connects still stops it', () => {
    resetStore();
    const folder = workspace(direct({ host: '127.0.0.1', port: MUTE_PORT })); // DevSkim: ignore DS162092
    const result = pigeon(['trust', '--workspace', folder, '--fingerprint', sftp.ed25519], {
      runner: { servers: { mute: MUTE_PORT }, signal: { name: 'SIGINT', after: 'connect', delay: 300 } },
      expectSignal: 'SIGINT',
    });
    assert.strictEqual(result.signal, 'SIGINT');
    assert.ok(result.times.exitAt - result.times.signalAt < 2000);
    assert.strictEqual(fs.existsSync(STORE), false);
  });

  check('doctor (network): the remote trees are unchanged', () => {
    if (!trees) {
      return;
    }
    assert.deepStrictEqual(SSH_SERVERS.map(remoteTree), trees);
  });
  resetStore();
}

// ---------------------------------------------------------------------------
// pigeon plan

function plan(ws, extra = [], options) {
  return json(['plan', '--direction', 'upload', '--workspace', ws, ...extra], options);
}

// The time of the local files of the plans: 2026-01-02T03:04:05Z.
const PLAN_TIME = 1767323045;

// Sets the modification time of local files, in seconds.
function touchLocal(folder, names, seconds = PLAN_TIME) {
  names.forEach(name => fs.utimesSync(path.join(folder, name), seconds, seconds));
}

function planOffline() {
  const base = { protocol: 'sftp', host: DOCTOR_HOST, port: 2222, username: 'tester', password: SENTINELS.password, remotePath: '/upload', connectTimeout: 5000 };

  check('plan: its help, and the command line errors before anything is read (64)', () => {
    const help = pigeon(['plan', '--help']);
    assert.strictEqual(help.status, 0);
    assert.match(help.stdout, /^Usage: pigeon plan --direction upload/);
    const ws = workspace(base);
    const cases = [
      [['plan'], /needs --direction upload/],
      [['plan', '--direction', 'download'], /--direction takes upload/],
      [['plan', '--direction', 'upload', '--direction', 'upload'], /given more than once/],
      [['plan', '--direction', 'upload', '--path', '../x'], /not a path inside the folder/],
      [['plan', '--direction', 'upload', '--path', '/etc'], /not a relative path/],
      [['plan', '--direction', 'upload', '--path', 'a//b'], /not a path inside the folder/],
      [['plan', '--direction', 'upload', `--path=${SENTINELS.argument}/../..`], /not a path inside the folder/],
      [['doctor', '--path', 'a'], /option of pigeon plan only/],
      [['targets', '--direction', 'upload'], /option of pigeon plan only/],
    ];
    for (const [argv, message] of cases) {
      const result = json(argv.concat('--workspace', ws));
      assert.strictEqual(result.status, 64, `${argv.join(' ')}: ${result.stdout}`);
      assert.match(result.doc.error.message, message);
      assert.ok(['USAGE', 'PATH_INVALID'].includes(result.doc.error.code));
      assert.ok(!loadsSsh2(result), `${argv.join(' ')}: ssh2 loaded`);
      assert.deepStrictEqual(result.connections, []);
      assert.deepStrictEqual(opensOf(result, path.join(ws, '.vscode', 'sftp.json')), [], `${argv.join(' ')}: configuration read`);
    }
  });

  check('plan: a destination that the policy does not allow is refused (5) without ssh2 and without any connection', () => {
    resetStore();
    fs.rmSync(POLICY, { force: true });
    const ws = workspace(base);
    const result = plan(ws);
    failedAt(result, 'policy', 'DESTINATION_NOT_ALLOWED', 5);
    assert.ok(!loadsSsh2(result), 'ssh2 loaded');
    assert.deepStrictEqual(result.connections, []);
    assert.deepStrictEqual(result.doc.checks.map(item => item.check), ['configuration', 'protocol', 'policy', 'hostKeys', 'credentials', 'connection', 'plan']);
  });

  check('plan: a server without a trusted key is refused (3) before any connection', () => {
    resetStore();
    const ws = workspace(base);
    allowOnly(ws);
    const result = plan(ws);
    failedAt(result, 'hostKeys', 'HOST_KEY_UNKNOWN', 3);
    assert.deepStrictEqual(result.connections, []);
  });
  resetStore();
}

const planStatuses = doc => doc.checks.map(item => `${item.check} ${item.status}${item.code ? ` ${item.code}` : ''}`);

function planNetwork() {
  if (SSH_SERVERS.length < 2 || !SSH_SERVERS[1].clientKeys) {
    console.log('# pigeon plan: no --ssh-servers with the bastion, the cases that connect are skipped');
    return;
  }
  if (!DOCKER) {
    console.log('# pigeon plan: docker cannot reach the servers, the cases that connect are skipped');
    return;
  }
  const [sftp, bastion] = SSH_SERVERS;
  const PASSWORD = 'it-fake-password';
  // The trees before the fixtures of the plans, which the last case removes:
  // only the time of /home/tester/upload may then differ.
  const outsidePlans = tree =>
    tree
      .split('\n')
      .filter(line => !/ \/home\/tester\/upload(\/plan(\/| |$)| ->)/.test(line))
      .join('\n');
  const trees = SSH_SERVERS.map(remoteTree).map(outsidePlans);
  // The remote tree of the plans, made here, as the account.
  const remote = script => dockerOut(['exec', '-u', '1001', sftp.container, 'sh', '-c', `set -e; cd /home/tester/upload; ${script}`]);
  remote(
    [
      'rm -rf plan',
      'mkdir -p plan/site/extra plan/many',
      'printf "<p>old</p>\\n" > plan/site/index.html',
      'printf "same\\n" > plan/site/same.txt',
      `touch -d @${PLAN_TIME} plan/site/same.txt`,
      'printf "x\\n" > plan/site/only-remote.txt',
      'printf "e\\n" > plan/site/extra/e.txt',
      'ln -s extra plan/site/dirlink',
      'ln -s site plan/rootlink',
      'cd plan/many && i=0; while [ $i -lt 2000 ]; do d=$(printf "d%04d" $i); mkdir $d; printf "remote\\n" > $d/f.txt; i=$((i+1)); done',
    ].join('; ')
  );
  const direct = (extra = {}) => ({
    protocol: 'sftp',
    host: sftp.host,
    port: sftp.port,
    username: 'tester',
    password: PASSWORD,
    context: 'site',
    remotePath: '/upload/plan/site',
    connectTimeout: 10000,
    ignore: ['secret.env'],
    ...extra,
  });
  const throughBastion = (extra = {}) => ({
    ...direct({ host: bastion.host, port: bastion.port, ...extra }),
    hop: { host: sftp.internal.host, port: sftp.internal.port, username: 'tester', password: PASSWORD },
  });
  // The local folder of the plans: `site` of a new workspace.
  const localSite = folder => {
    const site = path.join(folder, 'site');
    write(path.join(site, 'index.html'), '<p>new site</p>\n');
    write(path.join(site, 'same.txt'), 'same\n');
    write(path.join(site, 'css', 'main.css'), 'body {}\n');
    write(path.join(site, 'secret.env'), `TOKEN=${SENTINELS.password}\n`);
    fs.symlinkSync('css/main.css', path.join(site, 'latest'));
    // Beside the target, in the workspace: never read.
    write(path.join(folder, 'notes.txt'), 'notes\n');
    touchLocal(site, ['index.html', 'same.txt', 'css/main.css', 'secret.env']);
    NEVER_OPENED_BY_PLAN.add(path.join(site, 'secret.env'));
    return site;
  };
  const ready = (config, keys, files = localSite) => {
    resetStore();
    const folder = workspace(config);
    files(folder);
    keys.forEach((line, index) => trustLine(folder, line, index + 1));
    allowOnly(folder);
    return folder;
  };
  // A run of pigeon plan: the logs of the servers (each SSH connection
  // closed), and the remote tree unchanged.
  const planOn = (ws, extra, options) => {
    const before = remoteTree(sftp);
    const { result, logs } = withSshLogs(() => plan(ws, extra, options));
    result.logs = logs;
    assert.strictEqual(remoteTree(sftp), before, 'the remote tree changed');
    return result;
  };

  check('plan (network): the plan of a folder, direct and through the bastion; the same planId twice (0)', () => {
    const expected = [
      ['mkdir', 'css'],
      ['upload', 'css/main.css'],
      ['upload', 'index.html'],
      ['upload', 'latest'],
    ];
    [[direct(), [sftp.hostKey], `${sftp.host}:${sftp.port}`], [throughBastion(), [bastion.hostKey, sftp.hostKey], `${bastion.host}:${bastion.port}`]].forEach(
      ([config, keys, address]) => {
        const ws = ready(config, keys);
        const first = planOn(ws);
        assert.strictEqual(first.status, 0, first.stdout);
        assert.deepStrictEqual(planStatuses(first.doc), ['configuration ok', 'protocol ok', 'policy ok', 'hostKeys ok', 'credentials ok', 'connection ok', 'plan ok']);
        assert.deepStrictEqual(first.connections, [address]);
        const doc = first.doc.plan;
        assert.deepStrictEqual(doc.operations.map(op => [op.action, op.path]), expected);
        assert.strictEqual(doc.remoteRoot, '/upload/plan/site');
        assert.strictEqual(doc.localRoot, path.join(ws, 'site'));
        const index = doc.operations.find(op => op.path === 'index.html');
        assert.strictEqual(index.size, 16);
        assert.strictEqual(index.mtime, PLAN_TIME);
        assert.strictEqual(index.remote.size, 11);
        assert.strictEqual(index.remoteNewer, true);
        assert.strictEqual(index.sha256, crypto.createHash('sha256').update('<p>new site</p>\n').digest('hex'));
        assert.deepStrictEqual(doc.operations.find(op => op.path === 'latest'), { action: 'upload', path: 'latest', type: 'symlink', linkTarget: 'css/main.css', remote: null });
        assert.deepStrictEqual(doc.extraneous, [
          { path: 'dirlink', type: 'symlink' },
          { path: 'extra', type: 'directory' },
          { path: 'only-remote.txt', type: 'file' },
        ]);
        assert.deepStrictEqual(doc.skipped, []);
        const second = planOn(ws);
        assert.strictEqual(second.doc.plan.planId, doc.planId);
        if (first.logs) {
          const server = config.hop ? first.logs.bastion : first.logs.sftp;
          assert.strictEqual(acceptedLines(server).length, 1);
        }
      }
    );
  });

  check('plan (network): a changed local byte, then a changed remote file, give another planId', () => {
    const ws = ready(direct(), [sftp.hostKey]);
    const first = planOn(ws).doc.plan.planId;
    fs.writeFileSync(path.join(ws, 'site', 'index.html'), '<p>new sitf</p>\n');
    touchLocal(path.join(ws, 'site'), ['index.html']);
    const local = planOn(ws).doc.plan.planId;
    assert.notStrictEqual(local, first);
    remote('printf "<p>older</p>\\n" > plan/site/index.html');
    const changed = planOn(ws).doc.plan.planId;
    assert.notStrictEqual(changed, local);
    remote('printf "<p>old</p>\\n" > plan/site/index.html');
  });

  check('plan (network): --path of a file and of a folder; a missing path (4)', () => {
    const ws = ready(direct(), [sftp.hostKey]);
    const selected = planOn(ws, ['--path', 'css/', '--path', 'index.html']);
    assert.strictEqual(selected.status, 0, selected.stdout);
    assert.deepStrictEqual(selected.doc.plan.selection, ['css', 'index.html']);
    assert.deepStrictEqual(selected.doc.plan.operations.map(op => op.path), ['css', 'css/main.css', 'index.html']);
    assert.deepStrictEqual(selected.doc.plan.extraneous, []);
    const missing = planOn(ws, ['--path', 'missing.html']);
    failedAt(missing, 'plan', 'PLAN_PROBLEMS', 4);
    assert.deepStrictEqual(missing.doc.error.problems, [{ code: 'PATH_NOT_FOUND', path: 'missing.html' }]);
  });

  check('plan (network): local links that leave the folder are refused (4)', () => {
    ['/etc/hosts', '../../outside', 'css/../../x'].forEach(target => {
      const ws = ready(direct(), [sftp.hostKey], folder => {
        localSite(folder);
        fs.symlinkSync(target, path.join(folder, 'site', 'bad'));
      });
      const result = planOn(ws);
      failedAt(result, 'plan', 'PLAN_PROBLEMS', 4);
      assert.deepStrictEqual(result.doc.error.problems, [{ code: 'LINK_OUTSIDE_ROOT', path: 'bad' }]);
    });
  });

  check('plan (network): a missing remote root is planned (0); a remote root that is a link is refused (4), also with a final /', () => {
    const missing = planOn(ready(direct({ remotePath: '/upload/plan/new' }), [sftp.hostKey]));
    assert.strictEqual(missing.status, 0, missing.stdout);
    assert.strictEqual(missing.doc.plan.createRemoteRoot, true);
    ['/upload/plan/rootlink', '/upload/plan/rootlink/', '/upload/plan/rootlink//'].forEach(remotePath => {
      const result = planOn(ready(direct({ remotePath }), [sftp.hostKey]));
      failedAt(result, 'plan', 'PLAN_CONFLICT', 4);
      assert.strictEqual(result.doc.error.problems.length, 1);
      assert.strictEqual(result.doc.error.problems[0].code, 'CONFLICT');
    });
  });

  // 2000 folders on both sides, each with a file that differs.
  const manyFiles = folder => {
    for (let index = 0; index < 2000; index += 1) {
      const name = `d${String(index).padStart(4, '0')}`;
      write(path.join(folder, 'many', name, 'f.txt'), 'local!\n');
    }
  };
  const many = (extra = {}) => direct({ context: 'many', remotePath: '/upload/plan/many', ignore: [], ...extra });

  check('plan (network): 2000 folders on both sides, without any timeout nor refused read (0)', () => {
    const ws = ready(many(), [sftp.hostKey], manyFiles);
    const result = planOn(ws, [], { runner: { timeout: 120000 } });
    assert.strictEqual(result.status, 0, result.stdout);
    assert.strictEqual(result.doc.plan.operations.length, 2000);
    assert.ok(result.doc.plan.operations.every(op => op.action === 'upload' && op.remote && op.remote.size === 7));
  });

  // The bytes from the server through the proxy: after the connection (a run
  // of pigeon doctor), and for the whole plan.
  const proxied = (extra = {}) => many({ host: '127.0.0.1', port: PROXY_PORT, ...extra }); // DevSkim: ignore DS162092
  const proxy = after => ({ servers: { proxy: { port: PROXY_PORT, target: { host: sftp.host, port: sftp.port }, after } }, timeout: 120000 });
  let middle = null;
  const proxyWorkspace = (extra = {}) => ready(proxied(extra), [sftp.hostKey], manyFiles);

  check('plan (network): the bytes of a connection and of a plan through the proxy', () => {
    const ws = proxyWorkspace();
    const connected = withSshLogs(() => doctor(ws, { runner: proxy() })).result;
    assert.strictEqual(connected.status, 0, connected.stdout);
    const whole = withSshLogs(() => plan(ws, [], { runner: proxy() })).result;
    assert.strictEqual(whole.status, 0, whole.stdout);
    const { proxyBytes: atConnection } = connected.times;
    const { proxyBytes: atEnd } = whole.times;
    assert.ok(atEnd > atConnection * 4, `${atConnection} bytes for the connection, ${atEnd} for the plan`);
    middle = Math.floor((atConnection + atEnd) / 2);
    console.log(`# proxy: ${atConnection} bytes up to the connection, ${atEnd} for the plan, events after ${middle}`);
  });

  check('plan (network): a connection cut during the plan: CONNECTION_LOST (3); a server that stops answering: CONNECTION_TIMEOUT (3)', () => {
    assert.ok(middle !== null, 'no measure of the proxy');
    const cut = planOn(proxyWorkspace(), [], { runner: proxy({ bytes: middle, action: 'cut' }) });
    assert.ok(cut.times.actionAt !== null, 'the proxy did not cut');
    failedAt(cut, 'plan', 'CONNECTION_LOST', 3);
    assert.strictEqual(cut.doc.error.message, 'The connection to the server was lost.');
    const stalled = planOn(proxyWorkspace({ connectTimeout: 2000 }), [], { runner: proxy({ bytes: middle, action: 'stall' }) });
    assert.ok(stalled.times.actionAt !== null, 'the proxy did not stall');
    failedAt(stalled, 'plan', 'CONNECTION_TIMEOUT', 3);
    assert.strictEqual(stalled.doc.error.message, 'The server did not answer the reads of the plan in time.');
    const waited = stalled.times.exitAt - stalled.times.actionAt;
    assert.ok(waited >= 1000 && waited < 8000, `ended ${waited} ms after the stall`);
  });

  check('plan (network): SIGINT or SIGTERM during the plan: CANCELLED (130), every connection closed', () => {
    assert.ok(middle !== null, 'no measure of the proxy');
    ['SIGINT', 'SIGTERM'].forEach(name => {
      const result = planOn(proxyWorkspace(), [], { runner: { ...proxy({ bytes: middle, action: 'signal' }), signal: { name } } });
      const { logs } = result;
      assert.ok(result.times.signalAt !== null, `${name}: no signal sent`);
      failedAt(result, 'plan', 'CANCELLED', 130);
      assert.ok(result.times.exitAt - result.times.signalAt < 5000, `${name}: ended ${result.times.exitAt - result.times.signalAt} ms after the signal`);
      if (logs) {
        assert.strictEqual(acceptedLines(logs.sftp).length, 1);
      }
    });
  });

  check('plan (network): a wrong password (3), a changed host key, also behind the bastion (3)', () => {
    const wrong = planOn(ready(direct({ password: SENTINELS.password }), [sftp.hostKey]));
    failedAt(wrong, 'connection', 'AUTH_FAILED', 3);
    const other = newHostKey();
    const changed = planOn(ready(direct(), [other.line]));
    failedAt(changed, 'connection', 'HOST_KEY_CHANGED', 3);
    const behind = planOn(ready(throughBastion(), [bastion.hostKey, other.line]));
    failedAt(behind, 'connection', 'HOST_KEY_CHANGED', 3);
    if (changed.logs) {
      assert.deepStrictEqual(authenticationLines(changed.logs.sftp), []);
      assert.deepStrictEqual(authenticationLines(behind.logs.sftp), []);
    }
  });

  check('plan (network): text output, without any secret', () => {
    const ws = ready(direct(), [sftp.hostKey]);
    const result = withSshLogs(() => pigeon(['plan', '--direction', 'upload', '--workspace', ws])).result;
    assert.strictEqual(result.status, 0, result.stderr);
    const lines = result.stdout.split('\n');
    assert.ok(lines.includes('[ok] plan'));
    assert.ok(lines.some(line => /^Plan sha256:[0-9a-f]{64}$/.test(line)));
    assert.ok(lines.includes('upload index.html (16 bytes, replaces 11 bytes, remote newer)'));
    assert.ok(lines.includes('upload latest -> css/main.css'));
    assert.ok(lines.includes('extraneous dirlink (symlink)'));
    assert.ok(lines.includes('3 upload(s), 1 folder(s) to create, 3 extraneous, 0 skipped.'));
    assert.ok(lines.includes('pigeon plan passed.'));
    assert.ok(!result.stdout.includes(SENTINELS.password));
  });

  check('plan (network): the remote trees are unchanged, but for the tree made by the qualification', () => {
    remote('rm -rf plan');
    assert.deepStrictEqual(SSH_SERVERS.map(remoteTree).map(outsidePlans), trees);
  });
  resetStore();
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
  trustOffline();
  trustNetwork();
  doctorOffline();
  doctorNetwork();
  planOffline();
  planNetwork();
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
