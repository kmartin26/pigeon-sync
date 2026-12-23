import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { FileStats, FileType, TransferDirection } from '..';
import LocalFileSystem from '../fs/localFileSystem';
import RemoteFileSystem from '../fs/remoteFileSystem';
import FTPFileSystem from '../fs/ftpFileSystem';
import { OnEnd } from '../endEvent';
import { firstNotRealFolder } from '../fs/realFolders';
import { SyncPlan, UnmatchedReason } from './syncPlan';

/*
 * The description of an upload plan: a stable, versioned document, with paths
 * relative to the roots, the SHA-256 of each local file to send and the remote
 * state that each upload replaces. Its `planId` is the SHA-256 of its
 * canonical form: the same local state, remote state, destination and
 * selection give the same `planId`. Nothing is written, locally or remotely.
 */

export const PLAN_VERSION = 1;

export type EntryType = 'file' | 'directory' | 'symlink' | 'other';

export interface RemoteState {
  type: 'file';
  size: number;
  mtime: number;
}

export type PlanOperation =
  | { action: 'mkdir'; path: string }
  | {
      action: 'upload';
      path: string;
      type: 'file';
      size: number;
      mtime: number;
      sha256: string;
      remote: RemoteState | null;
      remoteNewer?: boolean;
    }
  | { action: 'upload'; path: string; type: 'symlink'; linkTarget: string; remote: null };

export interface PlanDocument {
  planVersion: number;
  direction: 'upload';
  destination: string;
  localRoot: string;
  remoteRoot: string;
  selection: string[];
  createRemoteRoot: boolean;
  operations: PlanOperation[];
  extraneous: { path: string; type: EntryType }[];
  skipped: { path: string; reason: 'type' }[];
}

export type PlanProblemCode =
  | 'PATH_NOT_FOUND'
  | 'PATH_EXCLUDED'
  | 'PATH_NOT_FOLDER'
  | 'PATH_UNSUPPORTED'
  | 'LINK_OUTSIDE_ROOT'
  | 'LOCAL_CHANGED'
  | 'LOCAL_UNREADABLE'
  | 'LOCAL_UNSUPPORTED';

export interface PlanProblem {
  code: PlanProblemCode;
  path: string;
}

export class PlanProblemsError extends Error {
  constructor(readonly problems: PlanProblem[]) {
    super(
      problems.length === 1
        ? `The plan has a problem: ${problems[0].code} at ${problems[0].path}`
        : `The plan has ${problems.length} problems.`
    );
  }
}

export interface PlanBinding {
  // The id of the destination: 'sha256:' and 64 lower case hexadecimal digits.
  destination: string;
}

const UNMATCHED_CODES: { [reason in UnmatchedReason]: PlanProblemCode } = {
  missing: 'PATH_NOT_FOUND',
  excluded: 'PATH_EXCLUDED',
  'not-folder': 'PATH_NOT_FOLDER',
  unsupported: 'PATH_UNSUPPORTED',
};

// The errors of an open that show the file changed since it was listed.
const CHANGED_CODES = ['ELOOP', 'ENOENT', 'ENOTDIR'];

const READ_SIZE = 64 * 1024;

