// The document of an upload plan and its planId. Real temporary folders: the
// local side, and the remote side through a remote file system that reads the
// disk and refuses any change.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const { planSync } = require('../../src/core/sync/syncPlan');
const { describeUploadPlan, canonicalJson, planIdOf, PlanProblemsError } = require('../../src/core/sync/planDocument');
const { TransferDirection } = require('../../src/core');
const EndEvent = require('../../src/core/endEvent').default;
const localFs = require('../../src/core/localFs').default;
const RemoteFs = require('../helper/localRemoteFs').default;

const DESTINATION = `sha256:${'a'.repeat(64)}`;
const LOCAL_TIME = new Date('2026-01-02T03:04:05Z');
const REMOTE_TIME = new Date('2025-01-02T03:04:05Z');
const LATER_TIME = new Date('2027-01-02T03:04:05Z');
const realOpen = fs.promises.open;
const CHANGES = ['open', 'mkdir', 'ensureDir', 'chmod', 'symlink', 'unlink', 'rmdir', 'rename', 'renameAtomic', 'put', 'futimes'];

let base;
let local;
let remote;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-plan-')));
  local = path.join(base, 'local');
  remote = path.join(base, 'remote');
  fs.mkdirSync(local);
  fs.mkdirSync(remote);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

function build(root, tree, time) {
  Object.keys(tree).forEach(name => {
    const value = tree[name];
    const fsPath = path.join(root, name);
    if (typeof value === 'string') {
      fs.writeFileSync(fsPath, value);
      fs.utimesSync(fsPath, time, time);
    } else if (value.link !== undefined) {
      fs.symlinkSync(value.link, fsPath);
    } else {
      fs.mkdirSync(fsPath);
      build(fsPath, value, time);
    }
  });
}

// A remote file system that reads the disk and refuses any change.
function remoteFs(remoteTimeOffsetInHours = 0) {
  const side = new RemoteFs(path, { clientOption: {}, remoteTimeOffsetInHours });
  CHANGES.forEach(name => {
    Object.defineProperty(side, name, {
      value: () => {
        throw new Error(`The remote file system was asked to ${name}`);
      },
    });
  });
  return side;
}

function plan({ select, option = {}, root = local, remoteSide = remoteFs(), transferSettings = {} } = {}) {
  return planSync({
    source: { fs: localFs, root, side: 'local' },
    target: { fs: remoteSide, root: remote, side: 'remote' },
    direction: TransferDirection.LOCAL_TO_REMOTE,
    option: { reportExtraneous: true, ...option },
    transferSettings,
    reverseTransferSettings: {},
    ends: [],
    documents: { openDocuments: () => [] },
    select,
  });
}

async function describe_(options = {}, binding = { destination: DESTINATION }, ends) {
  return describeUploadPlan(await plan(options), binding, { ends });
}

async function problemsOf(promise) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PlanProblemsError) {
      return error.problems;
    }
    throw error;
  }
  throw new Error('No problem');
}

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const seconds = date => Math.floor(date.getTime() / 1000);

// Every path of a folder with its type, content, mode and modification time.
function snapshot(root) {
  const result = [];
  const walk = dir => {
    fs.readdirSync(dir).sort().forEach(name => {
      const fsPath = path.join(dir, name);
      const stats = fs.lstatSync(fsPath);
      const content = stats.isFile() ? sha256(fs.readFileSync(fsPath)) : stats.isSymbolicLink() ? fs.readlinkSync(fsPath) : '';
      result.push([path.relative(root, fsPath), stats.mode, stats.mtimeMs, content].join(' '));
      if (stats.isDirectory()) {
        walk(fsPath);
      }
    });
  };
  walk(root);
  return result;
}

describe('canonicalJson', () => {
  test('sorts the keys by code units, without spaces', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'é"'], B: { z: 0, y: -3 } })).toBe('{"B":{"y":-3,"z":0},"a":[true,null,"é\\""],"b":1}');
  });

  test.each([
    ['a float', 1.5],
    ['an unsafe integer', 2 ** 53],
    ['NaN', NaN],
    ['undefined', undefined],
    ['a date', new Date(0)],
    ['a function', () => 1],
    ['a hole in a list', [1, , 2]], // eslint-disable-line no-sparse-arrays
  ])('refuses %s', (name, value) => {
    expect(() => canonicalJson({ value })).toThrow();
  });
});

