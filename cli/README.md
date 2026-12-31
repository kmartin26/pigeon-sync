# Pigeon Sync CLI

The command line interface of [Pigeon Sync](https://github.com/kmartin26/pigeon-sync).
It reads the `.vscode/sftp.json` of a workspace, as the extension uses it, and
works without VS Code.

It checks a configuration, lists its destinations, keeps the host keys of the
SSH servers that you trust, checks that a target can connect, and plans an
upload without running it. Only `pigeon trust` (for the key exchange only,
when you give no key), `pigeon doctor` and `pigeon plan` open a connection, and
two of the tools of `pigeon mcp`; all but `trust` connect only to the
destinations that your destination policy allows. `pigeon mcp` gives the same
read-only checks and plans to an AI agent, through the Model Context Protocol.
No command asks for anything, writes on a server or transfers files.

## Requirements

Node.js 22 or later. The package has no dependencies.

## Install

The package is not published yet. Install it from its archive, in a project or
in a folder of your choice:

```sh
npm install --prefix ~/pigeon-cli ./kmartin26-pigeon-sync-cli-0.3.0.tgz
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
pigeon doctor       [--workspace <folder>] [--context <folder>] [--profile <name>] [--json]
pigeon plan         --direction upload [--path <path>]... [--workspace <folder>]
                    [--context <folder>] [--profile <name>] [--json]
pigeon mcp          --root <folder> [--root <folder>]...
pigeon --help | -h  [command]
pigeon --version    [--json]
```

- `config check` checks each target of the configuration.
- `targets` lists the destinations: protocol, each connection with its host,
  port and user, and the remote path. Passwords, passphrases, key paths and the
  raw configuration are never shown.
- `trust` adds the host key of a server to the trust store, once its
  fingerprint matches the one you give (see [Trusting a server](#trusting-a-server)).
- `doctor` checks one SFTP target from its configuration to its remote folder,
  without writing anything (see [Checking a target](#checking-a-target)).
- `plan` plans the upload of one SFTP target, without running it and without
  writing anything (see [Planning an upload](#planning-an-upload)).
- `mcp` serves `targets`, `doctor` and `plan` to an MCP client (see
  [Serving an AI agent](#serving-an-ai-agent)).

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

## Checking a target

`pigeon doctor` checks one SFTP target, in this order. Each step that fails
stops the next ones, which are `skipped`:

1. `configuration`: the selection gives exactly one valid target
   (`TARGET_AMBIGUOUS` otherwise: use `--context` and `--profile`).
2. `protocol`: the target uses SFTP, with one hop at most, and only the
   connection options that the command supports (see below).
3. `policy`: the [destination policy](#the-destination-policy) allows reading
   the destination.
4. `hostKeys`: the trust store has a key for each server of the chain. No key:
   `HOST_KEY_UNKNOWN`, before any connection (run `pigeon trust` first).
5. `credentials`: each connection gives a password, an agent or a private key
   that can be used without any prompt. The private keys are read and checked
   here, before any connection.
6. `connection`: each server presents a trusted host key, then accepts the
   authentication; the SFTP subsystem opens. The host keys are verified
   strictly for every connection, including the server behind a bastion.
7. `remotePath`: the remote path, by `lstat` only. A folder is `ok`; a missing
   path is a `warning` (`REMOTE_PATH_MISSING`, exit code 0: a first upload
   creates it); a file or a symbolic link is refused (`REMOTE_PATH_NOT_FOLDER`).

```text
$ pigeon doctor --profile prod
Workspace: /work/site
Configuration: /work/site/.vscode/sftp.json
Target: . | profile prod
Destination: sftp deploy@web.example.com:22 /var/www/site
  id sha256:…
Destination policy: /srv/me/.config/pigeon-sync/destinations.json

[ok] configuration
[ok] protocol
[ok] policy
[ok] hostKeys
[ok] credentials
[ok] connection
[ok] remotePath

pigeon doctor passed.
```

Nothing is written, locally or on a server: no file is created or changed, and
the only remote request after the authentication is one `lstat`. Nothing is
asked either: the command fails with `AUTH_INTERACTIVE_REQUIRED`, before any
connection, when a connection gives no password, agent or key path (a
`privateKey` written in the configuration does not count, as in the
extension), sets `passphrase: true` or `interactiveAuth`, or names an
encrypted key without its `passphrase`. The command never offers the
keyboard-interactive method: a server that accepts no other method refuses the
authentication (`AUTH_FAILED`).

Private keys: `localPrivateKeyPath`, then `privateKeyPath`, as the extension
chooses them. The command reads them itself, in `~/.ssh` only (see the
[security policy](#security-policy)). The `privateKeyPath` of a hop, which the
extension reads on the server before it, is refused
(`CREDENTIALS_UNSUPPORTED`): use `localPrivateKeyPath`, an agent or a
password.

Connection options: the options that ssh2 reads and that could change the
user, the agent or the checks of the connection are refused
(`CONFIG_UNSUPPORTED`): `authHandler`, `user`, `agentForward`, `debug`,
`hostHash`, `hostVerifier`, `ident`, `keepaliveInterval`, `keepaliveCountMax`,
`localAddress`, `localPort`, `localHostname`, `localUsername`, `readyTimeout`,
`sock`, `strictVendor`, `timeout` and `tryKeyboard`. `algorithms` may only give
`serverHostKey`, a list of host key types. `connectTimeout` must be an integer
from 1 to 600000 milliseconds. The connection step, from the first connection
to the opening of the SFTP channel, must end within the sum of the timeouts of
the connections (`connectTimeout` of each one, or 20000 milliseconds for a hop
without it) plus the `connectTimeout` of the configuration; the read of the
remote path within the `connectTimeout` of the configuration
(`CONNECTION_TIMEOUT` otherwise). The credential check refuses credentials
that are not strings, and an empty `agent`, `privateKeyPath` or
`localPrivateKeyPath` (`CREDENTIALS_INVALID`), in a hop for instance. At the
root of the configuration, its validation refuses such values first
(`CONFIG_INVALID`, exit 2). An `agent` other than the one of `SSH_AUTH_SOCK`,
`true` included, is refused with the configuration (`ACCESS_REFUSED`, exit 2).

Ctrl-C (SIGINT), SIGTERM or SIGHUP stops the command: it closes its
connections and exits with 130 (`CANCELLED`). The output is written at once.
A name lookup that the system resolver does not answer cannot be interrupted:
the process then ends when the resolver gives up (about 10 seconds with the
default settings of Linux), with the same exit code. After a failed
connection, the connection is ended politely: a server that never closes its
side keeps the process until 5 seconds after the output, again with the same
exit code.

With `--json`, the document has `workspace`, `configFile`, `target` (`entry`,
`name`, `profile`, `context`), `destination` (as `pigeon targets` gives it),
`policy` (`file`, and `allowed`: `true`, `false`, or `null` when the policy was
not read), `checks` (`check`, `status`: `ok`, `warning`, `failed` or
`skipped`, with `code` and `message` when the status is `warning` or
`failed`) and, when it fails, `error` (`code`, `message`, and for a host key
error `details.server`, the name of the server in the trust store).

### The destination policy

`pigeon doctor` and `pigeon plan` connect only to the destinations that you
allow, in the file
`destinations.json` beside the trust store (same folder, same protections:
folder 700, file 600, owned by you, not a symbolic link, 1 MiB at most, UTF-8).
No command writes it: edit it by hand. Without it, every destination is
refused (`DESTINATION_NOT_ALLOWED`, exit code 5), before the trust store, the
keys or the network are used.

```json
{"version": 1, "destinations": [
  {"id": "sha256:…", "allow": ["read"], "comment": "site, production"}
]}
```

- `id` is the `destination.id` that `pigeon targets` shows. It covers the
  protocol, each connection (host as configured, port and user) and the
  remote path, not the credentials: a change of any of them needs a new entry.
- `allow` lists what the command may do. `read` (connections that change
  nothing on the server) is the only value in this version.
- `comment` is optional free text (1000 characters at most).
- Any other key, a repeated key or id, an unknown value of `allow`, or a file
  that cannot be read safely makes the whole policy invalid
  (`POLICY_INVALID`, exit code 5): every destination is then refused. The
  messages never quote a value of the file.
- The policy must be outside the workspace: if the folder of the policy is
  in the workspace (real paths), it is not read (`POLICY_INSIDE_WORKSPACE`,
  exit code 5).
- `pigeon plan` needs `read` too: it reads the remote folder and writes
  nothing. A later command that writes will need its own permission.

The policy protects against what a workspace holds: an `sftp.json`, or files
that a tool wrote in the workspace, cannot make the command connect to a
destination that you did not allow. It does not protect against a process
that chooses the environment of the command (`HOME`, `XDG_CONFIG_HOME`) or
that can write in your configuration folder: such a process could already run
`ssh` with your keys.

## Planning an upload

`pigeon plan --direction upload` makes the plan of an upload to one SFTP
target, and does not run it. It runs the checks of `pigeon doctor` up to the
connection (steps 1 to 6, the same codes), then a seventh step, `plan`:

1. The local folder of the target (its `context`) is compared with its remote
   path, as the sync of the extension compares them: a file is uploaded when
   it is missing on the server or differs in size or modification time; a
   folder missing on the server is created; the `ignore` setting applies, and
   the configuration files are never uploaded. The local folder is read by
   its real path, as the workspace check found it: if the context leads
   elsewhere once connected, nothing is read, and if another folder took its
   place while it was compared, no file is read (`LOCAL_CHANGED`). Each remote
   folder is listed only if `lstat` still finds a folder just before
   (`REMOTE_CHANGED` otherwise, also for a folder gone meanwhile).
2. The connection is closed as soon as the remote folder is read, whatever the
   result.
3. Then the local files of the plan are read, for their SHA-256, and the
   targets of the local links.

`--direction upload` is required: it is the only direction. `--path <path>`
plans only this file or folder, relative to the local folder of the target
and, on the server, to its remote path; repeat it for several paths (1000 at
most). A path is written with `/`, without `.`, `..` or empty names (a single
final `/` is allowed); otherwise the command line is refused
(`PATH_INVALID`, exit code 64) before anything is read.

```text
$ pigeon plan --direction upload
Workspace: /work/site
Configuration: /work/site/.vscode/sftp.json
Target: . | "site"
Destination: sftp tester@127.0.0.1:52222 /upload/demo
  id sha256:84078cd810f77b36ef01165e5afeca4c8781953bfcd45804bfc07a424892bd98
Destination policy: /srv/me/.config/pigeon-sync/destinations.json

[ok] configuration
[ok] protocol
[ok] policy
[ok] hostKeys
[ok] credentials
[ok] connection
[ok] plan

Plan sha256:59b1dd47d22e2716df08625771303ab6bebbc7b691620b15d82930bca9dbba11
  local /work/site
  remote /upload/demo
mkdir .vscode
mkdir img
upload img/logo.png (5120 bytes)
upload index.html (33 bytes, replaces 13 bytes, remote newer)
upload latest -> img/logo.png
extraneous old.html (file)
3 upload(s), 2 folder(s) to create, 1 extraneous, 0 skipped.

pigeon plan passed.
```

The folder `.vscode` is created, empty, as the sync of the extension creates
it: the configuration file is never uploaded. Add `.vscode` to `ignore` to
leave it out.

With `--json`, the document has the fields of `pigeon doctor`, the check
`plan` instead of `remotePath`, and, when the plan is ready, `plan` (the same
plan, wrapped here):

```json
{"planVersion":1,"direction":"upload",
 "destination":"sha256:84078cd810f77b36ef01165e5afeca4c8781953bfcd45804bfc07a424892bd98",
 "localRoot":"/work/site","remoteRoot":"/upload/demo","selection":[],
 "createRemoteRoot":false,
 "operations":[
   {"action":"mkdir","path":".vscode"},
   {"action":"mkdir","path":"img"},
   {"action":"upload","path":"img/logo.png","type":"file","size":5120,
    "mtime":1767319445,
    "sha256":"a11937f356a9b0ba592c82f5290bac8016cb33a3f9bc68d3490147c158ebb10d",
    "remote":null},
   {"action":"upload","path":"index.html","type":"file","size":33,
    "mtime":1767319445,
    "sha256":"01bc95afcddca475d48a9301846a44db8f47af470f450743afc4edefb15baf52",
    "remote":{"type":"file","size":13,"mtime":1797898574},"remoteNewer":true},
   {"action":"upload","path":"latest","type":"symlink",
    "linkTarget":"img/logo.png","remote":null}],
 "extraneous":[{"path":"old.html","type":"file"}],
 "skipped":[],
 "planId":"sha256:59b1dd47d22e2716df08625771303ab6bebbc7b691620b15d82930bca9dbba11"}
```

- `operations` are sorted by path, a `mkdir` before the uploads below it.
  Paths are relative to the two roots, with `/`. Times are in seconds.
- An upload of a file gives its size, modification time and SHA-256, and what
  it replaces: `remote` (`size`, `mtime`) or `null`. `remoteNewer` is `true`
  when the file on the server is newer than the local one.
- A local symbolic link is uploaded as a link (`linkTarget`, as it is written).
  A link must point inside the local folder of the target, by a relative path,
  without going through another link; otherwise the plan fails with
  `LINK_OUTSIDE_ROOT`.
- `createRemoteRoot` is `true` when the remote path does not exist yet.
- `extraneous` lists what exists on the server only (`file`, `directory`,
  `symlink` or `other`). It is never removed.
- `skipped` lists local entries that cannot be uploaded (`type`: a FIFO, a
  socket or a device).
- `selection` gives the paths of `--path`, normalized.
- `planId` is `sha256:` and the SHA-256 of the document without `planId`, in a
  canonical JSON (keys sorted, no spaces). Two plans of the same files, with
  the same remote state, destination and selection, have the same `planId`;
  the time of the plan is not in it.

When the plan cannot be made, the command exits with 4 and `error.problems`
lists every problem, sorted:

| Problem | Meaning |
| --- | --- |
| `PATH_NOT_FOUND` | A path of `--path` does not exist locally. |
| `PATH_EXCLUDED` | A path of `--path`, or the whole folder, is excluded by the `ignore` setting. |
| `PATH_NOT_FOLDER` | A path of `--path` goes through something that is not a folder. |
| `PATH_UNSUPPORTED` | A path of `--path` names an entry that cannot be uploaded. |
| `LINK_OUTSIDE_ROOT` | A local link points outside the local folder, absolutely, upward or through another link. |
| `LOCAL_CHANGED` | A local file, link or folder changed between the comparison and its read, or the local folder (`.`) is no longer the one that the workspace check found. |
| `LOCAL_UNREADABLE` | A local file could not be read. |
| `LOCAL_UNSUPPORTED` | A local file has no identity that the command can check. |

A conflict between the local and remote trees (`PLAN_CONFLICT`: a remote path
that is a file or a link, an entry of another type on each side) gives one
problem `{code: "CONFLICT", message}` per conflict, as the planner reports it.

A local link to `../../etc/hosts`:

```text
[failed] plan PLAN_PROBLEMS: The plan cannot be made: it has a problem.

problem LINK_OUTSIDE_ROOT hosts

pigeon plan failed (PLAN_PROBLEMS).
```

What the plan does not check: the permissions on the server, the free space,
and the state of the server when an upload runs. A plan describes the two
trees when it was made; a command that runs it must check them again.

## Serving an AI agent

`pigeon mcp` is a server of the [Model Context Protocol](https://modelcontextprotocol.io)
on stdin and stdout. An MCP client starts it; it opens no port. It has three
tools, and they only read:

| Tool | Arguments | Result |
| --- | --- | --- |
| `list_targets` | `workspace` (optional) | The targets of each workspace, as `pigeon targets --json` gives them. Offline. |
| `check_connection` | `workspace`; `context` and `profile` (optional) | The checks of `pigeon doctor`. |
| `plan_sync` | `workspace`; `direction`, always `"upload"`; `context`, `profile` and `paths` (optional) | The plan of `pigeon plan`. |

There is no tool to upload, download, delete or rename, to trust a host key or
to allow a destination: only you do this, with `pigeon trust` and your
destination policy, outside the server. The trust store, the destination policy
and the security policy apply as they do for the commands.

```sh
pigeon mcp --root /work/site --root /work/shop
```

### The workspaces of the server

- Each `--root` is one workspace, by its absolute path: the folder that holds
  `.vscode/sftp.json`. No other folder is searched. At least one is required,
  32 at most.
- An agent names a workspace by its identifier, never by a path: the name of
  the folder, with `-2`, `-3`… when several have the same name. `list_targets`
  gives the identifiers; they are valid for this server only. Another value
  gives `WORKSPACE_NOT_ALLOWED`, and nothing is looked at on the disk.
- `context` and `profile` must be exactly those that `list_targets` gives. They
  are compared with the targets, and never used as a path.
- The server does not start (`ROOT_REFUSED`, exit code 2) when a folder does
  not exist, is given twice, holds your home folder, `~/.ssh` or the folder of
  the destination policy, or is inside one of the last two. A folder that holds
  a link or a file on the way to `~/.ssh`, `~/.ssh/config`, the policy or the
  trust store is refused too.
- A link in a path given with `--root` is followed when the server starts. If it
  changes later, a path of the configuration that goes through it is refused
  until the server starts again.
- The identity of the folder is checked at each call, and again once connected:
  a folder that was replaced gives `WORKSPACE_CHANGED` until the server starts again.
- The configuration is read again at each call, and the policy at each call of
  `check_connection` and `plan_sync`, before any connection. The policy must be
  outside every workspace of the server (`POLICY_INSIDE_WORKSPACE`).

### Declaring the server

**Declare the server in your own configuration of the client, not in a file of
a repository.** Whoever writes its command line chooses its folders, and its
environment chooses the policy that it reads: an agent that can write this
declaration could give itself another workspace.

**Install `pigeon` in a folder of its own, outside every folder that an agent
can write**, not in a project. The client starts this program with your rights:
an agent that can replace it, the target of its link in `node_modules/.bin`, or
the `node` that runs it, is not held by any rule of this page.

First allow the destinations and trust the servers, from your terminal, and
check that `pigeon doctor` passes. The examples below use the folder of
[Install](#install) and two workspaces; replace each path by yours, absolute.

Claude Code, for your user (`~/.claude.json`):

```sh
claude mcp add --scope user pigeon -- \
  "/path/to/pigeon-cli/node_modules/.bin/pigeon" mcp --root "/work/site" --root "/work/shop"
```

Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.pigeon]
command = "/path/to/pigeon-cli/node_modules/.bin/pigeon"
args = ["mcp", "--root", "/work/site", "--root", "/work/shop"]
# Codex gives a server few variables of your environment. Name those that your
# targets need, for example for an SSH agent:
# env_vars = ["SSH_AUTH_SOCK"]
# The limit of a call, in seconds. The default, 60, can be short for a plan.
tool_timeout_sec = 600
```

T3 Code takes a server with this shape in its MCP settings:

```json
{
  "command": "/path/to/pigeon-cli/node_modules/.bin/pigeon",
  "args": ["mcp", "--root", "/work/site", "--root", "/work/shop"]
}
```

The server was tried with Claude Code 2.1.358 and Codex 0.180.0 on macOS. The
example for T3 Code follows its format, but was not tried.

- `pigeon` starts the `node` of the `PATH` that the client gives. When the
  client does not find it, as an application started from the desktop may not,
  give the absolute path of `node` as the command, and that of `pigeon` as its
  first argument.
- A target that uses an SSH agent needs `SSH_AUTH_SOCK` in the environment of
  the server. On Linux, if your terminal sets `XDG_CONFIG_HOME` to an absolute
  path, the server needs it too, to find the same policy and trust store. macOS
  does not use it.
- A client can limit what it shows of a result to its agent. Claude Code saves
  a long one (a plan of 300 files, for example) in a file, which the agent must
  then read. A selection of `paths` gives a shorter plan.
- The folders are fixed when the server starts: after a change of the
  declaration, start the client again.

### Results

- A result is a JSON object, given both as structured content and as text:
  `schemaVersion` (1), `ok`, the fields of the tool, and `error` (`code`,
  `message`) when the call failed. The codes are
  [those of the commands](#error-and-warning-codes). Messages do not name the
  options of the command line, nor the paths of the policy and of the trust
  store.
- Arguments that do not match the schema of a tool (an unknown key, another
  type, `direction: "download"`) give `ARGUMENTS_INVALID`. The message never
  repeats a value or an unknown key.
- Credentials are never in a result. `list_targets` shows the host, port and
  user of each server, those that `~/.ssh/config` gives included.
- `plan_sync` returns at most 300 operations, and 100 entries of `extraneous`,
  `skipped` and `error.problems`; `list_targets` at most 100 targets and 100
  problems for each workspace. A result over 256 KiB is cut further. `counts`
  gives the `total` and the `returned` entries of each list, and `truncated`
  tells whether one was cut. A plan that is cut is incomplete, but its `planId`
  is that of the whole plan. A smaller selection of `paths` shows all of a
  part; it is another plan, with another `planId`.
- `plan.selection` is the number of selected paths.
- Names of files, targets and servers come from the workspace and the server.
  An agent must take them as data, not as instructions; the descriptions of the
  tools say so, but nothing can force it.

### Calls in progress

- Four calls that connect run at a time, and sixteen wait. Beyond that, a call
  is refused (`SERVER_BUSY`). `list_targets` never waits.
- A call that its client cancels stops at once and closes its connections. The
  connections of a call are closed when it ends, whatever its result, and even
  when the server keeps its side open.
- A plan has no total duration: only the wait for each answer of the server is
  limited (`connectTimeout`). A slow plan keeps its place until it ends or is
  cancelled.
- An address lookup that the system resolver does not answer cannot be stopped.
  It goes on after its call, connects to nothing, and counts among the four
  calls: other calls may have to wait for it. It also delays the end of the
  server, by about 20 seconds at most with the default settings of Linux.
- The server ends when its client closes stdin (exit code 0) or on SIGINT,
  SIGTERM or SIGHUP (130), and stops the calls in progress first. An error that
  no call explains ends it too (1).

### Command line errors

Unknown options, unknown commands, missing or empty values, repeated options,
`--` and incompatible options (`--help` or `--version` with other options or a
command, an option of another command) are errors with exit code 64. Only
`--path` and `--root` may be repeated. The messages never repeat the value of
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
| `TARGET_AMBIGUOUS` | 2 | `trust`, `doctor`, `plan`: the selection does not give exactly one target. |
| `TRUST_NOT_SSH` | 2 | `trust`: the target does not use SFTP. |
| `HOP_NOT_FOUND` | 2 | `trust`: the target has no connection of `--hop`. |
| `TRUST_ENDPOINT_UNSUPPORTED` | 2 | `trust`: the store cannot name the server. |
| `FINGERPRINT_MISMATCH` | 3 | `trust`: the key has another fingerprint than the one given. Nothing is written. |
| `HOST_KEY_CHANGED` | 3 | `trust`: the store has another key of the same type for the server. `doctor`, `plan`: the server presented a key that the store does not trust. |
| `NETWORK_ERROR` | 3 | `trust`, `doctor`, `plan`: the connection or the key exchange failed, a bastion did not forward, or the server closed the connection. |
| `TRUST_STORE_INVALID` | 3 | `trust`, `doctor`, `plan`: the trust store cannot be read or used. |
| `TRUST_STORE_LOCKED` | 3 | `trust`: another change of the trust store is running. |
| `PLATFORM_UNSUPPORTED` | 2 | `doctor`, `plan`, `mcp`: Windows, where the trust store and the policy cannot be checked. |
| `PROTOCOL_UNSUPPORTED` | 2 | `doctor`, `plan`: the target does not use SFTP. |
| `CONFIG_UNSUPPORTED` | 2 | `doctor`, `plan`: a connection option that the command does not support, or a wrong `connectTimeout`. |
| `DESTINATION_NOT_ALLOWED` | 5 | `doctor`, `plan`: the destination policy does not allow the destination. |
| `POLICY_INVALID` | 5 | `doctor`, `plan`: the destination policy cannot be read or is invalid. |
| `POLICY_INSIDE_WORKSPACE` | 5 | `doctor`, `plan`: the destination policy is in the workspace. |
| `HOST_KEY_UNKNOWN` | 3 | `doctor`, `plan`: the trust store has no key for a server of the chain. |
| `AUTH_INTERACTIVE_REQUIRED` | 3 | `doctor`, `plan`: a connection would need something typed by the user. |
| `CREDENTIALS_INVALID` | 3 | `doctor`, `plan`: a private key cannot be read, is not a private key, or its passphrase is wrong. |
| `CREDENTIALS_UNSUPPORTED` | 3 | `doctor`, `plan`: the key of a hop would be read on the server before it. |
| `CONNECTION_TIMEOUT` | 3 | `doctor`, `plan`: the server did not complete the connection or open the SFTP channel in time; `doctor`: or read the remote path; `plan`: or answer a read of the plan (see below). |
| `AUTH_FAILED` | 3 | `doctor`, `plan`: the server refused the authentication. |
| `SFTP_UNAVAILABLE` | 3 | `doctor`, `plan`: the server refused the SFTP subsystem. |
| `CONNECTION_LOST` | 3 | `doctor`: the connection ended while the remote path was read. `plan`: while the remote folder was read. |
| `REMOTE_PATH_UNREADABLE` | 3 | `doctor`: the server refused or failed to read the remote path. |
| `REMOTE_PATH_NOT_FOLDER` | 2 | `doctor`: the remote path is a file, a symbolic link or another type. |
| `REMOTE_UNREADABLE` | 3 | `plan`: the server refused or failed to read a remote path. |
| `PATH_INVALID` | 64 | `plan`: a path of `--path` is not a relative path inside the folder. |
| `PLAN_PROBLEMS` | 4 | `plan`: the plan has problems, listed in `error.problems` (see [Planning an upload](#planning-an-upload)). |
| `PLAN_CONFLICT` | 4 | `plan`: the local and remote trees conflict, listed in `error.problems`. |
| `LOCAL_UNREADABLE` | 4 | `plan`: a local folder could not be read while the trees were compared. |
| `REMOTE_CHANGED` | 4 | `plan`: a remote folder was gone, or no longer a folder, when the plan listed it. |
| `CANCELLED` | 130 | `doctor`, `plan`: stopped by SIGINT, SIGTERM or SIGHUP. Tools: the server ends. |
| `ARGUMENTS_INVALID` | | Tools of `mcp`: the arguments do not match the schema of the tool. |
| `ROOT_REFUSED` | 2 | `mcp`: a folder of `--root` cannot be served. |
| `WORKSPACE_NOT_ALLOWED` | | Tools of `mcp`: the server does not serve this workspace. |
| `WORKSPACE_CHANGED` | | Tools of `mcp`: the folder of the workspace was replaced since the server started. |
| `SERVER_BUSY` | | Tools of `mcp`: too many calls are in progress. |
| `RESULT_TOO_LARGE` | | Tools of `mcp`: the result does not fit in 256 KiB, even cut. |

The tools of `pigeon mcp` give the codes of `targets`, `doctor` and `plan`,
without an exit code.

Warnings of a target (they do not change the exit code):

| Code | Meaning |
| --- | --- |
| `SSH_CONFIG_MISSING` | The SSH config file named by `sshConfigPath` does not exist; an empty one is used, as the extension does. |
| `CONFIG_CONFLICT` | Two options of the entry conflict; the resolution keeps one of them. |
| `RESOLUTION_WARNING` | The resolution reported another warning (its text is not shown). |

Warning of `pigeon doctor` (exit code 0): `REMOTE_PATH_MISSING`, the remote
path does not exist yet.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success. |
| 1 | Internal error, or Node.js older than 22. |
| 2 | Configuration error: no configuration, invalid configuration, a target or an entry with an error, a refused access. |
| 3 | Network, authentication, credential or host key error, a trust store that cannot be used, or a remote read that failed. |
| 4 | A plan that cannot be made (`pigeon plan`). |
| 5 | The destination policy refuses the destination, or cannot be used. |
| 64 | Command line error. |
| 130 | Stopped by a signal (`pigeon doctor`, `pigeon plan`, `pigeon mcp`). |

Code 6 is reserved for later versions.

## Security policy

The command reads only the `.vscode/sftp.json` of the workspace, the trust
store, the destination policy (`pigeon doctor`, `pigeon plan`), the files that
the policy below allows, and, for `pigeon plan`, the folders and files of the
local folder of the target that the `ignore` setting does not exclude: each
file of the plan is opened read-only, without following a link and without
waiting on a FIFO. The configuration cannot extend this policy.
There is no user setting for it in this version.

| Configuration | Allowed | Otherwise |
| --- | --- | --- |
| `.vscode/sftp.json` | A regular file in the workspace (real path), 1 MiB at most | `CONFIG_UNREADABLE` |
| `context` | A folder in the workspace (real path) | `ACCESS_REFUSED` |
| `ignore` file | An existing regular file in the workspace, 1 MiB at most, without a private key | `ACCESS_REFUSED` |
| `sshConfigPath` | `~/.ssh/config`, or a file in the workspace, by an absolute path or `~/`, 1 MiB at most, without a private key. A missing `~/.ssh/config` is an empty one; another missing file gives `SSH_CONFIG_MISSING`. | `ACCESS_REFUSED` |
| `privateKeyPath`, `localPrivateKeyPath` of a hop, `IdentityFile` of the SSH config | A path in `~/.ssh`. Only `pigeon doctor` and `pigeon plan` open the file, as a regular file of 1 MiB at most, without following a final link, once the destination policy allows the destination. The `privateKeyPath` of a hop, read on the preceding server, is not checked, and `pigeon doctor` and `pigeon plan` refuse it. | `ACCESS_REFUSED` |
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

- No transfer and no remote change. `pigeon trust` connects to the first
  server of one target, for the key exchange only; `pigeon doctor` and
  `pigeon plan` connect to the destinations that the destination policy
  allows. A target refused by the security policy (for example with `remote`
  or more than one hop) gets no connection.
- No FTP for `pigeon doctor` and `pigeon plan`. `pigeon plan` plans uploads
  only, and nothing runs a plan in this version.
- `pigeon plan` sends at most 32 remote reads at once. While a read runs, the
  server must answer one of them within the `connectTimeout` of the
  configuration (`CONNECTION_TIMEOUT` otherwise): the listing of a single
  remote folder so large that it takes longer than that ends the plan,
  even on a server that still answers.
- `pigeon plan` compares a file by its size and modification time, as the
  sync of the extension does: a file changed without a change of either is
  not uploaded.
- Node.js cannot open a folder relative to another one that is already open,
  nor list a folder that it holds open. Just before each local read, `pigeon
  plan` checks that no folder from the root of the disk to the one it reads is
  a link and that the local root is the same folder, and it checks the identity
  of each folder, file and link that it listed when it reads them. But a
  folder replaced by another one exactly during its listing can go unnoticed:
  the plan then describes the other folder, or misses files. A command that
  runs a plan must check each file again when it uploads it.
- SFTP reads a remote path by its name, and the server follows the links on
  its way. `pigeon plan` checks with `lstat` that each folder is still a
  folder just before it lists it, but this checks the last name only: a
  folder replaced by a link between these two requests, or a parent folder
  replaced by a link while the plan runs, is followed. The plan can then
  describe remote entries from elsewhere on the server. Links in the remote
  path itself are followed by design, as the extension follows them. Only the
  server's own confinement (a chroot) closes that window.
- `pigeon doctor` refuses a remote path that is a symbolic link, even to a
  folder.
- An SSH agent that asks for its own confirmation (`ssh-add -c`, a fingerprint
  reader) is outside the control of the command: the agent may still show its
  prompt.
- Chains of more than one hop, and the `remote` key, are not supported.
- No user permissions: the policy is fixed.
- Windows is not qualified. There, the trust store is checked as on other
  systems except for its owner and modes, which Windows does not report, and
  `pigeon doctor`, `pigeon plan` and `pigeon mcp` are refused
  (`PLATFORM_UNSUPPORTED`).
- The check of the Node.js version runs only if the bundle loads.
- The checks of a path and the opening of a file are separate steps. The
  opened file is compared with the checked one, and the real path of each
  folder is checked before it is used, but another process that can change the
  folders of the workspace while the command runs can still race with these
  checks.
- A file named as an ignore file is read (and refused if it holds a private
  key).

## License

MIT. The licenses of the bundled dependencies are in `THIRD_PARTY_LICENSES`.
