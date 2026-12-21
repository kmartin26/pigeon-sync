// `pigeon doctor`: checks one target from its configuration to its remote
// folder, without writing anything anywhere: configuration, protocol,
// destination policy, trust store, credentials, connection and remote path.
// Each step stops the next ones. This module does not load ssh2: it requires
// connection.ts once the destination policy allows the destination.
import * as fs from 'fs';
import * as path from 'path';
import { checkConnectOptions, connectionEntries } from './connectOptions';
import { CliError, EXIT_CANCELLED, EXIT_CONFIG, EXIT_INTERNAL, EXIT_NETWORK, EXIT_OK, EXIT_POLICY } from './errors';
import { document, Output } from './output';
import { CliPorts } from './policy';
import { isInside } from './realPath';
import { Destination, Evaluation, resolvedConfigOf, TargetResult } from './targets';
import { printable } from './text';
import { trustStorePath } from '../core/hostKeys/protectedFile';
import { destinationPolicyPath, isAllowed, PolicyError, readDestinationPolicy } from '../core/policy';

// Why a command that connects stops before its end: a signal, or an error that
// nothing expected.
export type Interrupt = 'signal' | 'unexpected';

// Given by the entry point: the handler is called on SIGINT, SIGTERM or SIGHUP,
// and on an error that nothing expected, until the output is written.
export interface Interrupts {
  subscribe(handler: (reason: Interrupt) => void): () => void;
}

export interface DoctorContext {
  json: boolean;
  workspace: string;
  configFile: string;
  evaluation: Evaluation;
  cliPorts: CliPorts;
  platform: string;
  env: { [name: string]: string | undefined };
  home: string;
  interrupts?: Interrupts;
}

const CHECKS = ['configuration', 'protocol', 'policy', 'hostKeys', 'credentials', 'connection', 'remotePath'] as const;
type CheckName = typeof CHECKS[number];

interface Check {
  check: CheckName;
  status: 'ok' | 'warning' | 'failed' | 'skipped';
  code?: string;
  message?: string;
}

// The platforms where the trust store and the policy are read with the checks
// of their owner and modes.
export function checkPlatform(platform: string) {
  if (platform === 'win32') {
    throw new CliError(
      'PLATFORM_UNSUPPORTED',
      'pigeon doctor is not supported on Windows: the trust store and the destination policy cannot be checked there.',
      EXIT_CONFIG
    );
  }
}

function selectTarget(evaluation: Evaluation): TargetResult {
  const { targets } = evaluation;
  if (targets.length !== 1) {
    throw new CliError(
      'TARGET_AMBIGUOUS',
      `pigeon doctor needs exactly one target, and the selection has ${targets.length}. ` +
        'Choose one with --profile or --context (pigeon targets lists them).'
    );
  }
  return targets[0];
}

function interruption(reason: Interrupt): CliError {
  return reason === 'signal'
    ? new CliError('CANCELLED', 'The command was cancelled.', EXIT_CANCELLED)
    : new CliError('INTERNAL_ERROR', 'Internal error.', EXIT_INTERNAL);
}

// The wait of ssh2 for a connection without connectTimeout (a hop).
const SSH2_READY_TIMEOUT = 20000;

// Fails with `error` when the promise is not settled within `delay`
// milliseconds. The SSH timeouts end with the authentication: an open of the
// SFTP channel or a request that the server never answers needs its own.
function withDeadline<T>(promise: Promise<T>, delay: number, error: () => CliError): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((resolve, reject) => {
    timer = setTimeout(() => reject(error()), delay); // DevSkim: ignore DS172411
  });
  return Promise.race([promise, expired]).then(
    value => {
      clearTimeout(timer);
      return value;
    },
    reason => {
      clearTimeout(timer);
      throw reason;
    }
  );
}

