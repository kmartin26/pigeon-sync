import { HostKeyEndpoint, HostKeyVerdict, HostKeyVerifier } from '../ports';
import { hostKeyEndpoint } from './endpoint';
import { fingerprintOf, keyTypeOf } from './fingerprint';
import { keysOf } from './knownHosts';
import { readTrustStore, TrustStoreError } from './store';

function presented(key: Buffer): string {
  return `the ${keyTypeOf(key) || 'unknown'} key with the fingerprint ${fingerprintOf(key)}`;
}

// Compares the key that a server presents with the keys of the trust store,
// read again at each call. Every error refuses the key.
export function verifyHostKey(file: string, endpoint: HostKeyEndpoint, key: Buffer): HostKeyVerdict {
  const name = hostKeyEndpoint(endpoint.host, endpoint.port);
  if (name === null) {
    return {
      trusted: false,
      code: 'HOST_KEY_UNKNOWN',
      message: 'The host key cannot be verified: the trust store cannot name this server.',
    };
  }
  let keys;
  try {
    keys = keysOf(readTrustStore(file), name);
  } catch (error) {
    return {
      trusted: false,
      code: 'TRUST_STORE_INVALID',
      message: error instanceof TrustStoreError ? error.message : `The trust store ${file} cannot be used.`,
    };
  }
  const type = keyTypeOf(key);
  const sameType = keys.filter(trusted => trusted.type === type);
  if (sameType.some(trusted => trusted.blob.equals(key))) {
    return { trusted: true };
  }
  if (sameType.length > 0) {
    return {
      trusted: false,
      code: 'HOST_KEY_CHANGED',
      message:
        `The host key of ${name} has changed: the server presented ${presented(key)}, ` +
        `which differs from the key trusted in ${file}. Someone could be impersonating the server. ` +
        'If the change is expected, verify the new fingerprint independently, then trust it with pigeon trust --replace.',
    };
  }
  const otherTypes = Array.from(new Set(keys.map(trusted => trusted.type)));
  return {
    trusted: false,
    code: 'HOST_KEY_UNKNOWN',
    message:
      `The host key of ${name} is not trusted: the server presented ${presented(key)}. ` +
      `Verify this fingerprint independently, then add the key to ${file} (pigeon trust).` +
      (otherTypes.length > 0
        ? ` The trust store has a key of type ${otherTypes.join(', ')} for this server: ` +
          'restrict the host key type that is negotiated (algorithms.serverHostKey, or --key-type for pigeon trust).'
        : ''),
  };
}

export function createStoreVerifier(file: string): HostKeyVerifier {
  return {
    verify(endpoint, key) {
      try {
        return verifyHostKey(file, endpoint, key);
      } catch (error) {
        return { trusted: false, code: 'TRUST_STORE_INVALID', message: 'The host key could not be verified.' };
      }
    },
  };
}
