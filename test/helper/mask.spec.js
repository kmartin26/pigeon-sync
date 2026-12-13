const { inspect } = require('util');
const { maskConfig, maskFtpCommand } = require('../../src/helper/mask');

const MASK = '******';

describe('maskConfig', () => {
  test('masks the credentials at the top level', () => {
    expect(
      maskConfig({
        host: 'example.com',
        port: 22,
        username: 'user',
        password: 'secret',
        passphrase: 'key secret',
        privateKeyPath: '/home/user/.ssh/id_ed25519',
      })
    ).toEqual({
      host: 'example.com',
      port: 22,
      username: MASK,
      password: MASK,
      passphrase: MASK,
      privateKeyPath: '/home/user/.ssh/id_ed25519',
    });
  });

  test('masks the credentials of a hop and of a list of hops', () => {
    const hop = { host: 'bastion', username: 'jump', password: 'hop secret', port: 22 };
    const masked = { host: 'bastion', username: MASK, password: MASK, port: 22 };

    expect(maskConfig({ hop }).hop).toEqual(masked);
    expect(maskConfig({ hop: [hop, { host: 'b', passphrase: 'p' }] }).hop).toEqual([
      masked,
      { host: 'b', passphrase: MASK },
    ]);
  });

  test('masks the credentials of each profile', () => {
    const config = {
      profiles: {
        dev: { host: 'dev', username: 'dev user', password: 'dev secret' },
        prod: { host: 'prod', hop: [{ host: 'bastion', password: 'hop secret' }] },
      },
    };

    expect(maskConfig(config).profiles).toEqual({
      dev: { host: 'dev', username: MASK, password: MASK },
      prod: { host: 'prod', hop: [{ host: 'bastion', password: MASK }] },
    });
  });

  test('masks the key material of the TLS options and keeps the other ones', () => {
    const config = {
      secureOptions: {
        key: '-----BEGIN PRIVATE KEY-----',
        pfx: 'base64',
        passphrase: 'tls secret',
        rejectUnauthorized: false,
        servername: 'ftp.example.com',
      },
    };

    expect(maskConfig(config).secureOptions).toEqual({
      key: MASK,
      pfx: MASK,
      passphrase: MASK,
      rejectUnauthorized: false,
      servername: 'ftp.example.com',
    });
  });

  test('masks a credential at any depth and whatever the case of its key', () => {
    expect(maskConfig({ a: [{ b: { Password: 'secret', PrivateKey: 'pem' } }] })).toEqual({
      a: [{ b: { Password: MASK, PrivateKey: MASK } }],
    });
    expect(maskConfig({ password: { nested: 'secret' } })).toEqual({ password: MASK });
  });

  test('keeps what only tells how to authenticate', () => {
    expect(
      maskConfig({ passphrase: true, interactiveAuth: true, password: null, username: undefined })
    ).toEqual({ passphrase: true, interactiveAuth: true, password: null, username: undefined });
    expect(maskConfig({ interactiveAuth: ['one', 'two'] })).toEqual({
      interactiveAuth: [MASK, MASK],
    });
  });

  test('does not change the config', () => {
    const config = {
      username: 'user',
      password: 'secret',
      hop: [{ host: 'bastion', password: 'hop secret' }],
      profiles: { dev: { password: 'dev secret' } },
    };
    const copy = JSON.parse(JSON.stringify(config));

    maskConfig(config);

    expect(config).toEqual(copy);
  });

  test('keeps a profile named __proto__', () => {
    const config = JSON.parse(
      '{"profiles": {"__proto__": {"host": "proto", "password": "secret"}}}'
    );

    const masked = maskConfig(config);

    expect(Object.keys(masked.profiles)).toEqual(['__proto__']);
    expect(JSON.parse(JSON.stringify(masked))).toEqual(
      JSON.parse('{"profiles": {"__proto__": {"host": "proto", "password": "******"}}}')
    );
  });

  test('stops at a circular list of answers', () => {
    const answers = ['secret'];
    answers.push(answers);

    expect(maskConfig({ interactiveAuth: answers })).toEqual({
      interactiveAuth: [MASK, '[Circular]'],
    });
  });

  test('stops at a circular reference', () => {
    const config = { host: 'example.com', password: 'secret' };
    config.self = config;

    expect(maskConfig(config)).toEqual({
      host: 'example.com',
      password: MASK,
      self: '[Circular]',
    });
  });
});

describe('maskFtpCommand', () => {
  // `ftpClient.ts` logs the commands as they are; the ftp library itself
  // quotes them with `util.inspect`.
  test.each([
    ['PASS secret', `PASS ${MASK}`],
    ['USER user', `USER ${MASK}`],
    ['ACCT account', `ACCT ${MASK}`],
    ['PASS with spaces and \'quotes"', `PASS ${MASK}`],
    [inspect('PASS secret'), `'PASS ${MASK}'`],
    [inspect("PASS it's"), `"PASS ${MASK}"`],
    [inspect('USER user'), `'USER ${MASK}'`],
  ])('masks the argument of %s', (command, expected) => {
    expect(maskFtpCommand(command)).toBe(expected);
  });

  test.each(['CWD /remote/dir', 'LIST', inspect('RETR file.txt'), "'230 Login successful.\\r\\n"])(
    'keeps %s',
    line => {
      expect(maskFtpCommand(line)).toBe(line);
    }
  );
});
