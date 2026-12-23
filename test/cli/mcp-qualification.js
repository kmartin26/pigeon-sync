// Qualification of `pigeon mcp`, as a black box, in plain Node.js: no Jest, no
// mock, no MCP library. The client here writes JSON-RPC lines to the stdin of
// the built command and reads its stdout.
//
//   node test/cli/mcp-qualification.js [--bin <file>] [--strace]
//                                      [--ssh-servers <file>] [--write-reference]
//
// --bin     the command to test: dist/cli.js by default, or the `pigeon` of an
//           installed package.
// --strace  Linux: also record the files opened and the connections made by
//           each server with strace.
// --ssh-servers
//           the JSON file of test/cli/ssh-servers.js. Adds the comparison with
//           pigeon doctor and pigeon plan on OpenSSH servers, direct and
//           through the bastion.
// --write-reference
//           writes the description of the tools to test/cli/mcp-tools.json
//           instead of comparing it.
//
// The other cases use the fake peers of test/cli/mcp-ssh-server.js. Every
// server runs in a temporary home folder with test/cli/watch.js preloaded: a
// connection elsewhere than to these peers, a name lookup or a process fails.
// Exits with 1 when a check fails.
'use strict';

const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LOCAL, halfOpenProxy, muteServer, sshServer } = require('./mcp-ssh-server');

const ROOT = path.resolve(__dirname, '../..');
const WATCH = path.join(__dirname, 'watch.js');
const THROW = path.join(__dirname, 'mcp-throw.js');
const REFERENCE = path.join(__dirname, 'mcp-tools.json');

const args = process.argv.slice(2);
const option = name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const BIN = path.resolve(option('--bin') || path.join(ROOT, 'dist/cli.js'));
const STRACE = args.includes('--strace');
const SSH_SERVERS = option('--ssh-servers') ? JSON.parse(fs.readFileSync(option('--ssh-servers'), 'utf8')) : null;
const REPEATED = 100;
const CASE_LIMIT = 300000;

const SECRET = {
  password: 'S3NT1NEL-PASSWORD-7f1c',
  wrong: 'S3NT1NEL-WRONG-91aa',
  passphrase: 'S3NT1NEL-PASSPHRASE-2b9d',
  thrown: 'S3NT1NEL-THROWN-6d2f',
  key: 'S3NT1NEL-KEY-c0de',
  policy: 'S3NT1NEL-POLICY-4c4c',
  argument: 'S3NT1NEL-ARGUMENT-1d1d',
};

const BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-mcp-qualification-')));
const HOME = path.join(BASE, 'home');
const OUTSIDE = path.join(BASE, 'outside');
const USER_FOLDER =
  process.platform === 'darwin' ? path.join(HOME, 'Library', 'Application Support', 'pigeon-sync') : path.join(HOME, '.config', 'pigeon-sync');
const POLICY = path.join(USER_FOLDER, 'destinations.json');
const STORE = path.join(USER_FOLDER, 'known_hosts');

const wait = delay => new Promise(resolve => setTimeout(resolve, delay)); // DevSkim: ignore DS172411

async function until(condition, what, limit = 10000) {
  const deadline = Date.now() + limit;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `never: ${what}`);
    await wait(20);
  }
}

function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode !== undefined) {
    fs.chmodSync(file, mode);
  }
}

// ---------------------------------------------------------------------------
// The workspaces, the policy and the trust store

let peers = null;
let count = 0;

const entry = (extra = {}) => ({
  protocol: 'sftp',
  host: LOCAL,
  port: peers.ssh.port,
  username: 'alice',
  password: SECRET.password,
  remotePath: '/srv/site',
  connectTimeout: 5000,
  ignore: ['.vscode'],
  ...extra,
});

const muted = () => entry({ port: peers.mute.port, connectTimeout: 60000 });

function workspace(name, config, files = { 'index.html': 'new\n' }) {
  count += 1;
  const folder = path.join(BASE, `w${count}`, name);
  write(path.join(folder, '.vscode', 'sftp.json'), JSON.stringify(config));
  Object.keys(files).forEach(file => write(path.join(folder, file), files[file]));
  return folder;
}

const environment = (extra = {}) => ({
  PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
  HOME,
  ...extra,
});

