#!/usr/bin/env node
// Packs the command line interface with npm pack, from a staging folder outside
// the repository, then checks the archive.
//
//   node scripts/pack-cli.js [--out <folder>] [--install-check [--ssh-servers <file>]]
//
// Needs dist/cli.js, built by
// `npx webpack --mode production --config webpack.cli.config.js`. The archive
// goes to --out, or to a temporary folder. --install-check installs the archive
// in a new temporary folder, offline and without scripts, and runs the
// qualification of the command on the installed binary, with the disposable SSH
// servers of --ssh-servers when given (see test/cli/ssh-servers.js). Nothing is
// published and nothing outside the temporary folders and --out is written.
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BUNDLE = path.join(ROOT, 'dist', 'cli.js');
const LICENSES = path.join(ROOT, 'dist', 'THIRD_PARTY_LICENSES');
const MANIFEST = path.join(ROOT, 'cli', 'package.json');

// The exact content of the archive.
const EXPECTED_FILES = [
  'package/LICENSE',
  'package/README.md',
  'package/THIRD_PARTY_LICENSES',
  'package/dist/cli.js',
  'package/package.json',
];

// Text that must not appear in any file of the archive.
const FORBIDDEN = [
  [/sourceMappingURL/, 'a source map reference'],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----\s*[A-Za-z0-9+/=]{16}/, 'a private key'],
  [/require\(\s*["'](?:vscode|ssh2|cpu-features|ftp)["']\s*\)/, 'a require of vscode, ssh2, cpu-features or ftp'],
  [/\.node["']\s*\)/, 'a native module'],
  [/\/Users\/|\/home\/[a-z]/, 'a path of a home folder'],
];

function fail(message) {
  console.error(`pack-cli: ${message}`);
  process.exit(1);
}

function options() {
  const args = process.argv.slice(2);
  const result = { out: undefined, installCheck: false, sshServers: undefined };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out' && args[i + 1]) {
      result.out = path.resolve(args[(i += 1)]);
    } else if (args[i] === '--install-check') {
      result.installCheck = true;
    } else if (args[i] === '--ssh-servers' && args[i + 1]) {
      result.sshServers = path.resolve(args[(i += 1)]);
    } else {
      fail(`unknown argument ${args[i]}`);
    }
  }
  return result;
}

function temporary(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// An npm with no user or global configuration, and its own cache.
function npm(args, cwd, work) {
  const user = path.join(work, 'npmrc-user');
  const global = path.join(work, 'npmrc-global');
  fs.writeFileSync(user, '');
  fs.writeFileSync(global, '');
  const child = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      npm_config_userconfig: user,
      npm_config_globalconfig: global,
      npm_config_cache: path.join(work, 'cache'),
      npm_config_update_notifier: 'false',
    },
  });
  if (child.status !== 0) {
    fail(`npm ${args[0]} failed:\n${child.stderr}`);
  }
  return child.stdout;
}

// The files of a .tgz archive: name, mode, content. Reads the ustar headers.
function readArchive(file) {
  const data = zlib.gunzipSync(fs.readFileSync(file));
  const entries = [];
  let offset = 0;
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) {
      break;
    }
    const field = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const prefix = field(345, 155);
    const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const mode = parseInt(field(100, 8).trim() || '0', 8);
    const type = field(156, 1) || '0';
    offset += 512;
    entries.push({ name, mode, type, content: data.subarray(offset, offset + size) });
    offset += Math.ceil(size / 512) * 512;
  }
  return entries;
}

function checkArchive(file) {
  const entries = readArchive(file);
  const names = entries.map(entry => entry.name).sort();
  assert.deepStrictEqual(names, EXPECTED_FILES, `the archive holds ${names.join(', ')}`);
  entries.forEach(entry => {
    assert.strictEqual(entry.type, '0', `${entry.name} is not a regular file`);
    const text = entry.content.toString('utf8');
    FORBIDDEN.forEach(([pattern, what]) => {
      assert.ok(!pattern.test(text), `${entry.name} holds ${what}`);
    });
  });
  const byName = name => entries.find(entry => entry.name === name);
  const manifest = JSON.parse(byName('package/package.json').content.toString('utf8'));
  const source = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  assert.strictEqual(manifest.name, source.name);
  assert.strictEqual(manifest.version, source.version);
  assert.deepStrictEqual(manifest.bin, { pigeon: 'dist/cli.js' });
  assert.deepStrictEqual(manifest.engines, { node: '>=22' });
  ['dependencies', 'optionalDependencies', 'peerDependencies', 'scripts'].forEach(key => {
    assert.ok(!(key in manifest), `the manifest has ${key}`);
  });
  const bundle = byName('package/dist/cli.js');
  assert.ok(bundle.content.toString('utf8').startsWith('#!/usr/bin/env node\n'), 'dist/cli.js has no shebang');
  assert.ok((bundle.mode & 0o111) !== 0, 'dist/cli.js is not executable');
  return entries;
}

