const fs = require('fs');
const {
  analyze,
  check,
  currentBaseline,
  formatBaseline,
  createFileHost,
  isForbidden,
  BASELINE_FILE,
  ROOT,
} = require('../../scripts/check-core-boundary');

// An in-memory repository: paths relative to its root, with `/` separators.
function memoryHost(files) {
  return {
    readFile(file) {
      if (!(file in files)) {
        throw new Error(`no file ${file}`);
      }
      return files[file];
    },
    fileExists: file => file in files,
    listFiles: folder => Object.keys(files).filter(file => file.startsWith(`${folder}/`)),
  };
}

const EMPTY = { contaminated: [], edges: [] };

// A small repository whose core has no forbidden dependency.
function cleanFiles(extra = {}) {
  return {
    'src/host.ts': "import * as vscode from 'vscode';\nexport const host = vscode;\n",
    'src/logger.ts': "import * as output from './ui/output';\nexport default output;\n",
    'src/ui/output.ts': "import * as vscode from 'vscode';\nexport const print = vscode;\n",
    'src/helper/mask.ts': 'export const mask = (x: string) => x;\n',
    'src/core/a.ts': "import { mask } from '../helper/mask';\nimport { b } from './b';\nexport const a = mask(b);\n",
    'src/core/b.ts': "import * as fs from 'fs';\nimport * as ssh2 from 'ssh2';\nexport const b = String(fs) + ssh2;\n",
    'src/core/fs/index.ts': "export * from './local';\n",
    'src/core/fs/local.ts': 'export const local = 1;\n',
    'src/core/__tests__/a-test.ts': "import 'vscode';\n",
    'src/core/types.d.ts': "import 'vscode';\n",
    ...extra,
  };
}

function problemsOf(files, baseline = EMPTY) {
  return check(memoryHost(files), baseline).problems;
}

describe('the core boundary of the repository', () => {
  test('matches the recorded dependencies', () => {
    const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
    const { result, problems } = check(createFileHost(ROOT), baseline);

    expect(problems).toEqual([]);
    expect(result.coreFiles.length).toBeGreaterThan(result.contaminated.size);
  });

  test('records the dependencies in the format of the check', () => {
    const recorded = fs.readFileSync(BASELINE_FILE, 'utf8');

    expect(formatBaseline(currentBaseline(analyze(createFileHost(ROOT))))).toBe(recorded);
  });
});

