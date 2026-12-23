// Fake peers for test/cli/mcp-qualification.js, on the loopback address and in
// its process:
//
// - an SSH server of ssh2 with a read-only SFTP subsystem. It records the
//   connections, the authentications and the SFTP requests; each account has
//   its own files, so that a result tells whose connection made it;
// - a server that accepts and never answers;
// - a proxy that never closes the side of its client, even when the server or
//   the client ends, as a peer that is gone does.
'use strict';

const net = require('net');
const { Server, utils } = require('ssh2');
const { generateKeyPair } = require('../helper/sshKeys');

const LOCAL = '127.0.0.1'; // DevSkim: ignore DS162092
const { STATUS_CODE } = utils.sftp;
const FOLDER = { mode: 0o40755, uid: 1, gid: 1, size: 0, atime: 1, mtime: 1 };
const FILE = { mode: 0o100644, uid: 1, gid: 1, size: 3, atime: 1, mtime: 1 };

const listen = server => new Promise((resolve, reject) => server.on('error', reject).listen(0, LOCAL, () => resolve(server.address().port)));

// `accounts`: { <username>: { password, files: [<name>…] } }. Every folder that
// ends with /site holds the files of the account; anything else is missing.
async function sshServer(accounts) {
  const hostKey = generateKeyPair('ed25519');
  const state = {
    hostKey: hostKey.public.split(' ').slice(0, 2).join(' '),
    open: 0,
    connections: 0,
    authentications: [],
    requests: [],
    // Called instead of the answer to a listing, when set.
    onList: null,
    // Called before the answer to an authentication, to a request for the state
    // of a path, and to a listing.
    onAuthentication: null,
    onStat: null,
    onListed: null,
  };
  const clients = new Set();
  const server = new Server({ hostKeys: [hostKey.private] }, client => {
    let account = null;
    state.open += 1;
    state.connections += 1;
    clients.add(client);
    client.on('error', () => undefined);
    client.on('close', () => {
      state.open -= 1;
      clients.delete(client);
    });
    client.on('authentication', context => {
      if (context.method === 'none') {
        context.reject(['password']);
        return;
      }
      const accepted = context.method === 'password' && accounts[context.username] && accounts[context.username].password === context.password;
      state.authentications.push({ username: context.username, method: context.method, accepted: Boolean(accepted) });
      if (state.onAuthentication) {
        state.onAuthentication();
      }
      if (accepted) {
        account = accounts[context.username];
        context.accept();
      } else {
        context.reject(['password']);
      }
    });
    client.on('session', accept => {
      accept().on('sftp', acceptSftp => serveFiles(acceptSftp(), () => account, state, client));
    });
  });
  state.port = await listen(server);
  state.drop = () => clients.forEach(client => client.end());
  state.stop = () => {
    state.drop();
    server.close();
  };
  return state;
}

function serveFiles(sftp, account, state, client) {
  const handles = new Map();
  let next = 0;
  const statsOf = path => {
    if (/\/site\/?$/.test(path)) {
      return FOLDER;
    }
    const match = /\/site\/([^/]+)$/.exec(path);
    return match && account().files.includes(match[1]) ? FILE : null;
  };
  const stat = (id, path) => {
    if (state.onStat) {
      state.onStat();
    }
    const stats = statsOf(path);
    return stats ? sftp.attrs(id, stats) : sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
  };
  const handlers = {
    REALPATH: (id, path) => sftp.name(id, [{ filename: path, longname: path, attrs: FOLDER }]),
    STAT: stat,
    LSTAT: stat,
    OPENDIR: (id, path) => {
      if (statsOf(path) !== FOLDER) {
        sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
        return;
      }
      next += 1;
      const handle = Buffer.from(String(next));
      handles.set(String(next), { read: false });
      sftp.handle(id, handle);
    },
    READDIR: (id, handle) => {
      const listing = handles.get(String(handle));
      if (listing.read) {
        sftp.status(id, STATUS_CODE.EOF);
        return;
      }
      if (state.onList) {
        state.onList(client);
        return;
      }
      if (state.onListed) {
        state.onListed();
      }
      listing.read = true;
      sftp.name(id, account().files.map(name => ({ filename: name, longname: name, attrs: FILE })));
    },
    CLOSE: id => sftp.status(id, STATUS_CODE.OK),
  };
  ['REALPATH', 'STAT', 'LSTAT', 'OPENDIR', 'READDIR', 'CLOSE', 'OPEN', 'READ', 'WRITE', 'FSTAT', 'SETSTAT', 'FSETSTAT', 'REMOVE', 'RMDIR', 'MKDIR', 'RENAME', 'READLINK', 'SYMLINK', 'EXTENDED'].forEach(name =>
    sftp.on(name, (id, ...args) => {
      state.requests.push(name);
      const handler = handlers[name];
      if (handler) {
        handler(id, ...args);
      } else {
        sftp.status(id, STATUS_CODE.OP_UNSUPPORTED);
      }
    })
  );
}

async function muteServer() {
  const sockets = new Set();
  const state = { connections: 0 };
  const server = net.createServer(socket => {
    state.connections += 1;
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
  });
  state.port = await listen(server);
  state.stop = () => {
    sockets.forEach(socket => socket.destroy());
    server.close();
  };
  return state;
}

async function halfOpenProxy(port) {
  const sockets = new Set();
  const keep = socket => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
  };
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    const upstream = net.connect(port, LOCAL);
    [socket, upstream].forEach(keep);
    socket.on('data', chunk => upstream.write(chunk));
    upstream.on('data', chunk => socket.write(chunk));
  });
  return {
    port: await listen(server),
    stop: () => {
      sockets.forEach(socket => socket.destroy());
      server.close();
    },
  };
}

module.exports = { LOCAL, halfOpenProxy, muteServer, sshServer };
