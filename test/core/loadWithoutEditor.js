// Loads modules of src/core in a plain Node.js process: no Jest, no mock, no
// `vscode` package. Run by coreLoad.spec.js:
//
//   node test/core/loadWithoutEditor.js src/core/a.ts src/core/b.ts ...
//
// The TypeScript files are transpiled as by test/preprocessor.js. Each module is
// loaded with an empty module cache. Loading `vscode`, `src/logger.ts` or a
// forbidden target of the core boundary check fails. Prints a JSON report.

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ts = require('typescript');
const { isForbidden, ROOT } = require('../../scripts/check-core-boundary');
const tsConfig = require('../../tsconfig.json');

const SRC = path.join(ROOT, 'src') + path.sep;
const toRelative = file => path.relative(ROOT, file).split(path.sep).join('/');

require.extensions['.ts'] = (module, filename) => {
  const source = fs.readFileSync(filename, 'utf8');
  module._compile(ts.transpile(source, tsConfig.compilerOptions, filename, []), filename);
};

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'vscode') {
    throw new Error('vscode is loaded');
  }
  const resolved = resolveFilename.call(this, request, ...rest);
  const relative = toRelative(resolved);
  if (relative === 'src/logger.ts' || isForbidden(relative)) {
    throw new Error(`${relative} is loaded`);
  }
  return resolved;
};

const results = process.argv.slice(2).map(file => {
  Object.keys(require.cache)
    .filter(cached => cached.startsWith(SRC))
    .forEach(cached => delete require.cache[cached]);
  try {
    const exports = require(path.join(ROOT, file));
    const loaded = Object.keys(require.cache)
      .filter(cached => cached.startsWith(SRC))
      .map(toRelative)
      .sort();
    return { file, exports: Object.keys(exports).sort(), loaded };
  } catch (error) {
    return { file, error: error.message };
  }
});

process.stdout.write(JSON.stringify({ node: process.version, results }));
