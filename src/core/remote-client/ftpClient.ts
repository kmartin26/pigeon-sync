import * as Client from 'ftp';
import RemoteClient, { ConnectOption } from './remoteClient';

Client.prototype._send = function(cmd: string, cb: (err: Error) => void, promote: boolean) {
  clearTimeout(this._keepalive);
  if (cmd !== undefined) {
    // `owner` is the upload that sends this request, if any: only the request
    // that the upload expects gets it, once.
    let owner;
    if (this._tag && this._tag.cmd === cmd) {
      owner = this._tag.owner;
      this._tag = undefined;
    }
    const request = { cmd: cmd, cb: cb, isSent: false, owner: owner };
    const head = this._queue[0];
    if (promote && head && head.cmd === 'ABOR' && !head.isSent && cmd !== 'ABOR') {
      // An ABOR that waits for a data connection stays at the head of the
      // queue: the command that waits for this connection must see it.
      this._queue.splice(1, 0, request);
    } else if (promote) this._queue.unshift(request);
    else this._queue.push(request);

    if (cmd === 'ABOR') {
      // While a data connection is prepared, the ABOR waits at the head of
      // the queue: the command that waits for this connection sees it and is
      // not sent, then the ABOR is sent and gets its answer.
      if (this._isPreparingData || (this._curReq && this._curReq.cmd === 'PASV')) {
        return;
      }
      // An ABOR stops the current request at once. Without a current request,
      // it waits for its turn like any command, so that the answer of the
      // server reaches it.
      if (this._curReq) {
        if (this._pasvSocket) this._pasvSocket.aborting = true;
        request.isSent = true;
        this._debug && this._debug('[connection] > ' + cmd);
        this._socket.write(cmd + '\r\n');
        return;
      }
    }
  }
  var queueLen = this._queue.length;
  // An ABOR that waits for a data connection stays at the head of the queue
  // until the connection is made, even when another answer frees the queue.
  var isAbortWaiting = this._isPreparingData && queueLen && this._queue[0].cmd === 'ABOR';
  if (!this._curReq && queueLen && !isAbortWaiting && this._socket && this._socket.readable) {
    const current = (this._curReq = this._queue.shift());
    if (current.cmd === 'PASV') this._pasvOwner = current.owner;
    if (!current.isSent) {
      if (current.cmd === 'ABOR' && this._pasvSocket) this._pasvSocket.aborting = true;
      this._debug && this._debug('[connection] > ' + current.cmd);
      this._socket.write(current.cmd + '\r\n');
    }
    // An upload cancelled while it waited is stopped once its own request is
    // sent. The answer may already have come while the request was written.
    const owner = current.owner;
    if (owner && owner.isAbortWanted && !owner.isDone && this._owns(owner)) this._abortOwned(owner);
  } else if (!this._curReq && !queueLen && this._ending) this._reset();
};

// The library does not always go on with the queue after a failed PASV (an
// answer it cannot read): an ABOR that waits for the data connection would
// stay unsent. The queue goes on once the answer is handled.
const pasv = Client.prototype._pasv;
Client.prototype._pasv = function(cb: (err?: Error, sock?: any) => void) {
  return pasv.call(this, (err?: Error, sock?: any) => {
    cb(err, sock);
    if (err) {
      process.nextTick(() => {
        // `_send` stops the keepalive: only when a command waits.
        if (!this._curReq && this._queue.length) this._send();
      });
    }
  });
};

// Tells `_send` when a passive data connection is being made.
const pasvConnect = Client.prototype._pasvConnect;
Client.prototype._pasvConnect = function(ip: string, port: number, cb: (err?: Error, sock?: any) => void) {
  this._isPreparingData = true;
  const owner = this._pasvOwner;
  return pasvConnect.call(this, ip, port, (err?: Error, sock?: any) => {
    this._isPreparingData = false;
    const current = this._curReq;
    // The STOR that follows belongs to the upload of this PASV.
    const before = this._tag;
    this._tag = owner && !err ? { owner, cmd: owner.storCmd } : undefined;
    try {
      cb(err, sock);
    } finally {
      this._tag = before;
    }
    // After a failure, the library may try another address: it then forgets
    // the current request (a keepalive NOOP or a command sent meanwhile),
    // whose answer would reach the next one.
    if (err && current && !this._curReq && this._isPreparingData) this._curReq = current;
  });
};

