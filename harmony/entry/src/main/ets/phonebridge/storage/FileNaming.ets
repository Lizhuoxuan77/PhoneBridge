/**
 * 共享文件夹内的文件名规则（纯逻辑，Node 可测）：
 *  - sanitizeFileName：去掉路径分隔符、控制字符与两端空白，避免写入越界或非法名字；
 *  - dedupeFileName：同名冲突时在扩展名前追加 -2、-3…（a.txt → a-2.txt；无扩展名 → photo-2）。
 */

const ILLEGAL_CHARS: string = '/\\:*?"<>|\u0000';

export function sanitizeFileName(raw: string, fallback: string = 'file'): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charAt(i);
    const code = raw.charCodeAt(i);
    if (ch === '/' || ch === '\\' || ch === '\u0000' || code < 0x20) {
      continue;
    }
    out += ch;
  }
  out = out.trim();
  while (out === '.' || out === '..') {
    out = out.substring(0, out.length - 1);
  }
  if (out.length === 0) {
    out = fallback;
  }
  if (out.length > 180) {
    out = out.substring(0, 180).trim();
  }
  return out.length === 0 ? fallback : out;
}

export function splitExtension(name: string): string[] {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) {
    return [name, ''];
  }
  return [name.substring(0, dot), name.substring(dot)];
}

export function dedupeFileName(name: string, existing: Set<string>): string {
  if (!existing.has(name)) {
    return name;
  }
  const parts = splitExtension(name);
  const base = parts[0];
  const ext = parts[1];
  let i = 2;
  while (existing.has(base + '-' + i + ext)) {
    i++;
  }
  return base + '-' + i + ext;
}
