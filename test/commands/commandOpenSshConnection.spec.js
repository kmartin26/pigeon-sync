const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

jest.mock('vscode', () => ({
  window: {
    createTerminal: jest.fn(),
    showQuickPick: jest.fn(),
  },
}));

jest.mock('../../src/commands/abstract/createCommand', () => ({
  checkCommand: command => command,
}));

jest.mock('../../src/modules/serviceManager', () => ({
  getAllFileService: jest.fn(() => []),
}));

jest.mock('../../src/modules/remoteExplorer', () => ({}));

jest.mock('../../src/helper', () => ({
  reportError: jest.fn(),
}));

const vscode = require('vscode');
const { getAllFileService } = require('../../src/modules/serviceManager');
const { reportError } = require('../../src/helper');

// The default value that the schema suggests, read and not copied.
const DEFAULT_TEMPLATE = require('../../schema/definitions.json').sftp.properties.sshCustomParams
  .default;

let terminal;

function loadCommand() {
  return require('../../src/commands/commandOpenSshConnection').default;
}

beforeEach(() => {
  jest.clearAllMocks();
  terminal = { sendText: jest.fn(), show: jest.fn() };
  vscode.window.createTerminal.mockReturnValue(terminal);
  getAllFileService.mockReturnValue([]);
});

function sftpConfig(extra) {
  return {
    name: 'server',
    protocol: 'sftp',
    host: 'example.com',
    port: 22,
    username: 'user',
    remotePath: '/var/www',
    ...extra,
  };
}

async function run(config, command = loadCommand()) {
  await expect(command.handleCommand({ explorerContext: { config } })).resolves.toBeUndefined();
}

async function sentLine(config, command) {
  await run(config, command);
  expect(reportError).not.toHaveBeenCalled();
  expect(terminal.sendText).toHaveBeenCalledTimes(1);
  return terminal.sendText.mock.calls[0][0];
}

describe('the command line', () => {
  test.each([
    ['a key', { privateKeyPath: '/home/me/.ssh/id_rsa' }, 'ssh -t "user@example.com" -p 22 -i "/home/me/.ssh/id_rsa"'],
    [
      'localPrivateKeyPath before privateKeyPath',
      { localPrivateKeyPath: '/home/me/local key', privateKeyPath: '/remote/key' },
      'ssh -t "user@example.com" -p 22 -i "/home/me/local key"',
    ],
    ['an agent', { agent: '/tmp/agent.sock', privateKeyPath: '/home/me/.ssh/id_rsa' }, 'ssh -t "user@example.com" -p 22'],
    ['no key', {}, 'ssh -t "user@example.com" -p 22'],
    ['no port', { port: undefined }, 'ssh -t "user@example.com"'],
    ['custom params', { sshCustomParams: '-g' }, 'ssh -t "user@example.com" -p 22 -g'],
    [
      'the default template',
      { sshCustomParams: DEFAULT_TEMPLATE },
      'ssh -t "user@example.com" -p 22 "cd "/var/www"; exec \\$SHELL -l"',
    ],
    ['an empty hop object', { hop: {} }, 'ssh -t "user@example.com" -p 22'],
    ['an empty hop list', { hop: [] }, 'ssh -t "user@example.com" -p 22'],
    ['an IPv6 address', { host: 'fe80::1' }, 'ssh -t "user@fe80::1" -p 22'],
    ['a domain user', { username: 'DOMAIN\\user' }, 'ssh -t "DOMAIN\\user@example.com" -p 22'],
  ])('with %s', async (_, extra, expected) => {
    expect(await sentLine(sftpConfig(extra))).toBe(expected);
    expect(vscode.window.createTerminal).toHaveBeenCalledWith('server');
    expect(terminal.show).toHaveBeenCalled();
  });

  test('keeps an unsafe remotePath when the custom params do not use it', async () => {
    expect(await sentLine(sftpConfig({ remotePath: '/x$(touch W)', sshCustomParams: '-g' }))).toBe(
      'ssh -t "user@example.com" -p 22 -g'
    );
  });

  test('does not check the key when an agent is used', async () => {
    expect(await sentLine(sftpConfig({ agent: '/tmp/agent.sock', privateKeyPath: '/k$(touch W)' }))).toBe(
      'ssh -t "user@example.com" -p 22'
    );
  });

  test('uses the configuration picked in the list', async () => {
    const config = sftpConfig({});
    getAllFileService.mockReturnValue([
      { getConfig: () => ({ ...config, name: 'ftp', protocol: 'ftp' }) },
      { getConfig: () => config },
    ]);
    vscode.window.showQuickPick.mockImplementation(async items => {
      expect(items).toHaveLength(1);
      return items[0];
    });
    await expect(loadCommand().handleCommand()).resolves.toBeUndefined();
    expect(terminal.sendText).toHaveBeenCalledWith('ssh -t "user@example.com" -p 22');
  });

  test('does nothing for an FTP configuration', async () => {
    await run(sftpConfig({ protocol: 'ftp', host: 'h;touch W' }));
    expect(vscode.window.createTerminal).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });

  test('reports an error of the configuration list', async () => {
    const error = new Error('Config validation fail');
    getAllFileService.mockReturnValue([
      {
        getConfig: () => {
          throw error;
        },
      },
    ]);
    await expect(loadCommand().handleCommand()).resolves.toBeUndefined();
    expect(reportError).toHaveBeenCalledWith(error);
    expect(vscode.window.createTerminal).not.toHaveBeenCalled();
  });
});

