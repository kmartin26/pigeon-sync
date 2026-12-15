// Characterization tests: they record how the extension resolves
// .vscode/sftp.json today, through the production code path
// (readConfigsFromFile, createFileService, FileService.getConfig). Some of the
// recorded behaviors are odd ("current behavior"); the tests keep them so that
// a later change of this code is a visible decision, not an accident.
//
// They run with the mock of `vscode` (__mocks__/vscode.js): they say nothing
// about whether this code can load without VS Code.

jest.mock('fs');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { vol } = require('memfs');
// `src/core` must be loaded first: the modules import each other.
require('../../src/core');
const { isConfigFile } = require('../../src/core/configFile');
const { default: app } = require('../../src/app');
const host = require('../../src/host');
const { default: logger } = require('../../src/logger');
const { readConfigsFromFile } = require('../../src/modules/config');
const { createFileService, disposeFileService } = require('../../src/modules/serviceManager');

const WORKSPACE = '/ws';
const CONFIG_FILE = `${WORKSPACE}/.vscode/sftp.json`;
const HOME = '/home/tester';
const SSH_CONFIG = `${HOME}/.ssh/config`;

const BASE = {
  host: 'server.example.test',
  username: 'user',
  remotePath: '/var/www/app',
};

// Local paths resolved by the extension use the native path module: a key path
// is resolved with path.resolve, a context with path.join and path.normalize.
const resolved = fsPath => path.resolve(fsPath);
const normalized = fsPath => path.normalize(fsPath);

const ENV_NAMES = ['PIGEON_TEST_AGENT', 'PIGEON_TEST_EMPTY', 'PIGEON_TEST_MISSING'];

let services;
let homedir;
let warn;
let savedEnv;

beforeAll(() => {
  // The extension subscribes at activation; the profile setter calls the
  // subscriber.
  app.state.subscribe(jest.fn());
});

beforeEach(() => {
  services = [];
  homedir = jest.spyOn(os, 'homedir').mockReturnValue(HOME);
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  savedEnv = ENV_NAMES.map(name => [name, process.env[name]]);
});

afterEach(() => {
  services.forEach(service => disposeFileService(service));
  vol.reset();
  app.state.profile = null;
  app.fsCache.clear();
  jest.restoreAllMocks();
  savedEnv.forEach(([name, value]) => {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  });
});

// Writes the config file (and other files), then loads it as the extension
// does when it starts.
async function load(config, files = {}) {
  vol.fromJSON({ [CONFIG_FILE]: JSON.stringify(config), ...files });
  const configs = await readConfigsFromFile(CONFIG_FILE);
  return configs.map(loaded => {
    const service = createFileService(loaded, WORKSPACE);
    services.push(service);
    return service;
  });
}

async function resolve(config, files = {}, profile) {
  const [service] = await load(config, files);
  return profile === undefined ? service.getConfig() : service.getConfig(profile);
}

function withoutIgnore(config) {
  const { ignore, ...rest } = config;
  return rest;
}

describe('C1 defaults', () => {
  test('completes a minimal SFTP config', async () => {
    const config = await resolve(BASE);

    expect(config).toMatchObject({
      protocol: 'sftp',
      host: 'server.example.test',
      port: 22,
      username: 'user',
      remotePath: '/var/www/app',
      connectTimeout: 10000,
      concurrency: 4,
      uploadOnSave: false,
      useTempFile: false,
      openSsh: false,
      downloadOnOpen: false,
      interactiveAuth: false,
      secure: false,
      remoteTimeOffsetInHours: 0,
      remoteExplorer: { order: 0 },
    });
  });

  test.each([
    // current behavior: the default `./` and a trailing slash are kept.
    [undefined, './'],
    ['./', './'],
    ['/var/www/', '/var/www/'],
    ['./a/../b', 'b'],
    ['/var//www/./app', '/var/www/app'],
  ])('normalizes the remote path %p to %p', async (remotePath, expected) => {
    const config = await resolve({ ...BASE, remotePath });

    expect(config.remotePath).toBe(expected);
  });

  test('never transfers the config file', async () => {
    const config = await resolve(BASE);

    // Without an ignore pattern, the function is isConfigFile itself.
    expect(config.ignore).toBe(isConfigFile);
    expect(config.ignore(CONFIG_FILE, 'local')).toBe(true);
    expect(config.ignore(`${WORKSPACE}/index.html`, 'local')).toBe(false);
  });

  test('gives the same result twice without changing the loaded config', async () => {
    const [service] = await load({ ...BASE, ignore: ['*.log'], hop: { host: 'next.example.test' } });
    const loaded = JSON.parse(JSON.stringify(service._config));

    const first = service.getConfig();
    const second = service.getConfig();

    expect(withoutIgnore(second)).toEqual(withoutIgnore(first));
    // With a pattern, the function is created again at each call.
    expect(second.ignore).not.toBe(first.ignore);
    expect(second.ignore(`${WORKSPACE}/debug.log`, 'local')).toBe(true);
    expect(first.ignore(`${WORKSPACE}/debug.log`, 'local')).toBe(true);
    expect(service._config).toEqual(loaded);
  });
});

