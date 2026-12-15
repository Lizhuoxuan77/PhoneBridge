import { ProtocolError } from './ProtocolError';

/** 虚拟路径规则：绝对路径、'/' 分隔；不允许空段、'.'、'..'、反斜杠、NUL（docs/protocol.md §3）。 */
export class VirtualPath {
  static readonly ROOT: string = '/';

  static parse(raw: string | undefined, key: string = 'path'): string[] {
    if (raw === undefined) {
      throw new ProtocolError(400, 'bad_request', `missing query parameter: ${key}`);
    }
    if (raw === VirtualPath.ROOT) {
      return [];
    }
    if (!raw.startsWith('/')) {
      throw new ProtocolError(400, 'invalid_path', `path must be absolute: ${raw}`);
    }
    const segs: string[] = raw.substring(1).split('/');
    for (const seg of segs) {
      if (seg.length === 0 || seg === '.' || seg === '..' || seg.includes('\\') || seg.includes('\u0000')) {
        throw new ProtocolError(400, 'invalid_path', `illegal path segment in '${raw}'`);
      }
    }
    return segs;
  }

  static join(segs: string[]): string {
    if (segs.length === 0) {
      return VirtualPath.ROOT;
    }
    return '/' + segs.join('/');
  }
}
