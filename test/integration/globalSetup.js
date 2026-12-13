const { execFileSync } = require('child_process');
const { compose, waitForServers } = require('./servers');

module.exports = async function globalSetup() {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore' });
  } catch (error) {
    throw new Error('The integration suite needs a running Docker engine.');
  }
  // Jest does not run the teardown when the setup fails: remove what a
  // partial start left.
  try {
    compose('up', '--detach', '--force-recreate', '--renew-anon-volumes');
    await waitForServers();
  } catch (error) {
    compose('down', '--volumes', '--remove-orphans');
    throw error;
  }
};
