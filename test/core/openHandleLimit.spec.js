const { EventEmitter } = require('events');
const { Readable } = require('stream');
const upath = require('upath');
const {
  limitOpenHandles,
  normalizeLimit,
  openGuarded,
} = require('../../src/core/remote-client/openHandleLimit');
const { default: SFTPFileSystem } = require('../../src/core/fs/sftpFileSystem');
const {
  default: TransferTask,
  TransferDirection,
} = require('../../src/core/transferTask');
const { FileType } = require('../../src/core/fs/fileSystem');
const { default: EndEvent } = require('../../src/core/endEvent');
const { default: logger } = require('../../src/logger');

const NO_RESPONSE = 'No response from server';
const EOF = 1;

// An SFTP channel that behaves like the one of ssh2 1.17: a request sent once
// the outgoing side is no longer open is dropped, and the end of the incoming
// side fails the pending requests before the channel ends.
function createSftp() {
  const sftp = new EventEmitter();
  sftp.readable = true;
  sftp.incoming = { state: 'open' };
  sftp.outgoing = { state: 'open' };
  sftp.sent = [];
  let nextHandle = 0;
  const pending = new Map();
  let nextId = 0;

  function request(kind, args) {
    const cb = args[args.length - 1];
    const call = { kind, args: args.slice(0, -1), cb, id: nextId++ };
    sftp.sent.push(call);
    if (sftp.outgoing.state === 'open') {
      pending.set(call.id, call);
    }
    return call;
  }

  sftp.open = function (path, flags, attrs, cb) {
    request('open', [path, flags, attrs, cb]);
  };
  sftp.opendir = function (path, cb) {
    request('opendir', [path, cb]);
  };
  sftp.close = function (handle, cb) {
    request('close', [handle, cb]);
  };
  // Like ssh2, `readdir` of a path opens the directory, reads it until EOF,
  // and closes it, also after a failed read.
  sftp.readdir = function (where, cb) {
    if (Buffer.isBuffer(where)) {
      request('readdir', [where, cb]);
      return;
    }
    this.opendir(where, (err, handle) => {
      if (err) {
        cb(err);
        return;
      }
      this.readdir(handle, readErr => {
        const eof = readErr && readErr.code === EOF;
        if (readErr && !eof) {
          this.close(handle, () => cb(readErr));
          return;
        }
        this.close(handle, closeErr => (closeErr ? cb(closeErr) : cb(undefined, [])));
      });
    });
  };

  sftp.pending = () => Array.from(pending.values());
  sftp.newHandle = () => Buffer.from([nextHandle++]);
  sftp.reply = (call, err, handle) => {
    if (!pending.delete(call.id)) {
      throw new Error('This request was not pending');
    }
    call.cb(err, handle);
  };
  // Grants the pending openings, in their order.
  sftp.grantAll = () =>
    sftp
      .pending()
      .filter(call => call.kind === 'open' || call.kind === 'opendir')
      .map(call => {
        const handle = sftp.newHandle();
        sftp.reply(call, null, handle);
        return handle;
      });
  sftp.answerReads = () =>
    sftp
      .pending()
      .filter(call => call.kind === 'readdir')
      .forEach(call => sftp.reply(call, Object.assign(new Error('EOF'), { code: EOF })));
  sftp.answerCloses = () =>
    sftp
      .pending()
      .filter(call => call.kind === 'close')
      .forEach(call => sftp.reply(call, null));

  function cleanupRequests() {
    const calls = Array.from(pending.values());
    pending.clear();
    calls.forEach(call => call.cb(new Error(NO_RESPONSE)));
  }

  // The server ends the channel: `push(null)` of ssh2.
  sftp.endByServer = () => {
    sftp.incoming.state = 'eof';
    cleanupRequests();
    sftp.readable = false;
    sftp.emit('end');
    sftp.emit('close');
  };
  // A fatal protocol error: ssh2 emits `error`, which throws without a
  // listener, then destroys the channel and fails its requests. The stream
  // emits `close` later.
  sftp.failFatally = () => {
    sftp.emit('error', new Error('Packet length exceeds max length'));
    // `readable` stays true until the end of the input.
    sftp.outgoing.state = 'closing';
    cleanupRequests();
    process.nextTick(() => sftp.emit('close'));
  };
  return sftp;
}

