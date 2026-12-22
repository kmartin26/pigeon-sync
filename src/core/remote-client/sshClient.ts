import { Client, createAgent, OpenSSHAgent, utils as sshUtils } from 'ssh2';
import { promises as dns } from 'dns';
import { EventEmitter } from 'events';
import { Socket } from 'net';
import upath from '../upath';
import RemoteClient, { ErrorCode, ConnectOption, Config } from './remoteClient';
import localFs from '../localFs';
import { FileSystem, RemoteFileSystem, SFTPFileSystem } from '../fs';
import { HostKeyEndpoint, HostKeyVerifier, Logger } from '../ports';
import { hostKeyEndpointOf } from './endpointOf';
import CustomError from '../customError';
import { limitOpenHandles, normalizeLimit } from './openHandleLimit';

// ssh2 refuses an encrypted key without a passphrase
// ("Encrypted ... key detected, but no passphrase given").
export function isEncryptedKeyWithoutPassphrase(privateKey: string): boolean {
  const parsed = sshUtils.parseKey(privateKey);
  return parsed instanceof Error && /no passphrase given/.test(parsed.message);
}

export { hostKeyEndpointOf };

// Tells the kind of a failure without its text: the `level` that ssh2 gives
// its errors ('client-socket', 'client-timeout', 'client-authentication'...),
// or the step that failed. The message is not changed.
function withLevel(error: any, level: string) {
  if (error !== null && typeof error === 'object') {
    error.level = level;
  }
  return error;
}

// The end of a connection that comes from the library (the server or a hop
// closed it), with the message of any other end.
function closedByLibrary(): Error {
  return withLevel(new Error('The connection was closed'), 'connection-closed');
}

// The error of ssh2 for a connection, with the host in its message, and its
// `level`. Its `code` is kept as `sshCode`, never as `code`: the error also
// ends the connection, and the listeners of the end read a numeric `code` as
// the status of an SFTP request (2 is a missing file for SFTP, and the reason
// PROTOCOL_ERROR of an SSH disconnection).
function connectionError(host: string, cause: any): Error {
  const error: any = new Error(`[${host}]: ${cause && cause.message}`);
  if (cause !== null && typeof cause === 'object') {
    if (typeof cause.level === 'string') {
      error.level = cause.level;
    }
    if (typeof cause.code === 'string' || typeof cause.code === 'number') {
      error.sshCode = cause.code;
    }
  }
  return error;
}

// The `hostVerifier` of one ssh2 connection. It answers at once (ssh2 then
// refuses the key before NEWKEYS, so before any authentication) and records
// the reason of a refusal. The first key accepted is the only one accepted by a
// later key exchange of the same connection, as OpenSSH does, without reading
// the trust store again.
function hostVerifierOf(verifier: HostKeyVerifier, endpoint: HostKeyEndpoint) {
  const state: { accepted?: Buffer; refusal?: string } = {};
  const hostVerifier = (key: Buffer): boolean => {
    try {
      if (!Buffer.isBuffer(key)) {
        state.refusal = 'The host key could not be verified.';
        return false;
      }
      if (state.accepted !== undefined) {
        if (state.accepted.equals(key)) {
          return true;
        }
        state.refusal = 'The server presented another host key during the connection.';
        return false;
      }
      const verdict = verifier.verify(endpoint, key);
      if (verdict.trusted === true) {
        state.accepted = Buffer.from(key);
        return true;
      }
      state.refusal = verdict.message;
      return false;
    } catch (error) {
      state.refusal = 'The host key could not be verified.';
      return false;
    }
  };
  return { hostVerifier, state };
}

// A stream to an OpenSSH agent, as `OpenSSHAgent.getStream` of ssh2 (1.17)
// opens it, except that `keep` gets the socket as soon as it is created: ssh2
// gives it only once it is connected.
function openSshAgentStream(socketPath: string, keep: (socket: Socket) => void, cb) {
  let called = false;
  const done = (error, socket?: Socket) => {
    if (!called) {
      called = true;
      cb(error, socket);
    }
  };
  const socket = new Socket();
  keep(socket);
  const fail = () => {
    socket.destroy();
    done(new Error('Failed to connect to agent'));
  };
  socket.on('connect', () => done(null, socket));
  socket.on('close', fail).on('end', fail).on('error', fail);
  socket.connect(socketPath);
}

// The methods of an ssh2 channel that its own code calls.
const CHANNEL_METHODS = new Set(['constructor', 'push', 'end', 'destroy']);

