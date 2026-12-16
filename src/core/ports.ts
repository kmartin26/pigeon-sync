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

// The services of a file service and of the connections that it opens.
export interface ServicePorts {
  logger: Logger;
  secretPrompt: SecretPrompt;
  connectionIndicator: ConnectionIndicator;
}