const tick = () => new Promise(resolve => process.nextTick(resolve));
async function turns(count = 3) {
  for (let i = 0; i < count; i++) {
    await tick();
    await new Promise(resolve => setImmediate(resolve));
  }
}

function sentOf(sftp, kind) {
  return sftp.sent.filter(call => call.kind === kind);
}

function open(sftp, path) {
  return new Promise((resolve, reject) => {
    sftp.open(path, 'r', undefined, (err, handle) => (err ? reject(err) : resolve(handle)));
  });
}

function close(sftp, handle) {
  return new Promise((resolve, reject) => {
    sftp.close(handle, err => (err ? reject(err) : resolve()));
  });
}

describe('normalizeLimit', () => {
  test.each([
    [undefined, undefined],
    [null, undefined],
    [false, undefined],
    [0, undefined],
    [NaN, undefined],
    ['', undefined],
    [true, 222],
    ['abc', 222],
    [100, 127],
    [127.5, 127],
    [300, 300],
    ['300', 300],
    [Infinity, Infinity],
  ])('%p gives %p', (value, limit) => {
    expect(normalizeLimit(value)).toBe(limit);
  });
});

describe('limitOpenHandles', () => {
  test('sends at most the limit, then the waiting openings in their order', async () => {
    const sftp = createSftp();
    limitOpenHandles(sftp, 2);
    const opened = ['a', 'b', 'c', 'd'].map(path => open(sftp, path));

    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['a', 'b']);
    const [first, second] = sftp.grantAll();
    await expect(opened[0]).resolves.toBe(first);

    // A granted handle still counts until it is closed.
    await turns();
    expect(sentOf(sftp, 'open')).toHaveLength(2);

    const closing = close(sftp, first);
    await turns();
    expect(sentOf(sftp, 'open')).toHaveLength(2);
    sftp.answerCloses();
    await closing;
    await turns();
    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['a', 'b', 'c']);

    close(sftp, second);
    sftp.answerCloses();
    await turns();
    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['a', 'b', 'c', 'd']);
  });

  test('keeps a limit for each channel', async () => {
    const one = createSftp();
    const two = createSftp();
    limitOpenHandles(one, 1);
    limitOpenHandles(two, 2);
    open(one, 'a');
    open(one, 'b');
    open(two, 'a');
    open(two, 'b');
    open(two, 'c');

    expect(sentOf(one, 'open')).toHaveLength(1);
    expect(sentOf(two, 'open')).toHaveLength(2);
  });

  test('gives the place of a refused opening to the next one', async () => {
    const sftp = createSftp();
    limitOpenHandles(sftp, 1);
    const refused = open(sftp, 'missing');
    const next = open(sftp, 'file');

    sftp.reply(sftp.pending()[0], new Error('No such file'));
    await expect(refused).rejects.toThrow('No such file');
    await turns();

    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['missing', 'file']);
    sftp.grantAll();
    await expect(next).resolves.toBeInstanceOf(Buffer);
  });

  test('gives back the place of a handle whose close fails', async () => {
    const sftp = createSftp();
    limitOpenHandles(sftp, 1);
    open(sftp, 'a');
    const [handle] = sftp.grantAll();
    open(sftp, 'b');

    const closing = close(sftp, handle);
    sftp.reply(sftp.pending()[0], new Error('Failure'));
    await expect(closing).rejects.toThrow('Failure');
    await turns();

    expect(sentOf(sftp, 'open')).toHaveLength(2);
  });

  test('counts a handle once, whatever its closes', async () => {
    const sftp = createSftp();
    limitOpenHandles(sftp, 2);
    open(sftp, 'a');
    open(sftp, 'b');
    const [first] = sftp.grantAll();
    ['c', 'd', 'e'].forEach(path => open(sftp, path));

    // A handle that this channel did not grant gives nothing back.
    close(sftp, Buffer.from('unknown'));
    // Two closes of the same handle give its place back once.
    close(sftp, first);
    close(sftp, first);
    sftp.answerCloses();
    await turns();

    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['a', 'b', 'c']);
  });

  test('keeps the handle of a later opening that got the same bytes', async () => {
    const sftp = createSftp();
    limitOpenHandles(sftp, 2);
    open(sftp, 'a');
    const [handle] = sftp.grantAll();
    const closing = close(sftp, handle);
    // The server reuses the bytes of the handle that it is closing.
    open(sftp, 'b');
    sftp.reply(sentOf(sftp, 'open')[1], null, Buffer.from(handle));
    sftp.reply(sentOf(sftp, 'close')[0], null);
    await closing;
    ['c', 'd'].forEach(path => open(sftp, path));
    await turns();

    // 'b' still holds a place: only one of 'c' and 'd' is sent.
    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['a', 'b', 'c']);

    close(sftp, handle);
    sftp.answerCloses();
    await turns();
    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['a', 'b', 'c', 'd']);
  });

  test('throws the synchronous error of an opening that is sent at once', async () => {
    const sftp = createSftp();
    const original = sftp.open;
    sftp.open = function (path, ...rest) {
      if (path === 'bad') {
        throw new Error('flags: invalid');
      }
      return original.call(this, path, ...rest);
    };
    limitOpenHandles(sftp, 1);

    expect(() => sftp.open('bad', 'r', undefined, () => undefined)).toThrow('flags: invalid');
    // Its place is given back.
    open(sftp, 'good');
    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['good']);
  });

  test('fails once a waiting opening that throws when it is sent, and sends the next ones', async () => {
    const sftp = createSftp();
    const original = sftp.open;
    sftp.open = function (path, ...rest) {
      if (path === 'bad') {
        throw new Error('flags: invalid');
      }
      return original.call(this, path, ...rest);
    };
    limitOpenHandles(sftp, 1);
    open(sftp, 'a');
    const [handle] = sftp.grantAll();
    const cb = jest.fn();
    sftp.open('bad', 'r', undefined, cb);
    const good = open(sftp, 'good');

    close(sftp, handle);
    sftp.answerCloses();
    await turns();

    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb.mock.calls[0][0].message).toBe('flags: invalid');
    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['a', 'good']);
    sftp.grantAll();
    await expect(good).resolves.toBeInstanceOf(Buffer);
  });

  describe.each([
    ['ends', sftp => sftp.endByServer()],
    ['fails', sftp => sftp.failFatally()],
  ])('when the channel %s', (_, end) => {
    test('sends nothing more, even from the callbacks of the cleanup', async () => {
      const sftp = createSftp();
      limitOpenHandles(sftp, 2);
      const relaunched = [];
      // The callback of a refused opening opens again, as a retry would.
      sftp.open('a', 'r', undefined, () => {
        sftp.open('retry', 'r', undefined, err => relaunched.push(err));
      });
      open(sftp, 'b').catch(() => undefined);
      const waiting = open(sftp, 'c');
      const sentBefore = sftp.sent.length;

      end(sftp);
      await expect(waiting).rejects.toThrow(NO_RESPONSE);
      await turns();

      expect(relaunched.map(err => err.message)).toEqual([NO_RESPONSE]);
      expect(sftp.sent).toHaveLength(sentBefore);
    });

    test('fails a retry that finds a free place during the cleanup', async () => {
      const sftp = createSftp();
      limitOpenHandles(sftp, 2);
      const relaunched = [];
      sftp.open('a', 'r', undefined, () => {
        sftp.open('retry', 'r', undefined, err => relaunched.push(err));
        sftp.opendir('/dir', err => relaunched.push(err));
      });
      const sentBefore = sftp.sent.length;

      end(sftp);
      await turns();

      expect(relaunched.map(err => err.message)).toEqual([NO_RESPONSE, NO_RESPONSE]);
      expect(sftp.sent).toHaveLength(sentBefore);
    });

    test('fails a listing whose read is in flight, without sending its close', async () => {
      const sftp = createSftp();
      limitOpenHandles(sftp, 2);
      const listed = new Promise((resolve, reject) =>
        sftp.readdir('/dir', (err, list) => (err ? reject(err) : resolve(list)))
      );
      sftp.grantAll();
      expect(sentOf(sftp, 'readdir')).toHaveLength(1);

      end(sftp);

      await expect(listed).rejects.toThrow(NO_RESPONSE);
      expect(sentOf(sftp, 'close')).toHaveLength(0);
    });

    test('fails the waiting openings while all the places are granted handles', async () => {
      const sftp = createSftp();
      limitOpenHandles(sftp, 1);
      open(sftp, 'held');
      sftp.grantAll();
      const waiting = open(sftp, 'waiting');

      expect(() => end(sftp)).not.toThrow();

      await expect(waiting).rejects.toThrow(NO_RESPONSE);
      expect(sentOf(sftp, 'open')).toHaveLength(1);
    });

    test('fails the calls that come after it', async () => {
      const sftp = createSftp();
      limitOpenHandles(sftp, 2);
      open(sftp, 'a');
      const [handle] = sftp.grantAll();
      end(sftp);
      const sentBefore = sftp.sent.length;

      await expect(open(sftp, 'b')).rejects.toThrow(NO_RESPONSE);
      await expect(close(sftp, handle)).rejects.toThrow(NO_RESPONSE);
      const opendir = jest.fn();
      sftp.opendir('/dir', opendir);
      await turns();

      expect(opendir.mock.calls.map(([err]) => err.message)).toEqual([NO_RESPONSE]);
      expect(sftp.sent).toHaveLength(sentBefore);
    });
  });

  test('fails a listing that waits when the channel ends', async () => {
    const sftp = createSftp();
    limitOpenHandles(sftp, 1);
    open(sftp, 'a');
    sftp.grantAll();
    const listed = new Promise((resolve, reject) =>
      sftp.readdir('/dir', (err, list) => (err ? reject(err) : resolve(list)))
    );

    sftp.endByServer();

    await expect(listed).rejects.toThrow(NO_RESPONSE);
    expect(sentOf(sftp, 'opendir')).toHaveLength(0);
  });

  test('lists a directory within the limit', async () => {
    const sftp = createSftp();
    limitOpenHandles(sftp, 1);
    open(sftp, 'a');
    const [handle] = sftp.grantAll();
    const listed = new Promise((resolve, reject) =>
      sftp.readdir('/dir', (err, list) => (err ? reject(err) : resolve(list)))
    );
    expect(sentOf(sftp, 'opendir')).toHaveLength(0);

    close(sftp, handle);
    sftp.answerCloses();
    await turns();
    sftp.grantAll();
    sftp.answerReads();
    sftp.answerCloses();

    await expect(listed).resolves.toEqual([]);
    open(sftp, 'b');
    expect(sentOf(sftp, 'open')).toHaveLength(2);
  });
});

