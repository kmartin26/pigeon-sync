// The remote file system of pigeon plan: a view that only reads, at most a
// few reads at once, within an inactivity timeout.
const path = require('path');
const { createRemoteView, READ_LIMIT } = require('../../src/cli/remoteView');
const { SFTPFileSystem, RemoteFileSystem, FileType } = require('../../src/core/fs');
const LocalRemoteFs = require('../helper/localRemoteFs').default;

// A remote file system whose reads wait until the test answers them.
function pendingFs() {
  const side = new LocalRemoteFs(path, { client: { isClosed: false, onEnd: () => () => undefined } });
  const calls = [];
  ['list', 'lstat', 'readlink'].forEach(name => {
    Object.defineProperty(side, name, {
      value: (...args) =>
        new Promise((resolve, reject) => {
          calls.push({ name, args, resolve, reject });
        }),
    });
  });
  return { side, calls };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

describe('createRemoteView', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test('keeps the prototype of the file system, so that the core still sees a remote one', () => {
    const sftp = Object.create(SFTPFileSystem.prototype);
    const view = createRemoteView(sftp, { timeout: 1000, onTimeout: () => undefined });
    expect(view.fs).toBeInstanceOf(SFTPFileSystem);
    expect(view.fs).toBeInstanceOf(RemoteFileSystem);
  });

  test('passes each read and its arguments to the file system, and gives its answer', async () => {
    const { side, calls } = pendingFs();
    const view = createRemoteView(side, { timeout: 1000, onTimeout: () => undefined });
    const listed = view.fs.list('/r', { strict: true });
    // A folder is listed once lstat finds it still a folder.
    expect(calls.map(call => [call.name, call.args])).toEqual([['lstat', ['/r']]]);
    calls[0].resolve({ type: FileType.Directory });
    await tick();
    expect(calls.map(call => [call.name, call.args])).toEqual([
      ['lstat', ['/r']],
      ['list', ['/r', { strict: true }]],
    ]);
    calls[1].resolve(['entry']);
    await expect(listed).resolves.toEqual(['entry']);
    const failed = view.fs.lstat('/x');
    const error = Object.assign(new Error('no such file'), { code: 2 });
    calls[2].reject(error);
    await expect(failed).rejects.toBe(error);
    expect(view.running).toBe(0);
  });

  test('a folder that is no longer a folder when it is listed: REMOTE_CHANGED, never listed', async () => {
    const { side, calls } = pendingFs();
    const view = createRemoteView(side, { timeout: 1000, onTimeout: () => undefined });
    for (const type of [FileType.SymbolicLink, FileType.File, FileType.Unknown]) {
      const listed = view.fs.list('/r/d');
      calls[calls.length - 1].resolve({ type });
      await expect(listed).rejects.toMatchObject({ code: 'REMOTE_CHANGED', exitCode: 4 });
    }
    // Gone before its lstat, or between its lstat and its listing.
    const gone = view.fs.list('/r/gone');
    calls[calls.length - 1].reject(Object.assign(new Error('no such file'), { code: 2 }));
    await expect(gone).rejects.toMatchObject({ code: 'REMOTE_CHANGED', exitCode: 4 });
    const goneLater = view.fs.list('/r/later');
    calls[calls.length - 1].resolve({ type: FileType.Directory });
    await tick();
    calls[calls.length - 1].reject(Object.assign(new Error('no such file'), { code: 2 }));
    await expect(goneLater).rejects.toMatchObject({ code: 'REMOTE_CHANGED', exitCode: 4 });
    // Another failure keeps its error.
    const refused = view.fs.list('/r/refused');
    const error = Object.assign(new Error('permission denied'), { code: 3 });
    calls[calls.length - 1].reject(error);
    await expect(refused).rejects.toBe(error);
    expect(calls.map(call => call.name)).toEqual(['lstat', 'lstat', 'lstat', 'lstat', 'lstat', 'list', 'lstat']);
    expect(view.running).toBe(0);
  });

  test('every other method throws, writes and reads of a content included', () => {
    const sftp = Object.create(SFTPFileSystem.prototype);
    const view = createRemoteView(sftp, { timeout: 1000, onTimeout: () => undefined });
    ['put', 'get', 'readFile', 'mkdir', 'ensureDir', 'unlink', 'rmdir', 'rename', 'renameAtomic', 'renameNoReplace', 'symlink', 'chmod', 'fchmod', 'futimes', 'open', 'close', 'fstat', 'end', 'connect'].forEach(name => {
      expect(() => view.fs[name]('/x')).toThrow(expect.objectContaining({ code: 'INTERNAL_ERROR' }));
    });
    expect(typeof view.fs.getClient).toBe('function');
  });

  test(`runs at most ${READ_LIMIT} reads at once, and the others in their order once an answer comes`, async () => {
    const { side, calls } = pendingFs();
    const view = createRemoteView(side, { timeout: 1000, onTimeout: () => undefined });
    const reads = Array.from({ length: READ_LIMIT + 3 }, (unused, index) => view.fs.list(`/d${index}`));
    reads.forEach(read => read.catch(() => undefined));
    expect(calls).toHaveLength(READ_LIMIT);
    expect(view.running).toBe(READ_LIMIT);
    calls[0].resolve([]);
    calls[1].reject(new Error('refused'));
    await tick();
    expect(calls.map(call => call.args[0]).slice(READ_LIMIT)).toEqual([`/d${READ_LIMIT}`, `/d${READ_LIMIT + 1}`]);
    expect(view.running).toBe(READ_LIMIT);
    calls.slice(2).forEach(call => call.resolve([]));
    await tick();
    calls.slice(READ_LIMIT + 2).forEach(call => call.resolve([]));
    await Promise.allSettled(reads);
    expect(calls).toHaveLength(READ_LIMIT + 3);
    expect(view.running).toBe(0);
  });

  test('an end rejects the waiting reads without sending them, and refuses the next ones', async () => {
    const { side, calls } = pendingFs();
    const view = createRemoteView(side, { limit: 2, timeout: 1000, onTimeout: () => undefined });
    const reads = [1, 2, 3, 4].map(index => view.fs.lstat(`/p${index}`));
    const end = new Error('the end');
    view.end(end);
    await expect(reads[2]).rejects.toBe(end);
    await expect(reads[3]).rejects.toBe(end);
    await expect(view.fs.readlink('/l')).rejects.toBe(end);
    expect(calls).toHaveLength(2);
    // The running reads end with the connection; an answer that comes later
    // sends nothing more.
    calls[0].resolve({});
    await expect(reads[0]).resolves.toEqual({});
    expect(calls).toHaveLength(2);
  });

  test('a read that never gets an answer: the timeout once, and the waiting reads are not sent', async () => {
    jest.useFakeTimers();
    const { side, calls } = pendingFs();
    const onTimeout = jest.fn();
    const view = createRemoteView(side, { limit: 1, timeout: 1000, onTimeout });
    view.fs.list('/a').catch(() => undefined);
    view.fs.list('/b').catch(() => undefined);
    jest.advanceTimersByTime(999);
    expect(onTimeout).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(5000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
  });

  test('a server slow but active: each answer gives the next one the whole delay, without any timeout', async () => {
    jest.useFakeTimers();
    const { side, calls } = pendingFs();
    const onTimeout = jest.fn();
    const view = createRemoteView(side, { limit: 1, timeout: 1000, onTimeout });
    const reads = [1, 2, 3, 4, 5].map(index => view.fs.lstat(`/p${index}`));
    for (let index = 0; index < 5; index += 1) {
      jest.advanceTimersByTime(900);
      calls[index].resolve({});
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.all(reads);
    expect(onTimeout).not.toHaveBeenCalled();
    // Without any read, no timer runs.
    jest.advanceTimersByTime(10000);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  test('the time between two reads does not count', async () => {
    jest.useFakeTimers();
    const { side, calls } = pendingFs();
    const onTimeout = jest.fn();
    const view = createRemoteView(side, { timeout: 1000, onTimeout });
    const first = view.fs.lstat('/a');
    calls[0].resolve({});
    await first;
    jest.advanceTimersByTime(5000);
    const second = view.fs.lstat('/b');
    jest.advanceTimersByTime(999);
    calls[1].resolve({});
    await second;
    expect(onTimeout).not.toHaveBeenCalled();
  });

  test('a read that throws at once: its error, and the count of running reads stays right', async () => {
    const side = new LocalRemoteFs(path, { client: { isClosed: false, onEnd: () => () => undefined } });
    const error = new Error('at once');
    Object.defineProperty(side, 'lstat', {
      value: () => {
        throw error;
      },
    });
    const view = createRemoteView(side, { timeout: 1000, onTimeout: () => undefined });
    await expect(view.fs.lstat('/x')).rejects.toBe(error);
    expect(view.running).toBe(0);
  });
});
