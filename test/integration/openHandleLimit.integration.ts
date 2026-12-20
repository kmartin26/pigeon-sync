// Runs `limitOpenFilesOnRemote` against the disposable SFTP server of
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

jest.mock('../../src/logger', () => {
  const ignore = () => undefined;
  return {
    __esModule: true,
    default: { trace: ignore, debug: ignore, info: ignore, warn: ignore, error: ignore, log: ignore },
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

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { FileService } from '../../src/core';
import { InactiveServiceError } from '../../src/core/fileService';
import { TransferIncompleteError } from '../../src/helper';
import { releaseRemoteFs } from '../../src/core/remoteFs';
import { createCorePorts } from '../../src/modules/corePorts';
import localFs from '../../src/core/localFs';
import upath from '../../src/core/upath';
import * as openHandleLimit from '../../src/core/remote-client/openHandleLimit';
import { uploadFile, upload, download, sync2Remote } from '../../src/fileHandlers/transfer';

const { PASSWORD, SERVERS, inServer } = require('./servers');
// The SFTP channel of ssh2: its requests are counted below the limit.
const { SFTP } = require('ssh2/lib/protocol/SFTP.js');

const server = SERVERS.sftp;
const LIMIT = 127;
const sh = (command: string) => inServer('sftp', command);
const remote = (rel: string) => `'${server.remoteDir}/${rel}'`;
const remoteRead = (rel: string) => sh(`cat ${remote(rel)}`);
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function readAll(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

async function until(test: () => boolean, ms = 20000) {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out');
    }
    await delay(10);
  }
}

// Settles within `ms`, or tells that it did not.
function within<T>(promise: Promise<T>, ms = 10000): Promise<'resolved' | 'rejected' | 'timeout'> {
  return Promise.race([
    promise.then(
      () => 'resolved' as const,
      () => 'rejected' as const
    ),
    delay(ms).then(() => 'timeout' as const),
  ]);
}

// What the channels of ssh2 are asked, as the server sees it: the openings that
// are sent and not answered yet, and the handles that are granted and not
// closed yet.
interface Requests {
  opens: Array<{ path: string; flags: string }>;
  opendirs: number;
  inFlight: number;
  granted: number;
  peak: number;
  peakGranted: number;
  afterEnd: number;
}

const originals = {
  open: SFTP.prototype.open,
  opendir: SFTP.prototype.opendir,
  close: SFTP.prototype.close,
};

function spyOnRequests(): Requests {
  const requests: Requests = {
    opens: [],
    opendirs: 0,
    inFlight: 0,
    granted: 0,
    peak: 0,
    peakGranted: 0,
    afterEnd: 0,
  };
  const handles = new WeakMap<object, Set<string>>();
  const grantedOf = (sftp: object) => {
    if (!handles.has(sftp)) {
      handles.set(sftp, new Set());
    }
    return handles.get(sftp)!;
  };
  const update = () => {
    requests.peak = Math.max(requests.peak, requests.inFlight + requests.granted);
    requests.peakGranted = Math.max(requests.peakGranted, requests.granted);
  };
  const isEnded = (sftp: any) =>
    sftp.incoming.state !== 'open' || sftp.outgoing.state !== 'open' || sftp.readable === false;

  const opening = (name: 'open' | 'opendir') =>
    function (this: any, ...args: any[]) {
      if (isEnded(this)) {
        requests.afterEnd += 1;
      }
      if (name === 'open') {
        requests.opens.push({ path: args[0], flags: args[1] });
      } else {
        requests.opendirs += 1;
      }
      const cb = args.pop();
      requests.inFlight += 1;
      update();
      return originals[name].call(this, ...args, (err, handle, ...rest) => {
        requests.inFlight -= 1;
        if (!err && Buffer.isBuffer(handle)) {
          grantedOf(this).add(handle.toString('hex'));
          requests.granted += 1;
          update();
        }
        cb(err, handle, ...rest);
      });
    };

  SFTP.prototype.open = opening('open');
  SFTP.prototype.opendir = opening('opendir');
  SFTP.prototype.close = function (this: any, handle: Buffer, cb) {
    if (isEnded(this)) {
      requests.afterEnd += 1;
    }
    return originals.close.call(this, handle, (...args) => {
      if (grantedOf(this).delete(handle.toString('hex'))) {
        requests.granted -= 1;
      }
      cb(...args);
    });
  };
  return requests;
}

let root: string;
let local: string;
const services: FileService[] = [];

const localPath = (rel: string) => path.join(local, rel);

function writeLocal(rel: string, content: string) {
  fs.mkdirSync(path.dirname(localPath(rel)), { recursive: true });
  fs.writeFileSync(localPath(rel), content);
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
    ignore: ['.vscode'],
    ...server.config,
    ...extra,
  } as any, createCorePorts());
  services.push(created);
  return created;
}

