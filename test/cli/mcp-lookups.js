// Preloaded by test/cli/mcp-dns.js in the server under test: writes the
// largest number of address lookups in progress to the file named by
// PIGEON_LOOKUPS, each time that it grows.
'use strict';

const fs = require('fs');

let most = 0;
setInterval(() => { // DevSkim: ignore DS172411
  const lookups = process.getActiveResourcesInfo().filter(name => name === 'GetAddrInfoReqWrap').length;
  if (lookups > most) {
    most = lookups;
    fs.writeFileSync(process.env.PIGEON_LOOKUPS, String(most));
  }
}, 10).unref();
