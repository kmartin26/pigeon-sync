#!/usr/bin/env node
// Starts or stops the disposable SSH server of test/integration for the
// qualification of the command line interface.
//
//   node test/cli/ssh-servers.js up <file>   starts the sftp service and writes
//                                            the file that --ssh-servers reads
//   node test/cli/ssh-servers.js down        stops and removes the services
//
// The fingerprints come from ssh-keygen in the container, not from the
// command under test.
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const { SERVERS, compose, greets } = require('../integration/servers');

const fingerprint = (container, type) =>
  execFileSync('docker', ['exec', container, 'ssh-keygen', '-lf', `/etc/ssh/ssh_host_${type}_key.pub`])
    .toString()
    .split(' ')[1];

async function up(file) {
  const { container, port } = SERVERS.sftp;
  compose('up', '--detach', '--force-recreate', '--renew-anon-volumes', 'sftp');
  const deadline = Date.now() + 120000;
  while (!(await greets(port, 'SSH-'))) {
    if (Date.now() > deadline) {
      throw new Error(`No server answers on port ${port}`);
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const servers = [
    { host: '127.0.0.1', port, ed25519: fingerprint(container, 'ed25519'), rsa: fingerprint(container, 'rsa') }, // DevSkim: ignore DS162092
  ];
  fs.writeFileSync(file, `${JSON.stringify(servers, null, 2)}\n`);
  console.log(`${file}: ${JSON.stringify(servers)}`);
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
