// Closes a session of connections in a plain Node.js process: no Jest, no
// mock, no `vscode` package (test/core/editorGuard.js). Run by
// session.integration.ts:
//
//   node test/integration/sessionClose.js <folder with an empty ssh_config> <port of a silent listener>
//     <port of a stalled FTP server> <port of the connections to keep opening> <port of a silent SFTP server>
//     <socket of a silent SSH agent>
//
// In one session, it opens an SFTP and an FTP connection to the disposable
// servers, then starts connections that are still opening when the session
// closes: an SSH and an FTP connection to the listener, which never answers;
// an SSH connection whose TCP connection never completes (its `connect` is
// held by this process); an SSH connection to a host whose lookup is held
// until the session is closed; an SSH connection to the SFTP server that never
// answers the requests, which waits for the silent agent, and another one whose
// ready timeout ends it while it waits for the agent. It lists a folder on
// that server, and starts there an upload that appends, which waits for the
// size of its file. On the SFTP server, it uploads and downloads a file as a
// transfer does, with the file kept open, then opens a download without
// reading it, and an upload whose source sends nothing. On the stalled FTP
// server, which answers MKD once the parent tells it, it creates folders on
// two connections: through the library, one MKD in progress and one in the
// queue of the library (user `stall-queue`); through the file system, one MKD
// in progress (user `stall-fs`). It prints `opening` and waits for a line on
// stdin, then closes the session three times, sends a request on the closed
// SFTP connection, and prints `ftp waiting` with the state of the FTP
// commands. Each event is a JSON line on stdout. Nothing ends the process but
// the end of its connections and timers.

'use strict';

const fs = require('fs');
const path = require('path');
const { PassThrough, Readable } = require('stream');
const { installEditorGuard, ROOT } = require('../core/editorGuard');
const { PASSWORD, SERVERS } = require('./servers');

// The lookups of this host wait until the session is closed, then find the
// listener. Set before ssh2 is loaded: it keeps its own `lookup`.
const HELD_HOST = 'held.invalid';
const dns = require('dns');
const heldLookups = [];
const promisesLookup = dns.promises.lookup;
dns.promises.lookup = function (host, ...rest) {
  if (host !== HELD_HOST) {
    return promisesLookup.call(this, host, ...rest);
  }
  return new Promise(resolve => heldLookups.push(() => resolve(promisesLookup.call(dns.promises, '127.0.0.1', ...rest)))); // DevSkim: ignore DS162092
};
const callbackLookup = dns.lookup;
dns.lookup = function (host, ...rest) {
  if (host !== HELD_HOST) {
    return callbackLookup.call(this, host, ...rest);
  }
  heldLookups.push(() => callbackLookup.call(dns, '127.0.0.1', ...rest)); // DevSkim: ignore DS162092
  return undefined;
};

installEditorGuard();

// `src/core` must be loaded first: the modules import each other.
const { FileService } = require(path.join(ROOT, 'src/core'));
const { ConnectionSession } = require(path.join(ROOT, 'src/core/session'));

const [dir, listenerPort, stalledPort, heldPort, mutePort, agentPath] = process.argv.slice(2);

// The connections to the held port never connect, nor fail: they stay in the
// state of a TCP connection in progress, which defers an `end`. ssh2 gives the
// port in an object.
const net = require('net');
const socketConnect = net.Socket.prototype.connect;
let held = 0;
net.Socket.prototype.connect = function (...args) {
  const port = Number(args[0] && typeof args[0] === 'object' ? args[0].port : args[0]);
  if (port === Number(heldPort)) {
    held++;
    this.connecting = true;
    return this;
  }
  return socketConnect.apply(this, args);
};

const until = async condition => {
  while (!condition()) {
    await new Promise(resolve => setImmediate(resolve));
  }
};
const outcome = promise =>
  promise.then(
    () => 'done',
    error => error.message
  );
// The first event of a download that is not read.
const streamOutcome = stream =>
  new Promise(resolve => {
    stream.on('error', error => resolve(`stream: ${error.message}`));
    stream.on('end', () => resolve('stream: end'));
  });

function print(event) {
  fs.writeSync(1, `${JSON.stringify({ at: Date.now(), ...event })}\n`);
}

const resources = () => process.getActiveResourcesInfo();

const session = new ConnectionSession();
const logger = {};
['trace', 'debug', 'info', 'warn', 'error', 'critical'].forEach(level => {
  logger[level] = () => undefined;
});
const cache = new Map();
const ports = {
  logger,
  settings: { remote: () => undefined },
  fileCache: {
    has: key => cache.has(key),
    get: key => cache.get(key),
    set: (key, value) => {
      cache.set(key, value);
    },
  },
  configAccess: { check() {} },
  secretPrompt: () => Promise.resolve(undefined),
  connectionIndicator: { connecting() {}, connected() {} },
  activeProfile: () => null,
  documents: {},
  session,
};

function createService(config) {
  return new FileService(dir, dir, {
    host: '127.0.0.1', // DevSkim: ignore DS162092
    username: 'tester',
    password: PASSWORD,
    sshConfigPath: path.join(dir, 'ssh_config'),
    // Longer than the test: only a closed timer lets the process end in time.
    connectTimeout: 60000,
    remoteTimeOffsetInHours: 0,
    ignore: [],
    ...config,
  }, ports);
}

process.once('beforeExit', () => {
  print({ event: 'beforeExit', resources: resources() });
});

