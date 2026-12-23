// pigeon plan with a fake connection: real local and remote folders, the
// remote one read through a remote file system that reads the disk and
// refuses any change.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { Client } = require('ssh2');

const mockCreateConnection = jest.fn();
// How many times a registry of modules loaded connection.ts (and so ssh2),
// and the planner.
let mockConnectionLoads = 0;
let mockPlannerLoads = 0;
jest.mock('../../src/cli/connection', () => {
  mockConnectionLoads += 1;
  const actual = jest.requireActual('../../src/cli/connection');
  return { ...actual, createConnection: (...args) => mockCreateConnection(...args) };
});
jest.mock('../../src/core/sync/syncPlan', () => {
  mockPlannerLoads += 1;
  return jest.requireActual('../../src/core/sync/syncPlan');
});

const { run } = require('../../src/cli/run');
const { parseCommandLine } = require('../../src/cli/args');
const EndEvent = require('../../src/core/endEvent').default;
const LocalRemoteFs = require('../helper/localRemoteFs').default;
const { generateKeyPair } = require('../helper/sshKeys');
const { fingerprintOf } = require('../../src/core/hostKeys/fingerprint');

const hostKey = generateKeyPair('ed25519').public;
const fingerprint = key => fingerprintOf(Buffer.from(key.split(' ')[1], 'base64'));
const SECRET = 'fake-plan-secret';
const CHANGES = ['open', 'mkdir', 'ensureDir', 'chmod', 'symlink', 'unlink', 'rmdir', 'rename', 'renameAtomic', 'put', 'futimes', 'get', 'readFile'];
const TIME = new Date('2026-01-02T03:04:05Z');
const realOpen = fs.promises.open;

// The client of a fake connection: its end, as the core gives it.
class FakeClient {
  constructor() {
    this.ending = new EndEvent();
    this.isClosed = false;
  }

  onEnd(listener) {
    return this.ending.on(listener);
  }

  close() {
    if (!this.isClosed) {
      this.isClosed = true;
      this.ending.emit(new Error('closed'));
    }
  }
}

function build(root, tree) {
  Object.keys(tree).forEach(name => {
    const value = tree[name];
    const fsPath = path.join(root, name);
    if (typeof value === 'string') {
      fs.writeFileSync(fsPath, value);
      fs.utimesSync(fsPath, TIME, TIME);
    } else if (value.link !== undefined) {
      fs.symlinkSync(value.link, fsPath);
    } else {
      fs.mkdirSync(fsPath);
      build(fsPath, value);
    }
  });
}

// Every path of a folder with its type, content, mode and modification time.
function snapshot(root) {
  const result = [];
  const walk = dir => {
    fs.readdirSync(dir).sort().forEach(name => {
      const fsPath = path.join(dir, name);
      const stats = fs.lstatSync(fsPath);
      const content = stats.isFile() ? fs.readFileSync(fsPath, 'base64') : stats.isSymbolicLink() ? fs.readlinkSync(fsPath) : '';
      result.push([path.relative(root, fsPath), stats.mode, stats.mtimeMs, content].join(' '));
      if (stats.isDirectory()) {
        walk(fsPath);
      }
    });
  };
  walk(root);
  return result;
}

