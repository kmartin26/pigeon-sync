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
    // A rename whose names do not have the same configuration fails: it is
    // listed as failed.
    if (change.status === Status.INDEX_RENAMED) {
      if (getFileService(change.originalUri) || (change.renameUri && getFileService(change.renameUri))) {
        renames.push(change);
      }
      continue;
    }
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

  // The renames come first, one after the other: a file renamed then changed is
  // uploaded under its new name, and a file created under the old name is not
  // moved. The paths of a rename that fails are not uploaded nor deleted: that
  // would replace the files that the rename kept.
  const blocked = new Set<string>();
  for (const change of renames) {
    try {
      await renameChange(change);
    } catch (error) {
      blocked.add(change.originalUri.fsPath);
      if (change.renameUri) {
        blocked.add(change.renameUri.fsPath);
      }
      logFailure('rename', change, change.originalUri.fsPath)(error);
      if (error && error.isOutcomeUnknown) {
        failures.set(
          change,
          `rename ${simplifyPath(change.originalUri.fsPath)} (outcome unknown: check the remote)`
        );
      }
    }
  }
  const unlessBlocked = (action: string, change: Change, run: () => Promise<void>) => {
    if (blocked.has(change.uri.fsPath)) {
      failures.set(change, `${action} ${simplifyPath(change.uri.fsPath)} skipped: rename failed`);
      return Promise.resolve();
    }
    return run().catch(logFailure(action, change, change.uri.fsPath));
  };

  await Promise.all(
    creates
      .concat(uploads)
      .map(change => unlessBlocked('upload', change, () => uploadFile(change.uri)))
  );
  await Promise.all(
    deletes.map(change => unlessBlocked('delete', change, () => removeRemote(change.uri)))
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

async function renameChange(change: Change) {
  const { originalUri, renameUri } = change;
  if (!renameUri) {
    throw new Error(`The new name of ${simplifyPath(originalUri.fsPath)} is not known`);
  }
  const service = getFileService(renameUri);
  if (!service || getFileService(originalUri) !== service) {
    throw new Error(
      `${simplifyPath(originalUri.fsPath)} and ${simplifyPath(renameUri.fsPath)} do not have ` +
        'the same configuration: the file is not renamed on the remote'
    );
  }
  await renameRemote(renameUri, { originPath: originalUri.fsPath });
}

function outputGroup<T>(label: string, items: T[], formatItem: (x: T) => string) {
  if (items.length <= 0) {
    return;
  }

  logger.log(`${label.toUpperCase()}:`);
  logger.log(items.map(i => formatItem(i)).join('\n'));
  logger.log('');
}
