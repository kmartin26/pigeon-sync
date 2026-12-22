// `pigeon doctor`: checks one target from its configuration to its remote
// folder, without writing anything anywhere: configuration, protocol,
// destination policy, trust store, credentials and connection (connected.ts),
// then the remote path. This module does not load ssh2: connected.ts requires
// connection.ts once the destination policy allows the destination.
import { ConnectedCommandSpec, ConnectedContext, FinalResult, FinalStep, runConnected, withDeadline } from './connected';
import { CliError, EXIT_CONFIG, EXIT_NETWORK, EXIT_OK } from './errors';
import { Output } from './output';

export type DoctorContext = ConnectedContext;

// The remote path, by lstat only, within the timeout of the configuration.
async function remotePathStep({ config, remoteFs, settled }: FinalStep): Promise<FinalResult> {
  const connector: typeof import('./connection') = require('./connection');
  const state = await settled(
    withDeadline(
      connector.inspectRemotePath(remoteFs, config.remotePath),
      config.connectTimeout,
      () => new CliError('CONNECTION_TIMEOUT', 'The server did not answer the read of the remote path in time.', EXIT_NETWORK)
    )
  );
  if (state === 'not-folder') {
    throw new CliError('REMOTE_PATH_NOT_FOLDER', 'The remote path is not a folder: a file, a link or another type.', EXIT_CONFIG);
  }
  if (state === 'missing') {
    return {
      warning: new CliError('REMOTE_PATH_MISSING', 'The remote path does not exist yet: a first upload will create it.', EXIT_OK),
    };
  }
  return {};
}

export const doctorSpec: ConnectedCommandSpec = { command: 'doctor', finalCheck: 'remotePath', run: remotePathStep };

export function runDoctor(context: DoctorContext): Promise<Output> {
  return runConnected(context, doctorSpec);
}