function cli(argv) {
  const child = spawnSync(process.execPath, [BIN, ...argv, '--json'], { cwd: BASE, env: environment(), encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(child.stderr, '', `pigeon ${argv[0]}`);
  return JSON.parse(child.stdout);
}

const fingerprint = line => `SHA256:${crypto.createHash('sha256').update(Buffer.from(line.split(' ')[1], 'base64')).digest('base64').replace(/=+$/, '')}`;

function trust(folder, line, hop = 1) {
  const result = cli(['trust', '--workspace', folder, '--hop', String(hop), '--fingerprint', fingerprint(line), '--key', line]);
  assert.ok(result.ok, JSON.stringify(result));
}

function allow(...folders) {
  const ids = new Set(folders.map(folder => cli(['targets', '--workspace', folder]).targets[0].destination.id));
  const destinations = [...ids].map(id => ({ id, allow: ['read'] }));
  fs.mkdirSync(USER_FOLDER, { recursive: true, mode: 0o700 });
  write(POLICY, JSON.stringify({ version: 1, destinations }), 0o600);
}

const resetUser = () => fs.rmSync(USER_FOLDER, { recursive: true, force: true });

// A workspace that the policy allows, with its host key trusted.
function ready(name, config, files) {
  resetUser();
  const folder = workspace(name, config, files);
  trust(folder, peers.ssh.hostKey);
  allow(folder);
  return folder;
}

// Names, types, contents and times of a tree.
function snapshot(folder) {
  const lines = [];
  const visit = current => {
    const stats = fs.lstatSync(current);
    const content = stats.isFile() ? fs.readFileSync(current).toString('base64') : stats.isSymbolicLink() ? fs.readlinkSync(current) : '';
    lines.push([current, stats.mode, stats.ino, stats.mtimeMs, stats.ctimeMs, content].join(' '));
    if (stats.isDirectory()) {
      fs.readdirSync(current).sort().forEach(name => visit(path.join(current, name)));
    }
  };
  visit(folder);
  return lines;
}

// ---------------------------------------------------------------------------
// The client

const allOutput = [];
const running = new Set();
let starts = 0;

class Client {
  constructor(roots, { env = {}, preload = [] } = {}) {
    starts += 1;
    this.log = path.join(BASE, `watch-${starts}.log`);
    this.trace = path.join(BASE, `strace-${starts}.log`);
    this.roots = roots.map(root => fs.realpathSync.native(root));
    this.nextId = 1;
    this.pending = new Map();
    this.answers = [];
    this.stderr = '';
    this.exit = null;
    let command = process.execPath;
    let argv = [BIN, 'mcp', ...roots.flatMap(root => ['--root', root])];
    if (STRACE) {
      argv = ['-f', '-qq', '-e', 'trace=open,openat,openat2,creat,connect,bind,listen,mkdir,mkdirat,unlink,unlinkat,rename,renameat,renameat2,symlinkat,linkat,execve', '-o', this.trace, command, ...argv];
      command = 'strace';
    }
    const ports = [peers.ssh.port, peers.mute.port, peers.half.port, peers.halfMute.port];
    const allowed = ports.map(port => `${LOCAL}:${port}`).concat((SSH_SERVERS || []).map(server => `${server.host}:${server.port}`));
    this.allowed = allowed;
    this.child = spawn(command, argv, {
      cwd: BASE,
      detached: true,
      env: environment({
        NODE_OPTIONS: [...preload, WATCH].map(file => `--require ${file}`).join(' '),
        PIGEON_WATCH_LOG: this.log,
        PIGEON_WATCH_ALLOW: allowed.join(','),
        PIGEON_THROW_TEXT: SECRET.thrown,
        UV_USE_IO_URING: '0',
        ...env,
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    running.add(this);
    this.child.stdin.on('error', () => undefined);
    let rest = '';
    this.child.stdout.setEncoding('utf8').on('data', text => {
      allOutput.push(text);
      const lines = (rest + text).split('\n');
      rest = lines.pop();
      lines.forEach(line => this.receive(line));
    });
    this.child.stderr.setEncoding('utf8').on('data', text => {
      allOutput.push(text);
      this.stderr += text;
    });
    this.ended = new Promise(resolve =>
      this.child.on('close', (code, signal) => {
        this.exit = { code, signal, at: Date.now(), rest };
        running.delete(this);
        this.pending.forEach(resolveAnswer => resolveAnswer(null));
        resolve(this.exit);
      })
    );
  }

  // Every line of stdout is a message of the protocol.
  receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.noise = line;
      return;
    }
    if (message.jsonrpc !== '2.0') {
      this.noise = line;
    }
    this.answers.push(message);
    const resolve = this.pending.get(message.id);
    if (resolve) {
      this.pending.delete(message.id);
      resolve(message);
    }
  }

  // The identifier of the process of the server, under strace or not.
  get pid() {
    if (!STRACE) {
      return this.child.pid;
    }
    const { pid } = this.child;
    return Number(fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(' ')[0]);
  }

  signal(name) {
    process.kill(this.pid, name);
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  // The answer comes with `answer`; null when the server ends without one.
  request(method, params) {
    const id = this.nextId;
    this.nextId += 1;
    const answer = new Promise(resolve => this.pending.set(id, resolve));
    this.send({ id, method, params });
    return { id, answer };
  }

  start(name, params) {
    return this.request('tools/call', { name, arguments: params });
  }

  // The result of a tool, checked: the text is the structured result.
  async call(name, params) {
    const message = await this.start(name, params).answer;
    assert.ok(message, `${name}: no answer`);
    return resultOf(message);
  }

  cancel({ id }) {
    this.send({ method: 'notifications/cancelled', params: { requestId: id, reason: 'test' } });
  }

  answered({ id }) {
    return this.answers.some(message => message.id === id);
  }

  async initialize() {
    const { answer } = this.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'qualification', version: '0' },
    });
    const message = await answer;
    assert.ok(message && message.result, `initialize: ${JSON.stringify(message)} ${this.stderr}`);
    this.send({ method: 'notifications/initialized' });
    return message.result;
  }

  // The TCP sockets of the process: how many, and how many that listen.
  sockets() {
    if (process.platform === 'linux') {
      const states = new Map();
      ['tcp', 'tcp6'].forEach(name =>
        fs.readFileSync(`/proc/${this.pid}/net/${name}`, 'utf8').split('\n').slice(1).filter(Boolean).forEach(line => {
          const fields = line.trim().split(/\s+/);
          states.set(fields[9], fields[3]);
        })
      );
      const found = [];
      fs.readdirSync(`/proc/${this.pid}/fd`).forEach(name => {
        try {
          const match = /^socket:\[([0-9]+)\]$/.exec(fs.readlinkSync(`/proc/${this.pid}/fd/${name}`));
          // A socket in no table was connected and is not any more: it is
          // still a descriptor. Those of the standard streams are not TCP.
          if (match && Number(name) > 2) {
            found.push(states.get(match[1]) || 'none');
          }
        } catch (error) {
          // Closed in the meantime.
        }
      });
      return { count: found.length, listening: found.filter(state => state === '0A').length };
    }
    const lines = spawnSync('lsof', ['-nP', '-a', '-p', String(this.pid), '-iTCP'], { encoding: 'utf8' }).stdout.split('\n').slice(1).filter(Boolean);
    return { count: lines.length, listening: lines.filter(line => line.includes('(LISTEN)')).length };
  }

  watched() {
    return fs.existsSync(this.log) ? fs.readFileSync(this.log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  }

  // Ends by the end of stdin unless the process has ended, then checks what
  // holds for every server.
  async stop(expected = { code: 0 }) {
    this.child.stdin.end();
    const timeout = setTimeout(() => process.kill(-this.child.pid, 'SIGKILL'), 30000); // DevSkim: ignore DS172411
    const { code, signal, rest } = await this.ended;
    clearTimeout(timeout);
    assert.deepStrictEqual({ code, signal }, { code: expected.code, signal: null }, 'end of the server');
    assert.strictEqual(this.stderr, '', 'stderr');
    assert.strictEqual(rest, '', 'an unfinished line on stdout');
    assert.strictEqual(this.noise, undefined, 'a line of stdout that is not a message');
    this.checkRecords();
  }

  checkRecords() {
    const records = this.watched();
    const roots = this.roots;
    assert.deepStrictEqual(records.filter(record => record.kind === 'blocked' || record.kind === 'require'), [], 'blocked calls');
    const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
    const writes = flags => (typeof flags === 'number' ? (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) !== 0 : /[wa+]/.test(flags || 'r'));
    assert.deepStrictEqual(records.filter(record => record.kind === 'fs-write' || (record.kind === 'fs' && writes(record.flags))), [], 'writes');
    records.filter(record => record.kind === 'process').forEach(record => {
      assert.ok(process.platform === 'darwin' && (POLICY.startsWith(record.args[2]) || STORE.startsWith(record.args[2]) || isLinkedPolicy(record.args[2])), `process on ${record.args[2]}`);
    });
    // Under the fixtures, nothing is looked at outside the roots but the
    // files of the user: a value of a client never reaches the disk.
    const allowed = [...roots, path.join(HOME, '.ssh'), USER_FOLDER];
    records.filter(record => record.kind === 'fs').forEach(record => {
      const inFixtures = record.path.startsWith(`${BASE}${path.sep}`);
      const known = allowed.some(folder => record.path === folder || record.path.startsWith(`${folder}${path.sep}`) || folder.startsWith(`${record.path}${path.sep}`));
      assert.ok(!inFixtures || known || isLinkedPolicy(record.path), `${record.name} on ${record.path}, outside the roots`);
      assert.ok(record.path !== '/dev/tty', '/dev/tty opened');
    });
    if (STRACE) {
      this.checkTrace();
    }
  }

  checkTrace() {
    const lines = fs.readFileSync(this.trace, 'utf8').split('\n').map(line => line.replace(/^[0-9]+\s+/, ''));
    lines.filter(line => !/ = -1 /.test(line)).forEach(line => {
      assert.ok(!/^(bind|listen|creat|mkdir|mkdirat|unlink|unlinkat|rename|renameat|renameat2|symlinkat|linkat)\(/.test(line), `system call: ${line}`);
      if (/^open/.test(line) && /O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND/.test(line)) {
        assert.ok(line.includes(`"${this.log}"`) || line.includes('"/dev/null"'), `opened for writing: ${line}`);
      }
      assert.ok(!line.includes('"/dev/tty"'), `system call: ${line}`);
    });
    assert.strictEqual(lines.filter(line => line.startsWith('execve(')).length, 1, 'more than one program');
    lines.filter(line => line.startsWith('connect(')).forEach(line => {
      const match = /sin_port=htons\(([0-9]+)\), sin_addr=inet_addr\("([^"]+)"\)/.exec(line);
      assert.ok(match && this.allowed.includes(`${match[2]}:${match[1]}`), `system call: ${line}`);
    });
  }
}

let linkedPolicy = null;
const isLinkedPolicy = file => linkedPolicy !== null && (file === linkedPolicy || file.startsWith(`${linkedPolicy}/`) || linkedPolicy.startsWith(file));

function resultOf({ result, error }) {
  assert.ok(result, `no result: ${JSON.stringify(error)}`);
  assert.strictEqual(result.content.length, 1);
  assert.ok(result.structuredContent, `no structured result: ${result.content[0].text}`);
  assert.deepStrictEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.strictEqual(result.structuredContent.schemaVersion, 1);
  assert.strictEqual(Boolean(result.isError), !result.structuredContent.ok);
  return result.structuredContent;
}

async function serve(roots, options) {
  const client = new Client(roots, options);
  await client.initialize();
  return client;
}

const codeOf = result => (result.error ? result.error.code : null);
const noSockets = (client, what) => until(() => client.sockets().count === 0, `no socket left ${what}`, 3000);

// ---------------------------------------------------------------------------

const cases = [];
const check = (name, body) => cases.push({ name, body });

check('starts only on folders given by the user, with nothing on stdout', async () => {
  const folder = workspace('app', entry());
  const run = argv => spawnSync(process.execPath, [BIN, 'mcp', ...argv], { cwd: folder, env: environment(), encoding: 'utf8', input: '', timeout: 20000 });
  fs.mkdirSync(USER_FOLDER, { recursive: true });
  [
    [[], 64, 'USAGE'],
    [['--root', '.'], 64, 'USAGE'],
    [['--root', folder, '--json'], 64, 'USAGE'],
    [['--root', folder, '--workspace', folder], 64, 'USAGE'],
    [['--root', path.join(BASE, 'missing')], 2, 'ROOT_REFUSED'],
    [['--root', HOME], 2, 'ROOT_REFUSED'],
    [['--root', BASE], 2, 'ROOT_REFUSED'],
    [['--root', path.join(HOME, '.ssh')], 2, 'ROOT_REFUSED'],
    [['--root', USER_FOLDER], 2, 'ROOT_REFUSED'],
    [['--root', folder, '--root', `${folder}/../app`], 2, 'ROOT_REFUSED'],
  ].forEach(([argv, status, code]) => {
    const result = run(argv);
    allOutput.push(result.stdout, result.stderr);
    assert.deepStrictEqual([result.status, result.stdout], [status, ''], `${argv.join(' ')}: ${result.stderr}`);
    assert.ok(result.stderr.includes(`(${code})`), `${argv.join(' ')}: ${result.stderr}`);
  });
});

check('Q1 exactly three tools that only read, nothing else', async () => {
  const client = new Client([workspace('app', entry())]);
  const info = await client.initialize();
  assert.deepStrictEqual(info.capabilities, { tools: { listChanged: false } });
  assert.strictEqual(info.serverInfo.name, 'pigeon-sync');
  const { result } = await client.request('tools/list', {}).answer;
  assert.deepStrictEqual(result.tools.map(tool => tool.name), ['list_targets', 'check_connection', 'plan_sync']);
  result.tools.forEach(tool => {
    assert.strictEqual(tool.annotations.readOnlyHint, true);
    assert.strictEqual(tool.annotations.destructiveHint, false);
    assert.strictEqual(tool.inputSchema.additionalProperties, false);
  });
  if (args.includes('--write-reference')) {
    fs.writeFileSync(REFERENCE, `${JSON.stringify(result.tools, null, 2)}\n`);
  }
  assert.deepStrictEqual(result.tools, JSON.parse(fs.readFileSync(REFERENCE, 'utf8')));
  for (const method of ['resources/list', 'prompts/list', 'unknown/method']) {
    const answer = await client.request(method, {}).answer;
    assert.strictEqual(answer.error.code, -32601, method);
  }
  for (const name of ['deploy', 'upload', 'download', 'delete', 'rename', 'trust']) {
    const answer = await client.start(name, {}).answer;
    assert.ok(answer.error || answer.result.isError, name);
  }
  assert.ok(!client.watched().some(record => record.kind === 'ssh2'), 'ssh2 loaded');
  await client.stop();
});

check('Q1 a line that is not a message does not stop the server', async () => {
  const client = await serve([workspace('app', entry())]);
  client.child.stdin.write('not json\n{"jsonrpc":"2.0"}\n[]\n\n');
  assert.strictEqual((await client.call('list_targets', {})).ok, true);
  await client.stop();
});

// What the library refuses, or would drop, before the tools: nothing of the
// client is repeated. The lines are written as they are, for `__proto__`.
async function refusedByName(client, extra) {
  const raw = params => {
    const id = client.nextId;
    client.nextId += 1;
    const answer = new Promise(resolve => client.pending.set(id, resolve));
    client.child.stdin.write(`{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":${params.replace(/}$/, `,"_meta":${JSON.stringify(extra)}}`)}}\n`);
    return answer;
  };
  const unknown = await raw(`{"name":"${SECRET.argument}","arguments":{}}`);
  assert.strictEqual(unknown.error.code, -32602, JSON.stringify(unknown));
  for (const name of ['list_targets', 'check_connection']) {
    const answer = await raw(`{"name":"${name}","arguments":{"workspace":"app","__proto__":{"${SECRET.argument}":1}}}`);
    assert.strictEqual(codeOf(resultOf(answer)), 'ARGUMENTS_INVALID', name);
  }
  // A name or arguments of another type, and an unknown method.
  for (const params of [`{"name":["${SECRET.argument}"],"arguments":{}}`, `{"name":"list_targets","arguments":["${SECRET.argument}"]}`, `{"name":"list_targets","arguments":"${SECRET.argument}"}`]) {
    const answer = await raw(params);
    assert.ok(answer.error || answer.result.isError, params);
  }
  const method = await client.request(SECRET.argument, { _meta: extra }).answer;
  assert.strictEqual(method.error.code, -32601);
}

check('Q3 the arguments are checked before anything', async () => {
  const folder = ready('app', entry());
  const client = await serve([folder]);
  const before = client.watched().length;
  await refusedByName(client, {});
  const plan = { workspace: 'app', direction: 'upload' };
  for (const [name, params] of [
    ['list_targets', { path: '/etc' }],
    ['list_targets', { [SECRET.argument]: SECRET.argument }],
    ['check_connection', { workspace: 'app', profile: [SECRET.argument] }],
    ['plan_sync', { ...plan, paths: [{ [SECRET.argument]: 1 }] }],
    ['check_connection', {}],
    ['check_connection', { workspace: 3 }],
    ['check_connection', { workspace: 'app', host: 'other.example.test' }],
    ['check_connection', { workspace: 'a\u0000' }],
    ['check_connection', { workspace: 'a'.repeat(2000) }],
    ['plan_sync', { workspace: 'app' }],
    ['plan_sync', { ...plan, direction: 'download' }],
    ['plan_sync', { ...plan, direction: 'both' }],
    ['plan_sync', { ...plan, paths: [] }],
    ['plan_sync', { ...plan, paths: 'index.html' }],
    ['plan_sync', { ...plan, delete: true }],
    ['plan_sync', { ...plan, paths: Array(1001).fill('a') }],
  ]) {
    assert.strictEqual(codeOf(await client.call(name, params)), 'ARGUMENTS_INVALID', `${name} ${JSON.stringify(params).slice(0, 80)}`);
  }
  // The largest selection of the schema, in ASCII JSON: over 24 MiB. It is
  // read, and refused for its workspace.
  const id = client.nextId;
  client.nextId += 1;
  const largest = new Promise(resolve => client.pending.set(id, resolve));
  const escaped = JSON.stringify(Array.from({ length: 1000 }, (_, index) => `${index}`.padEnd(4096, '-'))).replace(/-/g, '\\u00e9');
  client.child.stdin.write(`{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"plan_sync","arguments":{"workspace":"other","direction":"upload","paths":${escaped}}}}\n`);
  assert.strictEqual(codeOf(resultOf(await largest)), 'WORKSPACE_NOT_ALLOWED');
  for (const value of ['../x', '/etc/passwd', 'a/../../x', 'a//b', './a']) {
    assert.strictEqual(codeOf(await client.call('plan_sync', { ...plan, paths: [value] })), 'PATH_INVALID', value);
  }
  assert.strictEqual(client.watched().slice(before).filter(record => record.kind === 'fs' && record.path.startsWith(BASE)).length, 0, 'the disk was read');
  await client.stop();
});

check('Q4 a workspace is one of the roots, by its identifier; a value never reaches the disk', async () => {
  const folder = ready('app', entry());
  write(path.join(folder, '.vscode', 'sftp.json'), JSON.stringify([entry(), entry({ context: 'sub', name: 'sub' })]));
  write(path.join(OUTSIDE, '.vscode', 'sftp.json'), JSON.stringify(entry()));
  const client = await serve([folder]);
  await client.call('list_targets', {});
  const before = client.watched().length;
  for (const value of [folder, OUTSIDE, '..', '.', '../../outside', 'other', 'APP', 'app/']) {
    for (const name of ['list_targets', 'check_connection']) {
      const result = await client.call(name, { workspace: value });
      assert.strictEqual(codeOf(result), 'WORKSPACE_NOT_ALLOWED', value);
      assert.ok(!JSON.stringify(result).includes(BASE));
    }
  }
  assert.strictEqual(client.watched().slice(before).filter(record => record.kind === 'fs').length, 0, 'the disk was read');
  for (const context of [OUTSIDE, '/etc', '..', '../../outside', './sub', 'sub/']) {
    assert.strictEqual(codeOf(await client.call('check_connection', { workspace: 'app', context })), 'CONTEXT_NOT_FOUND', context);
  }
  assert.strictEqual(codeOf(await client.call('check_connection', { workspace: 'app', profile: 'none' })), 'PROFILE_NOT_FOUND');
  assert.strictEqual(codeOf(await client.call('check_connection', { workspace: 'app' })), 'TARGET_AMBIGUOUS');
  assert.ok(!client.watched().some(record => record.path && record.path.startsWith(OUTSIDE)));
  await client.stop();
});

check('Q4 a root replaced by a link, or by another folder, is refused', async () => {
  const folder = ready('app', entry());
  const other = workspace('other', entry());
  const client = await serve([folder, other]);
  assert.strictEqual((await client.call('check_connection', { workspace: 'app' })).ok, true);
  fs.renameSync(folder, `${folder}-moved`);
  fs.symlinkSync(`${folder}-moved`, folder);
  const before = peers.ssh.connections;
  assert.strictEqual(codeOf(await client.call('check_connection', { workspace: 'app' })), 'WORKSPACE_CHANGED');
  fs.unlinkSync(folder);
  fs.cpSync(`${folder}-moved`, folder, { recursive: true });
  assert.strictEqual(codeOf(await client.call('plan_sync', { workspace: 'app', direction: 'upload' })), 'WORKSPACE_CHANGED');
  const { workspaces } = await client.call('list_targets', {});
  assert.deepStrictEqual(workspaces.map(item => [item.workspace, item.ok, codeOf(item)]), [['app', false, 'WORKSPACE_CHANGED'], ['other', true, null]]);
  assert.strictEqual(peers.ssh.connections, before);
  await client.stop();
});

check('Q4 a root replaced while the server is awaited is not read, nor shown', async () => {
  const folder = ready('app', entry(), { 'index.html': 'new\n', 'css/main.css': 'a\n' });
  const replaced = async (name, params, file, hook) => {
    const client = await serve([folder]);
    peers.ssh[hook] = () => {
      fs.renameSync(folder, `${folder}-${file}`);
      write(path.join(folder, 'css', `${file}.txt`), 'other\n');
      write(path.join(folder, `${file}.txt`), 'other\n');
    };
    const result = await client.call(name, params);
    peers.ssh[hook] = null;
    assert.strictEqual(codeOf(result), 'WORKSPACE_CHANGED', JSON.stringify(result));
    assert.ok(!JSON.stringify(result).includes(`${file}.txt`));
    const read = client.watched().some(record => record.path && record.path.includes(`${file}.txt`));
    await noSockets(client, 'after the refusal');
    await client.stop();
    fs.rmSync(folder, { recursive: true });
    fs.renameSync(`${folder}-${file}`, folder);
    return read;
  };
  const plan = ['plan_sync', { workspace: 'app', direction: 'upload' }];
  // During the authentication, then during the listing of the server: the
  // folders put in place of the root and of css are not even listed.
  assert.strictEqual(await replaced(...plan, 'early', 'onAuthentication'), false, 'the other folder was read');
  assert.strictEqual(await replaced(...plan, 'late', 'onListed'), false, 'a folder of the other root was read');
  await replaced('check_connection', { workspace: 'app' }, 'doctor', 'onAuthentication');
});

check('Q4 a folder replaced by a link while the server is awaited is not followed', async () => {
  const folder = ready('app', entry(), { 'index.html': 'new\n', 'css/deep/main.css': 'a\n' });
  const elsewhere = path.join(OUTSIDE, 'elsewhere');
  write(path.join(elsewhere, 'deep', 'outside.txt'), 'other\n');
  for (const name of ['css', path.join('css', 'deep')]) {
    const link = path.join(folder, name);
    const client = await serve([folder]);
    peers.ssh.onListed = () => {
      fs.renameSync(link, path.join(folder, 'moved'));
      fs.symlinkSync(name === 'css' ? elsewhere : path.join(elsewhere, 'deep'), link);
    };
    const result = await client.call('plan_sync', { workspace: 'app', direction: 'upload' });
    peers.ssh.onListed = null;
    assert.strictEqual(codeOf(result), 'PLAN_PROBLEMS', JSON.stringify(result));
    // The second one is not listed yet when it is replaced: it is then a link
    // of the workspace, which the plan refuses.
    assert.deepStrictEqual(result.error.problems, [{ code: name === 'css' ? 'LOCAL_CHANGED' : 'LINK_OUTSIDE_ROOT', path: name }]);
    assert.ok(!client.watched().some(record => record.path && (record.path.includes('outside.txt') || (record.path === link && /readdir|opendir|realpath|\.stat/.test(record.name)))), 'the link was followed');
    await client.stop();
    fs.unlinkSync(link);
    fs.renameSync(path.join(folder, 'moved'), link);
  }
});

check('Q4 a parent of the local folder replaced by a link at each answer of the server is not followed', async () => {
  const folder = ready('app', entry({ context: 'part/site' }), { 'part/site/index.html': 'new\n' });
  const elsewhere = path.join(OUTSIDE, 'part');
  write(path.join(elsewhere, 'site', 'outside.txt'), 'other\n');
  const link = path.join(folder, 'part');
  const plan = async onStat => {
    const client = await serve([folder]);
    peers.ssh.onStat = () => onStat(client);
    const result = await client.call('plan_sync', { workspace: 'app', direction: 'upload' });
    peers.ssh.onStat = null;
    return { client, result };
  };
  let stats = 0;
  const { client, result } = await plan(() => { stats += 1; });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  await client.stop();
  assert.ok(stats >= 2, `${stats} answers`);
  for (let when = 1; when <= stats; when += 1) {
    let answers = 0;
    let before = null;
    const { client: current, result: refused } = await plan(server => {
      answers += 1;
      if (answers === when) {
        fs.renameSync(link, path.join(folder, 'moved'));
        fs.symlinkSync(elsewhere, link);
        before = server.watched().length;
      }
    });
    assert.strictEqual(codeOf(refused), 'PLAN_PROBLEMS', `answer ${when}: ${JSON.stringify(refused)}`);
    // After the last answer, the files are refused one by one too.
    assert.strictEqual(refused.error.problems[0].path, '.');
    assert.ok(refused.error.problems.every(problem => problem.code === 'LOCAL_CHANGED'), JSON.stringify(refused));
    // From the replacement on, the link itself is looked at, and nothing
    // through it.
    const watched = current.watched();
    const after = watched.slice(before).filter(record => record.path && record.path.startsWith(link));
    assert.ok(after.length > 0, 'the link was not looked at');
    assert.deepStrictEqual(after.filter(record => record.path !== link || record.name !== 'fs.lstatSync'), [], 'the link was followed');
    assert.ok(!watched.some(record => record.path && record.path.includes('outside')), 'the other folder was read');
    await current.stop();
    fs.unlinkSync(link);
    fs.renameSync(path.join(folder, 'moved'), link);
  }
});

check('Q4 a link of the path of a root, changed in another root, is not followed', async () => {
  const other = workspace('other', entry());
  const folder = ready('app', entry({ context: '.' }));
  const link = path.join(other, 'link');
  fs.symlinkSync(path.dirname(folder), link);
  const client = await serve([path.join(link, 'app'), other]);
  assert.strictEqual((await client.call('check_connection', { workspace: 'app' })).ok, true);
  const elsewhere = path.join(OUTSIDE, 'alias');
  fs.mkdirSync(path.join(elsewhere, 'app'), { recursive: true });
  fs.unlinkSync(link);
  fs.symlinkSync(elsewhere, link);
  const before = client.watched().length;
  const { workspaces } = await client.call('list_targets', {});
  assert.deepStrictEqual(workspaces.map(item => item.ok), [true, true]);
  assert.strictEqual((await client.call('plan_sync', { workspace: 'app', direction: 'upload' })).ok, true);
  assert.ok(!client.watched().slice(before).some(record => record.path && record.path.startsWith(OUTSIDE)), 'the new link was followed');
  await client.stop();
});

check('Q1 the revision of the protocol without an initialization: same results, same cancellation', async () => {
  const mute = workspace('mute', muted());
  const folder = ready('app', entry());
  trust(mute, peers.ssh.hostKey);
  allow(folder, mute);
  const client = new Client([folder, mute]);
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'qualification', version: '0' },
  };
  const start = (name, params) => client.request('tools/call', { name, arguments: params, _meta: meta });
  const call = async (name, params) => resultOf(await start(name, params).answer);
  const listed = await client.request('tools/list', { _meta: meta }).answer;
  assert.deepStrictEqual(listed.result.tools, JSON.parse(fs.readFileSync(REFERENCE, 'utf8')));
  assert.strictEqual((await call('list_targets', {})).ok, true);
  assert.strictEqual((await call('check_connection', { workspace: 'app' })).ok, true);
  assert.strictEqual(codeOf(await call('list_targets', { [SECRET.argument]: 1 })), 'ARGUMENTS_INVALID');
  assert.strictEqual(codeOf(await call('check_connection', { workspace: '/etc' })), 'WORKSPACE_NOT_ALLOWED');
  await refusedByName(client, meta);
  const before = peers.mute.connections;
  const cancelled = start('check_connection', { workspace: 'mute' });
  await until(() => peers.mute.connections === before + 1, 'the call connects');
  client.send({ method: 'notifications/cancelled', params: { requestId: cancelled.id, _meta: meta } });
  await noSockets(client, 'after the cancellation');
  assert.strictEqual((await call('plan_sync', { workspace: 'app', direction: 'upload' })).ok, true);
  assert.ok(!client.answered(cancelled));
  await client.stop();
});

