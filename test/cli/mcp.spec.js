// Unit tests of pigeon mcp, on temporary folders with a temporary home folder.
// Nothing connects here: test/cli/mcp-qualification.js runs the built server
// against disposable servers.
const fs = require('fs');
const os = require('os');
const path = require('path');

const mockConnectedResult = jest.fn();
jest.mock('../../src/cli/connected', () => ({
  ...jest.requireActual('../../src/cli/connected'),
  connectedResult: (...args) => mockConnectedResult(...args),
}));

let mockLibraryLoads = 0;
jest.mock('../../src/cli/mcp', () => {
  mockLibraryLoads += 1;
  return jest.requireActual('../../src/cli/mcp');
});

const { parseCommandLine, wantsJson } = require('../../src/cli/args');
const { CliError } = require('../../src/cli/errors');
const { conflictMessage, DEFAULT_MESSAGE, isKnownCode, mcpMessage } = require('../../src/cli/mcpMessages');
const { MAX_RUNNING, MAX_WAITING, OperationQueue } = require('../../src/cli/mcpQueue');
const { checkRoots, checkUnchanged } = require('../../src/cli/mcpRoots');
const schemas = require('../../src/cli/mcpSchemas');
const { Call, failed, parsed, Tools } = require('../../src/cli/mcpTools');
const { run } = require('../../src/cli/run');

const SECRET = 'fake-mcp-secret';
let base;
let home;

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-mcp-spec-')));
  home = path.join(base, 'home');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  jest.spyOn(os, 'homedir').mockReturnValue(home);
  mockConnectedResult.mockReset();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

const environment = () => ({ platform: 'linux', env: {}, home });

function folder(name, config) {
  const created = path.join(base, name);
  fs.mkdirSync(path.join(created, '.vscode'), { recursive: true });
  if (config !== undefined) {
    fs.writeFileSync(path.join(created, '.vscode', 'sftp.json'), JSON.stringify(config));
  }
  return created;
}

const entry = extra => ({ host: 'web.example.test', username: 'u', password: SECRET, remotePath: '/srv', ...extra });
const errorOf = action => {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('no error');
};

describe('command line', () => {
  test('takes folders only', () => {
    expect(parseCommandLine(['mcp', '--root', '/a', '--root=/b'])).toEqual({ action: 'run', command: 'mcp', json: false, roots: ['/a', '/b'] });
  });

  test.each([
    ['no folder', ['mcp']],
    ['an empty folder', ['mcp', '--root=']],
    ['--json', ['mcp', '--root', '/a', '--json']],
    ['--workspace', ['mcp', '--root', '/a', '--workspace', '/b']],
    ['--context', ['mcp', '--root', '/a', '--context', '.']],
    ['--profile', ['mcp', '--root', '/a', '--profile', 'p']],
    ['--path', ['mcp', '--root', '/a', '--path', 'p']],
    ['too many folders', ['mcp', ...Array.from({ length: 33 }, (_, index) => `--root=/${index}`)]],
    ['an argument', ['mcp', 'more', '--root', '/a']],
    ['--root of another command', ['targets', '--root', '/a']],
  ])('refuses %s', (name, argv) => {
    expect(errorOf(() => parseCommandLine(argv))).toMatchObject({ code: 'USAGE', exitCode: 64 });
  });

  test('never writes its errors to stdout, even with --json', async () => {
    expect(wantsJson(['mcp', '--json'])).toBe(false);
    expect(wantsJson(['--json', '--workspace', 'x', 'mcp'])).toBe(false);
    expect(wantsJson(['--workspace', 'mcp', 'targets', '--json'])).toBe(true);
    for (const argv of [['mcp', '--json'], ['mcp', '--root', 'relative'], ['mcp', '--root', path.join(base, 'missing')]]) {
      const output = await run({ argv, cwd: base, nodeVersion: 'v22.0.0', ...environment() });
      expect(output).toMatchObject({ stdout: '', stderr: expect.stringMatching(/^pigeon: /) });
      expect(output.start).toBeUndefined();
      expect(output.stderr).not.toContain(base);
    }
  });

  test('is refused on Windows', async () => {
    const output = await run({ argv: ['mcp', '--root', folder('app')], cwd: base, nodeVersion: 'v22.0.0', ...environment(), platform: 'win32' });
    expect(output).toMatchObject({ stdout: '', exitCode: 2, stderr: expect.stringContaining('PLATFORM_UNSUPPORTED') });
  });

  test('is the only command that loads the server', async () => {
    const loads = mockLibraryLoads;
    const app = folder('app', entry());
    await run({ argv: ['targets', '--workspace', app], cwd: base, nodeVersion: 'v22.0.0', ...environment() });
    await run({ argv: ['mcp', '--help'], cwd: base, nodeVersion: 'v22.0.0', ...environment() });
    expect(mockLibraryLoads).toBe(loads);
  });
});

