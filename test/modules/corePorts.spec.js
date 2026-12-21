// The services that the extension gives to the core do what the core did
// before it received them: the extension logger, the password box of host.ts,
// the status bar item, the cache and the active profile of app.ts, the
// open text documents of host.ts, and the
// `remotefs.remote` setting.

const { default: app } = require('../../src/app');
const host = require('../../src/host');
const { default: logger } = require('../../src/logger');
const { createCorePorts } = require('../../src/modules/corePorts');

afterEach(() => {
  jest.restoreAllMocks();
});

test('the logger is the logger of the extension', () => {
  expect(createCorePorts().logger).toBe(logger);
});

test('the secret prompt asks with the password box, read when it is called', async () => {
  const ports = createCorePorts();
  const prompt = jest.spyOn(host, 'promptForPassword').mockResolvedValue('answer');

  await expect(ports.secretPrompt('[example.test]: Enter your password')).resolves.toBe('answer');
  expect(prompt).toHaveBeenCalledTimes(1);
  expect(prompt).toHaveBeenCalledWith('[example.test]: Enter your password');
});

test('a cancelled prompt gives undefined', async () => {
  jest.spyOn(host, 'promptForPassword').mockResolvedValue(undefined);

  await expect(createCorePorts().secretPrompt('prompt')).resolves.toBeUndefined();
});

test('the connection indicator shows the message of the status bar, then resets it', () => {
  const ports = createCorePorts();
  const showMsg = jest.spyOn(app.sftpBarItem, 'showMsg').mockImplementation(() => undefined);
  const reset = jest.spyOn(app.sftpBarItem, 'reset').mockImplementation(() => undefined);

  ports.connectionIndicator.connecting(10000);
  expect(showMsg).toHaveBeenCalledWith('connecting...', 10000);
  expect(reset).not.toHaveBeenCalled();

  ports.connectionIndicator.connecting(undefined);
  expect(showMsg).toHaveBeenLastCalledWith('connecting...', undefined);

  ports.connectionIndicator.connected();
  expect(reset).toHaveBeenCalledTimes(1);
});

test('the settings read the remotefs.remote setting when they are called', () => {
  const ports = createCorePorts();
  const get = jest.fn(name => (name === 'box' ? { host: 'remote.example.test' } : undefined));
  const getUserSetting = jest.spyOn(host, 'getUserSetting').mockReturnValue({ get });

  expect(getUserSetting).not.toHaveBeenCalled();
  expect(ports.settings.remote('box')).toEqual({ host: 'remote.example.test' });
  expect(ports.settings.remote('nope')).toBeUndefined();
  expect(getUserSetting).toHaveBeenCalledTimes(2);
  expect(getUserSetting).toHaveBeenCalledWith('remotefs.remote');
  expect(get.mock.calls).toEqual([['box'], ['nope']]);
});

test('the file cache is the cache of the window', () => {
  const first = createCorePorts();
  const second = createCorePorts();
  try {
    first.fileCache.set('/home/tester/.ssh/config', 'Host a');

    expect(app.fsCache.get('/home/tester/.ssh/config')).toBe('Host a');
    expect(second.fileCache.has('/home/tester/.ssh/config')).toBe(true);
    expect(second.fileCache.get('/home/tester/.ssh/config')).toBe('Host a');

    // The extension removes a file from the cache when the editor saves it.
    app.fsCache.delete('/home/tester/.ssh/config');
    expect(first.fileCache.has('/home/tester/.ssh/config')).toBe(false);
    expect(first.fileCache.get('/home/tester/.ssh/config')).toBeUndefined();
  } finally {
    app.fsCache.clear();
  }
});

test('the cache of the window keeps the 6 files used last', () => {
  const ports = createCorePorts();
  try {
    ['a', 'b', 'c', 'd', 'e', 'f'].forEach(name => ports.fileCache.set(`/${name}`, name));
    ports.fileCache.get('/a');
    ports.fileCache.set('/g', 'g');

    expect(ports.fileCache.has('/a')).toBe(true);
    expect(ports.fileCache.has('/b')).toBe(false);
    expect(ports.fileCache.has('/g')).toBe(true);
  } finally {
    app.fsCache.clear();
  }
});

test('the active profile is the profile of the window, read when it is called', () => {
  const ports = createCorePorts();
  app.state.subscribe(jest.fn());
  try {
    expect(ports.activeProfile()).toBeNull();
    app.state.profile = 'prod';
    expect(ports.activeProfile()).toBe('prod');
  } finally {
    app.state.profile = null;
  }
});

test('the extension allows every access that a config asks for', () => {
  const { check } = createCorePorts().configAccess;

  ['context', 'sshConfig', 'ignoreFile', 'privateKey', 'agent', 'environment', 'remoteSetting'].forEach(kind => {
    expect(check({ kind, target: '/any/path' })).toBeUndefined();
  });
  expect(check({ kind: 'privateKey', target: '/any/key', onPrecedingHop: true })).toBeUndefined();
});

test('the open documents are the text documents of the editor, read when they are asked for', () => {
  const ports = createCorePorts();
  const documents = [{ fileName: '/local/a.txt', isClosed: false, isDirty: true, save: jest.fn() }];
  const read = jest.spyOn(host, 'getOpenTextDocuments').mockReturnValue(documents);

  expect(read).not.toHaveBeenCalled();
  expect(ports.documents.openDocuments()).toBe(documents);
  read.mockReturnValue([]);
  expect(ports.documents.openDocuments()).toEqual([]);
  expect(read).toHaveBeenCalledTimes(2);
});
