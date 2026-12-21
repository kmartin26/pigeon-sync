// The selection of paths and the report of extraneous entries of the sync
// planner. Real temporary folders: the local side, and the remote side through
// a remote file system that reads the disk.
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const { planSync, normalizeSelection, SelectionError, SyncPlanError } = require('../../src/core/sync/syncPlan');
const { TransferDirection, FileType } = require('../../src/core');
const localFs = require('../../src/core/localFs').default;
const RemoteFs = require('../helper/localRemoteFs').default;

const L2R = TransferDirection.LOCAL_TO_REMOTE;
const R2L = TransferDirection.REMOTE_TO_LOCAL;
const LOCAL_TIME = new Date('2026-01-02T03:04:05Z');
const REMOTE_TIME = new Date('2025-01-02T03:04:05Z');

let base;
let local;
let remote;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-select-')));
  local = path.join(base, 'local');
  remote = path.join(base, 'remote');
  fs.mkdirSync(local);
  fs.mkdirSync(remote);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

// A tree: a string is a file, an object a folder, { link } a link, { fifo } a FIFO.
function build(root, tree, time) {
  Object.keys(tree).forEach(name => {
    const value = tree[name];
    const fsPath = path.join(root, name);
    if (typeof value === 'string') {
      fs.writeFileSync(fsPath, value);
      fs.utimesSync(fsPath, time, time);
    } else if (value.link !== undefined) {
      fs.symlinkSync(value.link, fsPath);
    } else if (value.fifo) {
      childProcess.execFileSync('mkfifo', [fsPath]);
    } else {
      fs.mkdirSync(fsPath);
      build(fsPath, value, time);
    }
  });
}

function remoteFs() {
  return new RemoteFs(path, { clientOption: {}, remoteTimeOffsetInHours: 0 });
}

function plan(option = {}, { select, direction = L2R, ignore, remoteSide = remoteFs() } = {}) {
  const localEnd = { fs: localFs, root: local, side: 'local' };
  const remoteEnd = { fs: remoteSide, root: remote, side: 'remote' };
  return planSync({
    source: direction === L2R ? localEnd : remoteEnd,
    target: direction === L2R ? remoteEnd : localEnd,
    direction,
    option: { ignore, ...option },
    transferSettings: {},
    reverseTransferSettings: {},
    ends: [],
    documents: { openDocuments: () => [] },
    select,
  });
}

const relative = (root, list) => list.map(fsPath => path.relative(root, fsPath)).sort();
const sent = p => relative(local, p.transfers.map(t => t.srcFsPath));
const created = p => relative(remote, p.folders.map(f => f.fsPath));
const extraneous = p => relative(remote, p.extraneous.map(e => e.fsPath));

describe('normalizeSelection', () => {
  test('sorts by code units, removes duplicates, a final slash and the paths that another one contains', () => {
    expect(normalizeSelection(['b', 'a/b/c', 'a-b', 'a/', 'a/b', 'b', 'ab'])).toEqual(['a', 'a-b', 'ab', 'b']);
    expect(normalizeSelection(['x/y.txt', 'x/y'])).toEqual(['x/y', 'x/y.txt']);
  });

  test.each([
    ['an empty path', ''],
    ['a lone slash', '/'],
    ['an absolute path', '/etc/passwd'],
    ['a parent', '../secret'],
    ['a parent inside', 'a/../../secret'],
    ['a current folder', './a'],
    ['an empty part', 'a//b'],
    ['two final slashes', 'a//'],
    ['a backslash', 'a\\..\\b'],
    ['a null character', 'a\0b'],
  ])('refuses %s, without quoting it', (name, value) => {
    let error;
    try {
      normalizeSelection(['ok', value]);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SelectionError);
    expect(error).toMatchObject({ code: 'PATH_INVALID', index: 1 });
    if (value.length > 1) {
      expect(error.message).not.toContain(value);
    }
  });

  test('refuses an empty selection, another value than a list of strings, and more than 1000 paths', () => {
    expect(() => normalizeSelection([])).toThrow(SelectionError);
    expect(() => normalizeSelection('a')).toThrow(SelectionError);
    expect(() => normalizeSelection([7])).toThrow(SelectionError);
    expect(() => normalizeSelection(Array.from({ length: 1001 }, (_, i) => `f${i}`))).toThrow(SelectionError);
    expect(normalizeSelection(Array.from({ length: 1000 }, (_, i) => `f${i}`))).toHaveLength(1000);
  });
});

