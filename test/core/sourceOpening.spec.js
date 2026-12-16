jest.mock('fs');

const { PassThrough, Readable } = require('stream');
const { vol } = require('memfs');
const fs = require('fs');
const { SFTP } = require('ssh2/lib/protocol/SFTP');
// `src/core` must be loaded first: the modules import each other.
require('../../src/core');
const { FTPFileSystem, SFTPFileSystem, LocalFileSystem, FileType } = require('../../src/core/fs');
const { default: FileSystem, ERROR_MSG_STREAM_INTERRUPT } = require('../../src/core/fs/fileSystem');
const { default: upath } = require('../../src/core/upath');
const { default: TransferTask, TransferDirection } = require('../../src/core/transferTask');
const { default: logger } = require('../../src/logger');

function turns(count) {
  let chain = Promise.resolve();
  for (let index = 0; index < count; index++) {
    chain = chain.then(() => new Promise(resolve => setImmediate(resolve)));
  }
  return chain;
}

// Tells how a promise ended.
function follow(running) {
  let state = 'pending';
  running.then(
    () => {
      state = 'done';
    },
    error => {
      state = error;
    }
  );
  return () => state;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, ko) => {
    resolve = ok;
    reject = ko;
  });
  return { promise, resolve, reject };
}

// A source with `content`.
function source(content = 'content') {
  const stream = new Readable({ read() {} });
  stream.push(content);
  stream.push(null);
  return stream;
}

// A file system whose library client is `client`.
function createFs(Constructor, client) {
  const remote = new Constructor(upath, { clientOption: {} }).getClient();
  remote.getFsClient = () => client;
  remote._endClient = () => undefined;
  return new Constructor(upath, { client: remote });
}

// An SFTP server, for the read streams of ssh2. Its file has `content`. The
// opening of a file is answered at once, or by `answerOpen()` with `holdOpen`.
// A failed read is answered in the same turn: its error comes before the
// caller of `get` goes on.
function fakeSftp({ openError, readError, closeError, content = 'content', holdOpen = false } = {}) {
  const sftp = Object.create(SFTP.prototype);
  sftp.server = false;
  const pending = [];
  sftp.open = jest.fn((fsPath, flags, mode, cb) => {
    const answer = () => (openError ? cb(openError) : cb(null, Buffer.from('h')));
    if (holdOpen) {
      pending.push(answer);
    } else {
      setImmediate(answer);
    }
  });
  sftp.read = jest.fn((handle, buffer, offset, length, position, cb) => {
    if (readError) {
      cb(readError);
      return;
    }
    const data = Buffer.from(content).subarray(position, position + length);
    data.copy(buffer, offset);
    setImmediate(() => cb(null, data.length));
  });
  sftp.close = jest.fn((handle, cb) => setImmediate(() => cb(closeError || null)));
  return { sftp, answerOpen: () => pending.splice(0).forEach(answer => answer()) };
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks).toString()));
  });
}