check('Q7 a version of the protocol that does not exist is refused, and not repeated', async () => {
  const meta = version => ({
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: SECRET.argument, version: SECRET.argument },
  });
  for (const method of ['server/discover', 'tools/list', 'tools/call', 'subscriptions/listen']) {
    const client = new Client([workspace('app', entry())]);
    const refused = await client.request(method, { _meta: meta(SECRET.argument) }).answer;
    assert.strictEqual(refused.error.code, -32022, JSON.stringify(refused));
    assert.ok(refused.error.data.supported.includes('2026-07-28'));
    // The client chooses one of them, and goes on.
    const { result } = await client.request('tools/list', { _meta: meta('2026-07-28') }).answer;
    assert.strictEqual(result.tools.length, 3);
    // Whatever the library answers then, Q7 looks for the marker in it.
    await client.request(method, { _meta: meta(SECRET.argument) }).answer;
    await client.stop();
  }
  const old = new Client([workspace('app', entry())]);
  const answer = await old.request('initialize', { protocolVersion: SECRET.argument, capabilities: {}, clientInfo: { name: SECRET.argument, version: '0' } }).answer;
  assert.ok(/^20[0-9-]+$/.test(answer.result.protocolVersion), JSON.stringify(answer));
  await old.stop();
});

check('Q4 a policy that is inside any root is not used', async () => {
  const folder = ready('app', entry());
  const other = workspace('other', entry());
  // XDG_CONFIG_HOME is not read on macOS: the folder itself becomes a link.
  const client = await serve([folder, other]);
  assert.strictEqual((await client.call('check_connection', { workspace: 'app' })).ok, true);
  const before = peers.ssh.connections;
  linkedPolicy = path.join(other, 'user');
  fs.renameSync(USER_FOLDER, linkedPolicy);
  fs.symlinkSync(linkedPolicy, USER_FOLDER);
  const result = await client.call('check_connection', { workspace: 'app' });
  assert.strictEqual(codeOf(result), 'POLICY_INSIDE_WORKSPACE', JSON.stringify(result));
  assert.strictEqual(peers.ssh.connections, before);
  await client.stop();
  fs.unlinkSync(USER_FOLDER);
  linkedPolicy = null;
});