function ctx(rel: string, fileService: FileService): any {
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

async function remoteFsOf(fileService: FileService): Promise<any> {
  return fileService.getRemoteFileSystem(fileService.getConfig());
}

const remotePath = (rel: string) => upath.join(server.config.remotePath, rel);

// Files 0 to count - 1 of `dir`, each with its own content.
function makeRemoteFiles(dir: string, count: number, mode = '644') {
  sh(
    `mkdir -p ${remote(dir)} && cd ${remote(dir)} && ` +
      `for i in $(seq 0 ${count - 1}); do printf "remote $i" > f$i.txt; done && chmod ${mode} f*.txt`
  );
}

let requests: Requests;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-sync-limit-'));
  // An empty SSH config: the suite never reads the one of the user.
  fs.writeFileSync(path.join(root, 'ssh_config'), '');
});

afterAll(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  const deadline = Date.now() + 10000;
  while (process.getActiveResourcesInfo().includes('TCPSocketWrap') && Date.now() < deadline) {
    await delay(100);
  }
});

beforeEach(() => {
  local = path.join(root, 'local');
  fs.rmSync(local, { recursive: true, force: true });
  fs.mkdirSync(local, { recursive: true });
  sh(`rm -rf '${server.remoteDir}' && mkdir -p '${server.remoteDir}'`);
  // Installed before each connection: the limit keeps the methods it finds.
  requests = spyOnRequests();
});

afterEach(() => {
  services.splice(0).forEach(created => {
    created.dispose();
    releaseRemoteFs(created);
  });
  Object.assign(SFTP.prototype, originals);
  jest.restoreAllMocks();
});

