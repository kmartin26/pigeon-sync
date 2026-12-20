// The resolution of a config by the core (src/core/config), with explicit
// ports: no active profile, no setting and no cache of the extension. The
// behavior of the extension itself is recorded by configResolution.spec.js.

jest.mock('fs');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { vol } = require('memfs');
const {
  readConfigsFromFile,
  validateConfig,
  resolveServiceConfig,
  resolveBaseDir,
  destinationIdentity,
} = require('../../src/core/config');

const WORKSPACE = '/ws';
const CONFIG_FILE = `${WORKSPACE}/.vscode/sftp.json`;
const HOME = '/home/tester';
const SSH_CONFIG = '/etc/pigeon/ssh_config';

const BASE = {
  host: 'server.example.test',
  username: 'user',
  remotePath: '/var/www/app',
  sshConfigPath: SSH_CONFIG,
};

const resolved = fsPath => path.resolve(fsPath);

const ENV_NAMES = ['PIGEON_TEST_AGENT', 'PIGEON_TEST_MISSING'];

let savedEnv;

beforeEach(() => {
  jest.spyOn(os, 'homedir').mockReturnValue(HOME);
  savedEnv = ENV_NAMES.map(name => [name, process.env[name]]);
});

afterEach(() => {
  vol.reset();
  jest.restoreAllMocks();
  savedEnv.forEach(([name, value]) => {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  });
});

// Ports that record what the resolution asks for. `refuse(access)` tells which
// accesses the policy refuses.
function createPorts({ remotes = {}, refuse = () => false } = {}) {
  const cache = new Map();
  const calls = [];
  const logger = {};
  ['trace', 'debug', 'info', 'warn', 'error', 'critical'].forEach(level => {
    logger[level] = jest.fn((...args) => calls.push([level, ...args]));
  });
  const accesses = [];
  return {
    calls,
    accesses,
    cache,
    logger,
    settings: { remote: jest.fn(name => remotes[name]) },
    fileCache: {
      has: key => cache.has(key),
      get: key => cache.get(key),
      set: (key, value) => {
        cache.set(key, value);
      },
    },
    configAccess: {
      check: jest.fn(access => {
        accesses.push(access);
        if (refuse(access)) {
          throw new Error(`Refused: ${access.kind}`);
        }
      }),
    },
  };
}

// Reads the config as the extension does: defaults included.
async function load(config, files = {}) {
  vol.fromJSON({ [CONFIG_FILE]: JSON.stringify(config), ...files });
  const [loaded] = await readConfigsFromFile(CONFIG_FILE);
  return loaded;
}

function resolve(config, ports, options = {}) {
  return resolveServiceConfig(
    config,
    {
      profile: undefined,
      workspace: WORKSPACE,
      localContext: WORKSPACE,
      validator: validateConfig,
      suggestProfile: () => false,
      ...options,
    },
    ports
  );
}