// The real path that a folder would have: its first existing ancestor, real,
// and the missing names below it. The real path of the system, as the
// workspace has it: on a disk that ignores the letter case, the JavaScript
// realpath keeps the case of its argument.
function wouldBeRealPath(folder: string): string {
  const missing: string[] = [];
  let current = folder;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing.reverse());
    } catch (error) {
      const parent = path.dirname(current);
      if (parent === current) {
        return folder;
      }
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

export async function runDoctor(context: DoctorContext): Promise<Output> {
  const checks: Check[] = CHECKS.map(check => ({ check, status: 'skipped' as const }));
  let step = 0;
  let target: TargetResult | null = null;
  let destination: Destination | null = null;
  const policy: { file: string; allowed: boolean | null } = {
    file: destinationPolicyPath(context.platform, context.env, context.home),
    allowed: null,
  };
  let warning: CliError | null = null;

  let interrupted: Interrupt | null = null;
  let wake: (error: CliError) => void = () => undefined;
  const interruptedPromise = new Promise<never>((resolve, reject) => {
    wake = reject;
  });
  interruptedPromise.catch(() => undefined);
  let connection: import('./connection').Connection | null = null;
  let unsubscribe = () => undefined as void;
  if (context.interrupts) {
    unsubscribe = context.interrupts.subscribe(reason => {
      if (interrupted !== null) {
        return;
      }
      interrupted = reason;
      if (connection) {
        connection.close();
      }
      wake(interruption(reason));
    });
  }

  const pass = () => {
    checks[step] = { check: CHECKS[step], status: 'ok' };
    step += 1;
  };
  const throwIfInterrupted = () => {
    if (interrupted !== null) {
      throw interruption(interrupted);
    }
  };
  const settled = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, interruptedPromise]);

  let failure: CliError | null = null;
  try {
    // 1. Configuration: exactly one valid target.
    target = selectTarget(context.evaluation);
    if (target.status !== 'ok' || !target.destination) {
      const error = target.error || { code: 'CONFIG_INVALID', message: 'The target is not valid.' };
      if (error.code === 'HOP_CHAIN_UNSUPPORTED') {
        pass();
      }
      throw new CliError(error.code, error.message, EXIT_CONFIG);
    }
    destination = target.destination;
    const config = resolvedConfigOf(target);
    pass();

    // 2. Protocol: SFTP, and the options that a configuration may give.
    if (destination.protocol !== 'sftp') {
      throw new CliError('PROTOCOL_UNSUPPORTED', 'The target does not use SFTP: pigeon doctor connects only to SFTP servers.');
    }
    checkConnectOptions(config);
    pass();

    // 3. Destination policy, outside the workspace.
    throwIfInterrupted();
    if (isInside(wouldBeRealPath(path.dirname(policy.file)), context.workspace)) {
      throw new CliError(
        'POLICY_INSIDE_WORKSPACE',
        `The destination policy ${policy.file} is inside the workspace: the workspace would choose its own destinations.`,
        EXIT_POLICY
      );
    }
    let read;
    try {
      read = readDestinationPolicy(policy.file);
    } catch (error) {
      if (error instanceof PolicyError) {
        throw new CliError(error.code, error.message, EXIT_POLICY);
      }
      throw error;
    }
    policy.allowed = isAllowed(read, destination.id, 'read');
    if (!policy.allowed) {
      throw new CliError(
        'DESTINATION_NOT_ALLOWED',
        `The destination policy ${policy.file} does not allow reading the destination ${destination.id}.`,
        EXIT_POLICY
      );
    }
    pass();

    // 4. Trust store: from here on, ssh2 is loaded.
    throwIfInterrupted();
    const connector: typeof import('./connection') = require('./connection');
    const storePath = trustStorePath(context.platform, context.env, context.home);
    connector.checkHostKeys(config, storePath);
    pass();

    // 5. Credentials, read and checked without any prompt.
    throwIfInterrupted();
    const prepared = connector.prepareCredentials(config, context.cliPorts.readPrivateKey);
    pass();

    // 6. Connection and authentication of each connection. The checks above
    // run without a pause: a signal received meanwhile is handled first.
    await new Promise(resolve => setImmediate(resolve));
    throwIfInterrupted();
    connection = connector.createConnection({
      config,
      prepared,
      baseDir: target.localPath,
      workspace: context.workspace,
      storePath,
      configPorts: context.cliPorts.ports,
    });
    // Each connection within its own timeout, then the SFTP channel within the
    // timeout of the configuration.
    const timeouts = connectionEntries(config).map(entry =>
      entry.connectTimeout === undefined ? SSH2_READY_TIMEOUT : entry.connectTimeout
    );
    const openDelay = timeouts.reduce((sum, timeout) => sum + timeout, 0) + config.connectTimeout;
    const remoteFs = await settled(
      withDeadline(
        connection.open(),
        openDelay,
        () => new CliError('CONNECTION_TIMEOUT', 'The server did not complete the connection in time.', EXIT_NETWORK)
      )
    );
    pass();

    // 7. Remote path, by lstat only, within the timeout of the configuration.
    const state = await settled(
      withDeadline(
        connector.inspectRemotePath(remoteFs, config.remotePath),
        config.connectTimeout,
        () => new CliError('CONNECTION_TIMEOUT', 'The server did not answer the read of the remote path in time.', EXIT_NETWORK)
      )
    );
    throwIfInterrupted();
    if (state === 'not-folder') {
      throw new CliError('REMOTE_PATH_NOT_FOLDER', 'The remote path is not a folder: a file, a link or another type.', EXIT_CONFIG);
    }
    if (state === 'missing') {
      warning = new CliError('REMOTE_PATH_MISSING', 'The remote path does not exist yet: a first upload will create it.', EXIT_OK);
      checks[step] = { check: CHECKS[step], status: 'warning', code: warning.code, message: warning.message };
      step += 1;
    } else {
      pass();
    }
  } catch (error) {
    // A check before the connection runs without a pause: a signal received
    // meanwhile comes first, even when the check fails.
    if (connection === null && interrupted === null) {
      await new Promise(resolve => setImmediate(resolve));
    }
    if (interrupted !== null) {
      failure = interruption(interrupted);
    } else if (error instanceof CliError) {
      failure = error;
    } else {
      failure = new CliError('INTERNAL_ERROR', 'Internal error.', EXIT_INTERNAL);
    }
  } finally {
    if (connection) {
      try {
        connection.close();
      } catch (error) {
        // A listener of the end that throws: the connections are closed all
        // the same.
      }
    }
    unsubscribe();
  }

  if (failure) {
    checks[step] = { check: CHECKS[step], status: 'failed', code: failure.code, message: failure.message };
  }
  const exitCode = failure ? failure.exitCode : EXIT_OK;
  const fields: any = {
    workspace: context.workspace,
    configFile: context.configFile,
    target: target && { entry: target.entry, name: target.name, profile: target.profile, context: target.context },
    destination,
    policy,
    checks,
  };
  if (failure) {
    fields.error = { code: failure.code, message: failure.message };
    if (failure.details) {
      fields.error.details = failure.details;
    }
  }
  if (context.json) {
    return { stdout: document('doctor', exitCode, fields), stderr: '', exitCode };
  }
  return { stdout: textOf(fields, warning), stderr: '', exitCode };
}

