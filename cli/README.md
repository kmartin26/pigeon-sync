# Pigeon Sync CLI

The command line interface of [Pigeon Sync](https://github.com/kmartin26/pigeon-sync).
It reads the `.vscode/sftp.json` of a workspace, as the extension uses it, and
works without VS Code.

It checks a configuration, lists its destinations, and keeps the host keys of
the SSH servers that you trust. Only `pigeon trust` opens a connection, for the
key exchange only, and only when you give no key. No command asks for a
password, reads a private key or transfers files.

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
pigeon trust        [--workspace <folder>] [--context <folder>] [--profile <name>] [--hop 1|2]
                    --fingerprint SHA256:<base64> [--key "<type> <base64>"] [--key-type <type>]
                    [--replace] [--json]
pigeon trust        [--workspace <folder>] [--context <folder>] [--profile <name>] [--hop 1|2]
                    --remove [--json]
pigeon --help | -h  [command]
pigeon --version    [--json]
```

- `config check` checks each target of the configuration.
- `targets` lists the destinations: protocol, each connection with its host,
  port and user, and the remote path. Passwords, passphrases, key paths and the
  raw configuration are never shown.
- `trust` adds the host key of a server to the trust store, once its
  fingerprint matches the one you give (see [Trusting a server](#trusting-a-server)).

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

## Trusting a server

Before a connection, the host key that an SSH server presents must be in the
trust store of the user. `pigeon trust` adds it, after you check its
fingerprint:

1. Get the fingerprint of the server from another channel: its administrator,
   or `ssh-keygen -l -f /etc/ssh/ssh_host_ed25519_key.pub` on the server.
2. Run `pigeon trust --fingerprint SHA256:<base64>` in the workspace. The
   selection must give exactly one SFTP target (`TARGET_AMBIGUOUS` otherwise):
   use `--context` and `--profile`.
3. The command connects to the first server of the target for the key
   exchange only. It closes the connection before any authentication: no user
   name, password, key or agent signature is sent. If the fingerprint of the
   presented key differs, it exits with 3 (`FINGERPRINT_MISMATCH`) and writes
   nothing.

```text
$ pigeon trust --fingerprint SHA256:lC/F7un0lO5hUQcIU4kY1u6hazvA14C4MkBWU6tpRkA
The ssh-ed25519 host key SHA256:lC/F7un0lO5hUQcIU4kY1u6hazvA14C4MkBWU6tpRkA of [sftp.example.com]:2222 is now trusted (~/.config/pigeon-sync/known_hosts).
```

Options:

- `--hop 2` names the server that the first one forwards to. The command does
  not connect to it: give its public key with `--key "<type> <base64>"`, from
  a trusted source (the line of its `.pub` file). `--key` also works for the
  first server, without any connection. The fingerprint must still match.
- `--key-type <type>` asks the server for a key of this type
  (`ssh-ed25519`, `ecdsa-sha2-nistp256`, `ecdsa-sha2-nistp384`,
  `ecdsa-sha2-nistp521` or `ssh-rsa`), when the fingerprint you have is of
  another type than the one that the server presents first.
- The store keeps one key per server and type. A server that presents a key
  of a type already trusted, with another value, gives `HOST_KEY_CHANGED`:
  after you check the new fingerprint, `--replace` replaces every key of the
  server by this one (status `replaced`, even when the store had none).
- `--remove` removes every key of the server (it takes no fingerprint).

With `--json`, the document has `target` (`entry`, `name`, `profile`,
`context`), `endpoint` (`host`, `port`, `hop`, `name` as in the store), `key`
(`type`, `fingerprint`, or `null`), `status` (`added`, `already-trusted`,
`replaced`, `removed` or `not-trusted`), `store` (the file) and, for
`--remove`, `removed` (the number of keys). `FINGERPRINT_MISMATCH` and
`HOST_KEY_CHANGED` errors add `details` with `endpoint` and `presented`
(`type`, `fingerprint`).

### The trust store

- The file `known_hosts` of the `pigeon-sync` folder of your configuration
  folder: `~/Library/Application Support` on macOS, `$XDG_CONFIG_HOME` (or
  `~/.config`) on Linux, `%APPDATA%` on Windows. The extension uses the same
  file when `sftp.hostKeyVerification` is `strict`.
- Neither a workspace nor `sftp.json` can add a key, choose another store or
  turn the verification off.
- The format of OpenSSH `known_hosts`, not hashed, one key per line:
  `host type base64`, or `[host]:port type base64` for a port other than 22.
  Empty lines and lines that start with `#` are ignored. Markers
  (`@revoked`, `@cert-authority`), patterns, hashed names and several names on
  one line are refused. You can edit the file by hand.
- The folder must have the mode 700 and the file 600, both owned by you and
  not symbolic links; the file is 1 MiB at most, and a change that would make
  it larger is refused. Each folder that leads to it from the root, including
  the folders that hold a symbolic link on the way and the folders of its
  target, must belong to you or to root and must not be writable by other users (a folder of root with the
  sticky bit, such as `/tmp`, is accepted), as `sshd` requires for its own
  files. Each symbolic link on the way must also belong to you or to root. On
  macOS, the access control lists of the file and of these folders are
  checked too (with `/bin/ls -lde`, the only program that the command
  starts, and only to read the trust store): an entry that lets another user
  or a group change them, or what a folder creates, is refused. This is checked even when the store does not exist yet, before any
  connection. Missing folders are created with the mode 700, and the store is
  then used at its real path. Otherwise the
  store cannot be used (`TRUST_STORE_INVALID`, exit code 3), and nothing
  connects.
- Changes are written to a temporary file, then renamed. A lock file
  (`known_hosts.lock`) stops concurrent changes: a change that finds it gives
  `TRUST_STORE_LOCKED`. If no command runs, a lock left by a stopped command
  can be removed.
- `~/.ssh/known_hosts` is not read.

### How servers are named

The store names a server as the configuration does: the `host` of the entry
(or the `HostName` of the SSH config for this host), lowercase, and its port.
The second server of a hop is named by the host and port that the first server
forwards to. The name is not resolved: the address that it resolves to is not
compared, as OpenSSH does by default without `CheckHostIP`. A key trusted for
a name is not trusted for its address, and a name that resolves to another
server must present a trusted key. Names with other characters than ASCII
letters, digits, `.`, `_` and `-`, or IPv6 addresses written otherwise than in
hex digits, are refused (`TRUST_ENDPOINT_UNSUPPORTED`), before any conversion
to lower case: the Kelvin sign `K` (U+212A) is not the letter `k`. A line of
the store with such a name makes the store invalid.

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
| `TARGET_AMBIGUOUS` | 2 | `trust`: the selection does not give exactly one target. |
| `TRUST_NOT_SSH` | 2 | `trust`: the target does not use SFTP. |
| `HOP_NOT_FOUND` | 2 | `trust`: the target has no connection of `--hop`. |
| `TRUST_ENDPOINT_UNSUPPORTED` | 2 | `trust`: the store cannot name the server. |
| `FINGERPRINT_MISMATCH` | 3 | `trust`: the key has another fingerprint than the one given. Nothing is written. |
| `HOST_KEY_CHANGED` | 3 | `trust`: the store has another key of the same type for the server. |
| `NETWORK_ERROR` | 3 | `trust`: the connection or the key exchange failed. |
| `TRUST_STORE_INVALID` | 3 | `trust`: the trust store cannot be read or used. |
| `TRUST_STORE_LOCKED` | 3 | `trust`: another change of the trust store is running. |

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
| 3 | Network, authentication or host key error, or a trust store that cannot be used. |
| 64 | Command line error. |

Codes 4 to 6 and 130 are reserved for later versions.

## Security policy

The command reads only the `.vscode/sftp.json` of the workspace, the trust
store, and the files that the policy below allows. The configuration cannot extend this policy.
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

- No transfer. `pigeon trust` is the only command that connects, to the first
  server of one target, for the key exchange only. A target refused by the
  policy (for example with `remote` or more than one hop) gets no connection.
- Chains of more than one hop, and the `remote` key, are not supported.
- No user permissions: the policy is fixed.
- Windows is not qualified. There, the trust store is checked as on other
  systems except for its owner and modes, which Windows does not report.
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
