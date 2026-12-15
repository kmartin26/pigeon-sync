## Common commands

### SFTP: Config
Create a new configuration file for a project.

### SFTP: Set Profile
Set the current profile.

#### KeyBindings Args
func(profileName: string)

### SFTP: Upload Active File
Upload the current file.

### SFTP: Upload Changed Files
Upload all files changed or created since the last commit to your Git.
Can be called by default keyboard shortcut `Ctrl+Alt+U`.

A file renamed in the Git index (for example with `git mv`) is renamed on the remote, over SFTP and FTP only. The renames are done first, one after the other, then the uploads, then the deletions: a file renamed then modified is uploaded under its new name. The folders of the new name are created when needed.

A rename never replaces a remote file. It fails, and changes nothing, when the old name is not a file on the remote or when the new name already exists there. Over FTP, the server can hide or alter some names in its listings, so the rename also fails when either name starts with a dot, has characters other than printable ASCII, starts or ends with a space, or contains `->`; when the path of either folder has `*`, `?`, `[` or `{`, or starts with `-`, which some servers take for a pattern or for options; when the folder of the new name has a name with characters other than printable ASCII; or when the new name exists with another case. The old and new names of a file must have the same configuration, and neither can be a configuration file. A rename is skipped when either name is ignored.

The check and the rename are separate commands: another client can still create the new name in between. Over FTP, most servers then replace it; over SFTP, OpenSSH refuses the rename, but other servers may replace it. A folder created for the new name is kept if the rename fails after.

When a rename fails, the uploads and deletions of its old and new names are skipped, so that nothing replaces the files that the rename kept. The other changes are still uploaded. The failed renames and the skipped changes are listed under `FAILED` in the SFTP output. A rename whose answer is lost, for example when the connection is cut, may have been done: it is listed with `outcome unknown`. Check the remote, then move or upload the files yourself, for example with `SFTP: Upload Active File`: while the rename stays in the Git index, the command tries it again.

### SFTP: Upload Commit Files
Pick a branch (the current one is listed first), then one of its last 50 commits, and upload the files added or modified in that commit, with their content as of that commit. The branch only needs to exist in the local repository; it does not need to be checked out.

Uncommitted changes in your working tree are never uploaded by this command. If a file of the commit also has local changes, the remote receives the committed version. Use `Upload Changed Files` for uncommitted changes.

This command can delete remote files. When the commit deletes files, a dialog lists them and asks whether to delete them on the remote (`Delete on remote`), to upload without deleting (`Skip deletions`), or to cancel the command. A renamed file is a deletion of the old path and an upload of the new path.

The active profile and the `ignore` rules apply. A merge commit is compared with its first parent. Symbolic links and submodules are skipped. The result is written to the SFTP output.

#### KeyBindings Args
func(commitHash: string)

### SFTP: Upload Active Folder
Upload the entire folder the current file is located in.

### SFTP: Download Active File
Download the remote version of the current file and overwrite the local copy.

If the remote file cannot be opened, for example because it was deleted, the download fails with the error of the server and the local copy is not changed. The local copy is written in place: a download that fails or is cancelled once it starts to write can leave it incomplete.

### SFTP: Download Active Folder
Download the entire folder the current file is located in.

### SFTP: Sync Local -> Remote
1. Any files that exist on both local and remote that have a different timestamp between local and remote are copied over.
2. Any files that only exist on the local are copied over.

Both folders are compared before anything is changed. The command stops without changes when a folder cannot be read or when two entries conflict. A symbolic link is synced as a link. A folder that [ignore](configuration.md#ignore) excludes is not synced.

You can change the default behavior by [syncOption](configuration.md#syncoption).

### SFTP: Sync Remote -> Local
Same as `Sync Local -> Remote`, but in the opposite direction.

A new local file is created only if nothing appeared at its path since the comparison, and a local file is replaced only if it did not change since then. Otherwise the local file is kept and its transfer fails. A file that a failed download leaves is not removed: the command cannot be sure that it is its own. If a remote file cannot be opened, for example because it was deleted after the comparison, its transfer fails with the error of the server and no local file is created or changed. A local file is written in place: a transfer that fails or is cancelled once it starts to write can leave it incomplete.

### SFTP: Sync Both Directions
Compare file modification times, and will always perform the action that causes the newest file to be present in both locations.

Each copy uses the settings of its own direction: a download does not use the upload settings, such as `useTempFile`. A local file is written only once the remote file is completely downloaded, and only if it did not change, or appear, after the comparison. The command stops without changes when a local file to replace has unsaved changes. A new local file needs a file system with hard links (FAT32 and exFAT have none, and some network shares may not support them): otherwise it is not created and its transfer fails. The command never deletes a file that exists on only one side, but an upload with `useTempFile` can remove the old version of a file just before the new one takes its place.

*Only [skipCreate](configuration.md#syncoptionskipcreate) and [ignoreExisting](configuration.md#syncoptionignoreexisting) are valid for this command.*

### SFTP: List Active Folder
List the folder the current file is located in.

### SFTP: Upload To All Profiles
Upload files or folders to every profile defined in your configuration. Available variants: `Upload File To All Profiles`, `Upload Active File To All Profiles`, `Upload Folder To All Profiles`, `Upload Active Folder To All Profiles`, `Upload Project To All Profiles` and `Force Upload To All Profiles`.

*`Upload File To All Profiles` and `Upload Folder To All Profiles` ask for confirmation before uploading.*

### SFTP: Refresh Active Remote File
Reload the content of the remote file currently open in the editor. Also available as a refresh button in the editor title bar for remote files.

### sftp.upload
Upload file or folders.

#### KeyBindings Args
func(fspaths: string[])

### sftp.download
Download file or folders.

#### KeyBindings Args
func(fspaths: string[])

### SFTP: Cancel All Transfers
Stop the current transfers (upload and download).

### SFTP: Open SSH in Terminal
Open a terminal in VSCode and auto login to a specific server.

The command types an `ssh` command line into the terminal. It is refused, with an error, when a value could be interpreted by the shell of the terminal or by `ssh`:

- `host`: only ASCII letters, digits, `.`, `_`, `:` and `-`, and not starting with `-`.
- `username`: only letters (accents included), digits, `.`, `_`, `@`, `-` and a `\` that is neither doubled nor last (as in `DOMAIN\user`), and not starting with `-` or `\`.
- `port`: an integer from 1 to 65535.
- `privateKeyPath` or `localPrivateKeyPath`, when `agent` is not set: only letters (accents included), digits, spaces, `_ . / : = , @ # ~ ' ( ) [ ] { } & + -` and a `\` that is neither doubled nor last. The path is checked as it is sent: on macOS and Linux, its `\` are first changed to `/`.
- `remotePath`, when `sshCustomParams` uses `${remotePath}`: see [sshCustomParams](sftp_configuration.md#sshcustomparams).

The command does not support `hop`, and is refused for a configuration whose `hop` is not empty. Earlier versions opened the first host (the bastion) instead of the server of the configuration. To open a terminal on the bastion, use a configuration without `hop`, or run `ssh` yourself.


## Alt commands
An alternative command can be found when pressing `Alt` while opening a menu.

### Force Download
Download file but disregard ignore rules. The `.vscode/sftp.json` config files are still never downloaded.

### Force Upload
Upload file but disregard ignore rules. The `.vscode/sftp.json` config files are still never uploaded.