describe('C2 FTP', () => {
  test('uses port 21 and one connection at a time', async () => {
    const config = await resolve({ ...BASE, protocol: 'ftp', concurrency: 8 });

    expect(config.port).toBe(21);
    expect(config.concurrency).toBe(1);
  });

  test('does not read the SSH config', async () => {
    const config = await resolve(
      { ...BASE, protocol: 'ftp', host: 'alias' },
      { [SSH_CONFIG]: 'Host alias\n  HostName real.example.test\n' }
    );

    expect(config.host).toBe('alias');
    expect(homedir).not.toHaveBeenCalled();
  });
});

describe('C3 contexts', () => {
  test('creates one service per entry, with its local folder', async () => {
    const list = await load([
      { ...BASE, context: 'public' },
      { ...BASE, context: '/srv/other' },
      // current behavior: a context can be outside the workspace folder.
      { ...BASE, context: '../outside' },
      { ...BASE, name: 'root entry' },
    ]);

    expect(list.map(service => service.baseDir)).toEqual(
      ['/ws/public', '/srv/other', '/outside', '/ws'].map(normalized)
    );
    expect(list.map(service => service.workspace)).toEqual(['/ws', '/ws', '/ws', '/ws']);
    expect(list[3].name).toBe('root entry');
    list.forEach(service => {
      expect(service.getConfig()).toMatchObject({ port: 22, concurrency: 4, protocol: 'sftp' });
    });
  });
});

describe('C4 profiles', () => {
  const WITH_PROFILES = {
    ...BASE,
    host: 'root.example.test',
    ignore: ['*.log'],
    syncOption: { delete: true, update: true },
    profiles: {
      dev: { host: 'dev.example.test', ignore: ['*.tmp'], syncOption: { skipCreate: true } },
      prod: { host: 'prod.example.test', remotePath: '/prod' },
    },
  };

  test('merges a profile over the root', async () => {
    const config = await resolve(WITH_PROFILES, {}, 'dev');

    expect(config.host).toBe('dev.example.test');
    expect(config.username).toBe('user');
    expect(config.remotePath).toBe('/var/www/app');
    // An object is replaced, not merged.
    expect(config.syncOption).toEqual({ skipCreate: true });
    expect(config.profiles).toBeUndefined();
    // The ignore patterns are concatenated.
    expect(config.ignore(`${WORKSPACE}/a.log`, 'local')).toBe(true);
    expect(config.ignore(`${WORKSPACE}/a.tmp`, 'local')).toBe(true);
  });

  test('uses the root without an active profile, profiles included', async () => {
    const config = await resolve(WITH_PROFILES);

    expect(config.host).toBe('root.example.test');
    expect(config.syncOption).toEqual({ delete: true, update: true });
    // current behavior: the profiles stay in the resolved config.
    expect(Object.keys(config.profiles)).toEqual(['dev', 'prod']);
  });

  test('uses the active profile by default', async () => {
    const [service] = await load(WITH_PROFILES);
    app.state.profile = 'prod';

    expect(service.getConfig()).toMatchObject({ host: 'prod.example.test', remotePath: '/prod' });
  });

  test('gives one config per profile', async () => {
    const [withProfiles, without] = await load([WITH_PROFILES, { ...BASE, context: 'plain' }]);

    expect(withProfiles.getAvailableProfiles()).toEqual(['dev', 'prod']);
    expect(withProfiles.getAllConfig().map(config => config.host)).toEqual(['dev.example.test', 'prod.example.test']);
    // current behavior: no profile gives no config, not the root one.
    expect(without.getAllConfig()).toEqual([]);
  });

  test('refuses an unknown profile', async () => {
    const [service] = await load(WITH_PROFILES);

    // current behavior: the message keeps its misspelling.
    expect(() => service.getConfig('nope')).toThrow(
      'Unkown Profile "nope". Please check your profile setting. ' +
        'You can set a profile by running command `SFTP: Set Profile`.'
    );
  });

  test('suggests a profile when the root is not valid without one', async () => {
    const { host: _host, ...rootWithoutHost } = WITH_PROFILES;
    const [service] = await load(rootWithoutHost);

    expect(() => service.getConfig()).toThrow(
      new Error('Config validation fail: "host" is required. You might want to set a profile first.')
    );
  });

  test('suggests a profile even when one is given explicitly', async () => {
    const [service] = await load({ ...WITH_PROFILES, profiles: { bad: { port: '22' } } });

    // current behavior: the hint depends on the active profile only.
    expect(() => service.getConfig('bad')).toThrow(
      new Error('Config validation fail: "port" must be a number. You might want to set a profile first.')
    );
  });

  test('sets the active profile from defaultProfile', async () => {
    const [service] = await load({ ...WITH_PROFILES, defaultProfile: 'prod' });

    expect(app.state.profile).toBe('prod');
    expect(service.getConfig().host).toBe('prod.example.test');
  });

  test('keeps the defaultProfile of the last entry for every entry', async () => {
    const [first, second] = await load([
      { ...WITH_PROFILES, context: 'a', defaultProfile: 'dev' },
      { ...WITH_PROFILES, context: 'b', defaultProfile: 'prod' },
      { ...BASE, context: 'c', defaultProfile: 'other', profiles: { other: { host: 'other.example.test' } } },
    ]);

    // current behavior: one active profile for the whole window.
    expect(app.state.profile).toBe('other');
    expect(() => first.getConfig()).toThrow('Unkown Profile "other"');
    expect(() => second.getConfig()).toThrow('Unkown Profile "other"');
  });
});

