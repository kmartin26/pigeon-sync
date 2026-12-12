const { default: FileService } = require('../../src/core/fileService');

function ignoreFn(baseDir, ignore) {
  const config = {
    host: 'example.com',
    protocol: 'sftp',
    username: 'user',
    remotePath: '/remote',
    ignore,
  };
  return { ignore: new FileService(baseDir, '/workspace', config).getConfig().ignore, config };
}

describe('FileService ignore and the config file', () => {
  test('never transfers the config file of the workspace folder', () => {
    const { ignore } = ignoreFn('/workspace', []);

    expect(ignore('/workspace/.vscode/sftp.json')).toBe(true);
    expect(ignore('/remote/.vscode/sftp.json')).toBe(true);
  });

  test('keeps the other files', () => {
    const { ignore } = ignoreFn('/workspace', []);

    expect(ignore('/workspace/.vscode/settings.json')).toBe(false);
    expect(ignore('/workspace/sub/.vscode/sftp.json')).toBe(false);
    expect(ignore('/workspace/index.html')).toBe(false);
  });

  test('applies the ignore setting too, without changing it', () => {
    const { ignore, config } = ignoreFn('/workspace', ['*.log']);

    expect(ignore('/workspace/debug.log')).toBe(true);
    expect(ignore('/workspace/.vscode/sftp.json')).toBe(true);
    expect(config.ignore).toEqual(['*.log']);
  });

  test('adds no rule when the context does not contain the config file', () => {
    expect(ignoreFn('/workspace/public', []).ignore).toBeNull();
    expect(ignoreFn('/workspace/public', ['*.log']).ignore('/workspace/public/a.log')).toBe(true);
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
