import * as output from '../ui/output';
import logger from '../logger';
import { showErrorMessage } from '../host';

// Some files of a command were not transferred: their transfer failed, was
// cancelled, or never started. The error of each failed transfer is shown when
// it ends, so this one only tells the caller that the command did not succeed.
export class TransferIncompleteError extends Error {
  constructor(readonly notTransferred: number, readonly total: number) {
    super(`${notTransferred} of ${total} file(s) not transferred`);
  }
}

export function reportError(err: Error | string, ctx?: string) {
  // Already shown file by file.
  if (err instanceof TransferIncompleteError) {
    logger.error(err.message, ctx);
    return;
  }

  let errorString: string;
  if (err instanceof Error) {
    errorString = err.message;
    logger.error(`${err.stack}`, ctx);
  } else {
    errorString = err;
    logger.error(errorString, ctx);
  }

  showErrorMessage(errorString, 'Detail').then(result => {
    if (result === 'Detail') {
      output.show();
    }
  });
  return;
}
