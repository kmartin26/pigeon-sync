import * as path from 'path';
import {
  FileSystem,
  FileEntry,
  FileStats,
  FileType,
  FTPFileSystem,
  RemoteFileSystem,
  TransferDirection,
  TransferOption,
} from '..';
import { IgnoreFn, IgnoreSide } from '../fileService';
import { OnEnd } from '../endEvent';
import { DocumentHost } from '../ports';
import { isTempName } from '../tempFile';
import { isConfigTransfer, realpath } from '../configFile';
import { isSafeName, isWindowsName, unsafeNameError } from '../fileName';
import { isFileModified } from './compare';

/*
 * A sync is planned before anything is changed. The plan reads the two file
 * systems and changes neither of them: the execution creates the folders,
 * transfers the files and deletes what is left over, in this order.
 *
 * The plan fails, and nothing is changed, when a folder that it needs cannot be
 * read, or when an action could overwrite or delete a file that it should not.
 */

export interface SyncOption {
  ignore?: IgnoreFn | null;
  // delete extraneous files from dest dirs
  delete?: boolean;
  // skip creating new files on dest
  skipCreate?: boolean;
  // skip updating files that exist on dest
  ignoreExisting?: boolean;
  // update the dest only if a newer version is on the src filesystem
  update?: boolean;
  // make newest file to be present in both locations.
  bothDiretions?: boolean;
  // Report the entries that only the target has, in `extraneous`, without
  // deleting them. Not with `delete` nor `bothDiretions`.
  reportExtraneous?: boolean;
}

export interface SyncEndpoint {
  fs: FileSystem;
  root: string;
  side: IgnoreSide;
}

type TransferSettings = Omit<TransferOption, 'mtime' | 'atime'>;

export interface SyncPlanConfig {
  source: SyncEndpoint;
  target: SyncEndpoint;
  // From the source to the target.
  direction: TransferDirection;
  option: SyncOption;
  // The settings of the transfers to the target, and to the source when the
  // sync goes both ways.
  transferSettings: TransferSettings;
  reverseTransferSettings: TransferSettings;
  // The permissions of the new folders of the target.
  dirPerm?: number;
  // The comparison stops when one of them ends: the service, the user.
  ends: OnEnd[];
  // A local file with unsaved changes is not replaced by a sync both ways.
  documents: DocumentHost;
  // Only these paths of the source, relative to its root with `/` separators,
  // and what they contain: see normalizeSelection. Absent: the whole root.
  select?: string[];
}

export interface PlannedFolder {
  // The direction of the transfer that creates it: it tells its side.
  direction: TransferDirection;
  fs: FileSystem;
  fsPath: string;
  // The permissions to set, in octal digits.
  chmod?: number;
}

export interface PlannedTransfer {
  direction: TransferDirection;
  fileType: FileType;
  srcFs: FileSystem;
  srcFsPath: string;
  targetFs: FileSystem;
  targetFsPath: string;
  option: TransferOption;
  // A download of a sync both ways writes a temporary file, then publishes it
  // only if the local path still is as the comparison saw it.
  safeWrite?: boolean;
  // The local entry that a download replaces, as the comparison saw it. None
  // for a new local entry.
  replaces?: FileStats;
  // An upload of a new folder saves its open document first, as an upload does.
  saveBeforeUpload?: boolean;
  // The entry of the source as the comparison listed it, and the entry of the
  // target that the transfer replaces, whatever its side (none for a new
  // entry). The execution does not read them: it reads `replaces`.
  sourceEntry: FileStats;
  targetEntry?: FileStats;
}

export interface PlannedDeletion {
  fsPath: string;
  type: FileType;
  // The folder that contains it.
  parent: string;
  // The entry as the comparison saw it.
  expected: FileStats;
}

export type KeptReason = 'excluded' | 'ftp-hidden';

// Why a selected path has no place in the plan: it is not in the source, it
// or a folder above it is excluded, a path above it is not a folder of the
// source, or it is neither a folder, nor a file, nor a link.
export type UnmatchedReason = 'missing' | 'excluded' | 'not-folder' | 'unsupported';

export interface SyncPlan {
  config: SyncPlanConfig;
  // The target folder is created, with its parents.
  createTargetRoot: boolean;
  // The real path of a local target folder that is a symbolic link.
  targetRootRealpath?: string;
  // The same for a local source folder, which a sync both ways writes to.
  sourceRootRealpath?: string;
  // Parents first.
  folders: PlannedFolder[];
  transfers: PlannedTransfer[];
  // A folder comes after its content.
  deletions: PlannedDeletion[];
  kept: { fsPath: string; reason: KeptReason }[];
  // The symbolic links that the target cannot create.
  unsupported: string[];
  // The ignore setting excludes the folder itself: nothing is planned.
  excludedRoot?: boolean;
  // The selection, normalized; absent when the whole root is planned.
  selection?: string[];
  // The selected paths that the plan does not reach, sorted.
  unmatched: { path: string; reason: UnmatchedReason }[];
  // With `reportExtraneous`: the entries that only the target has. A folder is
  // reported once, without its content.
  extraneous: { fsPath: string; type: FileType }[];
  // With `reportExtraneous`: the entries of the source that are neither a
  // folder, nor a file, nor a link, which no sync transfers.
  skippedSource: { fsPath: string }[];
  // With `reportExtraneous` and a local source: the identity (device and
  // inode) of each folder of the source that the comparison listed, below
  // the root, as its parent listed it.
  sourceFolders: Map<string, string>;
}