describe('the document', () => {
  beforeEach(() => {
    build(local, { a: { 'x.txt': 'x', l: { link: 'x.txt' } }, 'b.txt': 'abc', 'same.txt': 'same' }, LOCAL_TIME);
    build(remote, { 'b.txt': 'older', 'same.txt': 'same', 'old.txt': 'o', olddir: { k: 'k' } }, REMOTE_TIME);
    fs.utimesSync(path.join(remote, 'same.txt'), LOCAL_TIME, LOCAL_TIME);
  });

  test('has relative paths, the SHA-256 of each file, the remote state it replaces, and sorted lists', async () => {
    const document = await describe_();
    const { planId, ...rest } = document;
    expect(rest).toEqual({
      planVersion: 1,
      direction: 'upload',
      destination: DESTINATION,
      localRoot: local,
      remoteRoot: remote,
      selection: [],
      createRemoteRoot: false,
      operations: [
        { action: 'mkdir', path: 'a' },
        { action: 'upload', path: 'a/l', type: 'symlink', linkTarget: 'x.txt', remote: null },
        { action: 'upload', path: 'a/x.txt', type: 'file', size: 1, mtime: seconds(LOCAL_TIME), sha256: sha256('x'), remote: null },
        {
          action: 'upload',
          path: 'b.txt',
          type: 'file',
          size: 3,
          mtime: seconds(LOCAL_TIME),
          sha256: sha256('abc'),
          remote: { type: 'file', size: 5, mtime: seconds(REMOTE_TIME) },
          remoteNewer: false,
        },
      ],
      extraneous: [
        { path: 'old.txt', type: 'file' },
        { path: 'olddir', type: 'directory' },
      ],
      skipped: [],
    });
    expect(planId).toBe(planIdOf(rest));
    expect(planId).toMatch(/^sha256:[0-9a-f]{64}$/);
    // Nothing volatile, nothing absolute in the operations.
    expect(JSON.stringify(rest.operations)).not.toContain(base);
  });

  test('tells a remote file newer than the local one', async () => {
    fs.utimesSync(path.join(remote, 'b.txt'), LATER_TIME, LATER_TIME);
    const document = await describe_();
    expect(document.operations.find(op => op.path === 'b.txt')).toMatchObject({ remoteNewer: true, remote: { mtime: seconds(LATER_TIME) } });
  });

  test('a missing remote root is created', async () => {
    fs.rmSync(remote, { recursive: true });
    const document = await describe_();
    expect(document.createRemoteRoot).toBe(true);
    expect(document.extraneous).toEqual([]);
  });

  test('the selection, and the real path of a local root that is a link', async () => {
    const alias = path.join(base, 'alias');
    fs.symlinkSync(local, alias);
    const document = await describeUploadPlan(await plan({ root: alias, select: ['b.txt'] }), { destination: DESTINATION });
    expect(document.localRoot).toBe(local);
    expect(document.selection).toEqual(['b.txt']);
    expect(document.operations.map(op => op.path)).toEqual(['b.txt']);
  });

  test('the remote time offset applies to the remote state', async () => {
    const withOffset = await describeUploadPlan(await plan({ remoteSide: remoteFs(1) }), { destination: DESTINATION });
    expect(withOffset.operations.find(op => op.path === 'b.txt').remote.mtime).toBe(seconds(REMOTE_TIME) - 3600);
  });

  test('a skipped entry of another type', async () => {
    childProcess.execFileSync('mkfifo', [path.join(local, 'pipe')]);
    expect((await describe_()).skipped).toEqual([{ path: 'pipe', reason: 'type' }]);
  });
});

