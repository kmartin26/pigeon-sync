// The FTP client with the `ftp` library, talking to a server simulated in
// memory: `net` sockets are replaced, nothing goes to the network.
const { Readable } = require('stream');

// The simulated server. A test can change how it answers.
const mockServer = {
  reset() {
    this.sockets = [];
    this.commands = [];
    // Whether a passive data connection can be made.
    this.canConnectData = true;
    // The answer to an ABOR while no transfer runs.
    this.idleAbortReply = '225 No transfer to ABOR';
    // Whether a listing waits for an ABOR instead of ending.
    this.isListingLong = false;
    // An answer to PASV, instead of the address of a data connection.
    this.pasvReply = undefined;
    // A refusal of STOR, which leaves its data connection open.
    this.storRefusal = undefined;
    // Answers and connections that wait for the test: `release()` sends them.
    this.isHolding = false;
    this.held = [];
    this.control = undefined;
    this.data = undefined;
    this.transfer = undefined;
    this.port = 1024;
  },
};

jest.mock('net', () => {
  const actual = jest.requireActual('net');
  const { Duplex } = jest.requireActual('stream');

  class Socket extends Duplex {
    _read() {}

    _write(chunk, encoding, cb) {
      mockServer.receive(this, chunk.toString('binary'));
      cb();
    }

    // The socket timeout of `net`, not a timer.
    setTimeout() { // DevSkim: ignore DS172411
      return this;
    }

    setKeepAlive() {
      return this;
    }

    connect(port, host) {
      this.remoteAddress = host;
      mockServer.sockets.push(this);
      setImmediate(() => mockServer.accept(this, port));
      return this;
    }
  }

  return { ...actual, Socket };
});

const { default: FTPClient } = require('../../src/core/remote-client/ftpClient');

const LISTING = '-rw-r--r-- 1 ftp ftp 1 Jan 01 00:00 a.txt\r\n';

mockServer.later = function (action) {
  if (this.isHolding) {
    this.held.push(action);
  } else {
    action();
  }
};

mockServer.release = function () {
  this.isHolding = false;
  this.held.splice(0).forEach(action => action());
};

mockServer.reply = function (text) {
  this.control.push(text + '\r\n');
};

mockServer.accept = function (socket) {
  if (!this.control) {
    this.control = socket;
    socket.emit('connect');
    this.reply('220 Welcome');
    return;
  }
  this.later(() => {
    if (!this.canConnectData) {
      socket.emit('error', new Error('connect ECONNREFUSED'));
      socket.destroy();
      return;
    }
    this.data = socket;
    socket.emit('connect');
  });
};

mockServer.receive = function (socket, text) {
  if (socket !== this.control) {
    return;
  }
  for (const line of text.split('\r\n').filter(Boolean)) {
    const [command] = line.split(' ');
    this.commands.push(command);
    if (command === 'USER') {
      this.reply('331 Password');
    } else if (command === 'PASS') {
      this.reply('230 Logged in');
    } else if (command === 'FEAT') {
      this.reply('211 End');
    } else if (command === 'TYPE') {
      this.reply('200 Binary');
    } else if (command === 'PWD') {
      this.later(() => this.reply('257 "/" is the current directory'));
    } else if (command === 'PASV') {
      this.port += 1;
      const port = this.port;
      const reply = this.pasvReply || `227 Entering Passive Mode (127,0,0,1,${port >> 8},${port & 255})`;
      this.later(() => this.reply(reply));
    } else if (command === 'NOOP') {
      this.later(() => this.reply('200 NOOP ok'));
    } else if (command === 'LIST') {
      this.list();
    } else if (command === 'STOR') {
      this.store();
    } else if (command === 'ABOR') {
      if (this.transfer) {
        this.transfer = undefined;
        this.data.destroy();
        this.reply('426 Transfer aborted');
        this.reply('226 ABOR done');
      } else {
        const reply = this.idleAbortReply;
        this.later(() => this.reply(reply));
      }
    }
  }
};

mockServer.list = function () {
  const data = this.data;
  this.reply('150 Here comes the listing');
  data.push(LISTING);
  if (this.isListingLong) {
    this.transfer = 'LIST';
    return;
  }
  data.push(null);
  data.on('end', () => {
    data.destroy();
    this.reply('226 Done');
  });
  data.resume();
};

mockServer.store = function () {
  const data = this.data;
  if (this.storRefusal) {
    this.reply(this.storRefusal);
    return;
  }
  this.reply('150 Ok to send data');
  data.on('finish', () => {
    data.destroy();
    this.reply('226 Stored');
  });
};

