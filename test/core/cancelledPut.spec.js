jest.mock('fs');

const { PassThrough, Readable, Writable } = require('stream');
const { vol } = require('memfs');
const fs = require('fs');
// `src/core` must be loaded first: the modules import each other.
require('../../src/core');
const { FTPFileSystem, SFTPFileSystem, LocalFileSystem, FileType } = require('../../src/core/fs');
const { default: FileSystem, ERROR_MSG_STREAM_INTERRUPT } = require('../../src/core/fs/fileSystem');
const { default: upath } = require('../../src/core/upath');
const { default: TransferTask, TransferDirection } = require('../../src/core/transferTask');

function turns(count) {
  let chain = Promise.resolve();
  for (let index = 0; index < count; index++) {
    chain = chain.then(() => new Promise(resolve => setImmediate(resolve)));
  }
  return chain;
}

// A source with `content`, or an open source for `null`.
function source(content = 'content') {
  const stream = new Readable({ read() {} });
  if (content !== null) {
    stream.push(content);
    stream.push(null);
  }
  return stream;
}

function aborted() {
  const stream = FileSystem.watchSource(source());
  FileSystem.abortReadableStream(stream);
  return stream;
}

// A file system whose library client is `client`.
function createFs(Constructor, client) {
  const remote = new Constructor(upath, { clientOption: {} }).getClient();
  remote.getFsClient = () => client;
  remote._endClient = () => undefined;
  return new Constructor(upath, { client: remote });
}

// Tell how a promise ended.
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