describe('folders of the server', () => {
  const refusal = (given, environment_ = environment()) => errorOf(() => checkRoots(given, environment_));

  test('gives a distinct identifier to each folder', () => {
    const folders = ['one/app', 'two/app', 'three/app-2'].map(name => folder(name));
    expect(checkRoots(folders, environment()).map(root => root.id)).toEqual(['app', 'app-2', 'app-2-2']);
  });

  test('refuses a relative path, a missing folder, a file, and a folder given twice', () => {
    const app = folder('app');
    fs.writeFileSync(path.join(base, 'file'), '');
    fs.symlinkSync(app, path.join(base, 'link'));
    expect(refusal(['app'])).toMatchObject({ code: 'USAGE', exitCode: 64 });
    [[path.join(base, 'missing')], [path.join(base, 'file')], [app, path.join(base, 'link')]].forEach(given =>
      expect(refusal(given)).toMatchObject({ code: 'ROOT_REFUSED', exitCode: 2 })
    );
  });

  test('refuses the folders of the user', () => {
    fs.mkdirSync(path.join(home, '.config', 'pigeon-sync', 'inside'), { recursive: true });
    fs.mkdirSync(path.join(home, '.ssh', 'inside'));
    [base, home, '.ssh', '.ssh/inside', '.config', '.config/pigeon-sync', '.config/pigeon-sync/inside'].forEach(name =>
      expect(refusal([path.resolve(home, name)])).toMatchObject({ code: 'ROOT_REFUSED' })
    );
    expect(checkRoots([folder('home/project')], environment())).toHaveLength(1);
  });

  test('refuses a folder that a linked ~/.ssh or a policy folder that does not exist yet would be in', () => {
    const app = folder('app');
    fs.rmdirSync(path.join(home, '.ssh'));
    fs.symlinkSync(app, path.join(home, '.ssh'));
    expect(refusal([app])).toMatchObject({ code: 'ROOT_REFUSED' });
    const other = folder('other');
    expect(refusal([other], { ...environment(), env: { XDG_CONFIG_HOME: path.join(other, 'config') } })).toMatchObject({ code: 'ROOT_REFUSED' });
  });

  test('refuses a folder that holds a link of the way to a file of the user', () => {
    const app = folder('app');
    const real = path.join(base, 'real-ssh');
    fs.rmdirSync(path.join(home, '.ssh'));
    fs.mkdirSync(real);
    fs.symlinkSync(real, path.join(app, 'ssh'));
    fs.symlinkSync(path.join(app, 'ssh'), path.join(home, '.ssh'));
    expect(refusal([app])).toMatchObject({ code: 'ROOT_REFUSED' });
    fs.unlinkSync(path.join(home, '.ssh'));
    fs.symlinkSync(real, path.join(home, '.ssh'));
    expect(checkRoots([app], environment())).toHaveLength(1);
    fs.writeFileSync(path.join(app, 'config'), '');
    fs.symlinkSync(path.join(app, 'config'), path.join(real, 'config'));
    expect(refusal([app])).toMatchObject({ code: 'ROOT_REFUSED' });
  });

  test('sees a parent of the folder replaced by a link, and looks at nothing through it', () => {
    const [root] = checkRoots([folder('parent/app')], environment());
    fs.renameSync(path.join(base, 'parent'), path.join(base, 'moved'));
    fs.symlinkSync(path.join(base, 'moved'), path.join(base, 'parent'));
    const lstat = jest.spyOn(fs, 'lstatSync');
    expect(errorOf(() => checkUnchanged(root))).toMatchObject({ code: 'WORKSPACE_CHANGED' });
    expect(lstat).not.toHaveBeenCalledWith(root.folder, expect.anything());
    expect(lstat).not.toHaveBeenCalledWith(root.folder);
  });

  test('sees a folder replaced by another one or by a link', () => {
    const [root] = checkRoots([folder('app')], environment());
    expect(() => checkUnchanged(root)).not.toThrow();
    fs.renameSync(root.folder, path.join(base, 'moved'));
    expect(errorOf(() => checkUnchanged(root))).toMatchObject({ code: 'WORKSPACE_CHANGED' });
    fs.symlinkSync(path.join(base, 'moved'), root.folder);
    expect(errorOf(() => checkUnchanged(root))).toMatchObject({ code: 'WORKSPACE_CHANGED' });
    fs.unlinkSync(root.folder);
    folder('app');
    expect(errorOf(() => checkUnchanged(root))).toMatchObject({ code: 'WORKSPACE_CHANGED' });
  });
});

