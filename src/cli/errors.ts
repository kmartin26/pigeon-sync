// The exit codes of the command line interface. The codes 4 and 6 are
// reserved for the commands that plan or transfer files.
export const EXIT_OK = 0;
export const EXIT_INTERNAL = 1;
export const EXIT_CONFIG = 2;
// The network, the authentication, a host key or the trust store.
export const EXIT_NETWORK = 3;
// The destination policy refuses the destination, or cannot be used.
export const EXIT_POLICY = 5;
export const EXIT_USAGE = 64;
// A signal stopped a command that connects.
export const EXIT_CANCELLED = 130;

// An error of the command line interface: a stable code, a message written by
// the command line interface itself, and the exit code that it gives. Its
// message never quotes a secret, an argument value or the content of a file.
export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  // Fields that the JSON error document gives besides the code and the
  // message. They name no secret.
  readonly details?: object;

  constructor(code: string, message: string, exitCode: number = EXIT_CONFIG, details?: object) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

export function usageError(message: string): CliError {
  return new CliError('USAGE', message, EXIT_USAGE);
}

// A read or a use that the configuration asks for and that the policy of the
// command line interface refuses.
export function accessRefused(message: string): CliError {
  return new CliError('ACCESS_REFUSED', message);
}
