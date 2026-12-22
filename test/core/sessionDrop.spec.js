// The end of the connections of a session that keeps them (`retain`), with the
// real ssh2 client and server on the loopback address. The servers are behind a
// proxy that never closes its side: a client that ended its own side keeps its
// socket open for as long as its process runs.
const net = require('net');
const { Server } = require('ssh2');
const { generateKeyPair } = require('../helper/sshKeys');
// `src/core` must be loaded first: the modules import each other.
require('../../src/core');
const { default: FileService } = require('../../src/core/fileService');
const { ConnectionSession } = require('../../src/core/session');
const { default: SSHClient } = require('../../src/core/remote-client/sshClient');
const { createCorePorts } = require('../../src/modules/corePorts');

const LOCAL = '127.0.0.1'; // DevSkim: ignore DS162092
const PASSWORD = 'fake-password';
const hostKey = generateKeyPair('ed25519').private;

let servers;
let peers;
let clients;
let sessions;

beforeEach(() => {
  servers = [];
  peers = [];
  clients = [];
  sessions = [];
  const create = SSHClient.prototype._initClient;
  jest.spyOn(SSHClient.prototype, '_initClient').mockImplementation(function() {
    const client = create.call(this);
    clients.push(client);
    return client;
  });
});

afterEach(async () => {
  sessions.forEach(session => session.drop());
  peers.forEach(peer => peer.destroy());
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  jest.restoreAllMocks();
});

function listen(server) {
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, LOCAL, () => resolve(server.address().port));
  });
}

// An SSH server that accepts PASSWORD, serves an empty SFTP channel and
// forwards to the servers of this file.
function sshServer(options) {
  return listen(
    new Server({ hostKeys: [hostKey], ...options }, client => {
      client.on('error', () => undefined);
      client.on('authentication', ctx => {
        if (ctx.method === 'password' && ctx.password === PASSWORD) {
          ctx.accept();
        } else {
          ctx.reject(['password']);
        }
      });
      client.on('session', accept => accept().on('sftp', acceptSftp => acceptSftp()));
      client.on('tcpip', (accept, reject, info) => {
        const upstream = net.connect(info.destPort, info.destIP);
        peers.push(upstream);
        upstream.on('error', () => undefined);
        const channel = accept();
        channel.on('error', () => undefined);
        channel.pipe(upstream).pipe(channel);
      });
    })
  );
}

// Forwards to a port and never ends the side of the client.
function halfOpenProxy(port) {
  return listen(
    net.createServer({ allowHalfOpen: true }, socket => {
      const upstream = net.connect(port, LOCAL);
      peers.push(socket, upstream);
      socket.on('error', () => undefined);
      upstream.on('error', () => undefined);
      socket.on('data', chunk => upstream.write(chunk));
      upstream.on('data', chunk => socket.write(chunk));
    })
  );
}

function newSession(options) {
  const session = new ConnectionSession(options);
  sessions.push(session);
  return session;
}

function connect(session, config) {
  const service = new FileService(
    '/workspace',
    '/workspace',
    {
      protocol: 'sftp',
      host: LOCAL,
      username: 'user',
      password: PASSWORD,
      remotePath: '/remote',
      remoteTimeOffsetInHours: 0,
      connectTimeout: 5000,
      ignore: [],
      // Never read the SSH config of the machine that runs the tests.
      sshConfigPath: '/nonexistent/ssh_config',
      ...config,
    },
    { ...createCorePorts(), session }
  );
  return service.getRemoteFileSystem(service.getConfig());
}

const wait = delay => new Promise(resolve => setTimeout(resolve, delay));
const openSockets = () => clients.map(client => client._sock).filter(socket => socket instanceof net.Socket && !socket.destroyed);

test('without retain, a refused authentication leaves a socket open after the close', async () => {
  const session = newSession();
  await expect(connect(session, { port: await halfOpenProxy(await sshServer()), password: 'wrong' })).rejects.toThrow();
  session.close();
  await wait(200);
  expect(openSockets()).toHaveLength(1);
  // What drop() has to work around: ssh2 does not destroy an ended socket.
  clients[0].destroy();
  await wait(50);
  expect(openSockets()).toHaveLength(1);
  openSockets()[0].destroy();
});

