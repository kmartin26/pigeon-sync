# Pigeon - SFTP/FTP Sync configuration

Configurations are stored in your project working directory under `../.vscode/sftp.json`. <br>
The configuration file can always be accessed with `CTRL` + `Shift` + `P`, and searching for `SFTP: Config`.

The configuration is reloaded when the file changes, including changes made outside VS Code, such as a `git checkout`. If the file is deleted, its profiles are removed.

![image](https://github.com/user-attachments/assets/5ceff350-7678-4264-98d4-2741a98a9dbe)

## Table of Contents

### Configuration
- [name](#name)
- [context](#context)
- [protocol](#protocol)
- [host](#host)
- [port](#port)
- [username](#username)
- [password](#password)
- [remotePath](#remotepath)
- [filePerm](#fileperm)
- [dirPerm](#dirperm)
- [uploadOnSave](#uploadonsave)
- [useTempFile](#usetempfile)
- [openSsh](#openssh)
- [downloadOnOpen](#downloadonopen)
- [syncOption](#syncoption)
- [ignore](#ignore)
- [ignoreFile](#ignorefile)
- [watcher](#watcher)
- [remoteTimeOffsetInHours](#remotetimeoffsetinhours)
- [remoteExplorer](#remoteexplorer)
- [concurrency](#concurrency)
- [connectTimeout](#connecttimeout)
- [limitOpenFilesOnRemote](#limitopenfilesonremote)

### SFTP only configuration
- [agent](#agent)
- [privateKeyPath](#privatekeypath)
- [passphrase](#passphrase)
- [interactiveAuth](#interactiveauth)
- [algorithms](#algorithms)
- [sshConfigPath](#sshconfigpath)
- [sshCustomParams](#sshcustomparams)

### FTP(s) only configuration
- [secure](#secure)
- [secureOptions](#secureoptions)



## Configuration

### name
A string to identify your configuration.

| Key | Value |
| --- | --- |
| *name* | *string* |

```json
{
  "name": "My Server"
}
```

### context
A path relative to the workspace root folder. <br>
Use this when you want to map a subfolder to the `remotePath`.

| Key | Value | Default |
| --- | --- | --- |
| *context* | *string* | *The workspace root.* |

```json
{
  "context": "/_subfolder_"
}
```

### protocol
Protocol to be used.

| Key | Value | Default |
| --- | --- | --- |
| *protocol* | `sftp` *or* `ftp` | `sftp` |

```json
{
  "protocol": "sftp"
}
```

### host
Hostname or IP address of the server.

| Key | Value |
| --- | --- |
| *host* | *string* |

```json
{
  "host": "server.example.com"
}
```

### port
Port number of the server.

| Key | Value |
| --- | --- |
| *port* | *integer* |

```json
{
  "port": 22
}
```

### username
Username for authentication.

| Key | Value |
| --- | --- |
| *username* | *string* |

```json
{
  "username": "user1"
}
```

### password
[!WARNING]
**Passwords are stored as plain-text!**

The password for password-based user authentication.

| Key | Value |
| --- | --- |
| *password* | *string* |

```json
{
  "password": "Password123"
}
```

### remotePath
The absolute path on the remote host.

| Key | Value | Default |
| --- | --- | --- |
| *remotePath* | *string* | `/` |

```json
{
  "remotePath": "/_subfolder_"
}
```

### filePerm
Set octal file permissions for new files.

| Key | Value | Default |
| --- | --- | --- |
| *filePerm* | *number* | `false` |

```json
{
  "filePerm": 644
}
```
 
### dirPerm
Set octal directory permissions for new directories.

| Key | Value | Default |
| --- | --- | --- |
| *dirPerm* | *number* | `false` |

```json
{
  "dirPerm": 750
}
```

### uploadOnSave
Upload on every save operation of VSCode.

| Key | Value | Default |
| --- | --- | --- |
| *uploadOnSave* | *boolean* | `false` |

```json
{
  "uploadOnSave": true
}
```

### useTempFile
Upload temp file on every save operation of VSCode to avoid breaking a webpage when a user accesses it while the file is still being uploaded (is incomplete).

Outside a sync, an existing `<name>.new` file is replaced. A sync stops without changes when it finds `<name>.new` next to a file that it uploads. When an upload is cancelled after `<name>.new` is created but before the target file is replaced, `<name>.new` is kept on the server and the target file is not changed. Without [openSsh](#openssh), the target file is removed before `<name>.new` takes its name: once that removal is done, a cancellation no longer stops the upload.

Without `useTempFile`, the remote file is written in place: an upload that fails or is cancelled once it starts to write can leave it incomplete. With or without `useTempFile`, an upload whose local file cannot be opened fails before it writes: the remote file is not changed and no `<name>.new` is created.

| Key | Value | Default |
| --- | --- | --- |
| *useTempFile* | *boolean* | `false` |

```json
{
  "useTempFile": true
}
```

### openSsh
Enable atomic file uploads (*only supported by openSSH servers*).

| 💡 Important |
| :--- |
| *If set to* `true`*, the* `useTempFile` *option must also be set to* `true`.|

| Key | Value | Default |
| --- | --- | --- |
| *openSsh* | *boolean* | `false` |

```json
{
  "openSsh": true,
  "useTempFile": true
}
```

### downloadOnOpen
Download the file from the remote server when it is opened and the remote copy is newer than the local file.

| Key | Value | Default |
| --- | --- | --- |
| *downloadOnOpen* | *boolean* or `"confirm"` | `false` |

```json
{
  "downloadOnOpen": true
}
```

The modification time (in seconds) and the size of the local file are compared with those of the remote copy.

| Situation | `true` | `"confirm"` |
| --- | --- | --- |
| The local file does not exist, or the remote copy is newer | Download | Ask, then download |
| Both files are the same | Nothing | Nothing |
| The local file is newer | Ask before overwriting it | Ask before overwriting it |

The local file is kept, without a question, when the document has unsaved changes, when its upload is running, or when it was modified in the last 10 seconds. A tool that has just written a file therefore never loses its change to a download. Nothing is downloaded when the remote file can't be inspected.

| 💡 Important |
| :--- |
| *The comparison depends on the clocks of both machines. Set* `remoteTimeOffsetInHours` *for a server that reports times of another time zone. A tool that rewrites local files, such as* `git checkout`*, makes them newer than the remote copy.* |

The download commands, such as **SFTP: Download Active File**, always overwrite the local copy.

### syncOption
Configure the behavior of the `Sync` command.

| Key | Value | Default |
| --- | --- | --- |
| *syncOption* | *object* | `{}` |

#### syncOption.delete
Delete extraneous files from destination directories. **This option deletes files.**

A sync compares both folders before it changes anything. Nothing is transferred or deleted when a folder cannot be read, or when two entries conflict (for example a file and a folder with the same name, a symbolic link and a file with the same name, or two names that differ only by case). The deletions start only after every transfer succeeded. Just before each deletion, folder creation or local write, the sync checks that the folders above it, up to the synced folder, are still folders and not symbolic links. Only their type is checked: a folder replaced by another folder at the same path is not detected. When the synced local folder is itself a symbolic link, the sync also checks that it still leads to the same folder. Just before each deletion and each local write, it also checks that the entry itself is still as the comparison saw it: the same type, and for a file or a link the same size and date. On a local disk, it also compares the identity of the entry (its inode), for folders too. A new local file is created only if nothing appeared at its path. An entry that changed, or that cannot be checked, is left as it is and reported. These checks are not atomic: a change made by another program between a check and the change itself can still be missed. On the server, SFTP and FTP give no identity, and their dates are less precise (to the second, and with FTP often to the minute or the day), so a file replaced there by another one of the same size and date is not detected. In particular, when a folder on the server is replaced by another one during the sync, a file of the new folder with the same name, size and date as a file to delete is deleted, and so is an empty folder with the name of a folder to delete. Uploads to the server are not checked this way. Do not run a sync with `delete` while other programs change the synced folders.

Files that match [ignore](#ignore) are never deleted, even inside a folder that is deleted: such a folder is kept with them. A folder is deleted only once it is empty. When the sync downloads from an FTP server, local hidden files (names that start with a dot) are not deleted, since some servers do not list hidden files. With FTP, names that contain characters other than printable ASCII (for example accented letters) may not be read correctly from the server, so the same file could be seen under two different names. A sync that uses FTP with `delete`, `update`, `ignoreExisting` or both directions therefore stops without changes when a compared folder, on either side, contains such a name. Any sync that uses FTP also stops when it cannot tell whether the synced folder exists on the server. Sync such folders without these options: the files that the other settings select are then copied, and a file with such a name can be created under a wrong name. Names that contain a line break or a NUL character are never transferred over FTP (see [File names](ftp_configuration.md#file-names)). The output lists the deletions that were done, failed or not run.

| Key | Value |
| --- | --- |
| *syncOption.delete* | *boolean* |

#### syncOption.skipCreate
Skip creating new files on the destination.

| Key | Value |
| --- | --- |
| *syncOption.skipCreate* | *boolean* |

#### syncOption.ignoreExisting
Skip updating files that exist on the destination.

| Key | Value |
| --- | --- |
| *syncOption.ignoreExisting* | *boolean* |

#### syncOption.update
Update the destination only if a newer version is on the source filesystem.

| Key | Value |
| --- | --- |
| *syncOption.update* | *boolean* |

```json
{
  "syncOption": {
    "delete": true,
    "skipCreate": false,
    "ignoreExisting": false,
    "update": true
  },
}
```

### useTempFile
Upload temp file on every save operation of VSCode to avoid breaking a webpage when a user accesses it while the file is still being uploaded (is incomplete).

Outside a sync, an existing `<name>.new` file is replaced. A sync stops without changes when it finds `<name>.new` next to a file that it uploads. When an upload is cancelled after `<name>.new` is created but before the target file is replaced, `<name>.new` is kept on the server and the target file is not changed. Without [openSsh](#openssh), the target file is removed before `<name>.new` takes its name: once that removal is done, a cancellation no longer stops the upload.

Without `useTempFile`, the remote file is written in place: an upload that fails or is cancelled once it starts to write can leave it incomplete. With or without `useTempFile`, an upload whose local file cannot be opened fails before it writes: the remote file is not changed and no `<name>.new` is created.

| Key | Value | Default |
| --- | --- | --- |
| *useTempFile* | *boolean* | `false` |

```json
{
  "useTempFile": true
}
```

### ignore
Ignore can be used to ignore files and folders from sync, and even supports wildcards using `*`. <br>
This is the same behavior as gitignore, all paths relative to context of the current configuration.

A `.vscode/sftp.json` file, in the workspace folder or in one of its subfolders, is never uploaded or downloaded, because it can contain credentials. This applies even if it is not in `ignore`, if a pattern of `ignore` includes it again, and with the commands that do not apply `ignore`, such as `Upload File`, `Force Upload` or a download from the remote explorer. `Diff` and the remote explorer do not open its remote copy either. The other names under which the local file system finds the same file are protected too: another case on macOS and Windows, and on Windows trailing dots or spaces or the name of a data stream (`sftp.json:name`). A transfer is also refused when the other end of the transfer is a config file, as `context` and `remotePath` map the paths, and when a link on the local path leads to a config file, including a link to a config file that does not exist yet. A folder at the path of a config file is not transferred either. A local path that cannot be checked stops the command. The commands that do not apply `ignore` fail when they are run on such a file itself; the other commands skip it. Limits: on a case-sensitive macOS volume, a file whose name only differs from `.vscode/sftp.json` by its case is not transferred either, and a hard link to a config file under another name is not detected. If `.vscode/sftp.json` is itself a link to another file, only the `.vscode/sftp.json` path is protected: add the target of the link to `ignore`, and do not run the commands that do not apply `ignore` on it. New files created by `SFTP: Config` also ignore `.vscode`, `.git` and `.DS_Store`.
 
| Key | Value | Default |
| --- | --- | --- |
| *ignore* | *string[]* | `[]` |
 
```json
{
  "ignore": [
    "/.vscode",
    "/.git",
    "/.cache",
    "/_subfolder_",
    ".DS_Store",
    "*.gz",
    "*.log"
  ],
}
```

### ignoreFile
Absolute path to the ignore file or Relative path relative to the workspace root folder.
 
| Key | Value |
| --- | --- |
| *ignoreFile* | *string* |
 
```json
{
  "ignoreFile": "/.vscode/sftp.json"
}
```

### watcher
Configure the behavior of the `watcher` command.

| Key | Value | Default |
| --- | --- | --- |
| *watcher* | *object* | `{}` |

#### watcher.files
Glob patterns that are watched and when edited outside of the VSCode editor are processed.

| 💡 Important |
| :--- |
| `uploadOnSave` *can stay enabled when you watch everything: a file saved in the editor is uploaded once.* |

| Key | Value |
| --- | --- |
| *watcher.files* | *string* |
 
#### watcher.autoUpload
Upload when the file changed.

| Key | Value |
| --- | --- |
| *watcher.autoUpload* | *boolean* |

#### watcher.autoDelete
Delete when the file is removed.

| Key | Value |
| --- | --- |
| *watcher.autoDelete* | *boolean* |
```json
{
  "watcher": {
    "files": "**/*",
    "autoUpload": true,
    "autoDelete": true
  },
}
```

### remoteTimeOffsetInHours
The number of hours difference between the local machine and the remote server (remote minus local).

| Key | Value | Default |
| --- | --- | --- |
| *remoteTimeOffsetInHours* | *number* | `0` |

```json
{
  "remoteTimeOffsetInHours": 3
}
```

### remoteExplorer
Configure the behavior of the `remoteExplorer` command.

| Key | Value | Default |
| --- | --- | --- | 
| *remoteExplorer* | *object* | `{}` |
 
#### remoteExplorer.filesExclude
Configure that patterns for excluding files and folders. <br>
The Remote Explorer decides which files and folders to show or hide based on this setting..

| Key | Value |
| --- | --- |
| *remoteExplorer.filesExclude* | *string[]* |

#### remoteExplorer.order

| Key | Value |
| --- | --- |
| *remoteExplorer.order* | *number* |
```json
{
  "remoteExplorer": {
    "filesExclude": [],
    "order": 0
  }
}
```

### concurrency
Lowering the concurrency could get more stability because some clients/servers have some sort of configured/hard coded limit.

| Key | Value | Default |
| --- | --- | --- |
| *concurrency* | *number* | `4` |

```json
{
  "concurrency": 3
}
```

### connectTimeout
The maximum connection time.

| Key | Value | Default |
| --- | --- | --- |
| *connectTimeout* | *number* | `10000` |

```json
{
  "connectTimeout": 15000
}
```

### limitOpenFilesOnRemote
Limit open file descriptors to the specific number in a remote server. <br>
Set to true for using default `limit(222)`. <br>
With `hop`, only the connection to the last host is limited, with the value of the last hop if it sets one, otherwise the value of the root entry.

| 💡 Important |
| :--- |
| *Do not set this unless you have to!* | 

| Key | Value | Default |
| --- | --- | --- |
| *limitOpenFilesOnRemote* | *mixed* | `false` |

```json
{
  "limitOpenFilesOnRemote": 15000
}
```


## SFTP only configuration

### agent
Path to ssh-agent's UNIX socket for ssh-agent-based user authentication. <br>
Windows users must set to 'pageant' for authenticating with Pagenat or (actual) path to a Cygwin "UNIX socket". <br>
It'd get more stability because some client/server have some sort of configured/hard coded limit.

| Key | Value |
| --- | --- |
| *agent* | *string* |

```json
{
  "agent": "/_subfolder_/agent"
}
```

### privateKeyPath
Absolute path to user private key.

| Key | Value |
| --- | --- |
| *privateKeyPath* | *string* |

```json
{
  "privateKeyPath": "/.ssh/key.pem"
}
```

### passphrase
For an encrypted private key, this is the passphrase string used to decrypt it. <br>
Set to 'true' for enable passphrase dialog. This will prevent from using cleartext passphrase in this config.
If the private key is encrypted and `passphrase` is not set, the passphrase dialog opens automatically.
In a `hop` configuration, `passphrase` applies only to the entry where it is set. A `hop` entry does not inherit the `passphrase` of the root config, so set it in each entry that uses an encrypted key.

| Key | Value |
| --- | --- |
| *passphrase* | *mixed* |

```json
{
  "passphrase": true
}
```

### interactiveAuth
Enable keyboard interaction authentication mechanism. Set to 'true' to enable `verifyCode` dialog. <br>
For example using Google Authentication (multi-factor). Or pass array of predefined phrases to automatically enter them without user prompting.

| 💡 Note |
| :--- |
| *Requires the server to have keyboard-interactive authentication enabled.* | 

| Key | Value | Default |
| --- | --- | --- |
| *interactiveAuth* | *boolean*\|*string[]* | 'false' |

```json
{
  "interactiveAuth": true
}
```

### algorithms
Explicit overrides for the default transport layer algorithms used for the connection.

**Default**:
```json
{
  "algorithms": {
    "kex": [
      "ecdh-sha2-nistp256",
      "ecdh-sha2-nistp384",
      "ecdh-sha2-nistp521",
      "diffie-hellman-group-exchange-sha256"
    ],
    "cipher": [
      "aes128-gcm",
		"aes128-gcm@openssh.com",
		"aes256-gcm",
		"aes256-gcm@openssh.com",
		"aes128-cbc",
		"aes192-cbc",
		"aes256-cbc",
		"aes128-ctr",
		"aes192-ctr",
		"aes256-ctr"
    ],
    "serverHostKey": [
      "ssh-rsa",
      "ssh-dss",
      "ssh-ed25519",
      "ecdsa-sha2-nistp256",
      "ecdsa-sha2-nistp384",
      "ecdsa-sha2-nistp521",
      "rsa-sha2-512",
      "rsa-sha2-256"
    ],
    "hmac": [
      "hmac-sha2-256",
      "hmac-sha2-512"
    ]
  },
}
```

### sshConfigPath
Absolute path to your SSH configuration file.

| Key | Value | Default |
| --- | --- | --- |
| *sshConfigPath* | *string* | `~/.ssh/config` |

```json
{
  "sshConfigPath": "~/.ssh/config"
}
```

### sshCustomParams
Extra parameters appended to the SSH command used by "Open SSH in Terminal".

The value is typed into the shell of the terminal as is, so it can run any command. Only use a configuration that you trust.

`${remotePath}` in the value is replaced with `remotePath`. The command is then refused unless `remotePath` contains only letters (accents included), digits, `_`, `.`, `/`, `:`, `+` and `-`, and does not start with `-` or `+`. To use another remote path, write it in the value itself. The editor suggests `"cd "${remotePath}"; exec \$SHELL -l"`, which leaves `${remotePath}` unquoted.

| Key | Value |
| --- | --- |
| *sshCustomParams* | *string* |

```json
{
  "sshCustomParams": "-g"
}
```


## FTP(s) only configuration

### secure
Set to true for both control and data connection encryption. <br>
Set to `control` for control encryption only, or `implicit` for implicitly encrypted control connection (this mode is deprecated in modern times, but usually uses port 990).

| Key | Value | Default |
| --- | --- | --- |
| *secure* | *mixed* | `false` |

```json
{
  "secure": control
}
```

### secureOptions
Additional options to be passed to `tls.connect()`.

| 💡 Note |
| :--- |
| *See [TLS connect options callback](https://nodejs.org/api/tls.html#tls_tls_connect_options_callback).* | 

| Key | Value |
| --- | --- |
| *secureOptions* | *object* |

```json
{
  "secureOptions": {
    "enableTrace": true
  }
}
```