describe('a refused value', () => {
  const refused = [
    ['host', { host: 'h;touch W' }],
    ['host', { host: 'h$(touch W)' }],
    ['host', { host: 'h\ntouch W' }],
    ['host', { host: '-oProxyCommand=touch' }],
    ['host', { host: '-x.example' }],
    ['host', { host: 'h k' }],
    ['host', { host: '' }],
    ['host', { host: 1 }],
    ['username', { username: 'u;touch W' }],
    ['username', { username: '-oProxyCommand=touch' }],
    ['username', { username: '-x' }],
    // A shell removes the backslash of an unquoted %r and leaves `-x`.
    ['username', { username: '\\-x' }],
    ['username', { username: '\\x' }],
    ['username', { username: 'a b' }],
    ['username', { username: "o'brien" }],
    ['username', { username: 'a&b' }],
    ['username', { username: 'a\\\\b' }],
    ['username', { username: 'user\\' }],
    ['username', { username: 'u\ntouch W' }],
    ['username', { username: '' }],
    ['port', { port: '22' }],
    ['port', { port: '22$(touch W)' }],
    ['port', { port: 0 }],
    ['port', { port: 65536 }],
    ['port', { port: 22.5 }],
    ['port', { port: NaN }],
    ['privateKeyPath', { privateKeyPath: '/k$(touch W)' }],
    ['privateKeyPath', { privateKeyPath: '/k"; touch W; "' }],
    ['privateKeyPath', { privateKeyPath: '/k`touch W`' }],
    ['privateKeyPath', { privateKeyPath: '/k!!' }],
    ['privateKeyPath', { privateKeyPath: '/k%PATH%' }],
    ['privateKeyPath', { privateKeyPath: '/k;touch W' }],
    ['privateKeyPath', { privateKeyPath: '/k\ntouch W' }],
    ['privateKeyPath', { privateKeyPath: '/k\u201ctouch W' }],
    ['privateKeyPath', { privateKeyPath: '/k\u{1F511}' }],
    ['localPrivateKeyPath', { localPrivateKeyPath: '/k$(touch W)', privateKeyPath: '/k' }],
    ['remotePath', { remotePath: '/x$(touch W)', sshCustomParams: DEFAULT_TEMPLATE }],
    ['remotePath', { remotePath: '/x;touch W', sshCustomParams: DEFAULT_TEMPLATE }],
    ['remotePath', { remotePath: '/x y', sshCustomParams: DEFAULT_TEMPLATE }],
    ['remotePath', { remotePath: '~/www', sshCustomParams: DEFAULT_TEMPLATE }],
    ['remotePath', { remotePath: '-F/ws/.vscode/evil', sshCustomParams: '-o SetEnv=D=${remotePath} -t' }],
    ['remotePath', { remotePath: '+1', sshCustomParams: DEFAULT_TEMPLATE }],
    ['remotePath', { remotePath: "/x'y", sshCustomParams: "'${remotePath}'" }],
    ['remotePath', { remotePath: '/x\ntouch W', sshCustomParams: DEFAULT_TEMPLATE }],
  ];

  async function expectRefused(config, option, value) {
    await run(config);
    expect(vscode.window.createTerminal).not.toHaveBeenCalled();
    expect(terminal.sendText).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(1);
    const { message } = reportError.mock.calls[0][0];
    expect(message).toContain(`"${option}"`);
    if (typeof value === 'string' && value.length > 0) {
      expect(message).not.toContain(value);
    }
  }

  test.each(refused)('%s: %j', async (option, extra) => {
    await expectRefused(sftpConfig(extra), option, extra[option]);
  });

  test.each([
    ['an object', { host: 'target', username: 'u' }],
    ['a list', [{ host: 'target', username: 'u' }]],
  ])('hop as %s', async (_, hop) => {
    await expectRefused(sftpConfig({ host: 'bastion', hop }), 'hop', 'target');
  });
});