export class SyncPlanError extends Error {
  constructor(readonly problems: string[]) {
    super(
      problems.length === 1
        ? `Nothing was synced: ${problems[0]}`
        : `Nothing was synced, because of ${problems.length} problems:\n- ${problems.join('\n- ')}`
    );
  }
}

export class SelectionError extends Error {
  readonly code = 'PATH_INVALID';

  // The message never quotes the path.
  constructor(readonly index: number, reason: string) {
    super(index < 0 ? reason : `Path ${index + 1} of the selection ${reason}.`);
  }
}

// More would make the scope of each entry slow to compute.
const MAX_SELECTED_PATHS = 1000;

/**
 * The selection of a plan: relative paths with `/` separators, each one a
 * name of a file or of a folder of the source. A single final `/` is removed.
 * The result is sorted by code units, without duplicates nor paths that
 * another one contains (`a` contains `a/b`, not `ab`).
 */
export function normalizeSelection(paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new SelectionError(-1, 'The selection must give at least one path.');
  }
  if (paths.length > MAX_SELECTED_PATHS) {
    throw new SelectionError(-1, `The selection must give at most ${MAX_SELECTED_PATHS} paths.`);
  }
  const normalized = paths.map((value, index) => {
    if (typeof value !== 'string') {
      throw new SelectionError(index, 'is not a string');
    }
    const relative = value.endsWith('/') ? value.slice(0, -1) : value;
    if (relative === '' || relative.startsWith('/')) {
      throw new SelectionError(index, 'is not a relative path');
    }
    if (!relative.split('/').every(isSafeName)) {
      throw new SelectionError(index, 'is not a path inside the folder: it has an empty part, ".", "..", a backslash or a null character');
    }
    return relative;
  });
  const sorted = Array.from(new Set(normalized)).sort();
  const kept: string[] = [];
  sorted.forEach(item => {
    if (!kept.some(other => item.startsWith(`${other}/`))) {
      kept.push(item);
    }
  });
  return kept;
}

type Scope = 'inside' | 'ancestor' | 'outside';

function childPath(relDir: string, name: string): string {
  return relDir === '' ? name : `${relDir}/${name}`;
}

const isDirectory = (entry: { type: FileType }) => entry.type === FileType.Directory;
const isFileLike = (entry: { type: FileType }) =>
  entry.type === FileType.File || entry.type === FileType.SymbolicLink;

function isNotFound(error): boolean {
  // `2` is the status of SFTP for a file that does not exist.
  return !!error && (error.code === 'ENOENT' || error.code === 2);
}

// Two names that a file system can take for the same file.
function collisionKey(fsPath: string): string {
  return fsPath.normalize('NFC').toLowerCase();
}

function isAsciiName(name: string): boolean {
  return /^[\x20-\x7e]*$/.test(name);
}

type Occupation = 'untouched' | 'replaced' | 'deleted' | 'excluded';

// What is written on one side, and what is there already.
class SideIndex {
  private readonly occupied = new Map<string, { fsPath: string; how: Occupation }[]>();
  private readonly writes = new Map<string, { fsPath: string; replaces: boolean }[]>();

  occupy(fsPath: string, how: Occupation) {
    const key = collisionKey(fsPath);
    const list = this.occupied.get(key) || [];
    const same = list.find(item => item.fsPath === fsPath);
    if (same) {
      same.how = how;
    } else {
      list.push({ fsPath, how });
    }
    this.occupied.set(key, list);
  }

  // `replaces` is true for the file that a transfer replaces.
  write(fsPath: string, replaces = false) {
    const key = collisionKey(fsPath);
    const list = this.writes.get(key) || [];
    list.push({ fsPath, replaces });
    this.writes.set(key, list);
  }

  conflicts(): string[] {
    const problems: string[] = [];
    this.writes.forEach((writes, key) => {
      if (writes.length > 1) {
        problems.push(
          `${writes.map(w => w.fsPath).join(' and ')} would be written over each other`
        );
        return;
      }

      const [written] = writes;
      (this.occupied.get(key) || []).forEach(item => {
        if (item.fsPath !== written.fsPath) {
          problems.push(`${written.fsPath} would also write ${item.fsPath}`);
        } else if (!(written.replaces && item.how === 'replaced')) {
          problems.push(`${written.fsPath} would be overwritten`);
        }
      });
    });
    return problems;
  }
}