describe('the planId', () => {
  beforeEach(() => {
    build(local, { a: { 'x.txt': 'xxxx' }, 'b.txt': 'abc' }, LOCAL_TIME);
    build(remote, { 'b.txt': 'older', 'old.txt': 'o' }, REMOTE_TIME);
  });

  const idOf = async (options, binding) => (await describe_(options, binding)).planId;

  test('is the same for the same state, after a read, and after a change of access time only', async () => {
    const first = await idOf();
    expect(await idOf()).toBe(first);
    fs.readFileSync(path.join(local, 'b.txt'));
    fs.utimesSync(path.join(local, 'b.txt'), LATER_TIME, LOCAL_TIME);
    expect(await idOf()).toBe(first);
  });

  test('changes with a byte of a file, even at the same size and time', async () => {
    const first = await idOf();
    fs.writeFileSync(path.join(local, 'a', 'x.txt'), 'xxxy');
    fs.utimesSync(path.join(local, 'a', 'x.txt'), LOCAL_TIME, LOCAL_TIME);
    expect(await idOf()).not.toBe(first);
  });

  test('changes with the modification time of a local file, the remote state, the selection, the destination', async () => {
    const first = await idOf();
    const ids = new Set([first]);
    fs.utimesSync(path.join(local, 'a', 'x.txt'), LATER_TIME, LATER_TIME);
    ids.add(await idOf());
    fs.utimesSync(path.join(remote, 'b.txt'), LATER_TIME, LATER_TIME);
    ids.add(await idOf());
    fs.writeFileSync(path.join(remote, 'new-extra'), 'e');
    ids.add(await idOf());
    ids.add(await idOf({ select: ['b.txt'] }));
    ids.add(await idOf({}, { destination: `sha256:${'b'.repeat(64)}` }));
    expect(ids.size).toBe(6);
  });
});

describe('the local files', () => {
  beforeEach(() => {
    build(local, { 'f.txt': 'content', other: 'other' }, LOCAL_TIME);
  });

  // The plan is made, then the file changes before its description.
  async function changedBetween(change) {
    const made = await plan();
    change();
    return problemsOf(describeUploadPlan(made, { destination: DESTINATION }));
  }

  test.each([
    ['appended to', () => fs.appendFileSync(path.join(local, 'f.txt'), '!')],
    ['written at the same size and time', () => {
      fs.writeFileSync(path.join(local, 'f.txt'), 'CONTENT');
      fs.utimesSync(path.join(local, 'f.txt'), LOCAL_TIME, new Date(LOCAL_TIME.getTime() + 500));
    }],
    ['replaced by another file of the same size and time', () => {
      fs.writeFileSync(path.join(local, 'tmp'), 'content');
      fs.utimesSync(path.join(local, 'tmp'), LOCAL_TIME, LOCAL_TIME);
      fs.renameSync(path.join(local, 'tmp'), path.join(local, 'f.txt'));
    }],
    ['replaced by a link', () => {
      fs.unlinkSync(path.join(local, 'f.txt'));
      fs.symlinkSync('/etc/hosts', path.join(local, 'f.txt'));
    }],
    ['removed', () => fs.unlinkSync(path.join(local, 'f.txt'))],
    ['replaced by a FIFO, which does not block', () => {
      fs.unlinkSync(path.join(local, 'f.txt'));
      childProcess.execFileSync('mkfifo', [path.join(local, 'f.txt')]);
    }],
  ])('a file %s: LOCAL_CHANGED, no document', async (name, change) => {
    expect(await changedBetween(change)).toEqual([{ code: 'LOCAL_CHANGED', path: 'f.txt' }]);
  });

  test('a file without identity: LOCAL_UNSUPPORTED', async () => {
    const made = await plan();
    made.transfers.find(t => t.srcFsPath.endsWith('f.txt')).sourceEntry.id = undefined;
    expect(await problemsOf(describeUploadPlan(made, { destination: DESTINATION }))).toEqual([{ code: 'LOCAL_UNSUPPORTED', path: 'f.txt' }]);
  });

  test('a file that cannot be read: LOCAL_UNREADABLE, without its content', async () => {
    const made = await plan();
    const original = fs.promises.open;
    jest.spyOn(fs.promises, 'open').mockImplementation((file, ...rest) =>
      file.endsWith('f.txt') ? Promise.reject(Object.assign(new Error('secret content'), { code: 'EACCES' })) : original(file, ...rest)
    );
    let error;
    try {
      await describeUploadPlan(made, { destination: DESTINATION });
    } catch (caught) {
      error = caught;
    }
    expect(error.problems).toEqual([{ code: 'LOCAL_UNREADABLE', path: 'f.txt' }]);
    expect(error.message).not.toContain('secret');
  });
});

