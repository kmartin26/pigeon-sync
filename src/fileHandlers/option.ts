import { IgnoreFn } from '../core/fileService';

export interface FileHandleOption {
  ignore?: IgnoreFn | null;
}