type PathState = { exists: false } | { exists: true; stats: FileStats };

class Planner {
  private readonly plan: SyncPlan;
  private readonly problems: string[] = [];
  // By side, which can share a file system in the tests.
  private readonly indexes = { source: new SideIndex(), target: new SideIndex() };
  private stopped = false;
  private readonly selection?: string[];
  // The selected paths that the comparison reached, or why it did not.
  private readonly reached = new Map<string, UnmatchedReason | 'matched'>();

  constructor(private readonly config: SyncPlanConfig) {
    const { option } = config;
    const reports = config.select !== undefined || !!option.reportExtraneous;
    if (reports && (option.delete || option.bothDiretions || option.skipCreate || option.ignoreExisting)) {
      throw new Error('A selection or the report of extraneous entries cannot be planned with delete, bothDiretions, skipCreate or ignoreExisting');
    }
    if (config.select !== undefined) {
      this.selection = normalizeSelection(config.select);
    }
    this.plan = {
      config,
      createTargetRoot: false,
      folders: [],
      transfers: [],
      deletions: [],
      kept: [],
      unsupported: [],
      unmatched: [],
      extraneous: [],
      skippedSource: [],
      sourceFolders: new Map(),
    };
    if (this.selection) {
      this.plan.selection = this.selection;
    }
  }

  // Where a path of the comparison stands against the selection.
  private scopeOf(relPath: string): Scope {
    if (!this.selection) {
      return 'inside';
    }
    let scope: Scope = 'outside';
    for (const selected of this.selection) {
      if (relPath === selected || relPath.startsWith(`${selected}/`)) {
        return 'inside';
      }
      if (selected.startsWith(`${relPath}/`)) {
        scope = 'ancestor';
      }
    }
    return scope;
  }

  // The selected paths at or under this path did not get a place in the plan.
  private markUnreached(relPath: string, reason: UnmatchedReason) {
    (this.selection || []).forEach(selected => {
      if ((selected === relPath || selected.startsWith(`${relPath}/`)) && !this.reached.has(selected)) {
        this.reached.set(selected, reason);
      }
    });
  }

  // A source entry within the scope: a selected path is reached by it, and an
  // entry that no sync transfers is reported.
  private noteSourceEntry(entry: FileEntry, relPath: string) {
    const supported = isDirectory(entry) || isFileLike(entry);
    if (this.selection && this.selection.includes(relPath)) {
      this.reached.set(relPath, supported ? 'matched' : 'unsupported');
      return;
    }
    if (!supported && this.config.option.reportExtraneous) {
      this.plan.skippedSource.push({ fsPath: entry.fspath });
    }
  }

  private finishSelection() {
    if (!this.selection) {
      return;
    }
    this.selection.forEach(selected => {
      const state = this.reached.get(selected);
      if (state !== 'matched') {
        this.plan.unmatched.push({ path: selected, reason: state || 'missing' });
      }
    });
  }

  async run(): Promise<SyncPlan> {
    const { source, target } = this.config;
    const [sourceRoot, targetRoot] = await Promise.all([
      this.inspect(source),
      this.inspect(target),
    ]);

    if (!sourceRoot.exists) {
      throw new SyncPlanError([`${source.root} does not exist`]);
    }
    const sourceType = sourceRoot.stats.type;
    if (sourceType === FileType.SymbolicLink && source.fs instanceof FTPFileSystem) {
      throw new SyncPlanError([`${source.root} is a symbolic link, which FTP cannot follow safely`]);
    }
    if (sourceType !== FileType.Directory && sourceType !== FileType.SymbolicLink) {
      throw new SyncPlanError([`${source.root} is not a folder`]);
    }
    if (sourceType === FileType.SymbolicLink && source.side === 'local') {
      this.plan.sourceRootRealpath = await this.read(() => realpath(source.root));
    }

    // A folder that the ignore setting excludes is not synced at all.
    if (this.isRootIgnored(source, true) || this.isRootIgnored(target, true)) {
      this.plan.excludedRoot = true;
      (this.selection || []).forEach(selected => this.reached.set(selected, 'excluded'));
      this.finishSelection();
      return this.plan;
    }

    let targetEntries: FileEntry[] = [];
    if (!targetRoot.exists) {
      this.plan.createTargetRoot = true;
    } else {
      const targetType = targetRoot.stats.type;
      if (targetType === FileType.SymbolicLink) {
        if (target.side === 'remote') {
          throw new SyncPlanError([`${target.root} is a symbolic link, not a folder`]);
        }
        this.plan.targetRootRealpath = await this.read(() => realpath(target.root));
      } else if (targetType !== FileType.Directory) {
        throw new SyncPlanError([`${target.root} is not a folder`]);
      }
    }

    const sourceEntries = await this.list(source.fs, source.root);
    if (targetRoot.exists) {
      targetEntries = await this.list(target.fs, target.root);
    }
    await this.compare(source.root, sourceEntries, target.root, targetEntries, '');

    this.problems.push(...this.indexes.source.conflicts(), ...this.indexes.target.conflicts());
    if (this.problems.length) {
      throw new SyncPlanError(this.problems);
    }

    this.plan.folders.sort((a, b) => depth(a.fsPath) - depth(b.fsPath));
    this.finishSelection();
    return this.plan;
  }

