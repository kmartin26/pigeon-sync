import { parseArgs } from 'util';
import { CliError, EXIT_USAGE, usageError } from './errors';
import { normalizeSelection, SelectionError } from '../core/sync/selection';

export type Command = 'config check' | 'targets' | 'trust' | 'doctor' | 'plan' | 'mcp';

export interface CommandLine {
  // `help`: the general help, or the help of `topic`.
  action: 'help' | 'version' | 'run';
  command: Command | null;
  json: boolean;
  workspace?: string;
  context?: string;
  profile?: string;
  // The options of `trust`, checked by trust.ts.
  trust?: TrustOptions;
  // The options of `plan`, checked here.
  plan?: PlanOptions;
  // The folders given to `mcp` with --root.
  roots?: string[];
}

export interface PlanOptions {
  direction: 'upload';
  // The paths given with --path, normalized; undefined without any.
  select?: string[];
}

export interface TrustOptions {
  hop?: string;
  fingerprint?: string;
  key?: string;
  keyType?: string;
  replace: boolean;
  remove: boolean;
}

const OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
  json: { type: 'boolean' },
  workspace: { type: 'string' },
  context: { type: 'string' },
  profile: { type: 'string' },
  hop: { type: 'string' },
  fingerprint: { type: 'string' },
  key: { type: 'string' },
  'key-type': { type: 'string' },
  replace: { type: 'boolean' },
  remove: { type: 'boolean' },
  direction: { type: 'string' },
  path: { type: 'string', multiple: true },
  root: { type: 'string', multiple: true },
} as const;

const SELECTION_OPTIONS = ['workspace', 'context', 'profile'];
// The options that only `trust` takes.
const TRUST_OPTIONS = ['hop', 'fingerprint', 'key', 'key-type', 'replace', 'remove'];
// The options that only `plan` takes.
const PLAN_OPTIONS = ['direction', 'path'];
// The options that `mcp` takes: it takes no other one.
const MCP_OPTIONS = ['root'];
const REPEATABLE = ['path', 'root'];
const MAX_ROOTS = 32;

// A name is quoted in a message only when it cannot hold a value.
const SAFE_OPTION = /^-{1,2}[A-Za-z0-9][A-Za-z0-9-]*$/;
const SAFE_COMMAND = /^[a-z][a-z-]{0,31}$/;

// Whether the command line is one of `pigeon mcp`, even when it is not valid:
// its first word that is not an option nor the value of one.
function isServer(argv: string[]): boolean {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('-')) {
      return arg === 'mcp';
    }
    const option = OPTIONS[arg.slice(2)];
    if (arg.startsWith('--') && option && option.type === 'string') {
      index += 1;
    }
  }
  return false;
}

// Whether the output is JSON: the exact `--json` argument, even when the
// command line is not valid, so that its errors are JSON too. Never for
// `pigeon mcp`, whose stdout is for its protocol alone.
export function wantsJson(argv: string[]): boolean {
  return argv.indexOf('--json') !== -1 && !isServer(argv);
}

function optionName(arg: string): string {
  return arg.split('=')[0];
}

// The first argument that names an option that does not exist, or null.
function unknownOption(argv: string[]): string | null {
  for (const arg of argv) {
    if (arg === '--') {
      return null;
    }
    if (!arg.startsWith('-') || arg === '-') {
      continue;
    }
    const name = optionName(arg);
    if (name.startsWith('--')) {
      if (!Object.prototype.hasOwnProperty.call(OPTIONS, name.slice(2))) {
        return name;
      }
    } else if (name.slice(1).split('').some(letter => letter !== 'h')) {
      return name;
    }
  }
  return null;
}

function parseError(error: any, argv: string[]) {
  if (error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const name = unknownOption(argv);
    return usageError(name && SAFE_OPTION.test(name) ? `Unknown option ${name}.` : 'Unknown option.');
  }
  if (error && error.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
    return usageError(
      'An option has no value, or a value was given to an option that takes none. ' +
        'Write a value that starts with a dash as --option=value.'
    );
  }
  return usageError('The command line is not valid.');
}

function commandOf(positionals: string[]): Command | null {
  if (positionals.length === 0) {
    return null;
  }
  const [first, second] = positionals;
  if (first === 'targets' && positionals.length === 1) {
    return 'targets';
  }
  if (first === 'trust' && positionals.length === 1) {
    return 'trust';
  }
  if (first === 'doctor' && positionals.length === 1) {
    return 'doctor';
  }
  if (first === 'plan' && positionals.length === 1) {
    return 'plan';
  }
  if (first === 'mcp' && positionals.length === 1) {
    return 'mcp';
  }
  if (first === 'config') {
    if (positionals.length === 1) {
      throw usageError('The config command needs a subcommand: pigeon config check.');
    }
    if (second === 'check' && positionals.length === 2) {
      return 'config check';
    }
  }
  if (
    first === 'targets' ||
    first === 'trust' ||
    first === 'doctor' ||
    first === 'plan' ||
    first === 'mcp' ||
    (first === 'config' && second === 'check')
  ) {
    throw usageError('Too many arguments.');
  }
  const words = positionals.slice(0, 2).join(' ');
  throw usageError(
    positionals.slice(0, 2).every(word => SAFE_COMMAND.test(word)) ? `Unknown command: ${words}.` : 'Unknown command.'
  );
}

