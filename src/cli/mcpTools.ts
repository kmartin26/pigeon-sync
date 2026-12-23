// What the tools of `pigeon mcp` do: the same checks, connection and plan as
// the commands of the command line interface, called directly, and results
// that hold no secret, no path of the files of the user, and a bounded number
// of entries. This module does not load the MCP library nor ssh2.
import * as path from 'path';
import type * as z from 'zod/v4';
import type { ConnectedCommandSpec, ConnectedResult, Interrupt, Interrupts } from './connected';
import { connectedResult } from './connected';
import { CliError, EXIT_CANCELLED, EXIT_INTERNAL, EXIT_OK, EXIT_USAGE } from './errors';
import { conflictMessage, mcpMessage } from './mcpMessages';
import { OperationQueue } from './mcpQueue';
import { identityOfFolder } from './localDoor';
import { MAX_RESULT_SIZE } from './mcpSchemas';
import { checkUnchanged, Root, RootsEnvironment } from './mcpRoots';
import { jsonTarget, reportExitCode, SCHEMA_VERSION } from './output';
import { CliPorts, createCliPorts } from './policy';
import { Evaluation, evaluate, TargetResult } from './targets';
import { toJson } from './text';
import { readConfigFile, Workspace } from './workspace';
import { CONFIG_PATH } from '../constants';
import { normalizeSelection, SelectionError } from '../core/sync/selection';

const MAX_TARGETS = 100;
const MAX_PLAN = { operations: 300, extraneous: 100, skipped: 100 };
const MAX_PROBLEMS = 100;

export interface TargetArguments {
  workspace: string;
  context?: string;
  profile?: string;
}

export interface PlanArguments extends TargetArguments {
  direction: 'upload';
  paths?: string[];
}

// One call of a tool, which can be interrupted: by its cancellation or by the
// end of the server ('signal'), or by an error that no call explains
// ('unexpected'). A handler that subscribes after that is called at once.
export class Call implements Interrupts {
  private reason: Interrupt | null = null;
  private readonly handlers = new Set<(reason: Interrupt) => void>();

  interrupt(reason: Interrupt) {
    if (this.reason === null) {
      this.reason = reason;
      Array.from(this.handlers).forEach(handler => handler(reason));
      this.handlers.clear();
    }
  }

  subscribe(handler: (reason: Interrupt) => void): () => void {
    if (this.reason !== null) {
      handler(this.reason);
      return () => undefined;
    }
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  // The error of the interruption, or null.
  get error(): CliError | null {
    return this.reason === null ? null : interruption(this.reason);
  }
}

function interruption(reason: Interrupt): CliError {
  return reason === 'signal'
    ? new CliError('CANCELLED', 'The call was cancelled.', EXIT_CANCELLED)
    : new CliError('INTERNAL_ERROR', 'Internal error.', EXIT_INTERNAL);
}

interface Failure {
  code: string;
  message: string;
}

const shown = <T extends Failure>(failure: T): T => ({ ...failure, message: mcpMessage(failure.code, failure.message) });

// The error of a result. An error that is not one of the command line
// interface gives a fixed message: its text can quote anything.
export function errorOf(error: unknown): Failure {
  return error instanceof CliError
    ? shown({ code: error.code, message: error.message })
    : { code: 'INTERNAL_ERROR', message: 'Internal error.' };
}

export function failed(error: unknown): object {
  return { schemaVersion: SCHEMA_VERSION, ok: false, error: errorOf(error) };
}

// The result with as many entries as its size allows: each limit is divided by
// two until it fits.
function fitted(make: (divisor: number) => object): object {
  for (let divisor = 1; divisor <= 1024; divisor *= 2) {
    const value = make(divisor);
    if (Buffer.byteLength(toJson(value)) <= MAX_RESULT_SIZE) {
      return value;
    }
  }
  throw new CliError('RESULT_TOO_LARGE', 'The result is too large.', EXIT_INTERNAL);
}

// The first entries of a list, and how many there are.
function cut<T>(list: T[], limit: number, divisor: number): { list: T[]; count: { total: number; returned: number } } {
  const kept = list.slice(0, Math.floor(limit / divisor));
  return { list: kept, count: { total: list.length, returned: kept.length } };
}

const isCut = (counts: { [name: string]: { total: number; returned: number } }) =>
  Object.keys(counts).some(name => counts[name].returned < counts[name].total);

interface Evaluated {
  workspace: Workspace;
  cliPorts: CliPorts;
  evaluation: Evaluation;
}

export class Tools {
  constructor(
    private readonly roots: Root[],
    private readonly environment: RootsEnvironment,
    private readonly queue: OperationQueue = new OperationQueue()
  ) {}

