import { Client } from 'ssh2';
import { fingerprintOf, keyTypeOf } from './fingerprint';

export interface ProbeOptions {
  host: string;
  port: number;
  // The fingerprint that the user expects (canonical form of parseFingerprint).
  fingerprint: string;
  // The host key algorithms to offer, or undefined for the defaults of ssh2.
  serverHostKey?: string[];
  timeout: number;
  // Receives the debug output of ssh2, for the tests.
  debug?: (line: string) => void;
}

export type ProbeResult =
  | { status: 'match'; type: string; blob: Buffer }
  | { status: 'mismatch'; type: string | null; fingerprint: string }
  | { status: 'error'; reason: 'refused' | 'timeout' | 'handshake' | 'closed' };

function isTimeout(error: any): boolean {
  return !!error && (error.level === 'client-timeout' || error.code === 'ETIMEDOUT');
}

// Reads the host key of a server with a connection limited to the key
// exchange. No authentication happens:
// - the key is accepted by `hostVerifier` only when its fingerprint is the
//   expected one; otherwise ssh2 closes the connection before NEWKEYS;
// - the key counts only at the `handshake` event, once ssh2 has checked the
//   signature of the exchange with it (ssh2/lib/protocol/kex.js, `finish`): a
//   server that shows the public key of another one without its private key
//   does not get there;
// - the socket is destroyed in that event, before ssh2 writes the
//   SERVICE_REQUEST that starts the authentication (ssh2/lib/client.js,
//   `onHandshakeComplete`), and `authHandler` would refuse every method anyway.
// The result comes once the socket is closed, so no late event of the client
// remains.
export function probeHostKey(options: ProbeOptions): Promise<ProbeResult> {
  return new Promise(resolve => {
    const client = new Client();
    let result: ProbeResult | undefined;
    let presented: Buffer | undefined;
    const settle = (value: ProbeResult) => {
      if (result === undefined) {
        result = value;
      }
    };

    client.on('handshake', () => {
      if (presented !== undefined && fingerprintOf(presented) === options.fingerprint) {
        settle({ status: 'match', type: keyTypeOf(presented) || '', blob: presented });
      }
      client.destroy();
    });
    client.on('error', (error: any) => {
      if (presented !== undefined && fingerprintOf(presented) !== options.fingerprint) {
        settle({ status: 'mismatch', type: keyTypeOf(presented), fingerprint: fingerprintOf(presented) });
      } else if (isTimeout(error)) {
        settle({ status: 'error', reason: 'timeout' });
      } else if (error && typeof error.level === 'string' && error.level !== 'client-socket') {
        settle({ status: 'error', reason: 'handshake' });
      } else {
        settle({ status: 'error', reason: 'refused' });
      }
      client.destroy();
    });
    client.on('close', () => {
      settle({ status: 'error', reason: 'closed' });
      resolve(result!);
    });

    try {
      client.connect({
        host: options.host,
        port: options.port,
        // Never sent: the authentication does not start.
        username: 'pigeon-trust',
        readyTimeout: options.timeout,
        authHandler: () => false,
        hostVerifier: (key: Buffer) => {
          if (presented === undefined) {
            presented = Buffer.from(key);
          }
          return fingerprintOf(key) === options.fingerprint;
        },
        ...(options.serverHostKey ? { algorithms: { serverHostKey: options.serverHostKey } } : {}),
        ...(options.debug ? { debug: options.debug } : {}),
      } as any);
    } catch (error) {
      settle({ status: 'error', reason: 'refused' });
      resolve(result!);
    }
  });
}