// ssh2 drops without an answer the requests sent on a closed channel, also by
// the streams that are already open. After a forced end, each request of the
// channel fails on the next tick instead, or throws when it takes no callback
// (a new stream).
function refuseRequests(sftp: any) {
  const refuse = (...args: any[]) => {
    const error = new Error('The connection was closed');
    const callback = args[args.length - 1];
    if (typeof callback !== 'function') {
      throw error;
    }
    process.nextTick(callback, error);
  };
  for (
    let owner = sftp;
    owner && owner !== EventEmitter.prototype && owner !== Object.prototype;
    owner = Object.getPrototypeOf(owner)
  ) {
    Object.getOwnPropertyNames(owner).forEach(name => {
      const descriptor = Object.getOwnPropertyDescriptor(owner, name);
      if (
        descriptor &&
        typeof descriptor.value === 'function' &&
        !name.startsWith('_') &&
        !CHANNEL_METHODS.has(name) &&
        !(name in EventEmitter.prototype)
      ) {
        sftp[name] = refuse;
      }
    });
  }
}

export default class SSHClient extends RemoteClient {
  private sftp: any;
  private hoppingClients: SSHClient[];
  // The open streams to the SSH agent.
  private readonly agentStreams: Set<any> = new Set();

  constructor(option: ConnectOption) {
    super(option);
    // An end of the library ends the client with its mark. Listening here,
    // before the owner of the client subscribes to its disconnection, gives
    // this error to a connection that is still opening, rather than the end
    // that the owner asks in turn.
    this._client
      .on('close', () => this._endFromLibrary(closedByLibrary()))
      .on('end', () => this._endFromLibrary(closedByLibrary()));
  }

  _initClient() {
    return new Client();
  }

  _hasProvideAuth(connectOption: ConnectOption) {
    return (
      // interactiveAuth : boolean
      connectOption.interactiveAuth === true ||
      // or interactiveAuth : array of phrases
      (Array.isArray(connectOption.interactiveAuth) && !!connectOption.interactiveAuth.length) ||
      // or key defined
      ['password', 'agent', 'privateKeyPath', 'localPrivateKeyPath'].some(
        key => connectOption[key] != undefined
      )
    );
  }

  // localPrivateKeyPath is always read on the local machine,
  // privateKeyPath is read on the previous hop (or local when there is none).
  async _loadPrivateKey(
    option: ConnectOption,
    fs: FileSystem | RemoteFileSystem
  ): Promise<void> {
    // The client of an intermediate hop gets the key already read from the right machine.
    if (option.privateKey) {
      return;
    }

    if (option.localPrivateKeyPath) {
      const buffer = await localFs.readFile(option.localPrivateKeyPath);
      option.privateKey = buffer.toString();
    } else if (option.privateKeyPath) {
      const buffer = await fs.readFile(option.privateKeyPath);
      option.privateKey = buffer.toString();
    }
  }

  // A server that the trust store cannot name is refused before the previous
  // server is asked to forward to it.
  _checkForwardedEndpoint(option: ConnectOption, config: Config) {
    if (config.hostKeyVerifier && hostKeyEndpointOf({ host: option.host, port: option.port, sock: true }) === null) {
      const error = new CustomError(
        ErrorCode.HOST_KEY_REFUSED,
        'The host key cannot be verified: the trust store cannot name this server.'
      );
      this.end(error);
      throw error;
    }
  }