describe('explicit profile', () => {
  const WITH_PROFILES = {
    ...BASE,
    host: 'root.example.test',
    profiles: {
      dev: { host: 'dev.example.test' },
      prod: { host: 'prod.example.test', remotePath: '/prod' },
    },
  };

  test('uses the root entry without a profile, whatever the extension has chosen', async () => {
    const { default: app } = require('../../src/app');
    app.state.subscribe(jest.fn());
    app.state.profile = 'prod';
    try {
      const config = await load(WITH_PROFILES);

      expect(resolve(config, createPorts()).host).toBe('root.example.test');
      expect(resolve(config, createPorts(), { profile: 'dev' }).host).toBe('dev.example.test');
    } finally {
      app.state.profile = null;
    }
  });

  test('resolves several configs and profiles in any order, each with its own ports', async () => {
    const first = await load({ ...WITH_PROFILES, remote: 'box' });
    const second = await load({
      ...BASE,
      host: 'alias',
      sshConfigPath: '/other/ssh_config',
      profiles: { only: { remotePath: '/only' } },
    }, {
      [SSH_CONFIG]: 'Host alias\n  HostName first.example.test\n',
      '/other/ssh_config': 'Host alias\n  HostName second.example.test\n',
    });
    const firstCopy = JSON.parse(JSON.stringify(first));
    const secondCopy = JSON.parse(JSON.stringify(second));
    const firstPorts = createPorts({ remotes: { box: { port: '2201' } } });
    const secondPorts = createPorts({ remotes: { box: { port: '2202' } } });

    const results = [
      resolve(first, firstPorts, { profile: 'dev' }),
      resolve(second, secondPorts, { profile: 'only' }),
      resolve(first, firstPorts, { profile: 'prod' }),
      resolve(second, secondPorts),
      resolve(first, firstPorts),
    ].map(config => [config.host, config.port, config.remotePath]);

    expect(results).toEqual([
      ['dev.example.test', 2201, '/var/www/app'],
      ['second.example.test', 22, '/only'],
      ['prod.example.test', 2201, '/prod'],
      ['second.example.test', 22, '/var/www/app'],
      ['root.example.test', 2201, '/var/www/app'],
    ]);
    expect(first).toEqual(firstCopy);
    expect(second).toEqual(secondCopy);
    expect(secondPorts.settings.remote).not.toHaveBeenCalled();
  });

  test('suggests a profile only when the option asks for it', async () => {
    const { host: _host, ...rootWithoutHost } = WITH_PROFILES;
    const config = await load(rootWithoutHost);

    expect(() => resolve(config, createPorts())).toThrow(
      new Error('Config validation fail: "host" is required.')
    );
    expect(() => resolve(config, createPorts(), { suggestProfile: () => true })).toThrow(
      new Error('Config validation fail: "host" is required. You might want to set a profile first.')
    );
  });

  test('reads the active profile only for a validation error', async () => {
    const suggestProfile = jest.fn(() => true);
    resolve(await load(WITH_PROFILES), createPorts(), { profile: 'dev', suggestProfile });

    expect(suggestProfile).not.toHaveBeenCalled();
  });

  test('does not validate without a validator', async () => {
    const config = await load({ username: 'user' });

    expect(resolve(config, createPorts(), { validator: undefined }).host).toBeUndefined();
  });
});

describe('file cache', () => {
  test('reads a file once, until the program removes it from the cache', async () => {
    const config = await load({ ...BASE, host: 'alias', ignoreFile: '.ignore' }, {
      [SSH_CONFIG]: 'Host alias\n  HostName first.example.test\n',
      [`${WORKSPACE}/.ignore`]: '*.bak\n',
    });
    const ports = createPorts();
    const readFileSync = jest.spyOn(fs, 'readFileSync');

    expect(resolve(config, ports).host).toBe('first.example.test');
    expect(resolve(config, ports).ignore(`${WORKSPACE}/a.bak`, 'local')).toBe(true);
    expect(readFileSync.mock.calls.map(([file]) => file)).toEqual([SSH_CONFIG, resolved('/ws/.ignore')]);

    vol.writeFileSync(SSH_CONFIG, 'Host alias\n  HostName second.example.test\n');
    vol.writeFileSync(`${WORKSPACE}/.ignore`, '*.tmp\n');
    const cached = resolve(config, ports);
    expect(cached.host).toBe('first.example.test');
    expect(cached.ignore(`${WORKSPACE}/a.tmp`, 'local')).toBe(false);

    ports.cache.delete(SSH_CONFIG);
    ports.cache.delete(resolved('/ws/.ignore'));
    const reread = resolve(config, ports);
    expect(reread.host).toBe('second.example.test');
    expect(reread.ignore(`${WORKSPACE}/a.tmp`, 'local')).toBe(true);
    expect(readFileSync).toHaveBeenCalledTimes(4);
  });

  test('keeps a failed read of the SSH config as an empty content', async () => {
    const config = await load({ ...BASE, host: 'alias' });
    const ports = createPorts();
    const readFileSync = jest.spyOn(fs, 'readFileSync');

    expect(resolve(config, ports).host).toBe('alias');
    expect(ports.cache.get(SSH_CONFIG)).toBe('');

    vol.mkdirSync(path.dirname(SSH_CONFIG), { recursive: true });
    vol.writeFileSync(SSH_CONFIG, 'Host alias\n  HostName late.example.test\n');
    expect(resolve(config, ports).host).toBe('alias');
    expect(readFileSync).toHaveBeenCalledTimes(1);
    expect(ports.logger.warn).toHaveBeenCalledTimes(1);
  });

  test('does not keep a missing ignore file', async () => {
    const config = await load({ ...BASE, ignoreFile: '.ignore' });
    const ports = createPorts();

    expect(() => resolve(config, ports)).toThrow(
      `File ${resolved('/ws/.ignore')} not found. Check your config of "ignoreFile"`
    );
    expect(ports.cache.has(resolved('/ws/.ignore'))).toBe(false);

    vol.writeFileSync(`${WORKSPACE}/.ignore`, '*.bak\n');
    expect(resolve(config, ports).ignore(`${WORKSPACE}/a.bak`, 'local')).toBe(true);
  });

  test('gives each cache its own contents', async () => {
    const config = await load({ ...BASE, host: 'alias' }, {
      [SSH_CONFIG]: 'Host alias\n  HostName first.example.test\n',
    });
    const first = createPorts();

    expect(resolve(config, first).host).toBe('first.example.test');
    vol.writeFileSync(SSH_CONFIG, 'Host alias\n  HostName second.example.test\n');

    expect(resolve(config, createPorts()).host).toBe('second.example.test');
    expect(resolve(config, first).host).toBe('first.example.test');
  });
});