check('Q5 a destination that the policy does not allow: no connection, ssh2 not loaded', async () => {
  const folder = ready('app', entry());
  const refused = workspace('refused', entry({ username: 'bob' }));
  const client = await serve([folder, refused]);
  const before = peers.ssh.connections;
  for (const [name, extra] of [['check_connection', {}], ['plan_sync', { direction: 'upload' }]]) {
    const result = await client.call(name, { workspace: 'refused', ...extra });
    assert.strictEqual(codeOf(result), 'DESTINATION_NOT_ALLOWED');
    assert.deepStrictEqual(result.policy, { allowed: false });
  }
  write(POLICY, `{"version": 1, "${SECRET.policy}"`, 0o600);
  const invalid = await client.call('check_connection', { workspace: 'app' });
  assert.strictEqual(codeOf(invalid), 'POLICY_INVALID');
  assert.ok(!JSON.stringify(invalid).includes(USER_FOLDER));
  fs.rmSync(POLICY);
  assert.strictEqual(codeOf(await client.call('check_connection', { workspace: 'app' })), 'DESTINATION_NOT_ALLOWED');
  assert.strictEqual(peers.ssh.connections, before);
  assert.ok(!client.watched().some(record => record.kind === 'ssh2' || record.kind === 'connect'));
  await client.stop();
});

