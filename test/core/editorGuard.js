// Makes a plain Node.js process (no Jest, no mock, no `vscode` package) load the
// TypeScript files of src, as test/preprocessor.js transpiles them, and fail
// when `vscode`, `src/logger.ts` or a forbidden target of the core boundary
// check is loaded. Used by loadWithoutEditor.js and configWithoutEditor.js.

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const ts = require('typescript');
const { isForbidden, ROOT } = require('../../scripts/check-core-boundary');
const tsConfig = require('../../tsconfig.json');

const SRC = path.join(ROOT, 'src') + path.sep;
const toRelative = file => path.relative(ROOT, file).split(path.sep).join('/');

function installEditorGuard() {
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
}

// The files of src that the process has loaded.
function loadedSources() {
  return Object.keys(require.cache)
    .filter(cached => cached.startsWith(SRC))
    .map(toRelative)
    .sort();
}

module.exports = { installEditorGuard, loadedSources, toRelative, ROOT, SRC };
