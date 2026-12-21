// The key pairs of the tests: ssh2 reads both halves of every pair given.
const { utils } = require('ssh2');
const { generateKeyPair } = require('./sshKeys');

// Pairs that the helper must refuse, made without chance: halves of two
// different pairs, and a pair whose halves ssh2 cannot read.
const first = generateKeyPair('ed25519');
const second = generateKeyPair('ed25519');
const UNREADABLE = [
  ['halves of two pairs', { public: first.public, private: second.private }],
  ['halves that ssh2 cannot read', { public: 'ssh-ed25519 AAAA', private: 'not a key' }],
  ['a public key of another type than it names', { public: `ssh-rsa ${first.public.split(' ')[1]}`, private: first.private }],
];

describe('generateKeyPair', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each(UNREADABLE)('generates a pair again after %s', (name, bad) => {
    const good = { public: second.public, private: second.private };
    const spy = jest.spyOn(utils, 'generateKeyPairSync').mockReturnValueOnce(bad).mockReturnValueOnce(bad).mockReturnValueOnce(good);
    expect(generateKeyPair('ed25519')).toBe(good);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy).toHaveBeenNthCalledWith(3, 'ed25519', undefined);
  });

  test('gives up after a bounded number of attempts', () => {
    const spy = jest.spyOn(utils, 'generateKeyPairSync').mockReturnValue(UNREADABLE[0][1]);
    expect(() => generateKeyPair('ed25519')).toThrow('ssh2 generated no readable ed25519 key pair in 20 attempts.');
    expect(spy).toHaveBeenCalledTimes(20);
  });

  test('gives pairs that ssh2 reads, the private half naming the public one', () => {
    const pair = generateKeyPair('ed25519');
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
});