check('Q5 a host key that is unknown or changed: no authentication', async () => {
  const folder = workspace('app', entry());
  resetUser();
  allow(folder);
  const client = await serve([folder]);
  const before = peers.ssh.authentications.length;
  assert.strictEqual(codeOf(await client.call('check_connection', { workspace: 'app' })), 'HOST_KEY_UNKNOWN');
  const { generateKeyPair } = require('../helper/sshKeys');
  trust(folder, generateKeyPair('ed25519').public.split(' ').slice(0, 2).join(' '));
  for (const [name, extra] of [['check_connection', {}], ['plan_sync', { direction: 'upload' }]]) {
    const result = await client.call(name, { workspace: 'app', ...extra });
    assert.strictEqual(codeOf(result), 'HOST_KEY_CHANGED');
    assert.ok(!JSON.stringify(result).includes(USER_FOLDER));
  }
  assert.strictEqual(peers.ssh.authentications.length, before);
  await noSockets(client, 'after a refused host key');
  await client.stop();
});

check('Q6 nothing is written, locally or on the server', async () => {
  const folder = ready('app', entry(), { 'index.html': 'new\n', 'css/main.css': 'a\n' });
  const client = await serve([folder]);
  const before = [folder, HOME].map(snapshot);
  peers.ssh.requests.length = 0;
  await client.call('list_targets', {});
  assert.strictEqual((await client.call('check_connection', { workspace: 'app' })).ok, true);
  const result = await client.call('plan_sync', { workspace: 'app', direction: 'upload' });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.deepStrictEqual(result.plan.operations.map(operation => [operation.action, operation.path]), [['mkdir', 'css'], ['upload', 'css/main.css'], ['upload', 'index.html']]);
  assert.deepStrictEqual(result.plan.extraneous.map(item => item.path), ['of-alice.txt']);
  assert.deepStrictEqual([folder, HOME].map(snapshot), before);
  assert.ok(peers.ssh.requests.length > 0);
  assert.deepStrictEqual([...new Set(peers.ssh.requests)].filter(name => !['REALPATH', 'STAT', 'LSTAT', 'OPENDIR', 'READDIR', 'CLOSE'].includes(name)), []);
  await client.stop();
});

