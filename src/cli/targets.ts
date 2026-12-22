import { createHash } from 'crypto';
import * as path from 'path';
import {
  DestinationEndpoint,
  destinationIdentity,
  getBasePath,
  parseConfigText,
  resolveBaseDir,
  resolveServiceConfig,
  validateConfig,
  withConfigDefaults,
} from '../core/config';
import { hasHops } from '../core/config/resolve';
import { CliError } from './errors';
import { CliPorts, CliWarning } from './policy';
import { Allowed, isInside, RealPathError, realPathOf } from './realPath';

export interface Destination {
  // "sha256:" and the SHA-256 of the JSON text of { protocol, chain, remotePath }.
  id: string;
  protocol: string;
  chain: DestinationEndpoint[];
  remotePath: string;
}

export interface TargetResult {
  entry: number;
  name: string | null;
  // The local folder of the entry, relative to the workspace ("." for it).
  context: string;
  localPath: string;
  profile: string | null;
  isDefaultProfile: boolean;
  status: 'ok' | 'error';
  destination?: Destination;
  error?: { code: string; message: string };
  warnings: CliWarning[];
}

// The resolved configuration of each valid target, for the commands that
// connect. It is never written in an output: it holds the credentials.
const resolvedConfigs = new WeakMap<TargetResult, any>();

export function resolvedConfigOf(target: TargetResult): any {
  return resolvedConfigs.get(target);
}

// The local folder of each valid target as the core computes it (its
// context, before any link is resolved): the configuration, its ignore
// setting included, is resolved from it. Never written in an output.
const baseDirs = new WeakMap<TargetResult, string>();

export function baseDirOf(target: TargetResult): string | undefined {
  return baseDirs.get(target);
}

export interface EntryProblem {
  entry: number;
  code: string;
  message: string;
}

export interface Selection {
  context?: string;
  profile?: string;
}

export interface Evaluation {
  targets: TargetResult[];
  problems: EntryProblem[];
}

// An entry of the file that passed the checks of its shape.
interface Entry {
  index: number;
  // The entry with the default values, as the extension reads it.
  config: any;
  // The real path of its local folder, and the folder as the core computes it.
  localPath: string;
  baseDir: string;
  profiles: string[] | null;
  defaultProfile: string | null;
}

const hasOwn = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

// An object of a JSON document: not null, not an array.
function isPlainObject(value: any): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

// JSON.parse keeps a key `__proto__` as an own property; a copy made with
// Object.assign would then take its value as its prototype.
// Walked without recursion, whatever the depth of the document.
function hasProtoKey(root: any): boolean {
  const pending = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value !== 'object') {
      continue;
    }
    if (hasOwn(value, '__proto__')) {
      return true;
    }
    Object.keys(value).forEach(key => pending.push(value[key]));
  }
  return false;
}

function invalid(message: string): CliError {
  return new CliError('CONFIG_INVALID', message);
}

// A `hop` of an entry or of a profile: absent (null counts as absent, as in the
// extension), an object, or an array of objects.
function checkHop(hop: any, where: string) {
  if (hop === undefined || hop === null || isPlainObject(hop)) {
    return;
  }
  if (Array.isArray(hop) && hop.every(isPlainObject)) {
    return;
  }
  throw invalid(`The "hop" of ${where} must be an object or an array of objects.`);
}

// The real path of a local folder. A folder that the configuration names is
// looked at only in the workspace (`roots`); the folder of --context is the
// choice of the user.
function realLocalPath(folder: string, allowed?: Allowed): string {
  try {
    return realPathOf(folder, allowed).path;
  } catch (error) {
    if (error instanceof RealPathError) {
      throw new CliError('ACCESS_REFUSED', `The context folder ${folder} is refused: ${error.message}.`);
    }
    throw error;
  }
}

