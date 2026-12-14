jest.mock('vscode', () => ({
  window: { showInformationMessage: jest.fn() },
}));

jest.mock('../../src/logger', () => ({
  __esModule: true,
  default: { trace: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('../../src/helper', () => ({
  reportError: jest.fn(),
}));

jest.mock('../../src/fileHandlers', () => ({
  handleCtxFromUri: jest.fn(),
  allHandleCtxFromUri: jest.fn(),
}));

const { reportError } = require('../../src/helper');
const { allHandleCtxFromUri } = require('../../src/fileHandlers');
const { createFileMultiCommand } = require('../../src/commands/abstract/createCommand');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

describe('a command for all profiles', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  test('waits for every profile and reports the error of each one', async () => {
    const first = new Error('Permission denied on dev');
    const second = new Error('Connection refused on prod');
    const prod = deferred();
    allHandleCtxFromUri.mockReturnValue([{ name: 'dev' }, { name: 'prod' }]);
    const handleFile = jest.fn(ctx => (ctx.name === 'dev' ? Promise.reject(first) : prod.promise));
    const Command = createFileMultiCommand({
      id: 'test.command',
      name: 'test command',
      handleFile,
      getFileTarget: uri => uri,
    });

    let isDone = false;
    const running = new Command().run({ fsPath: '/proj/a.js' }).then(() => {
      isDone = true;
    });
    await settle();

    expect(handleFile).toHaveBeenCalledTimes(2);
    expect(reportError).toHaveBeenCalledWith(first);
    expect(isDone).toBe(false);

    prod.reject(second);
    await running;

    expect(reportError).toHaveBeenCalledWith(second);
    expect(reportError).toHaveBeenCalledTimes(2);
  });

  test('reports an error that comes before the profiles', async () => {
    const error = new Error('Config Not Found.');
    allHandleCtxFromUri.mockImplementation(() => {
      throw error;
    });
    const Command = createFileMultiCommand({
      id: 'test.command',
      name: 'test command',
      handleFile: jest.fn(),
      getFileTarget: uri => uri,
    });

    await new Command().run({ fsPath: '/proj/a.js' });

    expect(reportError).toHaveBeenCalledWith(error);
  });
});