describe('C5 hops', () => {
  test('completes a hop given as an object without changing the loaded config', async () => {
    const [service] = await load({
      ...BASE,
      host: 'bastion.example.test',
      privateKeyPath: 'keys/root',
      hop: { host: 'target.example.test', username: 'deploy', privateKeyPath: 'keys/target' },
    });
    const config = service.getConfig();

    // The host of the root is the first connection: the bastion.
    expect(config.host).toBe('bastion.example.test');
    expect(config.privateKeyPath).toBe(resolved('/ws/keys/root'));
    // A hop key is read on the preceding host: its path is not resolved.
    expect(config.hop).toEqual({
      host: 'target.example.test',
      username: 'deploy',
      privateKeyPath: 'keys/target',
      port: 22,
    });
    expect(service._config.hop.port).toBeUndefined();
  });

  test('keeps explicit ports and resolves local keys of each hop', async () => {
    const config = await resolve({
      ...BASE,
      localPrivateKeyPath: '~/.ssh/id_root',
      hop: [
        { host: 'a.example.test', port: 2222, localPrivateKeyPath: 'keys/a' },
        { host: 'b.example.test', localPrivateKeyPath: '~/keys/b' },
      ],
    });

    expect(config.localPrivateKeyPath).toBe(resolved(`${HOME}/.ssh/id_root`));
    expect(config.hop).toEqual([
      { host: 'a.example.test', port: 2222, localPrivateKeyPath: resolved('/ws/keys/a') },
      { host: 'b.example.test', port: 22, localPrivateKeyPath: resolved(`${HOME}/keys/b`) },
    ]);
    expect(homedir).toHaveBeenCalled();
  });

  test('keeps an empty hop', async () => {
    const config = await resolve({ ...BASE, hop: {} });

    expect(config.hop).toEqual({});
  });

  test('warns when an entry has both key paths', async () => {
    const config = await resolve({ ...BASE, privateKeyPath: 'keys/remote', localPrivateKeyPath: 'keys/local' });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"privateKeyPath" and "localPrivateKeyPath"'));
    expect(config.privateKeyPath).toBe(resolved('/ws/keys/remote'));
    expect(config.localPrivateKeyPath).toBe(resolved('/ws/keys/local'));
  });
});