  private read<T>(read: () => Promise<T>, fs?: FileSystem): Promise<T> {
    return raceEnds(read, this.config.ends, fs);
  }

  private list(fs: FileSystem, dir: string): Promise<FileEntry[]> {
    return this.listOnce(fs, dir).then(
      entries => {
        const invalid = entries.find(entry => !isSafeName(entry.name));
        if (invalid) {
          throw new SyncPlanError([unsafeNameError(dir, invalid.name).message]);
        }
        const unsure = this.comparesThroughFtp() && entries.find(entry => !isAsciiName(entry.name));
        if (unsure) {
          throw new SyncPlanError([
            `${unsure.fspath} has a name with characters other than printable ASCII, which FTP may not read correctly. ` +
              'A sync with "delete", "update", "ignoreExisting" or both ways could take it for another file. ' +
              'Sync this folder without these options.',
          ]);
        }
        return entries;
      }
    ).catch(error => {
      this.stopped = true;
      throw error;
    });
  }

  // The FTP library reads names as Latin-1, whatever the encoding of the server:
  // a name with other characters can differ on both sides for the same file.
  // Such a name is refused when the result of the comparison decides what is
  // deleted, kept or replaced. Otherwise every file of the source is copied
  // anyway, possibly under a wrong name.
  private comparesThroughFtp(): boolean {
    const { source, target, option } = this.config;
    return (
      (!!option.delete || !!option.update || !!option.ignoreExisting || !!option.bothDiretions) &&
      (source.fs instanceof FTPFileSystem || target.fs instanceof FTPFileSystem)
    );
  }

  // A failure that the caller can explain does not stop the comparison.
  private listOnce(fs: FileSystem, dir: string): Promise<FileEntry[]> {
    return this.read(() => fs.list(dir, { strict: true }), fs);
  }

  private async inspect({ fs, root }: SyncEndpoint): Promise<PathState> {
    if (fs instanceof FTPFileSystem) {
      return this.inspectFtp(fs, root);
    }

    try {
      return { exists: true, stats: await this.read(() => fs.lstat(root), fs) };
    } catch (error) {
      if (isNotFound(error)) {
        return { exists: false };
      }
      throw error;
    }
  }

  // FTP has no command that tells whether a path exists: its parent is listed.
  // A listing does not show the hidden files of every server, and some servers
  // list a folder that does not exist as an empty one.
  private async inspectFtp(fs: FileSystem, fsPath: string): Promise<PathState> {
    const resolver = fs.pathResolver;
    const parent = resolver.dirname(fsPath);
    if (parent === fsPath) {
      return {
        exists: true,
        stats: { type: FileType.Directory, mode: 0o755, size: 0, mtime: 0, atime: 0 },
      };
    }

    const name = resolver.basename(fsPath);
    let entries: FileEntry[];
    try {
      entries = await this.listOnce(fs, parent);
    } catch (error) {
      // An error is an answer only for a parent that does not exist.
      const parentState = await this.inspectFtp(fs, parent);
      if (!parentState.exists) {
        return { exists: false };
      }
      throw error;
    }

    const entry = entries.find(item => item.name === name);
    if (entry) {
      return { exists: true, stats: entry };
    }
    if (name.startsWith('.')) {
      throw new SyncPlanError([
        `FTP cannot tell whether ${fsPath} exists: the server may hide it`,
      ]);
    }
    // A server that ignores the case would use the other folder.
    const variant = entries.find(item => collisionKey(item.name) === collisionKey(name));
    if (variant) {
      throw new SyncPlanError([
        `${fsPath} does not exist, but ${variant.fspath} does: the server may take one for the other`,
      ]);
    }
    // A name that FTP may not read correctly can be missing from the listing
    // while it exists.
    const unsure = !isAsciiName(name) ? name : entries.map(item => item.name).find(item => !isAsciiName(item));
    if (unsure !== undefined) {
      throw new SyncPlanError([
        `FTP cannot tell whether ${fsPath} exists: "${unsure}" has characters other than printable ASCII, ` +
          'which FTP may not read correctly',
      ]);
    }
    if (entries.length > 0) {
      return { exists: false };
    }

    // An empty parent does not contain it, and neither does a missing one.
    await this.inspectFtp(fs, parent);
    return { exists: false };
  }

