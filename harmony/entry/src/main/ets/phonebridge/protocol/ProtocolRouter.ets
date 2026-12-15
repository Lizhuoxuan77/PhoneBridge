import { HttpRequest } from './HttpParse';
import { ProtocolError } from './ProtocolError';
import { RangeKind, parseRange } from './HttpRange';
import { VirtualPath } from './VirtualPath';
import { encodeUtf8, decodeUtf8, containsNul } from './Utf8';
import {
  EntryJson,
  ErrorBody,
  InfoJson,
  ListJson,
  ReadTextJson,
  RootInfoJson,
  SearchJson,
  entryJson,
  errorBody,
  infoJson,
  readTextJson,
  rootInfoJson
} from './Dtos';
import { FsNode, ServedRoot } from './Types';

/** 协议 v0.1 常量（docs/protocol.md） */
export const PROTO_VERSION: string = '0.1';
export const DEFAULT_PORT: number = 8787;
export const DISCOVERY_PORT: number = 8788;
export const MAX_TEXT_READ: number = 262144;
export const MAX_TEXT_FILE: number = 1048576;
export const MAX_LIST_LIMIT: number = 1000;
export const MAX_SEARCH_LIMIT: number = 500;
export const DEFAULT_LIST_LIMIT: number = 200;
export const DEFAULT_SEARCH_LIMIT: number = 50;
export const SEARCH_MAX_VISITED: number = 20000;
export const SEARCH_TIMEOUT_MS: number = 3000;

export class StreamSpec {
  root: ServedRoot;
  node: FsNode;
  offset: number;
  length: number;

  constructor(root: ServedRoot, node: FsNode, offset: number, length: number) {
    this.root = root;
    this.node = node;
    this.offset = offset;
    this.length = length;
  }
}

export class HttpResponse {
  status: number;
  headers: Map<string, string>;
  body: Uint8Array | null;
  stream: StreamSpec | null;

  constructor(status: number, headers: Map<string, string>, body: Uint8Array | null, stream: StreamSpec | null) {
    this.status = status;
    this.headers = headers;
    this.body = body;
    this.stream = stream;
  }
}

function jsonResponse(status: number, payload: Object, extraHeaders?: Map<string, string>): HttpResponse {
  const headers = new Map<string, string>();
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  if (extraHeaders !== undefined) {
    extraHeaders.forEach((v: string, k: string) => {
      headers.set(k, v);
    });
  }
  return new HttpResponse(status, headers, encodeUtf8(JSON.stringify(payload)), null);
}