// Reads the command line. Throws a usage error, which never quotes the value
// of an argument.
export function parseCommandLine(argv: string[]): CommandLine {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: true, tokens: true });
  } catch (error) {
    throw parseError(error, argv);
  }
  const { values, positionals, tokens } = parsed;

  const seen: { [name: string]: boolean } = {};
  for (const token of tokens!) {
    if (token.kind === 'option-terminator') {
      throw usageError('The -- argument is not supported.');
    }
    if (token.kind === 'option') {
      if (seen[token.name] && !REPEATABLE.includes(token.name)) {
        throw usageError(`The option --${token.name} is given more than once.`);
      }
      seen[token.name] = true;
      if (typeof token.value === 'string' && token.value === '') {
        throw usageError(`The option --${token.name} needs a value.`);
      }
    }
  }

  const command = commandOf(positionals);
  const json = values.json === true;
  const selection = SELECTION_OPTIONS.concat(TRUST_OPTIONS, PLAN_OPTIONS, MCP_OPTIONS).filter(name => values[name] !== undefined);
  const trustOptions = TRUST_OPTIONS.filter(name => values[name] !== undefined);
  const planOptions = PLAN_OPTIONS.filter(name => values[name] !== undefined);

  if (values.help) {
    if (json || values.version || selection.length > 0) {
      throw usageError('--help takes no other option.');
    }
    return { action: 'help', command, json: false };
  }
  if (values.version) {
    if (command !== null || selection.length > 0) {
      throw usageError('--version takes no command and no option other than --json.');
    }
    return { action: 'version', command: null, json };
  }
  if (command === null) {
    throw usageError('No command given. Run pigeon --help to list the commands.');
  }
  if (command !== 'trust' && trustOptions.length > 0) {
    throw usageError(`The option --${trustOptions[0]} is an option of pigeon trust only.`);
  }
  if (command !== 'plan' && planOptions.length > 0) {
    throw usageError(`The option --${planOptions[0]} is an option of pigeon plan only.`);
  }
  if (command === 'mcp') {
    return { action: 'run', command, json: false, roots: rootsOf(values.root, json ? ['json'] : selection) };
  }
  if (values.root !== undefined) {
    throw usageError('The option --root is an option of pigeon mcp only.');
  }
  return {
    action: 'run',
    command,
    json,
    workspace: values.workspace,
    context: values.context,
    profile: values.profile,
    ...(command === 'trust'
      ? {
          trust: {
            hop: values.hop,
            fingerprint: values.fingerprint,
            key: values.key,
            keyType: values['key-type'],
            replace: values.replace === true,
            remove: values.remove === true,
          },
        }
      : {}),
    ...(command === 'plan' ? { plan: planOptionsOf(values.direction, values.path) } : {}),
  };
}

// The folders of `mcp`, which takes no other option.
function rootsOf(roots: string[] | undefined, given: string[]): string[] {
  const other = given.find(name => !MCP_OPTIONS.includes(name));
  if (other !== undefined) {
    throw usageError(`pigeon mcp does not take the option --${other}.`);
  }
  if (roots === undefined) {
    throw usageError('pigeon mcp needs at least one --root <folder>: the workspaces that it serves.');
  }
  if (roots.length > MAX_ROOTS) {
    throw usageError(`pigeon mcp takes at most ${MAX_ROOTS} --root options.`);
  }
  return roots;
}

// Checked before anything is read: the direction, and each path with the
// rules of the planner. The messages never quote a value.
function planOptionsOf(direction: string | undefined, paths: string[] | undefined): PlanOptions {
  if (direction !== 'upload') {
    throw usageError(
      direction === undefined
        ? 'pigeon plan needs --direction upload: the only direction that it plans.'
        : '--direction takes upload: the only direction that pigeon plan plans.'
    );
  }
  if (paths === undefined) {
    return { direction };
  }
  try {
    return { direction, select: normalizeSelection(paths) };
  } catch (error) {
    if (error instanceof SelectionError) {
      throw new CliError('PATH_INVALID', `${error.message} Give a path relative to the local folder of the target.`, EXIT_USAGE);
    }
    throw error;
  }
}