describe('the links', () => {
  test.each([
    ['in the same folder', { a: { t: 'x', l: { link: 't' } } }, 'a/l', null],
    ['up and down', { a: { l: { link: '../b/t' } }, b: { t: 'x' } }, 'a/l', null],
    ['to the root', { a: { l: { link: '..' } } }, 'a/l', null],
    ['to a folder', { a: { l: { link: '../b' } }, b: { t: 'x' } }, 'a/l', null],
    ['dangling inside the root', { a: { l: { link: 'none/deeper' } } }, 'a/l', null],
    ['absolute', { l: { link: '/etc/hosts' } }, 'l', 'LINK_OUTSIDE_ROOT'],
    ['above the root', { a: { l: { link: '../../outside' } } }, 'a/l', 'LINK_OUTSIDE_ROOT'],
    ['with ".." after a real folder', { a: { sub: {}, l: { link: 'sub/../../../x' } } }, 'a/l', 'LINK_OUTSIDE_ROOT'],
    ['with ".." after a name', { a: { l: { link: 'lnk/../../x' }, lnk: { link: '/etc' } } }, 'a/l', 'LINK_OUTSIDE_ROOT'],
    ['through a link', { l: { link: 'lnk/hosts' }, lnk: { link: '/etc' } }, 'l', 'LINK_OUTSIDE_ROOT'],
    ['to another link', { l: { link: 'l2' }, l2: { link: '/etc/hosts' } }, 'l', 'LINK_OUTSIDE_ROOT'],
    ['through a file', { l: { link: 'f/x' }, f: 'x' }, 'l', 'LINK_OUTSIDE_ROOT'],
    ['to a file named as a folder with "/."', { l: { link: 'f/.' }, f: 'x' }, 'l', 'LINK_OUTSIDE_ROOT'],
    ['to a file named as a folder with "/"', { l: { link: 'f/' }, f: 'x' }, 'l', 'LINK_OUTSIDE_ROOT'],
    ['to a folder named with "/"', { l: { link: 'd/' }, d: {} }, 'l', null],
    ['with a backslash', { l: { link: '..\\..\\x' } }, 'l', 'LINK_OUTSIDE_ROOT'],
  ])('a link %s', async (name, tree, linkPath, code) => {
    build(local, tree, LOCAL_TIME);
    const result = describeUploadPlan(await plan({ select: [linkPath] }), { destination: DESTINATION });
    if (code) {
      expect(await problemsOf(result)).toEqual([{ code, path: linkPath }]);
    } else {
      const document = await result;
      expect(document.operations.find(op => op.path === linkPath)).toMatchObject({ type: 'symlink', remote: null });
    }
  });

  test('a link replaced after the plan: LOCAL_CHANGED', async () => {
    build(local, { l: { link: 't' }, t: 'x' }, LOCAL_TIME);
    const made = await plan();
    // Made beside the old link, then moved over it: a file system that reuses a
    // freed inode at once (ext4) cannot give the new link the identity of the old.
    fs.symlinkSync('/etc/hosts', path.join(local, 'l.new'));
    fs.renameSync(path.join(local, 'l.new'), path.join(local, 'l'));
    expect(await problemsOf(describeUploadPlan(made, { destination: DESTINATION }))).toEqual([{ code: 'LOCAL_CHANGED', path: 'l' }]);
  });
});