/**
 * JSON with the keys of each object sorted by code units, without spaces.
 * Only null, booleans, safe integers, strings, arrays and plain objects.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value)) {
        throw new Error('A canonical document only has safe integers');
      }
      return String(value);
    case 'string':
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        const items: string[] = [];
        for (let index = 0; index < value.length; index += 1) {
          if (!(index in value)) {
            throw new Error('A canonical document has no hole in its lists');
          }
          items.push(canonicalJson(value[index]));
        }
        return `[${items.join(',')}]`;
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new Error('A canonical document only has plain objects');
      }
      const object = value as { [key: string]: unknown };
      const keys = Object.keys(object).sort();
      return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`;
    }
    default:
      throw new Error(`A canonical document has no ${typeof value} value`);
  }
}

export function planIdOf(document: PlanDocument): string {
  const digest = crypto.createHash('sha256').update(canonicalJson(document), 'utf8').digest('hex');
  return `sha256:${digest}`;
}

function typeName(type: FileType): EntryType {
  switch (type) {
    case FileType.File:
      return 'file';
    case FileType.Directory:
      return 'directory';
    case FileType.SymbolicLink:
      return 'symlink';
    default:
      return 'other';
  }
}

const seconds = (milliseconds: number) => Math.floor(milliseconds / 1000);

const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// The ends of the description: the first one stops it.
class Cancellation {
  private error: Error | null = null;
  private readonly leaves: (() => void)[] = [];

  constructor(ends: OnEnd[]) {
    for (const onEnd of ends) {
      if (this.error) {
        break;
      }
      // An end that came already calls the listener at once.
      this.leaves.push(
        onEnd(error => {
          this.error = this.error || error || new Error('The plan was cancelled.');
        })
      );
    }
  }

  check() {
    if (this.error) {
      throw this.error;
    }
  }

  leave() {
    this.leaves.forEach(leave => leave());
  }
}

function identityOf(stats: fs.Stats): string {
  return `${stats.dev}:${stats.ino}`;
}

function sameState(before: fs.Stats, after: fs.Stats): boolean {
  return (
    identityOf(before) === identityOf(after) &&
    before.size === after.size &&
    before.mtime.getTime() === after.mtime.getTime() &&
    before.ctimeMs === after.ctimeMs
  );
}

// The folders between the root and a local entry are still the folders that
// the comparison listed, and not links put in their place: a path through
// them leads to the listed entry.
// It is synchronous: the access that follows it is made in the same step.
type Ancestry = (fsPath: string) => PlanProblemCode | null;

const realpathSync = process.platform === 'win32' ? fs.realpathSync : fs.realpathSync.native;

// The root still leads to the folder that the comparison listed.
function rootProblem(plan: SyncPlan): PlanProblemCode | null {
  const listed = plan.sourceRoot;
  if (!listed) {
    return 'LOCAL_UNSUPPORTED';
  }
  try {
    // No link is followed to find the folder, nor put in its place.
    if (firstNotRealFolder(listed.realpath) !== null || identityOf(fs.lstatSync(listed.realpath)) !== listed.id) {
      return 'LOCAL_CHANGED';
    }
    // A root that is its own real path leads nowhere else.
    const { root } = plan.config.source;
    return root === listed.realpath || realpathSync(root) === listed.realpath ? null : 'LOCAL_CHANGED';
  } catch (error) {
    return CHANGED_CODES.includes(error.code) ? 'LOCAL_CHANGED' : 'LOCAL_UNREADABLE';
  }
}

function ancestryOf(plan: SyncPlan): Ancestry {
  const { root, fs: localSide } = plan.config.source;
  const resolver = localSide.pathResolver;
  return fsPath => {
    const changedRoot = rootProblem(plan);
    if (changedRoot) {
      return changedRoot;
    }
    const parts = resolver.relative(root, fsPath).split(resolver.sep);
    let current = root;
    for (const part of parts.slice(0, -1)) {
      current = resolver.join(current, part);
      const listed = plan.sourceFolders.get(current);
      if (!listed) {
        return 'LOCAL_UNSUPPORTED';
      }
      let stats: fs.Stats;
      try {
        stats = fs.lstatSync(current);
      } catch (error) {
        return CHANGED_CODES.includes(error.code) ? 'LOCAL_CHANGED' : 'LOCAL_UNREADABLE';
      }
      if (!stats.isDirectory() || identityOf(stats) !== listed) {
        return 'LOCAL_CHANGED';
      }
    }
    return null;
  };
}

// The SHA-256 of a local file, read without following a link, as the
// comparison listed it; or the problem that keeps it from being read. The
// file is closed before the result, an error or the cancellation.
async function digestFile(
  fsPath: string,
  listed: FileStats,
  ancestry: Ancestry,
  cancellation: Cancellation
): Promise<{ sha256: string } | { problem: PlanProblemCode }> {
  if (!listed.id) {
    return { problem: 'LOCAL_UNSUPPORTED' };
  }
  cancellation.check();
  const before = ancestry(fsPath);
  if (before) {
    return { problem: before };
  }
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(fsPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    cancellation.check();
    return { problem: CHANGED_CODES.includes(error.code) ? 'LOCAL_CHANGED' : 'LOCAL_UNREADABLE' };
  }

  try {
    cancellation.check();
    const first = await handle.stat();
    if (
      !first.isFile() ||
      identityOf(first) !== listed.id ||
      first.size !== listed.size ||
      first.mtime.getTime() !== listed.mtime
    ) {
      return { problem: 'LOCAL_CHANGED' };
    }

    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(READ_SIZE);
    let total = 0;
    for (;;) {
      cancellation.check();
      const { bytesRead } = await handle.read(buffer, 0, READ_SIZE, total);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buffer.subarray(0, bytesRead));
      total += bytesRead;
      if (total > first.size) {
        return { problem: 'LOCAL_CHANGED' };
      }
    }
    cancellation.check();
    const last = await handle.stat();
    cancellation.check();
    if (total !== first.size || !sameState(first, last)) {
      return { problem: 'LOCAL_CHANGED' };
    }
    const after = ancestry(fsPath);
    if (after) {
      return { problem: after };
    }
    return { sha256: hash.digest('hex') };
  } catch (error) {
    cancellation.check();
    return { problem: 'LOCAL_UNREADABLE' };
  } finally {
    await handle.close();
  }
}

// The target of a local link, or the problem that keeps it out of the plan.
// The target must stay in the root without going through a link: only `..`
// at its start, which climb real folders (the comparison only goes down real
// folders), and no link on its way nor at its end. A target that does not
// exist in the root is accepted. The accesses are made in one step: nothing
// comes between a check and the access that relies on it.
async function linkTargetOf(
  fsPath: string,
  relPath: string,
  root: string,
  listed: FileStats,
  ancestry: Ancestry,
  cancellation: Cancellation
): Promise<{ linkTarget: string } | { problem: PlanProblemCode }> {
  if (!listed.id) {
    return { problem: 'LOCAL_UNSUPPORTED' };
  }
  // Lets an end of the plan come between two links.
  await new Promise(resolve => setImmediate(resolve));
  cancellation.check();
  const before = ancestry(fsPath);
  if (before) {
    return { problem: before };
  }
  const sameLink = () => {
    const stats = fs.lstatSync(fsPath);
    return stats.isSymbolicLink() && identityOf(stats) === listed.id;
  };

  let target: string;
  try {
    if (!sameLink()) {
      return { problem: 'LOCAL_CHANGED' };
    }
    target = fs.readlinkSync(fsPath);
    if (!sameLink()) {
      return { problem: 'LOCAL_CHANGED' };
    }
    const after = ancestry(fsPath);
    if (after) {
      return { problem: after };
    }
  } catch (error) {
    return { problem: CHANGED_CODES.includes(error.code) || error.code === 'EINVAL' ? 'LOCAL_CHANGED' : 'LOCAL_UNREADABLE' };
  }

  if (target === '' || target.startsWith('/') || /[\\\0]/.test(target)) {
    return { problem: 'LINK_OUTSIDE_ROOT' };
  }
  // A final `/` or `/.` asks for a folder.
  const wantsFolder = /\/\.?$/.test(target);
  const parts = target.split('/').filter(part => part !== '' && part !== '.');
  let climbs = 0;
  while (climbs < parts.length && parts[climbs] === '..') {
    climbs += 1;
  }
  const rest = parts.slice(climbs);
  const linkDir = path.posix.dirname(relPath);
  const base = linkDir === '.' ? [] : linkDir.split('/');
  if (rest.includes('..') || climbs > base.length) {
    return { problem: 'LINK_OUTSIDE_ROOT' };
  }

  // Each part after the real folders that the `..` reach.
  let current = path.join(root, ...base.slice(0, base.length - climbs));
  for (let index = 0; index < rest.length; index += 1) {
    current = path.join(current, rest[index]);
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(current);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        break;
      }
      return { problem: 'LOCAL_UNREADABLE' };
    }
    const isLast = index === rest.length - 1;
    if (stats.isSymbolicLink() || ((!isLast || wantsFolder) && !stats.isDirectory())) {
      return { problem: 'LINK_OUTSIDE_ROOT' };
    }
  }
  return { linkTarget: target };
}

function relativeTo(resolver: typeof path.posix | typeof path, root: string, fsPath: string): string {
  const relative = resolver.relative(root, fsPath);
  const parts = relative.split(resolver.sep);
  if (relative === '' || resolver.isAbsolute(relative) || parts[0] === '..') {
    throw new Error(`${fsPath} is not under ${root}`);
  }
  return parts.join('/');
}

function checkUploadPlan(plan: SyncPlan, binding: PlanBinding) {
  const { config } = plan;
  const { option } = config;
  if (!/^sha256:[0-9a-f]{64}$/.test(binding.destination)) {
    throw new Error('The destination of a plan is "sha256:" and 64 hexadecimal digits');
  }
  if (config.direction !== TransferDirection.LOCAL_TO_REMOTE) {
    throw new Error('Only an upload plan can be described');
  }
  if (!(config.source.fs instanceof LocalFileSystem) || config.source.side !== 'local') {
    throw new Error('The source of an upload plan is the local file system');
  }
  const targetFs = config.target.fs;
  if (!(targetFs instanceof RemoteFileSystem) || targetFs instanceof FTPFileSystem || config.target.side !== 'remote') {
    throw new Error('The target of an upload plan is a remote file system other than FTP');
  }
  if (
    !option.reportExtraneous ||
    option.delete ||
    option.skipCreate ||
    option.ignoreExisting ||
    option.update ||
    option.bothDiretions ||
    config.transferSettings.useTempFile
  ) {
    throw new Error('An upload plan reports the extraneous entries, and has no other sync option nor a temporary file');
  }
  if (plan.deletions.length > 0 || plan.transfers.some(transfer => transfer.direction !== config.direction)) {
    throw new Error('An upload plan has no deletion and no download');
  }
}

/**
 * Describe an upload plan of planSync, after reading the local files that it
 * sends: their SHA-256, and the target of their links. Throws a
 * PlanProblemsError with every problem, sorted, and no document, when the
 * plan cannot be described. The first of `ends` stops the description.
 */
