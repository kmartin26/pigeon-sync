// `pigeon plan --direction upload`: the plan of an upload to one SFTP target,
// made without writing anything anywhere. The checks and the connection of
// pigeon doctor (connected.ts), then the planner of the core, whose remote
// reads go through a view that only reads (remoteView.ts), then the plan
// document with its planId. The connection is closed as soon as the planner
// ends: the files are read for their digests after it. This module loads
// neither ssh2 nor the planner at its start: its final step requires them,
// once the destination policy allows the destination.
import * as path from 'path';
import { ConnectedCommandSpec, ConnectedContext, FinalResult, FinalStep, runConnected } from './connected';
import { CliError, EXIT_CANCELLED, EXIT_INTERNAL, EXIT_NETWORK, EXIT_PLAN, EXIT_USAGE, ProblemsError } from './errors';
import { Output } from './output';
import { baseDirOf } from './targets';
import { printable } from './text';
import type { PlanDocument, PlanOperation } from '../core/sync/planDocument';

export interface PlanRequest {
  // The paths given with --path, normalized; undefined for the whole root.
  select?: string[];
  // The identity that the local root had when the caller checked it; the root
  // must still have it. Undefined: the identity that the plan finds first.
  localRootId?: string;
}

type Cause = 'timedOut' | 'lost';

const CONNECTION_TIMEOUT = 'The server did not answer the reads of the plan in time.';
const CONNECTION_LOST = 'The connection to the server was lost.';

// The status of SFTP for a refused access.
const PERMISSION_DENIED = 3;

// An error of a local read: a code of the system.
const SYSTEM_CODE = /^E[A-Z0-9]+$/;

function problemsError(problems: Array<{ code: string; path: string }>): ProblemsError {
  return new ProblemsError(
    'PLAN_PROBLEMS',
    problems.length === 1 ? 'The plan cannot be made: it has a problem.' : `The plan cannot be made: it has ${problems.length} problems.`,
    EXIT_PLAN,
    problems
  );
}

// A failure of the planner or of the document, as a fixed message: never the
// text of the server or of Node.js. The cause of an end of the connection is
// noted before it is closed: the error alone does not tell a timeout, a lost
// connection and an interruption apart.
function translate(error: any, cause: Cause | null): CliError {
  const { SyncPlanError, SelectionError }: typeof import('../core/sync/syncPlan') = require('../core/sync/syncPlan');
  const { PlanProblemsError }: typeof import('../core/sync/planDocument') = require('../core/sync/planDocument');
  if (cause === 'timedOut') {
    return new CliError('CONNECTION_TIMEOUT', CONNECTION_TIMEOUT, EXIT_NETWORK);
  }
  if (cause === 'lost') {
    return new CliError('CONNECTION_LOST', CONNECTION_LOST, EXIT_NETWORK);
  }
  if (error instanceof CliError) {
    return error;
  }
  if (error instanceof PlanProblemsError) {
    return problemsError(error.problems);
  }
  if (error instanceof SyncPlanError) {
    return new ProblemsError(
      'PLAN_CONFLICT',
      'The plan cannot be made: the local and remote trees conflict.',
      EXIT_PLAN,
      error.problems.map(message => ({ code: 'CONFLICT', message }))
    );
  }
  if (error instanceof SelectionError) {
    return new CliError('PATH_INVALID', 'A path given with --path is not valid.', EXIT_USAGE);
  }
  const code = error && error.code;
  if (typeof code === 'number') {
    return new CliError(
      'REMOTE_UNREADABLE',
      code === PERMISSION_DENIED ? 'The server refused to read a remote path of the plan.' : 'The server could not read a remote path of the plan.',
      EXIT_NETWORK
    );
  }
  if (typeof code === 'string' && SYSTEM_CODE.test(code)) {
    return new CliError('LOCAL_UNREADABLE', 'A local file or folder of the plan could not be read.', EXIT_PLAN);
  }
  return new CliError('INTERNAL_ERROR', 'Internal error.', EXIT_INTERNAL);
}

