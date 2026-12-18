/**
 * 存储 SPI 与节点模型（对应 Android 端 RootFs / FsNode）。
 * 协议路由只依赖这些接口，不接触 HarmonyOS 文件 API。
 */

export class FsNode {
  /** 平台内部定位标识（HarmonyOS 实现里是绝对路径） */
  locator: string;
  /** 所属共享根的 URI（仅根节点有值） */
  uri: string;
  name: string;
  mime: string;
  /** 字节数；目录为 0；未知为 -1 */
  size: number;
  mtimeMs: number | null;
  isDir: boolean;

  constructor(locator: string, name: string, isDir: boolean, size: number, mtimeMs: number | null,
    mime: string = '', uri: string = '') {
    this.locator = locator;
    this.name = name;
    this.isDir = isDir;
    this.size = isDir ? 0 : size;
    this.mtimeMs = mtimeMs;
    this.mime = mime;
    this.uri = uri;
  }
}

export interface RootFs {
  rootNode(): FsNode;

  children(dir: FsNode): FsNode[];

  /** relative 为相对共享根内部的路径段；任何情况下都不得越出根目录 */
  resolve(relative: string[]): FsNode | null;

  readRange(node: FsNode, offset: number, maxBytes: number): Uint8Array;

  /** M3 writes: 写入实现；是否放行由路由层按根的 writeMode 决定（deny → 403） */
  writeFile(relative: string[], data: Uint8Array, overwrite: boolean): FsNode;

  mkdir(relative: string[], parents: boolean): FsNode;

  move(from: string[], to: string[], overwrite: boolean): FsNode;
}

/**
 * 文件夹权限档位（协议 v0.3 扩展）：
 *  - allow：直接允许，不再询问；
 *  - ask：每次（首次）操作前在手机上弹窗询问，允许后在短时间内放行同一文件夹；
 *  - deny：禁止，直接返回 403。
 */
export type PermissionMode = 'allow' | 'ask' | 'deny';

/** 一个可访问文件夹，对外暴露为虚拟根 /<alias> */
export class ServedRoot {
  alias: string;
  name: string;
  fs: RootFs;
  /** 读取权限：默认允许 */
  readMode: PermissionMode;
  /** 写入权限：默认禁止（遵循最小权限） */
  writeMode: PermissionMode;

  constructor(alias: string, name: string, fs: RootFs, readMode: PermissionMode = 'allow',
    writeMode: PermissionMode = 'deny') {
    this.alias = alias;
    this.name = name;
    this.fs = fs;
    this.readMode = readMode;
    this.writeMode = writeMode;
  }

  /** 兼容旧字段：写入权限不是「禁止」即视为可写；可写根默认免审批，安全规则为「询问」时才确认 */
  isWritable(): boolean {
    return this.writeMode !== 'deny';
  }
}
