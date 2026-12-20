import * as output from '../ui/output';
import logger from '../logger';
import { showErrorMessage } from '../host';
import { TransferIncompleteError } from '../core/fileService';

// Defined in the core, which the sync uses too.
export { TransferIncompleteError };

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
