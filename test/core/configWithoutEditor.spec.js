// The core resolves real config files in a plain Node.js process, without Jest,
// its mocks or VS Code: configWithoutEditor.js, in a temporary folder that is
// also the home folder of the process.

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isForbidden, ROOT } = require('../../scripts/check-core-boundary');

const SCRIPT = path.join(__dirname, 'configWithoutEditor.js');
const AGENT = '/tmp/pigeon-e2-agent.sock';

let dir;
let report;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-config-'));
  const child = spawnSync(process.execPath, [SCRIPT, dir], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, PIGEON_E2_AGENT: AGENT },
  });
  expect(child.stderr).toBe('');
  expect(child.status).toBe(0);
  report = JSON.parse(child.stdout);
}, 60000);

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const sftp = (remotePath, chain) => ({ protocol: 'sftp', chain, remotePath });
const ftp = remotePath => ({
  protocol: 'ftp',
  chain: [{ host: 'ftp.example.test', port: 21, username: 'ftp-user' }],
  remotePath,
});
const THROUGH_HOP = [
  { host: 'real.example.test', port: 2200, username: 'sshuser' },
  { host: 'target.example.test', port: 22, username: 'deploy' },
];

test('loads the core without the editor', () => {
  expect(report.loaded).toEqual(expect.arrayContaining(['src/core/config/index.ts', 'src/core/fileService.ts']));
  expect(report.loaded.filter(module => module === 'src/logger.ts' || isForbidden(module))).toEqual([]);
});

test('resolves two configs and their profiles in turn, without changing them', () => {
  expect(report.resolutions).toEqual([
    { name: 'site', profile: 'dev', identity: sftp('/var/www/dev', THROUGH_HOP), ignoresBak: true, concurrency: 4 },
    { name: 'mirror', profile: 'staging', identity: ftp('/staging'), ignoresBak: false, concurrency: 1 },
    {
      name: 'site',
      profile: 'prod',
      identity: sftp('/var/www/site', [{ host: 'prod.example.test', port: 2222, username: 'prod-user' }]),
      ignoresBak: true,
      concurrency: 4,
    },
    { name: 'mirror', profile: null, identity: ftp('/htdocs'), ignoresBak: false, concurrency: 1 },
    { name: 'site', profile: null, identity: sftp('/var/www/site', THROUGH_HOP), ignoresBak: true, concurrency: 4 },
  ]);
  expect(report.unchanged).toBe(true);
  // The service of the core gives the same result with the same ports.
  expect(report.service).toEqual({
    identity: sftp('/var/www/dev', THROUGH_HOP),
    ignoresBak: true,
    concurrency: 4,
  });
});

test('declares each access, and reads only files of the temporary folder', () => {
  const workspace = path.join(dir, 'ws');
  expect(report.siteAccesses.slice(0, 5)).toEqual([
    { kind: 'sshConfig', target: path.join(dir, 'ssh_config') },
    { kind: 'environment', target: 'PIGEON_E2_AGENT' },
    { kind: 'agent', target: AGENT },
    { kind: 'privateKey', target: path.join(workspace, 'keys', 'id_target') },
    { kind: 'ignoreFile', target: path.join(workspace, '.pigeonignore') },
  ]);
  expect(report.mirrorAccesses).toEqual([
    { kind: 'context', target: path.join(workspace, 'public') },
    { kind: 'context', target: path.join(workspace, 'public') },
  ]);
  expect(report.reads.length).toBeGreaterThan(0);
  report.reads.forEach(file => expect(file.startsWith(dir + path.sep)).toBe(true));
});

test('reads nothing after a refusal of the policy', () => {
  expect(report.refusal).toEqual({
    error: 'Refused: sshConfig',
    reads: [],
    accesses: [{ kind: 'sshConfig', target: path.join(dir, 'ssh_config') }],
  });
});

test('logs no secret', () => {
  expect(JSON.stringify(report.logs)).not.toMatch(/fake-/);
  expect(report.logs.map(([level, message]) => [level, message])).toEqual([
    ['info', 'Using profile: dev'],
    ['info', 'Using profile: prod'],
    ['info', 'Using profile: staging'],
  ]);
});
