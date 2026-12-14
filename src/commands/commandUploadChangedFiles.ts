import * as vscode from 'vscode';
import { COMMAND_UPLOAD_CHANGEDFILES } from '../constants';
import { getFileService } from '../modules/serviceManager';
import { uploadFile, renameRemote, removeRemote } from '../fileHandlers';
import { getGitService, Repository, Status, Change } from '../modules/git';
import { getRepository } from '../modules/git/repository';
import { checkCommand } from './abstract/createCommand';
import logger from '../logger';
import app from '../app';
import StatusBarItem from '../ui/statusBarItem';
import { simplifyPath } from '../helper';

export default checkCommand({
  id: COMMAND_UPLOAD_CHANGEDFILES,

  async handleCommand(hint: any) {
    return handleCommand(hint);

    // resourceGroup.resourceStates.forEach(resourceState => {
    //   resourceState.
    //   console.log(resourceState.decorations);
    // });

    // try {
    //   await uploadFile(ctx, { ignore: null });
    // } catch (error) {
    //   // ignore error when try to upload a deleted file
    //   if (error.code !== 'ENOENT') {
    //     throw error;
    //   }
    // }
  },
});

function isRepository(object: any): object is Repository {
  return 'rootUri' in object;
}

function isSourceControlResourceGroup(object: any): object is vscode.SourceControlResourceGroup {
  return 'id' in object && 'resourceStates' in object;
}

async function handleCommand(hint: any) {
  let repository: Repository | undefined;
  let filterGroupId;
  const git = getGitService();

  if (!hint) {
    repository = await getRepository(git);
  } else if (isSourceControlResourceGroup(hint)) {
    repository = git.repositories.find(repo => repo.ui.selected);
    filterGroupId = hint.id;
  } else if (isRepository(hint)) {
    repository = git.repositories.find(repo => repo.ui.selected);
  }

  if (!repository) {
    return;
  }

  let changes: Change[];
  if (filterGroupId === 'index') {
    changes = repository.state.indexChanges;
  } else if (filterGroupId === 'workingTree') {
    changes = repository.state.workingTreeChanges;
  } else {
    changes = repository.state.indexChanges.concat(repository.state.workingTreeChanges);
  }

  const creates: Change[] = [];
  const uploads: Change[] = [];
  const renames: Change[] = [];
  const deletes: Change[] = [];
  for (const change of changes) {
    if (!getFileService(change.uri)) {
      continue;
    }

    switch (change.status) {
      case Status.INDEX_MODIFIED:
      case Status.MODIFIED:
        uploads.push(change);
        break;
      case Status.INDEX_ADDED:
      case Status.UNTRACKED:
        creates.push(change);
        break;
      case Status.INDEX_RENAMED:
        renames.push(change);
        break;
      case Status.INDEX_DELETED:
      case Status.DELETED:
        deletes.push(change);
        break;
      default:
        break;
    }
  }

  // The changes whose operation failed, with that operation.
  const failures = new Map<Change, string>();
  const logFailure = (action: string, change: Change, fsPath: string) => (error: Error) => {
    failures.set(change, `${action} ${simplifyPath(fsPath)}`);
    logger.error(error, `${action} ${simplifyPath(fsPath)}`);
    app.sftpBarItem.updateStatus(StatusBarItem.Status.error);
  };
  const isDone = (change: Change) => !failures.has(change);

  await Promise.all(
    creates
      .concat(uploads)
      .map(change => uploadFile(change.uri).catch(logFailure('upload', change, change.uri.fsPath)))
  );
  await Promise.all(
    renames.map(change =>
      renameRemote(change.originalUri, { originPath: change.renameUri!.fsPath }).catch(
        logFailure('rename', change, change.originalUri.fsPath)
      )
    )
  );
  await Promise.all(
    deletes.map(change =>
      removeRemote(change.uri).catch(logFailure('delete', change, change.uri.fsPath))
    )
  );

  logger.log('');
  logger.log('------ Upload Changed Files Result ------');
  outputGroup('create', creates.filter(isDone), c => simplifyPath(c.uri.fsPath));
  outputGroup('upload', uploads.filter(isDone), c => simplifyPath(c.uri.fsPath));
  outputGroup(
    'renamed',
    renames.filter(isDone),
    c => `${simplifyPath(c.originalUri.fsPath)} ➞ ${simplifyPath(c.renameUri!.fsPath)}`
  );
  outputGroup('deleted', deletes.filter(isDone), c => simplifyPath(c.uri.fsPath));
  outputGroup('failed', Array.from(failures.values()), failure => failure);
}

function outputGroup<T>(label: string, items: T[], formatItem: (x: T) => string) {
  if (items.length <= 0) {
    return;
  }

  logger.log(`${label.toUpperCase()}:`);
  logger.log(items.map(i => formatItem(i)).join('\n'));
  logger.log('');
}