// Each upload tags the requests it sends (its PASV, then its STOR), so that
// `abortTransfer` stops this upload and never another command.
const put = Client.prototype.put;
Client.prototype.put = function(input: any, path: string, zcomp: any, cb?: (err?: Error) => void) {
  if (typeof zcomp === 'function') {
    cb = zcomp;
    zcomp = false;
  }
  const transfer = {
    storCmd: 'STOR ' + path,
    isDone: false,
    isAbortWanted: false,
    isAbortSent: false,
    onAbort: undefined,
  };
  const before = this._tag;
  // The library pauses the source first: a listener of this pause runs
  // without the tag, so a command it starts never gets the owner.
  const pausable = input && typeof input.pause === 'function' && !Buffer.isBuffer(input);
  const hasOwnPause = pausable && Object.prototype.hasOwnProperty.call(input, 'pause');
  const pause = pausable ? input.pause : undefined;
  const client = this;
  if (pausable) {
    input.pause = function(...args: any[]) {
      const tag = client._tag;
      client._tag = undefined;
      try {
        return pause.apply(this, args);
      } finally {
        client._tag = tag;
      }
    };
  }
  this._tag = { owner: transfer, cmd: 'PASV' };
  try {
    put.call(this, input, path, zcomp, (err?: Error) => {
      transfer.isDone = true;
      if (cb) cb(err);
    });
  } finally {
    this._tag = before;
    if (hasOwnPause) input.pause = pause;
    else if (pausable) delete input.pause;
  }
  return transfer;
};

// The request that the client sends or waits for is one of this upload: its
// PASV, its data connection, or its STOR.
Client.prototype._owns = function(transfer: any): boolean {
  if (this._isPreparingData) return this._pasvOwner === transfer;
  const current = this._curReq;
  return Boolean(current && current.owner === transfer);
};

Client.prototype._abortOwned = function(transfer: any) {
  transfer.isAbortWanted = false;
  transfer.isAbortSent = true;
  this.abort(transfer.onAbort || (() => undefined));
};

// Stops an upload with an ABOR only while the client sends or waits for one
// of its requests: while its data connection is prepared, the ABOR keeps its
// STOR from being sent; once its STOR is sent, the ABOR stops it. Before, the
// ABOR waits until the PASV of the upload is sent. After the upload ends, no
// ABOR is sent: it would reach another command.
Client.prototype.abortTransfer = function(transfer: any, cb: (err?: Error) => void) {
  if (transfer.isDone || transfer.isAbortSent || transfer.isAbortWanted) return;
  transfer.onAbort = cb;
  if (this._owns(transfer)) this._abortOwned(transfer);
  else transfer.isAbortWanted = true;
};

Client.prototype.setLastMod = function(path: string, date: Date, cb) {
  const dateStr =
    date.getUTCFullYear() +
    ('00' + (date.getUTCMonth() + 1)).slice(-2) +
    ('00' + date.getUTCDate()).slice(-2) +
    ('00' + date.getUTCHours()).slice(-2) +
    ('00' + date.getUTCMinutes()).slice(-2) +
    ('00' + date.getUTCSeconds()).slice(-2);

  this._send('MFMT ' + dateStr + ' ' + path, cb);
};

export default class FTPClient extends RemoteClient {
  private connected: boolean = false;

  _initClient() {
    return new Client();
  }

  _hasProvideAuth(connectOption: ConnectOption) {
    return connectOption.password != undefined;
  }

  _doConnect(connectOption: ConnectOption): Promise<void> {
    this.onDisconnected(() => {
      this.connected = false;
    });

    const { username, connectTimeout = 3 * 1000, ...option } = connectOption;
    return new Promise<void>((resolve, reject) => {
      setTimeout(() => { // DevSkim: ignore DS172411
        if (!this.connected) {
          this.end(new Error('Timeout while connecting to server'));
        }
      }, connectTimeout);

      this._client
        .on('ready', () => {
          if (this._isEnded) {
            return;
          }

          this.connected = true;
          // Each command that needs data opens its own passive connection. A
          // connection opened here would stay unused, and could receive the
          // data of the next command.
          resolve();
        })
        .on('error', err => {
          this.end(err);
          reject(err);
        })
        .connect({
          keepalive: 1000 * 10, // 10 secs, original
          // keepalive: 1000 * 600, // 10 mins
          // keepalive: 1000 * 1800, // 30 mins
          pasvTimeout: connectTimeout,
          ...option,
          connTimeout: connectTimeout,
          user: username,
        });
    });
  }

  _endClient() {
    this._client.end();
  }

  getFsClient() {
    return this._client;
  }
}
