import CustomError from '../customError';
import EndEvent, { EndListener } from '../endEvent';
import { HostKeyVerifier, Logger, SecretPrompt } from '../ports';

export interface ConnectOption {
  // common
  host: string;
  port: number;
  username?: string;
  password?: string;
  connectTimeout?: number;
  debug(x: string): void;

  // ssh-only
  privateKeyPath?: string;
  localPrivateKeyPath?: string;
  privateKey?: string;
  passphrase?: string | boolean;
  interactiveAuth?: boolean | string[];
  agent?: string;
  sock?: any;
  hop?: ConnectOption | ConnectOption[];
  limitOpenFilesOnRemote?: boolean | number;

  // ftp-only
  secure?: any;
  secureOptions?: object;
  passive?: boolean;
}

export enum ErrorCode {
  CONNECT_CANCELLED,
  HOST_KEY_REFUSED,
}

export interface Config {
  askForPasswd: SecretPrompt;
  logger: Logger;
  // Verifies the host key of each SSH connection, hops included. Without it,
  // ssh2 accepts any host key.
  hostKeyVerifier?: HostKeyVerifier;
}

export default abstract class RemoteClient {
  protected _client: any;
  protected _option: ConnectOption;
  protected _isEnded: boolean = false;
  private _isDropped: boolean = false;
  // Whether a forced end can drop the connection without waiting for it.
  protected readonly canDrop: boolean = true;
  private _rejectConnect: ((error: Error) => void) | undefined;
  private readonly _ending: EndEvent = new EndEvent();

  constructor(option: ConnectOption) {
    this._option = option;
    this._client = this._initClient();
  }

  abstract getFsClient(): any;
  protected abstract _doConnect(connectOption: ConnectOption, config: Config): Promise<void>;
  protected abstract _hasProvideAuth(connectOption: ConnectOption): boolean;
  protected abstract _initClient(): any;
  // Release the resources, called once. A forced end (`isDropped`) also drops
  // the commands that are in progress.
  protected abstract _endClient(force: boolean): void;

  // Fail as soon as the client is ended, even when the current step of the
  // connection (a prompt, for example) never completes.
  connect(connectOption: ConnectOption, config: Config): Promise<void> {
    return new Promise((resolve, reject) => {
      this._rejectConnect = reject;
      this._connect(connectOption, config).then(resolve, reject);
    });
  }

  // Returns a function that removes the listener.
  onEnd(listener: EndListener): () => void {
    return this._ending.on(listener);
  }

  // A command that is sent now would not be answered.
  get isClosed(): boolean {
    return this._isEnded;
  }

  // Ended by a forced end: nothing of the connection is waited for.
  get isDropped(): boolean {
    return this._isDropped;
  }

  // A client that is ended cannot be connected again. A forced end destroys
  // its sockets, without waiting for the commands in progress or for the
  // server: for a program that stops. A client that cannot drop its
  // connection ends it as usual. A listener that throws keeps neither the
  // other listeners nor the release of the connection from running; its
  // exception is thrown after them.
  end(error: Error = new Error('The connection was closed'), force: boolean = false): void {
    if (this._isEnded) {
      return;
    }

    this._isEnded = true;
    // Known by the listeners of the end.
    this._isDropped = force && this.canDrop;
    try {
      this._ending.emit(error);
    } finally {
      // A listener that throws does not keep the connection open.
      if (this._rejectConnect) {
        this._rejectConnect(error);
      }
      this._endClient(this._isDropped);
    }
  }

  // Destroys the sockets that an end left open while the server closes its
  // side: for a client that is ended already. A client that cannot drop its
  // connection keeps its usual end.
  destroySockets(): void {
    return;
  }

  // To call after each wait and before opening a resource: the client can be
  // ended in the meantime.
  protected _throwIfEnded() {
    if (this._isEnded) {
      throw new Error('The connection was closed');
    }
  }

  private async _connect(connectOption: ConnectOption, config: Config): Promise<void> {
    this._throwIfEnded();
    if (this._hasProvideAuth(connectOption)) {
      return this._doConnect(connectOption, config);
    }

    const password = await config.askForPasswd(`[${connectOption.host}]: Enter your password`);

    // cancel connect
    if (password === undefined) {
      throw new CustomError(ErrorCode.CONNECT_CANCELLED, 'cancelled');
    }
    this._throwIfEnded();

    return this._doConnect({ ...connectOption, password }, config);
  }

  // The callback runs in an event of the library: see `_fromLibrary`.
  onDisconnected(cb) {
    this._client
      .on('end', () => {
        this._fromLibrary(() => cb('end'));
      })
      .on('close', () => {
        this._fromLibrary(() => cb('close'));
      })
      .on('error', err => {
        this._fromLibrary(() => cb('error'));
      });
  }

  // Ends the client from an event of the library.
  protected _endFromLibrary(error?: Error) {
    this._fromLibrary(() => this.end(error));
  }

  // Runs an action in an event of the library, which goes on after its
  // listeners: ssh2, for example, fails its requests and cleans its channels
  // after `close`. An exception of the action, such as the one of a listener of
  // the end, is thrown once the library returns.
  protected _fromLibrary(action: () => void) {
    try {
      action();
    } catch (failure) {
      this._throwLater(failure);
    }
  }

  protected _throwLater(failure: unknown) {
    process.nextTick(() => {
      throw failure;
    });
  }
}
