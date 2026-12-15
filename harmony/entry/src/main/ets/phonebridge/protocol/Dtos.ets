import { FsNode } from './Types';

/** 协议 v0.1 响应 DTO（docs/protocol.md §6、§5）。字段顺序与文档示例保持一致。 */

export interface ErrorDetail {
  code: string;
  message: string;
}

export interface ErrorBody {
  error: ErrorDetail;
}

export interface RootInfoJson {
  alias: string;
  name: string;
  path: string;
}

export interface LimitsJson {
  maxTextReadBytes: number;
  maxTextFileBytes: number;
  maxListLimit: number;
  maxSearchLimit: number;
}

export interface InfoJson {
  protoVersion: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  roots: RootInfoJson[];
  limits: LimitsJson;
  timeMs: number;
}

export interface EntryJson {
  path: string;
  name: string;
  kind: string;
  size: number;
  mtimeMs?: number;
  mime?: string;
}

export interface ListJson {
  path: string;
  entries: EntryJson[];
  nextOffset: number | null;
}

export interface SearchJson {
  matches: EntryJson[];
  truncated: boolean;
  visited: number;
}

export interface ReadTextJson {
  path: string;
  encoding: string;
  offset: number;
  bytesRead: number;
  totalSize: number;
  truncated: boolean;
  text: string;
}

export function errorBody(code: string, message: string): ErrorBody {
  return { error: { code: code, message: message } };
}

export function rootInfoJson(alias: string, name: string): RootInfoJson {
  return { alias: alias, name: name, path: '/' + alias };
}

export function entryJson(path: string, name: string, node: FsNode): EntryJson {
  const e: EntryJson = {
    path: path,
    name: name,
    kind: node.isDir ? 'dir' : 'file',
    size: node.isDir ? 0 : Math.max(node.size, 0)
  };
  if (node.mtimeMs !== null && node.mtimeMs !== undefined) {
    e.mtimeMs = node.mtimeMs;
  }
  if (!node.isDir) {
    e.mime = node.mime.length > 0 ? node.mime : 'application/octet-stream';
  }
  return e;
}

export function infoJson(protoVersion: string, deviceId: string, deviceName: string, platform: string,
  roots: RootInfoJson[], timeMs: number): InfoJson {
  return {
    protoVersion: protoVersion,
    deviceId: deviceId,
    deviceName: deviceName,
    platform: platform,
    roots: roots,
    limits: {
      maxTextReadBytes: 262144,
      maxTextFileBytes: 1048576,
      maxListLimit: 1000,
      maxSearchLimit: 500
    },
    timeMs: timeMs
  };
}

export function readTextJson(path: string, offset: number, bytesRead: number, totalSize: number,
  truncated: boolean, text: string): ReadTextJson {
  return {
    path: path,
    encoding: 'utf-8',
    offset: offset,
    bytesRead: bytesRead,
    totalSize: totalSize,
    truncated: truncated,
    text: text
  };
}
