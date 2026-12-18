import { FsNode, PermissionMode } from './Types';

/** 协议 v0.3 响应 DTO（docs/protocol.md §6、§5）。字段顺序与文档示例保持一致。 */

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
  status: string;
  /** 兼容旧客户端：写入权限不是「禁止」即为 true；可写根默认免审批，安全规则为「询问」时才确认 */
  writable: boolean;
  /** 读取权限：allow / ask / deny */
  readMode: PermissionMode;
  /** 写入权限：allow / ask / deny */
  writeMode: PermissionMode;
  entryCount?: number;
  totalBytes?: number;
  truncated?: boolean;
}

export interface LimitsJson {
  maxTextReadBytes: number;
  maxTextFileBytes: number;
  maxListLimit: number;
  maxSearchLimit: number;
  maxRecentLimit: number;
  maxWriteBytes: number;
  maxZipFiles: number;
  maxZipBytes: number;
}

export interface CapabilitiesJson {
  pairing: string;
  recent: boolean;
  thumbnail: boolean;
  searchFilters: boolean;
  index: boolean;
  zip: boolean;
  inbox: boolean;
  audit: boolean;
  writes: boolean;
  screen: boolean;
  control: boolean;
  cast: boolean;
  textEncodings: string[];
}

export interface InfoJson {
  protoVersion: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  capabilities: CapabilitiesJson;
  roots: RootInfoJson[];
  limits: LimitsJson;
  timeMs: number;
  sessionExpiresAtMs?: number;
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
  total: number;
  source: string;
}

export interface ReadTextJson {
  path: string;
  encoding: string;
  offset: number;
  bytesRead: number;
  totalSize: number;
  truncated: boolean;
  text: string;
  lineStart?: number;
  lineEnd?: number;
  totalLines?: number;
}

export function errorBody(code: string, message: string): ErrorBody {
  return { error: { code: code, message: message } };
}

export function rootInfoJson(alias: string, name: string, status: string = 'ok',
  readMode: PermissionMode = 'allow', writeMode: PermissionMode = 'deny'): RootInfoJson {
  return {
    alias: alias,
    name: name,
    path: '/' + alias,
    status: status,
    writable: writeMode !== 'deny',
    readMode: readMode,
    writeMode: writeMode
  };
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

export function capabilitiesJson(indexEnabled: boolean = true, screenEnabled: boolean = false,
  controlEnabled: boolean = false, castEnabled: boolean = false): CapabilitiesJson {
  return {
    pairing: 'ecdh-p256-sas-v1',
    recent: true,
    thumbnail: true,
    searchFilters: true,
    index: indexEnabled,
    zip: true,
    inbox: true,
    audit: true,
    writes: true,
    screen: screenEnabled,
    control: controlEnabled,
    cast: castEnabled,
    textEncodings: ['utf-8', 'gbk', 'utf-16le', 'utf-16be']
  };
}

export function infoJson(protoVersion: string, deviceId: string, deviceName: string, platform: string,
  roots: RootInfoJson[], timeMs: number, capabilities?: CapabilitiesJson,
  sessionExpiresAtMs?: number): InfoJson {
  const out: InfoJson = {
    protoVersion: protoVersion,
    deviceId: deviceId,
    deviceName: deviceName,
    platform: platform,
    capabilities: capabilities === undefined ? capabilitiesJson(true) : capabilities,
    roots: roots,
    limits: {
      maxTextReadBytes: 262144,
      maxTextFileBytes: 1048576,
      maxListLimit: 1000,
      maxSearchLimit: 500,
      maxRecentLimit: 200,
      maxWriteBytes: 67108864,
      maxZipFiles: 20,
      maxZipBytes: 268435456
    },
    timeMs: timeMs
  };
  if (sessionExpiresAtMs !== undefined && sessionExpiresAtMs > 0) {
    out.sessionExpiresAtMs = sessionExpiresAtMs;
  }
  return out;
}

export function readTextJson(path: string, offset: number, bytesRead: number, totalSize: number,
  truncated: boolean, text: string, encoding: string = 'utf-8', lineStart?: number,
  lineEnd?: number, totalLines?: number): ReadTextJson {
  const out: ReadTextJson = {
    path: path,
    encoding: encoding,
    offset: offset,
    bytesRead: bytesRead,
    totalSize: totalSize,
    truncated: truncated,
    text: text
  };
  if (lineStart !== undefined) {
    out.lineStart = lineStart;
  }
  if (lineEnd !== undefined) {
    out.lineEnd = lineEnd;
  }
  if (totalLines !== undefined) {
    out.totalLines = totalLines;
  }
  return out;
}
