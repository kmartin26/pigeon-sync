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
  // The FTP client keeps its connection timer for `connectTimeout` after it
  // connects.
  openHandlesTimeout: 10000,
  verbose: true,
};
