import * as fse from 'fs-extra';
import * as path from 'path';
import { CONFIG_PATH } from '../../constants';

const defaultConfig = {
  // common
  // name: undefined,
  remotePath: './',
  uploadOnSave: false,
  useTempFile: false,
  openSsh: false,
  downloadOnOpen: false,
  ignore: [],
  // ignoreFile: undefined,
  // watcher: {
  //   files: false,
  //   autoUpload: false,
  //   autoDelete: false,
  // },
  concurrency: 4,
  // limitOpenFilesOnRemote: false

  protocol: 'sftp',

  // server common
  // host,
  // port,
  // username,
  // password,
  connectTimeout: 10 * 1000,

  // sftp
  // agent,
  // privateKeyPath,
  // localPrivateKeyPath,
  // passphrase,
  interactiveAuth: false,
  // algorithms,

  // ftp
  secure: false,
  // secureOptions,
  // passive: false,
  remoteTimeOffsetInHours: 0,

  remoteExplorer: {
    order: 0,
  },
};

function mergedDefault(config) {
  return {
    ...defaultConfig,
    ...config,
  };
}

// The values of an entry of sftp.json once the defaults are applied, as
// readConfigsFromFile gives them. For a program that reads the file itself and
// checks the shape of each entry first.
export function withConfigDefaults(config: object): any {
  return mergedDefault(config);
}

export function getConfigPath(basePath) {
  return path.join(basePath, CONFIG_PATH);
}

// The location that ends a V8 message of `JSON.parse`, such as `in JSON at
// position 28 (line 1 column 29)`. Only this suffix is read: the rest of the
// message can quote the file.
const JSON_ERROR_POSITION = / in JSON at position (\d+)(?: \(line \d+ column \d+\))?$/;

// The line and the column, from 1, of an offset in a text. Like V8, a line
// ends with CRLF, CR or LF.
function locate(text: string, offset: number): string {
  const lines = text.slice(0, offset).split(/\r\n|\r|\n/);
  return ` (line ${lines.length}, column ${lines[lines.length - 1].length + 1})`;
}

// Parses the text of a config file. The error of an invalid file names the
// file and the place of the error, never its content: the V8 message can quote
// the text, credentials included, and is not kept.
export function parseConfigText(configPath: string, text: string): any {
  const content = text.replace(/^\uFEFF/, '');
  try {
    return JSON.parse(content);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    const match = JSON_ERROR_POSITION.exec(error.message);
    const offset = match ? Number(match[1]) : NaN;
    const where = offset >= 0 && offset <= content.length ? locate(content, offset) : '';
    throw new SyntaxError(`${configPath} is not valid JSON${where}.`);
  }
}

export async function readConfigsFromFile(configPath): Promise<any[]> {
  const config = parseConfigText(configPath, await fse.readFile(configPath, 'utf8'));
  const configs = Array.isArray(config) ? config : [config];
  return configs.map(mergedDefault);
}

export function tryLoadConfigs(workspace): Promise<any[]> {
  const configPath = getConfigPath(workspace);
  return fse.pathExists(configPath).then(
    exist => {
      if (exist) {
        return readConfigsFromFile(configPath);
      }
      return [];
    },
    _ => []
  );
}
