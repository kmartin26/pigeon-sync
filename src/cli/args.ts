import { parseArgs } from 'util';
import { usageError } from './errors';

export type Command = 'config check' | 'targets' | 'trust' | 'doctor';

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
} as const;

const SELECTION_OPTIONS = ['workspace', 'context', 'profile'];
// The options that only `trust` takes.
const TRUST_OPTIONS = ['hop', 'fingerprint', 'key', 'key-type', 'replace', 'remove'];

// A name is quoted in a message only when it cannot hold a value.
const SAFE_OPTION = /^-{1,2}[A-Za-z0-9][A-Za-z0-9-]*$/;
const SAFE_COMMAND = /^[a-z][a-z-]{0,31}$/;

// Whether the output is JSON: the exact `--json` argument, even when the
// command line is not valid, so that its errors are JSON too.
export function wantsJson(argv: string[]): boolean {
  return argv.indexOf('--json') !== -1;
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
  if (first === 'config') {
    if (positionals.length === 1) {
      throw usageError('The config command needs a subcommand: pigeon config check.');
    }
    if (second === 'check' && positionals.length === 2) {
      return 'config check';
    }
  }
  if (first === 'targets' || first === 'trust' || first === 'doctor' || (first === 'config' && second === 'check')) {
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
      if (seen[token.name]) {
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
  const selection = SELECTION_OPTIONS.concat(TRUST_OPTIONS).filter(name => values[name] !== undefined);
  const trustOptions = TRUST_OPTIONS.filter(name => values[name] !== undefined);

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
  };
}
