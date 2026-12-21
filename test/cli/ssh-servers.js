#!/usr/bin/env node
// Starts or stops the disposable SSH servers of test/integration for the
// qualification of the command line interface.
//
//   node test/cli/ssh-servers.js up <file>   starts the sftp and bastion
//                                            services and writes the file that
//                                            --ssh-servers reads
//   node test/cli/ssh-servers.js down        stops and removes the services
//
// The fingerprints and the public host keys come from the containers, not
// from the command under test. Each server also gets:
// - two client keys made at start by ssh-keygen in the container, one of them
//   encrypted with a fake passphrase, both authorized for the test account;
// - a fixed tree under /upload: a folder, a file, a link to the folder and a
//   link that leaves the account.
// The file written holds these test keys: keep it in a temporary folder.
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const { BASTION, SERVERS, SFTP_ADDRESS, compose, greets } = require('../integration/servers');

const BASTION_ADDRESS = '172.30.52.11';
const KEY_PASSPHRASE = 'it-fake-passphrase';

const inContainer = (container, command, user = 'root') =>
  execFileSync('docker', ['exec', '-u', user, container, 'sh', '-c', command]).toString();

const fingerprint = (container, type) => inContainer(container, `ssh-keygen -lf /etc/ssh/ssh_host_${type}_key.pub`).split(' ')[1];

// The public host key, as `type base64`, without its comment.
const publicHostKey = container => inContainer(container, 'cat /etc/ssh/ssh_host_ed25519_key.pub').trim().split(/\s+/).slice(0, 2).join(' ');

async function waitFor(port) {
  const deadline = Date.now() + 120000;
  while (!(await greets(port, 'SSH-'))) {
    if (Date.now() > deadline) {
      throw new Error(`No server answers on port ${port}`);
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

// Two client keys, made in the container: the private keys go to the file of
// the qualification, the public keys to the authorized keys of the account.
function clientKeys(container) {
  const script = [
    'set -e',
    'umask 077',
    'd=$(mktemp -d)',
    `ssh-keygen -q -t ed25519 -N '' -C '' -f "$d/plain"`,
    `ssh-keygen -q -t ed25519 -N '${KEY_PASSPHRASE}' -C '' -f "$d/encrypted"`,
    'mkdir -p /home/tester/.ssh',
    'cat "$d/plain.pub" "$d/encrypted.pub" > /home/tester/.ssh/authorized_keys',
    'chown -R 1001:1001 /home/tester/.ssh',
    'chmod 700 /home/tester/.ssh',
    'chmod 600 /home/tester/.ssh/authorized_keys',
    'cat "$d/plain"',
    'echo @@pigeon-next-key@@',
    'cat "$d/encrypted"',
    'rm -rf "$d"',
  ].join('\n');
  const [plain, encrypted] = inContainer(container, script).split('@@pigeon-next-key@@\n');
  return { plain, encrypted, passphrase: KEY_PASSPHRASE };
}

// The fixed tree of the account, as the account.
function makeTree(container) {
  inContainer(
    container,
    [
      'set -e',
      'cd /home/tester/upload',
      'mkdir -p site/css',
      'printf "<p>site</p>\\n" > site/index.html',
      'printf "body {}\\n" > site/css/main.css',
      'printf "a file\\n" > file.txt',
      'ln -sfn site link',
      'ln -sfn /etc outside-link',
    ].join('\n'),
    '1001'
  );
}

function describe(name, container, port, address) {
  return {
    name,
    container,
    host: '127.0.0.1', // DevSkim: ignore DS162092
    port,
    // The address of the server from the bastion.
    internal: { host: address, port: 22 },
    ed25519: fingerprint(container, 'ed25519'),
    rsa: fingerprint(container, 'rsa'),
    hostKey: publicHostKey(container),
    clientKeys: clientKeys(container),
  };
}

async function up(file) {
  compose('up', '--detach', '--force-recreate', '--renew-anon-volumes', 'sftp', 'bastion');
  await waitFor(SERVERS.sftp.port);
  await waitFor(BASTION.port);
  makeTree(SERVERS.sftp.container);
  // The first entry stays the sftp service: the cases of pigeon trust use it.
  const servers = [
    describe('sftp', SERVERS.sftp.container, SERVERS.sftp.port, SFTP_ADDRESS),
    describe('bastion', BASTION.container, BASTION.port, BASTION_ADDRESS),
  ];
  fs.writeFileSync(file, `${JSON.stringify(servers, null, 2)}\n`, { mode: 0o600 });
  console.log(`${file}: ${servers.map(server => `${server.name} ${server.host}:${server.port} ${server.ed25519}`).join(', ')}`);
}

const [command, file] = process.argv.slice(2);
if (command === 'up' && file) {
  up(file).catch(error => {
    console.error(error.message);
    process.exit(1);
  });
} else if (command === 'down') {
  compose('down', '--volumes', '--remove-orphans');
} else {
  console.error('usage: node test/cli/ssh-servers.js up <file> | down');
  process.exit(64);
}