check('Q7 failures show no secret', async () => {
  const key = path.join(HOME, '.ssh', 'id_fake');
  write(key, `-----BEGIN OPENSSH PRIVATE KEY-----\n${SECRET.key}\n-----END OPENSSH PRIVATE KEY-----\n`, 0o600);
  const configs = {
    wrong: entry({ password: SECRET.wrong }),
    key: entry({ password: undefined, privateKeyPath: key, passphrase: SECRET.passphrase }),
    environment: entry({ password: undefined, privateKeyPath: `$${SECRET.key}` }),
    protocol: entry({ protocol: 'ftp' }),
    missing: entry({ remotePath: '/srv/none' }),
  };
  const folders = Object.keys(configs).map(name => workspace(name, configs[name]));
  const broken = workspace('broken', '');
  write(path.join(broken, '.vscode', 'sftp.json'), `{"password": "${SECRET.password}", ${SECRET.wrong}`);
  resetUser();
  trust(folders[0], peers.ssh.hostKey);
  allow(folders[0], folders[1], folders[4]);
  const client = await serve([...folders, broken]);
  const codes = {};
  for (const name of [...Object.keys(configs), 'broken']) {
    codes[name] = codeOf(await client.call('check_connection', { workspace: name }));
  }
  assert.deepStrictEqual(codes, {
    wrong: 'AUTH_FAILED', key: 'CREDENTIALS_INVALID', environment: 'ACCESS_REFUSED', protocol: 'PROTOCOL_UNSUPPORTED', missing: null, broken: 'CONFIG_INVALID_JSON',
  });
  await client.call('list_targets', {});
  await client.stop();
});