(async () => {
  // Open connections: each one lists its folder.
  const openFs = {};
  for (const name of ['sftp', 'ftp']) {
    const { config } = SERVERS[name];
    const service = createService(config);
    const remoteFs = await service.getRemoteFileSystem(service.getConfig());
    openFs[name] = remoteFs;
    const entries = await remoteFs.list(config.remotePath);
    remoteFs.getClient()._client.once('close', () => print({ event: `${name} closed`, resources: resources() }));
    print({ event: `${name} open`, entries: entries.map(entry => entry.name) });
  }

  // Connections that are still opening when the session closes: unanswered,
  // then, for SSH, without a TCP connection.
  const opening = [
    ['sftp', listenerPort],
    ['ftp', listenerPort],
    ['sftp', heldPort],
    ['sftp', listenerPort, { host: HELD_HOST, forceIPv4: true }],
    ['sftp', mutePort, { username: 'agent', password: undefined, agent: agentPath }],
    // Fails before the close: its ready timeout ends it while it waits for the
    // agent.
    ['sftp', mutePort, { username: 'agent', password: undefined, agent: agentPath, connectTimeout: 500 }],
  ];
  const pending = opening.map(([protocol, port, config]) => {
    const service = createService({ protocol, port: Number(port), remotePath: '/', ...config });
    return service.getRemoteFileSystem(service.getConfig()).then(
      () => 'open',
      error => error.message
    );
  });

  // An SFTP request that is never answered.
  const mute = createService({ protocol: 'sftp', port: Number(mutePort), remotePath: '/' });
  const muteFs = await mute.getRemoteFileSystem(mute.getConfig());
  const muteList = outcome(muteFs.list('/'));
  // ssh2 sends `fstat` after the opening: its failure, then the one of `stat`,
  // fail the stream again once the connection is dropped.
  const append = outcome(muteFs.put(new PassThrough(), '/appended', { flags: 'a' }));

  // Transfers that keep their file open, as a transfer task does: ssh2 closes
  // none of their streams.
  const { remotePath } = SERVERS.sftp.config;
  const sftpFs = openFs.sftp;
  const listeners = () => sftpFs.getClient()._ending.size;
  const kept = [listeners()];
  const keptPath = `${remotePath}/kept.txt`;
  for (let i = 0; i < 3; i++) {
    const written = await sftpFs.open(keptPath, 'w');
    await sftpFs.put(Readable.from([Buffer.from('kept')]), keptPath, { fd: written, autoClose: false });
    await sftpFs.close(written);
    const read = await sftpFs.open(keptPath, 'r');
    const reader = await sftpFs.get(keptPath, { handle: read.handle, autoClose: false });
    reader.resume();
    await new Promise(resolve => reader.once('end', resolve));
    await sftpFs.close(read);
  }
  kept.push(listeners());
  print({ event: 'kept', listeners: kept });

  // An SFTP download that is not read, and an upload whose source sends
  // nothing: no request is in progress.
  const download = await sftpFs.get(`${remotePath}/listed.txt`);
  const streams = { 'sftp-get': streamOutcome(download), 'sftp-append': append };
  const uploaded = `${remotePath}/silent.txt`;
  streams['sftp-put'] = outcome(sftpFs.put(new PassThrough(), uploaded));
  // The server answers in order: the file is open once it is seen.
  await sftpFs.lstat(uploaded);

  // FTP commands that the server answers when the parent tells it.
  const ftp = {};
  const ftpStates = {};
  const command = (name, promise) => {
    ftpStates[name] = 'pending';
    ftp[name] = outcome(promise).then(result => {
      ftpStates[name] = result;
      return result;
    });
  };
  const queue = createService({ protocol: 'ftp', port: Number(stalledPort), username: 'stall-queue', remotePath: '/' });
  const queueFs = await queue.getRemoteFileSystem(queue.getConfig());
  const library = queueFs.getClient().getFsClient();
  const mkdir = path => new Promise((resolve, reject) => library.mkdir(path, error => (error ? reject(error) : resolve())));
  command('library in progress', mkdir('/first'));
  command('library queued', mkdir('/second'));
  const single = createService({ protocol: 'ftp', port: Number(stalledPort), username: 'stall-fs', remotePath: '/' });
  const singleFs = await single.getRemoteFileSystem(single.getConfig());
  command('file system', singleFs.mkdir('/created'));

  await until(() => held === 1 && heldLookups.length === 1);
  // The connection whose ready timeout ends it fails before the close.
  await pending[pending.length - 1];
  print({ event: 'opening', held, lookups: heldLookups.length });

  await new Promise(resolve => process.stdin.once('data', resolve));
  print({ event: 'close', resources: resources() });
  session.close();
  print({ event: 'closed', resources: resources() });
  session.close();
  session.close();
  heldLookups.splice(0).forEach(answer => answer());
  print({ event: 'pending', results: await Promise.all(pending) });
  print({ event: 'mute', result: await muteList });
  const results = {};
  for (const name of Object.keys(streams)) {
    results[name] = await streams[name];
  }
  print({ event: 'streams', results });
  // A request on the SFTP connection that the close dropped.
  print({ event: 'after', result: await outcome(muteFs.list('/')) });
  // The FTP connections still wait for their commands.
  print({
    event: 'ftp waiting',
    states: { ...ftpStates },
    closed: [queueFs.getClient().isClosed, singleFs.getClient().isClosed],
  });
  process.stdin.destroy();
  for (const name of Object.keys(ftp)) {
    print({ event: `ftp ${name}`, result: await ftp[name] });
  }
})().catch(error => {
  print({ event: 'error', message: error.message });
  process.exitCode = 1;
});
