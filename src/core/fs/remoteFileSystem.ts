import FileSystem, { FileEntry, FileOption } from './fileSystem';
import { assertRenameAllowed } from './renameCheck';
import { EndListener, OnEnd } from '../endEvent';
import { RemoteClient, ConnectOption, RemoteClientConfig } from '../remote-client';

interface RFSOptionDefaults {
  remoteTimeOffsetInHours: number;
}

export type RFSOption = Partial<RFSOptionDefaults> & {
  client?: RemoteClient;
  clientOption?: ConnectOption;
};

const SECONDS_PER_HOUR = 60 * 60;
const MILLISECONDS_PER_HOUR = SECONDS_PER_HOUR * 1000;

const defaultOption: RFSOptionDefaults = {
  remoteTimeOffsetInHours: 0,
};

export default abstract class RemoteFileSystem extends FileSystem {
  protected client: RemoteClient;
  private _remoteTimeOffsetInMilliseconds: number = 0;
  private _remoteTimeOffsetInSeconds: number = 0;

  constructor(pathResolver, option: RFSOption) {
    super(pathResolver);

    const _option = {
      ...defaultOption,
      ...option,
    };
    const { client, clientOption, remoteTimeOffsetInHours } = _option;
    if (client) {
      this.client = client;
    } else if (clientOption) {
      this.client = this._createClient(clientOption);
    } else {
      throw new Error('No client or clientOption is provided');
    }

    this.setRemoteTimeOffsetInHours(remoteTimeOffsetInHours);
  }

  setRemoteTimeOffsetInHours(offset: number) {
    this._remoteTimeOffsetInSeconds = offset * SECONDS_PER_HOUR;
    this._remoteTimeOffsetInMilliseconds = offset * MILLISECONDS_PER_HOUR;
  }

  getClient() {
    if (!this.client) {
      throw new Error('client not found!');
    }
    return this.client;
  }

  connect(connectOpetion: ConnectOption, config: RemoteClientConfig): Promise<void> {
    return this.client.connect(
      connectOpetion,
      config
    );
  }

  onDisconnected(cb) {
    this.client.onDisconnected(cb);
  }

  end(force: boolean = false) {
    this.client.end(undefined, force);
  }

  // Destroys the sockets that the end of the connection left open.
  destroySockets() {
    this.client.destroySockets();
  }

  get isClosed(): boolean {
    return this.client.isClosed;
  }

  guardedBy(check: () => void, _onInactive?: OnEnd): this {
    const guard = this.refusingWhenClosed(check);
    const view = super.guardedBy(guard);
    Object.defineProperty(view, 'assertCanContinue', { value: guard });
    return view;
  }

  // Throw when the view may not start anything more: its service is not active,
  // or its connection is closed. Nothing is checked outside a guarded view.
  protected assertCanContinue(): void {
    return;
  }

  // Calls the listener when the connection is dropped (a forced end), at once
  // if it already is: nothing of the connection answers then. Returns a
  // function that removes it.
  protected onDropped(listener: EndListener): () => void {
    const client = this.getClient();
    return client.onEnd(error => {
      if (client.isDropped) {
        listener(error);
      }
    });
  }

  // Refuse also the changes that would not be answered.
  protected refusingWhenClosed(check: () => void): () => void {
    return () => {
      check();
      if (this.isClosed) {
        throw new Error('The connection was closed');
      }
    };
  }

  // Whether the listings can hide or alter some names (FTP).
  protected get listingCanHideNames(): boolean {
    return false;
  }

  // The entries of a folder for the checks of a rename. A folder that does not
  // exist has none; any other failure is thrown.
  protected async listForRename(dir: string): Promise<FileEntry[]> {
    try {
      return await this.list(dir, { strict: true });
    } catch (error) {
      // `2` is the status of SFTP for a file that does not exist.
      if (error && (error.code === 'ENOENT' || error.code === 2)) {
        return [];
      }
      throw error;
    }
  }

  protected assertRenameAllowed(
    src: string,
    dest: string,
    srcEntries: FileEntry[],
    destEntries: FileEntry[]
  ) {
    const resolver = this.pathResolver;
    assertRenameAllowed({
      src,
      dest,
      srcName: resolver.basename(src),
      destName: resolver.basename(dest),
      srcEntries,
      destEntries,
      isFtp: this.listingCanHideNames,
      isSameFolder: resolver.dirname(src) === resolver.dirname(dest),
    });
  }

  /**
   * Throw when `src` is not a file of the server, or when `dest` exists or may
   * exist. Nothing is changed.
   */
  async checkRename(src: string, dest: string): Promise<void> {
    const resolver = this.pathResolver;
    this.assertCanContinue();
    const srcEntries = await this.listForRename(resolver.dirname(src));
    this.assertCanContinue();
    const destEntries = await this.listForRename(resolver.dirname(dest));
    this.assertRenameAllowed(src, dest, srcEntries, destEntries);
  }

  /**
   * Rename `src` to `dest`, checked again just before: a rename never replaces
   * an entry of the server that the check can see. `onSend` is called when the
   * rename is sent: after it, a lost answer leaves the outcome unknown.
   */
  async renameNoReplace(src: string, dest: string, onSend?: () => void): Promise<void> {
    await this.checkRename(src, dest);
    // The guarded `rename` checks again, in the same turn.
    this.assertCanContinue();
    if (onSend) {
      onSend();
    }
    await this.rename(src, dest);
  }

  toLocalTime(remoteTimeMilliseconds: number): number {
    return remoteTimeMilliseconds - this._remoteTimeOffsetInMilliseconds;
  }

  toRemoteTimeInSecnonds(localtime: number): number {
    return localtime + this._remoteTimeOffsetInSeconds;
  }

  async readFile(path: string, option?: FileOption): Promise<string | Buffer> {
    return new Promise<string | Buffer>(async (resolve, reject) => {
      let stream;
      try {
        stream = await this.get(path, option);
      } catch (error) {
        return reject(error);
      }
      // The read can fail before this reader listens.
      const failure = FileSystem.refuseFailedSource(stream);
      if (failure) {
        return reject(failure);
      }

      const arr: Buffer[] = [];
      const onData = chunk => {
        arr.push(chunk);
      };
      const onEnd = err => {
        if (err) {
          return reject(err);
        }

        const buffer = Buffer.concat(arr);
        resolve(option && option.encoding ? buffer.toString(option.encoding) : buffer);
      };

      stream.on('data', onData);
      stream.on('error', onEnd);
      stream.on('end', onEnd);
    });
  }

  protected abstract _createClient(option: ConnectOption): any;
}