describe('the core boundary check', () => {
  test('accepts a core without a forbidden dependency', () => {
    const files = cleanFiles();
    const { result, problems } = check(memoryHost(files), EMPTY);

    expect(problems).toEqual([]);
    // Tests and declaration files are not checked.
    expect(result.coreFiles).toEqual(['src/core/a.ts', 'src/core/b.ts', 'src/core/fs/index.ts', 'src/core/fs/local.ts']);
  });

  test.each([
    ['an import', "import * as vscode from 'vscode';\n"],
    ['a type import', "import type { Uri } from 'vscode';\n"],
    ['an import without binding', "import 'vscode';\n"],
    ['a named re-export', "export { Uri } from 'vscode';\n"],
    ['a re-export of everything', "export * from 'vscode';\n"],
    ['a namespace re-export', "export * as vs from 'vscode';\n"],
    ['an import type', "export type U = typeof import('vscode');\n"],
    ['an import assignment', "import vscode = require('vscode');\n"],
    ['a dynamic import', "export const load = () => import('vscode');\n"],
    ['a require call', "const vscode = require('vscode');\n"],
    ['a sub-path of the package', "import 'vscode/lib';\n"],
  ])('finds a new dependency on vscode through %s', (_, source) => {
    const problems = problemsOf(cleanFiles({ 'src/core/b.ts': source }));

    expect(problems).toContain('New dependency: src/core/b.ts > vscode');
    expect(problems).toContain('New import of a forbidden target: src/core/b.ts > vscode');
    // `a.ts` reaches it through `b.ts`.
    expect(problems).toContain('New dependency: src/core/a.ts > src/core/b.ts > vscode');
  });

  test.each([
    ['src/host.ts', "import { host } from '../host';\n"],
    ['src/app.ts', "import app from '../app';\n"],
    ['src/extension.ts', "import '../extension';\n"],
    ['src/initCommands.ts', "import '../initCommands';\n"],
    ['src/ui/output.ts', "import { print } from '../ui/output';\n"],
    ['src/modules/config.ts', "const config = require('../modules/config');\n"],
    ['src/commands/shared.ts', "export * from '../commands/shared';\n"],
    ['src/host.ts', "export * as host from '../host';\n"],
    ['src/fileHandlers/index.ts', "import '../fileHandlers';\n"],
  ])('finds a new dependency on %s', (target, source) => {
    const files = cleanFiles({ 'src/core/b.ts': source, [target]: 'export const x = 1;\n' });
    if (!('src/app.ts' in files)) {
      files['src/app.ts'] = 'export default {};\n';
    }

    expect(problemsOf(files)).toContain(`New dependency: src/core/b.ts > ${target}`);
  });

  test('finds a dependency through a barrel and a chain of files', () => {
    const problems = problemsOf(
      cleanFiles({
        'src/core/fs/index.ts': "export * from './local';\nexport * from './remote';\n",
        'src/core/fs/remote.ts': "import logger from '../../logger';\nexport const remote = logger;\n",
        'src/core/c.ts': "import { local } from './fs';\nexport const c = local;\n",
      })
    );

    expect(problems).toContain(
      'New dependency: src/core/c.ts > src/core/fs/index.ts > src/core/fs/remote.ts > src/logger.ts > src/ui/output.ts'
    );
    // The shortest chain to the import.
    expect(problems).toContain('New import of a forbidden target: src/core/fs/remote.ts > src/logger.ts > src/ui/output.ts');
  });

  test('stops at a forbidden target', () => {
    const { result } = check(memoryHost(cleanFiles({ 'src/core/b.ts': "import '../host';\n" })), EMPTY);

    // `host.ts` imports vscode, but the search does not go through it.
    expect(Array.from(result.contaminated.get('src/core/b.ts').keys())).toEqual(['src/host.ts']);
  });

  test('finds a new import of a forbidden target in a file that already has some', () => {
    const files = cleanFiles({ 'src/core/b.ts': "import { host } from '../host';\n" });
    const baseline = currentBaseline(analyze(memoryHost(files)));
    expect(problemsOf(files, baseline)).toEqual([]);

    // Already contaminated through host.ts, which imports vscode.
    files['src/core/b.ts'] += "import 'vscode';\n";

    expect(problemsOf(files, baseline)).toEqual([
      'New dependency: src/core/a.ts > src/core/b.ts > vscode',
      'New dependency: src/core/b.ts > vscode',
      'New import of a forbidden target: src/core/b.ts > vscode',
    ]);
  });

  test('finds a recorded core file that reaches a new forbidden target through a recorded import', () => {
    const files = cleanFiles({
      'src/helper/select.ts': "import 'vscode';\n",
      'src/core/a.ts': "import '../helper/select';\n",
      'src/core/b.ts': "import '../host';\n",
    });
    const baseline = currentBaseline(analyze(memoryHost(files)));
    files['src/core/b.ts'] += "import '../helper/select';\n";

    expect(problemsOf(files, baseline)).toEqual(['New dependency: src/core/b.ts > src/helper/select.ts > vscode']);
  });

  test('follows a declaration file that a core file imports', () => {
    const problems = problemsOf(
      cleanFiles({
        'src/core/b.ts': "export type EditorUri = import('./editor').EditorUri;\n",
        'src/core/editor.d.ts': "export type EditorUri = import('vscode').Uri;\n",
      })
    );

    expect(problems).toContain('New dependency: src/core/b.ts > src/core/editor.d.ts > vscode');
  });

  test('finds a new import of a forbidden target outside the core', () => {
    const files = cleanFiles({ 'src/core/b.ts': "import logger from '../logger';\n" });
    const baseline = currentBaseline(analyze(memoryHost(files)));
    files['src/logger.ts'] += "import './host';\n";

    expect(problemsOf(files, baseline)).toEqual([
      'New dependency: src/core/a.ts > src/core/b.ts > src/logger.ts > src/host.ts',
      'New dependency: src/core/b.ts > src/logger.ts > src/host.ts',
      'New import of a forbidden target: src/core/b.ts > src/logger.ts > src/host.ts',
    ]);
  });

  test('finds a forbidden target imported with another case on a case-insensitive file system', () => {
    const files = cleanFiles({
      'src/core/b.ts': "import { state } from '../MODULES/appState';\n",
      'src/modules/appState.ts': 'export const state = 1;\n',
    });
    const host = memoryHost(files);
    const byCase = new Map(Object.keys(files).map(file => [file.toLowerCase(), file]));
    const caseInsensitive = {
      ...host,
      fileExists: file => byCase.has(file.toLowerCase()),
      readFile: file => host.readFile(byCase.get(file.toLowerCase())),
      canonical: file => byCase.get(file.toLowerCase()),
    };

    expect(check(caseInsensitive, EMPTY).problems).toContain('New dependency: src/core/b.ts > src/modules/appState.ts');
  });

  test('does not follow a JSON file', () => {
    const files = cleanFiles({
      'src/core/b.ts': "const settings = require('./settings.json');\nimport data from '../data.json';\n",
      'src/core/settings.json': '{}\n',
    });

    expect(problemsOf(files)).toEqual([]);
  });

  test('ignores the packages other than vscode', () => {
    const files = cleanFiles({ 'src/core/b.ts': "import * as vscodeLike from 'vscode-uri';\nimport * as x from '@scope/vscode';\n" });

    expect(problemsOf(files)).toEqual([]);
  });

  test('fails on a relative import that cannot be resolved', () => {
    const problems = problemsOf(cleanFiles({ 'src/core/b.ts': "import { x } from './missing';\n" }));

    expect(problems).toEqual(["src/core/b.ts: cannot resolve './missing'."]);
  });

  test('fails on a recorded core file that no longer reaches a forbidden target', () => {
    const files = cleanFiles({ 'src/core/b.ts': "import '../host';\n" });
    const baseline = {
      contaminated: [
        // a.ts imports b.ts.
        ['src/core/a.ts', 'src/host.ts'],
        ['src/core/b.ts', 'src/host.ts'],
        ['src/core/b.ts', 'vscode'],
        ['src/core/gone.ts', 'vscode'],
      ],
      edges: [['src/core/b.ts', 'src/host.ts']],
    };

    expect(problemsOf(files, baseline)).toEqual([
      'Remove [src/core/b.ts, vscode] from "contaminated": this core file no longer reaches this target.',
      'Remove [src/core/gone.ts, vscode] from "contaminated": this core file no longer reaches this target.',
    ]);
  });

  test('fails on a recorded import that no core file reaches', () => {
    // logger.ts imports ui/output.ts, but no core file imports logger.ts.
    const baseline = { contaminated: [], edges: [['src/logger.ts', 'src/ui/output.ts']] };

    expect(problemsOf(cleanFiles(), baseline)).toEqual([
      'Remove [src/logger.ts, src/ui/output.ts] from "edges": no core file reaches this import any more.',
    ]);
  });

  test('records the current dependencies, sorted', () => {
    const files = cleanFiles({
      'src/core/b.ts': "import '../host';\nimport 'vscode';\n",
      'src/core/a.ts': "import logger from '../logger';\n",
    });

    expect(currentBaseline(analyze(memoryHost(files)))).toEqual({
      contaminated: [
        ['src/core/a.ts', 'src/ui/output.ts'],
        ['src/core/b.ts', 'src/host.ts'],
        ['src/core/b.ts', 'vscode'],
      ],
      edges: [
        ['src/core/b.ts', 'src/host.ts'],
        ['src/core/b.ts', 'vscode'],
        ['src/logger.ts', 'src/ui/output.ts'],
      ],
    });
  });

  test('knows the forbidden targets', () => {
    expect(isForbidden('vscode')).toBe(true);
    expect(isForbidden('src/modules/ext.ts')).toBe(true);
    expect(isForbidden('src/helper/mask.ts')).toBe(false);
    expect(isForbidden('src/logger.ts')).toBe(false);
    expect(isForbidden('src/core/fileService.ts')).toBe(false);
  });
});
