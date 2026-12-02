const fs = require('fs');
const {
  requestUpload,
  isUploadPending,
  noteDownloaded,
  reset,
  toKey,
} = require('../../src/modules/autoUpload');

const FILE = '/workspace/src/a.js';

function fileStat(mtimeMs, size) {
  return { isFile: () => true, mtimeMs, size };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

describe('autoUpload', () => {
  let stat;
  let now;

  beforeEach(() => {
    now = 1000000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    stat = jest.spyOn(fs.promises, 'stat').mockResolvedValue(fileStat(1500.5, 10));
  });

  afterEach(() => {
    reset();
    jest.restoreAllMocks();
  });

  test('uploads a file version once', async () => {
    const run = jest.fn().mockResolvedValue(undefined);

    await requestUpload(FILE, run);
    await requestUpload(FILE, run);

    expect(run).toHaveBeenCalledTimes(1);
  });

  test('uploads again when the file changed', async () => {
    const run = jest.fn().mockResolvedValue(undefined);

    await requestUpload(FILE, run);
    stat.mockResolvedValue(fileStat(2500.5, 10));
    await requestUpload(FILE, run);

    expect(run).toHaveBeenCalledTimes(2);
  });

  test('uploads again once the record has expired', async () => {
    const run = jest.fn().mockResolvedValue(undefined);

    await requestUpload(FILE, run);
    now += 10 * 1000;
    await requestUpload(FILE, run);

    expect(run).toHaveBeenCalledTimes(2);
  });

  test('joins a running upload of the same version instead of starting another', async () => {
    const pending = deferred();
    const run = jest.fn(() => pending.promise);

    const first = requestUpload(FILE, run);
    const second = requestUpload(FILE, run);
    await flush();
    expect(isUploadPending(FILE)).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);

    pending.resolve();
    await Promise.all([first, second]);

    expect(run).toHaveBeenCalledTimes(1);
    expect(isUploadPending(FILE)).toBe(false);
  });

  test('uploads a change made during an upload after it, never at the same time', async () => {
    const pending = deferred();
    let running = 0;
    let maxRunning = 0;
    const run = jest.fn(async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      if (run.mock.calls.length === 1) {
        await pending.promise;
      }
      running -= 1;
    });

    const first = requestUpload(FILE, run);
    await flush();
    stat.mockResolvedValue(fileStat(2500.5, 12));
    const second = requestUpload(FILE, run);
    await flush();
    expect(run).toHaveBeenCalledTimes(1);

    pending.resolve();
    await Promise.all([first, second]);

    expect(run).toHaveBeenCalledTimes(2);
    expect(maxRunning).toBe(1);
  });

  test('uses the latest request when two paths share a key', async () => {
    const pending = deferred();
    const runFirst = jest.fn(() => pending.promise);
    const runSecond = jest.fn().mockResolvedValue(undefined);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });

    try {
      const first = requestUpload('/workspace/a.js', runFirst);
      await flush();
      stat.mockResolvedValue(fileStat(2500.5, 12));
      const second = requestUpload('/workspace/A.js', runSecond);
      pending.resolve();
      await Promise.all([first, second]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }

    expect(runFirst).toHaveBeenCalledTimes(1);
    expect(runSecond).toHaveBeenCalledTimes(1);
    expect(stat).toHaveBeenLastCalledWith('/workspace/A.js');
  });

  test('never skips an upload on a filesystem that stores whole seconds', async () => {
    stat.mockResolvedValue(fileStat(2000, 10));
    const run = jest.fn().mockResolvedValue(undefined);

    await requestUpload(FILE, run);
    await requestUpload(FILE, run);

    expect(run).toHaveBeenCalledTimes(2);
  });

  test('uploads again after a failure, which is reported to the first caller only', async () => {
    const pending = deferred();
    const run = jest.fn(() => pending.promise);

    const first = requestUpload(FILE, run);
    const second = requestUpload(FILE, run);
    await flush();
    pending.reject(new Error('connection lost'));

    await expect(second).resolves.toBeUndefined();
    await expect(first).rejects.toThrow('connection lost');
    expect(isUploadPending(FILE)).toBe(false);

    run.mockResolvedValue(undefined);
    await requestUpload(FILE, run);
    expect(run).toHaveBeenCalledTimes(3);
  });

  test('does not upload a file that no longer exists', async () => {
    stat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    const run = jest.fn().mockResolvedValue(undefined);

    await requestUpload(FILE, run);

    expect(run).not.toHaveBeenCalled();
  });

  test('always uploads a directory', async () => {
    stat.mockResolvedValue({ isFile: () => false, mtimeMs: 1500.5, size: 64 });
    const run = jest.fn().mockResolvedValue(undefined);

    await requestUpload('/workspace/src', run);
    await requestUpload('/workspace/src', run);

    expect(run).toHaveBeenCalledTimes(2);
  });

  test('does not upload back a file that was just downloaded', async () => {
    jest.spyOn(fs, 'statSync').mockReturnValue({ mtimeMs: 3000, size: 20 });
    stat.mockResolvedValue(fileStat(3000, 20));
    const run = jest.fn().mockResolvedValue(undefined);

    noteDownloaded(FILE);
    await requestUpload(FILE, run);
    expect(run).not.toHaveBeenCalled();

    stat.mockResolvedValue(fileStat(4500.5, 21));
    await requestUpload(FILE, run);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('forgets a downloaded file that can not be inspected', async () => {
    const statSync = jest.spyOn(fs, 'statSync').mockReturnValue({ mtimeMs: 1500.5, size: 10 });
    const run = jest.fn().mockResolvedValue(undefined);

    noteDownloaded(FILE);
    statSync.mockImplementation(() => {
      throw new Error('gone');
    });
    noteDownloaded(FILE);
    await requestUpload(FILE, run);

    expect(run).toHaveBeenCalledTimes(1);
  });

  describe('toKey', () => {
    test('ignores the case of the drive letter and of the name on Windows', () => {
      expect(toKey('C:\\Work\\Site\\a.js', 'win32')).toBe(toKey('c:\\work\\site\\A.js', 'win32'));
      expect(toKey('c:\\work\\site\\..\\site\\a.js', 'win32')).toBe('c:\\work\\site\\a.js');
    });

    test('ignores the case on macOS', () => {
      expect(toKey('/Users/Me/Site/a.js', 'darwin')).toBe('/users/me/site/a.js');
    });

    test('keeps the case on Linux', () => {
      expect(toKey('/home/me/Site//a.js', 'linux')).toBe('/home/me/Site/a.js');
    });
  });
});
