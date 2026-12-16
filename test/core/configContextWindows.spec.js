// The local folder of a config entry with Windows paths, on every platform:
// the core computes it as the service manager of the extension did.
jest.mock('path', () => jest.requireActual('path').win32);

describe('getBasePath on Windows', () => {
  const platform = process.platform;
  let getBasePath;
  let normalizeLocalPath;

  beforeAll(() => {
    // Read when the module is loaded.
    Object.defineProperty(process, 'platform', { value: 'win32' });
    ({ getBasePath, normalizeLocalPath } = require('../../src/core/config/context'));
  });

  afterAll(() => {
    Object.defineProperty(process, 'platform', { value: platform });
  });

  test('gives the drive of the workspace to an absolute context without one', () => {
    expect(getBasePath('\\srv\\site', 'D:\\work\\proj')).toBe('d:\\srv\\site');
  });

  test('keeps the drive of an absolute context, in lower case', () => {
    expect(getBasePath('E:\\other', 'D:\\work\\proj')).toBe('e:\\other');
  });

  test('joins a relative context to the workspace', () => {
    expect(getBasePath('public', 'C:\\work\\proj')).toBe('c:\\work\\proj\\public');
    expect(getBasePath('..\\outside', 'C:\\work\\proj')).toBe('c:\\work\\outside');
  });

  test('uses the workspace without a context', () => {
    expect(getBasePath(undefined, 'C:\\work\\proj')).toBe('c:\\work\\proj');
    expect(normalizeLocalPath('C:/work/proj/')).toBe('c:\\work\\proj\\');
  });
});
