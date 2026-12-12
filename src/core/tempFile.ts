import * as crypto from 'crypto';

// A download that replaces a local file writes a temporary file beside it.
// Its name is reserved: the syncs leave it out and the watcher ignores it.
const TEMP_NAME = /^\..+\.pigeon-[0-9a-f]{12}\.tmp$/;

export function createTempName(name: string): string {
  return `.${name}.pigeon-${crypto.randomBytes(6).toString('hex')}.tmp`;
}

export function isTempName(name: string): boolean {
  return TEMP_NAME.test(name);
}