  private isRootIgnored({ root, side }: SyncEndpoint, isDir: boolean): boolean {
    const { ignore } = this.config.option;
    return !!ignore && ignore(root, side, isDir);
  }

  private isIgnored({ side }: SyncEndpoint, entry: FileEntry): boolean {
    if (isTempName(entry.name)) {
      return true;
    }

    const { ignore } = this.config.option;
    return !!ignore && ignore(entry.fspath, side, isDirectory(entry));
  }

  // A config file is left alone on both sides, whichever side has it under the
  // computed path, also under the real path of the local root when it is a link.
  private isConfigPair(end: SyncEndpoint, fsPath: string, counterpart: string): boolean {
    const isLocal = end.side === 'local';
    const localFsPath = isLocal ? fsPath : counterpart;
    return isConfigTransfer(
      localFsPath,
      isLocal ? counterpart : fsPath,
      this.realLocalPathOf(localFsPath)
    );
  }

  private realLocalPathOf(localFsPath: string): string | undefined {
    const { source, target } = this.config;
    const local = source.side === 'local' ? source : target;
    const rootRealpath =
      local === source ? this.plan.sourceRootRealpath : this.plan.targetRootRealpath;
    if (!rootRealpath) {
      return undefined;
    }
    return path.join(rootRealpath, path.relative(local.root, localFsPath));
  }

  // The source and the target of a transfer in this direction.
  private sidesOf(direction: TransferDirection) {
    const { source, target } = this.config;
    const forward = direction === this.config.direction;
    return forward
      ? { from: source, to: target, fromIndex: this.indexes.source, toIndex: this.indexes.target }
      : { from: target, to: source, fromIndex: this.indexes.target, toIndex: this.indexes.source };
  }

  private fail(problem: string) {
    this.problems.push(problem);
    this.stopped = true;
  }

  // Each folder is compared once both of its listings are known.
  private async compare(
    srcDir: string,
    srcEntries: FileEntry[],
    targetDir: string,
    targetEntries: FileEntry[],
    relDir: string
  ) {
    const { source, target, option, direction } = this.config;
    const reverse = reverseOf(direction);
    const srcIndex = this.indexes.source;
    const targetIndex = this.indexes.target;

    // A name that is excluded on one side is left alone on both.
    const excluded = new Set<string>();
    srcEntries.forEach(entry => {
      srcIndex.occupy(entry.fspath, 'untouched');
      const counterpart = target.fs.pathResolver.join(targetDir, entry.name);
      if (this.isIgnored(source, entry) || this.isConfigPair(source, entry.fspath, counterpart)) {
        excluded.add(entry.name);
      }
    });
    targetEntries.forEach(entry => {
      targetIndex.occupy(entry.fspath, 'untouched');
      const counterpart = source.fs.pathResolver.join(srcDir, entry.name);
      if (this.isIgnored(target, entry) || this.isConfigPair(target, entry.fspath, counterpart)) {
        excluded.add(entry.name);
      }
    });

    const targetTable = new Map(targetEntries.map(entry => [entry.name, entry] as [string, FileEntry]));
    const work: Promise<void>[] = [];

    for (const srcEntry of srcEntries) {
      const targetEntry = targetTable.get(srcEntry.name);
      targetTable.delete(srcEntry.name);
      const relPath = childPath(relDir, srcEntry.name);
      const scope = this.scopeOf(relPath);
      if (scope === 'outside') {
        // Outside the selection: left alone, and still in the indexes.
        continue;
      }
      if (excluded.has(srcEntry.name)) {
        if (targetEntry) {
          targetIndex.occupy(targetEntry.fspath, 'excluded');
        }
        srcIndex.occupy(srcEntry.fspath, 'excluded');
        this.markUnreached(relPath, 'excluded');
        continue;
      }
      if (scope === 'ancestor') {
        // Only a folder leads to the selected paths under it.
        if (!isDirectory(srcEntry)) {
          this.markUnreached(relPath, 'not-folder');
        } else if (!targetEntry) {
          work.push(this.createFolder(srcEntry.fspath, target.fs.pathResolver.join(targetDir, srcEntry.name), direction, relPath, srcEntry.id));
        } else if (isDirectory(targetEntry)) {
          work.push(this.compareFolders(srcEntry.fspath, targetEntry.fspath, relPath, srcEntry.id));
        } else {
          this.fail(`${srcEntry.fspath} and ${targetEntry.fspath} are not both folders`);
        }
        continue;
      }
      this.noteSourceEntry(srcEntry, relPath);

      // files exist on both side
      if (targetEntry) {
        if (option.ignoreExisting) {
          continue;
        }

        if (isDirectory(srcEntry) || isDirectory(targetEntry)) {
          if (isDirectory(srcEntry) && isDirectory(targetEntry)) {
            work.push(this.compareFolders(srcEntry.fspath, targetEntry.fspath, relPath, srcEntry.id));
          } else {
            this.fail(
              `${srcEntry.fspath} and ${targetEntry.fspath} are not both folders`
            );
          }
          continue;
        }

        if (isFileLike(srcEntry) && isFileLike(targetEntry)) {
          work.push(this.compareFiles(srcEntry, targetEntry));
        } else if (option.reportExtraneous && isFileLike(srcEntry)) {
          // A plan that reports does not hide a file behind a target of another type.
          this.fail(`${srcEntry.fspath} and ${targetEntry.fspath} are not both files or both links`);
        }
        continue;
      }

      // files exist only on src
      if (option.skipCreate) {
        continue;
      }
      const fsPath = target.fs.pathResolver.join(targetDir, srcEntry.name);
      if (isDirectory(srcEntry)) {
        work.push(this.createFolder(srcEntry.fspath, fsPath, direction, relPath, srcEntry.id));
      } else if (isFileLike(srcEntry)) {
        this.addTransfer({
          direction,
          fileType: srcEntry.type,
          from: srcEntry,
          targetFsPath: fsPath,
          option: { fallbackMode: srcEntry.mode },
        });
      }
    }

    // files exist only on target
    targetTable.forEach(entry => {
      const scope = this.scopeOf(childPath(relDir, entry.name));
      if (scope === 'outside') {
        return;
      }
      if (excluded.has(entry.name)) {
        if (option.delete && !option.bothDiretions) {
          this.plan.kept.push({ fsPath: entry.fspath, reason: 'excluded' });
        }
        targetIndex.occupy(entry.fspath, 'excluded');
        return;
      }

      if (option.bothDiretions) {
        if (option.skipCreate) {
          return;
        }
        const fsPath = source.fs.pathResolver.join(srcDir, entry.name);
        if (isDirectory(entry)) {
          work.push(this.createFolder(entry.fspath, fsPath, reverse, childPath(relDir, entry.name)));
        } else if (isFileLike(entry)) {
          this.addTransfer({
            direction: reverse,
            fileType: entry.type,
            from: entry,
            targetFsPath: fsPath,
            option: { fallbackMode: entry.mode },
          });
        }
      } else if (option.delete) {
        work.push(this.planRemoval(entry, targetDir).then(() => undefined));
      } else if (option.reportExtraneous && scope === 'inside') {
        this.plan.extraneous.push({ fsPath: entry.fspath, type: entry.type });
      }
    });

    await settleAll(work);
  }

