jest.mock('fs');

const { vol } = require('memfs');
const { readConfigsFromFile } = require('../../src/modules/config');

const CONFIG_FILE = '/workspace/.vscode/sftp.json';
const NOT_VALID = `${CONFIG_FILE} is not valid JSON`;

function write(text) {
  vol.fromJSON({ [CONFIG_FILE]: text });
}

async function parseError(text) {
  write(text);
  const error = await readConfigsFromFile(CONFIG_FILE).then(
    () => {
      throw new Error('the config was read');
    },
    e => e
  );
  expect(error).toBeInstanceOf(SyntaxError);
  expect(error.cause).toBeUndefined();
  return error;
}

// No part of the file in the message or the stack, whatever V8 quotes.
function expectNoContent(error, ...parts) {
  parts.forEach(part => {
    expect(error.message).not.toContain(part);
    expect(error.stack).not.toContain(part);
  });
}

afterEach(() => {
  vol.reset();
});

describe('a config file that is not valid JSON', () => {
  test('a value without quotes', async () => {
    const error = await parseError('{"host": "example.com", "password": hunter2-fake-secret}');

    expectNoContent(error, 'hunter2', 'password', 'example.com');
    expect(error.message).toMatch(new RegExp(`^${NOT_VALID}( \\(line \\d+, column \\d+\\))?\\.$`));
  });

  test('a property name without quotes', async () => {
    const error = await parseError('{password: "short-fake-secret"}');

    expectNoContent(error, 'short-fake-secret', 'password');
    expect(error.message).toBe(`${NOT_VALID} (line 1, column 2).`);
  });

  test('a trailing comma', async () => {
    const error = await parseError('{"password": "trailing-fake-secret",}');

    expectNoContent(error, 'trailing-fake-secret', 'password');
    expect(error.message).toBe(`${NOT_VALID} (line 1, column 37).`);
  });

  test('a missing brace', async () => {
    const error = await parseError('{"password": "brace-fake-secret"');

    expectNoContent(error, 'brace-fake-secret', 'password');
    expect(error.message).toBe(`${NOT_VALID} (line 1, column 33).`);
  });

  test('an empty file', async () => {
    const error = await parseError('');

    expect(error.message).toBe(`${NOT_VALID}.`);
  });

  test('a BOM, CRLF line ends and a character outside the BMP', async () => {
    const error = await parseError(
      '\uFEFF{\r\n  "name": "\u{1F600}",\r\n  "password": "crlf-fake-secret",\r\n}'
    );

    expectNoContent(error, 'crlf-fake-secret', 'password', '\u{1F600}');
    expect(error.message).toBe(`${NOT_VALID} (line 4, column 1).`);
  });

  test('carriage returns alone end the lines too', async () => {
    const error = await parseError('{\r"password": "cr-fake-secret",\r}');

    expectNoContent(error, 'cr-fake-secret', 'password');
    expect(error.message).toBe(`${NOT_VALID} (line 3, column 1).`);
  });

  test('a short file that V8 quotes whole, with a text that looks like a position', async () => {
    const error = await parseError('\n{"p":at position 19');

    expectNoContent(error, 'at position', '"p"');
    expect(error.message).toBe(`${NOT_VALID}.`);
  });
});

describe('a config file that can be read', () => {
  test('a config, with the default values', async () => {
    write('{"host": "example.com", "username": "user", "remotePath": "/remote"}');

    const [config] = await readConfigsFromFile(CONFIG_FILE);

    expect(config).toMatchObject({
      host: 'example.com',
      username: 'user',
      remotePath: '/remote',
      protocol: 'sftp',
    });
  });

  test('a list of configs after a BOM', async () => {
    write('\uFEFF[{"name": "a", "host": "a"}, {"name": "b", "host": "b"}]');

    const configs = await readConfigsFromFile(CONFIG_FILE);

    expect(configs.map(config => config.name)).toEqual(['a', 'b']);
    expect(configs[1].protocol).toBe('sftp');
  });

  test('a missing file keeps its error', async () => {
    await expect(readConfigsFromFile(CONFIG_FILE)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