  async _doConnect(
    connectOption: ConnectOption,
    config: Config
  ): Promise<void> {
    const { hop, ...option } = connectOption;

    let lastOption: ConnectOption = option;
    let fs: FileSystem | RemoteFileSystem = localFs;
    let sock;
    if (
      (Array.isArray(hop) && hop.length > 0) ||
      (hop && Object.keys(hop).length > 0)
    ) {
      this.hoppingClients = [];
      // Copy the entries: the loaded key must not stay in the config between connections.
      const connectOptions = (Array.isArray(hop)
        ? [option].concat(hop)
        : [option, hop]
      ).map(entry => ({ ...entry }));
      connectOptions.forEach(entry => {
        if (entry.port === undefined) {
          entry.port = 22;
        }
      });
      lastOption = connectOptions.pop()!;

      for (let index = 0; index < connectOptions.length; index++) {
        const curOpt = connectOptions[index];
        const preClient = this.hoppingClients[index - 1];
        if (preClient) {
          this._checkForwardedEndpoint(curOpt, config);
          sock = await this._makeHopping(preClient, curOpt.host, curOpt.port, config.logger);
          fs = new SFTPFileSystem(upath, {
            client: preClient,
          });
        }

        await this._loadPrivateKey(curOpt, fs);
        this._throwIfEnded();

        // Only the connection that serves the files keeps a limit.
        const { limitOpenFilesOnRemote, ...hopOption } = curOpt;
        const client = new SSHClient(hopOption);
        this.hoppingClients.push(client);
        try {
          await client.connect({ ...hopOption, sock }, config);
        } catch (error) {
          // A refused host key ends the whole chain with the refusal.
          if (error instanceof CustomError && (error.code as unknown) === ErrorCode.HOST_KEY_REFUSED) {
            this.end(error);
          }
          throw error;
        }
        // Without this hop, the next ones cannot be reached.
        client.onDisconnected(() => this.end(closedByLibrary()));
        if (client._isEnded) {
          this.end(closedByLibrary());
        }
      }

      const lastClient = this.hoppingClients[this.hoppingClients.length - 1];
      this._checkForwardedEndpoint(lastOption, config);
      sock = await this._makeHopping(
        lastClient,
        lastOption.host,
        lastOption.port,
        config.logger
      );
      fs = new SFTPFileSystem(upath, {
        client: lastClient,
      });
    }

    await this._loadPrivateKey(lastOption, fs);

    await this._connectSSHClient(this._client, { ...lastOption, sock }, config);
    this._throwIfEnded();
    this.sftp = await this._getSftp(this._client);
    // The server can close the SFTP channel and keep the SSH connection open.
    // ssh2 then emits `close` on the channel only. End the connection, so that
    // its `close` event invalidates the cached file system.
    this.sftp.on('close', () => this._client.end());

    // The last hop gives its own value, or keeps the one of the root entry.
    const limit = normalizeLimit(
      lastOption.limitOpenFilesOnRemote !== undefined
        ? lastOption.limitOpenFilesOnRemote
        : option.limitOpenFilesOnRemote
    );
    if (limit !== undefined) {
      limitOpenHandles(this.sftp, limit);
      // The limit listens to the fatal errors of the channel, which ssh2 would
      // otherwise throw to the connection. End the connection as it would,
      // once ssh2 has failed the pending requests.
      this.sftp.on('error', error => {
        process.nextTick(() => this._client.emit('error', error));
      });
    }
  }

  // connect1(readline): Promise<void> {
  //   const {
  //     interactiveAuth,
  //     password,
  //     privateKeyPath,
  //     connectTimeout,
  //     ...option
  //   } = this.getOption();
  //   return new Promise<void>((resolve, reject) => {
  //     const connectWithCredential = (passwd?, privateKey?) =>
  //       this.client
  //         .on('ready', () => {
  //           this.client.sftp((err, sftp) => {
  //             if (err) {
  //               reject(err);
  //             }

  //             this.sftp = sftp;
  //             resolve();
  //           });
  //         })
  //         .on('error', err => {
  //           reject(err);
  //         })
  //         .connect({
  //           keepaliveInterval: 1000 * 30,
  //           keepaliveCountMax: 2,
  //           readyTimeout: interactiveAuth ? Math.max(60 * 1000, connectTimeout) : connectTimeout,
  //           ...option,
  //           privateKey,
  //           password: passwd,
  //           tryKeyboard: interactiveAuth,
  //         });

  //     if (interactiveAuth) {
  //       this.client.on('keyboard-interactive', function redo(
  //         name,
  //         instructions,
  //         instructionsLang,
  //         prompts,
  //         finish,
  //         stackedAnswers
  //       ) {
  //         const answers = stackedAnswers || [];
  //         if (answers.length < prompts.length) {
  //           readline(prompts[answers.length].prompt).then(answer => {
  //             answers.push(answer);
  //             redo(name, instructions, instructionsLang, prompts, finish, answers);
  //           });
  //         } else {
  //           finish(answers);
  //         }
  //       });
  //     }

  //     if (!privateKeyPath) {
  //       connectWithCredential(password);
  //       return;
  //     }

  //     fs.readFile(privateKeyPath, (err, data) => {
  //       if (err) {
  //         reject(err);
  //         return;
  //       }
  //       connectWithCredential(password, data);
  //     });
  //   });
  // }

