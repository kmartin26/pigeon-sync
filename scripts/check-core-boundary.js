// Checks that the files of src/core do not depend on VS Code or on the editor
// layers of the extension, beyond the dependencies recorded in
// core-boundary-baseline.json. See "Check the core boundary" in CONTRIBUTING.md.
//
// The check is static. It lists the imports of each file with the parser of the
// TypeScript package, resolves the relative ones, and follows them. It does not
// prove that a module loads without VS Code: an import used only for its types
// counts as a dependency, although TypeScript removes it from the output.
//
//   node scripts/check-core-boundary.js           check, exit 1 on a difference
//   node scripts/check-core-boundary.js --print   print the current dependencies

'use strict';

const fs = require('fs');
const path = require('path');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const BASELINE_FILE = path.join(__dirname, 'core-boundary-baseline.json');

const CORE_DIR = 'src/core';
// A forbidden target is a package name or a file. The search stops there.
const FORBIDDEN_PACKAGES = ['vscode'];
const FORBIDDEN_FILES = ['src/host.ts', 'src/app.ts', 'src/extension.ts', 'src/initCommands.ts'];
const FORBIDDEN_FOLDERS = ['src/ui/', 'src/modules/', 'src/commands/', 'src/fileHandlers/'];

// Paths are relative to the repository root, with `/` separators on every
// system. TypeScript resolves them below a virtual root.
const VIRTUAL_ROOT = '/';
const COMPILER_OPTIONS = {
  module: ts.ModuleKind.CommonJS,
  moduleResolution: ts.ModuleResolutionKind.Node10,
};

function isForbidden(target) {
  return (
    FORBIDDEN_PACKAGES.includes(target) ||
    FORBIDDEN_FILES.includes(target) ||
    FORBIDDEN_FOLDERS.some(folder => target.startsWith(folder))
  );
}

