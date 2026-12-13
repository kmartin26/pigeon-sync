const { compose } = require('./servers');

module.exports = async function globalTeardown() {
  if (process.env.PIGEON_IT_KEEP_SERVERS !== '1') {
    compose('down', '--volumes', '--remove-orphans');
  }
};