describe('openGuarded', () => {
  function saturate(sftp) {
    limitOpenHandles(sftp, 1);
    open(sftp, 'held');
    return sftp.grantAll()[0];
  }

  async function release(sftp, handle) {
    close(sftp, handle);
    sftp.answerCloses();
    await turns();
  }

  test('checks again an opening that waited, when it is sent', async () => {
    const sftp = createSftp();
    const handle = saturate(sftp);
    let active = true;
    const cb = jest.fn();
    openGuarded(sftp, ['target', 'w', undefined], cb, {
      beforeSend: () => {
        if (!active) {
          throw new Error('The service is inactive');
        }
      },
    });
    const next = open(sftp, 'next');

    active = false;
    await release(sftp, handle);

    expect(cb.mock.calls.map(([err]) => err.message)).toEqual(['The service is inactive']);
    // It took no place: the next opening is sent.
    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['held', 'next']);
    sftp.grantAll();
    await expect(next).resolves.toBeInstanceOf(Buffer);
  });

  test('gives up an opening that waits when its operation ends', async () => {
    const sftp = createSftp();
    const handle = saturate(sftp);
    const inactive = new EndEvent();
    const cb = jest.fn();
    openGuarded(sftp, ['target', 'w', undefined], cb, { onInactive: inactive.on });

    inactive.emit(new Error('Transfer Aborted'));
    await turns();
    expect(cb.mock.calls.map(([err]) => err.message)).toEqual(['Transfer Aborted']);

    await release(sftp, handle);
    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['held']);
    expect(inactive.size).toBe(0);
  });

  test('leaves all its signals when it is given up while it subscribes', async () => {
    const sftp = createSftp();
    saturate(sftp);
    const cancelled = new EndEvent();
    cancelled.emit(new Error('Transfer Aborted'));
    const service = new EndEvent();
    const cb = jest.fn();
    openGuarded(sftp, ['target', 'w', undefined], cb, {
      onInactive: listener => {
        const leaves = [cancelled.on(listener), service.on(listener)];
        return () => leaves.forEach(leave => leave());
      },
    });
    await turns();

    expect(cb.mock.calls.map(([err]) => err.message)).toEqual(['Transfer Aborted']);
    expect(service.size).toBe(0);
  });

  test('opens at once on a channel without a limit', () => {
    const sftp = createSftp();
    openGuarded(sftp, ['target', 'w', undefined], () => undefined, {
      beforeSend: () => {
        throw new Error('not called');
      },
    });

    expect(sentOf(sftp, 'open')).toHaveLength(1);
  });
});