describe('a selection', () => {
  beforeEach(() => {
    build(local, { a: { x: '1', y: '2', deep: { k: 'k' } }, b: { z: 'new' }, 'c.txt': 'c' }, LOCAL_TIME);
    build(remote, { b: { z: 'old', gone: 'g' }, other: 'o', a2: {} }, REMOTE_TIME);
  });

  test('the planner normalizes it and keeps it; an empty one is refused', async () => {
    expect((await plan({}, { select: ['b/', 'a/x', 'b'] })).selection).toEqual(['a/x', 'b']);
    await expect(plan({}, { select: [] })).rejects.toBeInstanceOf(SelectionError);
    expect((await plan({})).selection).toBeUndefined();
  });

  test('plans only the selected paths, and the folders that lead to them', async () => {
    const result = await plan({ reportExtraneous: true }, { select: ['a/x', 'b'] });
    expect(sent(result)).toEqual(['a/x', 'b/z']);
    expect(created(result)).toEqual(['a']);
    // Only inside the selection: b/gone, not other nor a2.
    expect(extraneous(result)).toEqual(['b/gone']);
    expect(result.unmatched).toEqual([]);
    expect(result.deletions).toEqual([]);
  });

  test('a folder that only the target has, above a selected path: not extraneous, the path is missing', async () => {
    build(remote, { q: { r: 'r', s: 's' } }, REMOTE_TIME);
    const result = await plan({ reportExtraneous: true }, { select: ['q/r', 'b'] });
    expect(extraneous(result)).toEqual(['b/gone']);
    expect(result.unmatched).toEqual([{ path: 'q/r', reason: 'missing' }]);
  });

  test('a folder that the target lacks is created with the selected content only', async () => {
    const result = await plan({}, { select: ['a/deep/k'] });
    expect(created(result)).toEqual(['a', 'a/deep']);
    expect(sent(result)).toEqual(['a/deep/k']);
  });

  test('without a selection, the whole root, as before', async () => {
    const result = await plan({});
    expect(sent(result)).toEqual(['a/deep/k', 'a/x', 'a/y', 'b/z', 'c.txt']);
    expect(result.extraneous).toEqual([]);
    expect(result.unmatched).toEqual([]);
  });

  test('an entry outside the selection still counts for the collisions of the target', async () => {
    build(local, { NEW: 'n' }, LOCAL_TIME);
    build(remote, { new: 'x' }, REMOTE_TIME);
    await expect(plan({}, { select: ['NEW'] })).rejects.toBeInstanceOf(SyncPlanError);
    // Without the remote entry, the same selection is planned.
    fs.unlinkSync(path.join(remote, 'new'));
    expect(sent(await plan({}, { select: ['NEW'] }))).toEqual(['NEW']);
  });

  test('a selected path that the plan does not reach: missing, excluded, not under a folder, or of another type', async () => {
    build(local, { secret: { k: 's' }, ln: { link: 'a' }, pipe: { fifo: true } }, LOCAL_TIME);
    const ignore = fsPath => path.basename(fsPath) === 'secret';
    const result = await plan({}, {
      ignore,
      select: ['nope', 'secret/k', 'c.txt/sub', 'ln/x', 'pipe', 'a/x'],
    });
    expect(result.unmatched).toEqual([
      { path: 'c.txt/sub', reason: 'not-folder' },
      { path: 'ln/x', reason: 'not-folder' },
      { path: 'nope', reason: 'missing' },
      { path: 'pipe', reason: 'unsupported' },
      { path: 'secret/k', reason: 'excluded' },
    ]);
    expect(sent(result)).toEqual(['a/x']);
    // A selected entry of another type is not also skipped.
    expect(result.skippedSource).toEqual([]);
  });

  test('a selected path under a folder that the target excludes', async () => {
    const ignore = (fsPath, side) => side === 'remote' && path.basename(fsPath) === 'b';
    const result = await plan({}, { ignore, select: ['b/z'] });
    expect(result.unmatched).toEqual([{ path: 'b/z', reason: 'excluded' }]);
    expect(result.transfers).toEqual([]);
  });

  test('a root that the ignore setting excludes: every selected path is excluded', async () => {
    const ignore = fsPath => fsPath === local;
    const result = await plan({}, { ignore, select: ['a', 'b/z'] });
    expect(result.excludedRoot).toBe(true);
    expect(result.unmatched).toEqual([
      { path: 'a', reason: 'excluded' },
      { path: 'b/z', reason: 'excluded' },
    ]);
  });
});

