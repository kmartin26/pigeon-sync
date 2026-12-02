import * as vscode from 'vscode';
import * as path from 'path';
import logger from '../logger';
import { existsSync, realpathSync } from 'fs';
import app from '../app';
import StatusBarItem from '../ui/statusBarItem';
import { onDidOpenTextDocument, onDidSaveTextDocument, showConfirmMessage } from '../host';
import { readConfigsFromFile } from './config';
import { CONFIG_PATH } from '../constants';
import {
  createFileService,
  getFileService,
  findAllFileService,
  disposeFileService,
  getRunningTransformTasks,
} from './serviceManager';
import { reportError, isValidFile, isConfigFile, isInWorkspace } from '../helper';
import { downloadFile, uploadFile, compareWithRemote } from '../fileHandlers';
import { FileService, FileStats, TransferDirection } from '../core';
import { requestUpload, isUploadPending, reset as resetAutoUpload, toKey } from './autoUpload';

// A save in the editor also fires the config file watcher, and tools such as
// git can write the file several times. Wait for the changes to settle, so the
// configuration is reloaded once.
const CONFIG_RELOAD_DELAY = 300;

// A file modified this recently is never replaced by a download on open: the
// tool that wrote it may not have uploaded it yet. The check uses the local
// clock only, so it also holds when the clock of the server is wrong.
const FRESH_LOCAL_FILE_AGE = 10 * 1000;

let workspaceWatcher: vscode.Disposable;
let openListener: vscode.Disposable | undefined;
let configWatcher: vscode.FileSystemWatcher | undefined;
const pendingConfigReloads = new Map<string, ReturnType<typeof setTimeout>>();

async function reloadConfig(uri: vscode.Uri) {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
  if (!workspaceFolder) {
    return;
  }

  const workspacePath = workspaceFolder.uri.fsPath;

  // dispose old service
  findAllFileService(service => service.workspace === workspacePath).forEach(disposeFileService);

  // create new service, unless the config file was deleted
  try {
    if (existsSync(uri.fsPath)) {
      const configs = await readConfigsFromFile(uri.fsPath);
      configs.forEach(config => createFileService(config, workspacePath));
    }
  } catch (error) {
    reportError(error);
  } finally {
    if (app.remoteExplorer) {
      app.remoteExplorer.refresh();
    }
  }
}

function scheduleConfigReload(uri: vscode.Uri) {
  const key = uri.fsPath;
  const pending = pendingConfigReloads.get(key);
  if (pending) {
    clearTimeout(pending);
  }

  pendingConfigReloads.set(
    key,
    setTimeout(() => { // DevSkim: ignore DS172411
      pendingConfigReloads.delete(key);
      reloadConfig(uri);
    }, CONFIG_RELOAD_DELAY)
  );
}

// Only the config file at the root of a workspace folder is loaded.
function isWorkspaceConfigFile(uri: vscode.Uri) {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
  return (
    !!workspaceFolder && path.relative(workspaceFolder.uri.fsPath, uri.fsPath) === CONFIG_PATH
  );
}

function onConfigFileEvent(uri: vscode.Uri) {
  if (!isValidFile(uri) || !isWorkspaceConfigFile(uri)) {
    return;
  }

  logger.info(`[config-change] ${uri.fsPath}`);
  scheduleConfigReload(uri);
}

function watchConfigFiles() {
  if (configWatcher) {
    configWatcher.dispose();
  }

  // Glob patterns use forward slashes on every platform.
  configWatcher = vscode.workspace.createFileSystemWatcher(
    `**/${CONFIG_PATH.split(path.sep).join('/')}`
  );
  configWatcher.onDidCreate(onConfigFileEvent);
  configWatcher.onDidChange(onConfigFileEvent);
  configWatcher.onDidDelete(onConfigFileEvent);
}

async function handleFileSave(uri: vscode.Uri) {
  const fileService = getFileService(uri);
  if (!fileService) {
    return;
  }

  const config = fileService.getConfig();
  if (config.uploadOnSave) {
    const fspath = await realpathSync.native(uri.fsPath);
    const realUri = vscode.Uri.file(fspath);
    logger.info(`[file-save] ${fspath}`);
    try {
      // Keyed by the path of the document, which is the one the watcher reports.
      await requestUpload(uri.fsPath, () => uploadFile(realUri));
    } catch (error) {
      logger.error(error, `upload ${fspath}`);
      app.sftpBarItem.updateStatus(StatusBarItem.Status.error);
    }
  }
}

