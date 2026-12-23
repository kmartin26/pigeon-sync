//@ts-check

'use strict';

// The bundle of the command line interface, dist/cli.js, separate from the
// extension (webpack.config.js). It has no externals: every dependency is in
// the bundle, ssh2 included, and an import of `vscode` fails the build.

const path = require('path');
const webpack = require('webpack');
const ThirdPartyLicenses = require('./scripts/third-party-licenses');
const { version } = require('./cli/package.json');

/**@type {import('webpack').Configuration}*/
const config = {
  target: 'node',

  entry: './src/cli/main.ts',
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: 'cli.js',
    libraryTarget: 'commonjs2',
  },
  devtool: false,
  resolve: {
    extensions: ['.ts', '.js'],
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        exclude: /node_modules/,
        use: [
          {
            loader: 'ts-loader',
          },
        ],
      },
    ],
  },
  plugins: [
    // ssh2 loads these native modules in a try/catch and uses its JavaScript
    // code without them: the bundle has no native module.
    new webpack.IgnorePlugin({ resourceRegExp: /^cpu-features$|sshcrypto\.node$/ }),
    new webpack.BannerPlugin({ banner: '#!/usr/bin/env node', raw: true, entryOnly: true }),
    // dist/THIRD_PARTY_LICENSES: the licenses of what the bundle holds.
    new ThirdPartyLicenses(),
    new webpack.DefinePlugin({ PIGEON_CLI_VERSION: JSON.stringify(version) }),
  ],
};

module.exports = config;