describe('queue of the operations', () => {
  const never = () => () => undefined;
  const settle = () => new Promise(resolve => setImmediate(resolve));

  function enter(queue, state, name) {
    let cancel;
    const promise = queue.enter(handler => {
      cancel = handler;
      return () => undefined;
    });
    promise.then(
      slot => {
        state[name] = slot;
      },
      error => {
        state[name] = error.code;
      }
    );
    return () => cancel(new CliError('CANCELLED', ''));
  }

  test('runs a few operations, keeps some waiting in order, and refuses the others', async () => {
    const queue = new OperationQueue(() => 0);
    const state = {};
    for (let index = 0; index < MAX_RUNNING + MAX_WAITING + 1; index += 1) {
      enter(queue, state, index);
    }
    await settle();
    expect(Object.keys(state)).toEqual(['0', '1', '2', '3', String(MAX_RUNNING + MAX_WAITING)]);
    expect(state[MAX_RUNNING + MAX_WAITING]).toBe('SERVER_BUSY');
    // Connected, it still runs: nothing starts until it is released, once.
    state[1].connected();
    await settle();
    expect(state[4]).toBeUndefined();
    state[1].release();
    state[1].release();
    await settle();
    expect(state[4]).toBeDefined();
    expect(state[5]).toBeUndefined();
    [0, 2, 3, 4].forEach(index => state[index].release());
  });

  test('a cancelled request leaves the queue at once', async () => {
    const queue = new OperationQueue(() => 0);
    const state = {};
    const cancels = Array.from({ length: MAX_RUNNING + 2 }, (_, index) => enter(queue, state, index));
    cancels[MAX_RUNNING]();
    await settle();
    expect(state[MAX_RUNNING]).toBe('CANCELLED');
    state[0].release();
    await settle();
    expect(state[MAX_RUNNING + 1]).toHaveProperty('release');
  });

  test('a request cancelled before it enters takes no place', async () => {
    const queue = new OperationQueue(() => 0);
    await expect(
      queue.enter(handler => {
        handler(new CliError('CANCELLED', ''));
        return () => undefined;
      })
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    const slots = await Promise.all(Array.from({ length: MAX_RUNNING }, () => queue.enter(never)));
    expect(slots).toHaveLength(MAX_RUNNING);
  });

  test('abandoned lookups hold the queue, which looks at them again', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    let lookups = MAX_RUNNING;
    const queue = new OperationQueue(() => lookups);
    const state = {};
    enter(queue, state, 'first');
    enter(queue, state, 'second');
    jest.advanceTimersByTime(1000);
    await settle();
    expect(state).toEqual({});
    // One place: the first operation may start a lookup of its own.
    lookups = MAX_RUNNING - 1;
    jest.advanceTimersByTime(250);
    await settle();
    expect(Object.keys(state)).toEqual(['first']);
    state.first.connected();
    await settle();
    expect(Object.keys(state)).toEqual(['first', 'second']);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('calls', () => {
  test('a handler that subscribes after the interruption is called at once', () => {
    const call = new Call();
    const early = jest.fn();
    const left = jest.fn();
    call.subscribe(early);
    call.subscribe(left)();
    call.interrupt('signal');
    call.interrupt('unexpected');
    const late = jest.fn();
    call.subscribe(late);
    expect([early.mock.calls, late.mock.calls, left.mock.calls]).toEqual([[['signal']], [['signal']], []]);
    expect(call.error).toMatchObject({ code: 'CANCELLED' });
  });
});

describe('messages', () => {
  // The codes that a command line error, pigeon trust or the start of the
  // server gives: no call of a tool can.
  const NOT_FOR_A_CALL = [
    'FINGERPRINT_MISMATCH', 'HOP_NOT_FOUND', 'NODE_UNSUPPORTED', 'PLATFORM_UNSUPPORTED', 'ROOT_REFUSED',
    'TRUST_ENDPOINT_UNSUPPORTED', 'TRUST_NOT_SSH', 'TRUST_STORE_LOCKED', 'USAGE',
  ];
  // The problems of a plan: a code and a path, without a message.
  const PROBLEMS = [
    'CONFLICT', 'LINK_OUTSIDE_ROOT', 'LOCAL_CHANGED', 'LOCAL_UNSUPPORTED', 'PATH_EXCLUDED', 'PATH_NOT_FOLDER', 'PATH_NOT_FOUND', 'PATH_UNSUPPORTED',
  ];
  const NOT_CODES = ['ERR_PARSE_ARGS_INVALID_OPTION_VALUE', 'ERR_PARSE_ARGS_UNKNOWN_OPTION', 'SSH_AUTH_SOCK'];

  test('every code of the command line interface is known', () => {
    const src = path.resolve(__dirname, '../../src');
    const files = ['cli', 'core/policy', 'core/hostKeys'].flatMap(name =>
      fs.readdirSync(path.join(src, name)).filter(file => file.endsWith('.ts')).map(file => path.join(src, name, file))
    );
    files.push(path.join(src, 'core/sync/planDocument.ts'));
    const codes = new Set(files.flatMap(file => fs.readFileSync(file, 'utf8').match(/'[A-Z]+(_[A-Z]+)+'|'CONFLICT'|'CANCELLED'|'USAGE'/g) || []));
    const unknown = [...codes]
      .map(code => code.slice(1, -1))
      .filter(code => !isKnownCode(code) && ![...NOT_FOR_A_CALL, ...PROBLEMS, ...NOT_CODES].includes(code));
    expect(codes.size).toBeGreaterThan(50);
    expect(unknown).toEqual([]);
  });

  test('an unknown code gives a fixed message', () => {
    expect(mcpMessage('SOMETHING_NEW', `text ${SECRET}`)).toBe(DEFAULT_MESSAGE);
    expect(mcpMessage('constructor', SECRET)).toBe(DEFAULT_MESSAGE);
    expect(mcpMessage('AUTH_FAILED', 'kept')).toBe('kept');
  });

  test('an unexpected error gives none of its text', () => {
    expect(JSON.stringify(failed(new Error(SECRET)))).not.toContain(SECRET);
  });

  test('a conflict is kept when it names paths of the plan only', () => {
    const kept = '/w/app/a and /srv/b would be written over each other';
    expect(conflictMessage(kept, ['/w/app', '/srv'])).toBe(kept);
    expect(conflictMessage('/w/app/a and /etc/b would be written', ['/w/app', '/srv'])).not.toContain('/etc');
    expect(conflictMessage('/w/app-other/a would be written', ['/w/app', '/srv'])).not.toContain('other');
  });
});

describe('arguments', () => {
  test.each([
    ['an unknown key', schemas.listTargetsInput, { path: '/' }],
    ['a null character', schemas.checkConnectionInput, { workspace: 'a\u0000b' }],
    ['another type', schemas.checkConnectionInput, { workspace: 1 }],
    ['no workspace', schemas.checkConnectionInput, {}],
    ['a value that is too long', schemas.checkConnectionInput, { workspace: 'a'.repeat(1025) }],
    ['no direction', schemas.planSyncInput, { workspace: 'a' }],
    ['another direction', schemas.planSyncInput, { workspace: 'a', direction: 'download' }],
    ['no path in a selection', schemas.planSyncInput, { workspace: 'a', direction: 'upload', paths: [] }],
    ['too many paths', schemas.planSyncInput, { workspace: 'a', direction: 'upload', paths: Array(1001).fill('a') }],
  ])('refuse %s', (name, schema, value) => {
    expect(errorOf(() => parsed(schema, value))).toMatchObject({ code: 'ARGUMENTS_INVALID' });
  });

  test('a refusal names the known arguments that are wrong, and nothing that the client gave', () => {
    const message = value => errorOf(() => parsed(schemas.planSyncInput, value)).message;
    expect(message({ workspace: 'a', direction: SECRET, paths: [SECRET], profile: 3 })).toMatch(/: check profile, direction\.$/);
    expect(message({ workspace: 'a', direction: 'upload', [SECRET]: SECRET })).not.toContain(SECRET);
    expect(errorOf(() => parsed(schemas.planSyncInput, [SECRET])).message).not.toContain(SECRET);
  });
});

describe('traps of the library', () => {
  const { withoutEcho, withoutTraps } = require('../../src/cli/mcp');

  test('an error of the protocol keeps its code and the versions of the server only', () => {
    const answer = { jsonrpc: '2.0', id: 1, result: { ok: true } };
    expect(withoutEcho(answer)).toBe(answer);
    const error = { code: -32022, message: SECRET, data: { supported: ['v'], requested: SECRET, [SECRET]: 1 } };
    expect(withoutEcho({ jsonrpc: '2.0', id: 1, error })).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32022, message: 'Unsupported protocol version', data: { supported: ['v'], requested: 'unknown' } },
    });
    expect(JSON.stringify(withoutEcho({ id: 1, error: { code: 7, message: SECRET, data: SECRET } }))).not.toContain(SECRET);
  });

  test('a call is changed only for an unknown tool or an argument named __proto__', () => {
    const call = params => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params });
    const plain = call({ name: 'list_targets', arguments: { workspace: 'a' }, _meta: { a: 1 } });
    expect(withoutTraps(plain)).toEqual(plain);
    const other = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    expect(withoutTraps(other)).toBe(other);
    expect(withoutTraps(call({ name: SECRET }))).toEqual(call({ name: 'unknown' }));
    const trapped = JSON.parse('{"workspace":"a","__proto__":{}}');
    expect(schemas.listTargetsInput.safeParse(withoutTraps(call({ name: 'list_targets', arguments: trapped })).params.arguments).success).toBe(false);
  });
});