describe('the folders of the local root', () => {
  // A view of the local file system whose listing of a folder runs `around`.
  function listing(around) {
    const view = Object.create(localFs);
    Object.defineProperty(view, 'list', {
      value: async dir => around(dir, () => localFs.list(dir)),
    });
    return view;
  }

  function planWith(view, root = local) {
    return planSync({
      source: { fs: view, root, side: 'local' },
      target: { fs: remoteFs(), root: remote, side: 'remote' },
      direction: TransferDirection.LOCAL_TO_REMOTE,
      option: { reportExtraneous: true },
      transferSettings: {},
      reverseTransferSettings: {},
      ends: [],
      documents: { openDocuments: () => [] },
    });
  }

  beforeEach(() => {
    build(local, { a: { 'x.txt': 'inside' } }, LOCAL_TIME);
    build(base, { outside: { 'x.txt': 'secret' } }, LOCAL_TIME);
  });

  const swap = () => {
    fs.renameSync(path.join(local, 'a'), path.join(base, 'a-real'));
    fs.symlinkSync(path.join(base, 'outside'), path.join(local, 'a'));
  };
  const restore = () => {
    fs.unlinkSync(path.join(local, 'a'));
    fs.renameSync(path.join(base, 'a-real'), path.join(local, 'a'));
  };

  test('a folder replaced by a link before it is listed: the plan fails', async () => {
    const view = listing(async (dir, list) => {
      if (dir === path.join(local, 'a')) {
        swap();
      }
      return list();
    });
    await expect(planWith(view)).rejects.toThrow(/changed during the comparison/);
  });

  test('a folder replaced by a link only while it is listed: LOCAL_CHANGED', async () => {
    const view = listing(async (dir, list) => {
      if (dir !== path.join(local, 'a')) {
        return list();
      }
      swap();
      try {
        return await list();
      } finally {
        restore();
      }
    });
    const made = await planWith(view);
    expect(await problemsOf(describeUploadPlan(made, { destination: DESTINATION }))).toEqual([{ code: 'LOCAL_CHANGED', path: 'a/x.txt' }]);
  });

  describe('a root that is a link', () => {
    let alias;
    beforeEach(() => {
      alias = path.join(base, 'alias');
      fs.symlinkSync(local, alias);
    });
    const repoint = target => {
      fs.unlinkSync(alias);
      fs.symlinkSync(target, alias);
    };

    test('pointed elsewhere while it is listed: the plan fails', async () => {
      const view = listing(async (dir, list) => {
        if (dir === alias) {
          repoint(path.join(base, 'outside'));
        }
        return list();
      });
      await expect(planWith(view, alias)).rejects.toThrow(/changed during the comparison/);
    });

    test('pointed elsewhere only while it is listed: the folders listed there are refused', async () => {
      build(path.join(base, 'outside'), { a: { 'x.txt': 'secret' } }, LOCAL_TIME);
      const view = listing(async (dir, list) => {
        if (dir !== alias) {
          return list();
        }
        repoint(path.join(base, 'outside'));
        try {
          return await list();
        } finally {
          repoint(local);
        }
      });
      // The folder listed there is not the one that the root leads to again.
      await expect(planWith(view, alias)).rejects.toThrow(/alias.a changed during the comparison/);
    });

    test('pointed elsewhere after the plan, even without any transfer: LOCAL_CHANGED at the root', async () => {
      build(remote, { a: { 'x.txt': 'inside' } }, LOCAL_TIME);
      const made = await planWith(localFs, alias);
      expect(made.transfers).toEqual([]);
      fs.mkdirSync(path.join(base, 'empty'));
      repoint(path.join(base, 'empty'));
      expect(await problemsOf(describeUploadPlan(made, { destination: DESTINATION }))).toEqual([{ code: 'LOCAL_CHANGED', path: '.' }]);
    });

    test('unchanged: the document gives the real path of the root', async () => {
      const document = await describeUploadPlan(await planWith(localFs, alias), { destination: DESTINATION });
      expect(document.localRoot).toBe(local);
    });
  });

  test('a root folder replaced by another one after the plan: LOCAL_CHANGED at the root', async () => {
    build(remote, { a: { 'x.txt': 'inside' } }, LOCAL_TIME);
    const made = await plan();
    expect(made.transfers).toEqual([]);
    fs.renameSync(local, path.join(base, 'old-local'));
    fs.mkdirSync(local);
    expect(await problemsOf(describeUploadPlan(made, { destination: DESTINATION }))).toEqual([{ code: 'LOCAL_CHANGED', path: '.' }]);
  });

  test('a folder moved and replaced by a link to it after the plan: LOCAL_CHANGED', async () => {
    fs.symlinkSync('x.txt', path.join(local, 'a', 'l'));
    const made = await plan();
    fs.renameSync(path.join(local, 'a'), path.join(local, 'moved'));
    fs.symlinkSync('moved', path.join(local, 'a'));
    expect(await problemsOf(describeUploadPlan(made, { destination: DESTINATION }))).toEqual([
      { code: 'LOCAL_CHANGED', path: 'a/l' },
      { code: 'LOCAL_CHANGED', path: 'a/x.txt' },
    ]);
  });
});