  private async _connectSSHClient(
    client,
    remoteOption: ConnectOption,
    config: Config
  ): Promise<any> {
    const {
      interactiveAuth,
      connectTimeout,
      ...option
    } = remoteOption;

    this._throwIfEnded();
    // explict compare to true, cause we want to distinct between string and true
    if (option.passphrase === true) {
      option.passphrase = await config.askForPasswd(
        `[${option.host}]: Enter your passphrase`
      );
      if (option.passphrase === undefined) {
        throw new CustomError(ErrorCode.CONNECT_CANCELLED, 'cancelled');
      }
    }

    // Encrypted key without a configured passphrase: ask for it instead of failing.
    if (
      option.privateKey &&
      typeof option.passphrase !== 'string' &&
      isEncryptedKeyWithoutPassphrase(option.privateKey)
    ) {
      const keyPath = option.localPrivateKeyPath || option.privateKeyPath;
      option.passphrase = await config.askForPasswd(
        `[${option.host}]: Enter passphrase for key${keyPath ? ` ${keyPath}` : ''}`
      );
      if (option.passphrase === undefined) {
        throw new CustomError(ErrorCode.CONNECT_CANCELLED, 'cancelled');
      }
    }

    this._throwIfEnded();

    // With a verifier, ssh2 gets the key itself (no `hostHash`, which would
    // hash it) and no `hostVerifier` from the config. Without one, the options
    // are those of before.
    let verification: ReturnType<typeof hostVerifierOf> | undefined;
    let verifiedOption: object = option;
    if (config.hostKeyVerifier) {
      const endpoint = hostKeyEndpointOf(option);
      if (endpoint === null) {
        const error = new CustomError(
          ErrorCode.HOST_KEY_REFUSED,
          'The host key cannot be verified: the trust store cannot name this server.'
        );
        this.end(error);
        throw error;
      }
      verification = hostVerifierOf(config.hostKeyVerifier, endpoint);
      const { hostHash, hostVerifier, ...rest } = option as any;
      verifiedOption = { ...rest, hostVerifier: verification.hostVerifier };
    }

    // ssh2 opens a stream to the agent for each of its requests, and waits for
    // the answer without a timeout: keep them, so that the end of the client
    // destroys them.
    if (typeof option.agent === 'string' && option.agent.length > 0) {
      verifiedOption = { ...verifiedOption, agent: this._trackedAgent(createAgent(option.agent)) };
    }

    // With one address family forced, ssh2 looks the host up before it
    // connects, and connects once the answer comes, even after a forced end.
    // Look it up here instead, where the end is checked. The host key is
    // verified for the configured name all the same.
    const opt = option as any;
    if (!opt.sock && [opt.forceIPv4, opt.forceIPv6].filter(Boolean).length === 1) {
      const family = opt.forceIPv4 ? 4 : 6;
      const host = opt.hostname || opt.host || 'localhost'; // DevSkim: ignore DS162092
      let address: string;
      try {
        ({ address } = await dns.lookup(host, family));
      } catch (err) {
        const error = withLevel(
          new Error(`[${option.host}]: Error while looking up IPv${family} address for '${host}': ${err}`),
          'client-dns'
        );
        this.end(error);
        throw error;
      }
      this._throwIfEnded();
      verifiedOption = { ...verifiedOption, host: address, hostname: address, forceIPv4: false, forceIPv6: false };
    }

    return new Promise<void>((resolve, reject) => {
      if (interactiveAuth) {
        // Predefined answers, if any. Each one is sent once, in the order of the
        // questions of all the rounds. Copy them: the config is used again by
        // the next connection.
        const predefinedAnswers = Array.isArray(interactiveAuth) ? interactiveAuth.slice() : [];
        const isEnded = () => this._isEnded;
        client.on('keyboard-interactive', function redo(
          name,
          instructions,
          instructionsLang,
          prompts,
          finish,
          stackedAnswers
        ) {
          if (isEnded()) {
            return;
          }

          const answers = stackedAnswers || predefinedAnswers.splice(0, prompts.length);
          if (answers.length < prompts.length) {
            config
              .askForPasswd(
                `[${option.host}]: ${prompts[answers.length].prompt}`
              )
              .then(answer => {
                if (answer === undefined) {
                  return reject(
                    new CustomError(ErrorCode.CONNECT_CANCELLED, 'cancelled')
                  );
                }

                answers.push(answer);
                redo(
                  name,
                  instructions,
                  instructionsLang,
                  prompts,
                  finish,
                  answers
                );
              })
              .catch(reject);
          } else {
            finish(answers);
          }
        });
      }

      client
        .on('ready', resolve)
        .on('error', err => {
          const refusal = verification && verification.state.refusal;
          const error =
            refusal !== undefined
              ? new CustomError(ErrorCode.HOST_KEY_REFUSED, refusal)
              : connectionError(option.host, err);
          this._endFromLibrary(error);
          reject(error);
        })
        .connect({
          keepaliveInterval: 1000 * 30, // 30 secs, original
          // keepaliveInterval: 1000 * 600, // 10 mins
          // keepaliveInterval: 1000 * 1800, // 30 mins
          keepaliveCountMax: 2, // x2 original
          // keepaliveCountMax: 3, // x3
          // keepaliveCountMax: 6, // x6
          readyTimeout: interactiveAuth
            ? Math.max(60 * 1000, connectTimeout || 0) // 60 secs, original
            // ? Math.max(1800 * 1000, connectTimeout || 0) // 30 mins
            // ? Math.max(10800 * 1000, connectTimeout || 0) // 180 mins
            : connectTimeout,
          ...verifiedOption,
          tryKeyboard: !!interactiveAuth,
        });
      // A listener called while ssh2 starts the connection, such as its debug
      // logger, can drop it: ssh2 then connects the destroyed socket again.
      if (this.isDropped) {
        client.destroy();
      }
    });
  }