  listTargets(args: { workspace?: string }): object {
    const roots = args.workspace === undefined ? this.roots : [this.rootOf(args.workspace)];
    const evaluated = roots.map(root => {
      try {
        const { workspace, evaluation } = this.evaluate(root);
        return { root, workspace, evaluation, error: null };
      } catch (error) {
        return { root, workspace: null, evaluation: null, error: errorOf(error) };
      }
    });
    return fitted(divisor => ({
      schemaVersion: SCHEMA_VERSION,
      ok: true,
      workspaces: evaluated.map(({ root, workspace, evaluation, error }) => {
        if (!evaluation || !workspace) {
          return { workspace: root.id, folder: root.folder, ok: false, error };
        }
        const targets = cut(evaluation.targets, MAX_TARGETS, divisor);
        const problems = cut(evaluation.problems, MAX_PROBLEMS, divisor);
        const counts = { targets: targets.count, problems: problems.count };
        return {
          workspace: root.id,
          folder: root.folder,
          configFile: workspace.configFile,
          ok: reportExitCode(evaluation) === EXIT_OK,
          targets: targets.list.map(shownTarget),
          problems: problems.list.map(shown),
          counts,
          truncated: isCut(counts),
        };
      }),
    }));
  }

  async checkConnection(args: TargetArguments, call: Call): Promise<object> {
    const { doctorSpec }: typeof import('./doctor') = require('./doctor');
    const { root, result } = await this.connect(args, call, () => doctorSpec);
    return fitted(divisor => connectedFields(root, result, divisor));
  }

  async planSync(args: PlanArguments, call: Call): Promise<object> {
    // Before anything is looked at, as the command line.
    const select = selectionOf(args.paths);
    const { planSpec }: typeof import('./plan') = require('./plan');
    const { root, result } = await this.connect(args, call, localRootId => planSpec({ select, localRootId }));
    return fitted(divisor => {
      const fields: any = connectedFields(root, result, divisor);
      const { plan } = result.fields;
      if (plan) {
        const operations = cut(plan.operations, MAX_PLAN.operations, divisor);
        const extraneous = cut(plan.extraneous, MAX_PLAN.extraneous, divisor);
        const skipped = cut(plan.skipped, MAX_PLAN.skipped, divisor);
        fields.plan = {
          ...plan,
          selection: plan.selection.length,
          operations: operations.list,
          extraneous: extraneous.list,
          skipped: skipped.list,
        };
        fields.counts = { operations: operations.count, extraneous: extraneous.count, skipped: skipped.count };
        fields.truncated = isCut(fields.counts);
      }
      return fields;
    });
  }

  // The value is never repeated, and nothing is looked at on the disk.
  private rootOf(id: string): Root {
    const root = this.roots.find(candidate => candidate.id === id);
    if (!root) {
      throw new CliError('WORKSPACE_NOT_ALLOWED', 'The workspace is not served.', EXIT_USAGE);
    }
    return root;
  }

  // The configuration of a workspace, read and resolved again for each call:
  // nothing is shared between two calls.
  private evaluate(root: Root): Evaluated {
    checkUnchanged(root);
    // Named from the folder that was given when the server started, which is not
    // resolved again: a link put in its place never becomes the workspace.
    const workspace = { folder: root.folder, alias: root.alias, configFile: path.join(root.folder, CONFIG_PATH) };
    const text = readConfigFile(workspace);
    const cliPorts = createCliPorts({
      workspace: root.folder,
      workspaceAlias: root.alias,
      workspaceAliasPaths: root.aliasPaths,
      home: this.environment.home,
      env: this.environment.env,
    });
    const evaluation = evaluate(workspace.configFile, text, root.folder, {}, cliPorts);
    // The folder that was read is the one that was checked.
    checkUnchanged(root);
    return { workspace, cliPorts, evaluation };
  }

