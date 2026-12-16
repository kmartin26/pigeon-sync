import { Uri } from 'vscode';
import app from '../app';
import { FileService, ServiceConfig, IgnoreFn } from '../core';
import UResource from '../modules/uResource';
import {
  isConfigFile,
  isConfigTransfer,
  realLocalPath,
  configFileError,
} from '../core/configFile';
import logger from '../logger';
import { TransferIncompleteError } from '../helper';
import { getFileService } from '../modules/serviceManager';

interface FileHandlerConfig {
  _?: boolean;
}

export interface FileHandlerContext {
  target: UResource;
  fileService: FileService;
  config: ServiceConfig;
}

type FileHandlerContextMethod<R = void> = (this: FileHandlerContext) => R;
type FileHandlerContextMethodArg1<A, R = void> = (this: FileHandlerContext, a: A) => R;

interface FileHandlerOption<T> {
  name: string;
  handle: FileHandlerContextMethodArg1<T, Promise<any>>;
  afterHandle?: FileHandlerContextMethod;
  config?: FileHandlerConfig;
  transformOption?: FileHandlerContextMethod<T>;
}

export function handleCtxFromUri(uri: Uri): FileHandlerContext {
  const fileService = getFileService(uri);
  if (!fileService) {
    if (uri.toString(true) == "file:///${command:sftp.sync.remoteToLocal}") {
      throw '';
    } else {
      throw new Error(`Config Not Found. (${uri.toString(true)})`);
    }
  }
  const config = fileService.getConfig();
  const target = UResource.from(uri, {
    localBasePath: fileService.baseDir,
    remoteBasePath: config.remotePath,
    remoteId: fileService.id,
    remote: {
      host: config.host,
      port: config.port,
    },
  });

  return {
    fileService,
    config,
    target,
  };
}

export function allHandleCtxFromUri(uri: Uri): Array<FileHandlerContext> {
  const fileService = getFileService(uri);
  if (!fileService) {
    if (uri.toString(true) == "file:///${command:sftp.sync.remoteToLocal}") {
      throw '';
    } else {
      throw new Error(`Config Not Found. (${uri.toString(true)})`);
    }
  }

  const configArr = fileService.getAllConfig();

  return configArr.map(config => {
    const target = UResource.from(uri, {
      localBasePath: fileService.baseDir,
      remoteBasePath: config.remotePath,
      remoteId: fileService.id,
      remote: {
        host: config.host,
        port: config.port,
      },
    });

    return {
      fileService,
      config,
      target,
    };
  })
}

export default function createFileHandler<T>(
  handlerOption: FileHandlerOption<T>
): (ctx: FileHandlerContext | Uri, option?: Partial<T>) => Promise<void> {
  async function fileHandle(ctx: Uri | FileHandlerContext, option?: T) {
    const handleCtx = ctx instanceof Uri ? handleCtxFromUri(ctx) : ctx;
    const { target } = handleCtx;

    const invokeOption = handlerOption.transformOption
      ? handlerOption.transformOption.call(handleCtx)
      : {};
    if (option) {
      Object.assign(invokeOption, option);
    }

    // The config files are never transferred, even by the commands that do not
    // apply the ignore setting (`ignore: null`), whichever end of the transfer
    // they are.
    if ('ignore' in invokeOption) {
      const ignore = invokeOption.ignore;
      const realLocalFsPath = await realLocalPath(target.localFsPath);
      if (isConfigTransfer(target.localFsPath, target.remoteFsPath, realLocalFsPath)) {
        if (!ignore) {
          throw configFileError(target.localFsPath);
        }
        return;
      }
      invokeOption.ignore = (...args: Parameters<IgnoreFn>) =>
        isConfigFile(args[0]) || (!!ignore && ignore(...args));
    }

    if (invokeOption.ignore && invokeOption.ignore(target.localFsPath, 'local')) {
      return;
    }

    logger.trace(`handle ${handlerOption.name} for`, target.localFsPath);

    app.sftpBarItem.startSpinner();
    // The other files of an incomplete transfer may have been transferred.
    let incomplete: TransferIncompleteError | undefined;
    try {
      try {
        await handlerOption.handle.call(handleCtx, invokeOption);
      } catch (error) {
        if (!(error instanceof TransferIncompleteError)) {
          throw error;
        }
        incomplete = error;
      }
    // } catch (error) {
    //   reportError(error, `when ${handlerOption.name} ${target.localFsPath}`);
    //   Object.defineProperty(error, 'reported', {
    //     configurable: false,
    //     enumerable: false,
    //     value: true,
    //   });
    //   throw error;
    } finally {
      app.sftpBarItem.stopSpinner();
    }
    if (handlerOption.afterHandle) {
      handlerOption.afterHandle.call(handleCtx);
    }
    if (incomplete) {
      throw incomplete;
    }
  }

  return fileHandle;
}