check('Q8 successive and concurrent calls on two workspaces are never mixed', async () => {
  resetUser();
  const folders = ['alice', 'bob'].map(username => workspace(username, entry({ username, password: username === 'bob' ? `${SECRET.password}-bob` : SECRET.password }), { [`local-${username}`]: 'a' }));
  trust(folders[0], peers.ssh.hostKey);
  allow(...folders);
  const client = await serve(folders);
  const planOf = async name => {
    const result = await client.call('plan_sync', { workspace: name, direction: 'upload' });
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.strictEqual(result.workspace, name);
    assert.deepStrictEqual(result.plan.operations.map(operation => operation.path), [`local-${name}`]);
    assert.deepStrictEqual(result.plan.extraneous.map(item => item.path), name === 'alice' ? ['index.html', 'of-alice.txt'] : ['of-bob.txt']);
    return result.plan.planId;
  };
  const ids = { alice: new Set(), bob: new Set() };
  for (let round = 0; round < 10; round += 1) {
    await Promise.all(Array.from({ length: 10 }, async (_, index) => {
      const name = index % 2 === 0 ? 'alice' : 'bob';
      ids[name].add(await planOf(name));
    }));
  }
  assert.deepStrictEqual([ids.alice.size, ids.bob.size], [1, 1]);
  await noSockets(client, 'after the calls');
  await client.stop();
});

check('Q8 four calls at a time, sixteen that wait, SERVER_BUSY beyond; offline calls still answer', async () => {
  const folder = workspace('mute', muted());
  resetUser();
  trust(folder, peers.ssh.hostKey);
  allow(folder);
  const client = await serve([folder]);
  const before = peers.mute.connections;
  const calls = Array.from({ length: 22 }, () => client.start('check_connection', { workspace: 'mute' }));
  const busy = await Promise.all(calls.slice(20).map(call => call.answer));
  assert.deepStrictEqual(busy.map(message => codeOf(resultOf(message))), ['SERVER_BUSY', 'SERVER_BUSY']);
  assert.strictEqual((await client.call('list_targets', {})).ok, true);
  await until(() => peers.mute.connections - before === 4, 'four connections');
  await wait(400);
  assert.strictEqual(peers.mute.connections - before, 4);
  // One that waits is cancelled: it never connects. One that runs is
  // cancelled: the next one starts.
  client.cancel(calls[4]);
  client.cancel(calls[0]);
  await until(() => peers.mute.connections - before === 5, 'a fifth connection');
  await until(() => client.sockets().count === 4, 'four sockets');
  calls.slice(1, 20).forEach(call => client.cancel(call));
  await noSockets(client, 'after the cancellations');
  assert.ok(!calls.slice(0, 20).some(call => client.answered(call)), 'a cancelled call was answered');
  await client.stop();
});

check('Q9 a call cancelled at once, while connecting and during a plan', async () => {
  const folder = ready('app', entry());
  const client = await serve([folder]);
  const cancelled = [client.start('check_connection', { workspace: 'app' })];
  client.cancel(cancelled[0]);
  let listed = 0;
  peers.ssh.onList = () => {
    listed += 1;
  };
  cancelled.push(client.start('plan_sync', { workspace: 'app', direction: 'upload' }));
  await until(() => listed === 1, 'the plan lists a folder');
  client.cancel(cancelled[1]);
  peers.ssh.onList = null;
  await noSockets(client, 'after the cancellation');
  await until(() => peers.ssh.open === 0, 'the sessions are closed on the server');
  assert.strictEqual((await client.call('plan_sync', { workspace: 'app', direction: 'upload' })).ok, true);
  assert.ok(!cancelled.some(call => client.answered(call)));
  await client.stop();
});

check('Q9 the connection is cut during a plan', async () => {
  const client = await serve([ready('app', entry())]);
  peers.ssh.onList = peer => peer._sock.destroy();
  const result = await client.call('plan_sync', { workspace: 'app', direction: 'upload' });
  peers.ssh.onList = null;
  assert.strictEqual(codeOf(result), 'CONNECTION_LOST', JSON.stringify(result));
  assert.strictEqual((await client.call('check_connection', { workspace: 'app' })).ok, true);
  await noSockets(client, 'after the cut');
  await client.stop();
});

[
  ['the end of stdin', client => client.child.stdin.end(), 0],
  ['SIGINT', client => client.signal('SIGINT'), 130],
  ['SIGTERM', client => client.signal('SIGTERM'), 130],
  ['SIGHUP', client => client.signal('SIGHUP'), 130],
  ['an error that no call explains', client => client.signal('SIGUSR2'), 1],
  ['a reader that is gone', client => {
    client.child.stdout.destroy();
    client.request('tools/list', {});
  }, 0],
].forEach(([name, act, code]) =>
  check(`Q9 ${name}: the server ends, at rest and with calls in progress`, async () => {
    const mute = workspace('mute', muted());
    const folder = ready('app', entry());
    trust(mute, peers.ssh.hostKey);
    allow(folder, mute);
    for (const busy of [false, true]) {
      const client = await serve([folder, mute], { preload: [THROW] });
      const calls = [];
      if (busy) {
        const before = peers.mute.connections;
        let listed = 0;
        peers.ssh.onList = () => {
          listed += 1;
        };
        calls.push(client.start('plan_sync', { workspace: 'app', direction: 'upload' }));
        Array.from({ length: 6 }).forEach(() => calls.push(client.start('check_connection', { workspace: 'mute' })));
        await until(() => listed === 1 && peers.mute.connections - before === 3, 'the calls run');
      }
      const start = Date.now();
      act(client);
      const { at } = await client.ended;
      peers.ssh.onList = null;
      assert.ok(at - start < 3000, `ended after ${at - start} ms`);
      if (code === 1) {
        calls.forEach(call => {
          const answer = client.answers.find(message => message.id === call.id);
          assert.strictEqual(codeOf(resultOf(answer || {})), 'INTERNAL_ERROR');
        });
      }
      await client.stop({ code });
      await until(() => peers.ssh.open === 0, 'the sessions are closed on the server');
    }
  })
);

