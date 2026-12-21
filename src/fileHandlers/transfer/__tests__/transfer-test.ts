jest.mock('fs');

jest.mock('../../../host', () => ({
  getOpenTextDocuments: jest.fn(() => []),
}));

jest.mock('../../../logger', () => ({
  __esModule: true,
  default: {
    trace: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    log: jest.fn(),
  },
}));

import { vol } from 'memfs';
import { PassThrough } from 'stream';
import * as fs from 'fs';
import * as path from 'path';
import { TransferDirection } from '../transfer';
import { planSync, SyncOption, SyncPlan } from '../../../core/sync/syncPlan';
import { executeSync } from '../../../core/sync/syncExecutor';
import { FileService, FileSystem, FileType, TransferTask } from '../../../core';
import { createCorePorts } from '../../../modules/corePorts';
import { IgnoreFn } from '../../../core/fileService';
import { getOpenTextDocuments } from '../../../host';
import logger from '../../../logger';
import localFs from '../../../core/localFs';
import RemoteFs from '../../../../test/helper/localRemoteFs';
import { TransferIncompleteError } from '../../../helper';

declare global {
  interface Array<T> {
    formatSep(): Array<T>;
  }
}

Array.prototype.formatSep = function() {
  return this.map(str => str.replace(/\//g, path.sep))
}

function createRemoteFs({ remoteTimeOffsetInHours = 0 } = {}) {
  return new RemoteFs(path, {
    clientOption: {} as any,
    remoteTimeOffsetInHours,
  });
}

const file = (c, time = 0) => ({
  $$type: 'file',
  content: c,
  mtime: new Date(new Date().getTime() + time * 1000),
});

const fillFs = obj => {
  const files: { [x: string]: string } = {};
  const dirs: string[] = [];
  const stats: {
    [x: string]: {
      mtime: Date;
    };
  } = {};
  const processDirTree = (obj1, filepath = '/') => {
    const keys = Object.keys(obj1);
    if (keys.length <= 0) {
      dirs.push(filepath);
      return;
    }

    keys.forEach(key => {
      const fullpath = path.join(filepath, key);
      if (obj1[key].$$type === 'file') {
        files[fullpath] = obj1[key].content;
        stats[fullpath] = obj1[key];
      } else {
        processDirTree(obj1[key], fullpath);
      }
    });
  };
  processDirTree(obj);
  vol.fromJSON(files, '/');
  dirs.forEach(dir => fs.mkdirSync(dir));
  Object.keys(stats).forEach(filepath => {
    fs.utimesSync(filepath, stats[filepath].mtime, stats[filepath].mtime);
  });
};
const mapList = (list: any[], key: string) => list.map(t => t[key]);

const L2R = TransferDirection.LOCAL_TO_REMOTE;
const R2L = TransferDirection.REMOTE_TO_LOCAL;

interface PlanSetup {
  direction?: TransferDirection;
  localFs?: FileSystem;
  remoteFs?: FileSystem;
  local?: string;
  remote?: string;
  transferSettings?: any;
  reverseTransferSettings?: any;
  dirPerm?: number;
  ends?: any[];
}

// A sync from `/local` to `/remote`, or the other way.
function plan(option: SyncOption, setup: PlanSetup = {}): Promise<SyncPlan> {
  const {
    direction = L2R,
    localFs: localSide = localFs,
    remoteFs: remoteSide = localFs,
    local = '/local',
    remote = '/remote',
    transferSettings = { perserveTargetMode: false },
    reverseTransferSettings = { perserveTargetMode: false },
    dirPerm,
    ends = [],
  } = setup;
  const localEnd = { fs: localSide, root: local, side: 'local' as const };
  const remoteEnd = { fs: remoteSide, root: remote, side: 'remote' as const };
  return planSync({
    source: direction === L2R ? localEnd : remoteEnd,
    target: direction === L2R ? remoteEnd : localEnd,
    direction,
    option,
    transferSettings,
    reverseTransferSettings,
    dirPerm,
    ends,
    documents: createCorePorts().documents,
  });
}

function execute(syncPlan: SyncPlan, remoteFs: FileSystem = localFs, service = createService()) {
  const operation = service.startOperation();
  return executeSync(syncPlan, { fileService: service, operation, remoteFs, concurrency: 2 }).finally(
    () => operation.end()
  );
}

function createService() {
  return new FileService('/local', '/local', {} as any, createCorePorts());
}

// The ignore rules of a configuration, as the service builds them.
function ignoreOf(rules: string[]): IgnoreFn {
  const config = { host: 'example.com', protocol: 'sftp', remotePath: '/remote', ignore: rules };
  return new FileService('/local', '/local', config as any, createCorePorts()).getConfig().ignore!;
}

// The methods of the test remote file system are read-only.
function override(target: any, method: string, wrap: (original: Function) => Function) {
  const original = target[method].bind(target);
  const fn = jest.fn(wrap(original) as any);
  Object.defineProperty(target, method, { value: fn, configurable: true, writable: true });
  return fn;
}

const read = (fsPath: string) => fs.readFileSync(fsPath, 'utf8');
const exists = (fsPath: string) => fs.existsSync(fsPath);


describe('transfer algorithm', () => {
  describe('sync', () => {
    afterEach(() => {
      vol.reset();
    });

    test('sync', async () => {
      fillFs({
        local: {
          a: file('a', 1),
          b: file('b', 1),
          c: {
            'c-a': file('c-a', 1),
            'c-b': file('c-b', 1),
            d: {
              'd-a': file('d-a', 1),
              'd-b': file('d-b', 1),
            },
          },
        },
        remote: {
          a: file('$a'),
          $da: file('$da'),
          $db: {},
          c: {
            'c-a': file('$c-a'),
            $dc: file('$dc'),
            d: {
              'd-a': file('$d-a'),
            },
          },
        },
      });

      const result = await plan({});
      const task = result.transfers;
      const deleted = result.deletions;
      expect(task.length).toEqual(6);
      expect(deleted.length).toEqual(0);
      expect(mapList(task, 'targetFsPath').sort()).toEqual(
        [
          '/remote/a',
          '/remote/b',
          '/remote/c/c-a',
          '/remote/c/c-b',
          '/remote/c/d/d-a',
          '/remote/c/d/d-b',
        ].formatSep().sort()
      );
    });

    test('sync --delete', async () => {
      fillFs({
        local: {
          a: file('a', 1),
          b: file('b', 1),
          c: {
            'c-a': file('c-a', 1),
            'c-b': file('c-b', 1),
            d: {
              'd-a': file('d-a', 1),
              'd-b': file('d-b', 1),
            },
          },
        },
        remote: {
          a: file('$a'),
          $da: file('$da'),
          $db: {},
          c: {
            'c-a': file('$c-a'),
            $dc: file('$dc'),
            d: {
              'd-a': file('$d-a'),
            },
          },
        },
      });

      const result = await plan({ delete: true });
      const task = result.transfers;
      const deleted = result.deletions;
      expect(task.length).toEqual(6);
      expect(deleted.length).toEqual(3);
      expect(mapList(deleted, 'fsPath').sort()).toEqual(
        ['/remote/$da', '/remote/$db', '/remote/c/$dc'].formatSep().sort()
      );
      expect(mapList(task, 'targetFsPath').sort()).toEqual(
        [
          '/remote/a',
          '/remote/b',
          '/remote/c/c-a',
          '/remote/c/c-b',
          '/remote/c/d/d-a',
          '/remote/c/d/d-b',
        ].formatSep().sort()
      );
    });

    test('sync --update', async () => {
      fillFs({
        local: {
          a: file('a', 1),
          b: file('b', 1),
          c: {
            'c-a': file('c-a', 1),
            'c-b': file('c-b', 1),
            d: {
              'd-a': file('d-a', 1),
              'd-b': file('d-b', 1),
            },
          },
        },
        remote: {
          a: file('$a'),
          $da: file('$da'),
          $db: {},
          c: {
            'c-a': file('$c-a'),
            $dc: file('$dc'),
            d: {
              'd-a': file('$d-a'),
            },
          },
        },
      });

      const result = await plan({ delete: true });
      const task = result.transfers;
      const deleted = result.deletions;
      expect(task.length).toEqual(6);
      expect(deleted.length).toEqual(3);
      expect(mapList(deleted, 'fsPath').sort()).toEqual(
        ['/remote/$da', '/remote/$db', '/remote/c/$dc'].formatSep().sort()
      );
      expect(mapList(task, 'targetFsPath').sort()).toEqual(
        [
          '/remote/a',
          '/remote/b',
          '/remote/c/c-a',
          '/remote/c/c-b',
          '/remote/c/d/d-a',
          '/remote/c/d/d-b',
        ].formatSep().sort()
      );
    });

    test('sync --update with time offset', async () => {
      const remoteFs = createRemoteFs({ remoteTimeOffsetInHours: 6 });
      fillFs({
        local: {
          a: file('a', 1),
        },
        remote: {
          a: file('$a'),
        },
      });
      const runSync = async () => {
        const result = await plan({ skipCreate: true, delete: false }, { remoteFs });
        await execute(result, remoteFs);
        return result;
      };
      const first = await runSync();
      expect(first.transfers.length).toEqual(1);
      expect(first.deletions.length).toEqual(0);
      expect(mapList(first.transfers, 'targetFsPath').sort()).toEqual(
        ['/remote/a'].formatSep().sort()
      );
      expect(read('/remote/a')).toEqual('a');
      const second = await runSync();
      expect(second.transfers.length).toEqual(0);
      expect(second.deletions.length).toEqual(0);
    });

    test('sync --skipDelete', async () => {
      fillFs({
        local: {
          a: file('a', 1),
          b: file('b', 1),
          c: {
            'c-a': file('c-a', 1),
            'c-b': file('c-b', 1),
            d: {
              'd-a': file('d-a', 1),
              'd-b': file('d-b', 1),
            },
          },
        },
        remote: {
          a: file('$a'),
          c: {
            'c-a': file('$c-a'),
            d: {
              'd-a': file('$d-a'),
            },
          },
        },
      });

      const result = await plan({ skipCreate: true });
      const task = result.transfers;
      const deleted = result.deletions;
      expect(task.length).toEqual(3);
      expect(deleted.length).toEqual(0);
      expect(mapList(task, 'targetFsPath').sort()).toEqual(
        ['/remote/a', '/remote/c/c-a', '/remote/c/d/d-a'].formatSep().sort()
      );
    });

    test('sync --update', async () => {
      fillFs({
        local: {
          a: file('a', 1),
          b: file('b', 1),
          c: {
            'c-a': file('c-a', 1),
            'c-b': file('c-b', 1),
            d: {
              'd-a': file('d-a', 1),
              'd-b': file('d-b', 1),
            },
          },
        },
        remote: {
          a: file('$a', 2),
          c: {
            'c-a': file('$c-a', 1),
            d: {
              'd-a': file('$d-a'),
            },
          },
        },
      });

      const result = await plan({ update: true });
      const task = result.transfers;
      const deleted = result.deletions;
      expect(task.length).toEqual(4);
      expect(deleted.length).toEqual(0);
      expect(mapList(task, 'targetFsPath').sort()).toEqual(
        [
          '/remote/b',
          '/remote/c/c-b',
          '/remote/c/d/d-a',
          '/remote/c/d/d-b',
        ].formatSep().sort()
      );
    });

    test('sync both direction"', async () => {
      fillFs({
        local: {
          a: file('a', 1),
          b: file('b', 1),
          c: {
            'c-a': file('c-a', 1),
            'c-b': file('c-b', 1),
            'c-c': file('c-c', 1),
            d: {
              'd-a': file('d-a', 1),
              'd-b': file('d-b', 1),
            },
          },
        },
        remote: {
          a: file('$a'),
          b: file('$b', 2),
          c: {
            'c-a': file('$c-a'),
            'c-b': file('$c-b', 2),
            d: {
              'd-a': file('$d-a'),
              'd-b': file('$d-b', 2),
              'd-c': file('$d-c'),
            },
          },
        },
      });

      const result = await plan({ bothDiretions: true });
      const task = result.transfers;
      const deleted = result.deletions;
      expect(task.length).toEqual(8);
      expect(deleted.length).toEqual(0);
      expect(mapList(task, 'targetFsPath').sort()).toEqual(
        [
          '/remote/a',
          '/local/b',
          '/remote/c/c-a',
          '/local/c/c-b',
          '/remote/c/c-c',
          '/remote/c/d/d-a',
          '/local/c/d/d-b',
          '/local/c/d/d-c',
        ].formatSep().sort()
      );
    });

    test('sync both direction --skipCreate"', async () => {
      fillFs({
        local: {
          a: file('a', 1),
          b: file('b', 1),
          c: {
            'c-a': file('c-a', 1),
            'c-b': file('c-b', 1),
            'c-c': file('c-c', 1),
            d: {
              'd-a': file('d-a', 1),
              'd-b': file('d-b', 1),
            },
          },
        },
        remote: {
          a: file('$a'),
          b: file('$b', 2),
          c: {
            'c-a': file('$c-a'),
            'c-b': file('$c-b', 2),
            d: {
              'd-a': file('$d-a'),
              'd-b': file('$d-b', 2),
              'd-c': file('$d-c'),
            },
          },
        },
      });

      const result = await plan({ skipCreate: true, bothDiretions: true });
      const task = result.transfers;
      const deleted = result.deletions;
      expect(task.length).toEqual(6);
      expect(deleted.length).toEqual(0);
      expect(mapList(task, 'targetFsPath').sort()).toEqual(
        [
          '/remote/a',
          '/local/b',
          '/remote/c/c-a',
          '/local/c/c-b',
          '/remote/c/d/d-a',
          '/local/c/d/d-b',
        ].formatSep().sort()
      );
    });
  });

  describe('sync plan', () => {
    afterEach(() => {
      vol.reset();
      jest.restoreAllMocks();
      (getOpenTextDocuments as jest.Mock).mockReturnValue([]);
    });

    const snapshot = () => JSON.stringify(vol.toJSON());

    describe('reads', () => {
      test('a listing that fails stops the whole sync', async () => {
        fillFs({
          local: { a: file('a', 1), c: { 'c-a': file('c-a', 1) } },
          remote: { $da: file('$da'), c: { $dc: file('$dc') } },
        });
        const remoteFs = createRemoteFs();
        override(remoteFs, 'list', list => (dir: string, option?) =>
          dir === path.join('/remote', 'c')
            ? Promise.reject(new Error('Permission denied'))
            : list(dir, option)
        );
        const before = snapshot();

        await expect(plan({ delete: true }, { remoteFs })).rejects.toThrow('Permission denied');
        expect(snapshot()).toEqual(before);
      });

      test('a listing that fails under a folder to delete stops the whole sync', async () => {
        fillFs({
          local: { a: file('a', 1) },
          remote: { old: { x: file('x') } },
        });
        const remoteFs = createRemoteFs();
        override(remoteFs, 'list', list => (dir: string, option?) =>
          dir === path.join('/remote', 'old')
            ? Promise.reject(new Error('Permission denied'))
            : list(dir, option)
        );

        await expect(plan({ delete: true }, { remoteFs })).rejects.toThrow('Permission denied');
        expect(exists('/remote/old/x')).toBe(true);
      });

      test('the listings are strict', async () => {
        fillFs({ local: { a: file('a') }, remote: { b: file('b') } });
        const spy = jest.spyOn(localFs, 'list');
        await plan({ delete: true });
        const calls = spy.mock.calls as any[][];
        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every(([, option]) => option && option.strict === true)).toBe(true);
      });

      test('a missing source folder is an error', async () => {
        fillFs({ remote: { b: file('b') } });
        await expect(plan({ delete: true })).rejects.toThrow('/local does not exist');
        expect(exists('/remote/b')).toBe(true);
      });

      test('a source that is a file is an error', async () => {
        vol.fromJSON({ '/local': 'not a folder', '/remote/b': 'b' }, '/');
        await expect(plan({ delete: true })).rejects.toThrow('/local is not a folder');
      });

      test('a missing target folder is created, and nothing is deleted', async () => {
        fillFs({ local: { a: file('a'), c: { 'c-a': file('c-a') } } });
        const result = await plan({ delete: true });
        expect(result.createTargetRoot).toBe(true);
        expect(result.deletions).toEqual([]);

        await execute(result);
        expect(read('/remote/a')).toEqual('a');
        expect(read('/remote/c/c-a')).toEqual('c-a');
      });

      test('a remote target folder that is a link is an error', async () => {
        fillFs({ local: { a: file('a') }, elsewhere: { b: file('b') } });
        fs.symlinkSync('/elsewhere', '/remote');
        await expect(plan({ delete: true })).rejects.toThrow('/remote is a symbolic link');
        expect(exists('/elsewhere/b')).toBe(true);
      });

      test('the plan stops when the command ends', async () => {
        fillFs({ local: { a: file('a') }, remote: { b: file('b') } });
        const service = createService();
        const operation = service.startOperation();
        const running = plan({ delete: true }, { ends: [service.onInactive, operation.onCancel] });
        service.cancelTransferTasks();

        await expect(running).rejects.toThrow('The command was cancelled');
        expect(exists('/remote/b')).toBe(true);
      });
    });

    describe('conflicts', () => {
      test('a file and a folder of the same name stop the sync', async () => {
        fillFs({
          local: { a: file('a', 1), b: file('b', 1) },
          remote: { a: { inside: file('inside') }, $d: file('$d') },
        });
        const before = snapshot();

        await expect(plan({ delete: true })).rejects.toThrow('are not both folders');
        expect(snapshot()).toEqual(before);
      });

      test('a target file that is a link is not written through', async () => {
        fillFs({ local: { a: file('a', 1) }, remote: {}, secret: { s: file('secret') } });
        fs.symlinkSync('/secret/s', '/remote/a');

        await expect(plan({})).rejects.toThrow('are not both files or both links');
        expect(read('/secret/s')).toEqual('secret');
      });

      test('two names that the target can take for one file stop the sync', async () => {
        fillFs({ local: { readme: file('a'), README: file('b') }, remote: {} });
        await expect(plan({})).rejects.toThrow('would be written over each other');
      });

      test('a new file must not replace a file to delete with another case', async () => {
        fillFs({ local: { README: file('new') }, remote: { Readme: file('old') } });
        await expect(plan({ delete: true })).rejects.toThrow('would also write');
        expect(read('/remote/Readme')).toEqual('old');
      });

      test('the same name in two Unicode forms stops the sync', async () => {
        fillFs({ local: { ['café']: file('a') }, remote: { ['café']: file('b') } });
        await expect(plan({ delete: true })).rejects.toThrow('would also write');
      });

      test('the temporary file of an upload must not overwrite a file', async () => {
        fillFs({ local: { page: file('page', 1), 'page.new': file('other', 1) }, remote: {} });
        await expect(
          plan({}, { transferSettings: { perserveTargetMode: false, useTempFile: true } })
        ).rejects.toThrow('/remote/page.new');
      });
    });

    describe('exclusions', () => {
      test('a folder that only a folder rule excludes is kept', async () => {
        fillFs({
          local: { a: file('a', 1) },
          remote: { uploads: { 'photo.jpg': file('photo') }, $d: file('$d') },
        });
        const result = await plan({ delete: true, ignore: ignoreOf(['uploads/']) });

        expect(mapList(result.deletions, 'fsPath')).toEqual(['/remote/$d'].formatSep());
        expect(result.kept).toEqual([{ fsPath: '/remote/uploads'.replace(/\//g, path.sep), reason: 'excluded' }]);
        await execute(result);
        expect(read('/remote/uploads/photo.jpg')).toEqual('photo');
        expect(exists('/remote/$d')).toBe(false);
      });

      test('the excluded files of a folder to delete are kept with the folder', async () => {
        fillFs({
          local: { a: file('a', 1) },
          remote: { old: { 'keep.log': file('log'), x: file('x'), sub: { y: file('y') } } },
        });
        const result = await plan({ delete: true, ignore: ignoreOf(['*.log']) });

        expect(mapList(result.deletions, 'fsPath')).toEqual(
          ['/remote/old/x', '/remote/old/sub/y', '/remote/old/sub'].formatSep()
        );
        await execute(result);
        expect(read('/remote/old/keep.log')).toEqual('log');
        expect(exists('/remote/old/x')).toBe(false);
        expect(exists('/remote/old/sub')).toBe(false);
      });

      test('the rules of each side are relative to its own folder', async () => {
        fillFs({ local: { a: file('a', 1) }, remote: { a: file('$a'), b: file('b') } });
        const ignoreFn = jest.fn(() => false);
        await plan({ delete: true, ignore: ignoreFn });

        expect(ignoreFn).toHaveBeenCalledWith(path.join('/local', 'a'), 'local', false);
        expect(ignoreFn).toHaveBeenCalledWith(path.join('/remote', 'b'), 'remote', false);
      });

      test('the temporary files of Pigeon are left alone', async () => {
        fillFs({ local: { a: file('a') }, remote: { '.a.pigeon-0123456789ab.tmp': file('tmp') } });
        const result = await plan({ delete: true });
        expect(result.deletions).toEqual([]);
      });
    });

    describe('execution', () => {
      test('the deletions come after the transfers', async () => {
        fillFs({
          local: { a: file('a', 1) },
          remote: { old: { x: file('x') }, $d: file('$d') },
        });
        const result = await plan({ delete: true });
        const order: string[] = [];
        const put = localFs.put.bind(localFs);
        jest.spyOn(localFs, 'put').mockImplementation((...args: any[]) => {
          order.push('put');
          return (put as any)(...args);
        });
        const unlink = localFs.unlink.bind(localFs);
        jest.spyOn(localFs, 'unlink').mockImplementation((fsPath: string) => {
          order.push('unlink');
          return unlink(fsPath);
        });
        const rmdir = localFs.rmdir.bind(localFs);
        const rmdirSpy = jest.spyOn(localFs, 'rmdir').mockImplementation((fsPath: string, recursive) => {
          order.push('rmdir');
          return rmdir(fsPath, recursive);
        });

        const report = await execute(result);
        expect(order).toEqual(['put', 'unlink', 'unlink', 'rmdir']);
        expect(rmdirSpy).toHaveBeenCalledWith(path.join('/remote', 'old'), false);
        expect(report.succeeded.sort()).toEqual(
          ['/remote/$d', '/remote/old', '/remote/old/x'].formatSep().sort()
        );
        expect(report.failed).toEqual([]);
        expect(report.notRun).toEqual([]);
      });

      test('nothing is deleted when a transfer fails', async () => {
        fillFs({
          local: { a: file('a', 1), b: file('b', 1) },
          remote: { $d: file('$d'), old: { x: file('x') } },
        });
        const result = await plan({ delete: true });
        const put = localFs.put.bind(localFs);
        jest.spyOn(localFs, 'put').mockImplementation((input: any, fsPath: string, option?) =>
          fsPath === path.join('/remote', 'b')
            ? Promise.reject(new Error('Disk full'))
            : (put as any)(input, fsPath, option)
        );

        await expect(execute(result)).rejects.toThrow('Sync: 3 of 3 deletion(s) not done');
        expect(read('/remote/a')).toEqual('a');
        expect(read('/remote/$d')).toEqual('$d');
        expect(read('/remote/old/x')).toEqual('x');
      });

      test('the report tells the deletions that failed and the ones that were not run', async () => {
        fillFs({ local: { a: file('a') }, remote: { old: { x: file('x'), y: file('y') } } });
        const result = await plan({ delete: true });
        const unlink = localFs.unlink.bind(localFs);
        jest.spyOn(localFs, 'unlink').mockImplementation((fsPath: string) =>
          fsPath === path.join('/remote', 'old', 'x')
            ? Promise.reject(new Error('Busy'))
            : unlink(fsPath)
        );

        const service = createService();
        const operation = service.startOperation();
        await expect(
          executeSync(result, { fileService: service, operation, remoteFs: localFs, concurrency: 1 })
        ).rejects.toThrow('Sync: 2 of 3 deletion(s) not done');
        expect(read('/remote/old/x')).toEqual('x');
        expect(exists('/remote/old/y')).toBe(false);
        expect(logger.info).toHaveBeenCalledWith(
          '[sync] deletions: 3 planned, 1 done, 1 failed, 1 not run, 0 kept'
        );
        expect(logger.warn).toHaveBeenCalledWith(
          `[sync] not deleted ${path.join('/remote', 'old')}: child-failed`
        );
      });

      test('nothing is deleted once the command is cancelled', async () => {
        fillFs({ local: { a: file('a', 1) }, remote: { $d: file('$d') } });
        const result = await plan({ delete: true });
        const service = createService();
        const operation = service.startOperation();
        service.cancelTransferTasks();

        await expect(
          executeSync(result, { fileService: service, operation, remoteFs: localFs, concurrency: 1 })
        ).rejects.toThrow('The command was cancelled');
        expect(exists('/remote/a')).toBe(false);
        expect(read('/remote/$d')).toEqual('$d');
      });

      test('nothing is changed once the service is disposed', async () => {
        fillFs({ local: { a: file('a', 1) }, remote: { $d: file('$d') } });
        const result = await plan({ delete: true });
        const service = createService();
        service.dispose();

        await expect(execute(result, localFs, service)).rejects.toThrow(
          'This configuration is not active any more'
        );
        expect(exists('/remote/a')).toBe(false);
        expect(read('/remote/$d')).toEqual('$d');
      });

      test('an entry is not deleted when its folder was replaced by a link', async () => {
        fillFs({
          local: { a: file('a') },
          remote: { old: { x: file('x') } },
          elsewhere: { x: file('precious') },
        });
        const result = await plan({ delete: true });
        fs.renameSync('/remote/old', '/moved');
        fs.symlinkSync('/elsewhere', '/remote/old');

        await expect(execute(result)).rejects.toThrow('deletion(s) not done');
        expect(read('/elsewhere/x')).toEqual('precious');
      });

      test('a folder that is not empty any more is kept', async () => {
        fillFs({ local: { a: file('a') }, remote: { old: { x: file('x') } } });
        const result = await plan({ delete: true });
        fs.writeFileSync('/remote/old/new', 'new');

        await expect(execute(result)).rejects.toThrow('Sync: 1 of 2 deletion(s) not done');
        expect(read('/remote/old/new')).toEqual('new');
      });
    });

    // A sync without deletions fails like an upload when a file is not
    // transferred, once all its transfers were tried.
    describe('incomplete transfers', () => {
      function failOn(method: 'get' | 'put', failing: string) {
        const original = (localFs as any)[method].bind(localFs);
        return jest.spyOn(localFs, method).mockImplementation((...args: any[]) =>
          args[method === 'get' ? 0 : 1] === failing
            ? Promise.reject(new Error('Disk full'))
            : original(...args)
        );
      }

      function runWith(result: SyncPlan, service: FileService, remoteFs: FileSystem = localFs) {
        const operation = service.startOperation();
        return executeSync(result, { fileService: service, operation, remoteFs, concurrency: 1 }).finally(
          () => operation.end()
        );
      }

      test('a sync to the remote with a failed upload fails, and uploads the other files', async () => {
        fillFs({ local: { a: file('a', 1), b: file('b', 1) }, remote: {} });
        const result = await plan({});
        failOn('put', path.join('/remote', 'b'));

        const running = execute(result);
        await expect(running).rejects.toThrow(TransferIncompleteError);
        await expect(running).rejects.toMatchObject({
          message: '1 of 2 file(s) not transferred',
          notTransferred: 1,
          total: 2,
        });
        expect(read('/remote/a')).toEqual('a');
      });

      test('a sync to local with a failed download fails, and keeps the local file', async () => {
        fillFs({ local: { b: file('old b') }, remote: { a: file('$a', 1), b: file('$b', 1) } });
        const result = await plan({}, { direction: R2L });
        failOn('get', path.join('/remote', 'b'));

        await expect(execute(result)).rejects.toThrow('1 of 2 file(s) not transferred');
        expect(read('/local/a')).toEqual('$a');
        expect(read('/local/b')).toEqual('old b');
      });

      test('a sync in both directions with a failed transfer fails', async () => {
        fillFs({ local: { a: file('a', 2) }, remote: { b: file('$b', 2) } });
        const result = await plan({ bothDiretions: true });
        failOn('put', path.join('/remote', 'a'));

        await expect(execute(result)).rejects.toThrow('1 of 2 file(s) not transferred');
        expect(read('/local/b')).toEqual('$b');
      });

      test('a sync cancelled during its first transfer fails, and writes nothing', async () => {
        fillFs({ local: { a: file('a', 1), b: file('b', 1), c: file('c', 1) }, remote: {} });
        const result = await plan({});
        const service = createService();
        const get = localFs.get.bind(localFs);
        jest.spyOn(localFs, 'get').mockImplementation((...args: any[]) => {
          service.cancelTransferTasks();
          return (get as any)(...args);
        });
        const put = jest.spyOn(localFs, 'put');

        const running = runWith(result, service);
        await expect(running).rejects.toThrow(TransferIncompleteError);
        await expect(running).rejects.toMatchObject({ notTransferred: 3, total: 3 });
        expect(put).not.toHaveBeenCalled();
        expect(fs.readdirSync('/remote')).toEqual([]);
      });

      test('a sync cancelled before its transfers fails as cancelled, as before', async () => {
        fillFs({ local: { a: file('a', 1) }, remote: {} });
        const result = await plan({});
        const service = createService();
        const operation = service.startOperation();
        service.cancelTransferTasks();

        await expect(
          executeSync(result, { fileService: service, operation, remoteFs: localFs, concurrency: 1 })
        ).rejects.toThrow('The command was cancelled');
        expect(exists('/remote/a')).toBe(false);
      });

      test('a sync cancelled once all its files are transferred succeeds', async () => {
        fillFs({ local: { a: file('a', 1) }, remote: {} });
        const result = await plan({});
        const service = createService();
        service.afterTransfer(() => service.cancelTransferTasks());

        await expect(runWith(result, service)).resolves.toBeDefined();
        expect(read('/remote/a')).toEqual('a');
      });

      test('a sync whose connection closes during its transfers fails', async () => {
        fillFs({ local: { a: file('a', 1), b: file('b', 1) }, remote: {} });
        const remoteFs = createRemoteFs();
        const result = await plan({}, { remoteFs });
        override(remoteFs, 'put', put => (input, fsPath, option) => {
          if (fsPath === path.join('/remote', 'a')) {
            (remoteFs as any).client.isClosed = true;
            return Promise.reject(new Error('The connection was closed'));
          }
          return put(input, fsPath, option);
        });

        const running = runWith(result, createService(), remoteFs);
        await expect(running).rejects.toThrow(TransferIncompleteError);
        await expect(running).rejects.toMatchObject({ notTransferred: 2, total: 2 });
      });
    });

    describe('both directions', () => {
      test('each transfer reads and writes the file systems of its own direction', async () => {
        fillFs({
          local: { a: file('a', 2), b: file('b') },
          remote: { a: file('$a'), b: file('$b', 2), c: file('$c') },
        });
        const remoteFs = createRemoteFs();
        const settings = { perserveTargetMode: true, useTempFile: true, filePerm: 0o640 };
        const reverse = { perserveTargetMode: false };
        const result = await plan(
          { bothDiretions: true },
          { remoteFs, transferSettings: settings, reverseTransferSettings: reverse }
        );

        const byTarget = new Map(result.transfers.map(t => [t.targetFsPath, t] as [string, any]));
        const upload = byTarget.get(path.join('/remote', 'a'));
        expect(upload.direction).toBe(L2R);
        expect(upload.srcFs).toBe(localFs);
        expect(upload.targetFs).toBe(remoteFs);
        expect(upload.option.useTempFile).toBe(true);
        for (const name of ['b', 'c']) {
          const download = byTarget.get(path.join('/local', name));
          expect(download.direction).toBe(R2L);
          expect(download.srcFs).toBe(remoteFs);
          expect(download.targetFs).toBe(localFs);
          expect(download.option.useTempFile).toBeUndefined();
          expect(download.option.filePerm).toBeUndefined();
          expect(download.option.perserveTargetMode).toBe(false);
        }

        const remoteGet = override(remoteFs, 'get', get => (...args) => get(...args));
        await execute(result, remoteFs);
        expect(remoteGet.mock.calls.map(([fsPath]) => fsPath).sort()).toEqual(
          ['/remote/b', '/remote/c'].formatSep().sort()
        );
        expect(read('/remote/a')).toEqual('a');
        expect(read('/local/b')).toEqual('$b');
        expect(read('/local/c')).toEqual('$c');
      });

      test('a local file is replaced through a temporary file', async () => {
        fillFs({ local: { b: file('b') }, remote: { b: file('$b', 2) } });
        const result = await plan({ bothDiretions: true });

        await execute(result);
        expect(read('/local/b')).toEqual('$b');
        expect(fs.readdirSync('/local')).toEqual(['b']);
      });

      test('a local file that changed since the comparison is kept', async () => {
        fillFs({ local: { b: file('b') }, remote: { b: file('$b', 2) } });
        const result = await plan({ bothDiretions: true });
        fs.writeFileSync('/local/b', 'edited after the comparison');

        await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
        expect(read('/local/b')).toEqual('edited after the comparison');
        expect(fs.readdirSync('/local')).toEqual(['b']);
      });

      test('a local document with unsaved changes stops the sync', async () => {
        fillFs({ local: { b: file('b') }, remote: { b: file('$b', 2) } });
        (getOpenTextDocuments as jest.Mock).mockReturnValue([
          { fileName: path.join('/local', 'b'), isClosed: false, isDirty: true },
        ]);

        await expect(plan({ bothDiretions: true })).rejects.toThrow('has unsaved changes');
        expect(read('/local/b')).toEqual('b');
      });

      test('a local document that has unsaved changes after the comparison is not replaced', async () => {
        fillFs({ local: { b: file('b') }, remote: { b: file('$b', 2) } });
        const result = await plan({ bothDiretions: true });
        (getOpenTextDocuments as jest.Mock).mockReturnValue([
          { fileName: path.join('/local', 'b'), isClosed: false, isDirty: true },
        ]);

        await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
        expect(read('/local/b')).toEqual('b');
        expect(fs.readdirSync('/local')).toEqual(['b']);
      });

      // Only a file of a folder that the remote does not have is saved.
      test('a sync to the remote saves a local document with unsaved changes before its upload', async () => {
        fillFs({ local: { dir: { a: file('a') } }, remote: {} });
        const result = await plan({});
        const save = jest.fn(async () => {
          fs.writeFileSync('/local/dir/a', 'saved');
          return true;
        });
        (getOpenTextDocuments as jest.Mock).mockReturnValue([
          { fileName: path.join('/local', 'dir', 'a'), isClosed: false, isDirty: true, save },
        ]);

        await execute(result);
        expect(save).toHaveBeenCalledTimes(1);
        expect(read('/remote/dir/a')).toEqual('saved');
      });
    });

    describe('review fixes', () => {
      test('a name that a listing gives must not leave its folder', async () => {
        fillFs({ local: { a: file('a') }, remote: {} });
        const remoteFs = createRemoteFs();
        override(remoteFs, 'list', list => async (dir: string, option?) => {
          const entries = await list(dir, option);
          if (dir === '/remote') {
            entries.push({ ...entries[0], name: '..', fspath: '/remote/..' });
          }
          return entries;
        });
        fs.writeFileSync('/remote/b', 'b');

        await expect(plan({ bothDiretions: true }, { remoteFs })).rejects.toThrow(
          'which is not a file name'
        );
      });

      test('a remote name that Windows would change stops the sync', async () => {
        fillFs({ local: { rapport: file('local') }, remote: { 'rapport.': file('remote') } });
        const platform = process.platform;
        Object.defineProperty(process, 'platform', { value: 'win32' });
        try {
          await expect(plan({ delete: true }, { direction: R2L })).rejects.toThrow(
            'cannot be written on Windows'
          );
        } finally {
          Object.defineProperty(process, 'platform', { value: platform });
        }
        expect(read('/local/rapport')).toEqual('local');
      });

      test('a folder that the ignore setting excludes is not synced', async () => {
        fillFs({ local: { uploads: { a: file('a') } }, remote: {} });
        const result = await plan(
          { delete: true, ignore: ignoreOf(['uploads/']) },
          { local: '/local/uploads', remote: '/remote/uploads' }
        );

        expect(result.excludedRoot).toBe(true);
        expect(result.createTargetRoot).toBe(false);
        expect(result.transfers).toEqual([]);
        await execute(result);
        expect(exists('/remote/uploads')).toBe(false);
      });

      test('a link in a compared folder stays a link', async () => {
        fillFs({ local: { real: file('real') }, remote: {} });
        fs.symlinkSync('/local/real', '/local/link');
        const result = await plan({});

        const link = result.transfers.find(t => t.srcFsPath === path.join('/local', 'link'));
        expect(link!.fileType).toBe(FileType.SymbolicLink);
      });

      test('a link never replaces a file', async () => {
        fillFs({ local: { real: file('real') }, remote: { link: file('file', 1) } });
        fs.symlinkSync('/local/real', '/local/link');
        await expect(plan({})).rejects.toThrow('are not both files or both links');
      });

      test('a folder whose name starts with two dots is deleted', async () => {
        fillFs({ local: { a: file('a') }, remote: { '..archive': { x: file('x') } } });
        const result = await plan({ delete: true });

        await execute(result);
        expect(exists('/remote/..archive')).toBe(false);
      });

      test('nothing is deleted when the target folder became a link', async () => {
        fillFs({
          local: { a: file('a') },
          remote: { x: file('x') },
          elsewhere: { x: file('precious') },
        });
        const result = await plan({ delete: true });
        fs.renameSync('/remote', '/moved');
        fs.symlinkSync('/elsewhere', '/remote');

        await expect(execute(result)).rejects.toThrow('deletion(s) not done');
        expect(read('/elsewhere/x')).toEqual('precious');
      });

      test('each deletion checks its folder again', async () => {
        fillFs({
          local: { a: file('a') },
          remote: { old: { x: file('x'), y: file('y') } },
          elsewhere: { x: file('precious x'), y: file('precious y') },
        });
        const result = await plan({ delete: true });
        const unlink = localFs.unlink.bind(localFs);
        jest.spyOn(localFs, 'unlink').mockImplementation(async (fsPath: string) => {
          await unlink(fsPath);
          // The folder becomes a link after the first deletion.
          if (!fs.existsSync('/moved')) {
            fs.renameSync('/remote/old', '/moved');
            fs.symlinkSync('/elsewhere', '/remote/old');
          }
        });

        const service = createService();
        const operation = service.startOperation();
        await expect(
          executeSync(result, { fileService: service, operation, remoteFs: localFs, concurrency: 1 })
        ).rejects.toThrow('deletion(s) not done');
        expect(read('/elsewhere/x')).toEqual('precious x');
        expect(read('/elsewhere/y')).toEqual('precious y');
      });

      test('nothing is deleted when the command is cancelled during the checks', async () => {
        fillFs({ local: { a: file('a') }, remote: { old: { x: file('x') } } });
        const result = await plan({ delete: true });
        const service = createService();
        const operation = service.startOperation();
        const lstat = localFs.lstat.bind(localFs);
        jest.spyOn(localFs, 'lstat').mockImplementation(async (fsPath: string) => {
          const stats = await lstat(fsPath);
          if (fsPath === path.join('/remote', 'old')) {
            service.cancelTransferTasks();
          }
          return stats;
        });
        const unlink = jest.spyOn(localFs, 'unlink');

        await expect(
          executeSync(result, { fileService: service, operation, remoteFs: localFs, concurrency: 1 })
        ).rejects.toThrow('The command was cancelled');
        expect(unlink).not.toHaveBeenCalled();
        expect(read('/remote/old/x')).toEqual('x');
      });

      test('a local file is not replaced when the command is cancelled during the checks', async () => {
        fillFs({ local: { b: file('b') }, remote: { b: file('$b', 2) } });
        const result = await plan({ bothDiretions: true });
        const service = createService();
        const operation = service.startOperation();
        (getOpenTextDocuments as jest.Mock).mockImplementation(() => {
          service.cancelTransferTasks();
          return [];
        });
        const rename = jest.spyOn(localFs, 'rename');

        await expect(executeSync(result, { fileService: service, operation, remoteFs: localFs, concurrency: 1 })).rejects.toThrow(TransferIncompleteError);
        expect(rename).not.toHaveBeenCalled();
        expect(read('/local/b')).toEqual('b');
        expect(fs.readdirSync('/local')).toEqual(['b']);
      });

      test('a source that fails before its download starts leaves the local file', async () => {
        fillFs({ local: { b: file('b') }, remote: { b: file('$b', 2) } });
        const remoteFs = createRemoteFs();
        const result = await plan({ bothDiretions: true }, { remoteFs });
        const { Readable } = require('stream');
        override(remoteFs, 'get', () => async () => {
          const stream = new Readable({ read() {} });
          process.nextTick(() => stream.emit('error', new Error('Permission denied')));
          return stream;
        });
        const open = localFs.open.bind(localFs);
        jest.spyOn(localFs, 'open').mockImplementation(async (...args: any[]) => {
          await new Promise(resolve => setImmediate(resolve));
          return (open as any)(...args);
        });

        await expect(execute(result, remoteFs)).rejects.toThrow(TransferIncompleteError);
        expect(read('/local/b')).toEqual('b');
        expect(fs.readdirSync('/local')).toEqual(['b']);
      });

      test('a local file created after the comparison is not overwritten', async () => {
        fillFs({ local: {}, remote: { c: file('$c') } });
        const result = await plan({ bothDiretions: true });
        fs.writeFileSync('/local/c', 'created after the comparison');

        await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
        expect(read('/local/c')).toEqual('created after the comparison');
        expect(fs.readdirSync('/local')).toEqual(['c']);
      });

      test('a new local file of a sync both ways is downloaded', async () => {
        fillFs({ local: {}, remote: { c: file('$c') } });
        const result = await plan({ bothDiretions: true });

        await execute(result);
        expect(read('/local/c')).toEqual('$c');
        expect(fs.readdirSync('/local')).toEqual(['c']);
      });
    });

    describe('review fixes, second round', () => {
      test('a name with a backslash stops the sync', async () => {
        fillFs({ local: { a: file('a') }, remote: {} });
        const remoteFs = createRemoteFs();
        override(remoteFs, 'list', list => async (dir: string, option?) => {
          const entries = await list(dir, option);
          if (dir === '/remote') {
            entries.push({ ...entries[0], name: '..\\evil', fspath: '/remote/..\\evil' });
          }
          return entries;
        });
        fs.writeFileSync('/remote/b', 'b');

        await expect(plan({ bothDiretions: true }, { remoteFs })).rejects.toThrow(
          'which is not a file name'
        );
      });

      test('a new local file gets the default mode, not a fixed one', async () => {
        fillFs({ local: {}, remote: { c: file('$c') } });
        const result = await plan({ bothDiretions: true });
        const open = jest.spyOn(localFs, 'open');
        const chmod = jest.spyOn(localFs, 'chmod');

        await execute(result);
        expect(open.mock.calls[0][2]).toBe(0o666);
        expect(chmod).not.toHaveBeenCalled();
        expect(read('/local/c')).toEqual('$c');
      });

      test('a replaced local file keeps its mode', async () => {
        fillFs({ local: { b: file('b') }, remote: { b: file('$b', 2) } });
        fs.chmodSync('/local/b', 0o600);
        const result = await plan({ bothDiretions: true });
        const chmod = jest.spyOn(localFs, 'chmod');

        await execute(result);
        expect(chmod.mock.calls[0][1]).toBe(0o600);
        expect(read('/local/b')).toEqual('$b');
      });

      test('a download does not follow a local folder replaced by a link', async () => {
        fillFs({
          local: { sub: { a: file('a') } },
          remote: { sub: { a: file('a'), c: file('$c') } },
          elsewhere: {},
        });
        const result = await plan({ bothDiretions: true });
        fs.renameSync('/local/sub', '/moved');
        fs.symlinkSync('/elsewhere', '/local/sub');
        const open = jest.spyOn(localFs, 'open');

        await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
        // Not even a temporary file is written there.
        expect(open.mock.calls.filter(([fsPath]) => fsPath.startsWith(path.join('/local', 'sub')))).toEqual([]);
        expect(fs.readdirSync('/elsewhere')).toEqual([]);
      });

      test('a new local file never replaces one created after the checks', async () => {
        fillFs({ local: {}, remote: { c: file('$c') } });
        const result = await plan({ bothDiretions: true });
        const lstat = localFs.lstat.bind(localFs);
        jest.spyOn(localFs, 'lstat').mockImplementation(async (fsPath: string) => {
          try {
            return await lstat(fsPath);
          } finally {
            // The file appears just after the last check.
            if (fsPath === path.join('/local', 'c') && !fs.existsSync('/local/c')) {
              fs.writeFileSync('/local/c', 'created after the checks');
            }
          }
        });

        await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
        expect(read('/local/c')).toEqual('created after the checks');
        expect(fs.readdirSync('/local')).toEqual(['c']);
      });

      test('nothing is deleted when a link cannot be created', async () => {
        fillFs({ local: { dir: { real: file('real') } }, remote: { $d: file('$d') } });
        fs.symlinkSync('/local/dir/real', '/local/dir/link');
        const result = await plan({ delete: true });
        jest.spyOn(localFs, 'symlink').mockRejectedValue(
          Object.assign(new Error('Failure'), { code: 4 })
        );

        await expect(execute(result)).rejects.toThrow('deletion(s) not done');
        expect(read('/remote/$d')).toEqual('$d');
      });
    });

    describe('review fixes, third round', () => {
      test('two links to different paths stop the sync, whatever their size and date', async () => {
        fillFs({ local: { x1: file('x') }, remote: { x2: file('x'), $d: file('$d') } });
        fs.symlinkSync('/local/x1', '/local/link');
        fs.symlinkSync('/local/x2', '/remote/link');
        const when = new Date();
        fs.lutimesSync('/local/link', when, when);
        fs.lutimesSync('/remote/link', when, when);

        await expect(plan({ delete: true })).rejects.toThrow('are links to different paths');
        expect(read('/remote/$d')).toEqual('$d');
      });

      test('a link that cannot be read stops the sync', async () => {
        fillFs({ local: { x1: file('x') }, remote: { x1: file('x'), $d: file('$d') } });
        fs.symlinkSync('/local/x1', '/local/link');
        fs.symlinkSync('/remote/x1', '/remote/link');
        jest.spyOn(localFs, 'readlink').mockRejectedValue(new Error('Permission denied'));

        await expect(plan({ delete: true })).rejects.toThrow('Permission denied');
        expect(read('/remote/$d')).toEqual('$d');
      });

      test('a local folder is not created under a folder replaced by a link', async () => {
        fillFs({
          local: { sub: { a: file('a') } },
          remote: { sub: { a: file('a'), newdir: { f: file('$f') } } },
          elsewhere: {},
        });
        const result = await plan({ bothDiretions: true });
        fs.renameSync('/local/sub', '/moved');
        fs.symlinkSync('/elsewhere', '/local/sub');

        await expect(execute(result)).rejects.toThrow('changed since the comparison');
        expect(fs.readdirSync('/elsewhere')).toEqual([]);
      });

      test('without hard links, a new local file is not created and nothing is left', async () => {
        fillFs({ local: {}, remote: { c: file('$c') } });
        const result = await plan({ bothDiretions: true });
        jest.spyOn(fs, 'link').mockImplementation(((from, to, cb) =>
          cb(Object.assign(new Error('not permitted'), { code: 'EPERM' }))) as any);
        const copyFile = jest.spyOn(fs, 'copyFile');
        const service = createService();
        const errors: string[] = [];
        service.afterTransfer(error => error && errors.push(error.message));

        await expect(execute(result, localFs, service)).rejects.toThrow(TransferIncompleteError);
        expect(fs.readdirSync('/local')).toEqual([]);
        expect(copyFile).not.toHaveBeenCalled();
        expect(errors).toEqual([expect.stringContaining('this file system has no hard links')]);
      });

      test('a cancelled upload does not replace its target and keeps its temporary file', async () => {
        fillFs({ local: { a: file('new', 1) }, remote: { a: file('old') } });
        const result = await plan({}, { transferSettings: { perserveTargetMode: false, useTempFile: true } });
        const service = createService();
        const operation = service.startOperation();
        const put = localFs.put.bind(localFs);
        jest.spyOn(localFs, 'put').mockImplementation(async (...args: any[]) => {
          await (put as any)(...args);
          service.cancelTransferTasks();
        });

        await expect(executeSync(result, { fileService: service, operation, remoteFs: localFs, concurrency: 1 })).rejects.toThrow(TransferIncompleteError);
        expect(read('/remote/a')).toEqual('old');
        expect(read('/remote/a.new')).toEqual('new');
      });

      test('an upload cancelled once its target is removed still puts the new file in place', async () => {
        fillFs({ local: { a: file('new', 1) }, remote: { a: file('old') } });
        const result = await plan({}, { transferSettings: { perserveTargetMode: false, useTempFile: true } });
        const service = createService();
        const operation = service.startOperation();
        const unlink = localFs.unlink.bind(localFs);
        jest.spyOn(localFs, 'unlink').mockImplementation(async (fsPath: string) => {
          await unlink(fsPath);
          service.cancelTransferTasks();
        });

        await expect(executeSync(result, { fileService: service, operation, remoteFs: localFs, concurrency: 1 })).rejects.toThrow(TransferIncompleteError);
        expect(read('/remote/a')).toEqual('new');
        expect(fs.existsSync('/remote/a.new')).toBe(false);
      });
    });

    describe('review fixes, fourth round', () => {
      test('a link is not created under a local folder replaced by a link', async () => {
        fillFs({ local: { sub: { a: file('a') } }, remote: { sub: { a: file('a') } }, elsewhere: {} });
        fs.symlinkSync('/remote/sub/a', '/remote/sub/link');
        const result = await plan({ bothDiretions: true });
        fs.renameSync('/local/sub', '/moved');
        fs.symlinkSync('/elsewhere', '/local/sub');

        // The file system of the tests refuses a link under a link by itself: the
        // error shows which check refused it.
        const service = createService();
        const errors: string[] = [];
        service.afterTransfer(error => error && errors.push(error.message));

        await expect(execute(result, localFs, service)).rejects.toThrow(TransferIncompleteError);
        expect(errors).toEqual([`${path.join('/local', 'sub')} changed since the comparison`]);
        expect(fs.readdirSync('/elsewhere')).toEqual([]);
      });

      test('a download does not write under a local folder replaced by a link', async () => {
        fillFs({ local: { sub: { b: file('b') } }, remote: { sub: { a: file('$a') } }, elsewhere: {} });
        const result = await plan({}, { direction: R2L });
        fs.renameSync('/local/sub', '/moved');
        fs.symlinkSync('/elsewhere', '/local/sub');

        await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
        expect(fs.readdirSync('/elsewhere')).toEqual([]);
      });

      test('a download does not write through a link that replaced the local file', async () => {
        fillFs({ local: { a: file('old') }, remote: { a: file('$a', 1) }, elsewhere: { f: file('outside') } });
        const result = await plan({}, { direction: R2L });
        fs.unlinkSync('/local/a');
        fs.symlinkSync('/elsewhere/f', '/local/a');

        await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
        expect(read('/elsewhere/f')).toEqual('outside');
      });

      test('a download still replaces a local file', async () => {
        fillFs({ local: { sub: { a: file('old') } }, remote: { sub: { a: file('$a', 1) } } });
        const result = await plan({}, { direction: R2L });

        await execute(result);
        expect(read('/local/sub/a')).toEqual('$a');
      });

      test('a new local file is not published once the sync is cancelled during the checks', async () => {
        fillFs({ local: {}, remote: { c: file('$c') } });
        const result = await plan({ bothDiretions: true });
        const service = createService();
        const operation = service.startOperation();
        const link = jest.spyOn(fs, 'link');
        const lstat = localFs.lstat.bind(localFs);
        jest.spyOn(localFs, 'lstat').mockImplementation(async (fsPath: string) => {
          if (fsPath === path.join('/local', 'c')) {
            service.cancelTransferTasks();
          }
          return lstat(fsPath);
        });

        await executeSync(result, { fileService: service, operation, remoteFs: localFs, concurrency: 1 }).catch(
          () => undefined
        );
        expect(link).not.toHaveBeenCalled();
        expect(fs.readdirSync('/local')).toEqual([]);
      });
    });

    describe('review fixes, fifth round', () => {
      // Another file at the same path, with the same size and date. It is
      // created before the old one goes, so that it gets another inode.
      function replaceWithSameSize(fsPath: string, content: string) {
        const stats = fs.statSync(fsPath);
        expect(content.length).toBe(stats.size);
        fs.writeFileSync('/other', content);
        fs.utimesSync('/other', stats.atime, stats.mtime);
        fs.renameSync('/other', fsPath);
      }

      test('a one-way download never replaces a local file that appeared after the comparison', async () => {
        fillFs({ local: { keep: file('k') }, remote: { keep: file('k'), c: file('$c') } });
        const result = await plan({ ignoreExisting: true }, { direction: R2L });
        fs.writeFileSync('/local/c', 'appeared');

        await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
        expect(read('/local/c')).toEqual('appeared');
      });

      test('a one-way download does not replace a local file that changed after the comparison', async () => {
        fillFs({ local: { a: file('old') }, remote: { a: file('$a', 1) } });
        const result = await plan({}, { direction: R2L });
        fs.writeFileSync('/local/a', 'changed');

        await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
        expect(read('/local/a')).toEqual('changed');
      });

      test('a one-way download creates a new local file only once the remote file can be read', async () => {
        fillFs({ local: { keep: file('k') }, remote: { keep: file('k'), c: file('$c') } });
        const result = await plan({}, { direction: R2L });
        override(localFs, 'get', original => (fsPath: string, ...args: any[]) =>
          fsPath === path.join('/remote', 'c') ? Promise.reject(new Error('Permission denied')) : original(fsPath, ...args)
        );

        try {
          await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
        } finally {
          delete (localFs as any).get;
        }
        expect(fs.existsSync('/local/c')).toBe(false);
      });

      test('a one-way download still creates and replaces local files', async () => {
        fillFs({ local: { a: file('old') }, remote: { a: file('$a', 1), c: file('$c') } });
        const result = await plan({}, { direction: R2L });

        await execute(result);
        expect(read('/local/a')).toEqual('$a');
        expect(read('/local/c')).toEqual('$c');
      });

      test('a file replaced after the comparison is not deleted', async () => {
        fillFs({ local: { keep: file('k') }, remote: { keep: file('k'), $d: file('$d') } });
        const result = await plan({ delete: true });
        fs.writeFileSync('/remote/$d', 'new content');

        await expect(execute(result)).rejects.toThrow('1 of 1 deletion(s) not done');
        expect(read('/remote/$d')).toEqual('new content');
      });

      test('a file replaced by another one with the same size and date is not deleted', async () => {
        fillFs({ local: { keep: file('k') }, remote: { keep: file('k'), $d: file('$d') } });
        const result = await plan({ delete: true });
        replaceWithSameSize('/remote/$d', '$D');

        await expect(execute(result)).rejects.toThrow('1 of 1 deletion(s) not done');
        expect(read('/remote/$d')).toEqual('$D');
      });

      test('a folder replaced by another one is not deleted', async () => {
        fillFs({ local: { keep: file('k') }, remote: { keep: file('k'), old: {} } });
        const result = await plan({ delete: true });
        fs.renameSync('/remote/old', '/remote/moved');
        fs.mkdirSync('/remote/old');

        await expect(execute(result)).rejects.toThrow('1 of 1 deletion(s) not done');
        expect(fs.existsSync('/remote/old')).toBe(true);
      });

      test('the deletions that did not change still happen', async () => {
        fillFs({ local: { keep: file('k') }, remote: { keep: file('k'), $d: file('$d'), old: { x: file('x') } } });
        const result = await plan({ delete: true });

        await execute(result);
        expect(fs.readdirSync('/remote')).toEqual(['keep']);
      });

      test('a sync both ways does not replace a local file replaced by another one with the same size and date', async () => {
        fillFs({ local: { a: file('old') }, remote: { a: file('new', 1) } });
        const result = await plan({ bothDiretions: true });
        replaceWithSameSize('/local/a', 'OLD');

        await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
        expect(read('/local/a')).toEqual('OLD');
      });
    });

    describe('review fixes, sixth round', () => {
      function errorsOf(service: FileService): string[] {
        const errors: string[] = [];
        service.afterTransfer(error => error && errors.push(error.message));
        return errors;
      }

      // Keeps the stream of a file that the test file system reads.
      function streamOf(fsPath: string): () => any {
        let stream;
        override(localFs, 'get', original => async (from: string, ...args: any[]) => {
          const opened = await original(from, ...args);
          if (from === fsPath) {
            stream = opened;
          }
          return opened;
        });
        return () => stream;
      }

      describe('C25: a new local file of a one-way download', () => {
        afterEach(() => {
          delete (localFs as any).get;
        });

        test('fails with the error of its source when the source fails during the checks', async () => {
          fillFs({ local: { keep: file('k') }, remote: { keep: file('k'), c: file('$c') } });
          const result = await plan({}, { direction: R2L });
          const stream = streamOf(path.join('/remote', 'c'));
          const lstat = localFs.lstat.bind(localFs);
          jest.spyOn(localFs, 'lstat').mockImplementation(async (fsPath: string) => {
            if (fsPath === path.join('/local', 'c') && stream()) {
              stream().emit('error', new Error('Connection reset'));
            }
            return lstat(fsPath);
          });
          const service = createService();
          const errors = errorsOf(service);

          await expect(execute(result, localFs, service)).rejects.toThrow(TransferIncompleteError);
          expect(errors).toEqual(['Connection reset']);
          expect(exists('/local/c')).toBe(false);
          expect(stream().destroyed).toBe(true);
        });

        test('fails with the reason of the check, and closes its source', async () => {
          fillFs({ local: { keep: file('k') }, remote: { keep: file('k'), c: file('$c') } });
          const result = await plan({ ignoreExisting: true }, { direction: R2L });
          const stream = streamOf(path.join('/remote', 'c'));
          fs.writeFileSync('/local/c', 'appeared');
          const service = createService();
          const errors = errorsOf(service);

          await expect(execute(result, localFs, service)).rejects.toThrow(TransferIncompleteError);
          expect(errors).toEqual([`${path.join('/local', 'c')} was created since the comparison`]);
          expect(read('/local/c')).toEqual('appeared');
          expect(stream().destroyed).toBe(true);
        });
      });

      describe('C26: an upload', () => {
        function uploadTask(assertActive: () => void, perserveTargetMode: boolean) {
          return new TransferTask(
            { fsPath: '/local/a', fileSystem: localFs },
            { fsPath: '/remote/a', fileSystem: localFs },
            {
              fileType: FileType.File,
              transferDirection: L2R,
              transferOption: { perserveTargetMode, atime: 0, mtime: 0 },
              assertActive,
              logger,
            }
          );
        }

        // Holds the opening of the source until `release()`.
        function holdSource() {
          const get = localFs.get.bind(localFs);
          let release!: () => void;
          const held = new Promise<void>(resolve => (release = resolve));
          jest.spyOn(localFs, 'get').mockImplementation(async (...args: [string, any?]) => {
            await held;
            return get(...args);
          });
          return () => release();
        }

        test.each([false, true])(
          'opens its target once its source is open, in the same turn as the last check that lets it start (perserveTargetMode: %s)',
          async perserveTargetMode => {
            fillFs({ local: { a: file('new') }, remote: { a: file('old') } });
            const release = holdSource();
            // Tells whether a check ran in the current turn.
            let isJustChecked = false;
            const assertActive = jest.fn(() => {
              isJustChecked = true;
              queueMicrotask(() => {
                isJustChecked = false;
              });
            });
            const open = localFs.open.bind(localFs);
            const openings: [string, string, boolean][] = [];
            jest.spyOn(localFs, 'open').mockImplementation((fsPath: string, flags: string, mode?: number) => {
              openings.push([fsPath, flags, isJustChecked]);
              return open(fsPath, flags, mode);
            });

            const running = uploadTask(assertActive, perserveTargetMode).run();
            await new Promise(resolve => setImmediate(resolve));
            // Nothing is opened while the source is not open.
            expect(openings).toEqual([]);
            release();
            await running;
            // Nothing can disable the service between the last check and the opening.
            expect(assertActive).toHaveBeenCalledTimes(2);
            expect(openings).toEqual([['/remote/a', 'w', true]]);
            expect(read('/remote/a')).toEqual('new');
          }
        );

        test('does not open its target when the service is disabled while its source opens', async () => {
          fillFs({ local: { a: file('new') }, remote: { a: file('old') } });
          const release = holdSource();
          const open = jest.spyOn(localFs, 'open');
          let isActive = true;
          const assertActive = () => {
            if (!isActive) {
              throw new Error('The service is not active');
            }
          };

          const running = uploadTask(assertActive, false).run();
          await new Promise(resolve => setImmediate(resolve));
          isActive = false;
          release();
          await expect(running).rejects.toThrow('The service is not active');
          expect(open).not.toHaveBeenCalled();
          expect(read('/remote/a')).toEqual('old');
        });

        test('does not open its target once the service is disabled', async () => {
          fillFs({ local: { a: file('new') }, remote: { a: file('old') } });
          const open = jest.spyOn(localFs, 'open');
          const disabled = () => {
            throw new Error('The service is not active');
          };

          await expect(uploadTask(disabled, false).run()).rejects.toThrow('The service is not active');
          expect(open).not.toHaveBeenCalled();
          expect(read('/remote/a')).toEqual('old');
        });
      });

      // A folder above the entry is replaced by another ordinary folder after
      // the comparison. Its type is the same, its identity is not checked.
      describe('C24: a parent folder replaced by another folder', () => {
        function replaceFolder(fsPath: string) {
          fs.renameSync(fsPath, `${fsPath}-moved`);
          fs.mkdirSync(fsPath);
        }

        test('a new local file goes in the new folder and replaces nothing', async () => {
          fillFs({ local: { sub: { x: file('x') } }, remote: { sub: { x: file('x'), c: file('$c') } } });
          const result = await plan({}, { direction: R2L });
          replaceFolder('/local/sub');

          await execute(result);
          expect(read('/local/sub/c')).toEqual('$c');
          expect(fs.readdirSync('/local/sub-moved')).toEqual(['x']);
        });

        test('a new local folder goes in the new folder and replaces nothing', async () => {
          fillFs({ local: { sub: { x: file('x') } }, remote: { sub: { x: file('x'), dir: { f: file('$f') } } } });
          const result = await plan({}, { direction: R2L });
          replaceFolder('/local/sub');

          await execute(result);
          expect(read('/local/sub/dir/f')).toEqual('$f');
          expect(fs.readdirSync('/local/sub-moved')).toEqual(['x']);
        });

        test.each([
          ['a one-way download', {}, R2L],
          ['a sync both ways', { bothDiretions: true }, L2R],
        ] as [string, SyncOption, TransferDirection][])(
          '%s does not replace a local file of the new folder',
          async (_, option, direction) => {
            fillFs({ local: { sub: { a: file('old') } }, remote: { sub: { a: file('$a', 1) } } });
            const result = await plan(option, { direction });
            replaceFolder('/local/sub');
            fs.writeFileSync('/local/sub/a', 'other');

            await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
            expect(read('/local/sub/a')).toEqual('other');
            expect(read('/local/sub-moved/a')).toEqual('old');
          }
        );

        test('a new local file of a sync both ways goes in the new folder and replaces nothing', async () => {
          fillFs({ local: { sub: { x: file('x') } }, remote: { sub: { x: file('x'), c: file('$c') } } });
          const result = await plan({ bothDiretions: true });
          replaceFolder('/local/sub');
          fs.writeFileSync('/local/sub/c', 'appeared');

          await expect(execute(result)).rejects.toThrow(TransferIncompleteError);
          expect(read('/local/sub/c')).toEqual('appeared');
          expect(fs.readdirSync('/local/sub-moved')).toEqual(['x']);
        });

        test.each([['local', R2L, '/local'], ['remote', L2R, '/remote']] as [string, TransferDirection, string][])(
          'a %s file in the new folder is not deleted',
          async (_, direction, target) => {
            const source = target === '/local' ? 'remote' : 'local';
            fillFs({
              [source]: { keep: file('k'), sub: { y: file('y') } },
              [target.slice(1)]: { keep: file('k'), sub: { y: file('y'), $d: file('$d') } },
            });
            const result = await plan({ delete: true }, { direction });
            replaceFolder(`${target}/sub`);
            fs.writeFileSync(`${target}/sub/$d`, '$d');

            await expect(execute(result)).rejects.toThrow('1 of 1 deletion(s) not done');
            expect(read(`${target}/sub/$d`)).toEqual('$d');
            expect(read(`${target}/sub-moved/$d`)).toEqual('$d');
          }
        );

        test('a folder in the new folder is not deleted', async () => {
          fillFs({
            local: { keep: file('k'), sub: { y: file('y') } },
            remote: { keep: file('k'), sub: { y: file('y'), old: { z: file('z') } } },
          });
          const result = await plan({ delete: true });
          replaceFolder('/remote/sub');
          fs.mkdirSync('/remote/sub/old');

          await expect(execute(result)).rejects.toThrow('deletion(s) not done');
          expect(exists('/remote/sub/old')).toBe(true);
          expect(read('/remote/sub-moved/old/z')).toEqual('z');
        });
      });
    });

    describe('final fixes', () => {
      // A new local file of a one-way download, from a source that the test drives.
      function newFileTask(source: PassThrough, assertActive: () => void, beforeWrite?: () => Promise<void>) {
        return new TransferTask(
          { fsPath: '/remote/c', fileSystem: { get: async () => source } as any },
          { fsPath: '/local/c', fileSystem: localFs },
          {
            fileType: FileType.File,
            transferDirection: R2L,
            transferOption: { perserveTargetMode: false, atime: 0, mtime: 0, exclusive: true, beforeWrite },
            assertActive,
            logger,
          }
        );
      }

      beforeEach(() => {
        vol.fromJSON({ '/local/keep': 'k' });
      });

      test('C27: a new local file is not created once the service is disabled during its checks', async () => {
        let isActive = true;
        const source = new PassThrough();
        const task = newFileTask(
          source,
          () => {
            if (!isActive) {
              throw new Error('The service is not active');
            }
          },
          async () => {
            isActive = false;
          }
        );

        await expect(task.run()).rejects.toThrow('The service is not active');
        expect(exists('/local/c')).toBe(false);
        expect(source.destroyed).toBe(true);
      });

      test('C28: a source that fails during the opening is closed, and its error is kept', async () => {
        const source = new PassThrough();
        const open = localFs.open.bind(localFs);
        jest.spyOn(localFs, 'open').mockImplementation(async (...args: [string, string, number?]) => {
          source.emit('error', new Error('Connection reset'));
          return open(...args);
        });

        await expect(newFileTask(source, () => undefined).run()).rejects.toThrow('Connection reset');
        expect(source.destroyed).toBe(true);
        // The opening created it: it stays.
        expect(read('/local/c')).toEqual('');
      });

      test('C29: the error of the source comes before a cancellation during the checks', async () => {
        const source = new PassThrough();
        const task = newFileTask(source, () => undefined, async () => {
          source.emit('error', new Error('Connection reset'));
          task.cancel();
        });

        await expect(task.run()).rejects.toThrow('Connection reset');
        expect(exists('/local/c')).toBe(false);
      });

      test('C29: a failure to close does not hide the error of the source', async () => {
        const source = new PassThrough();
        const open = localFs.open.bind(localFs);
        jest.spyOn(localFs, 'open').mockImplementation(async (...args: [string, string, number?]) => {
          source.emit('error', new Error('Connection reset'));
          return open(...args);
        });
        jest.spyOn(localFs, 'close').mockRejectedValue(new Error('EIO'));
        jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

        await expect(newFileTask(source, () => undefined).run()).rejects.toThrow('Connection reset');
        expect(source.destroyed).toBe(true);
      });

      // A documented limit: the server gives no inode, so a folder replaced
      // by another one, with entries of the same name, size and date, is not
      // detected.
      test('C30: without inodes, matching entries of a replaced remote folder are deleted', async () => {
        vol.reset();
        const remoteFs = createRemoteFs();
        fillFs({
          local: { keep: file('k'), sub: { y: file('y') } },
          remote: { keep: file('k'), sub: { y: file('y'), $d: file('$d'), old: {} } },
        });
        const result = await plan({ delete: true }, { remoteFs });
        const stats = fs.statSync('/remote/sub/$d');
        fs.renameSync('/remote/sub', '/remote/sub-moved');
        fs.mkdirSync('/remote/sub');
        fs.mkdirSync('/remote/sub/old');
        fs.writeFileSync('/remote/sub/$d', '$d');
        fs.utimesSync('/remote/sub/$d', stats.atime, stats.mtime);

        await execute(result, remoteFs);
        expect(exists('/remote/sub/$d')).toBe(false);
        expect(exists('/remote/sub/old')).toBe(false);
        expect(read('/remote/sub-moved/$d')).toEqual('$d');
        expect(exists('/remote/sub-moved/old')).toBe(true);
      });

      test('C27: a local file is not opened for its replacement once the service is disabled during its checks', async () => {
        vol.fromJSON({ '/local/a': 'old', '/remote/a': 'new' });
        let isActive = true;
        const task = new TransferTask(
          { fsPath: '/remote/a', fileSystem: localFs },
          { fsPath: '/local/a', fileSystem: localFs },
          {
            fileType: FileType.File,
            transferDirection: R2L,
            transferOption: {
              perserveTargetMode: false,
              atime: 0,
              mtime: 0,
              beforeWrite: async () => {
                isActive = false;
              },
            },
            assertActive: () => {
              if (!isActive) {
                throw new Error('The service is not active');
              }
            },
            logger,
          }
        );

        await expect(task.run()).rejects.toThrow('The service is not active');
        expect(read('/local/a')).toEqual('old');
      });
    });
  });
});