async function planStep(step: FinalStep, request: PlanRequest): Promise<FinalResult> {
  const { planSync }: typeof import('../core/sync/syncPlan') = require('../core/sync/syncPlan');
  const { describeUploadPlan }: typeof import('../core/sync/planDocument') = require('../core/sync/planDocument');
  const { TransferDirection }: typeof import('../core/transferTask') = require('../core/transferTask');
  const localFs: typeof import('../core/localFs').default = require('../core/localFs').default;
  const { createRemoteView }: typeof import('./remoteView') = require('./remoteView');
  const { realpath }: typeof import('../core/configFile') = require('../core/configFile');
  const { FileType }: typeof import('../core/fs') = require('../core/fs');

  const { config, target, destination } = step;
  const remoteFs: any = step.remoteFs;
  const baseDir = baseDirOf(target);
  if (baseDir === undefined) {
    throw new CliError('INTERNAL_ERROR', 'Internal error.', EXIT_INTERNAL);
  }
  // The planner reads the local folder by its real path, as the workspace
  // check found it: a link of the context redirected since then is never
  // followed. The ignore setting still sees the paths under the context as
  // the configuration writes it.
  const localRoot = target.localPath;
  const ignore = config.ignore;
  const localIgnore =
    ignore &&
    ((fsPath: string, side: any, isDirectory?: boolean) =>
      ignore(side === 'local' ? path.join(baseDir, path.relative(localRoot, fsPath)) : fsPath, side, isDirectory));

  let cause: Cause | null = null;
  let closing = false;
  const note = (which: Cause) => {
    if (cause === null && !closing && !step.interrupted()) {
      cause = which;
    }
  };
  const view = createRemoteView(remoteFs, {
    timeout: config.connectTimeout,
    onTimeout: () => {
      note('timedOut');
      view.end(new CliError('CONNECTION_TIMEOUT', CONNECTION_TIMEOUT, EXIT_NETWORK));
      step.close();
    },
  });
  const lost = (error: Error) => {
    note('lost');
    view.end(error);
  };
  const leaves = [remoteFs.getClient().onEnd(lost), step.onInterrupt(error => view.end(error))];
  // The server can close the SFTP channel alone: its pending reads would
  // then wait for answers that never come.
  const channel = remoteFs.getClient().getFsClient ? remoteFs.getClient().getFsClient() : undefined;
  if (channel && typeof channel.once === 'function') {
    const closed = () => {
      lost(new CliError('CONNECTION_LOST', CONNECTION_LOST, EXIT_NETWORK));
      step.close();
    };
    // ssh2 gives `end` for the end of the channel by the server, and `close`.
    channel.once('end', closed);
    channel.once('close', closed);
    leaves.push(() => {
      channel.removeListener('end', closed);
      channel.removeListener('close', closed);
    });
  }

  let plan;
  let rootId: string | undefined;
  let sourceFs: any = localFs;
  try {
    // The identity of the root is the one that the planner must find there. It
    // is checked before any path is resolved: a link put in its place is not
    // followed, even to find where it leads. A caller that gives the identity
    // has checked the context; otherwise the context still leads to the root.
    const isRoot = async (id: string | undefined) => {
      const stats = await localFs.lstat(localRoot).catch(() => null);
      if (!stats || stats.type !== FileType.Directory || !stats.id || (id !== undefined && stats.id !== id)) {
        return undefined;
      }
      return (await realpath(localRoot).catch(() => null)) === localRoot ? stats.id : undefined;
    };
    const changed = (folder: string) => problemsError([{ code: 'LOCAL_CHANGED', path: path.relative(localRoot, folder) || '.' }]);
    const leads = request.localRootId !== undefined || (await realpath(baseDir).catch(() => null)) === localRoot;
    rootId = leads ? await isRoot(request.localRootId) : undefined;
    if (rootId === undefined) {
      throw changed(localRoot);
    }
    const expectedId = rootId;
    // The server is awaited while the planner goes down the local folders. So
    // each of its reads is made only while the root is still that folder, and
    // while no folder from the root to the read is a link: nothing is read
    // under a folder put in place of the root, nor through a link put in place
    // of a folder below it. No read starts once the plan has ended.
    const checkWanted = () => {
      if (closing || step.interrupted()) {
        throw new CliError('CANCELLED', 'The plan has ended.', EXIT_CANCELLED);
      }
    };
    const inRoot = (read: any, folderOf: (fsPath: string) => string) => async (fsPath: string, ...rest: unknown[]) => {
      const same = await isRoot(expectedId);
      checkWanted();
      if (same === undefined) {
        throw changed(localRoot);
      }
      let folder = localRoot;
      for (const name of path.relative(localRoot, folderOf(fsPath)).split(path.sep).filter(part => part !== '' && part !== '..')) {
        folder = path.join(folder, name);
        // A folder that is gone, or that cannot be read, stops the plan with
        // the error of its read.
        const stats = await localFs.lstat(folder);
        checkWanted();
        if (stats.type !== FileType.Directory) {
          throw changed(folder);
        }
      }
      return read.call(localFs, fsPath, ...rest);
    };
    const localView = Object.create(localFs);
    localView.list = inRoot(localFs.list, dir => dir);
    localView.lstat = inRoot(localFs.lstat, path.dirname);
    localView.readlink = inRoot(localFs.readlink, path.dirname);
    sourceFs = localView;
    plan = await planSync({
      source: { fs: sourceFs, root: localRoot, side: 'local' },
      // Without its final separators: a server follows a link named with a
      // final "/".
      target: { fs: view.fs, root: config.remotePath.replace(/\/+$/, '') || '/', side: 'remote' },
      direction: TransferDirection.LOCAL_TO_REMOTE,
      option: { ignore: localIgnore, reportExtraneous: true },
      transferSettings: { perserveTargetMode: false },
      reverseTransferSettings: { perserveTargetMode: false },
      ends: [step.onInterrupt],
      documents: { openDocuments: () => [] },
      select: request.select,
    });
    // A channel that can no longer answer, before the close of the plan.
    if (remoteFs.isClosed) {
      note('lost');
    }
  } catch (error) {
    // The end of the connection may come just after the failure of a read
    // that it caused.
    if (cause === null && !step.interrupted()) {
      await new Promise(resolve => setImmediate(resolve));
      if (remoteFs.isClosed) {
        note('lost');
      }
    }
    throw translate(error, cause);
  } finally {
    closing = true;
    // No read waits nor times out once the planner has ended.
    view.end(new CliError('INTERNAL_ERROR', 'Internal error.', EXIT_INTERNAL));
    leaves.forEach(leave => leave());
    step.close();
  }
  // An end of the connection noted while the planner ended its local work.
  if (cause !== null) {
    throw translate(null, cause);
  }
  // The planner listed the folder that was checked, and no other one put in
  // its place since: no file is read otherwise.
  if (!plan.excludedRoot && (!plan.sourceRoot || plan.sourceRoot.realpath !== localRoot || plan.sourceRoot.id !== rootId)) {
    throw problemsError([{ code: 'LOCAL_CHANGED', path: '.' }]);
  }

  let document: PlanDocument & { planId: string };
  try {
    document = await describeUploadPlan(plan, { destination: destination.id }, { ends: [step.onInterrupt] });
  } catch (error) {
    throw translate(error, null);
  }
  // The local folder of the target, as the workspace checked it: a root
  // changed since then is not planned.
  if (document.localRoot !== target.localPath) {
    throw problemsError([{ code: 'LOCAL_CHANGED', path: '.' }]);
  }
  return { fields: { plan: document } };
}

