// Key pairs generated at test time, so no key is committed.
//
// ssh2 drops a leading zero byte of an ed25519 public key, about once in 256
// keys: the blob then holds a 31-byte key, and ssh2 can read neither the public
// nor the private half. A pair is generated again until ssh2 reads both halves
// and they name the same public key.
const { utils } = require('ssh2');

const ATTEMPTS = 20;

function readable(pair, passphrase) {
  const [type, base64] = pair.public.split(' ');
  const publicKey = utils.parseKey(pair.public);
  const privateKey = utils.parseKey(pair.private, passphrase);
  if (publicKey instanceof Error || privateKey instanceof Error || publicKey.type !== type) {
    return false;
  }
  const blob = Buffer.from(base64, 'base64');
  return blob.equals(publicKey.getPublicSSH()) && blob.equals(privateKey.getPublicSSH());
}

// The same arguments and result as ssh2's utils.generateKeyPairSync.
function generateKeyPair(type, options) {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const pair = utils.generateKeyPairSync(type, options);
    if (readable(pair, options && options.passphrase)) {
      return pair;
    }
  }
  throw new Error(`ssh2 generated no readable ${type} key pair in ${ATTEMPTS} attempts.`);
}

module.exports = { generateKeyPair };
