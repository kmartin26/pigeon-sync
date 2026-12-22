# Contributing to Pigeon - SFTP/FTP Sync

Bug reports, documentation improvements, fixes, and features are welcome. Pigeon
is a VS Code extension for SFTP/FTP transfers and synchronization. Changes should
preserve existing users' configurations and avoid unintended file operations.

## Report a bug or suggest a feature

Check the [documentation](docs/home.md), [FAQ](FAQ.md), and
[existing issues](https://github.com/kmartin26/pigeon-sync/issues) first. Use the
issue templates when opening a report or feature request. For a substantial
feature or breaking change, discuss the proposed behavior in an issue before
investing in a large implementation.

For a bug report, include:

- Pigeon, VS Code, and operating system versions.
- The protocol in use: SFTP, FTP, or FTPS, plus relevant profile or hop settings.
- Minimal reproduction steps, expected behavior, and actual behavior.
- A sanitized configuration and relevant logs, when needed to reproduce the bug.

To collect debug logs, enable `sftp.debug`, reload VS Code, reproduce the issue,
and copy the relevant output from **View > Output > sftp**. Review logs and
configuration before sharing them: remove passwords, passphrases, private keys,
tokens, and any sensitive server or path information. Turn debug logging off
after collecting the report.

For a feature request, describe the user problem, the proposed behavior, and any
alternatives you considered.

## Set up a development checkout

Use Git, Node.js 24 with npm to match [CI](.github/workflows/ci.yml), and VS Code
for manual extension testing. The minimum supported VS Code version is declared
in [package.json](package.json), currently `^1.90.0`.

Fork [kmartin26/pigeon-sync](https://github.com/kmartin26/pigeon-sync), then replace
`YOUR_GITHUB_USERNAME` in this example:

```sh
git clone https://github.com/YOUR_GITHUB_USERNAME/pigeon-sync.git
cd pigeon-sync
git switch -c fix/short-description
npm ci
```

Use npm and the committed `package-lock.json`. When changing dependencies, update
the manifest and lockfile together. Production dependencies also need to support
the Node.js runtime bundled with the minimum supported VS Code version;
[scripts/check-engines.js](scripts/check-engines.js) currently checks Node.js
20.9.0. A dependency working under the development Node.js version is not enough.

## Find the relevant code

| Area | Entry points |
| --- | --- |
| Extension lifecycle and command discovery | `src/extension.ts`, `src/initCommands.ts` |
| Command handlers and public IDs | `src/commands/`, `src/constants.ts` |
| Configuration loading, validation, and resolution | `src/core/config/`, `src/modules/config.ts`, `schema/` |
| Protocol clients, connection sessions, filesystems, and scheduling | `src/core/` |
| Transfer and synchronization behavior | `src/fileHandlers/`, `src/core/sync/` |
| Remote Explorer and editor integration | `src/modules/remoteExplorer/`, `src/host.ts`, `src/ui/` |
| Command line interface | `src/cli/`, `cli/`, `webpack.cli.config.js` |
| Automated tests and mocks | `test/`, `src/**/__tests__/`, `__mocks__/` |
| User documentation | `README.md`, `FAQ.md`, `docs/` |

### Keep changes compatible and focused

- Preserve public `sftp.*` command IDs and settings, `.vscode/sftp.json`, and
  existing profile/context behavior. Pigeon retains these interfaces for users
  migrating from earlier SFTP extensions.
- For configuration changes, update runtime validation/defaults, consumer types,
  editor schemas, documentation, and tests together. JSON Schema suggestions do
  not set runtime defaults.
- Command discovery depends on the filename patterns in `src/initCommands.ts`.
  For a command change, check its constants, registration, `package.json`
  contributions, menus/keybindings, and `docs/commands.md` as applicable.
- Follow the surrounding code style. TypeScript generally uses two spaces,
  single quotes, and semicolons. Write comments and documentation in English.
  Keep unrelated formatting, refactors, and dependency updates out of a focused
  fix. There is no configured lint or formatter script.
- Add regression coverage for behavior changes. Exercise production code rather
  than a copy of its implementation. In particular, `test/config.spec.js`
  contains a separate Joi schema, so changing only that schema does not test the
  production configuration validator.
- Preserve transfer direction, ignore rules, cancellation, and deletion behavior.
  Use mocked clients and disposable fixtures for automated tests. Generate test
  keys at runtime; never depend on personal credentials or a live server.
- Keep generated `dist/`, `out/`, `node_modules/`, and `*.vsix` files out of
  commits. Update the sources that produce them instead.

## Build and test

Run commands from the repository root. To reproduce the main CI checks after
`npm ci`:

```sh
npx tsc --noEmit -p .
npm run check:engines
npm run compile
npm test -- --runInBand
npm audit --omit=dev
```

These commands check source types, production dependency engine compatibility,
the production webpack bundle, Jest tests, and reported production dependency
vulnerabilities. The audit needs npm registry access. CI runs `npm test` without
the optional `--runInBand`; serial execution can be useful locally.

During development, run the suites relevant to the change, for example:

```sh
npm test -- --runInBand --runTestsByPath test/core/sshClientHop.spec.js
npm test -- --runInBand --runTestsByPath src/fileHandlers/transfer/__tests__/transfer-test.ts
```

Jest discovers `test/**/*.spec.js` and `**/__tests__/*.ts`, as configured in
`package.json`. Its TypeScript preprocessor transpiles without type checking, so
tests do not replace the separate type check. `tsconfig.json` excludes `test/`;
that type-check command does not cover helpers under that directory. See
[test/AGENTS.md](test/AGENTS.md) for mock and fixture conventions.

### Run the integration suite

`npm test` needs no server. A separate suite runs the transfer commands against
disposable FTP and SFTP servers in Docker; it needs a running Docker engine with
Docker Compose:

```sh
npm run test:integration
```

The suite starts the containers of
[test/integration/docker-compose.yml](test/integration/docker-compose.yml),
which listen on `127.0.0.1` only (ports 52222, 52223, 52121 and 52100-52109)
and know a single test account with a fake password. The second SFTP server
(52223) is a bastion that forwards to the first one, for chains of two SSH
connections. Both SSH servers log each message that they receive, so
`test/integration/hostKey.integration.ts` can check that a refused host key
gets no authentication; that file also needs the built command line interface
(see below). It writes local files in a new
temporary folder, and removes the folder and the containers at the end. Set
`PIGEON_IT_KEEP_SERVERS=1` to keep the containers for debugging, then run
`docker compose -f test/integration/docker-compose.yml down --volumes` to remove
them. The images are pinned by digest; to update one, change its digest and
run the suite again. Run this suite for changes to the transfer, sync, connection
or remote file system code. It does not use your SSH configuration, keys, or agent,
and must never point to a real server.

For documentation-only changes, check relative links, examples, referenced paths,
and `git diff --check`; a full application build is unnecessary. The current CI
does not validate Markdown links. For code changes, run type checking and affected
tests; include a production build for changes to imports, command discovery,
activation, dependencies, or bundling. Dependency changes also need the engine
check and full test suite. Run the complete CI sequence before marking a code PR
ready for review when your environment allows it, and report any checks you
could not run.

### Check the core boundary

The code in `src/core` should not depend on VS Code, so that it can later be
used outside the editor. `npm test` runs a check of its imports, which you can
also run alone:

```sh
node scripts/check-core-boundary.js
```

The script parses every `.ts` file in `src/core`, except declaration files
and files under `__tests__`, with the TypeScript compiler and lists its imports, re-exports, `import()` and `require()` calls and
`import('...')` types. It follows the relative ones, compares paths with the
case that is on disk, and stops at a forbidden target: the
`vscode` package, `src/host.ts`, `src/app.ts`, `src/extension.ts`,
`src/initCommands.ts`, or a file under `src/ui/`, `src/modules/`,
`src/commands/` or `src/fileHandlers/`. Other packages are not followed.

The dependencies that exist today are recorded in
[scripts/core-boundary-baseline.json](scripts/core-boundary-baseline.json):

- `contaminated` lists each core file with each forbidden target that it
  reaches;
- `edges` lists the imports of a forbidden target by a file that a core file
  reaches.

The check fails when a core file reaches a forbidden target that is not listed
for it, when an import of a forbidden target is not listed, when a relative
import cannot be resolved, or when an entry is no longer true. A core file
without a forbidden dependency is not listed. When a change removes a
dependency, remove its entries: `node scripts/check-core-boundary.js --print`
prints the current list in the same format. The list should only shrink. An added entry is a new dependency on
the editor and must be explained in the pull request.

The check is static, with these limits:

- It does not prove that a module loads without VS Code. The tests also run
  with the mock of `vscode` in `__mocks__/`. For this reason,
  `test/core/coreLoad.spec.js` loads each core file that the check finds
  without a forbidden dependency in a separate Node.js process, without Jest
  and without `vscode`.
- An import used only for its types counts, although TypeScript removes it
  from the output.
- A new import makes no difference with the recorded list if it adds no pair:
  the core file already reaches every forbidden target that the imported module
  reaches, and every import of a forbidden target behind it is already listed
  in `edges`. The check still fails if a relative import behind it cannot be
  resolved.
- Declaration files (`.d.ts`) are followed when a file imports them, but they
  are not checked on their own. Files other than `.ts`, such as `.js`, are
  followed when a file imports them, but are not checked on their own.
- `require()` and `import()` are followed only with a literal argument.
  `require.context` and JSON files are not followed.

### Build and check the command line interface

The command line interface is a separate package, with its own manifest and
version in [cli/package.json](cli/package.json). It reuses `src/core/` and must
not depend on `vscode`. Its webpack build bundles it, with its dependencies, in
`dist/cli.js`; that file is not part of the VSIX.

```sh
npx webpack --mode production --config webpack.cli.config.js
node test/cli/ssh-servers.js up /tmp/ssh-servers.json
node test/cli/qualification.js --ssh-servers /tmp/ssh-servers.json
node test/cli/mcp-qualification.js --ssh-servers /tmp/ssh-servers.json
node scripts/pack-cli.js --install-check --ssh-servers /tmp/ssh-servers.json
node test/cli/ssh-servers.js down
```

`test/cli/qualification.js` runs the built command as a black box, in
temporary folders with a temporary `HOME`, and checks its outputs, exit codes,
file accesses and the absence of network and process calls. On Linux, add
`--strace` to also check the files opened by each process. `--bin <file>` tests
another build, such as an installed `pigeon`. `--ssh-servers <file>` adds the
cases of `pigeon trust`, `pigeon doctor` and `pigeon plan` that connect,
against the disposable SSH servers that `test/cli/ssh-servers.js` starts (it
writes the fingerprints of their host keys, read with `ssh-keygen` in the
containers); only the addresses of that file may be reached. The cases of
`pigeon plan` also need `docker`, to make their remote files and to compare the
remote trees before and after each run. Without these servers, the cases are
skipped and any connection fails the qualification.

`test/cli/mcp-qualification.js` does the same for `pigeon mcp`, as a client that
writes JSON-RPC lines, mostly against fake peers that it starts itself. The
description of the tools is compared with `test/cli/mcp-tools.json`: after an
intended change, write it again with `--write-reference` and review the
difference. `test/cli/mcp-dns.js` checks the address lookups that cannot be
stopped, in a container whose name server does not answer (its header gives the
command).

The build writes the licenses of the bundled packages to
`dist/THIRD_PARTY_LICENSES`. It fails when a package has no license file: add
its text to `scripts/licenses/`, from the source of that version.

`scripts/pack-cli.js` packs the command with `npm pack` from a staging folder,
checks the files of the archive, and with `--install-check` installs it offline
in a temporary folder and runs both qualifications on the installed binary. Add
`--out <folder>` to keep the archive. It never publishes the package. The unit
tests of the command, in `test/cli/`, run with `npm test`.

### Run the extension manually

Start the webpack development build and leave it running:

```sh
npm run dev
```

Once the build succeeds, use a second terminal in the repository root to launch
an Extension Development Host. Replace the workspace path with an existing,
disposable test folder; the `code` command must be available on your PATH:

```sh
code --new-window --extensionDevelopmentPath="$PWD" /path/to/disposable-workspace
```

See the [VS Code CLI documentation](https://code.visualstudio.com/docs/configure/command-line)
if `code` is unavailable. This terminal workflow avoids the legacy pre-launch
task in `.vscode/tasks.json`. The **Launch Tests** configuration in
`.vscode/launch.json` and `test/index.ts` also belong to the legacy test runner;
use `npm test` for the maintained automated suite.

Disable other installed SFTP extensions that register the same commands in the
test window. Reload the development window after rebuilding to load new code.
For a manual transfer test, use a disposable server directory and test
credentials. Check the affected command, configuration, or Remote Explorer
behavior, plus cancellation or the opposite transfer direction when relevant.
Uploads, downloads, and syncs may overwrite files; sync deletion options may
remove files. Record the scenarios actually exercised in your PR.

### Check packaging when relevant

When changing runtime dependencies, bundled resources, or packaging rules, inspect
[webpack.config.js](webpack.config.js) and [.vscodeignore](.vscodeignore).
`vscode` and `ssh2` are webpack externals, and required runtime files must remain
available in the installed extension.

To build a local VSIX for installation testing:

```sh
npm run package
```

This invokes VSCE, runs the prepublish build, and creates a `.vsix`. Inspect and
test the package when its contents are affected; leave the artifact uncommitted.

To show which packaged files a change affects, for example a refactoring that
must only change the bundle, compare its package with the package of its base.
Build each one from a clean worktree outside the repository, with the same VSCE
version. Replace `<base>`, `<branch>` and `<version>`, for example `4.1.1`.
The commands stop at the first failed step instead of comparing incomplete
packages:

```sh
(
  D=$(mktemp -d) || exit 1
  echo "$D"
  for ref in <base> <branch>; do
    git worktree add --detach "$D/$ref" "$ref" || exit 1
    (cd "$D/$ref" && npm ci && npx --yes @vscode/vsce@<version> package --out "$D/$ref.vsix") || exit 1
    mkdir "$D/$ref-files" && unzip -q "$D/$ref.vsix" -d "$D/$ref-files" || exit 1
  done
  diff -r "$D/<base>-files" "$D/<branch>-files" && echo "The packages have the same files."
)
```

If a step fails or the packages differ, the last message is not printed.

The `diff` output names the files that were added, removed or changed. An added
or removed file is a packaging change to explain. For a refactoring, only
`extension/dist/extension.js` should differ. Then remove the worktrees with
`git worktree remove`, and the folder.
Publishing to the Marketplace or Open VSX is a maintainer release action.
`npm run pub:debug` is a legacy script that force-pushes a remote branch; it must
not be used as a local packaging or validation command.

## Commit messages

Use [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/),
consistent with the repository's recent history:

```text
type(scope): description
```

The scope is optional. Use a short, imperative English description, such as:

```text
fix(ssh): read hop keys from the preceding host
docs: clarify per-hop passphrase configuration
test(sync): cover ignored target files
```

| Type | Use |
| --- | --- |
| `feat` | New user-facing behavior |
| `fix` | Bug correction |
| `docs` | Documentation |
| `refactor` | Restructuring without a behavior change |
| `perf` | Performance improvement |
| `test` | Test coverage or fixtures |
| `build` | Build tooling or packaging |
| `ci` | CI workflow changes |
| `chore` | Other maintenance, including dependency updates |

Use a scope such as `ssh`, `ftp`, `sync`, `config`, `explorer`, or `deps` when it
helps locate the change. Mark an incompatible change with `!` before the colon
or a `BREAKING CHANGE:` footer. Explain the impact and migration in the body:

```text
feat!: require VS Code 1.90

BREAKING CHANGE: Users on older VS Code versions must upgrade before installing.
```

Keep each commit focused. Add a body when the motivation or tradeoffs need more
explanation, and reference a related issue when useful.

## Open a pull request

Target the `main` branch of `kmartin26/pigeon-sync`. Use the same Conventional
Commits format for the PR title so that a squash merge can retain its meaning.

Start the description with the problem and resulting behavior. Include relevant
issue links (`Closes #123` when appropriate), documentation changes, and exact
checks performed. Explain any compatibility impact, migration steps, or remaining
limitations. Keep the description proportionate to the change; there is no
100-character limit.

Before requesting review:

- Keep the diff focused and inspect it for accidental generated files or secrets.
- Add relevant regression tests and update user documentation for behavior changes.
- Report automated checks and manual scenarios, including anything not tested.
- Review the CI results on the PR and investigate failures. The repository also
  configures [CodeQL](.github/workflows/codeql-analysis.yml) and
  [DevSkim](.github/workflows/devskim-analysis.yml) security analysis workflows.

Add follow-up commits when responding to review. You do not need to squash or
rewrite your branch before opening a PR; maintainers can request history cleanup
when needed. Avoid force-pushing during review without coordinating with the
reviewers. Version bumps and release publication should be coordinated with a
maintainer.

## AI coding assistants

[AGENTS.md](AGENTS.md) provides shared repository instructions for AI coding
assistants. Read the applicable scoped instructions in [src](src/AGENTS.md),
[test](test/AGENTS.md), [schema](schema/AGENTS.md), and [docs](docs/AGENTS.md)
when working in those areas. Maintain shared rules in these files without
separate tool-specific copies. This guide remains the source of truth for project
layout, commands, and conventions; the instruction files link to it.

AI-assisted contributions follow the same compatibility, testing, commit, and
review conventions as other changes. Review generated code and verify claims
about tests before submitting. Instruction files provide context; they do not
configure permissions or authorize a commit, push, remote transfer, or release.

