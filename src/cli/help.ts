import { Command } from './args';

const GENERAL = `Usage: pigeon <command> [options]

Reads the .vscode/sftp.json of a workspace. Never asks for a password or a
passphrase. pigeon trust connects to a server for its host key alone;
pigeon doctor connects to the SFTP destinations that your destination policy
allows, and writes nothing.

Commands:
  config check   Check every target of the configuration (offline).
  targets        List the destinations of the configuration (offline).
  trust          Trust the host key of an SSH server whose fingerprint you
                 verified (pigeon trust --help).
  doctor         Check one target up to its remote folder: policy, host
                 keys, credentials, connection (pigeon doctor --help).

Options of the commands:
  --workspace <folder>  The workspace folder. Without it, the nearest folder
                        with a .vscode/sftp.json, from the current folder up to
                        the root of its Git repository.
  --context <folder>    Only the entries with this local folder, relative to
                        the workspace or absolute.
  --profile <name>      Only this profile of the selected entries.
  --json                One JSON document on stdout, nothing on stderr.

Other options:
  -h, --help            Show this help, or the help of a command.
  --version             Show the version (with --json: as a JSON document).

Exit codes: 0 success, 1 internal error, 2 configuration error,
3 network, authentication, host key or trust store error, 5 refused by the
destination policy, 64 command line error, 130 cancelled.
`;

const COMMANDS: { [command: string]: string } = {
  'config check': `Usage: pigeon config check [--workspace <folder>] [--context <folder>]
                           [--profile <name>] [--json]

Checks each target of the configuration: each entry without profiles, and
each profile of an entry with profiles. Exits with 0 when every selected
target is valid and no entry has a problem, 2 otherwise.
`,
  targets: `Usage: pigeon targets [--workspace <folder>] [--context <folder>]
                      [--profile <name>] [--json]

Lists the destinations of the configuration: protocol, each connection with
its host, port and user, and remote path. No profile is chosen: each profile
is listed, and the default profile is marked. Credentials, key paths and the
raw configuration are never shown. Exits with 0 when every selected target is
valid and no entry has a problem, 2 otherwise.
`,
  trust: `Usage: pigeon trust [--workspace <folder>] [--context <folder>]
                    [--profile <name>] [--hop 1|2]
                    --fingerprint SHA256:<base64> [--key "<type> <base64>"]
                    [--key-type <type>] [--replace] [--json]
       pigeon trust [selection options] [--hop 1|2] --remove [--json]

Adds the host key of a server of one target to the trust store, once its
fingerprint matches the one you give. Get that fingerprint from another
channel: the administrator of the server, or ssh-keygen -l on the server.
The selection must give exactly one SFTP target.

  --hop 1|2          The connection of the target: 1 (the default) is the
                     first server, reached from this machine; 2 is the server
                     reached through it.
  --fingerprint      The expected fingerprint, as ssh-keygen -l shows it.
  --key "<type> <base64>"
                     The public host key, from a trusted source: no
                     connection is made. Needed for --hop 2.
  --key-type <type>  Without --key: the host key type to ask the server for
                     (ssh-ed25519, ecdsa-sha2-nistp256, ecdsa-sha2-nistp384,
                     ecdsa-sha2-nistp521 or ssh-rsa).
  --replace          Replace every trusted key of the server.
  --remove           Remove every trusted key of the server.

Without --key, pigeon trust connects to the first server for the key exchange
only, and closes the connection before any authentication: no user name,
password or key is sent. Nothing is written when the fingerprint differs.
The servers are named as the configuration names them (after the HostName of
the SSH config), not by their address.

The trust store is the file known_hosts of the pigeon-sync folder of the user
configuration folder (macOS: ~/Library/Application Support; Linux:
$XDG_CONFIG_HOME or ~/.config; Windows: %APPDATA%).

Exits with 0 on success, 2 for a configuration or selection error, 3 when the
fingerprint differs, the server has another trusted key, the connection fails
or the trust store cannot be used, 64 for a command line error.
`,
  doctor: `Usage: pigeon doctor [--workspace <folder>] [--context <folder>]
                     [--profile <name>] [--json]

Checks one SFTP target, in this order, each step stopping the next ones:
configuration, protocol and options, destination policy, trust store,
credentials, connection and authentication (each server of the chain), and
the remote path (lstat only: a missing folder is a warning, a file or a link
an error). The selection must give exactly one target.

Nothing is written, locally or on the server, and nothing is asked: a
password, a passphrase or an answer that would have to be typed makes the
check fail before any connection.

The destination policy is the file destinations.json beside the trust store
(pigeon trust --help). Without it, every destination is refused. Allow a
destination by its id, which pigeon targets shows:

  {"version": 1, "destinations": [{"id": "sha256:...", "allow": ["read"]}]}

Exits with 0 when the target is ready (with or without a warning), 2 for a
configuration error, 3 for a host key, trust store, credential, network or
authentication error, 5 when the destination policy refuses the destination
or cannot be used, 130 when a signal stops it, 64 for a command line error.
`,
};

export function helpText(command: Command | null): string {
  return command === null ? GENERAL : COMMANDS[command];
}
