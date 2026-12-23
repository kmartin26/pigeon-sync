// The messages of `pigeon mcp`. The codes are those of the command line
// interface. A message of the command line interface that names an option, a
// command, a value or a path that a client does not need is replaced here; the
// others are listed as neutral. A code in neither list gives a fixed message:
// a new code never reaches a client with a text that nobody looked at.

const REPLACED: { [code: string]: string } = {
  ACCESS_REFUSED:
    'The configuration names a file, a folder, an environment variable or an SSH agent that Pigeon does not use: only the workspace and the SSH files of the user are read.',
  CANCELLED: 'The call was cancelled.',
  CONFIG_INVALID_JSON: 'The .vscode/sftp.json of the workspace is not valid JSON.',
  CONFIG_NOT_FOUND: 'The workspace has no .vscode/sftp.json.',
  CONFIG_UNREADABLE: 'The .vscode/sftp.json of the workspace cannot be read: it must be a regular file inside the workspace, of 1 MiB at most.',
  CONTEXT_NOT_FOUND: 'No valid target of the workspace has this context. Use a context that list_targets gives.',
  DESTINATION_NOT_ALLOWED:
    'The destination policy of the user does not allow this destination. Only the user can allow it, outside this server.',
  HOST_KEY_CHANGED:
    'The server presented another host key than the trusted one. Only the user can check it and change the trusted key, outside this server.',
  HOST_KEY_UNKNOWN: 'The host key of a server is not trusted. Only the user can check it and trust it, outside this server.',
  PATH_INVALID:
    'A path is not valid: give paths relative to the local folder of the target, with "/" separators, without empty part, "." or "..".',
  POLICY_INSIDE_WORKSPACE: 'The destination policy of the user is inside a workspace of this server: it is not used.',
  POLICY_INVALID: 'The destination policy of the user cannot be used. Only the user can correct it, outside this server.',
  PROFILE_NOT_FOUND: 'No target of the workspace has this profile. Use a profile that list_targets gives.',
  PROTOCOL_UNSUPPORTED: 'The target does not use SFTP: only SFTP servers are supported.',
  SERVER_BUSY: 'Too many calls are in progress. Try again once some of them have ended.',
  SSH_CONFIG_MISSING: 'The SSH config file that the configuration names does not exist.',
  TARGET_AMBIGUOUS: 'The call must choose exactly one target. Give the context and the profile of one target of list_targets.',
  TRUST_STORE_INVALID: 'The trust store of the user cannot be used. Only the user can correct it, outside this server.',
  WORKSPACE_CHANGED: 'The folder of the workspace changed since the server started. The user has to start the server again.',
  WORKSPACE_NOT_ALLOWED: 'This server does not serve this workspace. Use an identifier that list_targets gives.',
  WORKSPACE_NOT_FOUND: 'The folder of the workspace cannot be read.',
};

// Their messages quote no value and no path, and name no option.
const NEUTRAL = new Set([
  'ARGUMENTS_INVALID',
  'AUTH_FAILED',
  'AUTH_INTERACTIVE_REQUIRED',
  'CONFIG_CONFLICT',
  'CONFIG_INVALID',
  'CONFIG_UNSUPPORTED',
  'CONNECTION_LOST',
  'CONNECTION_TIMEOUT',
  'CREDENTIALS_INVALID',
  'CREDENTIALS_UNSUPPORTED',
  'HOP_CHAIN_UNSUPPORTED',
  'INTERNAL_ERROR',
  'LOCAL_UNREADABLE',
  'NETWORK_ERROR',
  'PLAN_CONFLICT',
  'PLAN_PROBLEMS',
  'REMOTE_CHANGED',
  'REMOTE_PATH_MISSING',
  'REMOTE_PATH_NOT_FOLDER',
  'REMOTE_PATH_UNREADABLE',
  'REMOTE_UNREADABLE',
  'REMOTE_UNSUPPORTED',
  'RESOLUTION_WARNING',
  'RESULT_TOO_LARGE',
  'SFTP_UNAVAILABLE',
]);

export const DEFAULT_MESSAGE = 'The operation failed.';

const hasOwn = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

export function mcpMessage(code: string, message: string): string {
  if (hasOwn(REPLACED, code)) {
    return REPLACED[code];
  }
  return NEUTRAL.has(code) ? message : DEFAULT_MESSAGE;
}

export function isKnownCode(code: string): boolean {
  return hasOwn(REPLACED, code) || NEUTRAL.has(code);
}

const CONFLICT = 'The local and remote trees conflict at a path of the plan.';

// A conflict of the planner names the paths of the plan, under its two roots:
// kept as long as it names no other absolute path.
export function conflictMessage(message: string, roots: string[]): string {
  const rest = roots.reduce((text, root) => text.split(`${root.replace(/\/$/, '')}/`).join('./'), message);
  return /(^|[\s"'(])\//.test(rest) ? CONFLICT : message;
}
