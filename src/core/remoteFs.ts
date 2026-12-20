import { createHmac, randomBytes } from 'crypto';
import upath from './upath';
import { ConnectOption } from './remote-client/remoteClient';
import {
  FileSystem,
  RemoteFileSystem,
  SFTPFileSystem,
  FTPFileSystem,
} from './fs';
import localFs from './localFs';
import { maskFtpCommand } from '../helper/mask';
import { HostKeyVerifier, ServicePorts } from './ports';

// The identity of a connection is a keyed digest: the options contain secrets,
// so neither their values nor a digest that could be checked against a guess may
// stay in the keys of the cache.
const identityKey = randomBytes(32);

// Objects whose content cannot be read are only identical to themselves.
const opaqueIds = new WeakMap<object, number>();
let lastOpaqueId = 0;

// Unambiguous text form of an option: it keeps the type and the boundaries of
// each value, the content of nested objects and the order of lists (e.g. hops).
// The order of the keys of an object is not significant.
function serialize(value: any): string {
  if (Array.isArray(value)) {
    return `[${value.map(serialize).join(',')}]`;
  }

  if (Object.prototype.toString.call(value) === '[object Object]') {
    const entries = Object.keys(value)
      .filter(key => value[key] !== undefined)
      .sort()
      .map(key => `${JSON.stringify(key)}:${serialize(value[key])}`);
    return `{${entries.join(',')}}`;
  }

  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    let opaqueId = opaqueIds.get(value);
    if (opaqueId === undefined) {
      opaqueId = ++lastOpaqueId;
      opaqueIds.set(value, opaqueId);
    }
    return `opaque ${opaqueId}`;
  }

  return `${typeof value} ${JSON.stringify(String(value))}`;
}

// Two options share a connection only when they have the same identity, so it
// must cover every option that selects a server or an account, in each hop too.
export function getConnectionIdentity(option): string {
  return createHmac('sha256', identityKey)
    .update(serialize(option))
    .digest('hex');
}

interface Acquisition {
  promise: Promise<RemoteFileSystem>;
  cancel(error: Error): void;
}

// One attempt to connect and, once open, its connection. It owns its file
// system and is never opened again after it is closed: a late event of an
// attempt cannot reach the one that replaced it in the cache.
class RemoteConnection {
  private isOpen: boolean = false;

  private isClosed: boolean = false;

  private opening: Promise<RemoteFileSystem>;

  private fs: RemoteFileSystem;

  private connectOption: ConnectOption;

  // One entry per owner, whatever the number of its requests.
  private acquisitions: Map<object, Acquisition> = new Map();

  constructor(
    private identity: string,
    option: ConnectOption & {
      protocol: string;
      remoteTimeOffsetInHours: number;
    },
    private ports: ServicePorts,
    private hostKeyVerifier?: HostKeyVerifier
  ) {
    const { logger } = ports;
    const connectOption = Object.assign({}, option);
    let FsConstructor: typeof SFTPFileSystem | typeof FTPFileSystem;
    if (option.protocol === 'sftp') {
      connectOption.debug = function debug(str) {
        const log = str.match(/^DEBUG(?:\[SFTP\])?: (.*?): (.*?)$/);

        if (log) {
          if (log[1] === 'Parser') return;
          logger.debug(`${log[1]}: ${log[2]}`);
        } else {
          logger.debug(str);
        }
      };
      FsConstructor = SFTPFileSystem;
    } else if (option.protocol === 'ftp') {
      connectOption.debug = function debug(str) {
        const log = str.match(/^\[connection\] (>|<) (.*?)(\\r\\n)?$/);

        if (!log) return;

        if (log[2].match(/200 NOOP/)) return;

        // Only the commands: a reply can come in pieces, one of which can start
        // like a command.
        logger.debug(`${log[1]} ${log[1] === '>' ? maskFtpCommand(log[2]) : log[2]}`);
      };
      FsConstructor = FTPFileSystem;
    } else {
      throw new Error(`unsupported protocol ${option.protocol}`);
    }

    this.fs = new FsConstructor(upath, {
      clientOption: connectOption,
      remoteTimeOffsetInHours: option.remoteTimeOffsetInHours,
      logger,
    });
    this.connectOption = connectOption;
    this.fs.onDisconnected(reason => {
      // An error before the connection is open makes connect() fail with it.
      if (this.isOpen || reason !== 'error') {
        this.close();
      }
    });
  }

  open() {
    if ((this.connectOption as any).protocol === 'sftp' && this.hostKeyVerifier === undefined && this.ports.hostKeys) {
      const { hostKeys } = this.ports;
      if (hostKeys.unverified) {
        hostKeys.unverified();
      }
    }
    this.ports.connectionIndicator.connecting(this.connectOption.connectTimeout);
    this.opening = this.fs
      .connect(this.connectOption, {
        askForPasswd: this.ports.secretPrompt,
        logger: this.ports.logger,
        ...(this.hostKeyVerifier ? { hostKeyVerifier: this.hostKeyVerifier } : {}),
      })
      .then(
        () => {
          if (this.isClosed) {
            throw new Error('The connection was closed');
          }

          this.ports.connectionIndicator.connected();
          this.isOpen = true;
          return this.fs;
        },
        err => {
          this.close();
          throw err;
        }
      );
  }

  acquire(owner: object): Promise<RemoteFileSystem> {
    let acquisition = this.acquisitions.get(owner);
    if (acquisition === undefined) {
      let cancel!: Acquisition['cancel'];
      const promise = new Promise<RemoteFileSystem>((resolve, reject) => {
        cancel = reject;
        this.opening.then(resolve, reject);
      });
      acquisition = { promise, cancel };
      this.acquisitions.set(owner, acquisition);
    }

    return acquisition.promise;
  }

  // The last owner closes the connection.
  release(owner: object) {
    const acquisition = this.acquisitions.get(owner);
    if (acquisition === undefined) {
      return;
    }

    this.acquisitions.delete(owner);
    acquisition.cancel(new Error('The connection was closed'));
    if (this.acquisitions.size <= 0) {
      this.close();
    }
  }

  private close() {
    if (this.isClosed) {
      return;
    }

    this.isClosed = true;
    if (connections.get(this.identity) === this) {
      connections.delete(this.identity);
    }
    this.fs.end();
  }
}

const connections = new Map<string, RemoteConnection>();

// The connection stays open until each of its owners releases it. A connection
// keeps the services of the owner that opened it.
export async function createRemoteIfNoneExist(
  option,
  owner: object,
  ports: ServicePorts
): Promise<FileSystem> {
  if (option.protocol === 'local') {
    return localFs;
  }

  // A connection opened with a verifier is not shared with a file service that
  // has none, and the reverse: a change of the setting applies to the next
  // connection.
  const hostKeyVerifier = option.protocol === 'sftp' && ports.hostKeys ? ports.hostKeys.verifier() : undefined;
  const identity = getConnectionIdentity(option) + (hostKeyVerifier ? ' verified' : '');
  let connection = connections.get(identity);
  if (connection === undefined) {
    connection = new RemoteConnection(identity, option, ports, hostKeyVerifier);
    connections.set(identity, connection);
    connection.open();
  }

  return connection.acquire(owner);
}

// Release all the connections of an owner, including the ones that are opening.
export function releaseRemoteFs(owner: object) {
  connections.forEach(connection => connection.release(owner));
}
