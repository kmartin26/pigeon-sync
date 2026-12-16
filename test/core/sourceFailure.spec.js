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

// A source with `content`, or an open source for `null`.
function source(content = 'content') {
  const stream = new Readable({ read() {} });
  if (content !== null) {
    stream.push(content);
    stream.push(null);
  }
  return stream;
}

// A cancelled source. Its listener ignores the error, as the extension does.
function aborted() {
  const stream = source(null);
  stream.on('error', () => undefined);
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

// An SFTP file system whose server cannot open `missing`: the read streams
// are those of ssh2.
function sftpFsWithout(missing) {
  const sftp = Object.create(SFTP.prototype);
  sftp.server = false;
  sftp.open = (path, flags, mode, cb) =>
    setImmediate(() => (path === missing ? cb(new Error('No such file')) : cb(null, Buffer.from('h'))));
  return createFs(SFTPFileSystem, sftp);
}

// An SFTP file system whose server opens `/remote/file` but fails to read it,
// after the caller got the stream: the read streams are those of ssh2.
function sftpFsFailingRead() {
  const sftp = Object.create(SFTP.prototype);
  sftp.server = false;
  sftp.open = (path, flags, mode, cb) => setImmediate(() => cb(null, Buffer.from('h')));
  sftp.read = (handle, buffer, offset, length, position, cb) => setImmediate(() => cb(new Error('Failure')));
  sftp.close = (handle, cb) => setImmediate(() => cb(null));
  return createFs(SFTPFileSystem, sftp);
}

// The content of an FTP download, as the extension gets it.
async function ftpDownload() {
  const download = new PassThrough();
  const ftpFs = createFs(FTPFileSystem, {
    get: (fsPath, cb) => {
      cb(undefined, download);
    },
  });
  return { download, content: await ftpFs.get('/remote/file') };
}

beforeEach(() => {
  vol.reset();
  vol.mkdirSync('/local', { recursive: true });
});

describe('the failure of a source', () => {
  test('is its abort', () => {
    const failure = FileSystem.sourceFailure(aborted());
    expect(failure.code).toBe(ERROR_MSG_STREAM_INTERRUPT);
    expect(FileSystem.isAbortedError(failure)).toBe(true);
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

  test('is the error of an FTP download that nobody reads yet', async () => {
    const { download, content } = await ftpDownload();
    download.emit('error', new Error('426 Connection closed; transfer aborted.'));
    expect(FileSystem.sourceFailure(content).message).toBe('426 Connection closed; transfer aborted.');
  });

  test('is none for a healthy source', async () => {
    expect(FileSystem.sourceFailure(source())).toBeUndefined();
    const paused = source(null);
    paused.pause();
    expect(FileSystem.sourceFailure(paused)).toBeUndefined();
    const flowing = source(null);
    flowing.resume();
    expect(FileSystem.sourceFailure(flowing)).toBeUndefined();
    const read = source();
    read.resume();
    await turns(3);
    expect(read.destroyed).toBe(true);
    expect(FileSystem.sourceFailure(read)).toBeUndefined();
    // The source of a new remote file.
    const empty = new Readable();
    empty._read = () => undefined;
    empty.push(null);
    expect(FileSystem.sourceFailure(empty)).toBeUndefined();
    // An FTP download held for its reader.
    const { download, content } = await ftpDownload();
    download.write('held');
    await turns(1);
    expect(FileSystem.sourceFailure(content)).toBeUndefined();
  });
});

describe('the local put', () => {
  test('refuses a cancelled source and leaves the existing file', async () => {
    fs.writeFileSync('/local/file', 'old');
    const localFs = new LocalFileSystem(upath);
    await expect(localFs.put(aborted(), '/local/file')).rejects.toMatchObject({
      code: ERROR_MSG_STREAM_INTERRUPT,
    });
    expect(fs.readFileSync('/local/file', 'utf8')).toBe('old');
  });

  test('refuses a source destroyed with an error it has still to emit, without throwing it', async () => {
    const localFs = new LocalFileSystem(upath);
    const stream = source(null);
    stream.destroy(new Error('READ failed'));
    await expect(localFs.put(stream, '/local/file')).rejects.toThrow('READ failed');
    await turns(2);
    expect(fs.existsSync('/local/file')).toBe(false);
  });

  test('refuses an FTP download that failed before it is read, and closes it', async () => {
    const localFs = new LocalFileSystem(upath);
    const { download, content } = await ftpDownload();
    download.emit('error', new Error('426 Connection closed; transfer aborted.'));

    await expect(localFs.put(content, '/local/file')).rejects.toThrow('426 Connection closed');
    await turns(2);
    expect(fs.existsSync('/local/file')).toBe(false);
    expect(content.destroyed).toBe(true);
    expect(download.destroyed).toBe(true);
  });

  test('refuses an SFTP download whose read failed before the writer starts, with the error of the server', async () => {
    const stream = await sftpFsFailingRead().get('/remote/file');
    // The server answers before the writer starts.
    await turns(2);
    expect(stream.destroyed).toBe(true);

    const localFs = new LocalFileSystem(upath);
    await expect(localFs.put(stream, '/local/file')).rejects.toThrow('Failure');
    expect(fs.existsSync('/local/file')).toBe(false);
    // A later error still reaches the listeners of the stream.
    const later = jest.fn();
    stream.on('error', later);
    stream.emit('error', new Error('later'));
    expect(later).toHaveBeenCalledWith(new Error('later'));
  });

  test('does not get an SFTP download whose file is gone, with the error of the server', async () => {
    await expect(sftpFsWithout('/remote/file').get('/remote/file')).rejects.toThrow('No such file');
  });

  test('gets an SFTP download whose read error reaches the writer that listens', async () => {
    const stream = await sftpFsFailingRead().get('/remote/file');
    const localFs = new LocalFileSystem(upath);
    // The writer listens before the server answers.
    await expect(localFs.put(stream, '/local/file')).rejects.toThrow('Failure');
  });

  test('writes a healthy source as before', async () => {
    const localFs = new LocalFileSystem(upath);
    await localFs.put(source('whole'), '/local/file');
    expect(fs.readFileSync('/local/file', 'utf8')).toBe('whole');
  });
});

describe('the SFTP put', () => {
  const fd = { handle: 'h', path: '/remote/file' };

  function sftpOf(fchmodError) {
    let modeSet;
    const sftp = {
      fchmod: jest.fn((handle, mode, cb) => (modeSet = () => cb(fchmodError))),
      chmod: jest.fn((path, mode, cb) => cb(null)),
      createWriteStream: jest.fn(() => {
        const writer = new PassThrough();
        writer.resume();
        return writer;
      }),
    };
    return { sftp, setMode: () => modeSet() };
  }

  test('refuses a cancelled source without changing the mode or writing', async () => {
    const { sftp } = sftpOf(null);
    const sftpFs = createFs(SFTPFileSystem, sftp);
    await expect(sftpFs.put(aborted(), '/remote/file', { fd, mode: 0o644 })).rejects.toMatchObject({
      code: ERROR_MSG_STREAM_INTERRUPT,
    });
    expect(sftp.fchmod).not.toHaveBeenCalled();
    expect(sftp.createWriteStream).not.toHaveBeenCalled();
  });

  test.each([
    ['sets', null],
    ['fails to set', new Error('Permission denied')],
  ])('refuses a source cancelled while it %s the mode, without writing', async (name, fchmodError) => {
    const { sftp, setMode } = sftpOf(fchmodError);
    const sftpFs = createFs(SFTPFileSystem, sftp);
    const stream = source(null);
    stream.on('error', () => undefined);
    const state = follow(sftpFs.put(stream, '/remote/file', { fd, mode: 0o644 }));
    await turns(1);

    FileSystem.abortReadableStream(stream);
    setMode();
    await turns(2);

    expect(state().code).toBe(ERROR_MSG_STREAM_INTERRUPT);
    expect(sftp.chmod).not.toHaveBeenCalled();
    expect(sftp.createWriteStream).not.toHaveBeenCalled();
  });

  test('still falls back to chmod for a healthy source', async () => {
    const { sftp, setMode } = sftpOf(new Error('fchmod unsupported'));
    const sftpFs = createFs(SFTPFileSystem, sftp);
    const putting = sftpFs.put(source('whole'), '/remote/file', { fd, mode: 0o644 });
    await turns(1);
    setMode();

    await expect(putting).resolves.toBeUndefined();
    expect(sftp.chmod).toHaveBeenCalledTimes(1);
    expect(sftp.createWriteStream).toHaveBeenCalledTimes(1);
  });
});

describe('the FTP put', () => {
  function client() {
    let listed = [];
    return {
      put: jest.fn((input, fsPath, cb) => cb()),
      abort: jest.fn(cb => cb()),
      list: jest.fn((fsPath, cb) => listed.push(cb)),
      answerLists: () => listed.splice(0).forEach(cb => cb(null, [])),
    };
  }

  test('refuses a cancelled source at once, without sending anything', async () => {
    const ftp = client();
    const ftpFs = createFs(FTPFileSystem, ftp);
    // Another command holds the connection: the refusal does not wait for it.
    const listing = ftpFs.list('/before');
    await expect(ftpFs.put(aborted(), '/remote/file')).rejects.toMatchObject({
      code: ERROR_MSG_STREAM_INTERRUPT,
    });
    expect(ftp.put).not.toHaveBeenCalled();
    expect(ftp.abort).not.toHaveBeenCalled();
    ftp.answerLists();
    await expect(listing).resolves.toEqual([]);
  });

  test('refuses a source cancelled while it waits for the connection, and the next command runs', async () => {
    const ftp = client();
    const ftpFs = createFs(FTPFileSystem, ftp);
    const before = ftpFs.list('/before');
    const stream = source(null);
    stream.on('error', () => undefined);
    const state = follow(ftpFs.put(stream, '/remote/file'));
    const after = ftpFs.list('/after');
    await turns(2);

    FileSystem.abortReadableStream(stream);
    ftp.answerLists();
    await expect(before).resolves.toEqual([]);
    await turns(2);
    expect(state().code).toBe(ERROR_MSG_STREAM_INTERRUPT);
    expect(ftp.put).not.toHaveBeenCalled();

    ftp.answerLists();
    await expect(after).resolves.toEqual([]);
  });

  test('sends a healthy source as before', async () => {
    const ftp = client();
    const ftpFs = createFs(FTPFileSystem, ftp);
    await expect(ftpFs.put(source('whole'), '/remote/file')).resolves.toBeUndefined();
    expect(ftp.put).toHaveBeenCalledTimes(1);
  });
});

describe('a transfer cancelled as its writer starts', () => {
  // The writer of `fileSystem` starts after the transfer is cancelled.
  function cancelAtPut(fileSystem, getTask) {
    const put = fileSystem.put.bind(fileSystem);
    fileSystem.put = jest.fn((input, ...args) => {
      getTask().cancel();
      return put(input, ...args);
    });
    return fileSystem;
  }

  function transfer(srcFs, srcPath, targetFs, targetPath, transferDirection, option = {}) {
    return new TransferTask(
      { fsPath: srcPath, fileSystem: srcFs },
      { fsPath: targetPath, fileSystem: targetFs },
      {
        fileType: FileType.File,
        transferDirection,
        transferOption: { perserveTargetMode: false, ...option },
        logger,
      }
    );
  }

  test('ends a download with its cancellation', async () => {
    let task;
    const localFs = cancelAtPut(new LocalFileSystem(upath), () => task);
    const remoteFs = { get: () => Promise.resolve(source(null)) };
    task = transfer(remoteFs, '/remote/file', localFs, '/local/file', TransferDirection.REMOTE_TO_LOCAL);

    await expect(task.run()).rejects.toMatchObject({ code: ERROR_MSG_STREAM_INTERRUPT });
    expect(task.isCancelled()).toBe(true);
  });

  test('ends a download whose remote file is gone with the error of the server', async () => {
    const localFs = new LocalFileSystem(upath);
    // The server answers while the local file opens, before the write starts.
    const open = localFs.open.bind(localFs);
    localFs.open = (...args) => turns(3).then(() => open(...args));
    const remoteFs = sftpFsWithout('/remote/file');
    const task = transfer(remoteFs, '/remote/file', localFs, '/local/file', TransferDirection.REMOTE_TO_LOCAL);

    await expect(task.run()).rejects.toThrow('No such file');
  });

  test('keeps the local file of a checked download whose remote file is gone', async () => {
    fs.writeFileSync('/local/file', 'old');
    const localFs = new LocalFileSystem(upath);
    const remoteFs = sftpFsWithout('/remote/file');
    const task = transfer(remoteFs, '/remote/file', localFs, '/local/file', TransferDirection.REMOTE_TO_LOCAL, {
      beforeWrite: () => turns(2),
    });

    await expect(task.run()).rejects.toThrow('No such file');
    expect(fs.readFileSync('/local/file', 'utf8')).toBe('old');
  });

  test('ends an FTP upload with its cancellation, without sending it', async () => {
    fs.writeFileSync('/local/file', 'content');
    let task;
    const ftp = { put: jest.fn((input, fsPath, cb) => cb()), abort: jest.fn(cb => cb()) };
    const ftpFs = cancelAtPut(createFs(FTPFileSystem, ftp), () => task);
    task = transfer(new LocalFileSystem(upath), '/local/file', ftpFs, '/remote/file', TransferDirection.LOCAL_TO_REMOTE);

    await expect(task.run()).rejects.toMatchObject({ code: ERROR_MSG_STREAM_INTERRUPT });
    expect(ftp.put).not.toHaveBeenCalled();
  });

  test('keeps the target of a safe replace and removes its temporary file', async () => {
    fs.writeFileSync('/local/file', 'old');
    let task;
    const localFs = cancelAtPut(new LocalFileSystem(upath), () => task);
    const remoteFs = { get: () => Promise.resolve(source('new')) };
    task = transfer(remoteFs, '/remote/file', localFs, '/local/file', TransferDirection.REMOTE_TO_LOCAL, {
      safeReplace: { tempFsPath: '/local/.file.tmp', verify: () => Promise.resolve() },
    });

    await expect(task.run()).rejects.toMatchObject({ code: ERROR_MSG_STREAM_INTERRUPT });
    expect(fs.readFileSync('/local/file', 'utf8')).toBe('old');
    expect(fs.existsSync('/local/.file.tmp')).toBe(false);
  });
});
