// The only way of the planner to the local files. Each of its accesses goes
// through one check, made in the same step as the access: the plan is still
// wanted, no folder from the root of the file system to the one that is read
// is a link, and the root of the plan is still the folder that was checked. So
// nothing is looked at through a folder or a link put in place of another one
// while the server was awaited, and no access starts once the plan has ended.
import * as fs from 'fs';
import * as path from 'path';
import type LocalFileSystem from '../core/fs/localFileSystem';
import { firstNotFolder, firstNotRealFolder } from '../core/fs/realFolders';

// How long the checks may run before the events of the process, the answers of
// the server for instance, get their turn: the planner starts the reads of all
// the folders of a level at once.
const STEP = 10;

export interface LocalDoorOptions {
  localFs: LocalFileSystem;
  // The root of the plan, by its real path, and its identity.
  root: string;
  rootId: string;
  // Throws once the plan is not wanted any more.
  checkWanted: () => void;
  // The error for a folder that is not the one that was there.
  changed: (folder: string) => Error;
}

export interface LocalDoor {
  fs: LocalFileSystem;
  realpath: (fsPath: string) => Promise<string>;
}

// The identity of a folder reached without any link, as the local file system
// of the core names it; undefined when it is not one.
export function identityOfFolder(folder: string): string | undefined {
  try {
    if (firstNotRealFolder(folder) !== null) {
      return undefined;
    }
    const { dev, ino } = fs.lstatSync(folder);
    return ino ? `${dev}:${ino}` : undefined;
  } catch (error) {
    return undefined;
  }
}

export function openLocalDoor({ localFs, root, rootId, checkWanted, changed }: LocalDoorOptions): LocalDoor {
  // An error of the system below the root is the one of the read.
  const check = (folder: string) => {
    checkWanted();
    if (identityOfFolder(root) !== rootId) {
      throw changed(root);
    }
    const other = firstNotFolder(root, folder);
    if (other !== null) {
      throw changed(other);
    }
  };
  let end = 0;
  let nextStep: Promise<void> | null = null;
  // The next step to wait for when this one has no time left, or null.
  const busy = () => {
    if (!nextStep) {
      end = Date.now() + STEP;
      nextStep = new Promise(resolve =>
        setImmediate(() => {
          nextStep = null;
          resolve();
        })
      );
    }
    return Date.now() < end ? null : nextStep;
  };
  // Nothing is awaited between the last call of `busy`, the check and the
  // start of the access.
  const enter = async <T>(folder: string, access: () => T | Promise<T>): Promise<T> => {
    for (let wait = busy(); wait; wait = busy()) {
      await wait;
    }
    check(folder);
    return access();
  };
  const holding = (fsPath: string) => (fsPath === root ? root : path.dirname(fsPath));

  // The planner receives what it may call, and nothing else reaches the disk
  // for it.
  const door = Object.create(localFs);
  door.lstat = (fsPath: string) => enter(holding(fsPath), () => localFs.toFileStat(fs.lstatSync(fsPath)));
  door.readlink = (fsPath: string) => enter(holding(fsPath), () => fs.readlinkSync(fsPath));
  door.list = async (dir: string) => {
    const names = await enter(
      dir,
      () => new Promise<string[]>((resolve, reject) => fs.readdir(dir, (error, files) => (error ? reject(error) : resolve(files))))
    );
    // The entries are looked at in another step.
    return enter(dir, () =>
      Promise.all(
        names.map(async name => {
          const fsPath = path.join(dir, name);
          return localFs.toFileEntry(fsPath, await localFs.lstat(fsPath));
        })
      )
    );
  };
  return {
    fs: door,
    // The root goes through no link: it is its own real path.
    realpath: fsPath => enter(fsPath, () => fsPath),
  };
}
