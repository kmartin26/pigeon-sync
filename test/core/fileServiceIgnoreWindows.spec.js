// Run FileService with Windows path semantics on every platform.
jest.mock('path', () => jest.requireActual('path').win32);

describe('FileService ignore on Windows', () => {
  const platform = process.platform;
  let ignore;

  beforeAll(() => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { default: FileService } = require('../../src/core/fileService');
    const { createCorePorts } = require('../../src/modules/corePorts');
    // The service manager gives a base directory with a lower-case drive letter.
    const service = new FileService('c:\\proj', 'c:\\proj', {
      host: 'example.com',
      protocol: 'sftp',
      username: 'user',
      remotePath: '/remote',
      ignore: ['**/package.json', 'node_modules/**'],
    }, createCorePorts());
    ignore = service.getConfig().ignore;
  });

  afterAll(() => {
    Object.defineProperty(process, 'platform', { value: platform });
  });

  test('applies the patterns whatever the case of the drive letter', () => {
    expect(ignore('c:\\proj\\package.json')).toBe(true);
    expect(ignore('C:\\proj\\package.json')).toBe(true);
    expect(ignore('C:\\proj\\node_modules\\a\\index.js')).toBe(true);
  });

  test('keeps the files that do not match', () => {
    expect(ignore('C:\\proj\\index.js')).toBe(false);
    expect(ignore('c:\\proj\\index.js')).toBe(false);
  });

  test('still handles remote paths', () => {
    expect(ignore('/remote/package.json')).toBe(true);
    expect(ignore('/remote/index.js')).toBe(false);
  });

  test('never transfers the config file, under any of its Windows names', () => {
    expect(ignore('C:\\proj\\.vscode\\sftp.json', 'local')).toBe(true);
    expect(ignore('c:\\proj\\.VSCODE\\SFTP.JSON. ', 'local')).toBe(true);
    expect(ignore('C:\\proj\\.vscode\\sftp.json:secret', 'local')).toBe(true);
    expect(ignore('/remote/.vscode/sftp.json', 'remote')).toBe(true);
    expect(ignore('C:\\proj\\.vscode\\settings.json', 'local')).toBe(false);
  });

  test('uses the side that the caller gives', () => {
    expect(ignore('C:\\proj\\node_modules\\a', 'local', true)).toBe(true);
    expect(ignore('/remote/node_modules/a', 'remote', false)).toBe(true);
    expect(ignore('/remote/index.js', 'remote', false)).toBe(false);
  });
});