describe('access policy', () => {
  const REMOTES = { box: { username: 'remote-user', password: 'fake-remote-password' } };

  const FULL = {
    remote: 'box',
    host: 'bastion.example.test',
    remotePath: '/r',
    sshConfigPath: SSH_CONFIG,
    agent: '$PIGEON_TEST_AGENT',
    privateKeyPath: 'keys/root',
    ignoreFile: '.ignore',
    hop: [
      { host: 'a.example.test', agent: '$RAW_HOP_AGENT', localPrivateKeyPath: 'keys/a', privateKeyPath: 'unused' },
      { host: 'b.example.test', privateKeyPath: '/home/deploy/.ssh/id_b' },
      { host: 'c.example.test', privateKey: 'fake-inline-key', privateKeyPath: '/never/read' },
    ],
  };

  const FILES = { [SSH_CONFIG]: '', [`${WORKSPACE}/.ignore`]: '*.bak\n' };

  test('is asked before each access, in the order of the resolution', async () => {
    process.env.PIGEON_TEST_AGENT = '/tmp/pigeon-test-agent.sock';
    const config = await load(FULL, FILES);
    const ports = createPorts({ remotes: REMOTES });

    resolve(config, ports);

    expect(ports.accesses).toEqual([
      { kind: 'remoteSetting', target: 'box' },
      { kind: 'sshConfig', target: SSH_CONFIG },
      { kind: 'environment', target: 'PIGEON_TEST_AGENT' },
      { kind: 'agent', target: '/tmp/pigeon-test-agent.sock' },
      { kind: 'privateKey', target: resolved('/ws/keys/root') },
      // A hop agent is used as it is written.
      { kind: 'agent', target: '$RAW_HOP_AGENT' },
      { kind: 'privateKey', target: resolved('/ws/keys/a') },
      { kind: 'privateKey', target: '/home/deploy/.ssh/id_b', onPrecedingHop: true },
      // Read on this machine when the key read on the preceding hop is empty.
      { kind: 'privateKey', target: '/home/deploy/.ssh/id_b' },
      { kind: 'ignoreFile', target: resolved('/ws/.ignore') },
    ]);
  });

  test('declares the hops of an intermediate hop, not those of the last one', async () => {
    const ports = createPorts();
    resolve(await load({
      ...BASE,
      hop: [
        {
          host: 'a.example.test',
          privateKeyPath: '/remote/a',
          hop: [{ host: 'n.example.test', agent: '/tmp/n-agent.sock', privateKeyPath: '/remote/n' }, { host: 'm.example.test', localPrivateKeyPath: 'keys/m' }],
        },
        { host: 'b.example.test', privateKeyPath: '/remote/b', hop: { host: 'x.example.test', agent: '/tmp/x-agent.sock', localPrivateKeyPath: 'keys/x' } },
      ],
    }), ports);

    expect(ports.accesses.slice(1)).toEqual([
      { kind: 'privateKey', target: '/remote/a', onPrecedingHop: true },
      { kind: 'privateKey', target: '/remote/a' },
      { kind: 'agent', target: '/tmp/n-agent.sock' },
      { kind: 'privateKey', target: '/remote/n', onPrecedingHop: true },
      { kind: 'privateKey', target: '/remote/n' },
      { kind: 'privateKey', target: 'keys/m' },
      { kind: 'privateKey', target: '/remote/b', onPrecedingHop: true },
    ]);
  });

  test('declares the default SSH config, and a relative one as it is read', async () => {
    const { sshConfigPath: _ignored, ...withoutPath } = BASE;
    const ports = createPorts();
    resolve(await load(withoutPath), ports);
    resolve(await load({ ...BASE, sshConfigPath: 'rel/ssh_config' }), ports);

    expect(ports.accesses).toEqual([
      { kind: 'sshConfig', target: `${HOME}/.ssh/config` },
      { kind: 'sshConfig', target: 'rel/ssh_config' },
    ]);
  });

  test('declares a key with an agent, and nothing for FTP', async () => {
    const ports = createPorts();
    resolve(await load({ ...BASE, agent: '/tmp/agent.sock', privateKeyPath: 'keys/id' }), ports);
    expect(ports.accesses.slice(1)).toEqual([
      { kind: 'agent', target: '/tmp/agent.sock' },
      { kind: 'privateKey', target: resolved('/ws/keys/id') },
    ]);

    const ftpPorts = createPorts();
    resolve(await load({ ...BASE, protocol: 'ftp', agent: '/tmp/agent.sock', privateKeyPath: 'keys/id', hop: { host: 'h' } }), ftpPorts);
    expect(ftpPorts.accesses).toEqual([]);
  });

  test.each([
    ['remoteSetting', null, ports => expect(ports.settings.remote).not.toHaveBeenCalled()],
    ['sshConfig', SSH_CONFIG],
    ['ignoreFile', resolved('/ws/.ignore')],
  ])('reads nothing after a refused %s access', async (kind, file, more = () => undefined) => {
    process.env.PIGEON_TEST_AGENT = '/tmp/pigeon-test-agent.sock';
    const config = await load(FULL, FILES);
    const ports = createPorts({ remotes: REMOTES, refuse: access => access.kind === kind });
    const readFileSync = jest.spyOn(fs, 'readFileSync');
    const existsSync = jest.spyOn(fs, 'existsSync');

    expect(() => resolve(config, ports)).toThrow(new Error(`Refused: ${kind}`));
    const touched = [...readFileSync.mock.calls, ...existsSync.mock.calls].map(([target]) => target);
    expect(touched).not.toContain(file);
    if (kind !== 'ignoreFile') {
      expect(touched).not.toContain(resolved('/ws/.ignore'));
    }
    more(ports);
    expect(ports.accesses[ports.accesses.length - 1].kind).toBe(kind);
  });

  test('refuses a variable, an agent or a key before the validation', async () => {
    process.env.PIGEON_TEST_AGENT = '/tmp/pigeon-test-agent.sock';
    // Not valid: the port is a string.
    const config = await load({ ...FULL, port: '22' }, FILES);

    ['environment', 'agent', 'privateKey'].forEach(kind => {
      const ports = createPorts({ remotes: REMOTES, refuse: access => access.kind === kind });
      expect(() => resolve(config, ports)).toThrow(new Error(`Refused: ${kind}`));
    });
    expect(() => resolve(config, createPorts({ remotes: REMOTES }))).toThrow('"port" must be a number');
  });

  test('checks a context with its folder', () => {
    const ports = createPorts({ refuse: access => access.target === path.normalize('/srv/other') });

    expect(resolveBaseDir(undefined, WORKSPACE, ports.configAccess)).toBe(path.normalize(WORKSPACE));
    expect(resolveBaseDir('public', WORKSPACE, ports.configAccess)).toBe(path.normalize('/ws/public'));
    expect(() => resolveBaseDir('/srv/other', WORKSPACE, ports.configAccess)).toThrow('Refused: context');
    expect(ports.accesses).toEqual([
      { kind: 'context', target: path.normalize('/ws/public') },
      { kind: 'context', target: path.normalize('/srv/other') },
    ]);
  });
});

