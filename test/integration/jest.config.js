// Integration suite: runs the transfers against disposable FTP and SFTP
// servers in Docker. It is separate from `npm test`, which needs no server.
module.exports = {
  rootDir: '../..',
  moduleFileExtensions: ['ts', 'js'],
  transform: {
    '^.+\\.ts$': '<rootDir>/test/preprocessor.js',
  },
  testMatch: ['<rootDir>/test/integration/**/*.integration.ts'],
  globalSetup: '<rootDir>/test/integration/globalSetup.js',
  globalTeardown: '<rootDir>/test/integration/globalTeardown.js',
  testTimeout: 120000,
  // Some waits of the tests (`within` in openHandleLimit.integration.ts) keep
  // their timer for up to 10 seconds after the run.
  openHandlesTimeout: 10000,
  verbose: true,
};
