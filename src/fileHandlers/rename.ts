import * as path from 'path';
import { upath } from '../core';
import { RemoteFileSystem } from '../core/fs';
import { hasControlCharacter } from '../core/fs/renameCheck';
import { configFileError, isConfigTransfer, realLocalPath } from '../core/configFile';
import { toRemotePath } from '../helper/paths';
import { raceEnds } from '../core/sync/syncPlan';
import createFileHandler, { FileHandlerContext } from './createFileHandler';

// The remote path of a local file of the configuration. The folders are mapped
// as for the other commands; the name is kept as it is given, so that a rename
// that only changes the case keeps the old name on a local file system that
// ignores the case.
function remotePathOf(ctx: FileHandlerContext, localPath: string): string {
  const { fileService, config } = ctx;
  const fromBase = path.relative(fileService.baseDir, localPath);
  if (
    !fromBase ||
    path.isAbsolute(fromBase) ||
    fromBase === '..' ||
    fromBase.startsWith(`..${path.sep}`)
  ) {
    throw new Error(`${localPath} is not renamed: it is not in the folder of its configuration`);
  }
  // A POSIX name can contain a backslash, which the remote paths take for a
  // separator.
  if (path.sep === '/' && fromBase.includes('\\')) {
    throw new Error(`${localPath} is not renamed: a name has a backslash`);
  }
  const remoteDir = toRemotePath(path.dirname(localPath), fileService.baseDir, config.remotePath);
  return upath.join(remoteDir, path.basename(localPath));
}

// A rename whose answer is lost may have been done. The servers answer a refusal
// with a status code.
function outcomeUnknown(src: string, dest: string, error: Error): Error {
  const unknown = new Error(
    `${src} may have been renamed to ${dest}, the answer was lost (${error.message}): check the remote`
  );
  (unknown as any).isOutcomeUnknown = true;
  return unknown;
}

/**
 * Rename on the server the file renamed from `originPath` (a local path) to the
 * target. The rename never replaces an entry of the server: it is refused when
 * the destination exists, or may exist.
 */
export const renameRemote = createFileHandler<{ originPath: string }>({
  name: 'rename',
  async handle({ originPath }) {
    const { fileService, config } = this;
    const targetPath = this.target.localFsPath;
    const src = remotePathOf(this, originPath);
    const dest = remotePathOf(this, targetPath);
    // A line break would end an FTP command.
    for (const remotePath of [src, dest]) {
      if (hasControlCharacter(remotePath)) {
        throw new Error(`${JSON.stringify(remotePath)} is not renamed: it has a control character`);
      }
    }
    for (const [localPath, remotePath] of [
      [originPath, src],
      [targetPath, dest],
    ]) {
      if (isConfigTransfer(localPath, remotePath, await realLocalPath(localPath))) {
        throw configFileError(localPath);
      }
    }
    if (config.ignore && (config.ignore(originPath, 'local') || config.ignore(targetPath, 'local'))) {
      return;
    }

    const fs = await fileService.getRemoteFileSystem(config);
    if (!(fs instanceof RemoteFileSystem)) {
      throw new Error(`${originPath} is not renamed: renames are done over SFTP and FTP only`);
    }
    const remoteFs = fs.guardedBy(fileService.assertActive, fileService.onInactive);
    const ends = [fileService.onInactive];
    // Nothing is created for a source that is not on the server.
    await raceEnds(() => remoteFs.checkRename(src, dest), ends, remoteFs);
    // An FTP command of a closed connection is never answered.
    await raceEnds(() => remoteFs.ensureDir(remoteFs.pathResolver.dirname(dest)), ends, remoteFs);
    let isSent = false;
    try {
      await remoteFs.renameNoReplace(src, dest, () => {
        isSent = true;
      });
    } catch (error) {
      if (isSent && !(error && typeof error.code === 'number')) {
        throw outcomeUnknown(src, dest, error);
      }
      throw error;
    }
  },
});
