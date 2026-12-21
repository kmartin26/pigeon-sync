// The adapter of the extension is loaded before the rest of the core: it
// loads the session, which loads the connections.
const { createCorePorts } = require('../../src/modules/corePorts');
const { EventEmitter } = require('events');
const { default: FileService } = require('../../src/core/fileService');
const { default: SSHClient } = require('../../src/core/remote-client/sshClient');

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

afterEach(() => {
  jest.restoreAllMocks();
});

test('a service of the extension opens and closes a connection', async () => {
  const client = new EventEmitter();
  client.connect = jest.fn();
  client.end = jest.fn();
  client.sftp = jest.fn(cb => cb(null, new EventEmitter()));
  jest.spyOn(SSHClient.prototype, '_initClient').mockReturnValue(client);
  const service = new FileService('/workspace', '/workspace', {
    protocol: 'sftp',
    host: 'load-order.example.com',
    username: 'user',
    password: 'p',
    remotePath: '/remote',
    remoteTimeOffsetInHours: 0,
    ignore: [],
    // Never read the SSH config of the machine that runs the tests.
    sshConfigPath: '/nonexistent/ssh_config',
  }, createCorePorts());

  const opening = service.getRemoteFileSystem(service.getConfig());
  await flush();
  client.emit('ready');
  const fs = await opening;
  service.dispose();

  expect(fs.getClient()._client === client).toBe(true);
  expect(client.end).toHaveBeenCalled();
});