test('drop destroys the socket of a refused authentication', async () => {
  const session = newSession({ retain: true });
  await expect(connect(session, { port: await halfOpenProxy(await sshServer()), password: 'wrong' })).rejects.toThrow();
  session.close();
  await wait(100);
  expect(openSockets()).toHaveLength(1);
  session.drop();
  expect(openSockets()).toHaveLength(0);
});

test('drop destroys the socket of a hop when the server behind it refuses the authentication', async () => {
  const target = await sshServer();
  const port = await halfOpenProxy(await sshServer());
  const session = newSession({ retain: true });
  await expect(
    connect(session, { port, hop: { host: LOCAL, port: target, username: 'user', password: 'wrong' } })
  ).rejects.toThrow();
  expect(clients).toHaveLength(2);
  session.close();
  await wait(100);
  expect(openSockets()).toHaveLength(1);
  session.drop();
  await wait(50);
  expect(openSockets()).toHaveLength(0);
});

test('drop destroys the socket when it comes between the failure and the rejection of the connection', async () => {
  const session = newSession({ retain: true });
  const opening = connect(session, { port: await halfOpenProxy(await sshServer()), password: 'wrong' });
  opening.catch(() => undefined);
  while (clients.length === 0) {
    await wait(1);
  }
  clients[0].once('error', () => session.drop());
  await expect(opening).rejects.toThrow();
  expect(openSockets()).toHaveLength(0);
});

// A proxy whose `end` ends the side of the client only.
async function endingProxy(port) {
  let side;
  const proxyPort = await listen(
    net.createServer({ allowHalfOpen: true }, socket => {
      const upstream = net.connect(port, LOCAL);
      side = socket;
      peers.push(socket, upstream);
      [socket, upstream].forEach(peer => peer.on('error', () => undefined));
      socket.on('data', chunk => upstream.write(chunk));
      upstream.on('data', chunk => socket.writable && socket.write(chunk));
    })
  );
  return { port: proxyPort, end: () => side.end() };
}

// Runs `action` while the client handles the end of its server, before or after
// the listeners of the extension; resolves to whether its socket was destroyed
// before that.
function atEnd(client, order, action) {
  return new Promise((resolve, reject) =>
    client[order]('end', () => {
      const { destroyed } = client._sock;
      try {
        action();
        resolve(destroyed);
      } catch (error) {
        reject(error);
      }
    })
  );
}

describe.each(['prependOnceListener', 'once'])('drop when the server ended its side (%s)', order => {
  test('destroys the socket', async () => {
    const proxy = await endingProxy(await sshServer());
    const session = newSession({ retain: true });
    await connect(session, { port: proxy.port });
    const dropped = atEnd(clients[0], order, () => session.drop());
    const socket = clients[0]._sock;
    proxy.end();
    // The client has received the end, and its socket is still open.
    await expect(dropped).resolves.toBe(false);
    expect(socket.destroyed).toBe(true);
  });

  // Once its server ended, ssh2 cannot compress another message: with zlib,
  // whatever writes to the channel throws.
  test.each(['none', 'zlib'])('destroys the socket of a hop, whose channel is not closed yet (%s)', async compress => {
    const proxy = await endingProxy(await sshServer({ algorithms: { compress: [compress] } }));
    const session = newSession({ retain: true });
    await connect(session, {
      port: proxy.port,
      hop: { host: LOCAL, port: await sshServer(), username: 'user', password: PASSWORD },
    });
    const [socket] = openSockets();
    const hop = clients.find(client => client._sock === socket);
    const channel = clients.find(client => client !== hop)._sock;
    let state;
    const dropped = atEnd(hop, order, () => {
      state = channel.outgoing.state;
      session.drop();
    });
    proxy.end();
    await expect(dropped).resolves.toBe(false);
    expect(state).not.toBe('closed');
    expect(socket.destroyed).toBe(true);
  });
});

test('drop closes an open connection, a second time without effect, and opens no other one', async () => {
  const session = newSession({ retain: true });
  const port = await halfOpenProxy(await sshServer());
  await connect(session, { port });
  expect(openSockets()).toHaveLength(1);
  session.drop();
  expect(openSockets()).toHaveLength(0);
  expect(() => session.drop()).not.toThrow();
  await expect(connect(session, { port })).rejects.toThrow('The session is closed');
});