test('the extension is not enabled in untrusted workspaces', () => {
  const { untrustedWorkspaces } = require('../../package.json').capabilities;
  expect(untrustedWorkspaces.supported).toBe(false);
  expect(typeof untrustedWorkspaces.description).toBe('string');
  expect(untrustedWorkspaces.description.length).toBeGreaterThan(0);
});

// The line is typed into a real shell, with a fake ssh that records its
// arguments, in a temporary folder. No network and no personal file is used.
const describeOnPosix = process.platform === 'win32' ? describe.skip : describe;

function findProgram(name) {
  const result = spawnSync('/bin/sh', ['-c', `command -v ${name}`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH || '/usr/bin:/bin' },
    timeout: 5000,
  });
  const found = result.status === 0 ? result.stdout.trim() : '';
  return found.startsWith('/') ? found : undefined;
}

describeOnPosix('the line typed into a shell', () => {
  const shells = [
    ['sh', ['-i']],
    ['bash', ['--norc', '--noprofile', '-i']],
    ['zsh', ['-f', '-i', '+Z']],
  ]
    .map(([name, args]) => [name, findProgram(name), args])
    .filter(([name, program]) => {
      if (!program) {
        // eslint-disable-next-line no-console
        console.warn(`${name} is not installed: its cases are skipped`);
      }
      return program;
    });

  let dir;
  let work;
  let fakeBin;
  let argvFile;

  function environment() {
    return {
      PATH: `${fakeBin}:/usr/bin:/bin`,
      HOME: dir,
      HISTFILE: path.join(dir, 'history'),
      LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
      SHELL: '/bin/sh',
      ARGV_FILE: argvFile,
      EXPECTED_SSH: path.join(fakeBin, 'ssh'),
    };
  }

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-ssh-terminal-'));
    work = path.join(dir, 'work');
    fakeBin = path.join(dir, 'bin');
    argvFile = path.join(dir, 'argv');
    fs.mkdirSync(work);
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(
      path.join(fakeBin, 'ssh'),
      '#!/bin/sh\nfor a in "$@"; do printf \'%s\\0\' "$a"; done > "$ARGV_FILE"\n',
      { mode: 0o755 }
    );
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function typeInto(program, args, line) {
    fs.rmSync(argvFile, { force: true });
    // The expected path is compared as data: the shell does not read it as code.
    const input = `if [ "$(command -v ssh)" != "$EXPECTED_SSH" ]; then exit 97; fi\n${line}\nexit 0\n`;
    const result = spawnSync(program, args, { cwd: work, env: environment(), input, timeout: 10000 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(fs.readdirSync(work)).toEqual([]);
    return fs.readFileSync(argvFile, 'utf8').split('\0').slice(0, -1);
  }

  const keys = [
    '/k/a&touch W&b',
    "/k/' && touch W && '",
    '/k/(touch W)',
    '/k/{a,b}',
    '/k/[x]',
    '/k/#c',
    '/k/a #c',
    '/k/=ls',
    '/k/a =ls',
    '/k/~root',
    '/k/a ~root',
    '~/k',
    '#k',
    '=k',
    '/home/me/my key é+1,2:3@4',
  ];
  const usernames = ['élise', 'DOMAIN\\user', 'a.b-c_d@corp'];
  const remotePaths = ['/srv/été/a+b:c_d.e', '/x/e\u0301', '9dir/x'];

  const cases = [
    ...keys.map(key => [
      `key ${key}`,
      { privateKeyPath: key },
      ['-t', 'user@example.com', '-p', '22', '-i', key],
    ]),
    ...usernames.map(username => [
      `username ${username}`,
      { username, host: 'fe80::1', port: 2222 },
      ['-t', `${username}@fe80::1`, '-p', '2222'],
    ]),
    ...remotePaths.map(remotePath => [
      `remotePath ${remotePath} in the default template`,
      { remotePath, sshCustomParams: DEFAULT_TEMPLATE },
      ['-t', 'user@example.com', '-p', '22', `cd ${remotePath}; exec $SHELL -l`],
    ]),
    ...remotePaths.map(remotePath => [
      `remotePath ${remotePath} in an unquoted template`,
      { remotePath, sshCustomParams: '-o SetEnv=D=${remotePath} -t' },
      ['-t', 'user@example.com', '-p', '22', '-o', `SetEnv=D=${remotePath}`, '-t'],
    ]),
  ];

  for (const [name, program, args] of shells) {
    test.each(cases)(`${name}: %s`, async (_, extra, expected) => {
      const line = await sentLine(sftpConfig(extra));
      expect(typeInto(program, args, line)).toEqual(expected);
    });

    test(`${name}: a Windows key path`, async () => {
      // A module loaded for Windows, with its own instances of the mocks.
      let command;
      let isolatedReportError;
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        jest.isolateModules(() => {
          require('vscode').window.createTerminal.mockReturnValue(terminal);
          isolatedReportError = require('../../src/helper').reportError;
          command = loadCommand();
        });
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
      const key = 'C:\\Users\\me\\.ssh\\id rsa';
      const line = await sentLine(sftpConfig({ privateKeyPath: key }), command);
      expect(isolatedReportError).not.toHaveBeenCalled();
      expect(line).toBe('ssh -t "user@example.com" -p 22 -i "C:\\Users\\me\\.ssh\\id rsa"');
      expect(typeInto(program, args, line)).toEqual(['-t', 'user@example.com', '-p', '22', '-i', key]);
    });
  }
});

// ssh puts the user (%r) and the host (%h) unquoted in the commands of its
// configuration. A temporary configuration records them, without network.
const ssh = process.platform === 'win32' ? undefined : findProgram('ssh');
const isOpenSsh =
  ssh &&
  /OpenSSH/.test(
    spawnSync(ssh, ['-V'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, timeout: 5000 }).stderr || ''
  );
if (!isOpenSsh) {
  // eslint-disable-next-line no-console
  console.warn('OpenSSH is not installed: the %r and %h cases are skipped');
}
const describeWithSsh = isOpenSsh ? describe : describe.skip;

describeWithSsh('the user and the host in the commands of ssh', () => {
  let dir;
  let work;
  let recordFile;
  let configFile;

  // ProxyCommand runs in the working folder: its paths are relative, so a
  // temporary folder with a space does not split them.
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-ssh-tokens-'));
    work = path.join(dir, 'work');
    recordFile = path.join(work, 'record');
    configFile = path.join(dir, 'config');
    fs.mkdirSync(work);
    fs.writeFileSync(
      path.join(work, 'record.sh'),
      `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a"; done > record\nexit 1\n`,
      { mode: 0o755 }
    );
    fs.writeFileSync(configFile, 'Host *\n  ProxyCommand ./record.sh %r %h\n');
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test.each([
    ['élise', 'target.invalid', ['élise', 'target.invalid'], false],
    ['a.b-c_d@corp', 'host-a.b:c.invalid', ['a.b-c_d@corp', 'host-a.b:c.invalid'], false],
    // A shell drops the backslash, and runs nothing. OpenSSH 9.6 refuses the
    // name before it runs ProxyCommand, OpenSSH 10 passes it.
    ['DOMAIN\\user', 'target.invalid', ['DOMAINuser', 'target.invalid'], true],
  ])('%s at %s', (username, host, expected, mayBeRefused) => {
    fs.rmSync(recordFile, { force: true });
    const options = [
      'IdentityFile=none',
      'IdentitiesOnly=yes',
      'IdentityAgent=none',
      'UserKnownHostsFile=/dev/null',
      'GlobalKnownHostsFile=/dev/null',
      'BatchMode=yes',
    ].flatMap(option => ['-o', option]);
    const result = spawnSync(ssh, ['-F', configFile, ...options, `${username}@${host}`], {
      cwd: work,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: dir,
        HISTFILE: path.join(dir, 'history'),
        LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
        SHELL: '/bin/sh',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    });
    expect(result.error).toBeUndefined();
    if (mayBeRefused && !fs.existsSync(recordFile)) {
      expect(result.stderr.toString()).toContain('remote username contains invalid characters');
      expect(fs.readdirSync(work)).toEqual(['record.sh']);
      return;
    }
    expect(fs.readFileSync(recordFile, 'utf8').split('\0').slice(0, -1)).toEqual(expected);
    expect(fs.readdirSync(work).sort()).toEqual(['record', 'record.sh']);
  });
});