  // A plan that reports, from a local source, checks that each folder it
  // listed is still the folder that its parent listed, and not a link put in
  // its place: the listing follows links. Its identity is kept for the
  // description of the plan, which checks it again before each read.
  private async checkSourceFolder(end: SyncEndpoint, dir: string, listedId?: string) {
    if (!this.config.option.reportExtraneous || end !== this.config.source || end.side !== 'local') {
      return;
    }
    const stats = await this.read(() => end.fs.lstat(dir), end.fs);
    if (!listedId || stats.type !== FileType.Directory || stats.id !== listedId) {
      this.fail(`${dir} changed during the comparison: it is not the folder that was listed`);
      return;
    }
    this.plan.sourceFolders.set(dir, listedId);
  }

  private async compareFolders(srcDir: string, targetDir: string, relDir: string, srcId?: string) {
    if (this.stopped) {
      return;
    }
    const { source, target } = this.config;
    const [srcEntries, targetEntries] = await Promise.all([
      this.list(source.fs, srcDir),
      this.list(target.fs, targetDir),
    ]);
    if (this.stopped) {
      return;
    }
    await this.checkSourceFolder(source, srcDir, srcId);
    if (this.stopped) {
      return;
    }
    await this.compare(srcDir, srcEntries, targetDir, targetEntries, relDir);
  }