function size(bytes: number): string {
  return bytes === 1 ? '1 byte' : `${bytes} bytes`;
}

function operationLine(operation: PlanOperation): string {
  if (operation.action === 'mkdir') {
    return `mkdir ${printable(operation.path)}`;
  }
  if (operation.type === 'symlink') {
    return `upload ${printable(operation.path)} -> ${printable(operation.linkTarget)}`;
  }
  const details = [size(operation.size)];
  if (operation.remote) {
    details.push(`replaces ${size(operation.remote.size)}`);
  }
  if (operation.remoteNewer) {
    details.push('remote newer');
  }
  return `upload ${printable(operation.path)} (${details.join(', ')})`;
}

function textLines(fields: any): string[] {
  if (fields.error) {
    return (fields.error.problems || []).map((problem: any) =>
      problem.code === 'CONFLICT' ? `problem CONFLICT: ${printable(problem.message)}` : `problem ${problem.code} ${printable(problem.path)}`
    );
  }
  const plan: PlanDocument & { planId: string } = fields.plan;
  const lines = [`Plan ${plan.planId}`, `  local ${printable(plan.localRoot)}`, `  remote ${printable(plan.remoteRoot)}`];
  if (plan.selection.length > 0) {
    lines.push(`  selection ${plan.selection.map(printable).join(', ')}`);
  }
  if (plan.createRemoteRoot) {
    lines.push('mkdir . (the remote root)');
  }
  plan.operations.forEach(operation => lines.push(operationLine(operation)));
  plan.extraneous.forEach(entry => lines.push(`extraneous ${printable(entry.path)} (${entry.type})`));
  plan.skipped.forEach(entry => lines.push(`skipped ${printable(entry.path)} (${entry.reason})`));
  const uploads = plan.operations.filter(operation => operation.action === 'upload').length;
  const folders = plan.operations.length - uploads;
  lines.push(
    `${uploads} upload(s), ${folders} folder(s) to create, ${plan.extraneous.length} extraneous, ${plan.skipped.length} skipped.`
  );
  return lines;
}

export function planSpec(request: PlanRequest): ConnectedCommandSpec {
  return { command: 'plan', finalCheck: 'plan', run: step => planStep(step, request), textLines };
}

export function runPlan(context: ConnectedContext, request: PlanRequest): Promise<Output> {
  return runConnected(context, planSpec(request));
}
