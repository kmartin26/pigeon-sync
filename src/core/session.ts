import { FileSystem } from './fs';
import localFs from './localFs';
import { ServicePorts } from './ports';
import { getConnectionIdentity, RemoteConnection } from './remoteFs';

// The connections of one program. In a session, the file services that ask for
// the same connection share it, and the last one that releases it closes it.
// Two sessions never share a connection.
export class ConnectionSession {
  private readonly connections = new Map<string, RemoteConnection>();

  private closed = false;

  // Every connection that the session opened, with `retain` only.
  private readonly retained: Set<RemoteConnection> | undefined;

  // With `retain`, the session keeps each connection that it opened until
  // drop(), also the ones that ended: for a program that stays running after
  // the session, and that opens few connections in it.
  constructor({ retain = false }: { retain?: boolean } = {}) {
    this.retained = retain ? new Set() : undefined;
  }

  // The connection stays open until each of its owners releases it. A
  // connection keeps the services of the owner that opened it. A refusal is a
  // rejected promise, never an exception.
  async connect(option, owner: object, ports: ServicePorts): Promise<FileSystem> {
    if (this.closed) {
      throw new Error('The session is closed');
    }

    if (option.protocol === 'local') {
      return localFs;
    }

    // A connection opened with a verifier is not shared with a file service that
    // has none, and the reverse: a change of the setting applies to the next
    // connection.
    const hostKeyVerifier = option.protocol === 'sftp' && ports.hostKeys ? ports.hostKeys.verifier() : undefined;
    const identity = getConnectionIdentity(option) + (hostKeyVerifier ? ' verified' : '');
    // The policy of the caller can close the session.
    if (this.closed) {
      throw new Error('The session is closed');
    }

    let connection = this.connections.get(identity);
    if (connection === undefined) {
      connection = new RemoteConnection(identity, option, ports, this.forget, hostKeyVerifier);
      this.connections.set(identity, connection);
      if (this.retained) {
        this.retained.add(connection);
      }
      connection.open();
    }

    const remoteFs = await connection.acquire(owner);
    // A request made in the turn of close() gets nothing, even from a connection
    // that was open.
    if (this.closed) {
      throw new Error('The connection was closed');
    }

    return remoteFs;
  }

  // Release all the connections of an owner, including the ones that are opening.
  release(owner: object) {
    this.connections.forEach(connection => connection.release(owner));
  }

  // Close every connection of the session, including the ones that are
  // opening; return without waiting for any of them. The session opens no
  // other connection, even for a request made while its connections close, and
  // a request that waits for a connection fails.
  //
  // - SFTP (and its hops): the sockets are destroyed, also while they connect,
  //   with the streams to the SSH agent; a host still looked up is not
  //   connected to. The operations, requests and streams in progress or
  //   waiting fail. Nothing of the connection remains, with one limit: on
  //   Windows, ssh2 gets the stream to a Cygwin agent once their negotiation
  //   ends, so a Cygwin agent that never answers it keeps its socket open, and
  //   a request already sent to the agent can still open a socket of this
  //   negotiation after the close.
  // - FTP: the connection ends as on its last release, through the ftp
  //   library. The commands waiting in its queue are still sent, and the
  //   connection closes once the server answers them; a server that never
  //   answers keeps them, and the connection, open. With nothing in its queue,
  //   the library closes the connection at once, and the command in progress,
  //   if any, gets no answer: its operation stays pending. The operations
  //   waiting in the queue of the file system are not failed either. The SFTP
  //   connections close all the same.
  //
  // A connection that every owner already released has left the session and
  // ends as usual. A prompt that a port has shown is not withdrawn: its answer
  // is no longer used. An exception of a listener of the end does not keep the
  // other listeners or connections from ending: the first one is thrown once
  // every connection is ended. When the library reports the end itself, the
  // exception is thrown once the library returns.
  close() {
    if (this.closed) {
      return;
    }

    this.closed = true;
    const connections = Array.from(this.connections.values());
    this.connections.clear();
    const errors: unknown[] = [];
    connections.forEach(connection => {
      try {
        connection.shutdown(new Error('The connection was closed'));
      } catch (error) {
        errors.push(error);
      }
    });
    // A listener that throws does not keep the other connections open.
    if (errors.length > 0) {
      throw errors[0];
    }
  }

  // Closes the session, then destroys the sockets of every connection that it
  // opened. A connection that failed ends as usual and leaves the session:
  // close() no longer reaches it, and its socket stays open as long as the
  // server keeps its side open. Needs `retain`; without it, the same as
  // close().
  drop() {
    try {
      this.close();
    } finally {
      if (this.retained) {
        const connections = Array.from(this.retained);
        this.retained.clear();
        connections.forEach(connection => connection.drop());
      }
    }
  }

  // A closed connection leaves the session, unless another one replaced it.
  private readonly forget = (connection: RemoteConnection) => {
    if (this.connections.get(connection.identity) === connection) {
      this.connections.delete(connection.identity);
    }
  };
}