function constantTimeEquals(a: string, b: string): boolean {
  const ba = encodeUtf8(a);
  const bb = encodeUtf8(b);
  let diff = ba.length ^ bb.length;
  const n = Math.min(ba.length, bb.length);
  for (let i = 0; i < n; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

class Listed {
  vpath: string;
  name: string;
  node: FsNode;

  constructor(vpath: string, name: string, node: FsNode) {
    this.vpath = vpath;
    this.name = name;
    this.node = node;
  }
}

class DirRef {
  vpath: string;
  node: FsNode;
  root: ServedRoot;

  constructor(vpath: string, node: FsNode, root: ServedRoot) {
    this.vpath = vpath;
    this.node = node;
    this.root = root;
  }
}

/**
 * 协议路由与端点实现（纯逻辑，不触碰网络/文件系统平台 API）。
 * 移植自 Android 端 PhoneHttpServer.kt，行为、错误码与排序规则保持一致。
 */
export class ProtocolRouter {
  private roots: ServedRoot[];
  private token: string;
  private deviceId: string;
  private deviceName: string;
  private platform: string;

  constructor(roots: ServedRoot[], token: string, deviceId: string, deviceName: string, platform: string) {
    this.roots = roots;
    this.token = token;
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.platform = platform;
  }

  handle(req: HttpRequest): HttpResponse {
    try {
      return this.route(req);
    } catch (e) {
      if (e instanceof ProtocolError) {
        return jsonResponse(e.status, errorBody(e.code, e.message), e.extraHeaders);
      }
      throw e as Error;
    }
  }

  private route(req: HttpRequest): HttpResponse {
    const path = req.path;
    if (path === '/v1' || path.startsWith('/v1/')) {
      const auth = req.headers.get('authorization') ?? '';
      if (!constantTimeEquals(auth, 'Bearer ' + this.token)) {
        throw new ProtocolError(401, 'unauthorized', 'missing or invalid bearer token');
      }
    }
    if (req.method !== 'GET') {
      if (path.startsWith('/v1/fs/')) {
        throw new ProtocolError(400, 'read_only',
          'write operations are not available in protocol v0.1 (P0 is read-only)');
      }
      throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
    }
    if (path === '/v1/info') {
      return jsonResponse(200, this.jsonInfo());
    }
    if (path === '/v1/fs/list') {
      return jsonResponse(200, this.jsonList(req.query));
    }
    if (path === '/v1/fs/stat') {
      return jsonResponse(200, this.jsonStat(req.query));
    }
    if (path === '/v1/fs/search') {
      return jsonResponse(200, this.jsonSearch(req.query));
    }
    if (path === '/v1/fs/read_text') {
      return jsonResponse(200, this.jsonReadText(req.query));
    }
    if (path === '/v1/fs/content') {
      return this.streamContent(req, req.query);
    }
    throw new ProtocolError(404, 'not_found', 'unknown route: ' + path);
  }

  // ---------------------------------------------------------------------
  // 参数与路径辅助
  // ---------------------------------------------------------------------

  private intParam(query: Map<string, string>, name: string, def: number, min: number, max: number): number {
    const raw = query.get(name);
    if (raw === undefined || raw.length === 0) {
      return def;
    }
    const re = new RegExp('^-?\\d+$');
    if (!re.test(raw)) {
      throw new ProtocolError(400, 'bad_request', name + ' must be an integer');
    }
    const n = Number(raw);
    if (!isFinite(n) || n < min || n > max) {
      throw new ProtocolError(400, 'bad_request', name + ' must be between ' + min + ' and ' + max);
    }
    return n;
  }

  private rootFor(alias: string): ServedRoot {
    for (const r of this.roots) {
      if (r.alias === alias) {
        return r;
      }
    }
    throw new ProtocolError(404, 'not_found', 'unknown root: /' + alias);
  }

  private resolveNode(segs: string[], vpath: string): FsNode {
    const root = this.rootFor(segs[0]);
    const node = root.fs.resolve(segs.slice(1));
    if (node === null) {
      throw new ProtocolError(404, 'not_found', 'path not found: ' + vpath);
    }
    return node;
  }

  // ---------------------------------------------------------------------
  // 端点
  // ---------------------------------------------------------------------

  private jsonInfo(): InfoJson {
    const rootDtos: RootInfoJson[] = [];
    for (const r of this.roots) {
      rootDtos.push(rootInfoJson(r.alias, r.name));
    }
    return infoJson(PROTO_VERSION, this.deviceId, this.deviceName, this.platform, rootDtos, Date.now());
  }

  private jsonList(query: Map<string, string>): ListJson {
    const segs = VirtualPath.parse(query.get('path'));
    const offset = this.intParam(query, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = this.intParam(query, 'limit', DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
    const vpath = VirtualPath.join(segs);

    const all: Listed[] = [];
    if (segs.length === 0) {
      for (const root of this.roots) {
        all.push(new Listed('/' + root.alias, root.alias, root.fs.rootNode()));
      }
    } else {
      const node = this.resolveNode(segs, vpath);
      if (!node.isDir) {
        throw new ProtocolError(400, 'not_a_directory', 'not a directory: ' + vpath);
      }
      const root = this.rootFor(segs[0]);
      for (const child of root.fs.children(node)) {
        all.push(new Listed(vpath + '/' + child.name, child.name, child));
      }
      all.sort((a: Listed, b: Listed): number => {
        const ka = a.node.isDir ? 0 : 1;
        const kb = b.node.isDir ? 0 : 1;
        if (ka !== kb) {
          return ka - kb;
        }
        const la = a.name.toLowerCase();
        const lb = b.name.toLowerCase();
        if (la < lb) {
          return -1;
        }
        if (la > lb) {
          return 1;
        }
        return 0;
      });
    }

    const entries: EntryJson[] = [];
    if (offset < all.length) {
      const endIdx = Math.min(all.length, offset + limit);
      for (let i = offset; i < endIdx; i++) {
        entries.push(entryJson(all[i].vpath, all[i].name, all[i].node));
      }
    }
    const next: number | null = offset + entries.length < all.length ? offset + entries.length : null;
    const out: ListJson = { path: vpath, entries: entries, nextOffset: next };
    return out;
  }

  private jsonStat(query: Map<string, string>): EntryJson {
    const segs = VirtualPath.parse(query.get('path'));
    if (segs.length === 0) {
      return { path: '/', name: '/', kind: 'dir', size: 0 };
    }
    const vpath = VirtualPath.join(segs);
    const node = this.resolveNode(segs, vpath);
    const name = segs.length === 1 ? segs[0] : segs[segs.length - 1];
    return entryJson(vpath, name, node);
  }

  private jsonSearch(query: Map<string, string>): SearchJson {
    const qRaw = query.get('q') ?? '';
    const q = qRaw.toLowerCase();
    if (q.length === 0) {
      throw new ProtocolError(400, 'bad_request', 'missing query parameter: q');
    }
    const rootRaw = query.get('root');
    const rootSegs: string[] = (rootRaw === undefined || rootRaw.length === 0 || rootRaw === '/')
      ? [] : VirtualPath.parse(rootRaw, 'root');
    const kind = query.get('kind') ?? 'any';
    if (kind !== 'any' && kind !== 'file' && kind !== 'dir') {
      throw new ProtocolError(400, 'bad_request', 'kind must be any, file or dir');
    }
    const limit = this.intParam(query, 'limit', DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);

    const starts: DirRef[] = [];
    if (rootSegs.length === 0) {
      for (const root of this.roots) {
        starts.push(new DirRef('/' + root.alias, root.fs.rootNode(), root));
      }
    } else {
      const vpath = VirtualPath.join(rootSegs);
      const node = this.resolveNode(rootSegs, vpath);
      if (!node.isDir) {
        throw new ProtocolError(400, 'not_a_directory', 'search root is not a directory: ' + vpath);
      }
      starts.push(new DirRef(vpath, node, this.rootFor(rootSegs[0])));
    }

    const deadline = Date.now() + SEARCH_TIMEOUT_MS;
    const matches: EntryJson[] = [];
    let visited = 0;
    let truncated = false;
    const stack: DirRef[] = [];
    for (let i = starts.length - 1; i >= 0; i--) {
      stack.push(starts[i]);
    }

    while (stack.length > 0) {
      if (Date.now() > deadline || visited >= SEARCH_MAX_VISITED) {
        truncated = true;
        break;
      }
      const cur = stack.pop() as DirRef;
      let children: FsNode[] = [];
      try {
        children = cur.root.fs.children(cur.node);
      } catch (e) {
        continue;
      }
      children = children.slice();
      children.sort((a: FsNode, b: FsNode): number => {
        const la = a.name.toLowerCase();
        const lb = b.name.toLowerCase();
        if (la < lb) {
          return -1;
        }
        if (la > lb) {
          return 1;
        }
        return 0;
      });
      const subdirs: FsNode[] = [];
      let stop = false;
      for (const child of children) {
        if (Date.now() > deadline || visited >= SEARCH_MAX_VISITED) {
          truncated = true;
          stop = true;
          break;
        }
        visited++;
        const childV = cur.vpath + '/' + child.name;
        const kindOk = kind === 'any' || (kind === 'file' && !child.isDir) || (kind === 'dir' && child.isDir);
        if (kindOk && child.name.toLowerCase().includes(q)) {
          matches.push(entryJson(childV, child.name, child));
          if (matches.length >= limit) {
            truncated = true;
            stop = true;
            break;
          }
        }
        if (child.isDir) {
          subdirs.push(child);
        }
      }
      if (stop) {
        break;
      }
      for (let i = subdirs.length - 1; i >= 0; i--) {
        stack.push(new DirRef(cur.vpath + '/' + subdirs[i].name, subdirs[i], cur.root));
      }
    }
    return { matches: matches, truncated: truncated, visited: visited };
  }

  private jsonReadText(query: Map<string, string>): ReadTextJson {
    const segs = VirtualPath.parse(query.get('path'));
    const offset = this.intParam(query, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = this.intParam(query, 'limit', 65536, 1, MAX_TEXT_READ);
    if (segs.length === 0) {
      throw new ProtocolError(400, 'not_a_file', 'not a file: /');
    }
    const vpath = VirtualPath.join(segs);
    const node = this.resolveNode(segs, vpath);
    if (node.isDir) {
      throw new ProtocolError(400, 'not_a_file', 'not a file: ' + vpath);
    }
    const size = node.size;
    if (size > MAX_TEXT_FILE) {
      throw new ProtocolError(413, 'too_large',
        'file is ' + size + ' bytes; text reads are limited to ' + MAX_TEXT_FILE + ' bytes');
    }
    if (size >= 0 && offset >= size) {
      return readTextJson(vpath, offset, 0, size, false, '');
    }
    const readLen = size >= 0 ? Math.min(limit, size - offset) : limit;
    const root = this.rootFor(segs[0]);
    const bytes = root.fs.readRange(node, offset, readLen);
    const slice = bytes.length > limit ? bytes.slice(0, limit) : bytes;
    if (containsNul(slice)) {
      throw new ProtocolError(415, 'not_text', 'content contains NUL bytes; use /v1/fs/content instead');
    }
    const total = size >= 0 ? size : offset + slice.length;
    const bytesRead = slice.length;
    return readTextJson(vpath, offset, bytesRead, total, offset + bytesRead < total, decodeUtf8(slice));
  }

  private streamContent(req: HttpRequest, query: Map<string, string>): HttpResponse {
    const segs = VirtualPath.parse(query.get('path'));
    if (segs.length === 0) {
      throw new ProtocolError(400, 'not_a_file', 'not a file: /');
    }
    const vpath = VirtualPath.join(segs);
    const node = this.resolveNode(segs, vpath);
    if (node.isDir) {
      throw new ProtocolError(400, 'not_a_file', 'not a file: ' + vpath);
    }
    const root = this.rootFor(segs[0]);
    const size = node.size;
    const knownSize = size >= 0;
    let start = 0;
    let end = knownSize ? size - 1 : 0;
    let partial = false;
    if (knownSize) {
      const range = parseRange(req.headers.get('range'), size);
      if (range.kind === RangeKind.Partial) {
        start = range.start;
        end = range.endInclusive;
        partial = true;
      } else if (range.kind === RangeKind.Unsatisfiable) {
        const extra = new Map<string, string>();
        extra.set('Content-Range', 'bytes */' + size);
        throw new ProtocolError(416, 'range_not_satisfiable', 'range not satisfiable for size ' + size, extra);
      }
    }
    const length = knownSize ? (size === 0 ? 0 : end - start + 1) : -1;
    const headers = new Map<string, string>();
    headers.set('Content-Type', node.mime.length > 0 ? node.mime : 'application/octet-stream');
    if (knownSize) {
      headers.set('Content-Length', String(length));
    }
    headers.set('Accept-Ranges', 'bytes');
    if (partial) {
      headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
    }
    headers.set('Cache-Control', 'no-store');
    return new HttpResponse(partial ? 206 : 200, headers, null, new StreamSpec(root, node, start, length));
  }
}

/** 传输层解析失败等场景直接构造 JSON 错误响应 */
export function jsonErrorResponse(status: number, code: string, message: string,
  extraHeaders?: Map<string, string>): HttpResponse {
  return jsonResponse(status, errorBody(code, message), extraHeaders);
}