describe('the problems', () => {
  test('every one, sorted, and no document', async () => {
    build(local, { 'f.txt': 'f', 'g.txt': 'g', l: { link: '/etc' } }, LOCAL_TIME);
    const made = await plan({ select: ['zz', 'l', 'g.txt/x', 'f.txt'] });
    expect(await problemsOf(describeUploadPlan(made, { destination: DESTINATION }))).toEqual([
      { code: 'PATH_NOT_FOLDER', path: 'g.txt/x' },
      { code: 'LINK_OUTSIDE_ROOT', path: 'l' },
      { code: 'PATH_NOT_FOUND', path: 'zz' },
    ]);
  });

  test('a root that the ignore setting excludes', async () => {
    build(local, { 'f.txt': 'f' }, LOCAL_TIME);
    const ignore = fsPath => fsPath === local;
    expect(await problemsOf(describe_({ option: { ignore } }))).toEqual([{ code: 'PATH_EXCLUDED', path: '.' }]);
    expect(await problemsOf(describe_({ option: { ignore }, select: ['f.txt'] }))).toEqual([{ code: 'PATH_EXCLUDED', path: 'f.txt' }]);
    // An end that came already comes first.
    const end = new EndEvent();
    end.emit(new Error('cancelled before'));
    await expect(describeUploadPlan(await plan({ option: { ignore } }), { destination: DESTINATION }, { ends: [end.on] })).rejects.toThrow('cancelled before');
  });
});

describe('a plan that cannot be described', () => {
  beforeEach(() => build(local, { 'f.txt': 'f' }, LOCAL_TIME));

  test.each([
    ['without the report of extraneous entries', { option: { reportExtraneous: false } }],
    ['with update', { option: { update: true } }],
    ['with a temporary file', { transferSettings: { useTempFile: true } }],
  ])('%s', async (name, options) => {
    await expect(describe_(options)).rejects.toThrow(/upload plan/);
  });

  test('with a destination that is not an id', async () => {
    await expect(describe_({}, { destination: 'host:22' })).rejects.toThrow(/destination/);
  });

  test('a download', async () => {
    const made = await planSync({
      source: { fs: remoteFs(), root: remote, side: 'remote' },
      target: { fs: localFs, root: local, side: 'local' },
      direction: TransferDirection.REMOTE_TO_LOCAL,
      option: {},
      transferSettings: {},
      reverseTransferSettings: {},
      ends: [],
      documents: { openDocuments: () => [] },
    });
    await expect(describeUploadPlan(made, { destination: DESTINATION })).rejects.toThrow(/upload plan/);
  });
});