  private async compareFiles(srcEntry: FileEntry, targetEntry: FileEntry) {
    const { option, direction } = this.config;
    let from = srcEntry;
    let to = targetEntry;
    let transferDirection = direction;

    // A link is transferred as a link: it never replaces a file, nor the reverse.
    if (srcEntry.type !== targetEntry.type) {
      this.fail(`${srcEntry.fspath} and ${targetEntry.fspath} are not both files or both links`);
      return;
    }

    // Two links that point to the same path are the same. Two links that point
    // to different paths are a conflict: their size and date do not tell which
    // one is right. A link that cannot be read stops the comparison.
    let linksDiffer = false;
    if (srcEntry.type === FileType.SymbolicLink) {
      const [srcLink, targetLink] = await Promise.all([
        this.read(() => this.config.source.fs.readlink(srcEntry.fspath), this.config.source.fs),
        this.read(() => this.config.target.fs.readlink(targetEntry.fspath), this.config.target.fs),
      ]);
      if (srcLink === targetLink) {
        return;
      }
      linksDiffer = true;
    }

    if (option.bothDiretions) {
      // from new to old
      if (targetEntry.mtime > srcEntry.mtime) {
        from = targetEntry;
        to = srcEntry;
        transferDirection = reverseOf(direction);
      }
    }

    if (option.update) {
      if (from.mtime <= to.mtime) {
        return;
      }
    }

    if (linksDiffer) {
      this.fail(`${srcEntry.fspath} and ${targetEntry.fspath} are links to different paths`);
      return;
    }

    // only transfer changed files
    if (isFileModified(from, to)) {
      this.addTransfer({
        direction: transferDirection,
        fileType: from.type,
        from,
        targetFsPath: to.fspath,
        // prefer target mode
        option: { mode: to.mode },
        replaces: to,
      });
    }
  }

  // A folder that only the source of its transfer has.
  private async createFolder(
    srcDir: string,
    targetDir: string,
    direction: TransferDirection,
    relDir: string,
    srcId?: string
  ) {
    if (this.stopped) {
      return;
    }
    const { from, to, fromIndex, toIndex } = this.sidesOf(direction);
    const forward = direction === this.config.direction;
    if (!this.canWrite(to, targetDir)) {
      return;
    }
    toIndex.write(targetDir);
    this.plan.folders.push({
      direction,
      fs: to.fs,
      fsPath: targetDir,
      chmod: forward ? this.config.dirPerm : undefined,
    });

    const entries = await this.list(from.fs, srcDir);
    await this.checkSourceFolder(from, srcDir, srcId);
    if (this.stopped) {
      return;
    }
    const work: Promise<void>[] = [];
    entries.forEach(entry => {
      fromIndex.occupy(entry.fspath, 'untouched');
      const fsPath = to.fs.pathResolver.join(targetDir, entry.name);
      const relPath = childPath(relDir, entry.name);
      const scope = this.scopeOf(relPath);
      if (scope === 'outside') {
        return;
      }
      if (this.isIgnored(from, entry) || this.isConfigPair(from, entry.fspath, fsPath)) {
        this.markUnreached(relPath, 'excluded');
        return;
      }
      if (scope === 'ancestor') {
        if (isDirectory(entry)) {
          work.push(this.createFolder(entry.fspath, fsPath, direction, relPath, entry.id));
        } else {
          this.markUnreached(relPath, 'not-folder');
        }
        return;
      }
      this.noteSourceEntry(entry, relPath);
      if (isDirectory(entry)) {
        work.push(this.createFolder(entry.fspath, fsPath, direction, relPath, entry.id));
      } else if (isFileLike(entry)) {
        // As an upload of a folder, a link is created as a link.
        this.addTransfer({
          direction,
          fileType: entry.type,
          from: entry,
          targetFsPath: fsPath,
          option: {},
          saveBeforeUpload: direction === TransferDirection.LOCAL_TO_REMOTE,
        });
      }
    });
    await settleAll(work);
  }

  // Windows would write a local file under another name than the remote one.
  private canWrite(to: SyncEndpoint, fsPath: string): boolean {
    if (to.side !== 'local' || process.platform !== 'win32') {
      return true;
    }
    const name = to.fs.pathResolver.basename(fsPath);
    if (isWindowsName(name)) {
      return true;
    }
    this.fail(`${fsPath} cannot be written on Windows under this name`);
    return false;
  }

  private addTransfer({
    direction,
    fileType,
    from,
    targetFsPath,
    option,
    replaces,
    saveBeforeUpload,
  }: {
    direction: TransferDirection;
    fileType: FileType;
    from: FileEntry;
    targetFsPath: string;
    option: Partial<TransferOption>;
    replaces?: FileEntry;
    saveBeforeUpload?: boolean;
  }) {
    const { from: srcEnd, to: targetEnd, toIndex: index } = this.sidesOf(direction);
    const srcFs = srcEnd.fs;
    const targetFs = targetEnd.fs;
    const forward = direction === this.config.direction;
    const settings = forward ? this.config.transferSettings : this.config.reverseTransferSettings;

    if (replaces && replaces.type === FileType.SymbolicLink) {
      // The file would be written where the link points to.
      this.fail(`${replaces.fspath} is a symbolic link, which would be written through`);
      return;
    }

    if (fileType === FileType.SymbolicLink && targetFs instanceof FTPFileSystem) {
      this.plan.unsupported.push(from.fspath);
      return;
    }
    if (!this.canWrite(targetEnd, targetFsPath)) {
      return;
    }

    const isDownloadOfBothWays =
      !!this.config.option.bothDiretions && direction === TransferDirection.REMOTE_TO_LOCAL;
    if (replaces && isDownloadOfBothWays) {
      const document = this.config.documents
        .openDocuments()
        .find(doc => doc.fileName === replaces.fspath);
      if (document && !document.isClosed && document.isDirty) {
        this.fail(`${replaces.fspath} has unsaved changes, which the remote file would replace`);
        return;
      }
    }

    index.write(targetFsPath, !!replaces);
    if (replaces) {
      index.occupy(replaces.fspath, 'replaced');
    }
    const useTempFile = !!settings.useTempFile && fileType === FileType.File;
    if (useTempFile) {
      index.write(targetFsPath + '.new');
    }

    this.plan.transfers.push({
      direction,
      fileType,
      srcFs,
      srcFsPath: from.fspath,
      targetFs,
      targetFsPath,
      option: {
        ...settings,
        ...option,
        mtime: from.mtime,
        atime: from.atime,
      } as TransferOption,
      safeWrite: isDownloadOfBothWays && fileType === FileType.File,
      replaces: targetEnd.side === 'local' ? replaces : undefined,
      saveBeforeUpload,
      sourceEntry: from,
      targetEntry: replaces,
    });
  }

