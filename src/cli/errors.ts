// The exit codes of the command line interface. The codes 3 to 6 and 130 are
// reserved for the commands that connect to a server, plan or transfer files.
export const EXIT_OK = 0;
export const EXIT_INTERNAL = 1;
export const EXIT_CONFIG = 2;
export const EXIT_USAGE = 64;

// An error of the command line interface: a stable code, a message written by
// the command line interface itself, and the exit code that it gives. Its
// message never quotes a secret, an argument value or the content of a file.
export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(code: string, message: string, exitCode: number = EXIT_CONFIG) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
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