describe('C6 SSH config', () => {
  const SSH_CONFIG_TEXT = [
    'Host *',
    '  HostName wildcard.example.test',
    'Host *.example.test',
    '  HostName pattern.example.test',
    'host lower',
    '  HostName lower.example.test',
    'Host alias',
    '  HostName real.example.test',
    '  Port 2200',
    '  User sshuser',
    '  IdentityFile ~/.ssh/id_alias',
    '  ServerAliveInterval 30',
    '  ConnectTimeout 5',
    'Host alias',
    '  HostName second.example.test',
    'Host multi other',
    '  HostName multi.example.test',
    'Host relative',
    '  HostName relative.example.test',
    '  IdentityFile keys/id_relative',
    'Host tabs',
    '  HostName tabs.example.test  # comment',
    '  User a\tb',
    '',
  ].join('\n');

  const sshFiles = { [SSH_CONFIG]: SSH_CONFIG_TEXT };

  test('takes the values of the first exact Host section', async () => {
    const config = await resolve({ host: 'alias', remotePath: '/r' }, sshFiles);

    expect(config).toMatchObject({
      host: 'real.example.test',
      port: 2200,
      username: 'sshuser',
      privateKeyPath: resolved(`${HOME}/.ssh/id_alias`),
      // current behavior: kept as strings, under these names.
      keepalive: '30',
      connTimeout: '5',
    });
  });

  test('keeps the values of sftp.json, except the host name', async () => {
    const config = await resolve(
      { host: 'alias', port: 22, username: 'mine', privateKeyPath: 'keys/mine', remotePath: '/r' },
      sshFiles
    );

    expect(config).toMatchObject({
      host: 'real.example.test',
      port: 22,
      username: 'mine',
      privateKeyPath: resolved('/ws/keys/mine'),
    });
  });

  test('resolves a relative IdentityFile from the workspace folder', async () => {
    const config = await resolve({ ...BASE, host: 'relative' }, sshFiles);

    expect(config.privateKeyPath).toBe(resolved('/ws/keys/id_relative'));
  });

  test('keeps the value as the SSH config parser gives it', async () => {
    const config = await resolve({ host: 'tabs', remotePath: '/r' }, sshFiles);

    expect(config.host).toBe('tabs.example.test');
    expect(config.username).toBe('a\tb');
  });

  test.each([
    ['a lower-case keyword', 'lower'],
    ['a section with several names', 'multi'],
    ['a wildcard section', 'unknown'],
    ['a section with a pattern', 'web.example.test'],
  ])('ignores %s', async (_, hostName) => {
    const config = await resolve({ ...BASE, host: hostName }, sshFiles);

    expect(config.host).toBe(hostName);
    expect(config.username).toBe('user');
  });

  test('does not resolve the hops', async () => {
    const config = await resolve({ ...BASE, hop: { host: 'alias' } }, sshFiles);

    expect(config.hop.host).toBe('alias');
  });

  test.each([
    ['a path under the home folder', '~/custom/ssh_config', `${HOME}/custom/ssh_config`, true],
    ['an absolute path', '/etc/pigeon/ssh_config', '/etc/pigeon/ssh_config', false],
  ])('reads sshConfigPath given as %s', async (_, sshConfigPath, file, usesHome) => {
    const config = await resolve(
      { ...BASE, host: 'alias', sshConfigPath },
      { [file]: 'Host alias\n  HostName custom.example.test\n' }
    );

    expect(config.host).toBe('custom.example.test');
    expect(warn).not.toHaveBeenCalled();
    expect(homedir.mock.calls.length > 0).toBe(usesHome);
  });

  test('reads a relative sshConfigPath as it is', async () => {
    // memfs resolves a relative path from its root, unlike Node: the test
    // checks the path that the resolution passes to fs.
    const readFileSync = jest.spyOn(fs, 'readFileSync');

    await resolve({ ...BASE, host: 'alias', sshConfigPath: 'rel/ssh_config' });

    // current behavior: relative to the folder of the process, not the workspace.
    expect(readFileSync).toHaveBeenCalledWith('rel/ssh_config', 'utf8');
  });

  test('goes on without a file that cannot be read', async () => {
    const config = await resolve({ ...BASE, host: 'alias', sshConfigPath: '/missing/ssh_config' });

    expect(config.host).toBe('alias');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ENOENT'), 'load /missing/ssh_config failed');
  });

  test('keeps the first content read', async () => {
    const [service] = await load({ ...BASE, host: 'alias' }, sshFiles);
    expect(service.getConfig().host).toBe('real.example.test');

    vol.writeFileSync(SSH_CONFIG, 'Host alias\n  HostName changed.example.test\n');

    // current behavior: the content stays in a cache until the editor saves it.
    expect(service.getConfig().host).toBe('real.example.test');
  });
});