describe('reads only, and closes each file', () => {
  let opened;
  let closed;
  let events;

  beforeEach(() => {
    build(local, { a: { 'x.txt': 'x'.repeat(200000) }, 'b.txt': 'b', l: { link: 'b.txt' } }, LOCAL_TIME);
    build(remote, { 'b.txt': 'older', extra: 'e' }, REMOTE_TIME);
    opened = [];
    closed = 0;
    events = [];
    const original = fs.promises.open;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, ...rest) => {
      opened.push(flags);
      const handle = await original(file, flags, ...rest);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        closed += 1;
        events.push('close');
      };
      return handle;
    });
  });

  test('nothing is written, locally or remotely, and each file is opened read only', async () => {
    const before = [snapshot(local), snapshot(remote)];
    CHANGES.filter(name => name !== 'put' && name !== 'futimes').forEach(name => {
      jest.spyOn(localFs, name).mockImplementation(() => {
        throw new Error(`The local file system was asked to ${name}`);
      });
    });
    const writes = ['writeFile', 'appendFile', 'mkdir', 'rm', 'rmdir', 'unlink', 'rename', 'symlink', 'chmod', 'utimes', 'truncate', 'copyFile'];
    writes.forEach(name => jest.spyOn(fs.promises, name).mockImplementation(() => Promise.reject(new Error(`fs.promises.${name}`))));
    writes.forEach(name => jest.spyOn(fs, `${name}Sync`).mockImplementation(() => {
      throw new Error(`fs.${name}Sync`);
    }));
    await describe_();
    jest.restoreAllMocks();
    expect([snapshot(local), snapshot(remote)]).toEqual(before);
    const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND, O_NOFOLLOW } = fs.constants;
    expect(opened).toHaveLength(2);
    opened.forEach(flags => {
      expect(flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)).toBe(0);
      expect(flags & O_NOFOLLOW).toBe(O_NOFOLLOW);
    });
  });

  test('closed after success and after a changed file', async () => {
    await describe_();
    expect(closed).toBe(opened.length);
    const made = await plan();
    fs.appendFileSync(path.join(local, 'b.txt'), '!');
    await expect(describeUploadPlan(made, { destination: DESTINATION })).rejects.toBeInstanceOf(PlanProblemsError);
    expect(closed).toBe(opened.length);
  });

  test('an end that came already stops the description before any read', async () => {
    const end = new EndEvent();
    end.emit(new Error('cancelled before'));
    const made = await plan();
    await expect(describeUploadPlan(made, { destination: DESTINATION }, { ends: [end.on] })).rejects.toThrow('cancelled before');
    expect(opened).toEqual([]);
    expect(end.size).toBe(0);
  });

  test('an end during a read: the file is closed, then the description fails with the end', async () => {
    const made = await plan();
    const end = new EndEvent();
    const original = realOpen;
    fs.promises.open.mockImplementation(async (file, flags, ...rest) => {
      opened.push(flags);
      const handle = await original(file, flags, ...rest);
      const read = handle.read.bind(handle);
      handle.read = async (...args) => {
        end.emit(new Error('cancelled during read'));
        return read(...args);
      };
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        closed += 1;
        events.push('close');
      };
      return handle;
    });
    await describeUploadPlan(made, { destination: DESTINATION }, { ends: [end.on] }).catch(error => events.push(error.message));
    expect(events).toEqual(['close', 'cancelled during read']);
    expect(opened).toHaveLength(1);
    expect(end.size).toBe(0);
  });

  test('an end during the last close: the description fails all the same', async () => {
    const made = await plan({ select: ['b.txt'] });
    const end = new EndEvent();
    fs.promises.open.mockImplementation(async (file, flags, ...rest) => {
      opened.push(flags);
      const handle = await realOpen(file, flags, ...rest);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        end.emit(new Error('cancelled during close'));
        await close();
        closed += 1;
      };
      return handle;
    });
    await expect(describeUploadPlan(made, { destination: DESTINATION }, { ends: [end.on] })).rejects.toThrow('cancelled during close');
    expect(closed).toBe(1);
  });

  test('an end during an open: the file is closed when it opens, then the description fails', async () => {
    const made = await plan();
    const end = new EndEvent();
    const original = realOpen;
    fs.promises.open.mockImplementation(async (file, flags, ...rest) => {
      opened.push(flags);
      end.emit(new Error('cancelled during open'));
      const handle = await original(file, flags, ...rest);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        closed += 1;
        events.push('close');
      };
      return handle;
    });
    await describeUploadPlan(made, { destination: DESTINATION }, { ends: [end.on] }).catch(error => events.push(error.message));
    expect(events).toEqual(['close', 'cancelled during open']);
    expect(closed).toBe(opened.length);
  });
});