export async function describeUploadPlan(
  plan: SyncPlan,
  binding: PlanBinding,
  { ends = [] }: { ends?: OnEnd[] } = {}
): Promise<PlanDocument & { planId: string }> {
  checkUploadPlan(plan, binding);
  const { source, target } = plan.config;
  const localResolver = source.fs.pathResolver;
  const remoteResolver = target.fs.pathResolver;
  const problems: PlanProblem[] = [];

  if (plan.excludedRoot && !plan.selection) {
    problems.push({ code: 'PATH_EXCLUDED', path: '.' });
  }
  plan.unmatched.forEach(item => problems.push({ code: UNMATCHED_CODES[item.reason], path: item.path }));

  const cancellation = new Cancellation(ends);
  const ancestry = ancestryOf(plan);
  try {
    cancellation.check();
    if (plan.excludedRoot) {
      // Nothing was listed.
      throw new PlanProblemsError(problems);
    }
    if (!plan.sourceRoot) {
      throw new Error('An upload plan knows the identity of its local root');
    }
    const localRoot = plan.sourceRoot.realpath;
    const rootBefore = rootProblem(plan);
    if (rootBefore) {
      problems.push({ code: rootBefore, path: '.' });
    }

    const operations: PlanOperation[] = plan.folders.map(folder => ({
      action: 'mkdir' as const,
      path: relativeTo(remoteResolver, target.root, folder.fsPath),
    }));

    // One file at a time, in the order of the document.
    const transfers = plan.transfers
      .map(transfer => ({ transfer, relPath: relativeTo(localResolver, source.root, transfer.srcFsPath) }))
      .sort((a, b) => byPath({ path: a.relPath }, { path: b.relPath }));
    for (const { transfer, relPath } of transfers) {
      const listed = transfer.sourceEntry;
      const replaced = transfer.targetEntry;
      if (transfer.fileType === FileType.SymbolicLink) {
        if (replaced) {
          throw new Error('An upload of a link replaces nothing');
        }
        const result = await linkTargetOf(transfer.srcFsPath, relPath, source.root, listed, ancestry, cancellation);
        if ('problem' in result) {
          problems.push({ code: result.problem, path: relPath });
        } else {
          operations.push({ action: 'upload', path: relPath, type: 'symlink', linkTarget: result.linkTarget, remote: null });
        }
        continue;
      }
      if (transfer.fileType !== FileType.File || (replaced && replaced.type !== FileType.File)) {
        throw new Error('An upload of a file replaces a file or nothing');
      }
      const result = await digestFile(transfer.srcFsPath, listed, ancestry, cancellation);
      if ('problem' in result) {
        problems.push({ code: result.problem, path: relPath });
        continue;
      }
      const mtime = seconds(listed.mtime);
      const operation: PlanOperation = {
        action: 'upload',
        path: relPath,
        type: 'file',
        size: listed.size,
        mtime,
        sha256: result.sha256,
        remote: replaced ? { type: 'file', size: replaced.size, mtime: seconds(replaced.mtime) } : null,
      };
      if (replaced) {
        operation.remoteNewer = seconds(replaced.mtime) > mtime;
      }
      operations.push(operation);
    }

    // An end during the last close comes before any result. The root is checked
    // again after the last read, also for a plan without any transfer.
    cancellation.check();
    const rootAfter = rootBefore ? null : rootProblem(plan);
    if (rootAfter) {
      problems.push({ code: rootAfter, path: '.' });
    }
    if (problems.length > 0) {
      problems.sort((a, b) => byPath(a, b) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
      throw new PlanProblemsError(problems);
    }

    // A folder comes before what it contains, and before an upload at its path.
    operations.sort((a, b) => byPath(a, b) || (a.action === b.action ? 0 : a.action === 'mkdir' ? -1 : 1));
    const document: PlanDocument = {
      planVersion: PLAN_VERSION,
      direction: 'upload',
      destination: binding.destination,
      localRoot,
      remoteRoot: target.root,
      selection: plan.selection ? [...plan.selection] : [],
      createRemoteRoot: plan.createTargetRoot,
      operations,
      extraneous: plan.extraneous
        .map(entry => ({ path: relativeTo(remoteResolver, target.root, entry.fsPath), type: typeName(entry.type) }))
        .sort(byPath),
      skipped: plan.skippedSource
        .map(entry => ({ path: relativeTo(localResolver, source.root, entry.fsPath), reason: 'type' as const }))
        .sort(byPath),
    };
    return { ...document, planId: planIdOf(document) };
  } finally {
    cancellation.leave();
  }
}
