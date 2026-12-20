// Runs the transfer commands against the disposable servers of
// `docker-compose.yml`. Run it with `npm run test:integration`.
jest.mock('vscode', () => {
  const shared = jest.requireActual('../../__mocks__/vscode.js');
  class Uri {}
  return new Proxy(shared, {
    get: (target, key) => (key === 'Uri' ? Uri : target[key]),
  });
});

jest.mock('../../src/host', () => ({
  getOpenTextDocuments: jest.fn(() => []),
  diffFiles: jest.fn(),
  promptForPassword: jest.fn(),
  // The default of sftp.hostKeyVerification: "off".
  getUserSetting: jest.fn(() => ({ inspect: () => undefined })),
  showWarningMessage: jest.fn(() => Promise.resolve(undefined)),
  executeCommand: jest.fn(),
}));

const logs: string[] = [];
jest.mock('../../src/logger', () => {
  const record = (...args) =>
    logs.push(args.map(arg => (arg instanceof Error ? arg.message : String(arg))).join(' '));
  return {
    __esModule: true,
    default: { trace: record, debug: record, info: record, warn: record, error: record, log: record },
  };
});

jest.mock('../../src/app', () => ({
  __esModule: true,
  default: {
    state: { profile: null },
    fsCache: new Map(),
    sftpBarItem: { startSpinner: jest.fn(), stopSpinner: jest.fn(), showMsg: jest.fn(), reset: jest.fn() },
  },
}));

jest.mock('../../src/modules/serviceManager', () => ({ getFileService: jest.fn() }));
jest.mock('../../src/fileHandlers/shared', () => ({ refreshRemoteExplorer: jest.fn() }));

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { FileService } from '../../src/core';
import { releaseRemoteFs } from '../../src/core/remoteFs';
import { createCorePorts } from '../../src/modules/corePorts';
import upath from '../../src/core/upath';
import { ERROR_MSG_STREAM_INTERRUPT } from '../../src/core/fs/fileSystem';
import { upload, uploadFile, download, sync2Remote, sync2Local } from '../../src/fileHandlers/transfer';
import { TransferIncompleteError } from '../../src/helper';

const { PASSWORD, SERVERS, inServer } = require('./servers');

const MIB = 1024 * 1024;
const NO_IGNORE = { ignore: null };

const sha256 = (content: Buffer) => crypto.createHash('sha256').update(content).digest('hex');
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function readAll(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

let root: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-sync-it-'));
  // An empty SSH config: the suite never reads the one of the user.
  fs.writeFileSync(path.join(root, 'ssh_config'), '');
});

afterAll(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  // The ended connections close shortly after. Let them close before the
  // servers stop: the FTP client fails on a server that goes away first.
  const deadline = Date.now() + 10000;
  while (process.getActiveResourcesInfo().includes('TCPSocketWrap') && Date.now() < deadline) {
    await delay(100);
  }
});

