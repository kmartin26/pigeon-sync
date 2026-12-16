const { default: FileService } = require('../../src/core/fileService');
const { createCorePorts } = require('../../src/modules/corePorts');

function ignoreFn(baseDir, ignore) {
  const config = {
    host: 'example.com',
    protocol: 'sftp',
    username: 'user',
    remotePath: '/remote',
    ignore,
  };
  return { ignore: new FileService(baseDir, '/workspace', config, createCorePorts()).getConfig().ignore, config };
}

describe('FileService ignore and the config file', () => {
  test('never transfers the config file of the workspace folder', () => {
    const { ignore } = ignoreFn('/workspace', []);

    expect(ignore('/workspace/.vscode/sftp.json')).toBe(true);
    expect(ignore('/remote/.vscode/sftp.json')).toBe(true);
  });

  test('never transfers the config file of a subfolder, which can be another workspace folder', () => {
    const { ignore } = ignoreFn('/workspace', []);

    expect(ignore('/workspace/sub/.vscode/sftp.json', 'local')).toBe(true);
    expect(ignore('/remote/sub/.vscode/sftp.json', 'remote')).toBe(true);
  });

  test('keeps the other files', () => {
    const { ignore } = ignoreFn('/workspace', []);

    expect(ignore('/workspace/.vscode/settings.json')).toBe(false);
    expect(ignore('/workspace/sftp.json')).toBe(false);
    expect(ignore('/workspace/.vscode/sftp.json.bak')).toBe(false);
    expect(ignore('/workspace/index.html')).toBe(false);
  });

  test('applies the ignore setting too, without changing it', () => {
    const { ignore, config } = ignoreFn('/workspace', ['*.log']);

    expect(ignore('/workspace/debug.log')).toBe(true);
    expect(ignore('/workspace/.vscode/sftp.json')).toBe(true);
    expect(config.ignore).toEqual(['*.log']);
  });

  test('protects the config files whatever the context', () => {
    const { ignore } = ignoreFn('/workspace/public', []);

    expect(ignore('/workspace/public/.vscode/sftp.json', 'local')).toBe(true);
    expect(ignore('/workspace/public/index.html', 'local')).toBe(false);
    expect(ignoreFn('/workspace/public', ['*.log']).ignore('/workspace/public/a.log')).toBe(true);
  });
});

describe('FileService and the other names of the config file', () => {
  const platform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
  });

  function ignoreOn(platformName) {
    Object.defineProperty(process, 'platform', { value: platformName });
    return ignoreFn('/workspace', []).ignore;
  }

  test('takes the names that Windows uses for the same file, on both sides', () => {
    const ignore = ignoreOn('win32');

    expect(ignore('/workspace/.VSCODE/SFTP.JSON', 'local')).toBe(true);
    expect(ignore('/workspace/.vscode/sftp.json.', 'local')).toBe(true);
    expect(ignore('/workspace/.vscode/sftp.json ', 'local')).toBe(true);
    expect(ignore('/workspace/.vscode./sftp.json', 'local')).toBe(true);
    expect(ignore('/workspace/.vscode/sftp.json::$DATA', 'local')).toBe(true);
    // A remote name becomes a local name on download.
    expect(ignore('/remote/.Vscode/sftp.json. ', 'remote')).toBe(true);
    expect(ignore('/workspace/.vscode/sftp.json.bak', 'local')).toBe(false);
  });

  test('takes the case and the Unicode form that macOS ignores', () => {
    const ignore = ignoreOn('darwin');

    expect(ignore('/workspace/.VSCode/SFTP.json', 'local')).toBe(true);
    expect(ignore('/remote/.vscode/SFTP.JSON', 'remote')).toBe(true);
    expect(ignore('/workspace/.vscode/sftp.json:notes', 'local')).toBe(false);
    expect(ignore('/workspace/.vscode/sftp.json.', 'local')).toBe(false);
  });

  test('keeps the other files on Linux, whose names are exact', () => {
    const ignore = ignoreOn('linux');

    expect(ignore('/workspace/.vscode/sftp.json', 'local')).toBe(true);
    expect(ignore('/workspace/.VSCODE/SFTP.JSON', 'local')).toBe(false);
    expect(ignore('/workspace/.vscode/sftp.json:notes', 'local')).toBe(false);
    expect(ignore('/remote/.vscode/sftp.json.', 'remote')).toBe(false);
  });

  test('cannot be included again by the ignore setting', () => {
    const { ignore } = ignoreFn('/workspace', ['*.log', '!.vscode/sftp.json', '!/.vscode/']);

    expect(ignore('/workspace/.vscode/sftp.json', 'local')).toBe(true);
    expect(ignore('/remote/.vscode/sftp.json', 'remote')).toBe(true);
    expect(ignore('/workspace/.vscode/settings.json', 'local')).toBe(false);
  });
});

describe('FileService ignore with the side of the path', () => {
  test('uses the folder of the given side', () => {
    const { ignore } = ignoreFn('/workspace', ['/dist']);

    expect(ignore('/workspace/dist', 'local')).toBe(true);
    expect(ignore('/remote/dist', 'remote')).toBe(true);
    // A remote path is not relative to the local folder.
    expect(ignore('/workspace/dist', 'remote')).toBe(false);
  });

  test('does not take a folder that only starts like the local one for it', () => {
    const { ignore } = ignoreFn('/workspace', ['/dist']);

    // Without a side, the path is guessed from the local folder.
    expect(ignore('/workspace/dist')).toBe(true);
    expect(ignore('/workspace-old/dist')).toBe(false);
  });

  test('matches a folder rule only with a folder', () => {
    const { ignore } = ignoreFn('/workspace', ['uploads/']);

    expect(ignore('/remote/uploads', 'remote', true)).toBe(true);
    expect(ignore('/remote/uploads', 'remote', false)).toBe(false);
    expect(ignore('/workspace/uploads', 'local', true)).toBe(true);
    expect(ignore('/remote/uploads/photo.jpg', 'remote', false)).toBe(true);
  });

  test('keeps the root of each side', () => {
    const { ignore } = ignoreFn('/workspace', ['*']);

    expect(ignore('/workspace', 'local', true)).toBe(false);
    expect(ignore('/remote', 'remote', true)).toBe(false);
  });
});