  // Returns whether the whole entry is deleted.
  private async planRemoval(entry: FileEntry, parent: string): Promise<boolean> {
    const { source, target } = this.config;
    const index = this.indexes.target;
    if (this.isIgnored(target, entry)) {
      index.occupy(entry.fspath, 'excluded');
      this.plan.kept.push({ fsPath: entry.fspath, reason: 'excluded' });
      return false;
    }
    // FTP may not list the hidden files of the source.
    if (source.fs instanceof FTPFileSystem && entry.name.startsWith('.')) {
      index.occupy(entry.fspath, 'excluded');
      this.plan.kept.push({ fsPath: entry.fspath, reason: 'ftp-hidden' });
      return false;
    }

    if (!isDirectory(entry)) {
      if (!isFileLike(entry)) {
        return false;
      }
      index.occupy(entry.fspath, 'deleted');
      this.plan.deletions.push({ fsPath: entry.fspath, type: entry.type, parent, expected: entry });
      return true;
    }

    if (this.stopped) {
      return false;
    }
    const children = await this.list(target.fs, entry.fspath);
    const results = await settleAll(
      children.map(child => this.planRemoval(child, entry.fspath))
    );
    if (results.every(Boolean)) {
      index.occupy(entry.fspath, 'deleted');
      this.plan.deletions.push({ fsPath: entry.fspath, type: entry.type, parent, expected: entry });
      return true;
    }

    // It keeps an excluded file.
    index.occupy(entry.fspath, 'excluded');
    this.plan.kept.push({ fsPath: entry.fspath, reason: 'excluded' });
    return false;
  }
}

/**
 * Run a read that stops when one of the ends comes first: the service, the
 * user, or the connection of a remote file system. A read of a closed
 * connection could wait forever.
 */
export function raceEnds<T>(read: () => Promise<T>, endEvents: OnEnd[], fs?: FileSystem): Promise<T> {
  const ends = [...endEvents];
  if (fs instanceof RemoteFileSystem) {
    const client = fs.getClient();
    if (client && typeof client.onEnd === 'function') {
      ends.push(listener => client.onEnd(listener));
    }
  }

  return new Promise<T>((resolve, reject) => {
    const leaves: (() => void)[] = [];
    let isSettled = false;
    const settle = (fn: () => void) => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      leaves.forEach(leave => leave());
      fn();
    };
    ends.forEach(onEnd => {
      if (!isSettled) {
        leaves.push(onEnd(error => settle(() => reject(error))));
      }
    });
    if (isSettled) {
      leaves.forEach(leave => leave());
      return;
    }

    let reading: Promise<T>;
    try {
      reading = read();
    } catch (error) {
      settle(() => reject(error));
      return;
    }
    reading.then(
      value => settle(() => resolve(value)),
      error => settle(() => reject(error))
    );
  });
}

function reverseOf(direction: TransferDirection): TransferDirection {
  return direction === TransferDirection.LOCAL_TO_REMOTE
    ? TransferDirection.REMOTE_TO_LOCAL
    : TransferDirection.LOCAL_TO_REMOTE;
}

function depth(fsPath: string): number {
  return fsPath.split(/[\\/]/).length;
}

// Waits for every branch, then fails with the first error: no branch goes on
// after the comparison is over.
async function settleAll<T>(work: Promise<T>[]): Promise<T[]> {
  let failure: { error: Error } | undefined;
  const results = await Promise.all(
    work.map(item =>
      item.catch(error => {
        failure = failure || { error };
        return undefined as any;
      })
    )
  );
  if (failure) {
    throw failure.error;
  }
  return results;
}

export async function planSync(config: SyncPlanConfig): Promise<SyncPlan> {
  return new Planner(config).run();
}
