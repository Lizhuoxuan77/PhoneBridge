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

  /** M3 writes: read-only roots throw ProtocolError(400 read_only); router checks root.writable first. */
  writeFile(relative: string[], data: Uint8Array, overwrite: boolean): FsNode;

  mkdir(relative: string[], parents: boolean): FsNode;

  move(from: string[], to: string[], overwrite: boolean): FsNode;
}

/** 一个共享目录，对外暴露为虚拟根 /<alias> */
export class ServedRoot {
  alias: string;
  name: string;
  fs: RootFs;
  writable: boolean;

  constructor(alias: string, name: string, fs: RootFs, writable: boolean = false) {
    this.alias = alias;
    this.name = name;
    this.fs = fs;
    this.writable = writable;
  }
}

/** 持久化的共享目录配置（HarmonyOS 端以 Picker 返回的目录 URI 作为授权句柄） */
export class SharedRootSpec {
  uri: string;
  name: string;
  alias: string;

  constructor(uri: string, name: string, alias: string) {
    this.uri = uri;
    this.name = name;
    this.alias = alias;
  }
}
