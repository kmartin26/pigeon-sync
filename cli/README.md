# Pigeon Sync CLI

The command line interface of [Pigeon Sync](https://github.com/kmartin26/pigeon-sync).
It reads the `.vscode/sftp.json` of a workspace, as the extension uses it, and
works without VS Code.

This first version is **offline**: it checks a configuration and lists its
destinations. It opens no connection, asks for no password and never reads a
private key. It does not transfer files.

## Requirements

Node.js 22 or later. The package has no dependencies.

## Install

The package is not published yet. Install it from its archive, in a project or
in a folder of your choice:

```sh
npm install --prefix ~/pigeon-cli ./kmartin26-pigeon-sync-cli-0.1.0.tgz
~/pigeon-cli/node_modules/.bin/pigeon --version
```

## Commands

```text
pigeon config check [--workspace <folder>] [--context <folder>] [--profile <name>] [--json]
pigeon targets      [--workspace <folder>] [--context <folder>] [--profile <name>] [--json]
pigeon --help | -h  [command]
pigeon --version    [--json]
```

- `config check` checks each target of the configuration.
- `targets` lists the destinations: protocol, each connection with its host,
  port and user, and the remote path. Passwords, passphrases, key paths and the
  raw configuration are never shown.

A *target* is an entry without profiles, or one profile of an entry with
profiles. An entry with profiles is only used through its profiles.

### Finding the workspace

- With `--workspace <folder>`, the configuration is `<folder>/.vscode/sftp.json`.
  The folder must exist; no other folder is searched.
- Without it, the command looks for `.vscode/sftp.json` in the current folder,
  then in each parent folder up to the root of the Git repository (the first
  folder with a `.git`). Outside a Git repository, only the current folder is
  searched.
- The workspace is then replaced by its real path (symbolic links resolved).
- A `.vscode` folder is never followed out of its folder: a `.vscode` that is a
  link to another place, even a missing one, is a configuration that cannot be
  read (`CONFIG_UNREADABLE`), and the search stops there.
- No configuration found: error `CONFIG_NOT_FOUND`, exit code 2.

### Selecting targets

- `--context <folder>` keeps the entries whose local folder (`context`) is this
  folder, relative to the workspace or absolute. Folders are compared by their
  real paths. No such entry: `CONTEXT_NOT_FOUND`.
- `--profile <name>` keeps this profile of the selected entries. No such
  profile: `PROFILE_NOT_FOUND`.
- Without `--profile`, every profile is listed. **No profile is chosen
  implicitly**: `defaultProfile` is only marked (`isDefaultProfile`).

### Command line errors

Unknown options, unknown commands, missing or empty values, repeated options,
`--` and incompatible options (`--help` or `--version` with other options or a
command) are errors with exit code 64. The messages never repeat the value of
an argument.

## Output

The text output is for people. Control characters and bidirectional marks of
the configuration are shown escaped (`\u{001b}`).

With `--json`, the command writes one JSON document on one line on stdout,
and nothing on stderr. Without `--json`, errors that stop the command go to
stderr.

Every document has `schemaVersion` (1), `command`, `ok` and `exitCode`.

```json
{"schemaVersion":1,"command":"targets","ok":true,"exitCode":0,
 "workspace":"/work/site","configFile":"/work/site/.vscode/sftp.json",
 "targets":[{"entry":0,"name":"site","context":".","localPath":"/work/site",
   "profile":"prod","isDefaultProfile":true,"status":"ok",
   "destination":{"id":"sha256:…","protocol":"sftp",
     "chain":[{"host":"web.example.com","port":22,"username":"deploy"}],
     "remotePath":"/var/www/site"},
   "warnings":[]}],
 "problems":[]}
```

- A target has `status` `ok` with a `destination` (only for `targets`), or
  `error` with an `error` `{code, message}`.
- `problems` lists the entries that give no target (for example an entry that
  is not an object, or a context folder outside the workspace).
- `config check` adds `summary` `{targets, valid, invalid, problems}`.
- An error that stops the command gives `{schemaVersion, command, ok:false,
  exitCode, error:{code, message}}`.
- `destination.id` identifies a destination: two configurations with the same
  protocol, connections and remote path have the same id. In a hop, a port
  written as a string (`"2222"`) and as a number (`2222`) gives the same id;
  an absent port, or `0` for a direct connection, is the default port (22 for
  SFTP, 21 for FTP).

### Error and warning codes

| Code | Exit code | Meaning |
| --- | --- | --- |
| `USAGE` | 64 | Invalid command line. |
| `NODE_UNSUPPORTED` | 1 | Node.js older than 22. |
| `INTERNAL_ERROR` | 1 | Unexpected error (fixed message, `command` may be `null`). |
| `WORKSPACE_NOT_FOUND` | 2 | The folder of `--workspace` does not exist or is not a folder, or the current folder cannot be read. |
| `CONFIG_NOT_FOUND` | 2 | No `.vscode/sftp.json` found. |
| `CONFIG_UNREADABLE` | 2 | The configuration file is outside the workspace, not a regular file, too large or unreadable. |
| `CONFIG_INVALID_JSON` | 2 | The configuration is not valid JSON. |
| `CONTEXT_NOT_FOUND` | 2 | No valid entry has the folder of `--context`. |
| `PROFILE_NOT_FOUND` | 2 | No selected entry has the profile of `--profile`. |
| `CONFIG_INVALID` | 2 | In a target or an entry problem: the entry or the target is invalid. |
| `ACCESS_REFUSED` | 2 | In a target or an entry problem: the security policy refuses an access. |
| `REMOTE_UNSUPPORTED` | 2 | In a target: the `remote` key is used. |
| `HOP_CHAIN_UNSUPPORTED` | 2 | In a target: more than one hop. |

Warnings of a target (they do not change the exit code):

| Code | Meaning |
| --- | --- |
| `SSH_CONFIG_MISSING` | The SSH config file named by `sshConfigPath` does not exist; an empty one is used, as the extension does. |
| `CONFIG_CONFLICT` | Two options of the entry conflict; the resolution keeps one of them. |
| `RESOLUTION_WARNING` | The resolution reported another warning (its text is not shown). |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success. |
| 1 | Internal error, or Node.js older than 22. |
| 2 | Configuration error: no configuration, invalid configuration, a target or an entry with an error, a refused access. |
| 64 | Command line error. |

Codes 3 to 6 and 130 are reserved for later versions.

## Security policy

The command reads only the `.vscode/sftp.json` of the workspace and the files
that the policy below allows. The configuration cannot extend this policy.
There is no user setting for it in this version.

| Configuration | Allowed | Otherwise |
| --- | --- | --- |
| `.vscode/sftp.json` | A regular file in the workspace (real path), 1 MiB at most | `CONFIG_UNREADABLE` |
| `context` | A folder in the workspace (real path) | `ACCESS_REFUSED` |
| `ignore` file | An existing regular file in the workspace, 1 MiB at most, without a private key | `ACCESS_REFUSED` |
| `sshConfigPath` | `~/.ssh/config`, or a file in the workspace, by an absolute path or `~/`, 1 MiB at most, without a private key. A missing `~/.ssh/config` is an empty one; another missing file gives `SSH_CONFIG_MISSING`. | `ACCESS_REFUSED` |
| `privateKeyPath`, `localPrivateKeyPath` of a hop, `IdentityFile` of the SSH config | A path in `~/.ssh`. The file is never opened. The `privateKeyPath` of a hop, read on the preceding server, is not checked. | `ACCESS_REFUSED` |
| `agent` | The value of `SSH_AUTH_SOCK` | `ACCESS_REFUSED` |
| Environment variables | `SSH_AUTH_SOCK` only | `ACCESS_REFUSED` |
| `remote` | Not supported | `REMOTE_UNSUPPORTED` |
| `hop` | One SSH hop at most | `HOP_CHAIN_UNSUPPORTED` |

- Paths are compared by their real paths: each symbolic link is followed, and
  a link that leads out of the allowed folder is refused.
- A path named by the configuration is never looked at outside the allowed
  folders, so it cannot reach an automounted or network folder. It may still
  go through the links of your home folder, `~/.ssh`, `~/.ssh/config` and the
  workspace as you named it: with `--workspace`, or as the current folder that
  your shell keeps in `$PWD` (used only when it names the current folder).
- An absolute path of the configuration must name the workspace by its real
  path or as you named it: another link to it, or another letter case on a
  case-insensitive disk, is refused.
- Files are opened without following a final link, and must be regular files:
  a FIFO or a device is refused.
- Refusals name the folder or the file, except for private keys, agents and
  environment variables.

## Limitations

- Offline only: no connection, no transfer.
- Chains of more than one hop, and the `remote` key, are not supported.
- No user permissions: the policy is fixed.
- Windows is not qualified.
- The check of the Node.js version runs only if the bundle loads.
- The checks of a path and the opening of a file are separate steps. The
  opened file is compared with the checked one, and the real path of each
  folder is checked before it is used, but another process that can change the
  folders of the workspace while the command runs can still race with these
  checks.
- A file named as an ignore file is read (and refused if it holds a private
  key).
- The license notices of the bundled dependencies are not included in the
  archive yet.

## License

MIT
