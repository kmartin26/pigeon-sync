const { Readable } = require('stream');
// `src/core` must be loaded first: the modules import each other.
require('../../src/core');
const { FTPFileSystem } = require('../../src/core/fs');
const { default: FileSystem } = require('../../src/core/fs/fileSystem');
const { default: upath } = require('../../src/core/upath');
const { default: TransferTask, TransferDirection } = require('../../src/core/transferTask');
const { FileType } = require('../../src/core/fs');
const { default: logger } = require('../../src/logger');

// A file system whose client gives the downloads of `get`.
function createFs(get) {
  const client = new FTPFileSystem(upath, { clientOption: {}, logger }).getClient();
  client.getFsClient = () => ({ get: jest.fn(get) });
  client._endClient = () => undefined;
  return new FTPFileSystem(upath, { client, logger });
}

// Like the library, give the download, then let its content flow.
function giveAndFlow(download) {
  return (fsPath, cb) => {
    cb(undefined, download);
    download.resume();
  };
}

function turns(count) {
  let chain = Promise.resolve();
  for (let index = 0; index < count; index++) {
    chain = chain.then(() => new Promise(resolve => setImmediate(resolve)));
  }
  return chain;
}

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('FTP download', () => {
  test('keeps the content that arrives before it is read', async () => {
    const download = new Readable({ read() {} });
    download.push('first part, ');
    download.push('last part');
    download.push(null);
    const fs = createFs(giveAndFlow(download));

    const content = await fs.get('/remote/file');
    // A sync checks the local file before it writes it.
    await turns(5);

    expect((await readAll(content)).toString()).toBe('first part, last part');
  });

  test('waits while its content is not read', async () => {
    const total = 1024 * 1024;
    const size = 64 * 1024;
    let sent = 0;
    const download = new Readable({
      read() {
        if (sent >= total) {
          this.push(null);
          return;
        }
        sent += size;
        this.push(Buffer.alloc(size, 1));
      },
    });
    const fs = createFs(giveAndFlow(download));

    const content = await fs.get('/remote/file');
    await turns(20);

    expect(sent).toBeLessThan(total);
    expect((await readAll(content)).length).toBe(total);
  });

  test('stops the download when its content is aborted', async () => {
    const download = new Readable({ read() {} });
    download.push('part');
    const fs = createFs(giveAndFlow(download));
    const errors = [];

    const content = await fs.get('/remote/file');
    content.on('error', error => errors.push(error.message));
    FileSystem.abortReadableStream(content);
    await turns(2);

    expect(errors).toEqual(['Transfer Aborted']);
    expect(download.destroyed).toBe(true);
  });

  test('gives the error of the download', async () => {
    const download = new Readable({ read() {} });
    download.push('part');
    const fs = createFs(giveAndFlow(download));

    const content = await fs.get('/remote/file');
    download.emit('error', new Error('426 Connection closed; transfer aborted.'));

    await expect(readAll(content)).rejects.toThrow('426 Connection closed; transfer aborted.');
  });

  test('gives an error that comes before the reader listens, once', async () => {
    const download = new Readable({ read() {} });
    download.push('part');
    // The two replies of the server can come in the same read.
    const fs = createFs((fsPath, cb) => {
      cb(undefined, download);
      download.resume();
      download.emit('error', new Error('426 Connection closed; transfer aborted.'));
    });
    const errors = [];

    const content = await fs.get('/remote/file');
    await turns(2);
    content.on('error', error => errors.push(error.message));
    await turns(2);

    expect(errors).toEqual(['426 Connection closed; transfer aborted.']);
    expect(download.destroyed).toBe(true);
  });

  test('stops the download when it is aborted before it is read', async () => {
    const download = new Readable({ read() {} });
    download.push('part');
    const fs = createFs(giveAndFlow(download));

    const content = await fs.get('/remote/file');
    expect(() => FileSystem.abortReadableStream(content)).not.toThrow();
    await turns(2);

    expect(download.destroyed).toBe(true);
  });

  test('stops the download when the local file cannot be opened', async () => {
    const download = new Readable({ read() {} });
    download.push('part');
    const fs = createFs(giveAndFlow(download));
    const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const localFs = { open: jest.fn(() => Promise.reject(denied)) };
    const task = new TransferTask(
      { fsPath: '/remote/file', fileSystem: fs },
      { fsPath: '/local/file', fileSystem: localFs },
      {
        fileType: FileType.File,
        transferDirection: TransferDirection.REMOTE_TO_LOCAL,
        transferOption: { perserveTargetMode: false },
        logger,
      }
    );

    await expect(task.run()).rejects.toThrow('EACCES');
    await turns(2);

    expect(download.destroyed).toBe(true);
  });

  describe('stops the download when the transfer is cancelled while the local file opens', () => {
    function pendingTask(download) {
      const fs = createFs(giveAndFlow(download));
      // A local file that never opens, such as a FIFO without a reader.
      const localFs = { open: jest.fn(() => new Promise(() => undefined)) };
      return new TransferTask(
        { fsPath: '/remote/file', fileSystem: fs },
        { fsPath: '/local/file', fileSystem: localFs },
        {
          fileType: FileType.File,
          transferDirection: TransferDirection.REMOTE_TO_LOCAL,
          transferOption: { perserveTargetMode: false },
          logger,
        }
      );
    }

    test('after the download starts', async () => {
      const download = new Readable({ read() {} });
      download.push('part');
      const task = pendingTask(download);

      task.run().catch(() => undefined);
      await turns(2);
      expect(() => task.cancel()).not.toThrow();
      await turns(2);

      expect(download.destroyed).toBe(true);
    });

    test('once, when the local file opens after the cancel', async () => {
      const download = new Readable({ read() {} });
      download.push('part');
      const fs = createFs(giveAndFlow(download));
      let open;
      const localFs = {
        open: jest.fn(() => new Promise(resolve => (open = resolve))),
        close: jest.fn(() => Promise.resolve()),
      };
      const task = new TransferTask(
        { fsPath: '/remote/file', fileSystem: fs },
        { fsPath: '/local/file', fileSystem: localFs },
        {
          fileType: FileType.File,
          transferDirection: TransferDirection.REMOTE_TO_LOCAL,
          transferOption: { perserveTargetMode: false },
          logger,
        }
      );
      const aborted = jest.spyOn(FileSystem, 'abortReadableStream');

      try {
        const running = task.run();
        await turns(2);
        task.cancel();
        open(7);
        await expect(running).rejects.toThrow('Transfer Aborted');
        await turns(2);

        expect(aborted.mock.calls.filter(([stream]) => stream !== download)).toHaveLength(1);
        expect(download.destroyed).toBe(true);
        expect(localFs.close.mock.calls).toEqual([[7]]);
      } finally {
        aborted.mockRestore();
      }
    });

    test('before the download starts', async () => {
      const download = new Readable({ read() {} });
      download.push('part');
      const task = pendingTask(download);

      task.run().catch(() => undefined);
      task.cancel();
      await turns(4);

      expect(download.destroyed).toBe(true);
    });
  });

  test('fails when the library gives no download', async () => {
    const fs = createFs((fsPath, cb) => cb());

    await expect(fs.get('/remote/file')).rejects.toThrow('create ReadStream failed');
  });
});
