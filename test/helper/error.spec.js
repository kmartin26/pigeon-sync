jest.mock('../../src/ui/output', () => ({ show: jest.fn() }));

jest.mock('../../src/logger', () => ({
  __esModule: true,
  default: { error: jest.fn() },
}));

jest.mock('../../src/host', () => ({
  showErrorMessage: jest.fn(() => Promise.resolve()),
}));

const logger = require('../../src/logger').default;
const { showErrorMessage } = require('../../src/host');
const { reportError, TransferIncompleteError } = require('../../src/helper/error');

describe('reportError', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  test('shows an error and logs it', () => {
    const error = new Error('Permission denied');

    reportError(error, 'upload /a');

    expect(showErrorMessage).toHaveBeenCalledWith('Permission denied', 'Detail');
    expect(logger.error).toHaveBeenCalledWith(error.stack, 'upload /a');
  });

  test('only logs an incomplete transfer, whose files were shown one by one', () => {
    const error = new TransferIncompleteError(1, 3);

    reportError(error, 'upload /a');

    expect(error.message).toBe('1 of 3 file(s) not transferred');
    expect(showErrorMessage).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith('1 of 3 file(s) not transferred', 'upload /a');
  });
});