describe.each(Object.keys(SERVERS))('%s server', (name: string) => {
  const server = SERVERS[name];
  const sh = (command: string) => inServer(name, command);
  const remote = (rel: string) => `'${server.remoteDir}/${rel}'`;
  const remoteExists = (rel: string) => sh(`test -e ${remote(rel)} && echo y || echo n`).trim() === 'y';
  const remoteRead = (rel: string) => sh(`cat ${remote(rel)}`);
  const remoteSha256 = (rel: string) => sh(`sha256sum ${remote(rel)}`).split(' ')[0];
  // Random content of `size` bytes, or the given text, dated in the past.
  const makeRemote = (rel: string, content: number | string) => {
    const write =
      typeof content === 'number'
        ? `head -c ${content} /dev/urandom > ${remote(rel)}`
        : `printf '%s' '${content}' > ${remote(rel)}`;
    sh(`mkdir -p "$(dirname ${remote(rel)})" && ${write} && touch -t 202001010000 ${remote(rel)}`);
  };

  let local: string;
  let service: FileService;
  const services: FileService[] = [];

  const localPath = (rel: string) => path.join(local, rel);
  const localRead = (rel: string) => fs.readFileSync(localPath(rel), 'utf8');
  const localExists = (rel: string) => fs.existsSync(localPath(rel));
  const localSha256 = (rel: string) => sha256(fs.readFileSync(localPath(rel)));

  function writeLocal(rel: string, content: string | Buffer, date?: Date) {
    fs.mkdirSync(path.dirname(localPath(rel)), { recursive: true });
    fs.writeFileSync(localPath(rel), content);
    if (date) {
      fs.utimesSync(localPath(rel), date, date);
    }
  }

  function createService(extra = {}) {
    const created = new FileService(local, local, {
      host: '127.0.0.1', // DevSkim: ignore DS162092
      username: 'tester',
      password: PASSWORD,
      sshConfigPath: path.join(root, 'ssh_config'),
      connectTimeout: 5000,
      remoteTimeOffsetInHours: 0,
      concurrency: 2,
      ignore: [],
      ...server.config,
      ...extra,
    } as any, createCorePorts());
    services.push(created);
    return created;
  }

  function ctx(rel: string, fileService = service): any {
    const config = fileService.getConfig();
    return {
      target: {
        localFsPath: rel ? localPath(rel) : local,
        remoteFsPath: rel ? upath.join(config.remotePath, rel) : config.remotePath,
      },
      fileService,
      config,
    };
  }

  beforeEach(() => {
    local = path.join(root, name, 'local');
    fs.rmSync(path.dirname(local), { recursive: true, force: true });
    sh(`rm -rf '${server.remoteDir}' && mkdir -p '${server.remoteDir}'`);
    writeLocal('.vscode/sftp.json', JSON.stringify({ host: '127.0.0.1', password: PASSWORD })); // DevSkim: ignore DS162092
    writeLocal('index.html', 'local index');
    writeLocal('sub/a.txt', 'local a');
    service = createService();
    logs.length = 0;
  });

  afterEach(() => {
    services.splice(0).forEach(created => {
      created.dispose();
      releaseRemoteFs(created);
    });
  });

  test('uploads a folder and downloads it back, without the config file', async () => {
    await upload(ctx(''));
    expect(remoteRead('index.html')).toBe('local index');
    expect(remoteRead('sub/a.txt')).toBe('local a');
    expect(remoteExists('.vscode/sftp.json')).toBe(false);

    makeRemote('sub/r.txt', 'remote new');
    fs.rmSync(localPath('sub'), { recursive: true });
    await download(ctx('sub'));
    expect(localRead('sub/a.txt')).toBe('local a');
    expect(localRead('sub/r.txt')).toBe('remote new');
  });

  test('refuses to upload the config file, even when nothing is ignored', async () => {
    await expect(uploadFile(ctx('.vscode/sftp.json'), NO_IGNORE)).rejects.toThrow(/is not transferred/);
    await expect(upload(ctx('.vscode'), NO_IGNORE)).resolves.toBeUndefined();
    expect(remoteExists('.vscode/sftp.json')).toBe(false);
  });

  test('never downloads a remote config file, even when nothing is ignored', async () => {
    makeRemote('.vscode/sftp.json', '{"host":"other"}');
    makeRemote('r.txt', 'r');
    await download(ctx(''), NO_IGNORE);
    expect(localRead('.vscode/sftp.json')).toContain(PASSWORD);
    expect(localRead('r.txt')).toBe('r');
  });

  test('syncs to the remote with delete, and keeps the ignored remote files', async () => {
    makeRemote('only-remote.txt', 'o');
    makeRemote('old/o.txt', 'o');
    makeRemote('keep.log', 'k');
    const syncing = createService({ syncOption: { delete: true }, ignore: ['.vscode', '*.log'] });
    await sync2Remote(ctx('', syncing));
    expect(remoteExists('only-remote.txt')).toBe(false);
    expect(remoteExists('old')).toBe(false);
    expect(remoteRead('keep.log')).toBe('k');
    expect(remoteRead('sub/a.txt')).toBe('local a');
  });

  // vsftpd does not list dot files: a sync cannot see a remote dot folder.
  (name === 'sftp' ? test : test.skip)(
    'syncs to the remote with delete, and keeps the remote config file when nothing is ignored',
    async () => {
      makeRemote('.vscode/sftp.json', 'remote config');
      makeRemote('only-remote.txt', 'o');
      const syncing = createService({ syncOption: { delete: true } });
      await sync2Remote(ctx('', syncing));
      expect(remoteExists('only-remote.txt')).toBe(false);
      expect(remoteRead('.vscode/sftp.json')).toBe('remote config');
      expect(remoteRead('sub/a.txt')).toBe('local a');
    }
  );

  // A data connection opened at login stays unused, and can receive the data
  // of the next listing, which then comes back empty.
  (name === 'ftp' ? test : test.skip)(
    'each new connection opens no data connection at login, and lists a folder whole',
    async () => {
      makeRemote('listed.txt', 'listed');
      const count = 20;
      for (let index = 0; index < count; index++) {
        const fresh = createService();
        const remoteFs = await fresh.getRemoteFileSystem(fresh.getConfig());
        expect(logs.filter(line => line.startsWith('> PASV'))).toHaveLength(index);
        const entries = await remoteFs.list(server.config.remotePath);
        expect(entries.map(entry => entry.name)).toContain('listed.txt');
        fresh.dispose();
        releaseRemoteFs(fresh);
      }
      expect(logs.filter(line => line.startsWith('> USER'))).toHaveLength(count);
    }
  );

  test('syncs to local with delete, and keeps the ignored local files', async () => {
    writeLocal('keep.log', 'ignored');
    writeLocal('gone.txt', 'not on remote');
    makeRemote('r.txt', 'r');
    const syncing = createService({ syncOption: { delete: true }, ignore: ['*.log', '.vscode'] });
    await sync2Local(ctx('', syncing));
    expect(localRead('keep.log')).toBe('ignored');
    expect(localExists('gone.txt')).toBe(false);
    expect(localExists('index.html')).toBe(false);
    expect(localRead('r.txt')).toBe('r');
    expect(localRead('.vscode/sftp.json')).toContain(PASSWORD);
  });

  const FILES = [
    ['empty.txt', 0],
    ['small.txt', 5],
    ['large.bin', 3 * MIB],
  ] as const;

  test('syncs to local the whole content of new and replaced files', async () => {
    const past = new Date('2019-01-01T00:00:00Z');
    FILES.forEach(([file, size]) => makeRemote(file, size));
    FILES.forEach(([file, size]) => makeRemote(`new/${file}`, size));
    // Older local files, replaced by the sync.
    FILES.forEach(([file]) => writeLocal(file, 'old local content', past));
    const syncing = createService({ ignore: ['.vscode'] });

    await sync2Local(ctx('', syncing));

    for (const [file, size] of FILES) {
      for (const rel of [file, `new/${file}`]) {
        expect([rel, fs.statSync(localPath(rel)).size]).toEqual([rel, size]);
        expect([rel, localSha256(rel)]).toEqual([rel, remoteSha256(rel)]);
      }
    }
  });

  test('syncs to the remote the whole content of new and replaced files', async () => {
    FILES.forEach(([file]) => makeRemote(file, 'old remote content'));
    for (const [file, size] of FILES) {
      for (const rel of [file, `new/${file}`]) {
        writeLocal(rel, crypto.randomBytes(size));
      }
    }
    const syncing = createService({ ignore: ['.vscode'] });

    await sync2Remote(ctx('', syncing));

    for (const [file] of FILES) {
      for (const rel of [file, `new/${file}`]) {
        expect([rel, remoteSha256(rel)]).toEqual([rel, localSha256(rel)]);
      }
    }
  });

  test('keeps the whole content of a download that is read later, without holding it', async () => {
    makeRemote('large.bin', 16 * MIB);
    makeRemote('small.txt', 'next');
    const remoteFs = await service.getRemoteFileSystem(service.getConfig());
    const remotePath = (rel: string) => upath.join(service.getConfig().remotePath, rel);

    const stream = await remoteFs.get(remotePath('large.bin'));
    await delay(1000);
    // The download waits for its reader: the stream holds little of it.
    const held = stream.readableLength + ((stream as any).writableLength || 0);
    expect(held).toBeLessThan(MIB);
    const content = await readAll(stream);

    expect(content.length).toBe(16 * MIB);
    expect(sha256(content)).toBe(remoteSha256('large.bin'));
    // The connection serves the next download.
    expect((await readAll(await remoteFs.get(remotePath('small.txt')))).toString()).toBe('next');
  });

  // Cancels the transfers of `fileService` once a file that is not in `known`
  // has its first bytes.
  async function cancelOnceWriting(fileService: FileService, known: Set<string>) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const isWriting = fs
        .readdirSync(local)
        .filter(entry => !known.has(entry))
        .some(entry => fs.statSync(path.join(local, entry)).size > 0);
      if (isWriting) {
        fileService.cancelTransferTasks();
        return true;
      }
      await delay(1);
    }
    return false;
  }

  test('a cancelled download stops, and the next download is whole', async () => {
    makeRemote('large.bin', 64 * MIB);
    makeRemote('next.bin', 1 * MIB);
    const cancelling = cancelOnceWriting(service, new Set(fs.readdirSync(local)));

    await expect(download(ctx('large.bin'))).rejects.toThrow(TransferIncompleteError);

    expect(await cancelling).toBe(true);
    expect(fs.statSync(localPath('large.bin')).size).toBeLessThan(64 * MIB);
    await download(ctx('next.bin'));
    expect(localSha256('next.bin')).toBe(remoteSha256('next.bin'));
  });

  // Only the sync in both directions replaces a local file through a
  // temporary file. The other downloads write the file in place.
  test('a cancelled sync in both directions keeps the replaced local file', async () => {
    makeRemote('large.bin', 64 * MIB);
    writeLocal('large.bin', 'old local content', new Date('2019-01-01T00:00:00Z'));
    // Only this download runs: the cancel must not race the start of an upload.
    const syncing = createService({ ignore: ['.vscode', 'index.html', 'sub'] });
    const known = new Set(fs.readdirSync(local));
    const cancelling = cancelOnceWriting(syncing, known);

    await sync2Remote(ctx('', syncing), { bothDiretions: true }).catch(error =>
      logs.push(`cancelled sync: ${error.message}`)
    );

    expect(await cancelling).toBe(true);
    expect(localRead('large.bin')).toBe('old local content');
    expect(fs.readdirSync(local).sort()).toEqual([...known].sort());
    await sync2Remote(ctx('', syncing), { bothDiretions: true });
    expect(localSha256('large.bin')).toBe(remoteSha256('large.bin'));
  });

  // Fails when `running` does not end in time, instead of waiting for the
  // timeout of the test.
  async function ends(running: Promise<unknown>, ms = 20000) {
    let timer;
    const late = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`The command did not end within ${ms} ms`)), ms); // DevSkim: ignore DS172411
    });
    try {
      await Promise.race([running.catch(() => undefined), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  // The errors of the transfers of `fileService`, or `null` for a success.
  function transferErrors(fileService: FileService) {
    const errors: (Error | null)[] = [];
    fileService.afterTransfer(error => errors.push(error));
    return errors;
  }

  const isCancellation = (error: any) => error && error.code === ERROR_MSG_STREAM_INTERRUPT;

  // Cancels the transfers of `fileService` when `fileSystem` starts its next
  // write, before it reads the source.
  function cancelAtNextPut(fileSystem: any, fileService: FileService) {
    const put = fileSystem.put;
    fileSystem.put = function (...args) {
      fileSystem.put = put;
      fileService.cancelTransferTasks();
      return put.apply(this, args);
    };
  }

  test('an upload cancelled as it starts to write ends, and the next upload is whole', async () => {
    // Over FTP, the writer is the first to change the remote file.
    makeRemote('index.html', 'remote content');
    const before = remoteSha256('index.html');
    writeLocal('next.bin', crypto.randomBytes(MIB));
    const errors = transferErrors(service);
    cancelAtNextPut(await service.getRemoteFileSystem(service.getConfig()), service);

    await ends(upload(ctx('index.html')));

    expect(errors).toHaveLength(1);
    expect(isCancellation(errors[0])).toBe(true);
    if (server.config.protocol === 'ftp') {
      expect(remoteSha256('index.html')).toBe(before);
    }
    await upload(ctx('next.bin'));
    expect(remoteSha256('next.bin')).toBe(localSha256('next.bin'));
  });

  test('a download cancelled as it starts to write ends, and the next download is whole', async () => {
    makeRemote('r.txt', 'remote');
    makeRemote('next.bin', MIB);
    const errors = transferErrors(service);
    cancelAtNextPut(service.getLocalFileSystem(), service);

    await ends(download(ctx('r.txt')));

    expect(errors).toHaveLength(1);
    expect(isCancellation(errors[0])).toBe(true);
    await download(ctx('next.bin'));
    expect(localSha256('next.bin')).toBe(remoteSha256('next.bin'));
  });

  // The error code of the server for a file that does not exist.
  const GONE_CODE = server.config.protocol === 'sftp' ? 2 : 550;

  // Removes `rel` on the server when `fileSystem` starts its next read, as a
  // file deleted after the command listed it.
  function removeAtNextGet(fileSystem: any, rel: string) {
    const get = fileSystem.get;
    fileSystem.get = function (...args) {
      fileSystem.get = get;
      sh(`rm -f ${remote(rel)}`);
      return get.apply(this, args);
    };
  }

  test('a download whose remote file is gone ends with its error, and the next download is whole', async () => {
    makeRemote('gone.txt', 'remote');
    makeRemote('next.bin', MIB);
    const errors = transferErrors(service);
    removeAtNextGet(await service.getRemoteFileSystem(service.getConfig()), 'gone.txt');

    await ends(download(ctx('gone.txt')));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeTruthy();
    expect(isCancellation(errors[0])).toBeFalsy();
    await download(ctx('next.bin'));
    expect(localSha256('next.bin')).toBe(remoteSha256('next.bin'));
  });

  test('a sync whose remote file is gone fails with its error, and the next download is whole', async () => {
    writeLocal('gone.txt', 'local old', new Date('2019-01-01T00:00:00Z'));
    makeRemote('gone.txt', 'remote new');
    makeRemote('other.txt', 'remote other');
    makeRemote('next.bin', MIB);
    const syncing = createService({ ignore: ['.vscode', 'index.html', 'sub', 'next.bin'] });
    const errors = transferErrors(syncing);
    removeAtNextGet(await syncing.getRemoteFileSystem(syncing.getConfig()), 'gone.txt');

    const running = sync2Local(ctx('', syncing));
    await ends(running);

    await expect(running).rejects.toThrow(TransferIncompleteError);
    await expect(running).rejects.toThrow('1 of 2 file(s) not transferred');
    expect(errors.filter(Boolean)).toEqual([expect.objectContaining({ code: GONE_CODE })]);
    expect(localRead('other.txt')).toBe('remote other');
    // The local file is opened only once the remote one is.
    expect(localRead('gone.txt')).toBe('local old');
    await download(ctx('next.bin'));
    expect(localSha256('next.bin')).toBe(remoteSha256('next.bin'));
  });

  // Runs `action` when `fileSystem` starts its next read, before it opens the
  // file: a file deleted after the command listed it, a cancellation or the
  // end of the service.
  function beforeNextGet(fileSystem: any, action: () => void) {
    const get = fileSystem.get;
    fileSystem.get = function (...args) {
      fileSystem.get = get;
      action();
      return get.apply(this, args);
    };
  }

  // Each test changes only its own files: an existing target must keep its
  // content when the source cannot be opened.
  test.each([
    ['', {}],
    [' with filePerm', { filePerm: 644 }],
    [' with useTempFile', { useTempFile: true }],
  ] as [string, any][])(
    'an upload%s whose local file is gone fails, and leaves the remote file as it is',
    async (_, extra) => {
      makeRemote('index.html', 'remote content');
      const uploading = createService(extra);
      const errors = transferErrors(uploading);
      beforeNextGet(uploading.getLocalFileSystem(), () => fs.rmSync(localPath('index.html')));

      const running = upload(ctx('index.html', uploading));
      await ends(running);

      await expect(running).rejects.toThrow(TransferIncompleteError);
      expect(errors).toEqual([expect.objectContaining({ code: 'ENOENT' })]);
      expect(remoteRead('index.html')).toBe('remote content');
      expect(remoteExists('index.html.new')).toBe(false);
    }
  );

  test('a download whose remote file is gone fails, and leaves the local file as it is', async () => {
    writeLocal('r.txt', 'local old');
    makeRemote('r.txt', 'remote new');
    const errors = transferErrors(service);
    removeAtNextGet(await service.getRemoteFileSystem(service.getConfig()), 'r.txt');

    const running = download(ctx('r.txt'));
    await ends(running);

    await expect(running).rejects.toThrow(TransferIncompleteError);
    expect(errors).toEqual([expect.objectContaining({ code: GONE_CODE })]);
    expect(localRead('r.txt')).toBe('local old');
  });

  test('a sync to the remote whose local file is gone fails, and uploads the other file', async () => {
    makeRemote('index.html', 'remote old');
    writeLocal('index.html', 'local new', new Date('2024-01-01T00:00:00Z'));
    writeLocal('other.txt', 'local other');
    const syncing = createService({ ignore: ['.vscode', 'sub'] });
    const errors = transferErrors(syncing);
    beforeNextGet(syncing.getLocalFileSystem(), () => fs.rmSync(localPath('index.html')));

    const running = sync2Remote(ctx('', syncing));
    await ends(running);

    await expect(running).rejects.toThrow(TransferIncompleteError);
    await expect(running).rejects.toThrow('1 of 2 file(s) not transferred');
    expect(errors.filter(Boolean)).toEqual([expect.objectContaining({ code: 'ENOENT' })]);
    expect(remoteRead('index.html')).toBe('remote old');
    expect(remoteRead('other.txt')).toBe('local other');
  });

  test('a sync to the remote whose local file is gone leaves the remote file, and deletes nothing', async () => {
    makeRemote('index.html', 'remote old');
    makeRemote('only-remote.txt', 'o');
    writeLocal('index.html', 'local new', new Date('2024-01-01T00:00:00Z'));
    const syncing = createService({ ignore: ['.vscode', 'sub'], syncOption: { delete: true } });
    const errors = transferErrors(syncing);
    beforeNextGet(syncing.getLocalFileSystem(), () => fs.rmSync(localPath('index.html')));

    await ends(sync2Remote(ctx('', syncing)));

    expect(errors).toEqual([expect.objectContaining({ code: 'ENOENT' })]);
    expect(remoteRead('index.html')).toBe('remote old');
    // The failed copy stops the planned deletion.
    expect(remoteExists('only-remote.txt')).toBe(true);
  });

  // The names of the files that the library client of `remoteFs` is asked to
  // write or read from now on: the next transfer goes through the same client.
  function requestsOf(remoteFs: any, direction: 'upload' | 'download') {
    const client = remoteFs.getClient().getFsClient();
    const ftp = server.config.protocol === 'ftp';
    const method = direction === 'upload' ? (ftp ? 'put' : 'open') : ftp ? 'get' : 'createReadStream';
    const names: string[] = [];
    const original = client[method];
    client[method] = function (...args) {
      args.filter(arg => typeof arg === 'string').forEach(arg => names.push(path.posix.basename(arg)));
      return original.apply(this, args);
    };
    return () => {
      delete client[method];
      return names;
    };
  }

  test('an upload cancelled as its local file opens leaves the remote file, and the next upload is whole', async () => {
    makeRemote('index.html', 'remote content');
    writeLocal('next.bin', crypto.randomBytes(MIB));
    const remoteFs = await service.getRemoteFileSystem(service.getConfig());
    const errors = transferErrors(service);
    beforeNextGet(service.getLocalFileSystem(), () => service.cancelTransferTasks());

    const running = upload(ctx('index.html'));
    await ends(running);

    await expect(running).rejects.toThrow(TransferIncompleteError);
    expect(errors).toHaveLength(1);
    expect(isCancellation(errors[0])).toBe(true);
    expect(remoteRead('index.html')).toBe('remote content');
    const requests = requestsOf(remoteFs, 'upload');
    await ends(upload(ctx('next.bin')));
    expect(remoteSha256('next.bin')).toBe(localSha256('next.bin'));
    expect(requests()).toContain('next.bin');
  });

  test('a download cancelled as its remote file opens leaves the local file, and the next download is whole', async () => {
    writeLocal('large.bin', 'local old');
    // Large enough to fill the buffers of an FTP download that nobody reads.
    makeRemote('large.bin', 8 * MIB);
    makeRemote('next.bin', MIB);
    const remoteFs = await service.getRemoteFileSystem(service.getConfig());
    const errors = transferErrors(service);
    beforeNextGet(remoteFs, () => service.cancelTransferTasks());

    const running = download(ctx('large.bin'));
    await ends(running);

    await expect(running).rejects.toThrow(TransferIncompleteError);
    expect(errors).toHaveLength(1);
    expect(isCancellation(errors[0])).toBe(true);
    expect(localRead('large.bin')).toBe('local old');
    const requests = requestsOf(remoteFs, 'download');
    await ends(download(ctx('next.bin')));
    expect(localSha256('next.bin')).toBe(remoteSha256('next.bin'));
    expect(requests()).toContain('next.bin');
  });

  // Another service keeps the connection open: only the service of the
  // transfer ends.
  test.each([
    ['an upload', 'local'],
    ['a download', 'remote'],
  ])('%s whose service ends as its source opens leaves its target', async (_, sourceSide) => {
    writeLocal('f.txt', 'local content');
    makeRemote('f.txt', 'remote content');
    const keeper = createService();
    const kept = await keeper.getRemoteFileSystem(keeper.getConfig());
    const ending = createService();
    const remoteFs = await ending.getRemoteFileSystem(ending.getConfig());
    expect(remoteFs).toBe(kept);
    const sourceFs = sourceSide === 'local' ? ending.getLocalFileSystem() : remoteFs;
    beforeNextGet(sourceFs, () => ending.dispose());

    const running = (sourceSide === 'local' ? upload : download)(ctx('f.txt', ending));
    await ends(running);

    await expect(running).rejects.toThrow(/not active/i);
    expect(remoteRead('f.txt')).toBe('remote content');
    expect(localRead('f.txt')).toBe('local content');
  });

  // The source fails once PASV is sent, before its answer: the abort then waits
  // at the head of the queue, and the library ends the upload without sending
  // STOR and without an error.
  (name === 'ftp' ? describe.each : describe.skip.each)([
    ['', {}],
    [' with useTempFile', { useTempFile: true }],
  ] as [string, any][])('an upload%s whose local file fails while the data connection opens', (_, extra) => {
    test('fails with the error of the file, and leaves the remote file as it is', async () => {
      makeRemote('index.html', 'remote content');
      writeLocal('next.bin', crypto.randomBytes(MIB));
      const uploading = createService(extra);
      const remoteFs: any = await uploading.getRemoteFileSystem(uploading.getConfig());
      const client = remoteFs.ftp;
      const errors = transferErrors(uploading);
      const injected = new Error('injected read failure');
      // The order in which the commands are submitted to the client.
      const submitted: string[] = [];
      client._send = function (cmd, ...rest) {
        if (cmd !== undefined) {
          submitted.push(cmd);
        }
        return Object.getPrototypeOf(client)._send.call(this, cmd, ...rest);
      };
      // The library asks for the data connection of the upload at once.
      client.put = function (source, ...putArgs) {
        delete client.put;
        client._pasv = function (...pasvArgs) {
          delete client._pasv;
          const sending = Object.getPrototypeOf(client)._pasv.apply(this, pasvArgs);
          source.destroy(injected);
          return sending;
        };
        return Object.getPrototypeOf(client).put.call(this, source, ...putArgs);
      };

      try {
        const running = upload(ctx('index.html', uploading));
        await ends(running);

        await expect(running).rejects.toThrow(TransferIncompleteError);
        expect(errors).toEqual([injected]);
        expect(submitted).toContain('PASV');
        expect(submitted.filter(cmd => cmd.startsWith('STOR'))).toEqual([]);
        expect(remoteRead('index.html')).toBe('remote content');
        expect(remoteExists('index.html.new')).toBe(false);
      } finally {
        delete client._send;
        delete client._pasv;
        delete client.put;
      }
      expect(await uploading.getRemoteFileSystem(uploading.getConfig())).toBe(remoteFs);
      await ends(upload(ctx('next.bin', uploading)));
      expect(remoteSha256('next.bin')).toBe(localSha256('next.bin'));
    });
  });

  // An SFTP upload keeps the mode of the file that it replaces.
  (name === 'sftp' ? test.each : test.skip.each)([
    ['', {}],
    [' with useTempFile', { useTempFile: true }],
  ] as [string, any][])('an upload%s over a file of mode 0640 keeps its mode, and takes the local date', async (_, extra) => {
    const date = new Date('2024-01-01T00:00:00Z');
    makeRemote('index.html', 'remote content');
    sh(`chmod 640 ${remote('index.html')}`);
    writeLocal('index.html', 'local new', date);
    const uploading = createService(extra);

    const running = upload(ctx('index.html', uploading));
    await ends(running);

    await expect(running).resolves.toBeUndefined();
    expect(remoteRead('index.html')).toBe('local new');
    expect(sh(`stat -c '%a %Y' ${remote('index.html')}`).trim()).toBe(`640 ${date.getTime() / 1000}`);
    expect(remoteExists('index.html.new')).toBe(false);
  });

  test('a failed download leaves the connection usable', async () => {
    makeRemote('next.bin', 1 * MIB);
    // The local target of this file is a folder: it cannot be opened.
    makeRemote('blocked.bin', 1 * MIB);
    fs.mkdirSync(localPath('blocked.bin'));
    fs.writeFileSync(localPath('blocked.bin/keep.txt'), 'keep');
    const errors: string[] = [];
    service.afterTransfer(error => error && errors.push(error.message));

    await expect(download(ctx('missing.txt'))).rejects.toThrow();
    await expect(download(ctx('blocked.bin'))).rejects.toThrow(TransferIncompleteError);
    expect(errors).toEqual([expect.stringMatching(/EISDIR/)]);
    expect(localRead('blocked.bin/keep.txt')).toBe('keep');

    await download(ctx('next.bin'));
    expect(localSha256('next.bin')).toBe(remoteSha256('next.bin'));
  });

  test('an upload whose remote target cannot be written fails, and the connection uploads the next file', async () => {
    sh(`mkdir -p ${remote('index.html')} && printf keep > ${remote('index.html/keep')}`);
    writeLocal('next.bin', crypto.randomBytes(MIB));
    const remoteFs = await service.getRemoteFileSystem(service.getConfig());
    const errors = transferErrors(service);

    const failing = upload(ctx('index.html'));
    await expect(failing).rejects.toThrow(TransferIncompleteError);
    await expect(failing).rejects.toThrow('1 of 1 file(s) not transferred');

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    expect(remoteRead('index.html/keep')).toBe('keep');
    expect(await service.getRemoteFileSystem(service.getConfig())).toBe(remoteFs);
    await upload(ctx('next.bin'));
    expect(remoteSha256('next.bin')).toBe(localSha256('next.bin'));
  });

  test('a download whose local target cannot be written fails, and the connection downloads the next file', async () => {
    makeRemote('blocked.bin', MIB);
    makeRemote('next.bin', MIB);
    fs.mkdirSync(localPath('blocked.bin'));
    const remoteFs = await service.getRemoteFileSystem(service.getConfig());
    const errors = transferErrors(service);

    const failing = download(ctx('blocked.bin'));
    await expect(failing).rejects.toThrow(TransferIncompleteError);
    await expect(failing).rejects.toThrow('1 of 1 file(s) not transferred');

    expect(errors).toEqual([expect.objectContaining({ message: expect.stringMatching(/EISDIR/) })]);
    expect(await service.getRemoteFileSystem(service.getConfig())).toBe(remoteFs);
    await download(ctx('next.bin'));
    expect(localSha256('next.bin')).toBe(remoteSha256('next.bin'));
  });

  test('cancelling a sync with delete runs no deletion', async () => {
    for (let i = 0; i < 40; i++) {
      writeLocal(`many/f${i}.txt`, `content ${i}`);
    }
    makeRemote('only-remote.txt', 'o');
    const syncing = createService({ syncOption: { delete: true }, concurrency: 1, ignore: ['.vscode'] });
    let isCancelled = false;
    syncing.afterTransfer(() => {
      if (!isCancelled) {
        isCancelled = true;
        syncing.cancelTransferTasks();
      }
    });

    await sync2Remote(ctx('', syncing)).catch(error => logs.push(`cancelled sync: ${error.message}`));

    expect(isCancelled).toBe(true);
    expect(remoteExists('only-remote.txt')).toBe(true);
    expect(Number(sh(`ls ${remote('many')} 2>/dev/null | wc -l`).trim())).toBeLessThan(40);
  });

  test('ending the service during a sync fails it, without deletion', async () => {
    for (let i = 0; i < 40; i++) {
      writeLocal(`many/f${i}.txt`, `content ${i}`);
    }
    makeRemote('only-remote.txt', 'o');
    const syncing = createService({ syncOption: { delete: true }, concurrency: 1, ignore: ['.vscode'] });
    let isEnded = false;
    syncing.afterTransfer(() => {
      if (!isEnded) {
        isEnded = true;
        syncing.dispose();
      }
    });

    await expect(sync2Remote(ctx('', syncing))).rejects.toThrow(/not active|connection was closed/i);
    expect(remoteExists('only-remote.txt')).toBe(true);
  });

  test('a listed name that is not a file name stops the folder download', async () => {
    makeRemote('d/a\\b.txt', 'x');
    makeRemote('d/ok.txt', 'ok');
    await expect(download(ctx('d'))).rejects.toThrow(/not a file name/);
    expect(localExists('d/ok.txt')).toBe(false);
    expect(fs.readdirSync(local).filter(entry => entry.includes('\\'))).toEqual([]);
  });

  test('on Windows, a name that Windows would change stops the download', async () => {
    makeRemote('w/trailing.', 'x');
    makeRemote('w/ok.txt', 'ok');
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await expect(download(ctx('w'))).rejects.toThrow(/cannot be written on Windows/);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
    expect(localExists('w/ok.txt')).toBe(false);
  });

  test('the log never shows the password', async () => {
    await upload(ctx('index.html'));
    const all = logs.join('\n');
    expect(all).not.toContain(PASSWORD);
    if (name === 'ftp') {
      expect(all).toMatch(/> PASS \*{6}/);
    }
  });
});
