import { PermissionMode } from './Types';
import { VirtualPath } from './VirtualPath';
import { ProtocolError } from './ProtocolError';

export type FileSecurityAction = 'read' | 'write' | 'delete';

/** 安全规则路径选择器里的一个文件或文件夹。 */
export class SecurityBrowserEntry {
  name: string;
  path: string;
  isDir: boolean;

  constructor(name: string, path: string, isDir: boolean) {
    this.name = name;
    this.path = path;
    this.isDir = isDir;
  }
}

/** 安全中心 → 文件安全：按虚拟路径从上到下设首条命中规则。 */
export class FileSecurityRule {
  id: string;
  path: string;
  read: PermissionMode;
  write: PermissionMode;
  delete: PermissionMode;

  constructor(id: string, path: string, read: PermissionMode = 'ask', write: PermissionMode = 'ask',
    del: PermissionMode = 'ask') {
    this.id = id;
    this.path = path;
    this.read = read;
    this.write = write;
    this.delete = del;
  }
}

export function normalizeSecurityPath(raw: string): string {
  let value = raw.trim().replace(/\\/g, '/');
  while (value.length > 1 && value.endsWith('/')) {
    value = value.substring(0, value.length - 1);
  }
  if (!value.startsWith('/')) {
    value = '/' + value;
  }
  const segs = VirtualPath.parse(value, 'path');
  if (segs.includes('.phonebridge-trash')) {
    throw new ProtocolError(400, 'invalid_path', 'reserved path segment: .phonebridge-trash');
  }
  return VirtualPath.join(segs);
}

export function securityPathMatches(rulePath: string, vpath: string): boolean {
  return rulePath === '/' || vpath === rulePath || vpath.startsWith(rulePath + '/');
}

export function firstSecurityRule(rules: FileSecurityRule[], vpath: string): FileSecurityRule | null {
  for (const rule of rules) {
    if (securityPathMatches(rule.path, vpath)) {
      return rule;
    }
  }
  return null;
}

export function securityMode(rule: FileSecurityRule, action: FileSecurityAction): PermissionMode {
  if (action === 'read') {
    return rule.read;
  }
  return action === 'write' ? rule.write : rule.delete;
}

export function securityModeFor(rules: FileSecurityRule[], vpath: string, action: FileSecurityAction,
  fallback: PermissionMode): PermissionMode {
  const rule = firstSecurityRule(rules, vpath);
  return rule === null ? fallback : securityMode(rule, action);
}

export function strictestSecurityMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  if (a === 'deny' || b === 'deny') {
    return 'deny';
  }
  return a === 'ask' || b === 'ask' ? 'ask' : 'allow';
}

function validMode(raw: string): boolean {
  return raw === 'allow' || raw === 'ask' || raw === 'deny';
}

export function parseFileSecurityRules(json: string | null): FileSecurityRule[] {
  const out: FileSecurityRule[] = [];
  if (json === null || json.trim().length === 0) {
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
  const ids: Set<string> = new Set<string>();
  for (const item of arr) {
    if (item === null || typeof item !== 'object') {
      continue;
    }
    const o = item as Record<string, string>;
    const id = typeof o['id'] === 'string' ? o['id'] : '';
    const rawPath = typeof o['path'] === 'string' ? o['path'] : '';
    const read = o['read'];
    const write = o['write'];
    const del = o['delete'];
    if (id.length === 0 || ids.has(id) || rawPath.length === 0 ||
      !validMode(read) || !validMode(write) || !validMode(del)) {
      continue;
    }
    try {
      const path = normalizeSecurityPath(rawPath);
      out.push(new FileSecurityRule(id, path, read as PermissionMode, write as PermissionMode, del as PermissionMode));
      ids.add(id);
    } catch (e) {
      // Skip invalid persisted entries.
    }
  }
  return out;
}

class FileSecurityRuleJson {
  id: string;
  path: string;
  read: PermissionMode;
  write: PermissionMode;
  delete: PermissionMode;

  constructor(rule: FileSecurityRule) {
    this.id = rule.id;
    this.path = rule.path;
    this.read = rule.read;
    this.write = rule.write;
    this.delete = rule.delete;
  }
}

export function serializeFileSecurityRules(rules: FileSecurityRule[]): string {
  const arr: Object[] = [];
  for (const r of rules.slice(0, 100)) {
    arr.push(new FileSecurityRuleJson(r));
  }
  return JSON.stringify(arr);
}
