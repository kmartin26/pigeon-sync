// The destination policy and the protected reading are used by the command
// line before it decides to connect: they must not load ssh2, nor the name of
// a server for its host key.
jest.mock('ssh2', () => {
  throw new Error('ssh2 must not be loaded');
});

test('the policy, the protected reading and the name of a server load without ssh2', () => {
  const policy = require('../../src/core/policy');
  const protectedFile = require('../../src/core/hostKeys/protectedFile');
  const { hostKeyEndpointOf } = require('../../src/core/remote-client/endpointOf');
  expect(typeof policy.readDestinationPolicy).toBe('function');
  expect(typeof protectedFile.readProtectedText).toBe('function');
  expect(hostKeyEndpointOf({ host: 'example.test', port: 2222 })).toEqual({ host: 'example.test', port: 2222 });
});

test('the trust store loads ssh2: the mock is in force', () => {
  expect(() => require('../../src/core/hostKeys/store')).toThrow('ssh2 must not be loaded');
});
