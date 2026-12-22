// The commands that connect to one SFTP target (pigeon doctor, pigeon plan):
// configuration, protocol, destination policy, trust store, credentials and
// connection, then the final step of the command, without writing anything
// anywhere. Each step stops the next ones. This module does not load ssh2: it
// requires connection.ts once the destination policy allows the destination.
import * as fs from 'fs';
import * as path from 'path';
import { checkConnectOptions, connectionEntries } from './connectOptions';
import { CliError, EXIT_CANCELLED, EXIT_CONFIG, EXIT_INTERNAL, EXIT_NETWORK, EXIT_OK, EXIT_POLICY, ProblemsError } from './errors';
import { document, Output } from './output';
import { CliPorts } from './policy';
import { isInside } from './realPath';
import { Destination, Evaluation, resolvedConfigOf, TargetResult } from './targets';
import { printable } from './text';
import EndEvent, { OnEnd } from '../core/endEvent';
import type { FileSystem } from '../core/fs';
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

export type ConnectedCommand = 'doctor' | 'plan';

export interface ConnectedContext {
  json: boolean;
  workspace: string;
  configFile: string;
  evaluation: Evaluation;
  cliPorts: CliPorts;
  platform: string;
  env: { [name: string]: string | undefined };
  home: string;
  interrupts?: Interrupts;
  // Other folders than the workspace where the destination policy may not be.
  policyForbiddenIn?: string[];
  // For a program that goes on after the command: nothing of the connection
  // remains once the command ends, even when the server keeps its side open.
  persistent?: boolean;
  // Called once the connection is open.
  onConnected?(): void;
}

// The checks before the final step, the same for each command.
const CHECKS = ['configuration', 'protocol', 'policy', 'hostKeys', 'credentials', 'connection'];

export interface Check {
  check: string;
  status: 'ok' | 'warning' | 'failed' | 'skipped';
  code?: string;
  message?: string;
}

// What the final step of a command receives, once the connection is open.
export interface FinalStep {
  // The resolved configuration of the target: it holds the credentials, and
  // is never written in an output.
  config: any;
  target: TargetResult;
  destination: Destination;
  remoteFs: FileSystem;
  // Closes every connection before the end of the step; returns at once.
  close(): void;
  // The interruption of the command, as an end of the work in progress.
  onInterrupt: OnEnd;
  // Whether the command is interrupted. The cause is noted before the
  // connection is closed.
  interrupted(): boolean;
  // The promise, or the interruption when it comes first.
  settled<T>(promise: Promise<T>): Promise<T>;
}

export interface FinalResult {
  // The final check passes with this warning.
  warning?: CliError;
  // Fields that the output gives after the checks.
  fields?: { [name: string]: unknown };
}

export interface ConnectedCommandSpec {
  command: ConnectedCommand;
  // The name of the check of the final step.
  finalCheck: string;
  run(step: FinalStep): Promise<FinalResult>;
  // The lines of the text output between the checks and the last line.
  textLines?(fields: any): string[];
}

// The platforms where the trust store and the policy are read with the checks
// of their owner and modes.
export function checkPlatform(platform: string, command: ConnectedCommand) {
  if (platform === 'win32') {
    throw new CliError(
      'PLATFORM_UNSUPPORTED',
      `pigeon ${command} is not supported on Windows: the trust store and the destination policy cannot be checked there.`,
      EXIT_CONFIG
    );
  }
}