describe('extraneous entries', () => {
  test('are reported, a folder once without reading it, never deleted; excluded ones are not reported', async () => {
    build(local, { keep: 'k' }, LOCAL_TIME);
    build(remote, { keep: 'k', old: { inner: { deeper: 'd' } }, 'stale.txt': 's', 'skip.log': 'l', ln: { link: 'keep' } }, REMOTE_TIME);
    const listed = [];
    const remoteSide = remoteFs();
    const original = remoteSide.list;
    Object.defineProperty(remoteSide, 'list', {
      value(dir, ...rest) {
        listed.push(dir);
        return original.call(this, dir, ...rest);
      },
    });
    const ignore = fsPath => fsPath.endsWith('.log');
    const result = await plan({ reportExtraneous: true }, { ignore, remoteSide });
    expect(result.extraneous.map(e => [path.relative(remote, e.fsPath), e.type]).sort()).toEqual([
      ['ln', FileType.SymbolicLink],
      ['old', FileType.Directory],
      ['stale.txt', FileType.File],
    ]);
    expect(listed).toEqual([remote]);
    expect(result.deletions).toEqual([]);
    expect(result.kept).toEqual([]);
  });

  test('are not reported without the option, as before', async () => {
    build(remote, { 'stale.txt': 's' }, REMOTE_TIME);
    expect((await plan({})).extraneous).toEqual([]);
  });

  test('a local file against a remote entry of another type: a conflict when the plan reports, skipped as before otherwise', async () => {
    build(local, { f: 'x' }, LOCAL_TIME);
    childProcess.execFileSync('mkfifo', [path.join(remote, 'f')]);
    await expect(plan({ reportExtraneous: true })).rejects.toThrow(/not both files or both links/);
    expect((await plan({})).transfers).toEqual([]);
  });

  test('a source entry of another type is skipped and reported, not transferred', async () => {
    build(local, { pipe: { fifo: true }, f: 'x' }, LOCAL_TIME);
    const result = await plan({ reportExtraneous: true });
    expect(relative(local, result.skippedSource.map(e => e.fsPath))).toEqual(['pipe']);
    expect(sent(result)).toEqual(['f']);
    expect((await plan({})).skippedSource).toEqual([]);
  });
});

describe('the options', () => {
  test.each([['delete'], ['bothDiretions'], ['skipCreate'], ['ignoreExisting']])(
    '%s cannot go with a selection nor with the report of extraneous entries',
    async option => {
      await expect(plan({ [option]: true }, { select: ['a'] })).rejects.toThrow(/cannot be planned/);
      await expect(plan({ [option]: true, reportExtraneous: true })).rejects.toThrow(/cannot be planned/);
    }
  );
});

describe('the entries of each transfer', () => {
  test('an upload keeps the listed entries, and leaves replaces empty for the remote target as before', async () => {
    build(local, { f: 'new content' }, LOCAL_TIME);
    build(remote, { f: 'old' }, REMOTE_TIME);
    fs.writeFileSync(path.join(local, 'n'), 'n');
    const result = await plan({});
    const byName = name => result.transfers.find(t => path.basename(t.srcFsPath) === name);
    const stat = fs.lstatSync(path.join(local, 'f'));
    expect(byName('f').sourceEntry).toMatchObject({ type: FileType.File, size: 11, mtime: LOCAL_TIME.getTime(), id: `${stat.dev}:${stat.ino}` });
    expect(byName('f').targetEntry).toMatchObject({ type: FileType.File, size: 3, mtime: REMOTE_TIME.getTime() });
    expect(byName('f').replaces).toBeUndefined();
    expect(byName('n').targetEntry).toBeUndefined();
  });

  test('a download keeps replaces as before, and the same entry as targetEntry', async () => {
    build(local, { f: 'old' }, REMOTE_TIME);
    build(remote, { f: 'new content' }, LOCAL_TIME);
    const result = await plan({}, { direction: R2L });
    const [transfer] = result.transfers;
    expect(transfer.replaces).toMatchObject({ size: 3, mtime: REMOTE_TIME.getTime() });
    expect(transfer.targetEntry).toBe(transfer.replaces);
    expect(transfer.sourceEntry).toMatchObject({ size: 11 });
  });
});
