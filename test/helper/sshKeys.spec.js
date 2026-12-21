// The key pairs of the tests: ssh2 reads both halves of every pair given.
const { utils } = require('ssh2');
const { generateKeyPair } = require('./sshKeys');

const realGenerate = utils.generateKeyPairSync.bind(utils);

// A pair that ssh2 writes with a 31-byte public key: about one ed25519 pair in
// 256, so a few thousand attempts find one.
function unreadablePair() {
  for (let attempt = 0; attempt < 20000; attempt += 1) {
    const pair = realGenerate('ed25519');
    if (Buffer.from(pair.public.split(' ')[1], 'base64').length !== 51) {
      return pair;
    }
  }
  throw new Error('No unreadable pair found.');
}

describe('generateKeyPair', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('ssh2 reads neither half of a pair whose public key lost a byte', () => {
    const pair = unreadablePair();
    expect(utils.parseKey(pair.private)).toBeInstanceOf(Error);
  });

  test('generates a pair again until ssh2 reads both halves', () => {
    const bad = unreadablePair();
    const spy = jest.spyOn(utils, 'generateKeyPairSync').mockReturnValueOnce(bad).mockReturnValueOnce(bad);
    spy.mockImplementation(realGenerate);
    const pair = generateKeyPair('ed25519');
    expect(spy).toHaveBeenCalledTimes(3);
    expect(pair).not.toBe(bad);
    expect(utils.parseKey(pair.private).getPublicSSH().toString('base64')).toBe(pair.public.split(' ')[1]);
  });

  test('reads an encrypted private key with its passphrase', () => {
    const options = { passphrase: 'fake-passphrase', cipher: 'aes256-ctr', rounds: 1 };
    const pair = generateKeyPair('ed25519', options);
    expect(utils.parseKey(pair.private)).toBeInstanceOf(Error);
    expect(utils.parseKey(pair.private, options.passphrase).type).toBe('ssh-ed25519');
  });

  test('keeps the type and the size asked for', () => {
    expect(generateKeyPair('ecdsa', { bits: 384 }).public).toMatch(/^ecdsa-sha2-nistp384 /);
  });

  test('gives up after a bounded number of attempts', () => {
    const bad = unreadablePair();
    const spy = jest.spyOn(utils, 'generateKeyPairSync').mockReturnValue(bad);
    expect(() => generateKeyPair('ed25519')).toThrow('ssh2 generated no readable ed25519 key pair in 20 attempts.');
    expect(spy).toHaveBeenCalledTimes(20);
  });
});