describe('tools', () => {
  const tools = (...folders) => new Tools(checkRoots(folders, environment()), environment());
  const plan = (operations, problems) => ({
    exitCode: problems ? 4 : 0,
    warning: null,
    fields: {
      workspace: '/w',
      configFile: '/w/.vscode/sftp.json',
      target: { entry: 0, name: null, profile: null, context: '.' },
      destination: { id: 'sha256:0', protocol: 'sftp', chain: [], remotePath: '/srv' },
      policy: { file: '/home/u/.config/pigeon-sync/destinations.json', allowed: true },
      checks: [{ check: 'plan', status: 'ok' }],
      ...(problems
        ? { error: { code: 'PLAN_PROBLEMS', message: 'm', problems } }
        : {
            plan: {
              planVersion: 1, planId: 'sha256:1', direction: 'upload', destination: 'sha256:0', localRoot: '/w', remoteRoot: '/srv',
              selection: ['a', 'b'], createRemoteRoot: false, operations, extraneous: [], skipped: [],
            },
          }),
    },
  });
  const upload = (tool, extra = {}) => tool.planSync({ workspace: 'app', direction: 'upload', ...extra }, new Call());

  test('list_targets: one result by workspace, an invalid one included, without any credential', () => {
    const result = tools(folder('app', entry()), folder('empty'), folder('broken', [entry(), 3])).listTargets({});
    expect(schemas.listTargetsOutput.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      ok: true,
      workspaces: [
        { workspace: 'app', ok: true, counts: { targets: { total: 1, returned: 1 } }, truncated: false },
        { workspace: 'empty', ok: false, error: { code: 'CONFIG_NOT_FOUND' } },
        { workspace: 'broken', ok: false, problems: [{ entry: 1, code: 'CONFIG_INVALID' }] },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  test('list_targets: at most 100 targets, and fewer when they are large', () => {
    const profiles = count => Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}`, {}]));
    expect(tools(folder('app', entry({ profiles: profiles(101) }))).listTargets({}).workspaces[0]).toMatchObject({
      counts: { targets: { total: 101, returned: 100 } },
      truncated: true,
    });
    const large = tools(folder('large', entry({ name: 'n'.repeat(4000), profiles: profiles(100) }))).listTargets({});
    expect(large.workspaces[0].counts.targets).toEqual({ total: 100, returned: 50 });
    expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(256 * 1024);
  });

  test('an unknown workspace is refused without any access to the disk nor its value', async () => {
    const tool = tools(folder('app', entry()));
    const read = jest.spyOn(fs, 'lstatSync');
    const error = errorOf(() => tool.listTargets({ workspace: '/etc/other' }));
    expect(error).toMatchObject({ code: 'WORKSPACE_NOT_ALLOWED' });
    expect(JSON.stringify(failed(error))).not.toContain('/etc');
    await expect(tool.checkConnection({ workspace: '..' }, new Call())).rejects.toMatchObject({ code: 'WORKSPACE_NOT_ALLOWED' });
    expect(read).not.toHaveBeenCalled();
  });

  test('a context and a profile are compared with the targets only', async () => {
    const tool = tools(folder('app', [entry({ profiles: { a: {}, b: {} } })]));
    await expect(tool.checkConnection({ workspace: 'app', context: './' }, new Call())).rejects.toMatchObject({ code: 'CONTEXT_NOT_FOUND' });
    await expect(tool.checkConnection({ workspace: 'app', profile: 'c' }, new Call())).rejects.toMatchObject({ code: 'PROFILE_NOT_FOUND' });
    mockConnectedResult.mockResolvedValue(plan([]));
    await tool.checkConnection({ workspace: 'app', context: '.', profile: 'b' }, new Call());
    const [context] = mockConnectedResult.mock.calls[0];
    expect(context.evaluation.targets.map(target => target.profile)).toEqual(['b']);
  });

  test('a profile is accepted exactly as it is listed, whatever its name', async () => {
    const names = ['n'.repeat(5000), 'null \u0000 character'];
    const tool = tools(folder('app', entry({ profiles: Object.fromEntries(names.map(name => [name, {}])) })));
    const { targets } = tool.listTargets({}).workspaces[0];
    expect(targets.map(target => target.profile)).toEqual(names);
    mockConnectedResult.mockResolvedValue(plan([]));
    for (const { context, profile } of targets) {
      const { ok } = await tool.checkConnection(parsed(schemas.checkConnectionInput, { workspace: 'app', context, profile }), new Call());
      expect(ok).toBe(true);
    }
  });

  test('a root replaced by a link just after its check never becomes the workspace', () => {
    const app = folder('app', entry());
    const outside = folder('outside', entry({ host: 'outside.example.test' }));
    const tool = tools(app);
    const { lstatSync } = fs;
    let replaced = false;
    const seen = [];
    ['openSync', 'statSync', 'readlinkSync'].forEach(name => {
      const original = fs[name];
      jest.spyOn(fs, name).mockImplementation((file, ...rest) => {
        seen.push(String(file));
        return original.call(fs, file, ...rest);
      });
    });
    jest.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
      const stats = lstatSync.call(fs, file, options);
      seen.push(String(file));
      // The last look of the check at the root.
      if (!replaced && file === app && options && options.bigint) {
        replaced = true;
        fs.renameSync(app, path.join(base, 'moved'));
        fs.symlinkSync(outside, app);
        seen.length = 0;
      }
      return stats;
    });
    const result = tool.listTargets({}).workspaces[0];
    expect(replaced).toBe(true);
    expect(result).toMatchObject({ ok: false, error: { code: 'CONFIG_UNREADABLE' } });
    expect(seen.filter(file => file.startsWith(outside) || file.startsWith(`${app}${path.sep}`))).toEqual([]);
  });

  test('nothing is looked at once a connected call is cancelled', async () => {
    const tool = tools(folder('app', entry()));
    const call = new Call();
    let lstat;
    mockConnectedResult.mockImplementation(async () => {
      call.interrupt('signal');
      lstat = jest.spyOn(fs, 'lstatSync');
      return plan([]);
    });
    await expect(tool.checkConnection({ workspace: 'app' }, call)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(lstat).not.toHaveBeenCalled();
  });

  test('a link of the given path that another workspace changes is not followed', () => {
    folder('app', entry());
    const other = folder('other', entry());
    const outside = folder('outside/app');
    const link = path.join(other, 'link');
    fs.symlinkSync(base, link);
    const tool = new Tools(checkRoots([path.join(link, 'app'), other], environment()), environment());
    expect(tool.listTargets({}).workspaces.map(({ ok }) => ok)).toEqual([true, true]);
    fs.unlinkSync(link);
    fs.symlinkSync(path.dirname(outside), link);
    const lstat = jest.spyOn(fs, 'lstatSync');
    tool.listTargets({});
    expect(lstat.mock.calls.filter(([file]) => String(file).startsWith(path.dirname(outside)))).toEqual([]);
  });

  test('a call connects as a persistent one, away from the policy of every workspace', async () => {
    const folders = [folder('app', entry()), folder('other', entry())];
    mockConnectedResult.mockResolvedValue(plan([]));
    const result = await tools(...folders).checkConnection({ workspace: 'app' }, new Call());
    expect(mockConnectedResult.mock.calls[0][0]).toMatchObject({ persistent: true, policyForbiddenIn: folders });
    expect(result.policy).toEqual({ allowed: true });
    expect(schemas.checkConnectionOutput.safeParse(result).success).toBe(true);
  });

  test('plan_sync: the lists are cut, the planId is the one of the whole plan', async () => {
    const operations = Array.from({ length: 301 }, (_, index) => ({ action: 'mkdir', path: `d${index}` }));
    mockConnectedResult.mockResolvedValue(plan(operations));
    const result = await upload(tools(folder('app', entry())));
    expect(schemas.planSyncOutput.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ ok: true, truncated: true, counts: { operations: { total: 301, returned: 300 }, skipped: { total: 0, returned: 0 } } });
    expect(result.plan).toMatchObject({ planId: 'sha256:1', selection: 2 });
    expect(result.plan.operations).toEqual(operations.slice(0, 300));
    mockConnectedResult.mockResolvedValue(plan(operations.map(operation => ({ ...operation, path: 'p'.repeat(4000) }))));
    const large = await upload(tools(folder('large/app', entry())));
    expect(large.counts.operations.returned).toBe(37);
  });

  test('plan_sync: the problems are cut too', async () => {
    mockConnectedResult.mockResolvedValue(plan([], Array.from({ length: 101 }, () => ({ code: 'PATH_NOT_FOUND', path: 'a' }))));
    const result = await upload(tools(folder('app', entry())));
    expect(result).toMatchObject({ ok: false, truncated: true, counts: { problems: { total: 101, returned: 100 } } });
    expect(result.error.problems).toHaveLength(100);
  });

  test('plan_sync: a path outside the folder is refused before anything', async () => {
    await expect(upload(tools(folder('app', entry())), { paths: ['../x'] })).rejects.toMatchObject({ code: 'PATH_INVALID' });
    expect(mockConnectedResult).not.toHaveBeenCalled();
  });

  test('a call that is cancelled or that fails gives its place back', async () => {
    const tool = tools(folder('app', entry()));
    mockConnectedResult.mockRejectedValue(new Error('x'));
    for (let index = 0; index < MAX_RUNNING + 1; index += 1) {
      await expect(tool.checkConnection({ workspace: 'app' }, new Call())).rejects.toThrow('x');
    }
    const cancelled = new Call();
    cancelled.interrupt('signal');
    await expect(tool.checkConnection({ workspace: 'app' }, cancelled)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(mockConnectedResult).toHaveBeenCalledTimes(MAX_RUNNING + 1);
  });
});