function installCheck(archive, version, sshServers) {
  const work = temporary('pigeon-cli-install-');
  const prefix = path.join(work, 'prefix');
  fs.mkdirSync(prefix);
  fs.writeFileSync(path.join(prefix, 'package.json'), '{"private":true}\n');
  npm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', archive], prefix, work);
  const installed = fs.readdirSync(path.join(prefix, 'node_modules')).filter(name => !name.startsWith('.'));
  assert.deepStrictEqual(installed, ['@kmartin26'], `installed: ${installed.join(', ')}`);
  const bin = path.join(prefix, 'node_modules', '.bin', 'pigeon');
  const version_ = spawnSync(bin, ['--version'], { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: work } });
  assert.strictEqual(version_.status, 0, `the installed pigeon failed: ${version_.stderr}`);
  assert.strictEqual(version_.stdout, `${version}\n`);
  console.log(`installed in ${prefix}`);
  const servers = sshServers ? ['--ssh-servers', sshServers] : [];
  const failed = [
    ['qualification.js', '--direct'],
    ['mcp-qualification.js'],
  ].filter(([script, ...extra]) => {
    const argv = [path.join(ROOT, 'test', 'cli', script), '--bin', bin, ...extra, ...servers];
    return spawnSync(process.execPath, argv, { cwd: work, stdio: 'inherit' }).status !== 0;
  });
  fs.rmSync(work, { recursive: true, force: true });
  if (failed.length > 0) {
    fail('the qualification of the installed command failed');
  }
}

function main() {
  const { out, installCheck: install, sshServers } = options();
  if (sshServers && !install) {
    fail('--ssh-servers needs --install-check');
  }
  if (!fs.existsSync(BUNDLE) || !fs.existsSync(LICENSES)) {
    fail('dist/cli.js or dist/THIRD_PARTY_LICENSES is missing: run npx webpack --mode production --config webpack.cli.config.js');
  }
  const work = temporary('pigeon-cli-pack-');
  const stage = path.join(work, 'package');
  fs.mkdirSync(path.join(stage, 'dist'), { recursive: true });
  fs.copyFileSync(MANIFEST, path.join(stage, 'package.json'));
  fs.copyFileSync(path.join(ROOT, 'cli', 'README.md'), path.join(stage, 'README.md'));
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(stage, 'LICENSE'));
  fs.copyFileSync(LICENSES, path.join(stage, 'THIRD_PARTY_LICENSES'));
  fs.copyFileSync(BUNDLE, path.join(stage, 'dist', 'cli.js'));
  fs.chmodSync(path.join(stage, 'dist', 'cli.js'), 0o755);

  const destination = out || path.join(work, 'out');
  fs.mkdirSync(destination, { recursive: true });
  // npm 10 gives an array, npm 12 an object by package name.
  const report = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', destination], stage, work));
  const packed = Array.isArray(report) ? report[0] : Object.values(report)[0];
  const archive = path.join(destination, packed.filename);
  const entries = checkArchive(archive);

  const bytes = fs.readFileSync(archive);
  console.log(`archive  ${archive}`);
  console.log(`size     ${bytes.length} bytes (unpacked ${packed.unpackedSize} bytes)`);
  console.log(`sha256   ${crypto.createHash('sha256').update(bytes).digest('hex')}`);
  entries
    .sort((a, b) => a.name.localeCompare(b.name))
    .forEach(entry => console.log(`  ${entry.mode.toString(8).padStart(4, '0')} ${String(entry.content.length).padStart(8)} ${entry.name}`));

  if (install) {
    installCheck(archive, packed.version, sshServers);
  }
  fs.rmSync(out ? work : stage, { recursive: true, force: true });
  if (!out) {
    fs.rmSync(work, { recursive: true, force: true });
    console.log('(archive removed: use --out to keep it)');
  }
}

main();