  private _getSftp(client): Promise<any> {
    return new Promise((resolve, reject) => {
      client.sftp((err, sftp) => {
        if (err) {
          reject(withLevel(err, 'sftp-subsystem'));
        }

        resolve(sftp);
      });
    });
  }

  // The agent of ssh2, whose streams are kept while they are open: from their
  // creation for an OpenSSH agent, from their connection for the other ones.
  // Once the client is ended, the agent is not asked any more, and a stream
  // that comes is destroyed at once.
  private _trackedAgent(agent: any) {
    const keep = stream => {
      if (!this.agentStreams.has(stream)) {
        this.agentStreams.add(stream);
        stream.once('close', () => this.agentStreams.delete(stream));
      }
    };
    const getStream =
      Object.getPrototypeOf(agent) === OpenSSHAgent.prototype
        ? cb => openSshAgentStream(agent.socketPath, keep, cb)
        : agent.getStream.bind(agent);
    agent.getStream = cb => {
      if (this._isEnded) {
        process.nextTick(cb, new Error('The connection was closed'));
        return;
      }
      getStream((error, stream) => {
        if (stream && this._isEnded) {
          stream.destroy();
          cb(new Error('The connection was closed'));
          return;
        }
        if (stream) {
          keep(stream);
        }
        cb(error, stream);
      });
    };
    return agent;
  }

  private _makeHopping(sshClient: SSHClient, dstHost, dstPort, logger: Logger): Promise<any> {
    logger.info(`hopping from ${sshClient._option.host} to ${dstHost}`);
    return new Promise((resolve, reject) => {
      // Create a connect form 127.0.0.1:port to dstHost:dstPort
      sshClient._client.forwardOut(
        '127.0.0.1', // DevSkim: ignore DS162092
        sshClient._option.port,
        dstHost,
        dstPort,
        (error, stream) => {
          if (error) {
            return reject(withLevel(error, 'hop-forward'));
          }

          resolve(stream);
        }
      );
    });
  }

  // A forced end destroys the socket, also while it connects: ssh2 then fails
  // the requests in progress and clears its timers. Any end destroys the
  // streams to the agent, which ssh2 waits for without a timeout.
  _endClient(force: boolean) {
    if (force && this.sftp) {
      refuseRequests(this.sftp);
    }
    try {
      if (force) {
        this._client.destroy();
      } else {
        this._client.end();
      }
    } catch (error) {
      // The server is behind a hop that has ended, with compression: ssh2
      // cannot send the end any more. The channel closes with the hop.
    }
    this.agentStreams.forEach(stream => stream.destroy());
    this.agentStreams.clear();

    if (this.hoppingClients) {
      // last connect first end
      this.hoppingClients.reverse().forEach(client => client.end(undefined, force));
    }
  }

  // `Client.destroy` of ssh2 does nothing once the client has ended its side
  // (it asks for a writable socket): a server that never closes its own side
  // would keep the socket open. The socket is destroyed here itself. The one of
  // a server behind a hop is a channel: it closes with the socket of the hop,
  // and closing it here would write to a connection that may have ended.
  destroySockets() {
    const socket = this._client._sock;
    if (socket instanceof Socket) {
      socket.destroy();
    }
    if (this.hoppingClients) {
      this.hoppingClients.forEach(client => client.destroySockets());
    }
  }

  getFsClient() {
    return this.sftp;
  }

  // The server can also close the SFTP channel alone.
  get isClosed(): boolean {
    return this._isEnded || (!!this.sftp && this.sftp.readable === false);
  }
}
