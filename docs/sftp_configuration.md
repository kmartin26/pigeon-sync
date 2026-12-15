## SFTP configuration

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
Absolute path to user private key. <br>
In a `hop` entry, the key file is read on the previous hop; see `localPrivateKeyPath`.

| Key | Value |
| --- | --- |
| *privateKeyPath* | *string* |

```json
{
  "privateKeyPath": "/.ssh/key.pem"
}
```

### localPrivateKeyPath
Path to a private key on the local machine. <br>
In a `hop` entry, `privateKeyPath` is read on the previous hop. Use `localPrivateKeyPath` to read the key file from the local machine instead. <br>
Takes precedence over `privateKeyPath` when both are set.

| Key | Value |
| --- | --- |
| *localPrivateKeyPath* | *string* |

```json
{
  "hop": {
    "host": "targetHost",
    "username": "targetUsername",
    "localPrivateKeyPath": "~/.ssh/target_rsa"
  }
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
