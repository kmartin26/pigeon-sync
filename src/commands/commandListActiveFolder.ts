import * as path from 'path';
import { Uri } from 'vscode';
import { COMMAND_LIST_ACTIVEFOLDER } from '../constants';
import { showTextDocument } from '../host';
import { FileType } from '../core';
import { withSafeNames } from '../core/fileName';
import logger from '../logger';
import { downloadFile, downloadFolder } from '../fileHandlers';
import { checkCommand } from './abstract/createCommand';
import { getActiveFolder } from './shared';
import { handleCtxFromUri } from '../fileHandlers';
import { listFiles, toLocalPath, reportError } from '../helper';

export default checkCommand({
  id: COMMAND_LIST_ACTIVEFOLDER,

  async handleCommand() {
    const folderUri = getActiveFolder();
    if (!folderUri) {
      return;
    }

    const ctx = handleCtxFromUri(folderUri);
    const config = ctx.config;
    const remotefs = await ctx.fileService.getRemoteFileSystem(config);
    const fileEntry = withSafeNames(
      ctx.target.remoteFsPath,
      await remotefs.list(ctx.target.remoteFsPath),
      logger
    );
    const filter = config.ignore
      ? file => !config.ignore!(file.fsPath, 'remote', file.type === FileType.Directory)
      : undefined;

    const listItems = fileEntry.map(file => ({
      name: path.basename(file.fspath) + (file.type === FileType.Directory ? '/' : ''),
      fsPath: file.fspath,
      type: file.type,
      description: '',
      getFs: remotefs,
      filter,
    }));
    const selected = await listFiles(listItems);
    if (!selected) {
      return;
    }

    const localUri = Uri.file(
      toLocalPath(selected.fsPath, config.remotePath, ctx.fileService.baseDir)
    );
    // This command does not pass its errors on to the command runner.
    try {
      if (selected.type === FileType.Directory) {
        await downloadFolder(localUri);
        return;
      }
      await downloadFile(localUri);
    } catch (error) {
      reportError(error);
      return;
    }

    try {
      await showTextDocument(localUri);
    } catch (error) {
      // ignore
    }
  },
});
