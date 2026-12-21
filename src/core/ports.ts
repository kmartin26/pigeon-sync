import type { ConnectionSession } from './session';

// The services that the core receives from the program that uses it. The core
// never creates them: the VS Code extension gives its own in
// src/modules/corePorts.ts.

export interface Logger {
  trace(message: string, ...args: any[]): void;
  debug(message: string, ...args: any[]): void;
  info(message: string, ...args: any[]): void;
  warn(message: string, ...args: any[]): void;
  error(message: string | Error, ...args: any[]): void;
  critical(message: string | Error, ...args: any[]): void;
}

// Asks the user for a secret, such as a password or a passphrase. Gives
// `undefined` when the user cancels.
export type SecretPrompt = (prompt: string) => Promise<string | undefined>;

// Shows that a connection is being opened. `connected` is called only when the
// connection opens; nothing is called when it fails.
export interface ConnectionIndicator {
  connecting(timeout: number | undefined): void;
  connected(): void;
}

// The settings of the user that a config can refer to.
export interface Settings {
  // The server with this name in the `remotefs.remote` setting, or undefined.
  remote(name: string): Record<string, any> | undefined;
}

// The contents of the files that the resolution of a config reads (SSH config,
// ignore file), by path. The program decides how long a content stays valid.
export interface FileCache {
  has(path: string): boolean;
  get(path: string): string | undefined;
  set(path: string, content: string): void;
}

// What a config asks the program to read or use, besides the config file.
export type ConfigAccessKind =
  | 'context'
  | 'sshConfig'
  | 'ignoreFile'
  | 'privateKey'
  | 'agent'
  | 'environment'
  | 'remoteSetting';

export interface ConfigAccess {
  kind: ConfigAccessKind;
  // The exact value that is read or used: a path as it is passed to the file
  // system (it can be relative to the folder of the process), the folder of a
  // context, the agent of a connection, the name of an environment variable or
  // of a remote. Never the content of a file or the value of a variable.
  target: string;
  // Set for a `privateKeyPath` of a hop: the key is read on the connection
  // that precedes the hop, not on this machine.
  onPrecedingHop?: true;
}

// Called before each access that a config asks for, while it is resolved. It
// throws to refuse the access: the error reaches the caller unchanged, and
// nothing is read. Keys and agents are used later, by the connection.
export interface ConfigAccessPolicy {
  check(access: ConfigAccess): void;
}

// The services that the resolution of a config uses.
export interface ConfigPorts {
  logger: Logger;
  settings: Settings;
  fileCache: FileCache;
  configAccess: ConfigAccessPolicy;
}

// The server of one SSH connection, as ssh2 reaches it: the configured name
// (never the resolved address) and the port.
export interface HostKeyEndpoint {
  host: string;
  port: number;
}

export type HostKeyVerdict =
  | { trusted: true }
  | {
      trusted: false;
      code: 'HOST_KEY_UNKNOWN' | 'HOST_KEY_CHANGED' | 'TRUST_STORE_INVALID';
      // Names the server, the key type and fingerprint; never a secret.
      message: string;
    };

// Decides whether the host key that a server presents is trusted. Called during
// the key exchange of each SSH connection, before any authentication.
export interface HostKeyVerifier {
  verify(endpoint: HostKeyEndpoint, key: Buffer): HostKeyVerdict;
}

// Whether the SSH connections verify the host keys.
export interface HostKeyPolicy {
  // The verifier of a new SSH connection, or undefined when the host keys are
  // not verified. Read each time a file service needs a connection.
  verifier(): HostKeyVerifier | undefined;
  // Called when an SSH connection opens without verification.
  unverified?(): void;
}

// A text document that the editor holds open.
export interface OpenDocument {
  readonly fileName: string;
  readonly isClosed: boolean;
  // Whether it has changes that are not saved.
  readonly isDirty: boolean;
  // Resolves with whether the document was saved.
  save(): PromiseLike<boolean>;
}

// The documents that the editor holds open, read each time they are needed.
// A program without an editor has none.
export interface DocumentHost {
  openDocuments(): readonly OpenDocument[];
}

// The services of a file service and of the connections that it opens.
export interface ServicePorts extends ConfigPorts {
  secretPrompt: SecretPrompt;
  connectionIndicator: ConnectionIndicator;
  // The profile that a file service uses when none is given.
  activeProfile(): string | null;
  // Without it, the host keys are not verified.
  hostKeys?: HostKeyPolicy;
  // Saved before their upload, and kept by a sync when they have changes.
  documents: DocumentHost;
  // The connections that the file service opens and releases.
  session: ConnectionSession;
}