// `@scope/name/sub` -> `@scope/name`, `name/sub` -> `name`.
function packageName(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function isRelative(specifier) {
  return specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..';
}

// A JSON file has no imports: it is not followed.
function isJson(specifier) {
  return specifier.endsWith('.json');
}

// The module specifiers of a file: `import` (types included), `export ... from`
// (`export * as x from` included), `import x = require()`, `import()` and
// `require()` with a literal argument, and `import('x')` types.
function specifiersOf(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const specifiers = [];
  const add = node => {
    if (node && ts.isStringLiteralLike(node)) {
      specifiers.push(node.text);
    }
  };
  const visit = node => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        add(node.arguments[0]);
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers;
}

function isCoreSource(file) {
  return (
    file.startsWith(`${CORE_DIR}/`) &&
    file.endsWith('.ts') &&
    !file.endsWith('.d.ts') &&
    !file.split('/').includes('__tests__')
  );
}

// Access to the files of the repository, with paths relative to its root.
function createFileHost(root) {
  const realRoot = fs.realpathSync.native(root);
  return {
    // The path with the case of the file system: on a case-insensitive one,
    // `../MODULES/x` resolves to `src/modules/x.ts`.
    canonical(file) {
      const real = fs.realpathSync.native(path.join(root, file));
      return path.relative(realRoot, real).split(path.sep).join('/');
    },
    readFile: file => fs.readFileSync(path.join(root, file), 'utf8'),
    fileExists(file) {
      try {
        return fs.statSync(path.join(root, file)).isFile();
      } catch (error) {
        return false;
      }
    },
    listFiles(folder) {
      const files = [];
      const walk = current => {
        fs.readdirSync(path.join(root, current), { withFileTypes: true }).forEach(entry => {
          const child = `${current}/${entry.name}`;
          if (entry.isDirectory()) {
            walk(child);
          } else if (entry.isFile()) {
            files.push(child);
          }
        });
      };
      walk(folder);
      return files;
    },
  };
}

function createResolver(host) {
  const toRelative = file => path.posix.relative(VIRTUAL_ROOT, file);
  const resolutionHost = {
    fileExists: file => host.fileExists(toRelative(file)),
    readFile: file => (host.fileExists(toRelative(file)) ? host.readFile(toRelative(file)) : undefined),
  };
  return (specifier, fromFile) => {
    const { resolvedModule } = ts.resolveModuleName(
      specifier,
      path.posix.join(VIRTUAL_ROOT, fromFile),
      COMPILER_OPTIONS,
      resolutionHost
    );
    if (!resolvedModule) {
      return null;
    }
    const target = toRelative(resolvedModule.resolvedFileName);
    return host.canonical ? host.canonical(target) : target;
  };
}

// The imports of every core file and of every file that they reach, up to the
// forbidden targets.
function analyze(host) {
  const resolve = createResolver(host);
  const coreFiles = host.listFiles(CORE_DIR).filter(isCoreSource).sort();
  const importsByFile = new Map();
  const unresolved = [];

  function importsOf(file) {
    if (!importsByFile.has(file)) {
      const targets = [];
      specifiersOf(file, host.readFile(file)).forEach(specifier => {
        if (isJson(specifier)) {
          return;
        }
        if (isRelative(specifier)) {
          const target = resolve(specifier, file);
          if (target === null) {
            unresolved.push({ file, specifier });
          } else {
            targets.push(target);
          }
        } else if (FORBIDDEN_PACKAGES.includes(packageName(specifier))) {
          // Not resolved: `vscode` would resolve to its type declarations.
          targets.push(packageName(specifier));
        }
      });
      importsByFile.set(file, targets);
    }
    return importsByFile.get(file);
  }

  // For each core file, the forbidden targets that it reaches, with one import
  // chain for each.
  const contaminated = new Map();
  // The imports of a forbidden target by a file that a core file reaches.
  const edges = new Map();

  coreFiles.forEach(coreFile => {
    const chains = new Map();
    const parents = new Map([[coreFile, null]]);
    const chainTo = file => {
      const chain = [];
      for (let current = file; current !== null; current = parents.get(current)) {
        chain.unshift(current);
      }
      return chain;
    };
    const queue = [coreFile];
    while (queue.length > 0) {
      const file = queue.shift();
      importsOf(file).forEach(target => {
        if (isForbidden(target)) {
          const edge = `${file} -> ${target}`;
          const chain = chainTo(file).concat(target);
          // Report the shortest chain found.
          if (!edges.has(edge) || edges.get(edge).chain.length > chain.length) {
            edges.set(edge, { from: file, to: target, chain });
          }
          if (!chains.has(target)) {
            chains.set(target, chainTo(file).concat(target));
          }
        } else if (!parents.has(target)) {
          // A declaration file is followed too: its types can come from vscode.
          parents.set(target, file);
          queue.push(target);
        }
      });
    }
    if (chains.size > 0) {
      contaminated.set(coreFile, chains);
    }
  });

  return { coreFiles, contaminated, edges, unresolved };
}

function currentBaseline(result) {
  return {
    contaminated: Array.from(result.contaminated.entries())
      .flatMap(([file, chains]) => Array.from(chains.keys()).map(target => [file, target]))
      .sort((a, b) => (a.join('\n') < b.join('\n') ? -1 : 1)),
    edges: Array.from(result.edges.values())
      .map(({ from, to }) => [from, to])
      .sort((a, b) => (a.join('\n') < b.join('\n') ? -1 : 1)),
  };
}

// The differences between the dependencies found and the recorded ones.
function compare(result, baseline) {
  const problems = [];
  const show = chain => chain.join(' > ');
  const listed = new Set(baseline.contaminated.map(([file, target]) => `${file} -> ${target}`));
  const listedEdges = new Set(baseline.edges.map(([from, to]) => `${from} -> ${to}`));

  result.unresolved.forEach(({ file, specifier }) => {
    problems.push(`${file}: cannot resolve '${specifier}'.`);
  });
  result.contaminated.forEach((chains, file) => {
    chains.forEach((chain, target) => {
      if (!listed.has(`${file} -> ${target}`)) {
        problems.push(`New dependency: ${show(chain)}`);
      }
    });
  });
  result.edges.forEach(({ chain }, edge) => {
    if (!listedEdges.has(edge)) {
      problems.push(`New import of a forbidden target: ${show(chain)}`);
    }
  });
  baseline.contaminated.forEach(([file, target]) => {
    const chains = result.contaminated.get(file);
    if (!chains || !chains.has(target)) {
      problems.push(`Remove [${file}, ${target}] from "contaminated": this core file no longer reaches this target.`);
    }
  });
  baseline.edges.forEach(([from, to]) => {
    if (!result.edges.has(`${from} -> ${to}`)) {
      problems.push(`Remove [${from}, ${to}] from "edges": no core file reaches this import any more.`);
    }
  });
  return problems;
}

// The format of core-boundary-baseline.json: one entry per line.
function formatBaseline({ contaminated, edges }) {
  const lines = list => list.map(item => `    ${JSON.stringify(item).replace(/","/g, '", "')}`).join(',\n');
  return `{\n  "contaminated": [\n${lines(contaminated)}\n  ],\n  "edges": [\n${lines(edges)}\n  ]\n}\n`;
}

function check(host, baseline) {
  const result = analyze(host);
  return { result, problems: compare(result, baseline) };
}

function main() {
  const host = createFileHost(ROOT);
  if (process.argv.includes('--print')) {
    process.stdout.write(formatBaseline(currentBaseline(analyze(host))));
    return;
  }
  const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  const { result, problems } = check(host, baseline);
  if (problems.length > 0) {
    console.error(`The core boundary check found ${problems.length} difference(s):`);
    problems.forEach(problem => console.error(`  ${problem}`));
    console.error(`See "Check the core boundary" in CONTRIBUTING.md.`);
    process.exitCode = 1;
    return;
  }
  const clean = result.coreFiles.length - result.contaminated.size;
  console.log(
    `Core boundary: ${result.coreFiles.length} files checked, ${clean} without a forbidden dependency, ` +
      `${result.contaminated.size} recorded exceptions.`
  );
}

if (require.main === module) {
  main();
}

module.exports = {
  analyze,
  check,
  compare,
  currentBaseline,
  formatBaseline,
  createFileHost,
  isForbidden,
  BASELINE_FILE,
  ROOT,
};
