// The services that the extension gives to the core do what the core did
// before it received them: the extension logger, the password box of host.ts
// and the status bar item of app.ts.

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
