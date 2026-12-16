const { Readable } = require('stream');
// `src/core` must be loaded first: the modules import each other.
require('../../src/core');
const { FTPFileSystem } = require('../../src/core/fs');
const { default: upath } = require('../../src/core/upath');
const { default: logger } = require('../../src/logger');

const COMMANDS = ['list', 'get', 'put', 'delete', 'rmdir', 'mkdir', 'rename', 'site', 'setLastMod', 'abort'];

// A file system whose client records the commands it is asked to send.
function createFs() {
  const client = new FTPFileSystem(upath, { clientOption: {}, logger }).getClient();
  const ftp = {};
  COMMANDS.forEach(name => {
    ftp[name] = jest.fn((...args) => {
      const cb = args.pop();
      cb(undefined, []);
    });
  });
  client.getFsClient = () => ftp;
  client._endClient = () => undefined;
  const fs = new FTPFileSystem(upath, { client, logger });
  const add = jest.spyOn(fs.queue, 'add');
  return { fs, ftp, add };
}

function source() {
  return new Readable({ read() {} });
}

const BAD = '/site/x\r\nDELE victim.txt';
const SAFE = '/site/a.txt';

const operations = {
  lstat: fs => fs.lstat(BAD),
  list: fs => fs.list(BAD),
  get: fs => fs.get(BAD),
  put: fs => fs.put(source(), BAD),
  unlink: fs => fs.unlink(BAD),
  rmdir: fs => fs.rmdir(BAD, false),
  'rmdir (recursive)': fs => fs.rmdir(BAD, true),
  mkdir: fs => fs.mkdir(BAD),
  ensureDir: fs => fs.ensureDir(BAD),
  chmod: fs => fs.chmod(BAD, 0o644),
  'rename (source)': fs => fs.rename(BAD, SAFE),
  'rename (destination)': fs => fs.rename(SAFE, BAD),
  'renameNoReplace (source)': fs => fs.renameNoReplace(BAD, SAFE),
  'renameNoReplace (destination)': fs => fs.renameNoReplace(SAFE, BAD),
  futimes: fs => fs.futimes({ path: BAD, flags: 'w' }, 0, 1),
};

function expectRefused(error, path = BAD) {
  expect(error.message).toBe(
    `FTP cannot send the path ${JSON.stringify(path)}: it contains a line break or NUL`
  );
  expect(error.message).not.toMatch(/[\r\n\0]/);
}

describe('FTP paths with a line break or NUL', () => {
  describe.each([
    ['the file system', fs => fs],
    ['a guarded view', fs => fs.guardedBy(() => undefined)],
  ])('%s', (_label, viewOf) => {
    test.each(Object.keys(operations))('refuses %s before any command', async name => {
      const { fs, ftp, add } = createFs();

      const error = await operations[name](viewOf(fs)).then(
        () => undefined,
        err => err
      );

      expect(error).toBeInstanceOf(Error);
      expectRefused(error);
      COMMANDS.forEach(command => expect(ftp[command]).not.toHaveBeenCalled());
      expect(add).not.toHaveBeenCalled();
    });
  });

  test.each([
    ['CR', '/site/a\rb'],
    ['LF', '/site/a\nb'],
    ['NUL', '/site/a\0b'],
  ])('refuses a path with %s', async (_label, path) => {
    const { fs, ftp } = createFs();

    const error = await fs.unlink(path).then(() => undefined, err => err);

    expectRefused(error, path);
    expect(ftp.delete).not.toHaveBeenCalled();
  });

  test('refuses lstat when a folder of the path has a line break', async () => {
    const { fs, ftp, add } = createFs();
    const path = `${BAD}/a.txt`;

    const error = await fs.lstat(path).then(() => undefined, err => err);

    expectRefused(error, path);
    expect(ftp.list).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  test('destroys the source of a refused upload', async () => {
    const { fs } = createFs();
    const input = source();

    await expect(fs.put(input, BAD)).rejects.toThrow('line break or NUL');

    expect(input.destroyed).toBe(true);
  });

  test('refuses futimes without taking it for an MFMT that the server does not support', async () => {
    const { fs, ftp } = createFs();

    await expect(fs.futimes({ path: BAD, flags: 'w' }, 0, 1)).rejects.toThrow('line break or NUL');
    expect(fs._supportMFMT).toBe(true);

    await fs.futimes({ path: SAFE, flags: 'w' }, 0, 1);
    expect(ftp.setLastMod).toHaveBeenCalledTimes(1);
  });

  test('refuses futimes when the server does not support MFMT', async () => {
    const { fs, ftp } = createFs();
    fs._supportMFMT = false;

    await expect(fs.futimes({ path: BAD, flags: 'w' }, 0, 1)).rejects.toThrow('line break or NUL');
    expect(ftp.setLastMod).not.toHaveBeenCalled();
  });

  test('sends the paths with other characters as before', async () => {
    const { fs, ftp } = createFs();
    const path = '/site/tab\there é.txt';

    await fs.unlink(path);
    await fs.mkdir(path);
    await fs.list(path);

    expect(ftp.delete).toHaveBeenCalledWith(path, expect.any(Function));
    expect(ftp.mkdir).toHaveBeenCalledWith(path, expect.any(Function));
    expect(ftp.list).toHaveBeenCalledWith(path, expect.any(Function));
  });
});
