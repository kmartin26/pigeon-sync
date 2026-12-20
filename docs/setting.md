## Setting

There are a handful of settings available for SFTP, and they can be changed:

- On Windows/Linux: File --> Preferences --> Settings
- On macOS: Code --> Preferences --> Settings

### debug
Adds debugging output to the SFTP output panel. <br>
You can view the login in `View --> Output --> SFTP`.  Changing this requires VSCode to be reloaded.

| Key | Value | Default |
| --- | --- | --- |
| *debug* | *boolean* | *false* |

```json
{
  "name": "My Server"
}
```

### downloadWhenOpenInRemoteExplorer
Change the default behavior from `View Content` to `Edit in Local` when opening files in the Remote Explorer.

| Key | Value | Default |
| --- | --- | --- |
| *debug* | *boolean* | *false* |

```json
{
  "name": "My Server"
}
```

### hostKeyVerification
Verifies the host key of each SSH server, each `hop` included, before any authentication. See [Host key verification](sftp_configuration.md#host-key-verification).

| Key | Value | Default |
| --- | --- | --- |
| *sftp.hostKeyVerification* | `"off"` or `"strict"` | `"off"` |

- `off`: any host key is accepted, as in earlier versions. A warning recalls it once per window, with **Don't Show Again**, and the `SFTP` output logs it for each SSH connection.
- `strict`: a connection is refused when the host key of a server is not in the trust store of Pigeon, before any password, passphrase, key or agent signature is sent.

Only the value of your user settings (or of the remote machine) counts: a value in the settings of a workspace or a folder is ignored. The setting applies to the next connection; an open connection is not checked again.

```json
{
  "sftp.hostKeyVerification": "strict"
}
```
