import { createHmac, randomBytes } from 'crypto';
import upath from './upath';
import { ConnectOption } from './remote-client/remoteClient';
import {
  RemoteFileSystem,
  SFTPFileSystem,
  FTPFileSystem,
} from './fs';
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
// attempt cannot reach the one that replaced it in its session.
export class RemoteConnection {
  private isOpen: boolean = false;

  private isClosed: boolean = false;

  private opening: Promise<RemoteFileSystem>;

  private fs: RemoteFileSystem;

  private connectOption: ConnectOption;

  // One entry per owner, whatever the number of its requests.
  private acquisitions: Map<object, Acquisition> = new Map();

  constructor(
    readonly identity: string,
    option: ConnectOption & {
      protocol: string;
      remoteTimeOffsetInHours: number;
    },
    private ports: ServicePorts,
    // Called once, when the connection is closed.
    private onClose: (connection: RemoteConnection) => void,
    private hostKeyVerifier?: HostKeyVerifier
  ) {
    const { logger } = ports;
    const connectOption = Object.assign({}, option);
    let FsConstructor: typeof SFTPFileSystem | typeof FTPFileSystem;
    if (option.protocol === 'sftp') {
      // ssh2 logs in the middle of its work, for example before it calls the
      // callback of an answer: the logger gets the line once ssh2 returns, so
      // that a logger that closes the session does not interrupt it.
      const debugLater = (message: string) => process.nextTick(() => logger.debug(message));
      connectOption.debug = function debug(str) {
        const log = str.match(/^DEBUG(?:\[SFTP\])?: (.*?): (.*?)$/);

        if (log) {
          if (log[1] === 'Parser') return;
          debugLater(`${log[1]}: ${log[2]}`);
        } else {
          debugLater(str);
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

  // Every owner loses the connection: the requests that still wait for it fail
  // with the error. The commands in progress are dropped when the protocol can
  // (SSH); otherwise the connection ends as usual.
  shutdown(error: Error) {
    const acquisitions = Array.from(this.acquisitions.values());
    this.acquisitions.clear();
    acquisitions.forEach(acquisition => acquisition.cancel(error));
    this.close(true);
  }

  // Nothing of the connection remains, even when it ended before as usual and
  // its server never closed its side.
  drop() {
    this.shutdown(new Error('The connection was closed'));
    this.fs.destroySockets();
  }

  private close(force: boolean = false) {
    if (this.isClosed) {
      return;
    }

    this.isClosed = true;
    this.onClose(this);
    this.fs.end(force);
  }
}
