// Resolves real config files with the core, in a plain Node.js process: no
// Jest, no mock, no `vscode` package (editorGuard.js). Run by
// configWithoutEditor.spec.js:
//
//   node test/core/configWithoutEditor.js <empty temporary folder>
//
// It writes a workspace with a .vscode/sftp.json, an SSH config and an ignore
// file in the folder, resolves the entries for several profiles with explicit
// ports, and prints a JSON report. Every file that the resolution reads must be
// in the folder: the parent process gives it HOME and USERPROFILE.

'use strict';

const fs = require('fs');
const path = require('path');
const { installEditorGuard, loadedSources, ROOT } = require('./editorGuard');

installEditorGuard();

const dir = process.argv[2];
const workspace = path.join(dir, 'ws');
const sshConfigPath = path.join(dir, 'ssh_config');

fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
fs.writeFileSync(
  sshConfigPath,
  ['Host alias', '  HostName real.example.test', '  Port 2200', '  User sshuser', ''].join('\n')
);
fs.writeFileSync(path.join(workspace, '.pigeonignore'), '*.bak\n');
fs.writeFileSync(
  path.join(workspace, '.vscode', 'sftp.json'),
  JSON.stringify([
    {
      name: 'site',
      host: 'alias',
      remotePath: '/var/www/site',
      sshConfigPath,
      password: 'fake-root-password',
      agent: '$PIGEON_E2_AGENT',
      ignoreFile: '.pigeonignore',
      hop: [{ host: 'target.example.test', username: 'deploy', localPrivateKeyPath: 'keys/id_target' }],
      profiles: {
        dev: { remotePath: '/var/www/dev' },
        prod: { remote: 'prod-box', host: 'prod.example.test', hop: [] },
      },
    },
    {
      name: 'mirror',
      context: 'public',
      protocol: 'ftp',
      host: 'ftp.example.test',
      username: 'ftp-user',
      password: 'fake-ftp-password',
      remotePath: '/htdocs',
      profiles: { staging: { remotePath: '/staging' } },
    },
  ])
);

// The files and variables that the resolution reads, beyond the modules.
const reads = [];
const readFileSync = fs.readFileSync;
const existsSync = fs.existsSync;
let recording = false;
fs.readFileSync = function (file, ...rest) {
  if (recording) {
    reads.push(String(file));
  }
  return readFileSync.call(this, file, ...rest);
};
fs.existsSync = function (file) {
  if (recording) {
    reads.push(String(file));
  }
  return existsSync.call(this, file);
};

function createPorts(refuse) {
  const accesses = [];
  const logs = [];
  const logger = {};
  ['trace', 'debug', 'info', 'warn', 'error', 'critical'].forEach(level => {
    logger[level] = (...args) => logs.push([level, ...args]);
  });
  const cache = new Map();
  return {
    accesses,
    logs,
    logger,
    settings: {
      remote: name => (name === 'prod-box' ? { port: '2222', username: 'prod-user' } : undefined),
    },
    fileCache: {
      has: key => cache.has(key),
      get: key => cache.get(key),
      set: (key, value) => {
        cache.set(key, value);
      },
    },
    configAccess: {
      check(access) {
        accesses.push(access);
        if (refuse && refuse(access)) {
          throw new Error(`Refused: ${access.kind}`);
        }
      },
    },
    secretPrompt: () => Promise.resolve(undefined),
    connectionIndicator: { connecting() {}, connected() {} },
    activeProfile: () => null,
    session: new ConnectionSession(),
  };
}

const config = require(path.join(ROOT, 'src/core/config'));
const { default: FileService } = require(path.join(ROOT, 'src/core/fileService'));
const { ConnectionSession } = require(path.join(ROOT, 'src/core/session'));

function summary(resolved) {
  return {
    identity: config.destinationIdentity(resolved),
    ignoresBak: resolved.ignore(path.join(workspace, 'a.bak'), 'local'),
    concurrency: resolved.concurrency,
  };
}

const report = { node: process.version };

recording = true;
(async () => {
  const entries = await config.readConfigsFromFile(path.join(workspace, '.vscode', 'sftp.json'));
  const before = JSON.stringify(entries);
  const sitePorts = createPorts();
  const mirrorPorts = createPorts();
  const resolveEntry = (entry, ports, profile) =>
    config.resolveServiceConfig(
      entry,
      {
        profile,
        workspace,
        localContext: config.resolveBaseDir(entry.context, workspace, ports.configAccess),
        validator: config.validateConfig,
        suggestProfile: () => false,
      },
      ports
    );

  // Two configs and their profiles, resolved in turn.
  report.resolutions = [
    ['site', 'dev', resolveEntry(entries[0], sitePorts, 'dev')],
    ['mirror', 'staging', resolveEntry(entries[1], mirrorPorts, 'staging')],
    ['site', 'prod', resolveEntry(entries[0], sitePorts, 'prod')],
    ['mirror', null, resolveEntry(entries[1], mirrorPorts, null)],
    ['site', null, resolveEntry(entries[0], sitePorts, null)],
  ].map(([name, profile, resolved]) => ({ name, profile, ...summary(resolved) }));
  report.unchanged = JSON.stringify(entries) === before;
  report.siteAccesses = sitePorts.accesses;
  report.mirrorAccesses = mirrorPorts.accesses;
  report.logs = sitePorts.logs.concat(mirrorPorts.logs);

  // The service of the core, with the same explicit ports.
  const service = new FileService(workspace, workspace, entries[0], createPorts());
  service.setConfigValidator(config.validateConfig);
  report.service = summary(service.getConfig('dev'));
  service.dispose();

  // A policy that refuses the SSH config: nothing is read after it.
  const readsBefore = reads.length;
  const refusing = createPorts(access => access.kind === 'sshConfig');
  try {
    resolveEntry(entries[0], refusing, 'dev');
    report.refusal = { error: null };
  } catch (error) {
    report.refusal = { error: error.message, reads: reads.slice(readsBefore), accesses: refusing.accesses };
  }

  recording = false;
  report.reads = reads;
  report.loaded = loadedSources();
  process.stdout.write(JSON.stringify(report));
})().catch(error => {
  process.stdout.write(JSON.stringify({ failure: error.stack }));
  process.exitCode = 1;
});