function checkEntry(raw: any, index: number, workspace: string, cliPorts: CliPorts): Entry {
  if (!isPlainObject(raw)) {
    throw invalid('The entry must be an object.');
  }
  if (hasProtoKey(raw)) {
    throw invalid('The entry has a "__proto__" key.');
  }
  if (raw.context !== undefined && typeof raw.context !== 'string') {
    throw invalid('The "context" of the entry must be a string.');
  }
  checkHop(raw.hop, 'the entry');

  let profiles: string[] | null = null;
  if (raw.profiles !== undefined && raw.profiles !== null) {
    if (!isPlainObject(raw.profiles)) {
      throw invalid('The "profiles" of the entry must be an object.');
    }
    profiles = Object.keys(raw.profiles);
    for (const name of profiles) {
      if (name === '') {
        throw invalid('A profile has an empty name.');
      }
      if (!isPlainObject(raw.profiles[name])) {
        throw invalid('Each profile must be an object.');
      }
      checkHop(raw.profiles[name].hop, 'a profile');
    }
    if (profiles.length === 0) {
      profiles = null;
    }
  }

  let defaultProfile: string | null = null;
  if (raw.defaultProfile !== undefined) {
    if (typeof raw.defaultProfile !== 'string' || profiles === null || !hasOwn(raw.profiles, raw.defaultProfile)) {
      throw invalid('The "defaultProfile" of the entry must name one of its profiles.');
    }
    defaultProfile = raw.defaultProfile;
  }

  // As the extension: the context is checked by the policy when there is one.
  const baseDir = resolveBaseDir(raw.context, workspace, cliPorts.ports.configAccess);
  const localPath = realLocalPath(baseDir, cliPorts.workspaceAllowed);
  if (!isInside(localPath, workspace)) {
    throw new CliError('ACCESS_REFUSED', `The context folder ${baseDir} is outside the workspace.`);
  }
  return { index, config: withConfigDefaults(raw), localPath, baseDir, profiles, defaultProfile };
}

// The value of an option for a profile: the profile's own, or the entry's.
function effective(entry: Entry, profile: string | null, key: string): any {
  const own = profile === null ? undefined : entry.config.profiles[profile];
  return own && hasOwn(own, key) ? own[key] : entry.config[key];
}

// A chain of more than two SSH connections is not supported: the client opens
// its intermediate hops from this machine. The hops of a single hop are ignored
// by the client, so that the configuration describes a route that it does not
// follow. Checked before the resolution, which declares the keys of every hop.
function checkChain(entry: Entry, profile: string | null) {
  if (effective(entry, profile, 'protocol') !== 'sftp') {
    return;
  }
  const hop = effective(entry, profile, 'hop');
  if (!hasHops(hop)) {
    return;
  }
  const hops = Array.isArray(hop) ? hop : [hop];
  if (hops.length > 1 || hasHops(hops[0].hop)) {
    throw new CliError(
      'HOP_CHAIN_UNSUPPORTED',
      'The command line interface supports at most one hop: with more connections, the client opens the intermediate ones from this machine.'
    );
  }
}

// The messages of the resolution that quote no value: the others can quote the
// content of a file (an SSH config line) or a value of the configuration.
const KNOWN_MESSAGES = [/^Config validation fail: /, /^Connection \d+ of the config has an invalid "[A-Za-z]+"\.$/];

function resolutionError(error: any): { code: string; message: string } {
  if (error instanceof CliError) {
    return { code: error.code, message: error.message };
  }
  const message = error && typeof error.message === 'string' ? error.message : '';
  if (KNOWN_MESSAGES.some(pattern => pattern.test(message))) {
    return { code: 'CONFIG_INVALID', message };
  }
  return { code: 'CONFIG_INVALID', message: 'The entry could not be resolved.' };
}

function checkDestination(protocol: string, chain: DestinationEndpoint[]) {
  if (protocol !== 'sftp') {
    return;
  }
  chain.forEach((link, index) => {
    if (link.host === null || link.host === '') {
      throw invalid(`Connection ${index + 1} of the configuration has no host.`);
    }
    if (link.username === null || link.username === '') {
      throw invalid(`Connection ${index + 1} of the configuration has no user name.`);
    }
  });
  if (chain.length > 2) {
    throw new CliError('HOP_CHAIN_UNSUPPORTED', 'The command line interface supports at most one hop.');
  }
}

