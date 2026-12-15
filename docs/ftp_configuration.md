## FTP(s) configuration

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

### File names
FTP sends each path in a line of text. Pigeon refuses, with an error, any FTP operation on a path that contains a line break (CR or LF) or a NUL character: the server could read the rest of the path as another command. This applies to the names of local files and folders that are uploaded or synced, and to remote names, even on servers that accept them. A file with such a name is not transferred, and its error is shown; the other files are transferred. A sync stops before it transfers or deletes any file when such a name makes it stop while it compares the folders (for example with `delete`, as described in [syncOption](common_configuration.md#syncoption)), or when it must create a folder with such a name; in that case, the folders that it already created stay. Rename these files to transfer them over FTP. SFTP is not affected.
