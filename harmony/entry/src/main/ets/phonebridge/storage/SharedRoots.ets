import { PermissionMode } from '../protocol/Types';

/**
 * 可访问文件夹的持久化模型与纯逻辑（不依赖 HarmonyOS API，可在 Node 里单测）。
 *
 * 与旧版「共享文件」的区别：机主通过系统文件夹选择器授权一个目录，应用只保存目录 URI
 * （配合 fileShare.persistPermission 持久授权），电脑看到的是该目录的实时内容，而不是导入的副本。
 * 每个文件夹独立设置读取 / 写入权限：allow（允许）/ ask（询问）/ deny（禁止）。
 */

export const MAX_ROOTS: number = 20;

/** 协议保留的根别名（不能被文件夹占用） */
export const RESERVED_ALIASES: string[] = ['inbox'];

export const MODE_ALLOW: PermissionMode = 'allow';
export const MODE_ASK: PermissionMode = 'ask';
export const MODE_DENY: PermissionMode = 'deny';

export function isPermissionMode(raw: string): boolean {
  return raw === 'allow' || raw === 'ask' || raw === 'deny';
}

/** 把任意输入规范化为合法档位；不认识的值用 fallback */
export function normalizePermissionMode(raw: string | undefined | null, fallback: PermissionMode): PermissionMode {
  if (raw === 'allow' || raw === 'ask' || raw === 'deny') {
    return raw;
  }
  return fallback;
}

/** 界面与通知里的档位中文名 */
export function permissionLabel(mode: PermissionMode): string {
  if (mode === 'allow') {
    return '允许';
  }
  if (mode === 'ask') {
    return '询问';
  }
  return '禁止';
}

/** 界面里读/写两句权限说明 */
export function permissionSummary(readMode: PermissionMode, writeMode: PermissionMode): string {
  return '读取：' + permissionLabel(readMode) + ' · 写入：' + permissionLabel(writeMode);
}

/** 一个可访问文件夹（持久化配置 + 运行时界面展示字段） */
export class SharedRootEntry {
  /** 系统文件夹选择器返回并持久授权的目录 URI（迁移来的沙箱文件夹为绝对路径） */
  uri: string;
  /** 显示名（默认取目录名） */
  name: string;
  /** 虚拟根别名：电脑端路径 /<alias>/... */
  alias: string;
  /** 读取权限 */
  readMode: PermissionMode;
  /** 写入权限 */
  writeMode: PermissionMode;
  /** 运行期展示：根目录下第一层条目数（-1 表示暂不可访问） */
  itemCount: number;

  constructor(uri: string, name: string, alias: string, readMode: PermissionMode = 'allow',
    writeMode: PermissionMode = 'deny', itemCount: number = -1) {
    this.uri = uri;
    this.name = name;
    this.alias = alias;
    this.readMode = readMode;
    this.writeMode = writeMode;
    this.itemCount = itemCount;
  }
}

function decodeSegment(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 ? decoded : raw;
  } catch (e) {
    return raw;
  }
}

/** 从文件夹 URI（或路径）推断显示名：取最后一段并解码；取不到时回退「文件夹」 */
export function folderNameFromUri(uri: string): string {
  let raw = uri;
  const q = raw.indexOf('?');
  if (q >= 0) {
    raw = raw.substring(0, q);
  }
  const hash = raw.indexOf('#');
  if (hash >= 0) {
    raw = raw.substring(0, hash);
  }
  while (raw.length > 1 && raw.endsWith('/')) {
    raw = raw.substring(0, raw.length - 1);
  }
  const slash = raw.lastIndexOf('/');
  const seg = slash >= 0 ? raw.substring(slash + 1) : raw;
  const name = decodeSegment(seg).trim();
  if (name.length === 0 || name === '.' || name === '..') {
    return '文件夹';
  }
  return name.length > 64 ? name.substring(0, 64) : name;
}