// Fails when `running` does not end in time.
function settles(running, ms = 2000) {
  let timer;
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms); // DevSkim: ignore DS172411
  });
  return Promise.race([running, late]).finally(() => clearTimeout(timer));
}

function turn() {
  return new Promise(resolve => setImmediate(resolve));
}

async function until(condition, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`still waiting after ${ms} ms`);
    }
    await turn();
  }
}

const clients = [];

async function connect(option = {}) {
  const client = new FTPClient({});
  clients.push(client);
  await settles(
    client.connect(
      { host: '127.0.0.1', port: 21, username: 'user', password: 'p', connectTimeout: 1000, ...option }, // DevSkim: ignore DS162092
      { askForPasswd: async () => undefined }
    )
  );
  return client.getFsClient();
}

// The result of a command of the library: its error or its value.
function call(method) {
  return new Promise(resolve => method((error, value) => resolve({ error, value })));
}

async function names(ftp, path) {
  const { error, value } = await settles(call(cb => ftp.list(path, cb)));
  expect(error).toBeUndefined();
  return value.map(entry => entry.name);
}

beforeEach(() => {
  mockServer.reset();
});

afterEach(async () => {
  clients.splice(0).forEach(client => client.end());
  // Closing the data connections of an ended client is not a failure of a
  // data connection: the library would answer it on a closed control socket.
  mockServer.sockets.forEach(socket => socket.removeAllListeners('close').destroy());
  await turn();
});

