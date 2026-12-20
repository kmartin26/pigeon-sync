import { parseCommandLine, wantsJson } from './args';
import { CliError, EXIT_INTERNAL, EXIT_OK, EXIT_USAGE } from './errors';
import { helpText } from './help';
import { errorOutput, Output, reportOutput, versionOutput } from './output';
import { createCliPorts } from './policy';
import { evaluate } from './targets';
import { findWorkspace, readConfigFile } from './workspace';

// The version of the command line interface, set by webpack.cli.config.js.
declare const PIGEON_CLI_VERSION: string;

export const VERSION = typeof PIGEON_CLI_VERSION === 'string' ? PIGEON_CLI_VERSION : '0.0.0-dev';

// The oldest major version of Node.js that the command line interface supports.
export const MINIMUM_NODE_MAJOR = 22;

export interface RunEnvironment {
  argv: string[];
  // The current folder: undefined when it cannot be known.
  cwd: string | undefined;
  // The home folder, as the core uses it (os.homedir()).
  home: string;
  // The environment, as the core reads it (process.env).
  env: { [name: string]: string | undefined };
  nodeVersion: string;
}

export function isSupportedNode(version: string): boolean {
  const major = Number(/^v?(\d+)\./.exec(version)?.[1]);
  return major >= MINIMUM_NODE_MAJOR;
}

// The output of an error that was not expected: a fixed message, without the
// message or the stack of the error, which can quote anything.
export function internalErrorOutput(json: boolean): Output {
  return errorOutput(json, null, { code: 'INTERNAL_ERROR', message: 'Internal error.', exitCode: EXIT_INTERNAL });
}

// `named` receives the command once the command line is read, for the error
// documents.
function execute(run: RunEnvironment, json: boolean, named: (command: string) => void): Output {
  if (!isSupportedNode(run.nodeVersion)) {
    throw new CliError(
      'NODE_UNSUPPORTED',
      `The command line interface needs Node.js ${MINIMUM_NODE_MAJOR} or later.`,
      EXIT_INTERNAL
    );
  }
  const line = parseCommandLine(run.argv);
  if (line.action === 'help') {
    return { stdout: helpText(line.command), stderr: '', exitCode: EXIT_OK };
  }
  if (line.action === 'version') {
    named('version');
    return versionOutput(line.json, VERSION);
  }
  const command = line.command!;
  named(command);
  const workspace = findWorkspace(run.cwd, line.workspace, run.env.PWD);
  const text = readConfigFile(workspace);
  const cliPorts = createCliPorts({
    workspace: workspace.folder,
    workspaceAlias: workspace.alias,
    home: run.home,
    env: run.env,
  });
  const evaluation = evaluate(
    workspace.configFile,
    text,
    workspace.folder,
    { context: line.context, profile: line.profile },
    cliPorts
  );
  return reportOutput(json, { command, workspace: workspace.folder, configFile: workspace.configFile, evaluation });
}

// Runs a command line. Never throws: an unexpected error gives the internal
// error output.
export function run(environment: RunEnvironment): Output {
  const json = wantsJson(environment.argv);
  let command: string | null = null;
  try {
    return execute(environment, json, name => {
      command = name;
    });
  } catch (error) {
    if (error instanceof CliError) {
      const hint = error.exitCode === EXIT_USAGE ? 'Run pigeon --help for the usage.' : undefined;
      return errorOutput(json, command, error, hint);
    }
    return internalErrorOutput(json);
  }
}
