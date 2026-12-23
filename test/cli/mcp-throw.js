// Preloaded by test/cli/mcp-qualification.js in the server under test: SIGUSR2
// throws an error that no call explains, with a text that must not be shown.
'use strict';

process.on('SIGUSR2', () => {
  throw new Error(process.env.PIGEON_THROW_TEXT);
});