/**
 * 从文件夹名生成稳定、URL 安全的虚拟根别名（与 Android 端 ShareStore.allocateAlias 规则一致）：
 * 小写 ASCII 字母/数字，其余折叠成 '-'，空则 "dir"；与已用别名冲突时追加 -2、-3 ...
 */
export function allocateAlias(name: string, used: Set<string>): string {
  let base = '';
  let lastDash = false;
  for (let i = 0; i < name.length; i++) {
    let c = name.charAt(i);
    if (c >= 'A' && c <= 'Z') {
      c = String.fromCharCode(c.charCodeAt(0) + 32);
    }
    const isAlnum = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
    if (isAlnum) {
      base += c;
      lastDash = false;
    } else if (!lastDash && base.length > 0) {
      base += '-';
      lastDash = true;
    }
  }
  if (base.endsWith('-')) {
    base = base.substring(0, base.length - 1);
  }
  if (base.length > 24) {
    base = base.substring(0, 24);
    while (base.endsWith('-')) {
      base = base.substring(0, base.length - 1);
    }
  }
  if (base.length === 0) {
    base = 'dir';
  }
  let alias = base;
  let i = 2;
  while (used.has(alias) || RESERVED_ALIASES.includes(alias)) {
    alias = base + '-' + i;
    i++;
  }
  return alias;
}

/** 解析持久化的文件夹列表（JSON 数组）；损坏的条目跳过，整体损坏按空列表处理 */
export function parseSharedRoots(json: string | undefined | null): SharedRootEntry[] {
  const out: SharedRootEntry[] = [];
  if (json === undefined || json === null || json.trim().length === 0) {
    return out;
  }
  let arr: Object[] = [];
  try {
    const parsed = JSON.parse(json) as Object;
    if (!Array.isArray(parsed)) {
      return out;
    }
    arr = parsed as Object[];
  } catch (e) {
    return out;
  }
  const seenAlias: Set<string> = new Set<string>();
  const seenUri: Set<string> = new Set<string>();
  for (const item of arr) {
    if (item === null || item === undefined || typeof item !== 'object') {
      continue;
    }
    const o = item as Record<string, Object>;
    const uri = typeof o['uri'] === 'string' ? (o['uri'] as string).trim() : '';
    if (uri.length === 0 || seenUri.has(uri)) {
      continue;
    }
    let alias = typeof o['alias'] === 'string' ? (o['alias'] as string).trim() : '';
    if (alias.length === 0 || alias.includes('/') || RESERVED_ALIASES.includes(alias) || seenAlias.has(alias)) {
      alias = allocateAlias(folderNameFromUri(uri), seenAlias);
    }
    const rawName = typeof o['name'] === 'string' ? (o['name'] as string).trim() : '';
    const name = rawName.length > 0 ? rawName : folderNameFromUri(uri);
    const readMode = normalizePermissionMode(
      typeof o['readMode'] === 'string' ? (o['readMode'] as string) : undefined, 'allow');
    const writeMode = normalizePermissionMode(
      typeof o['writeMode'] === 'string' ? (o['writeMode'] as string) : undefined, 'deny');
    const entry = new SharedRootEntry(uri, name, alias, readMode, writeMode, -1);
    seenAlias.add(alias);
    seenUri.add(uri);
    out.push(entry);
  }
  return out;
}

/** 序列化时写入的持久字段（顺序固定） */
class RootJson {
  uri: string;
  name: string;
  alias: string;
  readMode: PermissionMode;
  writeMode: PermissionMode;

  constructor(entry: SharedRootEntry) {
    this.uri = entry.uri;
    this.name = entry.name;
    this.alias = entry.alias;
    this.readMode = entry.readMode;
    this.writeMode = entry.writeMode;
  }
}

/** 序列化文件夹列表（只写持久字段，不写运行期条目数） */
export function serializeSharedRoots(entries: SharedRootEntry[]): string {
  const arr: Object[] = [];
  for (const e of entries) {
    arr.push(new RootJson(e));
  }
  return JSON.stringify(arr);
}
