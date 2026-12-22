import { EXIT_CONFIG, EXIT_OK } from './errors';
import { Destination, Evaluation, TargetResult } from './targets';
import { printable, toJson } from './text';

// The version of the JSON documents. A change that removes or changes a field
// gives a new version; an added field does not.
export const SCHEMA_VERSION = 1;

export interface Output {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface Report {
  command: 'config check' | 'targets';
  workspace: string;
  configFile: string;
  evaluation: Evaluation;
}

export function document(command: string | null, exitCode: number, fields: object): string {
  return toJson({ schemaVersion: SCHEMA_VERSION, command, ok: exitCode === EXIT_OK, exitCode, ...fields }) + '\n';
}

export function errorOutput(
  json: boolean,
  command: string | null,
  error: { code: string; message: string; exitCode: number; details?: object },
  hint?: string
): Output {
  if (json) {
    const fields: any = { code: error.code, message: error.message };
    if (error.details) {
      fields.details = error.details;
    }
    return {
      stdout: document(command, error.exitCode, { error: fields }),
      stderr: '',
      exitCode: error.exitCode,
    };
  }
  const lines = [`pigeon: ${printable(error.message)} (${error.code})`];
  if (hint) {
    lines.push(hint);
  }
  return { stdout: '', stderr: lines.join('\n') + '\n', exitCode: error.exitCode };
}

export function versionOutput(json: boolean, version: string): Output {
  return {
    stdout: json ? document('version', EXIT_OK, { version }) : `${version}\n`,
    stderr: '',
    exitCode: EXIT_OK,
  };
}

export function reportExitCode({ targets, problems }: Evaluation): number {
  return problems.length === 0 && targets.every(target => target.status === 'ok') ? EXIT_OK : EXIT_CONFIG;
}

export function jsonTarget(target: TargetResult, withDestination: boolean): object {
  const fields: any = {
    entry: target.entry,
    name: target.name,
    context: target.context,
    localPath: target.localPath,
    profile: target.profile,
    isDefaultProfile: target.isDefaultProfile,
    status: target.status,
  };
  if (target.destination && withDestination) {
    fields.destination = target.destination;
  }
  if (target.error) {
    fields.error = target.error;
  }
  fields.warnings = target.warnings;
  return fields;
}

function label(target: TargetResult): string {
  const parts = [printable(target.context)];
  if (target.profile !== null) {
    parts.push(`profile ${printable(target.profile)}${target.isDefaultProfile ? ' (default)' : ''}`);
  }
  if (target.name !== null) {
    parts.push(`"${printable(target.name)}"`);
  }
  return parts.join(' | ');
}

function endpoint({ host, port, username }: { host: string | null; port: number; username: string | null }): string {
  const user = username === null ? '' : `${printable(username)}@`;
  return `${user}${printable(host === null ? '?' : host)}:${port}`;
}

function destinationLines(destination: Destination): string[] {
  const { protocol, chain, remotePath } = destination;
  if (chain.length === 0) {
    return [`  ${protocol} ${printable(remotePath)}`];
  }
  const server = chain[chain.length - 1];
  const lines = [`  ${protocol} ${endpoint(server)} ${printable(remotePath)}`];
  chain.slice(0, -1).forEach(link => lines.push(`    through ${endpoint(link)}`));
  lines.push(`  id ${destination.id}`);
  return lines;
}

function targetLines(target: TargetResult, withDestination: boolean): string[] {
  const lines = [`[${target.status}] ${label(target)}`];
  if (target.destination && withDestination) {
    lines.push(...destinationLines(target.destination));
  }
  if (target.error) {
    lines.push(`  error ${target.error.code}: ${printable(target.error.message)}`);
  }
  target.warnings.forEach(warning => lines.push(`  warning ${warning.code}: ${printable(warning.message)}`));
  return lines;
}

export function reportOutput(json: boolean, report: Report): Output {
  const { command, workspace, configFile, evaluation } = report;
  const exitCode = reportExitCode(evaluation);
  const withDestination = command === 'targets';
  const invalid = evaluation.targets.filter(target => target.status !== 'ok').length;
  const summary = {
    targets: evaluation.targets.length,
    valid: evaluation.targets.length - invalid,
    invalid,
    problems: evaluation.problems.length,
  };

  if (json) {
    const fields: any = {
      workspace,
      configFile,
      targets: evaluation.targets.map(target => jsonTarget(target, withDestination)),
      problems: evaluation.problems,
    };
    if (command === 'config check') {
      fields.summary = summary;
    }
    return { stdout: document(command, exitCode, fields), stderr: '', exitCode };
  }

  const lines = [`Workspace: ${printable(workspace)}`, `Configuration: ${printable(configFile)}`, ''];
  evaluation.targets.forEach(target => lines.push(...targetLines(target, withDestination)));
  evaluation.problems.forEach(problem =>
    lines.push(`[problem] entry ${problem.entry}: ${problem.code}: ${printable(problem.message)}`)
  );
  lines.push('');
  lines.push(
    `${summary.targets} target(s): ${summary.valid} valid, ${summary.invalid} invalid; ` +
      `${summary.problems} entry problem(s).`
  );
  return { stdout: lines.join('\n') + '\n', stderr: '', exitCode };
}