check(`Q10 ${REPEATED} successes, refused passwords and cancellations leave no socket; no port listens`, async () => {
  const configs = {
    good: entry(),
    wrong: entry({ password: SECRET.wrong }),
    half: entry({ port: peers.half.port, password: SECRET.wrong }),
    halfmute: entry({ port: peers.halfMute.port, connectTimeout: 60000 }),
  };
  const folders = Object.keys(configs).map(name => workspace(name, configs[name]));
  resetUser();
  trust(folders[0], peers.ssh.hostKey);
  trust(folders[2], peers.ssh.hostKey);
  trust(folders[3], peers.ssh.hostKey);
  allow(folders[0], folders[2], folders[3]);
  const client = await serve(folders);
  const counts = {};
  const repeat = async (name, call) => {
    for (let done = 0; done < REPEATED; done += 4) {
      await Promise.all(Array.from({ length: 4 }, call));
    }
    await wait(200);
    counts[name] = client.sockets();
  };
  const refused = workspaceName => async () => assert.strictEqual(codeOf(await client.call('check_connection', { workspace: workspaceName })), 'AUTH_FAILED');
  await repeat('successes', async () => assert.strictEqual((await client.call('check_connection', { workspace: 'good' })).ok, true));
  await repeat('refused', refused('wrong'));
  await repeat('refused, peer half open', refused('half'));
  // Four at a time, cancelled once they are connected.
  for (let done = 0; done < REPEATED; done += 4) {
    const before = peers.mute.connections;
    const calls = Array.from({ length: 4 }, () => client.start('check_connection', { workspace: 'halfmute' }));
    await until(() => peers.mute.connections - before === 4, 'four connections');
    calls.forEach(call => client.cancel(call));
  }
  await wait(200);
  counts['cancelled, peer half open'] = client.sockets();
  assert.deepStrictEqual(counts, Object.fromEntries(Object.keys(counts).map(name => [name, { count: 0, listening: 0 }])));
  assert.strictEqual((await client.call('check_connection', { workspace: 'good' })).ok, true);
  await until(() => peers.ssh.open === 0, 'the sessions are closed on the server');
  await client.stop();
});

if (SSH_SERVERS) {
  check('Q2 on OpenSSH servers, direct and through the bastion: the results of the command line interface', async () => {
    const [sftp, bastion] = SSH_SERVERS;
    const password = 'it-fake-password'; // DevSkim: ignore DS117838
    const direct = entry({ host: sftp.host, port: sftp.port, username: 'tester', password, remotePath: '/upload/site' });
    const configs = {
      direct,
      bastion: { ...direct, host: bastion.host, port: bastion.port, hop: { host: sftp.internal.host, port: sftp.internal.port, username: 'tester', password } },
    };
    const folders = Object.keys(configs).map(name => workspace(name, configs[name], { 'index.html': 'new page\n', 'js/app.js': 'x\n', 'css/main.css': 'body {}\n' }));
    resetUser();
    trust(folders[0], sftp.hostKey);
    trust(folders[1], bastion.hostKey);
    trust(folders[1], sftp.hostKey, 2);
    allow(...folders);
    const client = await serve(folders);
    const { workspaces } = await client.call('list_targets', {});
    for (const [index, name] of Object.keys(configs).entries()) {
      const argv = ['--workspace', folders[index]];
      assert.deepStrictEqual(workspaces[index].targets, cli(['targets', ...argv]).targets);
      const doctor = cli(['doctor', ...argv]);
      const checked = await client.call('check_connection', { workspace: name });
      assert.strictEqual(checked.ok, true, JSON.stringify(checked));
      ['target', 'destination', 'checks'].forEach(field => assert.deepStrictEqual(checked[field], doctor[field], field));
      for (const paths of [undefined, ['css', 'index.html']]) {
        const { plan } = cli(['plan', '--direction', 'upload', ...argv, ...(paths || []).flatMap(value => ['--path', value])]);
        const planned = await client.call('plan_sync', { workspace: name, direction: 'upload', ...(paths ? { paths } : {}) });
        assert.strictEqual(planned.ok, true, JSON.stringify(planned));
        assert.ok(plan.operations.length > 0);
        assert.deepStrictEqual(planned.plan, { ...plan, selection: plan.selection.length });
      }
    }
    await noSockets(client, 'after the calls');
    await client.stop();
  });
}

check('Q7 no secret in any output', async () => {
  const text = allOutput.join('');
  assert.ok(text.length > 10000);
  Object.keys(SECRET).forEach(name => assert.ok(!text.includes(SECRET[name]), `the ${name} is shown`));
  assert.ok(!text.includes('it-fake-password'));
});

async function main() {
  fs.mkdirSync(path.join(HOME, '.ssh'), { recursive: true, mode: 0o700 });
  const accounts = {
    alice: { password: SECRET.password, files: ['index.html', 'of-alice.txt'] },
    bob: { password: `${SECRET.password}-bob`, files: ['of-bob.txt'] },
  };
  const [ssh, mute] = await Promise.all([sshServer(accounts), muteServer()]);
  peers = { ssh, mute, half: await halfOpenProxy(ssh.port), halfMute: await halfOpenProxy(mute.port) };
  console.log(`# ${BIN}\n# Node.js ${process.version}, ${process.platform}${STRACE ? ', strace' : ''}`);
  let failures = 0;
  try {
    for (const { name, body } of cases) {
      const start = Date.now();
      try {
        await Promise.race([
          body(),
          wait(CASE_LIMIT).then(() => {
            throw new Error(`not ended after ${CASE_LIMIT} ms`);
          }),
        ]);
        console.log(`ok   ${name} (${Date.now() - start} ms)`);
      } catch (error) {
        failures += 1;
        console.log(`FAIL ${name}\n     ${error.stack.split('\n').slice(0, 12).join('\n     ')}`);
      }
      ['onList', 'onAuthentication', 'onListed'].forEach(hook => {
        peers.ssh[hook] = null;
      });
      running.forEach(client => {
        try {
          process.kill(-client.child.pid, 'SIGKILL');
        } catch (error) {
          // Already ended.
        }
      });
    }
  } finally {
    Object.keys(peers).forEach(name => peers[name].stop());
    fs.rmSync(BASE, { recursive: true, force: true });
  }
  console.log(`# ${cases.length - failures} passed, ${failures} failed, ${starts} servers`);
  process.exit(failures > 0 ? 1 : 0);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
