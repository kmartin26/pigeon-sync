// The disposable servers of the integration suite, shared by its setup, its
// teardown and its tests.
const { execFileSync } = require('child_process');
const net = require('net');
const path = require('path');

const composeFile = path.join(__dirname, 'docker-compose.yml');

const PASSWORD = 'it-fake-password';

const SERVERS = {
  sftp: {
    container: 'pigeon-sync-it-sftp',
    user: '1001',
    port: 52222,
    banner: 'SSH-',
    remoteDir: '/home/tester/upload/site',
    config: { protocol: 'sftp', port: 52222, remotePath: '/upload/site' },
  },
  ftp: {
    container: 'pigeon-sync-it-ftp',
    user: 'tester',
    port: 52121,
    banner: '220',
    remoteDir: '/ftp/tester/site',
    config: { protocol: 'ftp', port: 52121, remotePath: '/ftp/tester/site', passive: true },
  },
};

// The first server of a chain of two SSH connections. It is not in SERVERS:
// the transfer suites do not run against it. From the bastion, the sftp
// service is at SFTP_ADDRESS, port 22.
const BASTION = {
  container: 'pigeon-sync-it-bastion',
  port: 52223,
  banner: 'SSH-',
};
const SFTP_ADDRESS = '172.30.52.10';

function compose(...args) {
  execFileSync('docker', ['compose', '-f', composeFile, ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
}

// Resolves when the server greets a new connection.
function greets(port, banner) {
  return new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1'); // DevSkim: ignore DS162092
    let received = '';
    const done = ok => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(2000, () => done(false));
    socket.on('error', () => done(false));
    // A port that is not served yet can accept and close the connection.
    socket.on('close', () => done(false));
    socket.on('data', data => {
      received += data.toString();
      if (received.startsWith(banner)) {
        done(true);
      }
    });
  });
}

async function waitForServers(timeout = 120000) {
  const deadline = Date.now() + timeout;
  for (const { port, banner } of [...Object.values(SERVERS), BASTION]) {
    while (!(await greets(port, banner))) {
      if (Date.now() > deadline) {
        throw new Error(`No server answers on 127.0.0.1:${port}`); // DevSkim: ignore DS162092
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
}

// Runs a shell command in a server container, as the test account.
function inServer(name, command) {
  const { container, user } = SERVERS[name];
  return execFileSync('docker', ['exec', '-u', user, container, 'sh', '-c', command]).toString();
}

module.exports = { PASSWORD, SERVERS, BASTION, SFTP_ADDRESS, compose, greets, waitForServers, inServer };