beforeEach(() => {
  vol.reset();
  vol.mkdirSync('/local', { recursive: true });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('the local get', () => {
  test('rejects a file that cannot be opened', async () => {
    await expect(new LocalFileSystem(upath).get('/local/missing')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('resolves once the file is open', async () => {
    fs.writeFileSync('/local/file', 'whole');
    const stream = await new LocalFileSystem(upath).get('/local/file');
    expect(typeof stream.fd).toBe('number');
    expect(await readAll(stream)).toBe('whole');
  });

  test('resolves at once with a file that is already open, and keeps its closing', async () => {
    fs.writeFileSync('/local/file', 'whole');
    const fd = fs.openSync('/local/file', 'r');
    const createReadStream = jest.spyOn(fs, 'createReadStream');

    const stream = await new LocalFileSystem(upath).get('/local/file', { fd });
    expect(createReadStream).toHaveBeenCalledWith('/local/file', { fd });
    expect(await readAll(stream)).toBe('whole');
  });

  test('resolves at once with the descriptor 0, without waiting for an opening', async () => {
    const stream = new PassThrough();
    jest.spyOn(fs, 'createReadStream').mockReturnValue(stream);
    await expect(new LocalFileSystem(upath).get('/local/file', { fd: 0 })).resolves.toBe(stream);
  });
});

describe('the SFTP get', () => {
  test('rejects a file that cannot be opened, with the error of the server', async () => {
    const { sftp } = fakeSftp({ openError: new Error('No such file') });
    await expect(createFs(SFTPFileSystem, sftp).get('/remote/file')).rejects.toThrow('No such file');
  });

  test('resolves only once the file is open', async () => {
    const { sftp, answerOpen } = fakeSftp({ holdOpen: true, content: 'whole' });
    const getting = createFs(SFTPFileSystem, sftp).get('/remote/file');
    const state = follow(getting);
    await turns(3);
    expect(state()).toBe('pending');

    answerOpen();
    expect(await readAll(await getting)).toBe('whole');
  });

  test('resolves at once with a file that is already open', async () => {
    const { sftp } = fakeSftp({ content: 'whole' });
    const stream = await createFs(SFTPFileSystem, sftp).get('/remote/file', { handle: Buffer.from('h') });
    expect(sftp.open).not.toHaveBeenCalled();
    expect(await readAll(stream)).toBe('whole');
  });

  test('keeps the error of a read that fails as the file opens, and takes the failed close', async () => {
    const uncaught = jest.fn();
    process.on('uncaughtException', uncaught);
    try {
      const { sftp } = fakeSftp({ readError: new Error('READ failure'), closeError: new Error('CLOSE failure') });
      const stream = await createFs(SFTPFileSystem, sftp).get('/remote/file');
      await turns(3);
      expect(sftp.close).toHaveBeenCalled();
      expect(FileSystem.sourceFailure(stream).message).toBe('READ failure');
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.removeListener('uncaughtException', uncaught);
    }
  });
});

describe('the remote preview', () => {
  test('rejects with the error of a read that fails as the file opens, also when the close fails', async () => {
    const { sftp } = fakeSftp({ readError: new Error('READ failure'), closeError: new Error('CLOSE failure') });
    const reading = createFs(SFTPFileSystem, sftp).readFile('/remote/file');
    await expect(reading).rejects.toThrow('READ failure');
    await turns(3);
  });

  test('reads a healthy file as before', async () => {
    const { sftp } = fakeSftp({ content: 'whole' });
    const content = await createFs(SFTPFileSystem, sftp).readFile('/remote/file');
    expect(content.toString()).toBe('whole');
  });
});

describe('the FTP put', () => {
  test('fails with the error of its source when the library ends the command without an error', async () => {
    // The library ends a store without an error when an abort comes first.
    const ftp = {
      put: jest.fn((input, fsPath, cb) => {
        input.emit('error', new Error('ENOENT: no such file or directory'));
        cb();
      }),
      abort: jest.fn(cb => cb()),
    };
    const stream = new PassThrough();
    await expect(createFs(FTPFileSystem, ftp).put(stream, '/remote/file')).rejects.toThrow('ENOENT');
    expect(ftp.abort).toHaveBeenCalledTimes(1);
  });
});

describe('a transfer', () => {
  // The openings that can change a file: an opening to read the mode of the
  // target changes nothing.
  const writes = open => open.mock.calls.filter(([, flags]) => flags !== 'r');

  // A source file system whose `get` answers when the test says so.
  function heldSource() {
    const answer = deferred();
    return { fileSystem: { get: jest.fn(() => answer.promise) }, answer };
  }

  function task(srcFs, targetFs, option = {}, assertActive) {
    return new TransferTask(
      { fsPath: '/src/file', fileSystem: srcFs },
      { fsPath: '/local/file', fileSystem: targetFs },
      {
        fileType: FileType.File,
        transferDirection: TransferDirection.LOCAL_TO_REMOTE,
        transferOption: { perserveTargetMode: false, ...option },
        assertActive,
        logger,
      }
    );
  }

  const branches = [
    ['a default transfer', {}],
    ['a transfer that keeps the mode of its target', { perserveTargetMode: true }],
    ['a transfer that keeps the mode of its target with a temporary file', { perserveTargetMode: true, useTempFile: true }],
    ['a checked local write', { beforeWrite: () => Promise.resolve() }],
    [
      'a safe replace',
      { safeReplace: { tempFsPath: '/local/.file.tmp', verify: () => Promise.resolve() } },
    ],
  ];

  describe.each(branches)('%s', (name, option) => {
    test('opens nothing while its source is not open', async () => {
      fs.writeFileSync('/local/file', 'old');
      const { fileSystem, answer } = heldSource();
      const targetFs = new LocalFileSystem(upath);
      const open = jest.spyOn(targetFs, 'open');
      const running = task(fileSystem, targetFs, option).run();
      await turns(3);
      expect(open).not.toHaveBeenCalled();

      answer.resolve(source('new'));
      await running;
      expect(fs.readFileSync('/local/file', 'utf8')).toBe('new');
    });

    test('cancelled while its source opens, leaves the target and abandons the source once', async () => {
      fs.writeFileSync('/local/file', 'old');
      const { fileSystem, answer } = heldSource();
      const targetFs = new LocalFileSystem(upath);
      const open = jest.spyOn(targetFs, 'open');
      const abort = jest.spyOn(FileSystem, 'abortReadableStream');
      const transfer = task(fileSystem, targetFs, option);
      const running = transfer.run();
      await turns(1);

      transfer.cancel();
      const stream = source('new');
      answer.resolve(stream);
      await expect(running).rejects.toMatchObject({ code: ERROR_MSG_STREAM_INTERRUPT });
      expect(writes(open)).toEqual([]);
      expect(abort).toHaveBeenCalledTimes(1);
      expect(stream.destroyed).toBe(true);
      expect(fs.readdirSync('/local')).toEqual(['file']);
      expect(fs.readFileSync('/local/file', 'utf8')).toBe('old');
    });

    test('cancelled while its source fails to open, fails with the error of the source', async () => {
      fs.writeFileSync('/local/file', 'old');
      const { fileSystem, answer } = heldSource();
      const transfer = task(fileSystem, new LocalFileSystem(upath), option);
      const running = transfer.run();
      await turns(1);

      transfer.cancel();
      answer.reject(new Error('No such file'));
      await expect(running).rejects.toThrow('No such file');
      expect(fs.readFileSync('/local/file', 'utf8')).toBe('old');
    });

    test('whose service ends while its source opens, opens nothing', async () => {
      fs.writeFileSync('/local/file', 'old');
      const { fileSystem, answer } = heldSource();
      const targetFs = new LocalFileSystem(upath);
      const open = jest.spyOn(targetFs, 'open');
      let active = true;
      const assertActive = () => {
        if (!active) {
          throw new Error('The service is not active');
        }
      };
      const running = task(fileSystem, targetFs, option, assertActive).run();
      await turns(1);

      active = false;
      const stream = source('new');
      answer.resolve(stream);
      await expect(running).rejects.toThrow('The service is not active');
      expect(writes(open)).toEqual([]);
      expect(stream.destroyed).toBe(true);
      expect(fs.readFileSync('/local/file', 'utf8')).toBe('old');
    });

    test('whose source read fails as it opens, opens nothing', async () => {
      fs.writeFileSync('/local/file', 'old');
      const { sftp } = fakeSftp({ readError: new Error('READ failure') });
      const targetFs = new LocalFileSystem(upath);
      const open = jest.spyOn(targetFs, 'open');

      await expect(task(createFs(SFTPFileSystem, sftp), targetFs, option).run()).rejects.toThrow('READ failure');
      expect(writes(open)).toEqual([]);
      expect(fs.readFileSync('/local/file', 'utf8')).toBe('old');
    });
  });

  // A source that failed before the transfer gets it, then a cancellation
  // during the checks.
  test.each([
    ['a checked local write', option => ({ beforeWrite: option })],
    [
      'a safe replace',
      option => ({ safeReplace: { tempFsPath: '/local/.file.tmp', beforeWrite: option, verify: () => Promise.resolve() } }),
    ],
  ])('%s keeps the error of its source before a cancellation during its checks', async (name, withCheck) => {
    fs.writeFileSync('/local/file', 'old');
    const stream = new PassThrough();
    FileSystem.recordSourceFailure(stream, new Error('READ failure'));
    let transfer;
    transfer = task({ get: () => Promise.resolve(stream) }, new LocalFileSystem(upath), withCheck(async () => {
      transfer.cancel();
    }));

    await expect(transfer.run()).rejects.toThrow('READ failure');
    expect(fs.readdirSync('/local')).toEqual(['file']);
    expect(fs.readFileSync('/local/file', 'utf8')).toBe('old');
  });

  test('a safe replace cancelled during its checks abandons its source once and creates no temporary file', async () => {
    fs.writeFileSync('/local/file', 'old');
    const stream = source('new');
    const abort = jest.spyOn(FileSystem, 'abortReadableStream');
    let transfer;
    transfer = task({ get: () => Promise.resolve(stream) }, new LocalFileSystem(upath), {
      safeReplace: {
        tempFsPath: '/local/.file.tmp',
        beforeWrite: async () => transfer.cancel(),
        verify: () => Promise.resolve(),
      },
    });

    await expect(transfer.run()).rejects.toMatchObject({ code: ERROR_MSG_STREAM_INTERRUPT });
    expect(abort).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync('/local')).toEqual(['file']);
  });

  describe('that keeps the mode of its target with a temporary file', () => {
    const option = { perserveTargetMode: true, useTempFile: true };

    // The channel of an ended service may never answer a new request.
    test.each([
      ['cancelled', transfer => transfer.cancel(), { code: ERROR_MSG_STREAM_INTERRUPT }],
      ['whose service ends', (transfer, end) => end(), { message: 'The service is not active' }],
    ])('%s while its source opens, does not open its target to read its mode', async (name, stop, expected) => {
      fs.writeFileSync('/local/file', 'old');
      const { fileSystem, answer } = heldSource();
      const targetFs = new LocalFileSystem(upath);
      const open = jest.spyOn(targetFs, 'open');
      let active = true;
      const assertActive = () => {
        if (!active) {
          throw new Error('The service is not active');
        }
      };
      const transfer = task(fileSystem, targetFs, option, assertActive);
      const running = transfer.run();
      await turns(1);

      stop(transfer, () => {
        active = false;
      });
      const stream = source('new');
      answer.resolve(stream);
      await expect(running).rejects.toMatchObject(expected);
      expect(open).not.toHaveBeenCalled();
      expect(stream.destroyed).toBe(true);
      expect(fs.readFileSync('/local/file', 'utf8')).toBe('old');
    });

    test('whose channel closes while its source opens, sends no opening and fails', async () => {
      const { sftp } = fakeSftp();
      const targetFs = createFs(SFTPFileSystem, sftp);
      const { fileSystem, answer } = heldSource();
      const transfer = new TransferTask(
        { fsPath: '/src/file', fileSystem },
        { fsPath: '/remote/file', fileSystem: targetFs },
        {
          fileType: FileType.File,
          transferDirection: TransferDirection.LOCAL_TO_REMOTE,
          transferOption: option,
          // The service stays active.
          assertActive: () => undefined,
          logger,
        }
      );
      const running = transfer.run();
      await turns(1);

      targetFs.getClient().end();
      const stream = source('new');
      answer.resolve(stream);
      await expect(running).rejects.toThrow('The connection was closed');
      expect(sftp.open).not.toHaveBeenCalled();
      expect(stream.destroyed).toBe(true);
    });

    test('logs a failed close of the target whose mode it read, and uploads', async () => {
      fs.writeFileSync('/local/file', 'old');
      const targetFs = new LocalFileSystem(upath);
      const close = jest.spyOn(targetFs, 'close').mockImplementationOnce(() => Promise.reject(new Error('EIO')));
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const unhandled = jest.fn();
      process.on('unhandledRejection', unhandled);
      try {
        await task({ get: () => Promise.resolve(source('new')) }, targetFs, option).run();
        await turns(2);
      } finally {
        process.off('unhandledRejection', unhandled);
      }
      expect(unhandled).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith("Can't close /local/file: EIO");
      expect(fs.readFileSync('/local/file', 'utf8')).toBe('new');
    });

    test('cancelled while it reads the mode of its target, creates no temporary file and closes the target', async () => {
      fs.writeFileSync('/local/file', 'old');
      const targetFs = new LocalFileSystem(upath);
      const open = targetFs.open.bind(targetFs);
      const opening = deferred();
      jest.spyOn(targetFs, 'open').mockImplementation(async (...args) => {
        if (args[1] === 'r') {
          await opening.promise;
        }
        return open(...args);
      });
      const close = jest.spyOn(targetFs, 'close');
      const transfer = task({ get: () => Promise.resolve(source('new')) }, targetFs, option);
      const running = transfer.run();
      await turns(2);

      transfer.cancel();
      opening.resolve();
      await expect(running).rejects.toMatchObject({ code: ERROR_MSG_STREAM_INTERRUPT });
      expect(targetFs.open).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync('/local')).toEqual(['file']);
      expect(fs.readFileSync('/local/file', 'utf8')).toBe('old');
    });

    test.each([
      ['fails', () => Promise.reject(new Error('EIO'))],
      ['never answers', () => new Promise(() => undefined)],
    ])(
      'whose temporary file cannot be opened, gives that error when closing the target %s',
      async (name, closing) => {
        fs.writeFileSync('/local/file', 'old');
        const targetFs = new LocalFileSystem(upath);
        const open = targetFs.open.bind(targetFs);
        jest.spyOn(targetFs, 'open').mockImplementation(async (...args) => {
          if (args[0] === '/local/file.new') {
            throw new Error('EACCES: permission denied');
          }
          return open(...args);
        });
        const close = jest.spyOn(targetFs, 'close').mockImplementation(closing);
        jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const abort = jest.spyOn(FileSystem, 'abortReadableStream');

        await expect(task({ get: () => Promise.resolve(source('new')) }, targetFs, option).run()).rejects.toThrow(
          'EACCES'
        );
        expect(close).toHaveBeenCalledTimes(1);
        expect(abort).toHaveBeenCalledTimes(1);
        expect(fs.readFileSync('/local/file', 'utf8')).toBe('old');
      }
    );
  });
});