describe('an FTP connection', () => {
  test.each([
    ['passive', { passive: true }],
    ['not passive', { passive: false }],
    ['without the option', {}],
  ])('%s opens no data connection when it logs in', async (name, option) => {
    await connect(option);

    expect(mockServer.commands).toEqual(['USER', 'PASS', 'FEAT', 'TYPE']);
    expect(mockServer.sockets).toHaveLength(1);
  });

  test('opens a data connection for each listing', async () => {
    const ftp = await connect({ passive: true });

    expect(await names(ftp, '/a')).toEqual(['a.txt']);
    expect(await names(ftp, '/b')).toEqual(['a.txt']);
    expect(mockServer.commands.filter(command => command === 'PASV')).toHaveLength(2);
    expect(mockServer.sockets).toHaveLength(3);
  });

  test.each([
    ['answered', '225 No transfer to ABOR'],
    ['refused', '502 Command not implemented'],
  ])('fails a command whose data connection cannot be made, the ABOR %s, and runs the next one', async (name, reply) => {
    const ftp = await connect({ passive: true });
    mockServer.canConnectData = false;
    mockServer.idleAbortReply = reply;

    const { error } = await settles(call(cb => ftp.list('/a', cb)));

    expect(error.message).toMatch('Unable to make data connection');
    expect((await settles(call(cb => ftp.pwd(cb)))).value).toBe('/');
    mockServer.canConnectData = true;
    expect(await names(ftp, '/b')).toEqual(['a.txt']);
  });

  test('answers an ABOR sent while no command runs, and runs the next command', async () => {
    const ftp = await connect({ passive: true });

    const { error } = await settles(call(cb => ftp.abort(cb)));

    expect(error).toBeUndefined();
    expect(await names(ftp, '/a')).toEqual(['a.txt']);
    expect(mockServer.commands.filter(command => command === 'ABOR')).toHaveLength(1);
  });

  test('stops a listing with an ABOR sent at once, and runs the next command', async () => {
    const ftp = await connect({ passive: true });
    mockServer.isListingLong = true;
    const listing = call(cb => ftp.list('/a', cb));
    await until(() => mockServer.transfer);

    const aborted = call(cb => ftp.abort(cb));

    // The listing and the ABOR each get their answer.
    expect((await settles(listing)).error.code).toBe(426);
    expect((await settles(aborted)).error).toBeUndefined();
    expect(mockServer.commands.slice(-2)).toEqual(['LIST', 'ABOR']);
    mockServer.isListingLong = false;
    expect(await names(ftp, '/b')).toEqual(['a.txt']);
  });

  test.each([
    ['its PASV waits for an answer', () => mockServer.commands.includes('PASV')],
    ['its data connection is made', () => mockServer.held.length > 0 && mockServer.commands.includes('PASV')],
  ])('does not send the STOR of an upload aborted while %s', async (name, isWaiting) => {
    const ftp = await connect({ passive: true });
    mockServer.isHolding = true;
    const source = new Readable({ read() {} });
    const storing = call(cb => ftp.put(source, '/remote/file', cb));
    await until(isWaiting);
    if (name.startsWith('its data')) {
      // The PASV is answered; the data connection waits.
      mockServer.held.shift()();
      await until(() => mockServer.held.length > 0);
    }

    const aborted = call(cb => ftp.abort(cb));
    await turn();
    mockServer.release();

    expect((await settles(storing)).error).toBeUndefined();
    expect((await settles(aborted)).error).toBeUndefined();
    expect(mockServer.commands).not.toContain('STOR');
    expect(mockServer.commands.slice(-1)).toEqual(['ABOR']);
    expect(await names(ftp, '/b')).toEqual(['a.txt']);
  });

  test('does not send the STOR of an aborted upload when another command is answered while its data connection is made', async () => {
    const ftp = await connect({ passive: true });
    mockServer.isHolding = true;
    const source = new Readable({ read() {} });
    const storing = call(cb => ftp.put(source, '/remote/file', cb));
    await until(() => mockServer.held.length > 0);
    // The PASV is answered; the data connection waits.
    mockServer.held.shift()();
    await until(() => mockServer.held.length > 0);
    const asking = call(cb => ftp.pwd(cb));
    await until(() => mockServer.held.length === 2);
    const [connectData, answerPwd] = mockServer.held.splice(0);

    const aborted = call(cb => ftp.abort(cb));
    await turn();
    answerPwd();
    expect((await settles(asking)).value).toBe('/');
    await turn();
    mockServer.isHolding = false;
    connectData();

    expect((await settles(storing)).error).toBeUndefined();
    expect((await settles(aborted)).error).toBeUndefined();
    expect(mockServer.commands).not.toContain('STOR');
    expect(mockServer.commands.slice(-1)).toEqual(['ABOR']);
  });

  test.each([
    ['a command', false],
    ['a keepalive NOOP', true],
  ])('gives its answer to %s sent while the library tries a second address', async (name, isKeepalive) => {
    const ftp = await connect({ passive: true, keepalive: isKeepalive ? 20 : 10000 });
    mockServer.canConnectData = false;
    mockServer.idleAbortReply = '502 Command not implemented';
    // Another address than the control connection: the library tries both.
    mockServer.pasvReply = '227 Entering Passive Mode (10,0,0,1,4,1)';
    mockServer.isHolding = true;
    const listing = call(cb => ftp.list('/a', cb));
    await until(() => mockServer.held.length > 0);
    mockServer.held.shift()();
    await until(() => mockServer.held.length > 0);
    const asking = isKeepalive ? undefined : call(cb => ftp.pwd(cb));
    // The command, or the NOOP, waits for its answer.
    await until(() => mockServer.held.length === 2);
    const [failFirst, answer] = mockServer.held.splice(0);
    failFirst();
    await until(() => mockServer.held.length === 1);
    const failSecond = mockServer.held.shift();
    failSecond();
    await until(() => mockServer.commands.includes('ABOR'));
    // The server answers in order.
    answer();
    mockServer.release();

    expect((await settles(listing)).error.message).toMatch('Unable to make data connection');
    if (asking) {
      expect((await settles(asking)).value).toBe('/');
    }
    mockServer.pasvReply = undefined;
    expect((await settles(call(cb => ftp.pwd(cb)))).value).toBe('/');
  });

  test('keeps the connection alive after a PASV whose answer cannot be read', async () => {
    const ftp = await connect({ passive: true, keepalive: 20 });
    mockServer.pasvReply = '227 Entering Passive Mode';

    const { error } = await settles(call(cb => ftp.list('/a', cb)));
    expect(error.message).toBe('Unable to parse PASV server response');

    await until(() => mockServer.commands.includes('NOOP'));
  });

  test('answers an ABOR sent while a PASV waits, when the answer to the PASV cannot be read', async () => {
    const ftp = await connect({ passive: true });
    mockServer.isHolding = true;
    mockServer.pasvReply = '227 Entering Passive Mode';
    const source = new Readable({ read() {} });
    const storing = call(cb => ftp.put(source, '/remote/file', cb));
    await until(() => mockServer.commands.includes('PASV'));

    const aborted = call(cb => ftp.abort(cb));
    await turn();
    mockServer.release();

    expect((await settles(storing)).error.message).toBe('Unable to parse PASV server response');
    expect((await settles(aborted)).error).toBeUndefined();
    expect(mockServer.commands).not.toContain('STOR');
    mockServer.pasvReply = undefined;
    expect(await names(ftp, '/b')).toEqual(['a.txt']);
  });
});