describe('sftp server with limitOpenFilesOnRemote', () => {
  test.each([
    ['true', true],
    ['127', LIMIT],
  ])('connects, lists, uploads and downloads with %s', async (_, value) => {
    const service = createService({ limitOpenFilesOnRemote: value });
    writeLocal('up/a.txt', 'local a');
    writeLocal('up/b.txt', 'local b');
    sh(`mkdir -p ${remote('down')} && printf 'remote r' > ${remote('down/r.txt')}`);

    await upload(ctx('up', service));
    expect(remoteRead('up/a.txt')).toBe('local a');
    expect(remoteRead('up/b.txt')).toBe('local b');

    const listed = await (await remoteFsOf(service)).list(remotePath('down'));
    expect(listed.map(entry => entry.name)).toEqual(['r.txt']);

    await download(ctx('down', service));
    expect(fs.readFileSync(localPath('down/r.txt'), 'utf8')).toBe('remote r');
    await until(() => requests.granted === 0 && requests.inFlight === 0);
  });

  // Opens the files, and lets them wait until `barrier` tells to read them.
  async function getAll(fsys: any, count: number) {
    const gets = Array.from({ length: count }, (_, i) => fsys.get(remotePath(`many/f${i}.txt`)));
    gets.forEach(get => get.catch(() => undefined));
    return gets;
  }

  test('keeps the handles below the limit, and opens the next files once others are closed', async () => {
    makeRemoteFiles('many', 200);
    const service = createService({ limitOpenFilesOnRemote: LIMIT });
    const fsys = await remoteFsOf(service);

    const gets = await getAll(fsys, 200);
    await until(() => requests.granted === LIMIT);
    await delay(500);

    expect(requests.opens).toHaveLength(LIMIT);
    expect(requests.peak).toBe(LIMIT);
    expect(requests.peakGranted).toBe(LIMIT);

    // Each stream is read as it comes: its end closes its handle.
    const contents = await Promise.all(gets.map(get => get.then(readAll)));
    contents.forEach((content, i) => expect(content.toString()).toBe(`remote ${i}`));
    expect(requests.opens).toHaveLength(200);
    expect(requests.peak).toBe(LIMIT);
    await until(() => requests.granted === 0 && requests.inFlight === 0);
  });

  test('opens all the files at once without the option', async () => {
    makeRemoteFiles('many', 200);
    const service = createService();
    const fsys = await remoteFsOf(service);

    const gets = await getAll(fsys, 200);
    await until(() => requests.granted === 200);

    expect(requests.peak).toBe(200);
    await Promise.all(gets.map(get => get.then(readAll)));
  });

  test('gives back the place of the files that cannot be opened', async () => {
    makeRemoteFiles('many', 200);
    const service = createService({ limitOpenFilesOnRemote: LIMIT });
    const fsys = await remoteFsOf(service);

    const missing = Array.from({ length: 150 }, (_, i) => fsys.get(remotePath(`missing/f${i}.txt`)));
    const failures = await Promise.allSettled(missing);
    expect(failures.every(result => result.status === 'rejected')).toBe(true);

    const gets = await getAll(fsys, 200);
    const contents = await Promise.all(gets.map(get => get.then(readAll)));
    contents.forEach((content, i) => expect(content.toString()).toBe(`remote ${i}`));
    expect(requests.peak).toBe(LIMIT);
  });

  test('fails the waiting openings and the closes when the server ends the session', async () => {
    makeRemoteFiles('many', 200);
    const service = createService({ limitOpenFilesOnRemote: LIMIT });
    const fsys = await remoteFsOf(service);

    const gets = Array.from({ length: 200 }, (_, i) =>
      fsys.get(remotePath(`many/f${i}.txt`), { autoClose: false })
    );
    gets.forEach(get => get.catch(() => undefined));
    await until(() => requests.granted === LIMIT);
    // The streams that got their handle are read to their end, and keep it.
    const held = await Promise.all(gets.slice(0, LIMIT));
    await Promise.all(held.map(readAll));
    await delay(500);
    expect(requests.opens).toHaveLength(LIMIT);

    // The session of the test account ends on the server.
    execFileSync('docker', ['exec', server.container, 'pkill', '-KILL', '-u', 'tester']);

    const waiting = await Promise.all(gets.slice(LIMIT).map(get => within(get)));
    expect(waiting).toEqual(Array(200 - LIMIT).fill('rejected'));
    const closes = await Promise.all(
      held.map((stream: any) => within(fsys.close({ handle: stream.handle, path: stream.path })))
    );
    expect(closes).toEqual(Array(LIMIT).fill('rejected'));
    expect(requests.afterEnd).toBe(0);
    expect(requests.opens).toHaveLength(LIMIT);

    // A new connection works.
    await until(() => (fsys as any).isClosed);
    const next = await remoteFsOf(service);
    expect(next).not.toBe(fsys);
    expect((await next.list(remotePath('many'))).length).toBe(200);
  });

  // Holds all the handles of the shared connection through `holder`.
  async function holdAll(holder: FileService) {
    const fsys = await remoteFsOf(holder);
    makeRemoteFiles('held', LIMIT);
    const handles = await Promise.all(
      Array.from({ length: LIMIT }, (_, i) => fsys.open(remotePath(`held/f${i}.txt`), 'r'))
    );
    expect(requests.granted).toBe(LIMIT);
    return { fsys, handles };
  }

  function writeOpens() {
    return requests.opens.filter(open => open.flags !== 'r');
  }

  // The error of `promise` within `ms`.
  async function failureOf(promise: Promise<unknown>, ms = 10000) {
    const outcome = await Promise.race([
      promise.then(
        () => 'resolved',
        error => ({ error })
      ),
      delay(ms).then(() => 'timeout'),
    ]);
    return typeof outcome === 'string' ? outcome : outcome.error;
  }

  test.each([
    ['cancelled', (service: FileService) => service.cancelTransferTasks(), TransferIncompleteError],
    ['ended with its service', (service: FileService) => service.dispose(), InactiveServiceError],
  ])('an upload that waits for a handle and is %s ends, and writes nothing', async (_, end, failure) => {
    sh(`printf 'remote index' > ${remote('index.html')}`);
    writeLocal('index.html', 'local index');
    const holder = createService({ limitOpenFilesOnRemote: LIMIT });
    const service = createService({ limitOpenFilesOnRemote: LIMIT });
    const { fsys, handles } = await holdAll(holder);
    expect(await remoteFsOf(service)).toBe(fsys);
    const guarded = jest.spyOn(openHandleLimit, 'openGuarded');

    const uploading = uploadFile(ctx('index.html', service));
    uploading.catch(() => undefined);
    await until(() => guarded.mock.calls.some(([, args]) => args[1] === 'w'));
    await delay(200);
    end(service);

    // It ends while all the handles are held.
    expect(await failureOf(uploading)).toBeInstanceOf(failure);
    expect(requests.granted).toBe(LIMIT);

    await fsys.close(handles[0]);
    await delay(500);
    expect(writeOpens()).toEqual([]);
    expect(remoteRead('index.html')).toBe('remote index');
  });

  test('a sync whose write waits for a handle ends with its service, and writes nothing', async () => {
    sh(`printf 'remote index' > ${remote('index.html')} && touch -t 202001010000 ${remote('index.html')}`);
    writeLocal('index.html', 'local index');
    const holder = createService({ limitOpenFilesOnRemote: LIMIT });
    const service = createService({ limitOpenFilesOnRemote: LIMIT });
    // The local file of the task opens once the handles are all held.
    let readLocal: () => void = () => undefined;
    const readingLocal = new Promise<void>(resolve => (readLocal = resolve));
    const localGet = localFs.get.bind(localFs);
    const gets = jest.spyOn(localFs, 'get').mockImplementation(async (...args) => {
      await readingLocal;
      return localGet(...args);
    });
    const guarded = jest.spyOn(openHandleLimit, 'openGuarded');

    const syncing = sync2Remote(ctx('', service));
    syncing.catch(() => undefined);
    // The comparison is over: the task reads its local file.
    await until(() => gets.mock.calls.length > 0);
    const { fsys, handles } = await holdAll(holder);
    readLocal();
    await until(() => guarded.mock.calls.some(([, args]) => args[1] === 'w'));
    await delay(200);
    expect(writeOpens()).toEqual([]);

    service.dispose();
    expect(await failureOf(syncing)).toBeInstanceOf(InactiveServiceError);
    expect(requests.granted).toBe(LIMIT);

    await fsys.close(handles[0]);
    await delay(500);
    expect(writeOpens()).toEqual([]);
    expect(remoteRead('index.html')).toBe('remote index');
  });

  test('uploads through temporary files and keeps the modes, with more transfers than handles', async () => {
    makeRemoteFiles('many', 200, '640');
    for (let i = 0; i < 200; i++) {
      writeLocal(`many/f${i}.txt`, `local ${i}`);
    }
    const service = createService({
      limitOpenFilesOnRemote: LIMIT,
      concurrency: 200,
      useTempFile: true,
    });

    expect(await within(upload(ctx('many', service)), 60000)).toBe('resolved');

    const modes = sh(`stat -c '%a' ${remote('many')}/f*.txt | sort -u`).trim();
    expect(modes).toBe('640');
    const contents = sh(
      `cd ${remote('many')} && for i in $(seq 0 199); do printf '%s=' $i; cat f$i.txt; echo; done`
    );
    expect(contents).toBe(Array.from({ length: 200 }, (_, i) => `${i}=local ${i}\n`).join(''));
    expect(Number(sh(`ls ${remote('many')} | grep -c '\\.new$' || true`).trim())).toBe(0);
    expect(requests.peak).toBe(LIMIT);
  });
});
