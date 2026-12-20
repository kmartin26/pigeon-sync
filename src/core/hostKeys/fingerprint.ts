import { createHash } from 'crypto';

// The fingerprint of a public key blob, in the format of OpenSSH
// (`ssh-keygen -l`): "SHA256:" and the base64 of its SHA-256 digest, without
// the final padding.
export function fingerprintOf(blob: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
}

const FINGERPRINT = /^SHA256:([A-Za-z0-9+/]{43})=?$/;

// The canonical form of a SHA-256 fingerprint written by a user, or null when
// the text is not one (an MD5 or hexadecimal fingerprint included).
export function parseFingerprint(text: string): string | null {
  const match = FINGERPRINT.exec(text);
  if (!match) {
    return null;
  }
  const digest = Buffer.from(`${match[1]}=`, 'base64');
  // A last character with unused bits set does not encode the same digest.
  if (digest.length !== 32 || digest.toString('base64') !== `${match[1]}=`) {
    return null;
  }
  return `SHA256:${match[1]}`;
}

// The type that a public key blob names at its start (an SSH string), or null.
export function keyTypeOf(blob: Buffer): string | null {
  if (blob.length < 4) {
    return null;
  }
  const length = blob.readUInt32BE(0);
  if (length < 1 || length > 64 || 4 + length > blob.length) {
    return null;
  }
  const type = blob.toString('latin1', 4, 4 + length);
  return /^[\x21-\x7e]+$/.test(type) ? type : null;
}