describe('TransferTask with a limit of open files', () => {
  function createTargetFs(sftp) {
    return new SFTPFileSystem(upath, {
      client: {
        getFsClient: () => sftp,
        isClosed: false,
      },
    });
  }

  function createTask(sftp, source, option = {}) {
    return new TransferTask(
      { fsPath: '/local/file', fileSystem: { get: async () => source } },
      { fsPath: '/remote/file', fileSystem: createTargetFs(sftp) },
      {
        fileType: FileType.File,
        transferDirection: TransferDirection.LOCAL_TO_REMOTE,
        transferOption: { perserveTargetMode: false },
        assertActive: () => undefined,
        ...option,
        logger,
      }
    );
  }

  test('does not open the target once its source failed', async () => {
    const sftp = createSftp();
    limitOpenHandles(sftp, 1);
    open(sftp, 'held');
    const [handle] = sftp.grantAll();
    const source = new Readable({ read() {} });
    const task = createTask(sftp, source);

    const running = task.run();
    await turns();
    expect(sentOf(sftp, 'open')).toHaveLength(1);
    source.destroy(new Error('EIO: source read failed'));
    await turns();

    close(sftp, handle);
    sftp.answerCloses();
    await expect(running).rejects.toThrow('EIO: source read failed');
    await turns();
    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['held']);
  });

  test('ends a cancelled transfer that waits for a handle', async () => {
    const sftp = createSftp();
    limitOpenHandles(sftp, 1);
    open(sftp, 'held');
    const [handle] = sftp.grantAll();
    const source = new Readable({ read() {} });
    const service = new EndEvent();
    const task = createTask(sftp, source, { onInactive: service.on });

    const running = task.run();
    await turns();
    task.cancel();

    // It ends while the handle is still held, and leaves the service.
    await expect(running).rejects.toThrow('Transfer Aborted');
    expect(service.size).toBe(0);
    close(sftp, handle);
    sftp.answerCloses();
    await turns();
    expect(sentOf(sftp, 'open').map(call => call.args[0])).toEqual(['held']);
  });

  test('ends a transfer that waits for a handle when the service ends', async () => {
    const sftp = createSftp();
    limitOpenHandles(sftp, 1);
    open(sftp, 'held');
    sftp.grantAll();
    const inactive = new EndEvent();
    const task = createTask(sftp, new Readable({ read() {} }), {
      onInactive: inactive.on,
    });

    const running = task.run();
    await turns();
    inactive.emit(new Error('The service is inactive'));

    await expect(running).rejects.toThrow('The service is inactive');
    expect(sentOf(sftp, 'open')).toHaveLength(1);
  });
});
