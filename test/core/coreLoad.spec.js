// The core files that the boundary check finds without a forbidden dependency
// must also load without VS Code. The check is static; this test loads them in
// a separate Node.js process, without Jest and its mock of `vscode`
// (__mocks__/vscode.js).

const { spawnSync } = require('child_process');
const path = require('path');
const { analyze, createFileHost, isForbidden, ROOT } = require('../../scripts/check-core-boundary');

const LOADER = path.join(__dirname, 'loadWithoutEditor.js');

// Files that must stay independent of the editor, whatever the boundary check
// finds.
const REQUIRED = [
  'src/core/ports.ts',
  'src/core/index.ts',
  'src/core/fileService.ts',
  'src/core/config/index.ts',
  'src/core/config/types.ts',
  'src/core/config/parse.ts',
  'src/core/config/validate.ts',
  'src/core/config/context.ts',
  'src/core/config/resolve.ts',
  'src/core/config/identity.ts',
  'src/core/remoteFs.ts',
  'src/core/session.ts',
  'src/core/transferTask.ts',
  'src/core/fileName.ts',
  'src/core/localFs.ts',
  'src/core/fs/index.ts',
  'src/core/fs/fileSystem.ts',
  'src/core/fs/localFileSystem.ts',
  'src/core/fs/remoteFileSystem.ts',
  'src/core/fs/sftpFileSystem.ts',
  'src/core/fs/ftpFileSystem.ts',
  'src/core/remote-client/index.ts',
  'src/core/remote-client/remoteClient.ts',
  'src/core/remote-client/sshClient.ts',
  'src/core/remote-client/ftpClient.ts',
  'src/core/sync/compare.ts',
  'src/core/sync/syncPlan.ts',
  'src/core/sync/syncExecutor.ts',
];

function independentFiles() {
  const result = analyze(createFileHost(ROOT));
  return result.coreFiles.filter(file => !result.contaminated.has(file));
}

test('the files of the core without a forbidden dependency include the required ones', () => {
  expect(independentFiles()).toEqual(expect.arrayContaining(REQUIRED));
});

test('they load in Node.js without VS Code', () => {
  const files = independentFiles();
  const child = spawnSync(process.execPath, [LOADER, ...files], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
  });
  expect(child.stderr).toBe('');
  expect(child.status).toBe(0);

  const { results } = JSON.parse(child.stdout);
  expect(results.map(({ file }) => file)).toEqual(files);
  results.forEach(({ file, error, loaded }) => {
    expect({ file, error }).toEqual({ file, error: undefined });
    expect(loaded).toContain(file);
    expect(loaded.filter(module => module === 'src/logger.ts' || isForbidden(module))).toEqual([]);
  });
}, 60000);