describe('destination identity', () => {
  test('describes a direct SFTP connection', async () => {
    const config = resolve(await load(BASE), createPorts());

    expect(destinationIdentity(config)).toEqual({
      protocol: 'sftp',
      chain: [{ host: 'server.example.test', port: 22, username: 'user' }],
      remotePath: '/var/www/app',
    });
  });

  test('follows the connections of the hops, as the SSH client does', async () => {
    const asObject = resolve(await load({ ...BASE, host: 'alias', hop: { host: 'target.example.test', username: 'deploy' } }), createPorts());
    const asList = resolve(await load({
      ...BASE,
      port: 2200,
      hop: [{ host: 'a.example.test', port: '2222' }, {}, { host: 'c.example.test', username: 'c-user', port: 2022 }],
    }), createPorts());

    expect(destinationIdentity(asObject).chain).toEqual([
      { host: 'alias', port: 22, username: 'user' },
      { host: 'target.example.test', port: 22, username: 'deploy' },
    ]);
    expect(destinationIdentity(asList).chain).toEqual([
      { host: 'server.example.test', port: 2200, username: 'user' },
      // A port written as a string of digits is the same port.
      { host: 'a.example.test', port: 2222, username: null },
      // ssh2 connects to localhost without a host.
      { host: 'localhost', port: 22, username: null },
      { host: 'c.example.test', port: 2022, username: 'c-user' },
    ]);
  });

  test('gives the same identity to the forms of a port, and refuses the ambiguous ones', async () => {
    const identity = async raw => destinationIdentity(resolve(await load({ ...BASE, ...raw }), createPorts()));
    const hop = port => ({ hop: { host: 'target.example.test', username: 'deploy', port } });

    expect(await identity(hop('2222'))).toEqual(await identity(hop(2222)));
    expect((await identity(hop('02222'))).chain[1].port).toBe(2222);
    expect((await identity(hop(65535))).chain[1].port).toBe(65535);
    // A hop of the middle of a chain is opened from this machine: 0 is 22 there,
    // as in ssh2.
    expect((await identity({ hop: [{ host: 'a.example.test', port: 0 }, {}] })).chain[1].port).toBe(22);
    // The root entry: the number 0 is the default port, as for ssh2.
    expect((await identity({ port: 0 })).chain[0].port).toBe(22);

    // A forwarded hop sends its port as it is; strings that the clients would
    // convert in their own ways are refused.
    for (const value of [0, '0', -1, 65536, 22.5, '', ' 2222', '2222 ', '0x8AE', '1e3', '2222.0', '+22', '123456', NaN]) {
      await expect(identity(hop(value))).rejects.toThrow(new Error('Connection 2 of the config has an invalid "port".'));
    }
    const middle = port => ({ hop: [{ host: 'a.example.test', port }, {}] });
    expect((await identity(middle('2022'))).chain[1].port).toBe(2022);
    for (const value of ['', 'abc', -22, 70000]) {
      await expect(identity(middle(value))).rejects.toThrow(new Error('Connection 2 of the config has an invalid "port".'));
    }
  });

  test('names the server that ssh2 reaches', async () => {
    const identity = async hostname => destinationIdentity(resolve(await load({ ...BASE, hostname }), createPorts()));

    expect((await identity('first.example.test')).chain).toEqual([{ host: 'first.example.test', port: 22, username: 'user' }]);
    expect((await identity('second.example.test')).chain).toEqual([{ host: 'second.example.test', port: 22, username: 'user' }]);
    expect((await identity('')).chain).toEqual([{ host: 'server.example.test', port: 22, username: 'user' }]);
  });

  test('resolves a config with a null hop in the hops of a hop', async () => {
    const hop = [{ host: 'a.example.test', hop: [null, {}] }, { host: 'b.example.test', hop: [null] }, {}];
    const config = resolve(await load({ ...BASE, hop }), createPorts());

    // As before: only the hops of the first level are completed.
    expect(config.hop).toEqual([
      { host: 'a.example.test', port: 22, hop: [null, {}] },
      { host: 'b.example.test', port: 22, hop: [null] },
      {},
    ]);
    expect(destinationIdentity(config).chain.map(c => c.host)).toEqual([
      'server.example.test',
      'a.example.test',
      // Opened from this machine, without a host.
      'localhost',
      // Through a forwarded socket, to the missing host.
      null,
      'b.example.test',
      null,
      null,
    ]);
  });

  test('names the user of a hop given by "user", as ssh2 does', async () => {
    const chain = async hop => destinationIdentity(resolve(await load({ ...BASE, hop }), createPorts())).chain;

    expect((await chain({ host: 'target.example.test', user: 'deploy' }))[1].username).toBe('deploy');
    expect((await chain({ host: 'target.example.test', user: 'ops' }))[1].username).toBe('ops');
    expect((await chain([{ host: 'a.example.test', user: 'ops' }, {}]))[1].username).toBe('ops');
    expect((await chain({ host: 'target.example.test', username: 'deploy', user: 'ops' }))[1].username).toBe('deploy');
  });

  test('reads the own properties of an SFTP config only, as the connection does', async () => {
    // resolveServiceConfig gives a config without a prototype of its own; the
    // identity does not depend on it.
    const config = Object.assign(Object.create({ hostname: 'other.example.test', agent: '/tmp/other.sock' }), resolve(await load(BASE), createPorts()));

    expect(destinationIdentity(config).chain).toEqual([{ host: 'server.example.test', port: 22, username: 'user' }]);
  });

  test('follows hops nested at any depth, and long lists of hops', async () => {
    const DEPTH = 5000;
    // Written as text: JSON.stringify would run out of stack in the test.
    let deepest = '{"host":"deepest.example.test"}';
    for (let level = 1; level < DEPTH; level++) {
      deepest = `{"host":"h.example.test","hop":[${deepest},{}]}`;
    }
    const text = JSON.stringify(BASE).replace(/}$/, `,"hop":[${deepest},{}]}`);
    vol.fromJSON({ [CONFIG_FILE]: text });
    const [loaded] = await readConfigsFromFile(CONFIG_FILE);
    const ports = createPorts();
    const deep = resolve(loaded, ports);
    // The root entry and the last entry, then for each level its entry and its
    // last entry, and the deepest entry alone.
    expect(destinationIdentity(deep).chain).toHaveLength(2 * DEPTH + 1);
    expect(ports.accesses.slice(1)).toEqual([]);

    const LENGTH = 150001;
    const long = resolve(await load({ ...BASE, hop: [{ host: 'm.example.test', hop: new Array(LENGTH).fill({}) }, {}] }), createPorts());
    expect(destinationIdentity(long).chain).toHaveLength(LENGTH + 3);
  });

  test('applies the SSH config to the first connection only', async () => {
    const config = resolve(
      await load({ ...BASE, host: 'alias', username: undefined, hop: { host: 'alias' } }, {
        [SSH_CONFIG]: 'Host alias\n  HostName real.example.test\n  Port 2200\n  User sshuser\n',
      }),
      createPorts()
    );

    expect(destinationIdentity(config).chain).toEqual([
      { host: 'real.example.test', port: 2200, username: 'sshuser' },
      { host: 'alias', port: 22, username: null },
    ]);
  });

  test('ignores the hops for FTP, and has no connection for the local protocol', async () => {
    const ftp = resolve(await load({ ...BASE, protocol: 'ftp', hop: { host: 'h.example.test' } }), createPorts());
    const local = resolve(await load({ ...BASE, protocol: 'local', remotePath: '/srv/mirror' }), createPorts());

    expect(destinationIdentity(ftp)).toEqual({
      protocol: 'ftp',
      chain: [{ host: 'server.example.test', port: 21, username: 'user' }],
      remotePath: '/var/www/app',
    });
    expect(destinationIdentity(local)).toEqual({ protocol: 'local', chain: [], remotePath: '/srv/mirror' });
    // The port 0 is valid in the config; the ftp package then uses 21.
    const ftpZero = resolve(await load({ ...BASE, protocol: 'ftp', port: 0 }), createPorts());
    expect(destinationIdentity(ftpZero).chain).toEqual([{ host: 'server.example.test', port: 21, username: 'user' }]);
  });

  test('refuses a host, a port or a user name of another type, without quoting it', async () => {
    const cases = [
      [{ hop: [{ host: 'h.example.test', username: { password: 'fake-secret' } }] }, 'Connection 2 of the config has an invalid "username".'],
      [{ hop: [{ host: { key: 'fake-secret' } }] }, 'Connection 2 of the config has an invalid "host".'],
      [{ hostname: { key: 'fake-secret' } }, 'Connection 1 of the config has an invalid "hostname".'],
      // ssh2 would ignore these values, as it ignores an empty hostname.
      [{ hostname: null }, 'Connection 1 of the config has an invalid "hostname".'],
      [{ hostname: false }, 'Connection 1 of the config has an invalid "hostname".'],
      [{ hostname: 0 }, 'Connection 1 of the config has an invalid "hostname".'],
      [{ hop: [{ host: null }, {}] }, 'Connection 2 of the config has an invalid "host".'],
      [{ hop: [{ host: 'a.example.test', port: false }, {}] }, 'Connection 2 of the config has an invalid "port".'],
      [{ hop: { host: 'h.example.test', user: { password: 'fake-secret' } } }, 'Connection 2 of the config has an invalid "user".'],
      [{ hop: { host: 'h.example.test', port: null } }, 'Connection 2 of the config has an invalid "port".'],
      [{ hop: [{ host: 'a.example.test', hop: [{ host: 'n.example.test', port: ['fake-secret'] }, {}] }, {}] }, 'Connection 3 of the config has an invalid "port".'],
    ];

    for (const [raw, message] of cases) {
      const config = resolve(await load({ ...BASE, ...raw }), createPorts());
      expect(() => destinationIdentity(config)).toThrow(new Error(message));
    }
  });

  test('names no credential and no key, with stable keys', async () => {
    process.env.PIGEON_TEST_AGENT = '/tmp/fake-agent.sock';
    const ports = createPorts({ remotes: { box: { password: 'fake-remote-password' } } });
    const config = resolve(await load({
      ...BASE,
      remote: 'box',
      password: 'fake-password',
      passphrase: 'fake-passphrase',
      privateKeyPath: '/keys/fake-key-path',
      agent: '$PIGEON_TEST_AGENT',
      interactiveAuth: ['fake-answer'],
      secureOptions: { key: 'fake-tls-key' },
      hop: [{ host: 'h.example.test', password: 'fake-hop-password', privateKey: 'fake-hop-key', localPrivateKeyPath: '/keys/fake-local' }],
    }), ports);

    const identity = destinationIdentity(config);

    expect(JSON.stringify(identity)).not.toMatch(/fake/);
    expect(Object.keys(identity)).toEqual(['protocol', 'chain', 'remotePath']);
    identity.chain.forEach(endpoint => expect(Object.keys(endpoint)).toEqual(['host', 'port', 'username']));
    // No new log line, and none with a secret.
    expect(JSON.stringify(ports.calls)).not.toMatch(/fake-(?!agent)/);
  });
});

describe('errors', () => {
  test('keep the messages of the extension and quote no secret', async () => {
    const secret = { password: 'fake-secret', passphrase: 'fake-secret' };
    const cases = [
      [{ ...BASE, ...secret, profiles: { dev: {} } }, { profile: 'nope' }, 'Unkown Profile "nope". Please check your profile setting. You can set a profile by running command `SFTP: Set Profile`.'],
      [{ ...BASE, ...secret, port: '22' }, {}, 'Config validation fail: "port" must be a number.'],
      [{ ...BASE, ...secret, remote: 'nope' }, {}, 'Can\'t not find remote "nope"'],
      [{ ...BASE, ...secret, agent: '$PIGEON_TEST_MISSING' }, {}, 'Environment variable "PIGEON_TEST_MISSING" not found'],
    ];
    delete process.env.PIGEON_TEST_MISSING;

    for (const [raw, options, message] of cases) {
      const ports = createPorts();
      const config = await load(raw);
      const error = (() => {
        try {
          resolve(config, ports, options);
        } catch (e) {
          return e;
        }
      })();
      expect(error).toEqual(new Error(message));
      expect(error.message).not.toContain('fake-secret');
      expect(JSON.stringify(ports.calls)).not.toContain('fake-secret');
    }
  });
});
