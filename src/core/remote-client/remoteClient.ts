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
  // Release the resources, called once.
  protected abstract _endClient(): void;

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

  // A client that is ended cannot be connected again.
  end(error: Error = new Error('The connection was closed')): void {
    if (this._isEnded) {
      return;
    }

    this._isEnded = true;
    this._ending.emit(error);
    if (this._rejectConnect) {
      this._rejectConnect(error);
    }
    this._endClient();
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

  onDisconnected(cb) {
    this._client
      .on('end', () => {
        cb('end');
      })
      .on('close', () => {
        cb('close');
      })
      .on('error', err => {
        cb('error');
      });
  }
}
