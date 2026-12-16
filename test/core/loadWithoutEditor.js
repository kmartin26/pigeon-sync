// Loads modules of src/core in a plain Node.js process: no Jest, no mock, no
// `vscode` package. Run by coreLoad.spec.js:
//
//   node test/core/loadWithoutEditor.js src/core/a.ts src/core/b.ts ...
//
// The TypeScript files are transpiled as by test/preprocessor.js. Each module is
// loaded with an empty module cache. Loading `vscode`, `src/logger.ts` or a
// forbidden target of the core boundary check fails (editorGuard.js). Prints a
// JSON report.

'use strict';

const path = require('path');
const { installEditorGuard, loadedSources, ROOT, SRC } = require('./editorGuard');

installEditorGuard();

const results = process.argv.slice(2).map(file => {
  Object.keys(require.cache)
    .filter(cached => cached.startsWith(SRC))
    .forEach(cached => delete require.cache[cached]);
  try {
    const exports = require(path.join(ROOT, file));
    return { file, exports: Object.keys(exports).sort(), loaded: loadedSources() };
  } catch (error) {
    return { file, error: error.message };
  }
});

process.stdout.write(JSON.stringify({ node: process.version, results }));
