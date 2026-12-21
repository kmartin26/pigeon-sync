jest.mock('fs');

// The shared vscode mock makes every object an instance of `Uri`, so the file
// handler would not accept a handler context.
jest.mock('vscode', () => {
  const shared = jest.requireActual('../../../__mocks__/vscode.js');
  class Uri {}
  return new Proxy(shared, {
    get: (target, key) => (key === 'Uri' ? Uri : target[key]),
  });
});

jest.mock('../../host', () => ({
  getOpenTextDocuments: jest.fn(() => []),
}));

jest.mock('../../logger', () => ({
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

jest.mock('../../app', () => ({
  __esModule: true,
  default: {
    sftpBarItem: {
      startSpinner: jest.fn(),
      stopSpinner: jest.fn(),
      showMsg: jest.fn(),
      reset: jest.fn(),
    },
  },
}));

jest.mock('../../modules/serviceManager', () => ({
  getFileService: jest.fn(),
}));

jest.mock('../shared', () => ({
  refreshRemoteExplorer: jest.fn(),
}));

import { Readable } from 'stream';
import { vol } from 'memfs';
import * as path from 'path';
import { FileService } from '../../core';
import { createCorePorts } from '../../modules/corePorts';
import { FTPFileSystem, SFTPFileSystem, FileType } from '../../core/fs';
import { assertRenameAllowed, RenameCheck } from '../../core/fs/renameCheck';
import localFs from '../../core/localFs';
import upath from '../../core/upath';
import RemoteFs from '../../../test/helper/localRemoteFs';
import { renameRemote } from '../rename';

// The connections of the services: the file system of each test.
const session = { connect: jest.fn(), release: jest.fn(), close: jest.fn() };
const servicePorts = () => ({ ...createCorePorts(), session } as any);

const FtpLibrary = require('ftp');
const FtpParser = require('ftp/lib/parser');

const NOT_ACTIVE = 'This configuration is not active any more';
const CLOSED = 'The connection was closed';

let service: FileService;
let remoteFs: any;

beforeEach(() => {
  service = new FileService('/local', '/local', {} as any, servicePorts());
  remoteFs = new RemoteFs(path, { clientOption: {} as any, remoteTimeOffsetInHours: 0 });
  session.connect.mockImplementation(async () => remoteFs);
  vol.fromJSON(
    {
      '/local/dir/new': 'renamed locally',
      '/remote/dir/old': 'remote old',
      '/remote/dir/taken': 'remote taken',
    },
    '/'
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  vol.reset();
});

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

async function settle() {
  for (let index = 0; index < 50; index++) {
    await flush();
  }
}

// The context of the new name of a file renamed from `from` (local paths).
function rename(from: string, to: string, config = {}) {
  const ctx = {
    target: { localFsPath: to, remoteFsPath: '/not/used' },
    fileService: service,
    config: { protocol: 'sftp', remotePath: '/remote', concurrency: 1, ...config },
  };
  return renameRemote(ctx as any, { originPath: from });
}

// Tell how a command ended.
function follow(running: Promise<unknown>) {
  let state = 'pending';
  running.then(
    () => {
      state = 'done';
    },
    error => {
      state = error.message;
    }
  );
  return () => state;
}

describe('rules of a rename', () => {
  const file = (name: string, type = FileType.File) => ({
    fspath: `/r/${name}`,
    name,
    type,
    size: 1,
    mode: 0o644,
    mtime: 0,
    atime: 0,
  });

  function check(srcName: string, destName: string, entries: string[], option: Partial<RenameCheck> = {}) {
    return () =>
      assertRenameAllowed({
        src: `/r/${srcName}`,
        dest: `/r/${destName}`,
        srcName,
        destName,
        srcEntries: entries.map(name => file(name)),
        destEntries: entries.map(name => file(name)),
        isFtp: true,
        isSameFolder: true,
        ...option,
      });
  }

  test('accept a file that is free to take', () => {
    expect(check('a', 'b', ['a'])).not.toThrow();
    expect(check('a', 'b', ['a'], { isFtp: false })).not.toThrow();
  });

  test('accept a link as the source', () => {
    expect(() =>
      assertRenameAllowed({
        ...{ src: '/r/a', dest: '/r/b', srcName: 'a', destName: 'b', isFtp: true, isSameFolder: true },
        srcEntries: [file('a', FileType.SymbolicLink)],
        destEntries: [],
      })
    ).not.toThrow();
  });

  test('refuse a source that is not on the remote, or not a file', () => {
    expect(check('a', 'b', [])).toThrow('/r/a does not exist on the remote');
    expect(() =>
      assertRenameAllowed({
        ...{ src: '/r/a', dest: '/r/b', srcName: 'a', destName: 'b', isFtp: false, isSameFolder: true },
        srcEntries: [file('a', FileType.Directory)],
        destEntries: [],
      })
    ).toThrow('/r/a is not a file on the remote');
  });

  test('refuse a destination that exists, whatever its type', () => {
    expect(check('a', 'b', ['a', 'b'])).toThrow('/r/b already exists on the remote: it is not replaced');
    expect(check('a', 'b', ['a', 'b'], { isFtp: false })).toThrow('/r/b already exists');
  });

  test('refuse a source listed more than once', () => {
    expect(check('a', 'b', ['a', 'a'])).toThrow('/r/a is listed more than once on the remote');
  });

  // A6
  test('FTP: refuse a destination whose case or normalization is taken', () => {
    expect(check('a', 'b', ['a', 'B'])).toThrow('/r/b does not exist, but /r/B does');
    expect(check('a', 'é', ['a', 'É'])).toThrow('FTP cannot tell whether');
    expect(check('a', 'b', ['a', 'B'], { isFtp: false })).not.toThrow();
  });

  test('FTP: accept a rename that only changes the case of the source', () => {
    expect(check('a', 'A', ['a'])).not.toThrow();
    // In another folder, the entry is not the source.
    expect(check('a', 'A', ['a'], { isSameFolder: false })).toThrow('/r/A does not exist, but /r/a does');
  });

  // A5
  test('FTP: refuse a name that the server may hide', () => {
    expect(check('.a', 'b', ['.a'])).toThrow('FTP cannot tell whether /r/.a exists: the server may hide it');
    expect(check('a', '.b', ['a'])).toThrow('FTP cannot tell whether /r/.b exists: the server may hide it');
    expect(check('a', '.b', ['a'], { isFtp: false })).not.toThrow();
  });

  test('FTP: refuse a name that is not printable ASCII', () => {
    expect(check('a', 'é', ['a'])).toThrow('/r/é exists: its name has characters other than printable ASCII');
    expect(check('é', 'b', ['é'])).toThrow('/r/é exists');
  });

  // A13c
  test('FTP: refuse a destination folder that has a name that is not printable ASCII', () => {
    // A name in UTF-8, as the library decodes it.
    const latin1 = Buffer.from('é', 'utf8').toString('latin1');
    expect(check('a', 'b', ['a', latin1])).toThrow(
      `FTP cannot tell whether /r/b exists: "${latin1}" has characters other than printable ASCII`
    );
    expect(check('a', 'b', ['a', latin1], { isFtp: false })).not.toThrow();
  });

  test.each(['a*', 'a?', '[slug]', '{a,b}'])('FTP: refuse a folder that may be taken for a pattern: %s', folder => {
    const run = (src: string, dest: string, isFtp = true) => () =>
      assertRenameAllowed({
        src,
        dest,
        srcName: 'a',
        destName: 'b',
        srcEntries: [file('a')],
        destEntries: [],
        isFtp,
        isSameFolder: false,
      });
    expect(run(`/r/${folder}/a`, '/r/b')).toThrow(`FTP cannot tell whether /r/${folder}/a exists`);
    expect(run('/r/a', `/r/${folder}/b`)).toThrow('for a pattern');
    expect(run('/r/a', `/r/${folder}/b`, false)).not.toThrow();
  });

  test('FTP: accept a name that has such characters', () => {
    expect(check('a', 'b[1]', ['a'])).not.toThrow();
    // A relative path in the current folder, with the remote path "./".
    expect(() =>
      assertRenameAllowed({
        ...{ src: 'a.txt', dest: 'a[b].txt', srcName: 'a.txt', destName: 'a[b].txt', isFtp: true, isSameFolder: true },
        srcEntries: [file('a.txt')],
        destEntries: [file('a.txt')],
      })
    ).not.toThrow();
  });

  test('FTP: refuse a relative folder that starts with "-"', () => {
    const run = (src: string, dest: string, isFtp = true) => () =>
      assertRenameAllowed({
        src,
        dest,
        srcName: 'a',
        destName: 'b',
        srcEntries: [file('a')],
        destEntries: [],
        isFtp,
        isSameFolder: false,
      });
    expect(run('dir/a', '-old/b')).toThrow('FTP cannot tell whether -old/b exists: some servers take a folder');
    expect(run('-old/a', 'dir/b')).toThrow('for options');
    expect(run('dir/a', '-old/b', false)).not.toThrow();
    expect(run('dir/a', 'x/-old/b')).not.toThrow();
  });

  // A13b
  test('FTP: refuse a name that a listing does not keep', () => {
    expect(check('a', ' b', ['a'])).toThrow('its name cannot be read reliably from a listing');
    expect(check('a', 'b ', ['a'])).toThrow('its name cannot be read reliably from a listing');
    expect(check('a', 'b -> c', ['a'])).toThrow('its name cannot be read reliably from a listing');
  });

  // A13b: the names as the library reads them from a listing of vsftpd.
  test.each([
    ['a file whose name starts with a space', '-rw-r--r--    1 1000     1000            1 Jan 01 00:00  x', 'x'],
    ['a link that points nowhere', 'lrwxrwxrwx    1 1000     1000            1 Jan 01 00:00 a -> b', 'a'],
  ])('FTP: refuse the destination of %s', (_, line, destName) => {
    const listed = FtpParser.parseListEntry(line);
    const entry = { ...file(listed.name), type: listed.type === 'l' ? FileType.SymbolicLink : FileType.File };
    expect(() =>
      assertRenameAllowed({
        ...{ src: '/r/s', dest: `/r/${destName}`, srcName: 's', destName, isFtp: true, isSameFolder: true },
        srcEntries: [file('s'), entry],
        destEntries: [file('s'), entry],
      })
    ).toThrow(`/r/${destName} already exists on the remote`);
  });
});

describe('rename of a file', () => {
  // A1
  test('moves the remote file of the old name to the new name', async () => {
    await rename('/local/dir/old', '/local/dir/new');

    expect(vol.readFileSync('/remote/dir/new', 'utf8')).toBe('remote old');
    expect(vol.existsSync('/remote/dir/old')).toBe(false);
  });

  // A2
  test('creates the folders of the new name', async () => {
    await rename('/local/dir/old', '/local/a/b/new');

    expect(vol.readFileSync('/remote/a/b/new', 'utf8')).toBe('remote old');
    expect(vol.existsSync('/remote/dir/old')).toBe(false);
  });

  test('maps the folders with the remote path of the configuration', async () => {
    vol.fromJSON({ '/srv/www/dir/old': 'deep old' }, '/');
    await rename('/local/dir/old', '/local/dir/new', { remotePath: '/srv/www' });

    expect(vol.readFileSync('/srv/www/dir/new', 'utf8')).toBe('deep old');
  });

  // A3
  test('refuses a new name that exists on the remote, and changes nothing', async () => {
    const before = vol.toJSON();
    await expect(rename('/local/dir/old', '/local/dir/taken')).rejects.toThrow(
      '/remote/dir/taken already exists on the remote: it is not replaced'
    );
    expect(vol.toJSON()).toEqual(before);
  });

  // A4
  test('refuses an old name that is not on the remote, and creates no folder', async () => {
    const before = vol.toJSON();
    await expect(rename('/local/dir/gone', '/local/new/dir/new')).rejects.toThrow(
      '/remote/dir/gone does not exist on the remote'
    );
    expect(vol.toJSON()).toEqual(before);
  });

  test('refuses an old name that is a folder on the remote', async () => {
    vol.mkdirSync('/remote/dir/folder');
    await expect(rename('/local/dir/folder', '/local/dir/new')).rejects.toThrow(
      '/remote/dir/folder is not a file on the remote'
    );
    expect(vol.existsSync('/remote/dir/folder')).toBe(true);
  });

  // A14
  test('keeps the case of the new name as it is given', async () => {
    const checked = jest.spyOn(RemoteFs.prototype, 'checkRename');
    await rename('/local/dir/old', '/local/dir/OLD');

    expect(checked).toHaveBeenCalledWith('/remote/dir/old', '/remote/dir/OLD');
    expect(vol.readFileSync('/remote/dir/OLD', 'utf8')).toBe('remote old');
  });

  test('accepts a name that starts with two dots', async () => {
    vol.fromJSON({ '/remote/..cache': 'cache' }, '/');
    await rename('/local/..cache', '/local/..cache2');

    expect(vol.readFileSync('/remote/..cache2', 'utf8')).toBe('cache');
  });

  // A12
  test.each([
    ['outside the folder of the configuration', '/elsewhere/old', '/local/dir/new'],
    ['the folder of the configuration', '/local', '/local/dir/new'],
    ['above the folder of the configuration', '/local/dir/old', '/local/../new'],
  ])('refuses a name %s, and changes nothing', async (_, from, to) => {
    const before = vol.toJSON();
    const listed = jest.spyOn(remoteFs, 'listForRename');
    await expect(rename(from, to)).rejects.toThrow('is not in the folder of its configuration');
    // At the root of the server, the folder of the configuration has a name.
    await expect(rename(from, to, { remotePath: '/' })).rejects.toThrow(
      'is not in the folder of its configuration'
    );
    expect(listed).not.toHaveBeenCalled();
    expect(vol.toJSON()).toEqual(before);
  });

  test('refuses a name with a backslash on POSIX', async () => {
    if (path.sep !== '/') {
      return;
    }
    const listed = jest.spyOn(remoteFs, 'listForRename');
    await expect(rename('/local/dir/old', '/local/dir/a\\b')).rejects.toThrow('a name has a backslash');
    await expect(rename('/local/a\\b/old', '/local/dir/new')).rejects.toThrow('a name has a backslash');
    expect(listed).not.toHaveBeenCalled();
  });

  // A13
  test.each(['/local/dir/a\r\nDELE b', '/local/dir/a\u0000', '/local/dir/a\u007f'])(
    'refuses a name with a control character: %j',
    async name => {
      const before = vol.toJSON();
      const listed = jest.spyOn(remoteFs, 'listForRename');
      await expect(rename('/local/dir/old', name)).rejects.toThrow('it has a control character');
      await expect(rename(name, '/local/dir/new')).rejects.toThrow('it has a control character');
      expect(listed).not.toHaveBeenCalled();
      expect(vol.toJSON()).toEqual(before);
    }
  );

  // A11
  test.each([
    ['the old name is a config file', '/local/.vscode/sftp.json', '/local/dir/new', {}],
    ['the new name is a config file', '/local/dir/old', '/local/.vscode/sftp.json', {}],
    ['the old name is a remote config file', '/local/sftp.json', '/local/dir/new', { remotePath: '/remote/.vscode' }],
    ['the new name is a remote config file', '/local/dir/old', '/local/dir/sftp.json', { remotePath: '/remote' }],
  ])('refuses when %s, and changes nothing', async (_, from, to, config) => {
    vol.fromJSON({ '/remote/.vscode/dir/old': 'x', '/remote/.vscode/sftp.json': '{}' }, '/');
    if (to === '/local/dir/sftp.json') {
      // The remote path of the folder `dir` is a config folder.
      vol.symlinkSync('/local/.vscode', '/local/link');
    }
    const before = vol.toJSON();
    const listed = jest.spyOn(remoteFs, 'listForRename');
    const running =
      to === '/local/dir/sftp.json'
        ? rename('/local/link/old', '/local/link/sftp.json', config)
        : rename(from, to, config);
    await expect(running).rejects.toThrow('a config file can contain credentials');
    expect(listed).not.toHaveBeenCalled();
    expect(vol.toJSON()).toEqual(before);
  });

  test('refuses a new name that is a config file through a local link', async () => {
    vol.mkdirSync('/local/.vscode', { recursive: true });
    vol.symlinkSync('/local/.vscode', '/local/settings');
    const listed = jest.spyOn(remoteFs, 'listForRename');

    await expect(rename('/local/dir/old', '/local/settings/sftp.json')).rejects.toThrow(
      'a config file can contain credentials'
    );
    expect(listed).not.toHaveBeenCalled();
  });

  // A15
  test.each([
    ['the old name', '/local/dir/old'],
    ['the new name', '/local/dir/new'],
  ])('does nothing when %s is excluded', async (_, excluded) => {
    const before = vol.toJSON();
    const listed = jest.spyOn(remoteFs, 'listForRename');
    await rename('/local/dir/old', '/local/dir/new', { ignore: (fsPath: string) => fsPath === excluded });

    expect(listed).not.toHaveBeenCalled();
    expect(vol.toJSON()).toEqual(before);
  });

  test('fails over the local protocol, and changes nothing', async () => {
    remoteFs = localFs;
    const before = vol.toJSON();

    await expect(rename('/local/dir/old', '/local/dir/new', { protocol: 'local' })).rejects.toThrow(
      'renames are done over SFTP and FTP only'
    );
    expect(vol.toJSON()).toEqual(before);
  });

  test('does not start once the service is disposed', async () => {
    const running = rename('/local/dir/old', '/local/dir/new');
    service.dispose();
    const before = vol.toJSON();

    await expect(running).rejects.toThrow(NOT_ACTIVE);
    await settle();
    expect(vol.toJSON()).toEqual(before);
  });
});

// What a server has in its folders, with the type of each entry.
type Tree = { [folder: string]: [string, '-' | 'd' | 'l'][] };

// The library of FTP, whose commands do not answer until the test tells them to.
// `list` and `_send` are its only way out.
function createFtpClient(tree: Tree) {
  const ftp = new FtpLibrary();
  const commands: string[] = [];
  const replies: ((error: Error | null) => void)[] = [];
  ftp.list = function(fsPath, cb) {
    commands.push(`LIST ${fsPath}`);
    const entries = (tree[fsPath] || []).map(([name, type]) => ({ name, type, size: 1, date: new Date(0) }));
    replies.push(error => cb(error, entries));
  };
  ftp._send = function(command, cb) {
    commands.push(command);
    replies.push(error => cb(error));
  };
  // Answer the oldest command that has no answer yet.
  const reply = async (error: Error | null = null) => {
    replies.shift()!(error);
    await settle();
  };
  const replyUntil = async (command: string) => {
    while (commands[commands.length - 1] !== command) {
      await reply();
    }
  };
  // Answer until `count` commands are sent.
  const replyUntilSent = async (count: number) => {
    while (commands.length < count) {
      await reply();
    }
  };
  return { ftp, commands, reply, replyUntil, replyUntilSent, isWaiting: () => replies.length > 0 };
}

function createFs(Constructor, fsClient): any {
  const client = new Constructor(upath, { clientOption: {} }).getClient();
  client.getFsClient = () => fsClient;
  // Ended by the test, without the connection of the library.
  client._endClient = () => undefined;
  return new Constructor(upath, { client });
}

describe('FTP: rename', () => {
  const tree: Tree = {
    '/remote': [['dir', 'd']],
    '/remote/dir': [['old', '-'], ['taken', '-']],
  };
  // The check, the folder of the new name, then the check and the rename in a
  // single turn of the queue.
  const expected = [
    'LIST /remote/dir',
    'LIST /remote/dir',
    'LIST /remote',
    'LIST /remote/dir',
    'LIST /remote/dir',
    'RNFR /remote/dir/old',
    'RNTO /remote/dir/new',
  ];
  let client: ReturnType<typeof createFtpClient>;

  beforeEach(() => {
    client = createFtpClient(tree);
    remoteFs = createFs(FTPFileSystem, client.ftp);
  });

  function start(from = '/local/dir/old', to = '/local/dir/new') {
    return follow(rename(from, to, { protocol: 'ftp' }));
  }

  test('renames after a check in the same turn of the queue', async () => {
    const state = start();
    await settle();
    await client.replyUntilSent(5);
    expect(client.commands).toEqual(expected.slice(0, 5));
    // Another operation waits for the rename.
    const other = follow(remoteFs.unlink('/remote/dir/taken'));
    await client.replyUntil('RNTO /remote/dir/new');
    await client.reply();

    expect(state()).toBe('done');
    expect(client.commands).toEqual([...expected, 'DELE /remote/dir/taken']);
    await client.reply();
    expect(other()).toBe('done');
  });

  test.each([
    ['a new name that exists', '/local/dir/taken', '/remote/dir/taken already exists on the remote'],
    ['a new name that exists with another case', '/local/dir/TAKEN', '/remote/dir/taken does'],
    ['a hidden new name', '/local/dir/.taken', 'the server may hide it'],
  ])('refuses %s, without a rename', async (_, to, message) => {
    const state = start('/local/dir/old', to);
    await settle();
    while (client.isWaiting()) {
      await client.reply();
    }

    expect(state()).toContain(message);
    expect(client.commands.filter(command => !command.startsWith('LIST'))).toEqual([]);
  });

  // A6
  test('renames a file to another case of its name', async () => {
    const state = start('/local/dir/old', '/local/dir/OLD');
    await settle();
    while (client.isWaiting()) {
      await client.reply();
    }

    expect(state()).toBe('done');
    expect(client.commands.slice(-2)).toEqual(['RNFR /remote/dir/old', 'RNTO /remote/dir/OLD']);
  });

  // A13c
  test('refuses a new name next to a name that FTP may not read correctly', async () => {
    const latin1 = Buffer.from('é', 'utf8').toString('latin1');
    client = createFtpClient({ ...tree, '/remote/dir': [['old', '-'], [latin1, '-']] });
    remoteFs = createFs(FTPFileSystem, client.ftp);
    const state = start();
    await settle();
    while (client.isWaiting()) {
      await client.reply();
    }

    expect(state()).toContain('has characters other than printable ASCII');
    expect(client.commands.some(command => command.startsWith('RN'))).toBe(false);
  });

  test('refuses a new name that appears before the turn of the rename', async () => {
    const changing: Tree = { ...tree, '/remote/dir': [['old', '-']] };
    client = createFtpClient(changing);
    remoteFs = createFs(FTPFileSystem, client.ftp);
    const state = start();
    await settle();
    await client.replyUntil('LIST /remote');
    changing['/remote/dir'] = [['old', '-'], ['new', '-']];
    while (client.isWaiting()) {
      await client.reply();
    }

    expect(state()).toContain('/remote/dir/new already exists on the remote');
    expect(client.commands.some(command => command.startsWith('RN'))).toBe(false);
  });

  function failingSource() {
    return new Readable({ read() {} });
  }

  // A9: an ABOR is sent at once, during the command of the rename.
  describe('upload that waits for the rename', () => {
    test.each([
      ['during the last listing', 5],
      ['between RNFR and RNTO', 6],
    ])('does not abort the rename when its source fails %s', async (_, sent) => {
      const state = start();
      await settle();
      await client.replyUntilSent(sent);
      const source = failingSource();
      const upload = follow(remoteFs.put(source, '/remote/dir/other'));
      await settle();
      source.destroy(new Error('source failed'));
      await settle();
      while (client.isWaiting()) {
        await client.reply();
      }

      expect(client.commands).toEqual(expected);
      expect(state()).toBe('done');
      expect(upload()).toBe('source failed');
    });

    test('aborts its own upload when its source fails then', async () => {
      const source = failingSource();
      const upload = follow(remoteFs.put(source, '/remote/dir/other'));
      await settle();
      expect(client.commands).toEqual(['PASV']);
      source.destroy(new Error('source failed'));
      await settle();

      expect(client.commands).toEqual(['PASV', 'ABOR']);
      expect(upload()).toBe('pending');
    });
  });

  // A transfer is cancelled after its upload, while it sets the date of the file
  // or publishes its temporary file.
  test('an upload that is sent aborts nothing when its source fails after', async () => {
    const ftp = {
      put: jest.fn((input, fsPath, cb) => cb(null)),
      abort: jest.fn(),
    };
    remoteFs = createFs(FTPFileSystem, ftp);
    const source = failingSource();
    source.on('error', () => undefined);
    await remoteFs.put(source, '/remote/dir/other');
    source.destroy(new Error('cancelled'));
    await settle();

    expect(ftp.abort).not.toHaveBeenCalled();
  });

  // A9: the end of a download that is already delivered sends `MODE S` at
  // once (`connection.js`), whatever the current command.
  test('a MODE S sent during the last listing changes nothing', async () => {
    const state = start();
    await settle();
    await client.replyUntilSent(5);
    client.ftp._send('MODE S', () => undefined, true);
    while (client.isWaiting()) {
      await client.reply();
    }

    expect(client.commands).toEqual([...expected.slice(0, 5), 'MODE S', ...expected.slice(5)]);
    expect(state()).toBe('done');
  });

  // A10
  describe('end of the service or of the connection', () => {
    // Each command can be the last one that is sent.
    const sent = expected.map((command, index) => [index + 1, command] as [number, string]);

    test.each(sent.slice(0, 5))('starts nothing after command %i, "%s", once the service is disposed', async count => {
      const state = start();
      await settle();
      await client.replyUntilSent(count);
      service.dispose();
      while (client.isWaiting()) {
        await client.reply();
      }

      expect(client.commands).toEqual(expected.slice(0, count));
      expect(state()).toBe(NOT_ACTIVE);
    });

    // The library sends RNTO on the answer to RNFR.
    test.each(sent.slice(5))('the rename that is sent counts, after command %i, "%s"', async count => {
      const state = start();
      await settle();
      await client.replyUntilSent(count);
      service.dispose();
      while (client.isWaiting()) {
        await client.reply();
      }

      expect(client.commands).toEqual(expected);
      expect(state()).toBe('done');
    });

    test.each(sent.slice(0, 5))('fails when the connection is closed after command %i, "%s"', async count => {
      const state = start();
      await settle();
      await client.replyUntilSent(count);
      remoteFs.end();
      await settle();

      expect(state()).toBe(CLOSED);
    });

    test.each(sent.slice(5))('tells that the outcome is unknown when the connection is closed after command %i, "%s"', async count => {
      const running = rename('/local/dir/old', '/local/dir/new', { protocol: 'ftp' });
      running.catch(() => undefined);
      await settle();
      await client.replyUntilSent(count);
      remoteFs.end();

      await expect(running).rejects.toMatchObject({
        isOutcomeUnknown: true,
        message: `/remote/dir/old may have been renamed to /remote/dir/new, the answer was lost (${CLOSED}): check the remote`,
      });
    });

    test('a refused rename is a plain failure', async () => {
      const running = rename('/local/dir/old', '/local/dir/new', { protocol: 'ftp' });
      running.catch(() => undefined);
      await settle();
      await client.replyUntilSent(7);
      await client.reply(Object.assign(new Error('Rename failed.'), { code: 553 }));

      await expect(running).rejects.toThrow('Rename failed.');
      await expect(running).rejects.not.toHaveProperty('isOutcomeUnknown');
    });

    test.each([
      ['the folder is checked', 'LIST /remote/new'],
      ['the folder is created', 'MKD /remote/new'],
    ])('fails when the connection is closed while %s', async (_, command) => {
      client = createFtpClient({ ...tree, '/remote': [['dir', 'd']] });
      remoteFs = createFs(FTPFileSystem, client.ftp);
      const state = start('/local/dir/old', '/local/new/new');
      await settle();
      await client.replyUntil(command);
      remoteFs.end();
      await settle();

      expect(state()).toBe(CLOSED);
      expect(client.commands.some(sent => sent.startsWith('RN'))).toBe(false);
    });

    test('creates nothing once the service is disposed during the creation of a folder', async () => {
      const state = start('/local/dir/old', '/local/new/new');
      await settle();
      await client.replyUntil('MKD /remote/new');
      service.dispose();
      await client.reply(Object.assign(new Error('denied'), { code: 553 }));
      while (client.isWaiting()) {
        await client.reply();
      }

      expect(state()).not.toBe('done');
      expect(client.commands.filter(command => !command.startsWith('LIST'))).toEqual(['MKD /remote/new']);
    });

    test('the operations of another service go on', async () => {
      const other = new FileService('/other', '/other', {} as any, servicePorts());
      const state = start();
      await settle();
      await client.replyUntil('LIST /remote/dir');
      const otherState = follow(
        (other as any).getRemoteFileSystem({}).then(fs =>
          fs.guardedBy(other.assertActive, other.onInactive).unlink('/remote/dir/taken')
        )
      );
      await settle();
      service.dispose();
      while (client.isWaiting()) {
        await client.reply();
      }

      expect(state()).toBe(NOT_ACTIVE);
      expect(otherState()).toBe('done');
      expect(client.commands.filter(command => !command.startsWith('LIST'))).toEqual(['DELE /remote/dir/taken']);
    });
  });
});

describe('SFTP: rename', () => {
  const file = { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, mode: 0o644, size: 1, mtime: 1, atime: 1 };
  let sftp;

  beforeEach(() => {
    sftp = {
      readdir: jest.fn((fsPath, cb) =>
        cb(null, fsPath === '/remote/dir' ? [{ filename: 'old', attrs: file }, { filename: 'taken', attrs: file }] : [])
      ),
      lstat: jest.fn((fsPath, cb) => cb(null, { ...file, isFile: () => false, isDirectory: () => true })),
      mkdir: jest.fn((fsPath, cb) => cb(null)),
      rename: jest.fn((from, to, cb) => cb(null)),
    };
    remoteFs = createFs(SFTPFileSystem, sftp);
  });

  test('renames after a check', async () => {
    await rename('/local/dir/old', '/local/dir/new');

    expect(sftp.rename).toHaveBeenCalledWith('/remote/dir/old', '/remote/dir/new', expect.any(Function));
  });

  test('refuses a new name that exists, without a rename', async () => {
    await expect(rename('/local/dir/old', '/local/dir/taken')).rejects.toThrow('already exists on the remote');
    expect(sftp.rename).not.toHaveBeenCalled();
  });

  // A10: the rename may have been done.
  test('tells that the outcome is unknown when the answer of the rename is lost', async () => {
    sftp.rename = jest.fn((from, to, cb) => cb(new Error('No response from server')));

    await expect(rename('/local/dir/old', '/local/dir/new')).rejects.toMatchObject({
      isOutcomeUnknown: true,
      message:
        '/remote/dir/old may have been renamed to /remote/dir/new, the answer was lost (No response from server): check the remote',
    });
  });

  test('a rename that the server refuses is a plain failure', async () => {
    sftp.rename = jest.fn((from, to, cb) => cb(Object.assign(new Error('Failure'), { code: 4 })));
    const running = rename('/local/dir/old', '/local/dir/new');

    await expect(running).rejects.toThrow('Failure');
    await expect(running).rejects.not.toHaveProperty('isOutcomeUnknown');
  });

  // The listings of the first check, then of the last one.
  test.each([1, 2, 3, 4])('starts nothing once the service is disposed during listing %i', async held => {
    let listed!: () => void;
    const readdir = sftp.readdir;
    sftp.readdir = jest.fn((fsPath, cb) => {
      if (sftp.readdir.mock.calls.length === held) {
        listed = () => readdir(fsPath, cb);
      } else {
        readdir(fsPath, cb);
      }
    });
    const state = follow(rename('/local/dir/old', '/local/dir/new'));
    await settle();
    expect(listed).toBeDefined();
    const created = sftp.mkdir.mock.calls.length;
    service.dispose();
    listed();
    await settle();

    expect(state()).toBe(NOT_ACTIVE);
    expect(sftp.readdir).toHaveBeenCalledTimes(held);
    expect(sftp.mkdir).toHaveBeenCalledTimes(created);
    expect(sftp.rename).not.toHaveBeenCalled();
  });
});