describe('pigeon plan', () => {
  let base;
  let home;
  let workspace;
  let site;
  let remote;
  let connects;
  let client;
  let events;
  let side;

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-plan-spec-')));
    home = path.join(base, 'home');
    workspace = path.join(base, 'ws');
    site = path.join(workspace, 'site');
    remote = path.join(base, 'remote');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(site, { recursive: true });
    fs.mkdirSync(remote);
    jest.spyOn(os, 'homedir').mockReturnValue(home);
    connects = [];
    jest.spyOn(Client.prototype, 'connect').mockImplementation(cfg => connects.push(cfg));
    jest.spyOn(net, 'connect').mockImplementation(() => connects.push('net'));
    events = [];
    client = new FakeClient();
    side = new LocalRemoteFs(path, { client });
    CHANGES.forEach(name => {
      Object.defineProperty(side, name, {
        configurable: true,
        value: () => {
          throw new Error(`The remote file system was asked to ${name}`);
        },
      });
    });
    mockCreateConnection.mockReset();
    mockCreateConnection.mockImplementation(() => {
      throw new Error('no connection expected');
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    expect(connects).toEqual([]);
    fs.rmSync(base, { recursive: true, force: true });
  });

  const config = (extra = {}) => ({
    protocol: 'sftp',
    host: 'ssh.example.test',
    port: 2222,
    username: 'u',
    password: SECRET,
    context: 'site',
    remotePath: remote,
    connectTimeout: 1000,
    ...extra,
  });

  const execute = (argv, configuration, { interrupts } = {}) => {
    fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.vscode', 'sftp.json'), JSON.stringify(configuration));
    return run({ argv: argv.concat('--workspace', workspace), cwd: base, home, env: {}, nodeVersion: 'v22.18.0', platform: 'linux', interrupts });
  };

  const allow = async configuration => {
    const output = await execute(['targets', '--json'], configuration);
    const { id } = JSON.parse(output.stdout).targets[0].destination;
    const folder = path.join(home, '.config', 'pigeon-sync');
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.chmodSync(folder, 0o700);
    fs.writeFileSync(path.join(folder, 'destinations.json'), JSON.stringify({ version: 1, destinations: [{ id, allow: ['read'] }] }), { mode: 0o600 });
    const trusted = await execute(['trust', '--json', '--fingerprint', fingerprint(hostKey), '--key', hostKey], configuration);
    expect(trusted.exitCode).toBe(0);
    return id;
  };

  // A fake connection whose file system is `fileSystem`. As a real one, it
  // closes once, however many times it is asked to: the first close is noted.
  const connectWith = (fileSystem = side) => {
    mockCreateConnection.mockImplementation(() => {
      let closed = false;
      return {
        open: async () => {
          events.push('open');
          return fileSystem;
        },
        close: () => {
          if (!closed) {
            closed = true;
            events.push('close');
            client.close();
          }
        },
      };
    });
  };

  const plan = async (configuration, args = [], options) => {
    const output = await execute(['plan', '--json', '--direction', 'upload', ...args], configuration, options);
    expect(output.stderr).toBe('');
    expect(output.stdout).not.toContain(SECRET);
    return { exitCode: output.exitCode, doc: JSON.parse(output.stdout) };
  };

  const statuses = doc => doc.checks.map(check => `${check.check} ${check.status}${check.code ? ` ${check.code}` : ''}`);

  // Notes each open of a local file, after or before the close of the
  // connection.
  const watchOpens = () =>
    jest.spyOn(fs.promises, 'open').mockImplementation((file, ...rest) => {
      events.push(`open ${path.relative(site, String(file))}`);
      return realOpen.call(fs.promises, file, ...rest);
    });

  describe('the command line', () => {
    test.each([
      [['plan'], 'pigeon plan needs --direction upload'],
      [['plan', '--direction', 'download'], '--direction takes upload'],
      [['plan', '--direction', 'upload', '--direction', 'upload'], 'given more than once'],
      [['doctor', '--path', 'a'], 'is an option of pigeon plan only'],
      [['targets', '--direction', 'upload'], 'is an option of pigeon plan only'],
      [['plan', '--direction', 'upload', '--path', '../x'], 'is not a path inside the folder'],
      [['plan', '--direction', 'upload', '--path', '/etc'], 'is not a relative path'],
      [['plan', '--direction', 'upload', '--path', 'a//b'], 'is not a path inside the folder'],
      [['plan', '--direction', 'upload', '--path='], 'needs a value'],
    ])('%j: refused (64)', (argv, message) => {
      expect(() => parseCommandLine(argv)).toThrow(expect.objectContaining({ exitCode: 64, message: expect.stringContaining(message) }));
    });

    test('a path that is not valid: PATH_INVALID, without its value', () => {
      expect(() => parseCommandLine(['plan', '--direction', 'upload', '--path', 'ok', '--path', 'x/../../secret-name'])).toThrow(
        expect.objectContaining({ code: 'PATH_INVALID', exitCode: 64, message: expect.not.stringContaining('secret-name') })
      );
    });

    test('--path repeated: sorted, without duplicates nor contained paths', () => {
      expect(parseCommandLine(['plan', '--direction', 'upload', '--path', 'b/', '--path', 'a/x', '--path', 'a', '--path', 'b']).plan).toEqual({
        direction: 'upload',
        select: ['a', 'b'],
      });
      expect(parseCommandLine(['plan', '--direction', 'upload']).plan).toEqual({ direction: 'upload' });
    });

    test('an invalid path: refused before anything is read, without any connection', async () => {
      const output = await execute(['plan', '--json', '--direction', 'upload', '--path', '../x'], config());
      expect(output.exitCode).toBe(64);
      // A command line that is not valid names no command, as for the other
      // commands.
      expect(JSON.parse(output.stdout)).toMatchObject({ command: null, error: { code: 'PATH_INVALID' } });
      expect(mockCreateConnection).not.toHaveBeenCalled();
    });

    test('the arguments are read without loading ssh2 nor the planner', () => {
      jest.isolateModules(() => {
        const plannerLoads = mockPlannerLoads;
        const connectionLoads = mockConnectionLoads;
        require('../../src/cli/args').parseCommandLine(['plan', '--direction', 'upload', '--path', 'a']);
        expect(mockPlannerLoads).toBe(plannerLoads);
        expect(mockConnectionLoads).toBe(connectionLoads);
        expect(Object.keys(require.cache || {}).filter(name => /node_modules[\\/]ssh2[\\/]/.test(name))).toEqual([]);
      });
    });

    test('refuses Windows before reading the workspace', async () => {
      const output = await run({ argv: ['plan', '--json', '--direction', 'upload', '--workspace', path.join(base, 'none')], cwd: base, home, env: {}, nodeVersion: 'v22.18.0', platform: 'win32' });
      expect(output.exitCode).toBe(2);
      expect(JSON.parse(output.stdout).error).toMatchObject({ code: 'PLATFORM_UNSUPPORTED', message: expect.stringContaining('pigeon plan is not supported') });
    });
  });

  test('without a policy: refused (5), and neither ssh2 nor the planner is loaded', async () => {
    let exitCode;
    let doc;
    const connectionLoads = mockConnectionLoads;
    const plannerLoads = mockPlannerLoads;
    await jest.isolateModulesAsync(async () => {
      const isolated = require('../../src/cli/run');
      fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
      fs.writeFileSync(path.join(workspace, '.vscode', 'sftp.json'), JSON.stringify(config()));
      const output = await isolated.run({ argv: ['plan', '--json', '--direction', 'upload', '--workspace', workspace], cwd: base, home, env: {}, nodeVersion: 'v22.18.0', platform: 'linux' });
      exitCode = output.exitCode;
      doc = JSON.parse(output.stdout);
    });
    expect(exitCode).toBe(5);
    expect(doc.error.code).toBe('DESTINATION_NOT_ALLOWED');
    expect(mockConnectionLoads).toBe(connectionLoads);
    expect(mockPlannerLoads).toBe(plannerLoads);
    expect(statuses(doc)).toEqual([
      'configuration ok',
      'protocol ok',
      'policy failed DESTINATION_NOT_ALLOWED',
      'hostKeys skipped',
      'credentials skipped',
      'connection skipped',
      'plan skipped',
    ]);
  });

  test('several targets: TARGET_AMBIGUOUS, named after pigeon plan', async () => {
    const output = await execute(['plan', '--json', '--direction', 'upload'], [config(), config({ context: 'other' })]);
    expect(output.exitCode).toBe(2);
    expect(JSON.parse(output.stdout).error).toMatchObject({ code: 'TARGET_AMBIGUOUS', message: expect.stringContaining('pigeon plan needs exactly one target') });
  });

  test('a target that is not SFTP: PROTOCOL_UNSUPPORTED, named after pigeon plan', async () => {
    const output = await execute(['plan', '--json', '--direction', 'upload'], { protocol: 'ftp', host: 'h', username: 'u', password: SECRET, context: 'site', remotePath: '/r' });
    expect(JSON.parse(output.stdout).error).toMatchObject({ code: 'PROTOCOL_UNSUPPORTED', message: expect.stringContaining('pigeon plan connects only') });
  });

  describe('with a fake connection', () => {
    test('the plan of a folder: operations, extraneous files, remote state; nothing written; closed before any file is read', async () => {
      const configuration = config();
      const id = await allow(configuration);
      build(site, { 'a.txt': 'local a', dir: { 'b.txt': 'bb', ln: { link: '../a.txt' } }, same: 'same' });
      build(remote, { 'a.txt': 'old', 'only-remote.txt': 'x', same: 'same', extra: { 'c.txt': 'c' } });
      fs.utimesSync(path.join(remote, 'a.txt'), new Date('2027-01-01T00:00:00Z'), new Date('2027-01-01T00:00:00Z'));
      const before = [snapshot(site), snapshot(remote)];
      connectWith();
      watchOpens();
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(0);
      expect(doc).toMatchObject({ schemaVersion: 1, command: 'plan', ok: true, exitCode: 0 });
      expect(statuses(doc)).toEqual(['configuration ok', 'protocol ok', 'policy ok', 'hostKeys ok', 'credentials ok', 'connection ok', 'plan ok']);
      expect(doc.plan).toMatchObject({
        planVersion: 1,
        direction: 'upload',
        destination: id,
        localRoot: site,
        remoteRoot: remote,
        selection: [],
        createRemoteRoot: false,
        extraneous: [
          { path: 'extra', type: 'directory' },
          { path: 'only-remote.txt', type: 'file' },
        ],
        skipped: [],
      });
      expect(doc.plan.planId).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(doc.plan.operations.map(op => [op.action, op.path, op.type])).toEqual([
        ['upload', 'a.txt', 'file'],
        ['mkdir', 'dir', undefined],
        ['upload', 'dir/b.txt', 'file'],
        ['upload', 'dir/ln', 'symlink'],
      ]);
      expect(doc.plan.operations[0]).toMatchObject({ size: 7, remote: { type: 'file', size: 3 }, remoteNewer: true });
      expect(doc.plan.operations[3]).toMatchObject({ linkTarget: '../a.txt', remote: null });
      expect([snapshot(site), snapshot(remote)]).toEqual(before);
      // One close, before the files are read for their digests.
      expect(events.filter(event => event === 'close')).toHaveLength(1);
      expect(events.indexOf('close')).toBeLessThan(events.indexOf('open a.txt'));
      expect(events.indexOf('close')).toBeLessThan(events.indexOf('open dir/b.txt'));
    });

    test('the same files give the same planId; a changed byte, local or remote, another one', async () => {
      const configuration = config();
      await allow(configuration);
      build(site, { 'a.txt': 'aaa' });
      build(remote, { 'a.txt': 'bbb' });
      // Older on the server: the planner uploads the file.
      const older = new Date('2025-01-01T00:00:00Z');
      fs.utimesSync(path.join(remote, 'a.txt'), older, older);
      const planId = async () => {
        client = new FakeClient();
        side = new LocalRemoteFs(path, { client });
        connectWith(side);
        const { exitCode, doc } = await plan(configuration);
        expect(exitCode).toBe(0);
        expect(doc.plan.operations.map(op => op.path)).toEqual(['a.txt']);
        return doc.plan.planId;
      };
      const first = await planId();
      expect(await planId()).toBe(first);
      fs.writeFileSync(path.join(site, 'a.txt'), 'aab');
      fs.utimesSync(path.join(site, 'a.txt'), TIME, TIME);
      const local = await planId();
      expect(local).not.toBe(first);
      fs.writeFileSync(path.join(remote, 'a.txt'), 'bbbb');
      fs.utimesSync(path.join(remote, 'a.txt'), older, older);
      expect(await planId()).not.toBe(local);
    });

    test('--path: only the selected file and folder', async () => {
      const configuration = config();
      await allow(configuration);
      build(site, { 'a.txt': 'a', 'b.txt': 'b', dir: { 'c.txt': 'c' }, other: { 'd.txt': 'd' } });
      build(remote, { 'z.txt': 'z' });
      connectWith();
      const { exitCode, doc } = await plan(configuration, ['--path', 'dir', '--path', 'a.txt']);
      expect(exitCode).toBe(0);
      expect(doc.plan.selection).toEqual(['a.txt', 'dir']);
      expect(doc.plan.operations.map(op => op.path)).toEqual(['a.txt', 'dir', 'dir/c.txt']);
      expect(doc.plan.extraneous).toEqual([]);
    });

    test('a selected path that does not exist: PLAN_PROBLEMS (4)', async () => {
      const configuration = config();
      await allow(configuration);
      build(site, { 'a.txt': 'a' });
      connectWith();
      const { exitCode, doc } = await plan(configuration, ['--path', 'missing']);
      expect(exitCode).toBe(4);
      expect(doc.error).toMatchObject({ code: 'PLAN_PROBLEMS', problems: [{ code: 'PATH_NOT_FOUND', path: 'missing' }] });
      expect(doc.plan).toBeUndefined();
      expect(statuses(doc).slice(-1)).toEqual(['plan failed PLAN_PROBLEMS']);
    });

    test.each([
      ['absolute', '/etc/hosts'],
      ['that goes up', '../../outside'],
    ])('a local link %s: LINK_OUTSIDE_ROOT (4)', async (name, target) => {
      const configuration = config();
      await allow(configuration);
      build(site, { l: { link: target } });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(4);
      expect(doc.error.problems).toEqual([{ code: 'LINK_OUTSIDE_ROOT', path: 'l' }]);
    });

    test('a file excluded by the ignore setting: not planned, never opened', async () => {
      const configuration = config({ ignore: ['secret.env'] });
      await allow(configuration);
      build(site, { 'secret.env': 'TOKEN', 'a.txt': 'a' });
      connectWith();
      watchOpens();
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(0);
      expect(doc.plan.operations.map(op => op.path)).toEqual(['a.txt']);
      expect(events.filter(event => event.includes('secret.env'))).toEqual([]);
    });

    test('a missing remote root: createRemoteRoot', async () => {
      const configuration = config({ remotePath: path.join(remote, 'new') });
      await allow(configuration);
      build(site, { 'a.txt': 'a' });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(0);
      expect(doc.plan).toMatchObject({ createRemoteRoot: true, remoteRoot: path.join(remote, 'new') });
    });

    test.each([
      ['a link', 'link', ''],
      ['a link written with a final /', 'link', '/'],
      ['a file', 'file', ''],
    ])('a remote root that is %s: PLAN_CONFLICT (4), each problem of the planner', async (name, kind, suffix) => {
      const root = path.join(remote, 'root');
      if (kind === 'link') {
        fs.mkdirSync(path.join(remote, 'real'));
        fs.symlinkSync('real', root);
      } else {
        fs.writeFileSync(root, 'x');
      }
      const configuration = config({ remotePath: root + suffix });
      await allow(configuration);
      build(site, { 'a.txt': 'a' });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(4);
      expect(doc.error).toMatchObject({ code: 'PLAN_CONFLICT', problems: [{ code: 'CONFLICT', message: expect.stringContaining(root) }] });
    });

    // Notes each local read (lstat, listing, open) under `folder`.
    const watchLocal = folder => {
      const seen = [];
      const note = name => (original, object) =>
        jest.spyOn(object, name).mockImplementation((file, ...rest) => {
          if (path.resolve(String(file)).startsWith(folder)) {
            seen.push(`${name} ${path.relative(folder, String(file))}`);
          }
          return original.call(object, file, ...rest);
        });
      note('lstat')(fs.lstat, fs);
      note('readdir')(fs.readdir, fs);
      note('open')(fs.promises.open, fs.promises);
      return seen;
    };

    test('a local root changed since the evaluation of the workspace: LOCAL_CHANGED at the root (4), the new folder never read', async () => {
      fs.mkdirSync(path.join(workspace, 'one'));
      fs.mkdirSync(path.join(workspace, 'two'));
      fs.symlinkSync('one', path.join(workspace, 'entry'));
      const configuration = config({ context: 'entry' });
      await allow(configuration);
      build(path.join(workspace, 'two'), { 'a.txt': 'a', sub: { 'b.txt': 'b' } });
      const seen = watchLocal(path.join(workspace, 'two'));
      const lists = [];
      const list = side.list;
      Object.defineProperty(side, 'list', {
        value(dir, ...rest) {
          lists.push(dir);
          return list.call(this, dir, ...rest);
        },
      });
      mockCreateConnection.mockImplementation(() => ({
        open: async () => {
          fs.unlinkSync(path.join(workspace, 'entry'));
          fs.symlinkSync('two', path.join(workspace, 'entry'));
          return side;
        },
        close: () => client.close(),
      }));
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(4);
      expect(doc.error.problems).toEqual([{ code: 'LOCAL_CHANGED', path: '.' }]);
      expect(seen).toEqual([]);
      expect(lists).toEqual([]);
    });

    test('a link of the context redirected while the plan reads: the folder that the workspace check found is planned, the new one never read', async () => {
      fs.mkdirSync(path.join(workspace, 'one'));
      fs.mkdirSync(path.join(workspace, 'two'));
      fs.symlinkSync('one', path.join(workspace, 'entry'));
      const configuration = config({ context: 'entry', ignore: ['secret.env'] });
      await allow(configuration);
      build(path.join(workspace, 'one'), { 'a.txt': 'a', 'secret.env': 's' });
      build(path.join(workspace, 'two'), { 'b.txt': 'b', sub: { 'c.txt': 'c' } });
      const seen = watchLocal(path.join(workspace, 'two'));
      const lstat = side.lstat;
      let redirected = false;
      Object.defineProperty(side, 'lstat', {
        value(...args) {
          if (!redirected) {
            redirected = true;
            fs.unlinkSync(path.join(workspace, 'entry'));
            fs.symlinkSync('two', path.join(workspace, 'entry'));
          }
          return lstat.apply(this, args);
        },
      });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(redirected).toBe(true);
      expect(exitCode).toBe(0);
      expect(doc.plan.localRoot).toBe(path.join(workspace, 'one'));
      expect(doc.plan.operations.map(op => op.path)).toEqual(['a.txt']);
      expect(seen).toEqual([]);
    });

    test.each([
      ['a link to another folder', 'link'],
      ['another folder', 'folder'],
    ])('the local root itself replaced by %s while the plan reads: LOCAL_CHANGED (4), no file of the new one read', async (name, kind) => {
      const configuration = config({ ignore: ['secret.env'] });
      await allow(configuration);
      build(site, { 'a.txt': 'a' });
      const other = path.join(base, 'other');
      fs.mkdirSync(other);
      build(other, { 'b.txt': 'b', 'secret.env': 's' });
      const opened = [];
      jest.spyOn(fs.promises, 'open').mockImplementation((file, ...rest) => {
        opened.push(String(file));
        return realOpen.call(fs.promises, file, ...rest);
      });
      const listed = [];
      const readdir = fs.readdir;
      jest.spyOn(fs, 'readdir').mockImplementation((dir, ...rest) => {
        listed.push(String(dir));
        return readdir.call(fs, dir, ...rest);
      });
      const lstat = side.lstat;
      let replaced = false;
      Object.defineProperty(side, 'lstat', {
        value(...args) {
          if (!replaced) {
            replaced = true;
            fs.renameSync(site, path.join(workspace, 'site.old'));
            if (kind === 'link') {
              fs.symlinkSync(other, site);
            } else {
              fs.renameSync(other, site);
            }
          }
          return lstat.apply(this, args);
        },
      });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(replaced).toBe(true);
      expect(exitCode).toBe(4);
      expect(doc.error.problems).toEqual([{ code: 'LOCAL_CHANGED', path: '.' }]);
      expect(opened.filter(file => !file.endsWith('sftp.json') && !file.includes('pigeon-sync'))).toEqual([]);
      // The folder put in place of the root is never listed.
      expect(listed).toEqual([]);
    });

    // What reads a path on the disk, apart from lstatSync, which the checks use.
    const READS = ['lstat', 'stat', 'readdir', 'readlink', 'realpath', 'access', 'open', 'opendir'];
    // Calls `seen(name, path)` before each read of the disk.
    const watchReads = seen => {
      const watch = (object, name) => {
        const original = object[name];
        const spy = jest.spyOn(object, name).mockImplementation((file, ...rest) => {
          seen(name, String(file));
          return original.call(object, file, ...rest);
        });
        return Object.assign(spy, { native: original.native });
      };
      READS.forEach(name => {
        watch(fs, name);
        watch(fs.promises, name);
      });
      READS.filter(name => name !== 'lstat').forEach(name => watch(fs, `${name}Sync`));
      const { native } = fs.realpath;
      fs.realpath.native = (file, ...rest) => {
        seen('realpath', String(file));
        return native(file, ...rest);
      };
    };

    test('each local read of the comparison comes just after a check of every folder from the root of the disk', async () => {
      const configuration = config({ context: 'site/nested' });
      await allow(configuration);
      build(site, { nested: { 'a.txt': 'a', dir: { deep: { 'b.txt': 'b' } } } });
      fs.symlinkSync('a.txt', path.join(site, 'nested', 'link'));
      build(remote, { dir: {} });
      fs.symlinkSync('a.txt', path.join(remote, 'link'));
      const planner = require('../../src/core/sync/syncPlan');
      let planning = false;
      let checked = new Set();
      const { planSync } = planner;
      jest.spyOn(planner, 'planSync').mockImplementation(async options => {
        planning = true;
        try {
          return await planSync(options);
        } finally {
          planning = false;
        }
      });
      const lstatSync = fs.lstatSync;
      jest.spyOn(fs, 'lstatSync').mockImplementation((file, ...rest) => {
        if (checked.size === 0) {
          // Nothing that waited is still in the same step.
          queueMicrotask(() => {
            checked = new Set();
          });
        }
        checked.add(String(file));
        return lstatSync.call(fs, file, ...rest);
      });
      const reads = [];
      const unchecked = [];
      watchReads((name, file) => {
        if (!planning || !file.startsWith(workspace)) {
          return;
        }
        reads.push(`${name} ${path.relative(site, file)}`);
        const last = name === 'readdir' ? file : path.dirname(file);
        for (let folder = last; folder !== path.dirname(folder); folder = path.dirname(folder)) {
          if (!checked.has(folder)) {
            unchecked.push(`${name} ${path.relative(site, file)}: ${folder}`);
          }
        }
      });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect([exitCode, doc.error]).toEqual([0, undefined]);
      expect(reads).toEqual(expect.arrayContaining(['readdir nested', 'readdir nested/dir', 'readdir nested/dir/deep', 'readlinkSync nested/link', 'lstat nested/dir/deep/b.txt']));
      expect(reads.filter(read => /^(realpath|stat|open|access)/.test(read))).toEqual([]);
      expect(unchecked).toEqual([]);
    });

    test('a parent of the local root replaced by a link while the server answers its first read: nothing is read through it', async () => {
      const configuration = config({ context: 'site/nested' });
      await allow(configuration);
      build(site, { nested: { 'a.txt': 'a' } });
      fs.mkdirSync(path.join(base, 'elsewhere'));
      build(path.join(base, 'elsewhere'), { nested: { 'b.txt': 'b' } });
      const lstat = side.lstat;
      let replaced = false;
      const reads = [];
      watchReads((name, file) => replaced && file.startsWith(site) && reads.push(`${name} ${file}`));
      Object.defineProperty(side, 'lstat', {
        // The local root is inspected at the same time, before this answer.
        async value(...args) {
          const stats = await lstat.apply(this, args);
          await new Promise(resolve => setTimeout(resolve, 50)); // DevSkim: ignore DS172411
          if (!replaced) {
            fs.renameSync(site, path.join(workspace, 'moved'));
            fs.symlinkSync(path.join(base, 'elsewhere'), site);
            replaced = true;
          }
          return stats;
        },
      });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(replaced).toBe(true);
      expect(exitCode).toBe(4);
      expect(doc.error.problems).toEqual([{ code: 'LOCAL_CHANGED', path: '.' }]);
      expect(reads).toEqual([]);
    });

    test('the checks of many local folders at once leave turns to the answers of the server', async () => {
      const { identityOfFolder, openLocalDoor } = require('../../src/cli/localDoor');
      const localFs = require('../../src/core/localFs').default;
      const door = openLocalDoor({ localFs, root: site, rootId: identityOfFolder(site), checkWanted: () => undefined, changed: folder => new Error(folder) });
      const lstatSync = fs.lstatSync;
      jest.spyOn(fs, 'lstatSync').mockImplementation((file, ...rest) => {
        // A slow disk: 2 ms for each check of the root.
        const until = Date.now() + (String(file) === site ? 2 : 0);
        while (Date.now() < until);
        return lstatSync.call(fs, file, ...rest);
      });
      let turns = 0;
      let done = false;
      const count = () => {
        turns += 1;
        if (!done) {
          setImmediate(count);
        }
      };
      setImmediate(count);
      await Promise.all(Array.from({ length: 50 }, () => door.fs.lstat(site)));
      done = true;
      expect(turns).toBeGreaterThanOrEqual(5);
    });

    test('interrupted while a local folder is listed: its entries are not looked at', async () => {
      const configuration = config();
      await allow(configuration);
      build(site, { dir: { 'b.txt': 'b', deep: {} } });
      let interrupt;
      const interrupts = {
        subscribe(handler) {
          interrupt = handler;
          return () => undefined;
        },
      };
      const readdir = fs.readdir;
      const reads = [];
      let answer;
      watchReads((name, file) => answer && file.startsWith(site) && reads.push(`${name} ${file}`));
      const watched = fs.readdir;
      fs.readdir = (dir, callback) => {
        if (String(dir) === path.join(site, 'dir')) {
          answer = () => new Promise(resolve => readdir.call(fs, dir, (...result) => resolve(callback(...result))));
          interrupt('signal');
          return undefined;
        }
        return watched(dir, callback);
      };
      connectWith();
      try {
        const { exitCode, doc } = await plan(configuration, [], { interrupts });
        expect(exitCode).toBe(130);
        expect(doc.error.code).toBe('CANCELLED');
        await answer();
        await new Promise(resolve => setTimeout(resolve, 50)); // DevSkim: ignore DS172411
        expect(reads).toEqual([]);
      } finally {
        fs.readdir = watched;
      }
    });

    test('a local root that the configuration files exclude: PATH_EXCLUDED (4), not LOCAL_CHANGED', async () => {
      fs.mkdirSync(path.join(site, '.vscode', 'sftp.json'), { recursive: true });
      const configuration = config({ context: 'site/.vscode/sftp.json' });
      await allow(configuration);
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(4);
      expect(doc.error.problems).toEqual([{ code: 'PATH_EXCLUDED', path: '.' }]);
    });

    test('a context that passes through a link inside the workspace: planned from its real folder', async () => {
      fs.mkdirSync(path.join(workspace, 'real'));
      fs.symlinkSync('real', path.join(workspace, 'alias'));
      const configuration = config({ context: 'alias', ignore: ['secret.env'] });
      await allow(configuration);
      build(path.join(workspace, 'real'), { 'a.txt': 'a', 'secret.env': 's' });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(0);
      expect(doc.plan.localRoot).toBe(path.join(workspace, 'real'));
      expect(doc.plan.operations.map(op => op.path)).toEqual(['a.txt']);
    });

    const caseInsensitive = () => {
      const probe = path.join(base, 'Case');
      fs.mkdirSync(probe);
      return fs.existsSync(path.join(base, 'case'));
    };

    test('a context written with another letter case, on a disk that ignores it: the same plan, the ignore setting applied', async () => {
      if (!caseInsensitive()) {
        return;
      }
      const configuration = config({ context: 'SITE', ignore: ['secret.env'] });
      await allow(configuration);
      build(site, { 'a.txt': 'a', 'secret.env': 's' });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(0);
      expect(doc.plan.localRoot).toBe(site);
      expect(doc.plan.operations.map(op => op.path)).toEqual(['a.txt']);
    });

    test('a remote folder that the server refuses to read: REMOTE_UNREADABLE (3)', async () => {
      const configuration = config();
      await allow(configuration);
      build(site, { dir: { 'a.txt': 'a' } });
      build(remote, { dir: {} });
      const list = side.list;
      Object.defineProperty(side, 'list', {
        value(dir, ...rest) {
          if (dir.endsWith('/dir')) {
            return Promise.reject(Object.assign(new Error('Permission denied: /secret/server/path'), { code: 3 }));
          }
          return list.call(this, dir, ...rest);
        },
      });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(3);
      expect(doc.error).toEqual({ code: 'REMOTE_UNREADABLE', message: 'The server refused to read a remote path of the plan.' });
      expect(events.filter(event => event === 'close')).toHaveLength(1);
    });

    test('a local folder that cannot be read: LOCAL_UNREADABLE (4)', async () => {
      if (process.getuid && process.getuid() === 0) {
        return;
      }
      const configuration = config();
      await allow(configuration);
      build(site, { locked: { 'a.txt': 'a' } });
      fs.chmodSync(path.join(site, 'locked'), 0o000);
      try {
        connectWith();
        const { exitCode, doc } = await plan(configuration);
        expect(exitCode).toBe(4);
        expect(doc.error).toEqual({ code: 'LOCAL_UNREADABLE', message: 'A local file or folder of the plan could not be read.' });
      } finally {
        fs.chmodSync(path.join(site, 'locked'), 0o700);
      }
    });

    test('a remote read that never gets an answer: CONNECTION_TIMEOUT (3), the connection is closed', async () => {
      const configuration = config({ connectTimeout: 200 });
      await allow(configuration);
      build(site, { dir: { 'a.txt': 'a' } });
      build(remote, { dir: {} });
      const list = side.list;
      Object.defineProperty(side, 'list', {
        value(dir, ...rest) {
          // A server that stops answering: the end of the connection rejects
          // the read, as ssh2 does, without any code.
          if (dir.endsWith('/dir')) {
            return new Promise((resolve, reject) => client.onEnd(() => reject(new Error('No response from server'))));
          }
          return list.call(this, dir, ...rest);
        },
      });
      connectWith();
      const started = Date.now();
      const { exitCode, doc } = await plan(configuration);
      expect(Date.now() - started).toBeGreaterThanOrEqual(190);
      expect(exitCode).toBe(3);
      expect(doc.error).toEqual({ code: 'CONNECTION_TIMEOUT', message: 'The server did not answer the reads of the plan in time.' });
      expect(events.filter(event => event === 'close').length).toBeGreaterThanOrEqual(1);
      expect(client.isClosed).toBe(true);
    });

    test('the server closes the SFTP channel alone, a read pending: CONNECTION_LOST (3) at once, the connection closed', async () => {
      const configuration = config({ connectTimeout: 5000 });
      await allow(configuration);
      build(site, { dir: { 'a.txt': 'a' } });
      build(remote, { dir: {} });
      const { EventEmitter } = require('events');
      const channel = new EventEmitter();
      client.getFsClient = () => channel;
      const list = side.list;
      Object.defineProperty(side, 'list', {
        value(dir, ...rest) {
          if (dir.endsWith('/dir')) {
            // The channel closes; the SSH connection stays open, and the read
            // fails only once it ends.
            setImmediate(() => channel.emit('close'));
            return new Promise((resolve, reject) => client.onEnd(() => reject(new Error('No response from server'))));
          }
          return list.call(this, dir, ...rest);
        },
      });
      connectWith();
      const started = Date.now();
      const { exitCode, doc } = await plan(configuration);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(exitCode).toBe(3);
      expect(doc.error).toEqual({ code: 'CONNECTION_LOST', message: 'The connection to the server was lost.' });
      expect(client.isClosed).toBe(true);
      expect(channel.listenerCount('close')).toBe(0);
    });

    test.each([
      ['closes the SFTP channel', 'close'],
      ['ends the SFTP channel', 'end'],
      ['leaves the channel unable to answer, without any event', 'silent'],
    ])('the server %s while the planner reads local folders only: CONNECTION_LOST (3), no plan', async (name, how) => {
      const configuration = config();
      await allow(configuration);
      build(site, { 'a.txt': 'a', fresh: { deep: { 'b.txt': 'b' } } });
      const { EventEmitter } = require('events');
      const channel = new EventEmitter();
      client.getFsClient = () => channel;
      let remoteReads = 0;
      const lstat = side.lstat;
      const list = side.list;
      Object.defineProperty(side, 'lstat', {
        value(...args) {
          remoteReads += 1;
          return lstat.apply(this, args);
        },
      });
      Object.defineProperty(side, 'list', {
        value(...args) {
          remoteReads += 1;
          return list.apply(this, args);
        },
      });
      let readsAtClose = null;
      const readdir = fs.readdir;
      jest.spyOn(fs, 'readdir').mockImplementation((dir, ...rest) => {
        // `fresh/deep` exists only locally: listed with no remote read.
        if (String(dir).endsWith(`${path.sep}deep`) && readsAtClose === null) {
          readsAtClose = remoteReads;
          if (how === 'silent') {
            client.isClosed = true;
          } else {
            channel.emit(how);
          }
        }
        return readdir.call(fs, dir, ...rest);
      });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(readsAtClose).not.toBeNull();
      expect(remoteReads).toBe(readsAtClose);
      expect(exitCode).toBe(3);
      expect(doc.error).toEqual({ code: 'CONNECTION_LOST', message: 'The connection to the server was lost.' });
      expect(doc.plan).toBeUndefined();
    });

    test('a local read that fails while a remote read is pending: LOCAL_UNREADABLE (4), no timer left', async () => {
      const TIMEOUT = 61234;
      const configuration = config({ connectTimeout: TIMEOUT });
      await allow(configuration);
      build(site, { locked: { 'a.txt': 'a' } });
      build(remote, { locked: {} });
      const timers = new Set();
      const realSet = global.setTimeout;
      const realClear = global.clearTimeout;
      jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...rest) => {
        const timer = realSet(fn, ms, ...rest);
        if (ms === TIMEOUT) {
          timers.add(timer);
        }
        return timer;
      });
      jest.spyOn(global, 'clearTimeout').mockImplementation(timer => {
        timers.delete(timer);
        return realClear(timer);
      });
      let pending = false;
      const list = side.list;
      Object.defineProperty(side, 'list', {
        value(dir, ...rest) {
          if (dir.endsWith('/locked')) {
            // An answer that never comes, even after the close.
            pending = true;
            return new Promise(() => undefined);
          }
          return list.call(this, dir, ...rest);
        },
      });
      const readdir = fs.readdir;
      jest.spyOn(fs, 'readdir').mockImplementation((dir, ...rest) => {
        if (String(dir).endsWith(`${path.sep}locked`)) {
          const callback = rest[rest.length - 1];
          // Fails once the remote read is sent.
          const fail = () => (pending ? callback(Object.assign(new Error('EACCES: refused'), { code: 'EACCES' })) : setImmediate(fail));
          setImmediate(fail);
          return undefined;
        }
        return readdir.call(fs, dir, ...rest);
      });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(pending).toBe(true);
      expect(exitCode).toBe(4);
      expect(doc.error.code).toBe('LOCAL_UNREADABLE');
      expect(events).toContain('close');
      expect(timers.size).toBe(0);
    });

    test('a server slow but active: no timeout', async () => {
      const configuration = config({ connectTimeout: 150 });
      await allow(configuration);
      build(site, { a: { b: { c: { d: { 'x.txt': 'x' } } } } });
      build(remote, { a: { b: { c: { d: {} } } } });
      const list = side.list;
      Object.defineProperty(side, 'list', {
        value(...args) {
          return new Promise(resolve => setTimeout(resolve, 100)).then(() => list.apply(this, args));
        },
      });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(0);
      expect(doc.plan.operations.map(op => op.path)).toEqual(['a/b/c/d/x.txt']);
    });

    test.each([
      ['the end of the connection comes first', true],
      ['the read fails first, without any code', false],
    ])('a connection lost during the plan (%s): CONNECTION_LOST (3)', async (name, endFirst) => {
      const configuration = config();
      await allow(configuration);
      build(site, { dir: { 'a.txt': 'a' } });
      build(remote, { dir: {} });
      const list = side.list;
      Object.defineProperty(side, 'list', {
        value(dir, ...rest) {
          if (dir.endsWith('/dir')) {
            return new Promise((resolve, reject) => {
              setImmediate(() => {
                if (endFirst) {
                  client.close();
                  reject(new Error('No response from server'));
                } else {
                  reject(new Error('No response from server'));
                  setImmediate(() => client.close());
                }
              });
            });
          }
          return list.call(this, dir, ...rest);
        },
      });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(3);
      expect(doc.error).toEqual({ code: 'CONNECTION_LOST', message: 'The connection to the server was lost.' });
    });

    test('a connection closed without any end event, the read failing without any code: CONNECTION_LOST (3)', async () => {
      const configuration = config();
      await allow(configuration);
      build(site, { dir: { 'a.txt': 'a' } });
      build(remote, { dir: {} });
      const list = side.list;
      Object.defineProperty(side, 'list', {
        value(dir, ...rest) {
          if (dir.endsWith('/dir')) {
            client.isClosed = true;
            return Promise.reject(new Error('No response from server'));
          }
          return list.call(this, dir, ...rest);
        },
      });
      connectWith();
      const { exitCode, doc } = await plan(configuration);
      expect(exitCode).toBe(3);
      expect(doc.error.code).toBe('CONNECTION_LOST');
    });

    test('a read that fails without any code while the connection stays open: internal error (1)', async () => {
      const configuration = config();
      await allow(configuration);
      build(site, { dir: { 'a.txt': 'a' } });
      build(remote, { dir: {} });
      const list = side.list;
      Object.defineProperty(side, 'list', {
        value(dir, ...rest) {
          if (dir.endsWith('/dir')) {
            return Promise.reject(new Error('/secret/server/path is strange'));
          }
          return list.call(this, dir, ...rest);
        },
      });
      connectWith();
      const output = await execute(['plan', '--json', '--direction', 'upload'], configuration);
      expect(output.exitCode).toBe(1);
      expect(JSON.parse(output.stdout).error).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal error.' });
      expect(output.stdout).not.toContain('secret');
    });

    test('a signal during the plan: cancelled (130), the connection is closed at once', async () => {
      const configuration = config();
      await allow(configuration);
      build(site, { dir: { 'a.txt': 'a' } });
      build(remote, { dir: {} });
      let handler;
      const interrupts = {
        subscribe(listener) {
          handler = listener;
          return () => {
            handler = undefined;
          };
        },
      };
      const list = side.list;
      Object.defineProperty(side, 'list', {
        value(dir, ...rest) {
          if (dir.endsWith('/dir')) {
            setImmediate(() => handler('signal'));
            return new Promise((resolve, reject) => client.onEnd(() => reject(new Error('No response from server'))));
          }
          return list.call(this, dir, ...rest);
        },
      });
      connectWith();
      const { exitCode, doc } = await plan(configuration, [], { interrupts });
      expect(exitCode).toBe(130);
      expect(doc.error.code).toBe('CANCELLED');
      expect(client.isClosed).toBe(true);
      expect(handler).toBeUndefined();
      expect(statuses(doc).slice(-1)).toEqual(['plan failed CANCELLED']);
    });

    test('a signal while the files are read: cancelled (130)', async () => {
      const configuration = config();
      await allow(configuration);
      build(site, { 'a.txt': 'a' });
      let handler;
      const interrupts = {
        subscribe(listener) {
          handler = listener;
          return () => undefined;
        },
      };
      jest.spyOn(fs.promises, 'open').mockImplementation((...args) => {
        handler('signal');
        return realOpen.apply(fs.promises, args);
      });
      connectWith();
      const { exitCode, doc } = await plan(configuration, [], { interrupts });
      expect(exitCode).toBe(130);
      expect(doc.error.code).toBe('CANCELLED');
    });

    test('the plan never asks for any other remote method: no write, no read of a content', async () => {
      const configuration = config();
      await allow(configuration);
      build(site, { 'a.txt': 'a', dir: { 'b.txt': 'b', l: { link: 'b.txt' } } });
      build(remote, { 'a.txt': 'z', dir: { old: 'o' }, gone: {} });
      const asked = [];
      const methods = new Set();
      for (let proto = Object.getPrototypeOf(side); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
        Object.getOwnPropertyNames(proto).forEach(name => methods.add(name));
      }
      methods.forEach(name => {
        const value = side[name];
        if (typeof value === 'function' && name !== 'constructor') {
          Object.defineProperty(side, name, {
            value(...args) {
              asked.push(name);
              return value.apply(this, args);
            },
          });
        }
      });
      connectWith();
      const { exitCode } = await plan(configuration);
      expect(exitCode).toBe(0);
      expect([...new Set(asked)].filter(name => !['list', 'lstat', 'readlink', 'getClient', 'toFileStat', 'toLocalTime', 'toFileEntry'].includes(name))).toEqual([]);
    });

    test('text output: the plan, each name printable', async () => {
      const configuration = config();
      await allow(configuration);
      build(site, { 'a.txt': 'local a', dir: { ln: { link: '../a.txt' } } });
      build(remote, { 'a.txt': 'old', 'bad\u001b[31mname': 'x' });
      connectWith();
      const output = await execute(['plan', '--direction', 'upload'], configuration);
      expect(output.exitCode).toBe(0);
      expect(output.stdout).not.toContain('\u001b');
      expect(output.stdout).not.toContain(SECRET);
      const lines = output.stdout.split('\n');
      expect(lines).toContain('[ok] plan');
      expect(lines.find(line => line.startsWith('Plan sha256:'))).toBeDefined();
      expect(lines).toEqual(expect.arrayContaining(['mkdir dir', 'upload a.txt (7 bytes, replaces 3 bytes)', 'upload dir/ln -> ../a.txt']));
      expect(lines.find(line => line.startsWith('extraneous bad'))).toMatch(/\(file\)$/);
      expect(lines).toContain('2 upload(s), 1 folder(s) to create, 1 extraneous, 0 skipped.');
      expect(lines).toContain('pigeon plan passed.');
    });

    test('text output of problems', async () => {
      const configuration = config();
      await allow(configuration);
      build(site, { l: { link: '/etc/hosts' } });
      connectWith();
      const output = await execute(['plan', '--direction', 'upload'], configuration);
      expect(output.exitCode).toBe(4);
      expect(output.stdout.split('\n')).toEqual(expect.arrayContaining(['problem LINK_OUTSIDE_ROOT l', 'pigeon plan failed (PLAN_PROBLEMS).']));
    });
  });
});