async function statLocal(fileService: FileService, fspath: string): Promise<FileStats | undefined> {
  try {
    return await fileService.getLocalFileSystem().lstat(fspath);
  } catch (error) {
    return undefined;
  }
}

function hasLocalChanged(before: FileStats | undefined, after: FileStats | undefined) {
  if (!before || !after) {
    return before !== after;
  }

  return before.mtime !== after.mtime || before.size !== after.size;
}

// A download would destroy unsaved changes, or read a remote file that an
// upload is still writing.
function isBusy(doc: vscode.TextDocument) {
  const fspath = doc.uri.fsPath;
  if (doc.isDirty || isUploadPending(fspath)) {
    return true;
  }

  const key = toKey(fspath);
  return getRunningTransformTasks().some(
    task =>
      task.transferType === TransferDirection.LOCAL_TO_REMOTE && toKey(task.localFsPath) === key
  );
}

async function downloadOnOpen(doc: vscode.TextDocument) {
  const uri = doc.uri;
  const fspath = uri.fsPath;
  try {
    const fileService = getFileService(uri);
    if (!fileService) {
      return;
    }

    const config = fileService.getConfig();
    if (!config.downloadOnOpen) {
      return;
    }

    if (isBusy(doc)) {
      logger.info(`[file-open] keep ${fspath}: unsaved changes or upload in progress`);
      return;
    }

    const current = await statLocal(fileService, fspath);
    if (current && Date.now() - current.mtime < FRESH_LOCAL_FILE_AGE) {
      logger.info(`[file-open] keep ${fspath}: modified a moment ago`);
      return;
    }

    const { state, local, error } = await compareWithRemote(uri);
    switch (state) {
      case 'ignored':
      case 'same':
        return;
      case 'unknown':
        throw error;
      case 'local-newer': {
        const isConfirm = await showConfirmMessage(
          `${path.basename(fspath)} is newer than the remote copy. Download and overwrite it?`,
          'Overwrite',
          'Keep local'
        );
        if (!isConfirm) {
          logger.info(`[file-open] keep ${fspath}: newer than the remote copy`);
          return;
        }
        break;
      }
      default:
        if (config.downloadOnOpen === 'confirm') {
          const isConfirm = await showConfirmMessage('Do you want SFTP to download this file?');
          if (!isConfirm) return;
        }
    }

    // Connecting, comparing and asking take time. Check again that nothing
    // touched the file meanwhile.
    if (isBusy(doc) || hasLocalChanged(local, await statLocal(fileService, fspath))) {
      logger.info(`[file-open] keep ${fspath}: changed while checking the remote copy`);
      return;
    }

    logger.info(`[file-open] ${fspath}`);
    await downloadFile(uri);
  } catch (error) {
    logger.error(error, `download ${fspath}`);
    app.sftpBarItem.updateStatus(StatusBarItem.Status.error);
  }
}

function watchWorkspace({
  onDidSaveFile,
  onDidSaveSftpConfig,
}: {
  onDidSaveFile: (uri: vscode.Uri) => void;
  onDidSaveSftpConfig: (uri: vscode.Uri) => void;
}) {
  if (workspaceWatcher) {
    workspaceWatcher.dispose();
  }

  workspaceWatcher = onDidSaveTextDocument((doc: vscode.TextDocument) => {
    const uri = doc.uri;
    if (!isValidFile(uri) || !isInWorkspace(uri.fsPath)) {
      return;
    }

    // remove staled cache
    if (app.fsCache.has(uri.fsPath)) {
      app.fsCache.delete(uri.fsPath);
    }

    if (isConfigFile(uri)) {
      onDidSaveSftpConfig(uri);
      return;
    }

    onDidSaveFile(uri);
  });
}

function init() {
  if (openListener) {
    openListener.dispose();
  }

  openListener = onDidOpenTextDocument((doc: vscode.TextDocument) => {
    if (!isValidFile(doc.uri) || !isInWorkspace(doc.uri.fsPath)) {
      return;
    }

    downloadOnOpen(doc);
  });

  watchWorkspace({
    onDidSaveFile: handleFileSave,
    onDidSaveSftpConfig: scheduleConfigReload,
  });
  watchConfigFiles();
}

function destory() {
  if (workspaceWatcher) {
    workspaceWatcher.dispose();
  }

  if (openListener) {
    openListener.dispose();
    openListener = undefined;
  }

  if (configWatcher) {
    configWatcher.dispose();
    configWatcher = undefined;
  }

  resetAutoUpload();

  pendingConfigReloads.forEach(clearTimeout);
  pendingConfigReloads.clear();
}

export default {
  init,
  destory,
};