function endpointText({ host, port, username }: { host: string | null; port: number; username: string | null }): string {
  const user = username === null ? '' : `${printable(username)}@`;
  return `${user}${printable(host === null ? '?' : host)}:${port}`;
}

function textOf(fields: any, warning: CliError | null): string {
  const lines = [`Workspace: ${printable(fields.workspace)}`, `Configuration: ${printable(fields.configFile)}`];
  if (fields.target) {
    const { context, profile, name } = fields.target;
    const parts = [printable(context)];
    if (profile !== null) {
      parts.push(`profile ${printable(profile)}`);
    }
    if (name !== null) {
      parts.push(`"${printable(name)}"`);
    }
    lines.push(`Target: ${parts.join(' | ')}`);
  }
  const destination: Destination | null = fields.destination;
  if (destination && destination.chain.length > 0) {
    const server = destination.chain[destination.chain.length - 1];
    lines.push(`Destination: ${destination.protocol} ${endpointText(server)} ${printable(destination.remotePath)}`);
    destination.chain.slice(0, -1).forEach(link => lines.push(`  through ${endpointText(link)}`));
    lines.push(`  id ${destination.id}`);
  }
  lines.push(`Destination policy: ${printable(fields.policy.file)}`);
  lines.push('');
  (fields.checks as Check[]).forEach(check => {
    const detail = check.code ? ` ${check.code}: ${printable(check.message || '')}` : '';
    lines.push(`[${check.status}] ${check.check}${detail}`);
  });
  lines.push('');
  if (fields.error) {
    lines.push(`pigeon doctor failed (${fields.error.code}).`);
  } else {
    lines.push(warning ? 'pigeon doctor passed, with a warning.' : 'pigeon doctor passed.');
  }
  return lines.join('\n') + '\n';
}
