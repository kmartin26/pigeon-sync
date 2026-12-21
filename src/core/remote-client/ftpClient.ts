import * as Client from 'ftp';
import RemoteClient, { ConnectOption } from './remoteClient';

// A command is a line ended by CRLF: a line break in an argument would make the
// server run the rest as another command, and some servers cut it at a NUL.
export function hasLineBreakOrNul(text: string): boolean {
  return /[\r\n\0]/.test(text);
}

// The error tells only the verb: the arguments can hold a password.
function refuseCommand(cmd: string, cb: (err: Error) => void) {
  const verb = cmd.split(/[\s\0]/, 1)[0];
  const error = new Error(`FTP command ${verb} not sent: it contains a line break or NUL`);
  process.nextTick(() => cb(error));
}

// The callback of `list`, `get` and `_store`, found as the library finds it: the
// argument after the path, or after `zcomp`.
function callbackOf(args: any[], index: number) {
  return typeof args[index] === 'function' ? args[index] : args[index + 1];
}

// The library opens a data connection before it sends LIST, RETR or STOR: a
// command that cannot be sent is refused before.
const list = Client.prototype.list;
Client.prototype.list = function(...args: any[]) {
  if (typeof args[0] === 'string' && hasLineBreakOrNul(args[0])) {
    return refuseCommand('LIST', callbackOf(args, 1));
  }
  return list.apply(this, args);
};

const get = Client.prototype.get;
Client.prototype.get = function(...args: any[]) {
  if (typeof args[0] === 'string' && hasLineBreakOrNul(args[0])) {
    return refuseCommand('RETR', callbackOf(args, 1));
  }
  return get.apply(this, args);
};

const store = Client.prototype._store;
Client.prototype._store = function(...args: any[]) {
  if (typeof args[0] === 'string' && hasLineBreakOrNul(args[0])) {
    return refuseCommand(args[0], callbackOf(args, 2));
  }
  return store.apply(this, args);
};

Client.prototype._send = function(cmd: string, cb: (err: Error) => void, promote: boolean) {
  // Nothing is sent nor queued, and the keepalive goes on.
  if (cmd !== undefined && hasLineBreakOrNul(cmd)) {
    refuseCommand(cmd, cb);
    return;
  }
  clearTimeout(this._keepalive);
  if (cmd !== undefined) {
    const request = { cmd: cmd, cb: cb, isSent: false };
    if (promote) this._queue.unshift(request);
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
    this._curReq = this._queue.shift();
    if (!this._curReq.isSent) {
      if (this._curReq.cmd === 'ABOR' && this._pasvSocket) this._pasvSocket.aborting = true;
      this._debug && this._debug('[connection] > ' + this._curReq.cmd);
      this._socket.write(this._curReq.cmd + '\r\n');
    }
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
  return pasvConnect.call(this, ip, port, (err?: Error, sock?: any) => {
    this._isPreparingData = false;
    const current = this._curReq;
    cb(err, sock);
    // After a failure, the library may try another address: it then forgets
    // the current request (a keepalive NOOP or a command sent meanwhile),
    // whose answer would reach the next one.
    if (err && current && !this._curReq && this._isPreparingData) this._curReq = current;
  });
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

  // The library cannot abort its commands: a forced end ends the connection
  // as usual. The library still sends the commands of its queue; with an empty
  // queue, it closes the connection at once, and the command in progress gets
  // no answer.
  protected readonly canDrop = false;

  // Ends a client that does not connect in time.
  private _connectTimer: ReturnType<typeof setTimeout> | undefined;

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
      this._connectTimer = setTimeout(() => { // DevSkim: ignore DS172411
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
          this._endFromLibrary(err);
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
    // A closed client keeps no timer.
    clearTimeout(this._connectTimer);
    this._client.end();
  }

  getFsClient() {
    return this._client;
  }
}