function destinationOf(config: any): Destination {
  const identity = destinationIdentity(config);
  checkDestination(identity.protocol, identity.chain);
  const canonical = { protocol: identity.protocol, chain: identity.chain, remotePath: identity.remotePath };
  const id = 'sha256:' + createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  return { id, ...canonical };
}

function evaluateTarget(entry: Entry, profile: string | null, workspace: string, cliPorts: CliPorts): TargetResult {
  const name = effective(entry, profile, 'name');
  const result: TargetResult = {
    entry: entry.index,
    name: typeof name === 'string' ? name : null,
    context: path.relative(workspace, entry.localPath) || '.',
    localPath: entry.localPath,
    profile,
    isDefaultProfile: profile !== null && profile === entry.defaultProfile,
    status: 'ok',
    warnings: [],
  };
  cliPorts.takeWarnings();
  try {
    if (effective(entry, profile, 'remote')) {
      throw new CliError('REMOTE_UNSUPPORTED', 'The "remote" key is not supported by the command line interface.');
    }
    checkChain(entry, profile);
    const config = resolveServiceConfig(
      entry.config,
      {
        profile,
        workspace,
        localContext: entry.baseDir,
        validator: validateConfig,
        suggestProfile: () => false,
      },
      cliPorts.ports
    );
    result.destination = destinationOf(config);
    resolvedConfigs.set(result, config);
    baseDirs.set(result, entry.baseDir);
  } catch (error) {
    result.status = 'error';
    result.error = resolutionError(error);
  }
  result.warnings = cliPorts.takeWarnings();
  return result;
}

// The entries of the parsed file.
function entriesOf(parsed: any): any[] {
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      throw invalid('The configuration has no entry.');
    }
    return parsed;
  }
  if (parsed !== null && typeof parsed === 'object') {
    return [parsed];
  }
  throw invalid('The configuration must be an object or an array of objects.');
}

function sameFolder(entry: Entry, folder: string): boolean {
  return entry.localPath === folder;
}

// Evaluates the targets of a configuration file: each entry without profiles,
// and each profile of an entry with profiles. A profile is never chosen
// implicitly: every target is listed, and `defaultProfile` is only reported.
export function evaluate(
  configFile: string,
  text: string,
  workspace: string,
  selection: Selection,
  cliPorts: CliPorts
): Evaluation {
  let parsed;
  try {
    parsed = parseConfigText(configFile, text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new CliError('CONFIG_INVALID_JSON', error.message);
    }
    throw error;
  }

  const problems: EntryProblem[] = [];
  const entries: Entry[] = [];
  entriesOf(parsed).forEach((raw, index) => {
    try {
      entries.push(checkEntry(raw, index, workspace, cliPorts));
    } catch (error) {
      if (!(error instanceof CliError)) {
        throw error;
      }
      problems.push({ entry: index, code: error.code, message: error.message });
    }
  });
  // A check of a context records no warning that a target should carry.
  cliPorts.takeWarnings();

  let selected = entries;
  if (selection.context !== undefined) {
    const folder = realLocalPath(getBasePath(selection.context, workspace));
    selected = entries.filter(entry => sameFolder(entry, folder));
    if (selected.length === 0) {
      throw new CliError('CONTEXT_NOT_FOUND', `No valid entry of the configuration has the context ${selection.context}.`);
    }
  }

  let pairs: Array<[Entry, string | null]> = [];
  selected.forEach(entry => {
    (entry.profiles || [null]).forEach(profile => pairs.push([entry, profile]));
  });
  if (selection.profile !== undefined) {
    pairs = pairs.filter(([, profile]) => profile === selection.profile);
    if (pairs.length === 0) {
      throw new CliError('PROFILE_NOT_FOUND', `No selected entry of the configuration has the profile ${selection.profile}.`);
    }
  }

  return {
    targets: pairs.map(([entry, profile]) => evaluateTarget(entry, profile, workspace, cliPorts)),
    problems,
  };
}