function selectTarget(evaluation: Evaluation, command: ConnectedCommand): TargetResult {
  const { targets } = evaluation;
  if (targets.length !== 1) {
    throw new CliError(
      'TARGET_AMBIGUOUS',
      `pigeon ${command} needs exactly one target, and the selection has ${targets.length}. ` +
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
export function withDeadline<T>(promise: Promise<T>, delay: number, error: () => CliError): Promise<T> {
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
export function wouldBeRealPath(folder: string): string {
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

// The result of a command that connects, before it is written: `fields` are the
// fields of its JSON document.
export interface ConnectedResult {
  exitCode: number;
  fields: any;
  warning: CliError | null;
}

export async function runConnected(context: ConnectedContext, spec: ConnectedCommandSpec): Promise<Output> {
  const { command } = spec;
  const { exitCode, fields, warning } = await connectedResult(context, spec);
  if (context.json) {
    return { stdout: document(command, exitCode, fields), stderr: '', exitCode };
  }
  return { stdout: textOf(command, fields, warning, spec.textLines ? spec.textLines(fields) : []), stderr: '', exitCode };
}

export async function connectedResult(context: ConnectedContext, spec: ConnectedCommandSpec): Promise<ConnectedResult> {
  const { command } = spec;
  const names = [...CHECKS, spec.finalCheck];
  const checks: Check[] = names.map(check => ({ check, status: 'skipped' as const }));
  let step = 0;
  let target: TargetResult | null = null;
  let destination: Destination | null = null;
  const policy: { file: string; allowed: boolean | null } = {
    file: destinationPolicyPath(context.platform, context.env, context.home),
    allowed: null,
  };
  let warning: CliError | null = null;
  let finalFields: { [name: string]: unknown } = {};

  let interrupted: Interrupt | null = null;
  const interruptEvent = new EndEvent();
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
      // The cause first, then the end of the work in progress, then the
      // connections.
      interrupted = reason;
      try {
        interruptEvent.emit(interruption(reason));
      } catch (error) {
        // A listener that throws: the connections are closed all the same.
      }
      if (connection) {
        connection.close();
      }
      wake(interruption(reason));
    });
  }

  const pass = () => {
    checks[step] = { check: names[step], status: 'ok' };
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
    target = selectTarget(context.evaluation, command);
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
      throw new CliError('PROTOCOL_UNSUPPORTED', `The target does not use SFTP: pigeon ${command} connects only to SFTP servers.`);
    }
    checkConnectOptions(config);
    pass();

    // 3. Destination policy, outside the workspace.
    throwIfInterrupted();
    const policyFolder = wouldBeRealPath(path.dirname(policy.file));
    if ([context.workspace, ...(context.policyForbiddenIn || [])].some(folder => isInside(policyFolder, folder))) {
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
    const opened = connector.createConnection({
      config,
      prepared,
      baseDir: target.localPath,
      workspace: context.workspace,
      storePath,
      configPorts: context.cliPorts.ports,
      persistent: context.persistent,
    });
    connection = opened;
    // Each connection within its own timeout, then the SFTP channel within the
    // timeout of the configuration.
    const timeouts = connectionEntries(config).map(entry =>
      entry.connectTimeout === undefined ? SSH2_READY_TIMEOUT : entry.connectTimeout
    );
    const openDelay = timeouts.reduce((sum, timeout) => sum + timeout, 0) + config.connectTimeout;
    const remoteFs = await settled(
      withDeadline(
        opened.open(),
        openDelay,
        () => new CliError('CONNECTION_TIMEOUT', 'The server did not complete the connection in time.', EXIT_NETWORK)
      )
    );
    if (context.onConnected) {
      context.onConnected();
    }
    pass();

    // 7. The final step of the command.
    const result = await spec.run({
      config,
      target,
      destination,
      remoteFs,
      close: () => opened.close(),
      onInterrupt: interruptEvent.on,
      interrupted: () => interrupted !== null,
      settled,
    });
    throwIfInterrupted();
    if (result.warning) {
      warning = result.warning;
      checks[step] = { check: names[step], status: 'warning', code: warning.code, message: warning.message };
      step += 1;
    } else {
      pass();
    }
    finalFields = result.fields || {};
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
        (connection as import('./connection').Connection).close();
      } catch (error) {
        // A listener of the end that throws: the connections are closed all
        // the same.
      }
      if (context.persistent) {
        (connection as import('./connection').Connection).drop();
      }
    }
    unsubscribe();
  }

  if (failure) {
    checks[step] = { check: names[step], status: 'failed', code: failure.code, message: failure.message };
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
    if (failure instanceof ProblemsError) {
      fields.error.problems = failure.problems;
    }
  } else {
    Object.assign(fields, finalFields);
  }
  return { exitCode, fields, warning };
}

function endpointText({ host, port, username }: { host: string | null; port: number; username: string | null }): string {
  const user = username === null ? '' : `${printable(username)}@`;
  return `${user}${printable(host === null ? '?' : host)}:${port}`;
}

function textOf(command: ConnectedCommand, fields: any, warning: CliError | null, extra: string[]): string {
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
  if (extra.length > 0) {
    lines.push(...extra, '');
  }
  if (fields.error) {
    lines.push(`pigeon ${command} failed (${fields.error.code}).`);
  } else {
    lines.push(warning ? `pigeon ${command} passed, with a warning.` : `pigeon ${command} passed.`);
  }
  return lines.join('\n') + '\n';
}