  private async connect(
    args: TargetArguments,
    call: Call,
    specOf: (localRootId: string | undefined) => ConnectedCommandSpec
  ): Promise<{ root: Root; result: ConnectedResult }> {
    const root = this.rootOf(args.workspace);
    const slot = await this.queue.enter(handler => call.subscribe(reason => handler(interruption(reason))));
    try {
      if (call.error) {
        throw call.error;
      }
      const { workspace, cliPorts, evaluation } = this.evaluate(root);
      const targets = selected(evaluation.targets, args);
      // The identity of the local folder while the root is still the one of
      // the user: the plan reads this folder, and no other one put in its
      // place later. A folder that is gone has an identity that no other one has.
      const localRootId = targets.length === 1 ? identityOfFolder(targets[0].localPath) || 'missing' : undefined;
      checkUnchanged(root);
      const result = await connectedResult(
        {
          json: true,
          workspace: root.folder,
          configFile: workspace.configFile,
          evaluation: { targets, problems: evaluation.problems },
          cliPorts,
          platform: this.environment.platform,
          env: this.environment.env,
          home: this.environment.home,
          interrupts: call,
          policyForbiddenIn: this.roots.map(other => other.folder),
          persistent: true,
          onConnected: () => slot.connected(),
        },
        specOf(localRootId)
      );
      // Nothing is looked at for a call that was interrupted.
      if (call.error) {
        throw call.error;
      }
      // The folder can be replaced while the server is awaited: nothing is
      // shown of another one.
      checkUnchanged(root);
      return { root, result };
    } finally {
      slot.release();
    }
  }
}

// The targets with exactly this context and this profile. They are compared
// with the targets of the configuration: a value of the client never reaches
// the disk.
function selected(targets: TargetResult[], { context, profile }: TargetArguments): TargetResult[] {
  const inContext = context === undefined ? targets : targets.filter(target => target.context === context);
  if (context !== undefined && inContext.length === 0) {
    throw new CliError('CONTEXT_NOT_FOUND', 'No target has this context.');
  }
  const inProfile = profile === undefined ? inContext : inContext.filter(target => target.profile === profile);
  if (profile !== undefined && inProfile.length === 0) {
    throw new CliError('PROFILE_NOT_FOUND', 'No target has this profile.');
  }
  return inProfile;
}

function selectionOf(paths: string[] | undefined): string[] | undefined {
  if (paths === undefined) {
    return undefined;
  }
  try {
    return normalizeSelection(paths);
  } catch (error) {
    if (error instanceof SelectionError) {
      throw new CliError('PATH_INVALID', error.message, EXIT_USAGE);
    }
    throw error;
  }
}

// The arguments of a call, checked against the schema of its tool. The message
// names the known arguments that are wrong, and nothing that the client gave.
export function parsed<S extends z.ZodObject>(schema: S, args: unknown): z.output<S> {
  const { success, data, error } = schema.safeParse(args);
  if (success) {
    return data;
  }
  const names = Object.keys(schema.shape).filter(name => error.issues.some(issue => issue.path[0] === name));
  const wrong = names.length > 0 ? `check ${names.join(', ')}` : 'an argument is not one of the tool';
  throw new CliError('ARGUMENTS_INVALID', `The arguments do not match the schema of the tool: ${wrong}.`, EXIT_USAGE);
}

function shownTarget(target: TargetResult): object {
  const fields: any = jsonTarget(target, true);
  if (fields.error) {
    fields.error = shown(fields.error);
  }
  fields.warnings = fields.warnings.map(shown);
  return fields;
}

// The fields of a command that connects, for a client: the workspace by its
// identifier, and neither the policy file nor the trust store by its path.
function connectedFields(root: Root, { exitCode, fields }: ConnectedResult, divisor: number): object {
  const result: any = {
    schemaVersion: SCHEMA_VERSION,
    ok: exitCode === EXIT_OK,
    workspace: root.id,
    target: fields.target,
    destination: fields.destination,
    policy: { allowed: fields.policy.allowed },
    checks: fields.checks.map(check => (check.code ? shown(check) : check)),
  };
  if (fields.error) {
    const { problems, ...error } = fields.error;
    result.error = shown(error);
    if (problems) {
      const roots = [root.folder, fields.destination ? fields.destination.remotePath : ''].filter(Boolean);
      const { list, count } = cut<any>(problems, MAX_PROBLEMS, divisor);
      result.error.problems = list.map(problem =>
        problem.message === undefined ? problem : { ...problem, message: conflictMessage(problem.message, roots) }
      );
      result.counts = { problems: count };
      result.truncated = isCut(result.counts);
    }
  }
  return result;
}
