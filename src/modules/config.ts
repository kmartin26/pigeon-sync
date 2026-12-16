import * as vscode from 'vscode';
import * as fse from 'fs-extra';
import { reportError } from '../helper';
import { showTextDocument } from '../host';
import { getConfigPath } from '../core/config/parse';

export {
  validateConfig,
  parseConfigText,
  readConfigsFromFile,
  tryLoadConfigs,
} from '../core/config';

// export function getConfig(activityPath: string) {
//   const config = configTrie.findPrefix(normalizePath(activityPath));
//   if (!config) {
//     throw new Error(`(${activityPath}) config file not found`);
//   }

//   return normalizeConfig(config);
// }

export function newConfig(basePath) {
  const configPath = getConfigPath(basePath);

  return fse
    .pathExists(configPath)
    .then(exist => {
      if (exist) {
        return showTextDocument(vscode.Uri.file(configPath));
      }

      return fse
        .outputJson(
          configPath,
          {
            name: 'My Server',
            host: 'localhost', // DevSkim: ignore DS162092
            protocol: 'sftp',
            port: 22,
            username: 'username',
            remotePath: '/',
            uploadOnSave: false,
            useTempFile: false,
            openSsh: false,
            ignore: ['.vscode', '.git', '.DS_Store'],
          },
          { spaces: 4 }
        )
        .then(() => showTextDocument(vscode.Uri.file(configPath)));
    })
    .catch(reportError);
}
