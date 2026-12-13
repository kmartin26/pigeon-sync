const { execFileSync } = require('child_process');
const { compose, waitForServers } = require('./servers');

module.exports = async function globalSetup() {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore' });
  } catch (error) {
    throw new Error('The integration suite needs a running Docker engine.');
  }
  compose('up', '--detach', '--force-recreate', '--renew-anon-volumes');
  try {
    await waitForServers();
  } catch (error) {
    compose('down', '--volumes', '--remove-orphans');
    throw error;
  }
};