describe('C7 remote setting', () => {
  const REMOTES = {
    box: {
      scheme: 'ftp',
      host: 'remote.example.test',
      port: '2121',
      username: 'remote-user',
      password: 'fake-remote-password',
      rootPath: '/srv',
    },
  };

  let getUserSetting;

  beforeEach(() => {
    const original = host.getUserSetting;
    // Only the setting of the remotes is replaced.
    getUserSetting = jest
      .spyOn(host, 'getUserSetting')
      .mockImplementation((section, ...rest) =>
        section === 'remotefs.remote' ? { get: name => REMOTES[name] } : original(section, ...rest)
      );
  });

  test('fills the values that sftp.json does not set', async () => {
    const config = await resolve({ remote: 'box', remotePath: '/r' });

    expect(getUserSetting).toHaveBeenCalledWith('remotefs.remote');
    expect(config).toMatchObject({
      host: 'remote.example.test',
      port: 2121,
      username: 'remote-user',
      password: 'fake-remote-password',
      // current behavior: the default protocol wins over `scheme`.
      protocol: 'sftp',
    });
    expect(config.rootPath).toBeUndefined();
    expect(config.scheme).toBeUndefined();
  });

  test('keeps the values of sftp.json', async () => {
    const config = await resolve({ remote: 'box', host: 'mine.example.test', username: 'me', remotePath: '/r' });

    expect(getUserSetting).toHaveBeenCalledWith('remotefs.remote');
    expect(config).toMatchObject({ host: 'mine.example.test', username: 'me', port: 2121 });
  });

  test('refuses an unknown remote', async () => {
    const [service] = await load({ ...BASE, remote: 'nope' });

    expect(() => service.getConfig()).toThrow(new Error('Can\'t not find remote "nope"'));
    expect(getUserSetting).toHaveBeenCalledWith('remotefs.remote');
  });
});

describe('C8 agent', () => {
  test('reads an environment variable', async () => {
    process.env.PIGEON_TEST_AGENT = '/tmp/pigeon-test-agent.sock';

    const config = await resolve({ ...BASE, agent: '$PIGEON_TEST_AGENT' });

    expect(config.agent).toBe('/tmp/pigeon-test-agent.sock');
  });

  test.each([
    ['missing', 'PIGEON_TEST_MISSING'],
    ['empty', 'PIGEON_TEST_EMPTY'],
  ])('refuses a %s environment variable', async (_, name) => {
    delete process.env.PIGEON_TEST_MISSING;
    process.env.PIGEON_TEST_EMPTY = '';
    const [service] = await load({ ...BASE, agent: `$${name}` });

    expect(() => service.getConfig()).toThrow(new Error(`Environment variable "${name}" not found`));
  });

  test('warns when an agent and a key are both given, and keeps both', async () => {
    const config = await resolve({ ...BASE, agent: '/tmp/agent.sock', privateKeyPath: 'keys/id' });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"agent" and "privateKey"'));
    expect(config.agent).toBe('/tmp/agent.sock');
    expect(config.privateKeyPath).toBe(resolved('/ws/keys/id'));
  });
});

describe('C9 ignoreFile', () => {
  test('reads it from the workspace folder, not from the context', async () => {
    const config = await resolve(
      { ...BASE, context: 'public', ignoreFile: '.pigeonignore' },
      { [`${WORKSPACE}/.pigeonignore`]: '*.bak\ncache/\n' }
    );

    expect(config.ignoreFile).toBe(resolved('/ws/.pigeonignore'));
    expect(config.ignore('/ws/public/a.bak', 'local')).toBe(true);
    expect(config.ignore('/ws/public/cache', 'local', true)).toBe(true);
    expect(config.ignore('/ws/public/a.txt', 'local')).toBe(false);
  });

  test('refuses a missing file', async () => {
    const [service] = await load({ ...BASE, ignoreFile: '.missing' });

    expect(() => service.getConfig()).toThrow(
      new Error(`File ${resolved('/ws/.missing')} not found. Check your config of "ignoreFile"`)
    );
  });
});

describe('C10 validation errors', () => {
  test.each([
    ['a missing host', { username: 'user', remotePath: '/r' }, 'Config validation fail: "host" is required.'],
    ['a port given as a string', { ...BASE, port: '22' }, 'Config validation fail: "port" must be a number.'],
    [
      'an unknown protocol',
      { ...BASE, protocol: 'scp' },
      'Config validation fail: "protocol" must be one of [sftp, ftp, local].',
    ],
  ])('refuses %s', async (_, config, message) => {
    const [service] = await load(config);

    expect(() => service.getConfig()).toThrow(new Error(message));
  });

  test('accepts an unknown option', async () => {
    const config = await resolve({ ...BASE, futureOption: { enabled: true } });

    expect(config.futureOption).toEqual({ enabled: true });
  });

  test('refuses a file that is not valid JSON, without quoting it', async () => {
    vol.fromJSON({ [CONFIG_FILE]: '{"host": "server.example.test", "password": fake-secret}' });

    const error = await readConfigsFromFile(CONFIG_FILE).catch(e => e);

    expect(error).toBeInstanceOf(SyntaxError);
    expect(error.message).toMatch(/^\/ws\/\.vscode\/sftp\.json is not valid JSON/);
    expect(error.message).not.toContain('fake-secret');
  });
});