function collect() {
  const chunks = [];
  const sink = new Writable({
    write(chunk, encoding, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  sink.content = () => Buffer.concat(chunks);
  return sink;
}

describe('the failure of a source', () => {
  test('is its first error, even before anyone listens', () => {
    const stream = FileSystem.watchSource(source(null));
    expect(() => stream.emit('error', new Error('EACCES'))).not.toThrow();
    stream.emit('error', new Error('later'));
    expect(FileSystem.sourceFailure(stream).message).toBe('EACCES');
  });

  test('is its abort, as a cancellation', () => {
    const failure = FileSystem.sourceFailure(aborted());
    expect(failure.code).toBe(ERROR_MSG_STREAM_INTERRUPT);
    expect(FileSystem.isAbortedError(failure)).toBe(true);
  });

  test('is its abort, even when nothing watches it', () => {
    // As the content of an FTP download, which ignores its own errors.
    const stream = source(null);
    stream.on('error', () => undefined);
    FileSystem.abortReadableStream(stream);
    expect(FileSystem.sourceFailure(stream).code).toBe(ERROR_MSG_STREAM_INTERRUPT);
  });

  test('is the error it was destroyed with', () => {
    const stream = source(null);
    stream.on('error', () => undefined);
    stream.destroy(new Error('READ failed'));
    expect(FileSystem.sourceFailure(stream).message).toBe('READ failed');
  });

  test('is a premature close when it is destroyed before its end', () => {
    const stream = source(null);
    stream.destroy();
    const failure = FileSystem.sourceFailure(stream);
    expect(failure.code).toBe('ERR_STREAM_PREMATURE_CLOSE');
    expect(FileSystem.isAbortedError(failure)).toBe(false);
  });

  test('is none for a source that is not read yet, or that ended', async () => {
    const unread = source();
    expect(FileSystem.sourceFailure(unread)).toBeUndefined();
    const read = source();
    read.resume();
    await turns(3);
    expect(read.destroyed).toBe(true);
    expect(FileSystem.sourceFailure(read)).toBeUndefined();
  });
});

describe('the local put', () => {
  beforeEach(() => {
    vol.reset();
    vol.mkdirSync('/local', { recursive: true });
  });

  test('refuses a source that failed, without writing', async () => {
    const localFs = new LocalFileSystem(upath);
    await expect(localFs.put(aborted(), '/local/file')).rejects.toMatchObject({
      code: ERROR_MSG_STREAM_INTERRUPT,
    });
    expect(fs.existsSync('/local/file')).toBe(false);
  });

  test('writes a source as before', async () => {
    const localFs = new LocalFileSystem(upath);
    await localFs.put(source('whole'), '/local/file');
    expect(fs.readFileSync('/local/file', 'utf8')).toBe('whole');
  });

  test('gets a source whose early error does not throw', async () => {
    const localFs = new LocalFileSystem(upath);
    const stream = await localFs.get('/local/missing');
    await turns(3);
    expect(FileSystem.sourceFailure(stream).code).toBe('ENOENT');
    await expect(localFs.put(stream, '/local/copy')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('the SFTP put', () => {
  test('refuses a source that failed, without opening a write stream', async () => {
    const sftp = { createWriteStream: jest.fn() };
    const sftpFs = createFs(SFTPFileSystem, sftp);
    await expect(sftpFs.put(aborted(), '/remote/file')).rejects.toMatchObject({
      code: ERROR_MSG_STREAM_INTERRUPT,
    });
    expect(sftp.createWriteStream).not.toHaveBeenCalled();
  });

  test('refuses a source aborted while it sets the mode', async () => {
    let modeSet;
    const sftp = {
      fchmod: jest.fn((handle, mode, cb) => (modeSet = cb)),
      createWriteStream: jest.fn(),
    };
    const sftpFs = createFs(SFTPFileSystem, sftp);
    const stream = FileSystem.watchSource(source());
    const state = follow(sftpFs.put(stream, '/remote/file', { fd: { handle: 'h', path: '/remote/file' }, mode: 0o644 }));
    await turns(1);
    FileSystem.abortReadableStream(stream);
    modeSet(null);
    await turns(2);

    expect(state().code).toBe(ERROR_MSG_STREAM_INTERRUPT);
    expect(sftp.createWriteStream).not.toHaveBeenCalled();
  });

  test('gets a source whose early error does not throw', async () => {
    const stream = new Readable({ read() {} });
    const sftpFs = createFs(SFTPFileSystem, { createReadStream: () => stream });
    const got = await sftpFs.get('/remote/file');
    expect(() => got.emit('error', new Error('Permission denied'))).not.toThrow();
    expect(FileSystem.sourceFailure(got).message).toBe('Permission denied');
  });
});

describe('the FTP download', () => {
  // Like the library: the download gives its content, then emits 'end' and
  // 'close' together.
  function download(content) {
    const stream = new PassThrough();
    return {
      stream,
      finish() {
        if (content) {
          stream.write(content);
        }
        stream.emit('end');
        stream.emit('close');
      },
    };
  }

  function ftpFsOf(stream) {
    return createFs(FTPFileSystem, {
      get: (fsPath, cb) => {
        cb(undefined, stream);
        stream.resume();
      },
    });
  }

  async function readAll(stream) {
    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString();
  }

  test.each([
    ['an empty', ''],
    ['a whole', 'whole content'],
  ])('ends with %s file', async (name, content) => {
    const { stream, finish } = download(content);
    const got = await ftpFsOf(stream).get('/remote/file');
    finish();
    await turns(2);

    expect(FileSystem.sourceFailure(got)).toBeUndefined();
    expect(await readAll(got)).toBe(content);
  });

  test('fails when the download closes before its end', async () => {
    const { stream } = download();
    const got = await ftpFsOf(stream).get('/remote/file');
    stream.emit('close');

    expect(FileSystem.sourceFailure(got).code).toBe('ERR_STREAM_PREMATURE_CLOSE');
    await expect(readAll(got)).rejects.toThrow('Premature close');
  });

  test('tells its error before the reader listens', async () => {
    const { stream } = download();
    const got = await ftpFsOf(stream).get('/remote/file');
    stream.emit('error', new Error('426 Connection closed; transfer aborted.'));

    expect(FileSystem.sourceFailure(got).message).toBe('426 Connection closed; transfer aborted.');
  });
});

describe('the FTP upload', () => {
  // Like the library: the upload pauses its source, waits for the server, then
  // reads the source until its end. `abort` counts the ABOR commands.
  function createClient() {
    const client = {
      stores: [],
      aborts: 0,
      put: jest.fn((input, fsPath, cb) => {
        input.pause();
        const sink = collect();
        const transfer = {};
        client.stores.push({
          input,
          sink,
          // The server answers 150: the source is sent.
          send() {
            input.pipe(sink);
          },
          finish(error) {
            cb(error || null);
          },
        });
        return transfer;
      }),
      // The client sends the ABOR once the upload holds the connection.
      abortTransfer: jest.fn((transfer, cb) => {
        client.aborts += 1;
        cb();
      }),
      list: jest.fn(),
    };
    return client;
  }

  test('fails at once while it waits for the connection, without sending anything', async () => {
    const client = createClient();
    let listed;
    client.list.mockImplementation((fsPath, cb) => (listed = cb));
    const ftpFs = createFs(FTPFileSystem, client);
    const other = ftpFs.list('/other');
    const stream = FileSystem.watchSource(source());
    const state = follow(ftpFs.put(stream, '/remote/file'));
    await turns(2);

    FileSystem.abortReadableStream(stream);
    await turns(2);
    expect(state().code).toBe(ERROR_MSG_STREAM_INTERRUPT);

    listed(null, []);
    await expect(other).resolves.toEqual([]);
    await turns(2);
    expect(client.put).not.toHaveBeenCalled();
    expect(client.aborts).toBe(0);
  });

  test('fails with the failure of its source, even when the server stores the file', async () => {
    const client = createClient();
    const ftpFs = createFs(FTPFileSystem, client);
    const stream = FileSystem.watchSource(source(null));
    const state = follow(ftpFs.put(stream, '/remote/file'));
    await turns(2);
    const [store] = client.stores;

    // Before the server answers 150: the client stops this upload once it
    // holds the connection.
    FileSystem.abortReadableStream(stream);
    expect(client.aborts).toBe(1);
    expect(client.abortTransfer.mock.calls[0][0]).toBe(client.put.mock.results[0].value);
    store.send();
    await turns(2);
    // The data connection ends with nothing sent.
    expect(store.sink.writableFinished).toBe(true);
    expect(client.aborts).toBe(1);
    store.finish();
    await turns(2);

    expect(state().code).toBe(ERROR_MSG_STREAM_INTERRUPT);
  });

  test('fails with the failure of its source while it sends it', async () => {
    const client = createClient();
    const ftpFs = createFs(FTPFileSystem, client);
    const stream = FileSystem.watchSource(source(null));
    stream.push('part');
    const state = follow(ftpFs.put(stream, '/remote/file'));
    await turns(2);
    const [store] = client.stores;
    store.send();
    await turns(2);

    FileSystem.abortReadableStream(stream);
    await turns(2);
    // The STOR of this upload is the current request: ABOR stops it.
    expect(client.aborts).toBe(1);
    // The data connection ends with what was sent.
    expect(store.sink.writableFinished).toBe(true);
    expect(store.sink.content().toString()).toBe('part');
    store.finish();
    await turns(2);

    expect(state().code).toBe(ERROR_MSG_STREAM_INTERRUPT);
  });

  test('stops a server that no longer reads what it sends', async () => {
    const client = createClient();
    const ftpFs = createFs(FTPFileSystem, client);
    const stream = FileSystem.watchSource(source(Buffer.alloc(1024 * 1024, 7)));
    const state = follow(ftpFs.put(stream, '/remote/file'));
    await turns(2);
    const [store] = client.stores;
    // The data connection takes the first chunk and no more.
    store.input.pipe(new Writable({ highWaterMark: 1, write() {} }));
    await turns(2);
    expect(store.input.isPaused()).toBe(true);

    FileSystem.abortReadableStream(stream);
    await turns(2);
    expect(client.aborts).toBe(1);
    store.finish(new Error('426 Transfer aborted'));
    await turns(2);

    expect(state().code).toBe(ERROR_MSG_STREAM_INTERRUPT);
  });

  test.each([
    ['an empty', 0],
    ['a large', 1024 * 1024],
  ])('sends %s file whole', async (name, size) => {
    const client = createClient();
    const ftpFs = createFs(FTPFileSystem, client);
    const content = Buffer.alloc(size, 7);
    const stream = FileSystem.watchSource(source(content));
    const putting = ftpFs.put(stream, '/remote/file');
    await turns(2);
    const [store] = client.stores;
    store.send();
    await new Promise(resolve => store.sink.on('finish', resolve));
    store.finish();

    await expect(putting).resolves.toBeUndefined();
    expect(store.sink.content().equals(content)).toBe(true);
    expect(client.aborts).toBe(0);
  });

  test('keeps the code of a cancellation when the guarded queue refuses it', async () => {
    const client = createClient();
    let listed;
    client.list.mockImplementation((fsPath, cb) => (listed = cb));
    const ftpFs = createFs(FTPFileSystem, client);
    let isCancelled = false;
    const guarded = ftpFs.guardedBy(() => {
      if (isCancelled) {
        throw new Error('The command was cancelled');
      }
    });
    ftpFs.list('/other');
    const stream = FileSystem.watchSource(source());
    const putting = guarded.put(stream, '/remote/file');
    await turns(2);

    isCancelled = true;
    FileSystem.abortReadableStream(stream);
    listed(null, []);

    await expect(putting).rejects.toMatchObject({ code: ERROR_MSG_STREAM_INTERRUPT });
    expect(client.put).not.toHaveBeenCalled();
  });
});

describe('a transfer whose source failed before it listens', () => {
  function failedSourceFs() {
    const stream = FileSystem.watchSource(source(null));
    stream.emit('error', new Error('Permission denied'));
    return { get: jest.fn(() => Promise.resolve(stream)) };
  }

  function targetFs() {
    return {
      open: jest.fn(() => Promise.resolve(3)),
      close: jest.fn(() => Promise.resolve()),
      put: jest.fn(() => Promise.resolve()),
      unlink: jest.fn(() => Promise.resolve()),
      rename: jest.fn(() => Promise.resolve()),
      guardedBy() {
        return this;
      },
    };
  }

  test.each([
    ['a checked write', { beforeWrite: () => Promise.resolve() }],
    ['an exclusive write', { exclusive: true }],
  ])('stops %s before it opens the target', async (name, option) => {
    const target = targetFs();
    const task = new TransferTask(
      { fsPath: '/remote/file', fileSystem: failedSourceFs() },
      { fsPath: '/local/file', fileSystem: target },
      {
        fileType: FileType.File,
        transferDirection: TransferDirection.REMOTE_TO_LOCAL,
        transferOption: { perserveTargetMode: false, ...option },
      }
    );

    await expect(task.run()).rejects.toThrow('Permission denied');
    expect(target.open).not.toHaveBeenCalled();
  });

  test('stops a safe replace before it opens its temporary file', async () => {
    const target = targetFs();
    const task = new TransferTask(
      { fsPath: '/remote/file', fileSystem: failedSourceFs() },
      { fsPath: '/local/file', fileSystem: target },
      {
        fileType: FileType.File,
        transferDirection: TransferDirection.REMOTE_TO_LOCAL,
        transferOption: {
          perserveTargetMode: false,
          safeReplace: { tempFsPath: '/local/.file.tmp', verify: () => Promise.resolve() },
        },
      }
    );

    await expect(task.run()).rejects.toThrow('Permission denied');
    expect(target.open).not.toHaveBeenCalled();
    expect(target.rename).not.toHaveBeenCalled();
  });

  test('cancelled as it writes, a safe replace keeps the target and removes its temporary file', async () => {
    const stream = FileSystem.watchSource(source());
    const target = targetFs();
    let task;
    // Like the writers: a source that failed is refused.
    target.put = jest.fn(input => {
      task.cancel();
      const failure = FileSystem.sourceFailure(input);
      return failure ? Promise.reject(failure) : Promise.resolve();
    });
    task = new TransferTask(
      { fsPath: '/remote/file', fileSystem: { get: () => Promise.resolve(stream) } },
      { fsPath: '/local/file', fileSystem: target },
      {
        fileType: FileType.File,
        transferDirection: TransferDirection.REMOTE_TO_LOCAL,
        transferOption: {
          perserveTargetMode: false,
          safeReplace: { tempFsPath: '/local/.file.tmp', verify: () => Promise.resolve() },
        },
      }
    );

    await expect(task.run()).rejects.toMatchObject({ code: ERROR_MSG_STREAM_INTERRUPT });
    expect(task.isCancelled()).toBe(true);
    expect(target.rename).not.toHaveBeenCalled();
    expect(target.unlink).toHaveBeenCalledWith('/local/.file.tmp');
    expect(target.close).toHaveBeenCalledTimes(1);
  });
});
