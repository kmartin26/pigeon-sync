import { Client, utils as sshUtils } from 'ssh2';
import upath from '../upath';
import RemoteClient, { ErrorCode, ConnectOption, Config } from './remoteClient';
import localFs from '../localFs';
import { FileSystem, RemoteFileSystem, SFTPFileSystem } from '../fs';
import { Logger } from '../ports';
import CustomError from '../customError';
import { limitOpenHandles, normalizeLimit } from './openHandleLimit';

// ssh2 refuses an encrypted key without a passphrase
// ("Encrypted ... key detected, but no passphrase given").
export function isEncryptedKeyWithoutPassphrase(privateKey: string): boolean {
  const parsed = sshUtils.parseKey(privateKey);
  return parsed instanceof Error && /no passphrase given/.test(parsed.message);
}

export default class SSHClient extends RemoteClient {
  private sftp: any;
  private hoppingClients: SSHClient[];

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
        await client.connect({ ...hopOption, sock }, config);
        // Without this hop, the next ones cannot be reached.
        client.onDisconnected(() => this.end());
        if (client._isEnded) {
          this.end();
        }
      }

      const lastClient = this.hoppingClients[this.hoppingClients.length - 1];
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
          const error = new Error(`[${option.host}]: ${err.message}`);
          this.end(error);
          reject(error);
        })
        .on('close', () => this.end())
        .on('end', () => this.end())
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
          ...option,
          tryKeyboard: !!interactiveAuth,
        });
    });
  }

  private _getSftp(client): Promise<any> {
    return new Promise((resolve, reject) => {
      client.sftp((err, sftp) => {
        if (err) {
          reject(err);
        }

        resolve(sftp);
      });
    });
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
            return reject(error);
          }

          resolve(stream);
        }
      );
    });
  }

  _endClient() {
    this._client.end();

    if (this.hoppingClients) {
      // last connect first end
      this.hoppingClients.reverse().forEach(client => client.end());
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
