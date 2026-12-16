import { Command } from './args';

const GENERAL = `Usage: pigeon <command> [options]

Reads the .vscode/sftp.json of a workspace, offline: no connection, no
password prompt, no private key read.

Commands:
  config check   Check every target of the configuration.
  targets        List the destinations of the configuration.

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
64 command line error.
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
};

export function helpText(command: Command | null): string {
  return command === null ? GENERAL : COMMANDS[command];
}
