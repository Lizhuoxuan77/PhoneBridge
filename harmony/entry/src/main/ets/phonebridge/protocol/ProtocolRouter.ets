import { HttpRequest } from './HttpParse';
import { ProtocolError } from './ProtocolError';
import { RangeKind, parseRange } from './HttpRange';
import { VirtualPath } from './VirtualPath';
import { encodeUtf8, decodeUtf8, containsNul, toHex } from './Utf8';
import {
  CapabilitiesJson,
  EntryJson,
  ErrorBody,
  InfoJson,
  ListJson,
  ReadTextJson,
  RootInfoJson,
  SearchJson,
  capabilitiesJson,
  entryJson,
  errorBody,
  infoJson,
  readTextJson,
  rootInfoJson
} from './Dtos';
import { FsNode, PermissionMode, RootFs, ServedRoot } from './Types';
import { AuditLog } from './AuditLog';
import { BuiltIndex, IndexQueryResult } from './FileIndex';
import { GbkDecoder, decodeText, normalizeEncoding, parseLineSpec, selectLines } from './TextCodec';
import { ZipSource, buildStoreZip } from './StoreZip';
import { sha256 } from './Sha256';
import { ScreenHandler, ScreenSnapshotJson } from './ScreenTypes';
import { CAST_CONTENT_TYPE, CastHandler, CastStreamSpec, parseCastConfig } from './CastProtocol';
import {
  FileSecurityRule,
  firstSecurityRule,
  securityMode,
  securityModeFor,
  strictestSecurityMode
} from './FileSecurityRule';

/** 缩略图解码器：把文件字节压缩为 JPEG（≤ ~300KB）；null/空表示不是可解码图片（415） */
export type ThumbnailDecoder = (bytes: Uint8Array, maxEdge: number) => Promise<Uint8Array | null>;

/** 缩略图源文件上限：整个文件读入内存解码（对齐 Android 行为，Android 流式解码无此限制） */
const THUMBNAIL_MAX_SOURCE_BYTES: number = 80 * 1024 * 1024;

/** 协议 v0.3 常量（docs/protocol.md） */
export const PROTO_VERSION: string = '0.3';
export const DEFAULT_PORT: number = 8787;
export const DISCOVERY_PORT: number = 8788;
export const MAX_TEXT_READ: number = 262144;
export const MAX_TEXT_FILE: number = 1048576;
export const MAX_LIST_LIMIT: number = 1000;
export const MAX_SEARCH_LIMIT: number = 500;
export const MAX_RECENT_LIMIT: number = 200;
export const MAX_WRITE_BYTES: number = 67108864;
export const MAX_ZIP_FILES: number = 20;
export const MAX_ZIP_BYTES: number = 268435456;
export const DEFAULT_LIST_LIMIT: number = 200;
export const DEFAULT_SEARCH_LIMIT: number = 50;
export const DEFAULT_RECENT_LIMIT: number = 50;
export const SEARCH_MAX_VISITED: number = 20000;
export const SEARCH_MATCH_CAP: number = 2000;
export const SEARCH_TIMEOUT_MS: number = 3000;
export const INDEX_MAX_AGE_MS: number = 60000;
export const PAIR_POLL_MAX_MS: number = 25000;
export const APPROVAL_TTL_MS: number = 60000;
export const APPROVAL_POLL_MAX_MS: number = 25000;
/** 读取权限为「询问」时，手机点「允许」后同一台电脑对该文件夹的读取放行时长（毫秒） */
export const READ_GRANT_TTL_MS: number = 120000;
export const AUDIT_MAX: number = 500;
export const TRASH_DIR: string = '.phonebridge-trash';

/** 配对处理器（由 PairingManager 实现；协议层只负责路由与鉴权边界） */
export interface PairingHandler {
  handleRequest(body: string, ip: string): string;
  handleStatus(pairId: string, waitMs: number): string;
}

/** 请求方电脑身份（来自设备令牌；手动令牌为 legacy） */
export interface ClientInfo {
  clientId: string;
  clientName: string;
}

/**
 * 写入审批队列（由 service/WriteApprovalManager 实现）：
 * 协议层完成全部校验后提交待确认操作，电脑轮询 handleStatus。
 */
export interface ApprovalQueue {
  submit(action: string, path: string, targetPath: string, bytes: number, client: ClientInfo, run: () => string): string;
  handleStatus(approvalId: string, waitMs: number): string;
}

/** ProtocolRouter 的可选 M2/M3 能力装配（service/LinkOrchestrator 构造） */
export interface RouterOptions {
  indexEnabled: boolean;
  securityRules?: () => FileSecurityRule[];
  approval: ApprovalQueue | null;
  audit: AuditLog | null;
  clientResolver: ((token: string) => ClientInfo | null) | null;
  sessionExpiresAtMs: number | null;
  gbkDecoder: GbkDecoder | null;
  /** 界面快照（协议 §6.16）：未提供时 /v1/screen 返回 404；鸿蒙端由无障碍扩展服务实现 */
  screen?: ScreenHandler | null;
  /** 缩略图解码器（@ohos.image）：未提供时 /v1/fs/thumbnail 返回 404 */
  makeThumbnail?: ThumbnailDecoder | null;
  /** 连续 H.264 投屏功能总开关；开启后 cast_start 才触发系统授权 */
  castEnabled: () => boolean;
  /** 连续 H.264 投屏（Native AVScreenCapture；不使用截图） */
  cast?: CastHandler | null;
}

export function defaultRouterOptions(): RouterOptions {
  return {
    indexEnabled: true,
    securityRules: () => [],
    approval: null,
    audit: null,
    clientResolver: null,
    sessionExpiresAtMs: null,
    gbkDecoder: null,
    screen: null,
    makeThumbnail: null,
    castEnabled: () => false,
    cast: null
  };
}

const EXT_GROUPS: Map<string, string[]> = new Map<string, string[]>([
  ['image', ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'bmp']],
  ['video', ['mp4', 'mov', 'mkv', 'webm', '3gp', 'avi']],
  ['audio', ['mp3', 'm4a', 'wav', 'ogg', 'flac', 'aac']],
  ['doc', ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'rtf', 'csv']]
]);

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
  cast: CastStreamSpec | null;

  constructor(status: number, headers: Map<string, string>, body: Uint8Array | null, stream: StreamSpec | null,
    cast: CastStreamSpec | null = null) {
    this.status = status;
    this.headers = headers;
    this.body = body;
    this.stream = stream;
    this.cast = cast;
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

function rawJsonResponse(status: number, jsonText: string): HttpResponse {
  const headers = new Map<string, string>();
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new HttpResponse(status, headers, encodeUtf8(jsonText), null);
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

function errText(e: Object): string {
  if (e instanceof ProtocolError) {
    return e.message;
  }
  const err = e as Error;
  if (err !== null && err !== undefined && err.message !== undefined) {
    return err.message;
  }
  return String(e);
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

class EntryFilter {
  kind: string;
  exts: Set<string> | null;
  since: number | null;
  until: number | null;
  minSize: number | null;
  maxSize: number | null;

  constructor(kind: string, exts: Set<string> | null, since: number | null, until: number | null,
    minSize: number | null, maxSize: number | null) {
    this.kind = kind;
    this.exts = exts;
    this.since = since;
    this.until = until;
    this.minSize = minSize;
    this.maxSize = maxSize;
  }
}

class WalkHit {
  vpath: string;
  name: string;
  node: FsNode;

  constructor(vpath: string, name: string, node: FsNode) {
    this.vpath = vpath;
    this.name = name;
    this.node = node;
  }
}

class WalkOut {
  hits: WalkHit[];
  truncated: boolean;
  visited: number;

  constructor(hits: WalkHit[], truncated: boolean, visited: number) {
    this.hits = hits;
    this.truncated = truncated;
    this.visited = visited;
  }
}

interface RootCountInfo {
  entryCount: number;
  totalBytes: number;
  truncated: boolean;
}

interface IndexRootStatusJson {
  alias: string;
  entries: number;
  truncated: boolean;
  updatedAtMs: number;
}

interface IndexStatusJson {
  enabled: boolean;
  ready: boolean;
  building: boolean;
  entries: number;
  truncated: boolean;
  updatedAtMs: number;
  source: string;
  ok?: boolean;
  roots: IndexRootStatusJson[];
}

interface EntryResultJson {
  path: string;
  name: string;
  kind: string;
  size: number;
  mtimeMs?: number;
  mime?: string;
  sha256?: string;
  overwritten?: boolean;
  trashedTo?: string;
  removed?: number;
}

interface PathTrashResultJson {
  path: string;
  trashedTo: string;
}

interface InboxClearResultJson {
  removed: number;
  trashedTo: string | null;
}

interface MkdirBody {
  path?: string;
  parents?: boolean;
}

interface MoveBody {
  from?: string;
  to?: string;
  overwrite?: boolean;
}

interface DeleteBody {
  path?: string;
  recursive?: boolean;
}

interface ZipBody {
  paths?: Object[];
}

interface ReadGrantResultJson {
  root: string;
  expiresAtMs: number;
}

class ZipPlan {
  name: string;
  root: ServedRoot;
  node: FsNode;

  constructor(name: string, root: ServedRoot, node: FsNode) {
    this.name = name;
    this.root = root;
    this.node = node;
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
  private pairing: PairingHandler | null = null;
  private deviceTokenValidator: ((token: string) => boolean) | null = null;
  private options: RouterOptions;
  private builtIndex: BuiltIndex | null = null;
  private indexDirty: boolean = true;
  /** 读取放行租约：clientId + '|' + rootAlias → 到期毫秒时间戳（「询问」获批后写入） */
  private readGrants: Map<string, number> = new Map<string, number>();

  constructor(roots: ServedRoot[], token: string, deviceId: string, deviceName: string, platform: string,
    pairing?: PairingHandler | null, deviceTokenValidator?: ((token: string) => boolean) | null,
    options?: RouterOptions) {
    this.roots = roots;
    this.token = token;
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.platform = platform;
    this.pairing = pairing === undefined ? null : pairing;
    this.deviceTokenValidator = deviceTokenValidator === undefined ? null : deviceTokenValidator;
    this.options = options === undefined ? defaultRouterOptions() : options;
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

  /**
   * 异步入口（鸿蒙 HTTP 服务使用）：/v1/screen 需要 await 无障碍扩展的异步节点读取；
   * 其余请求直接走同步 handle()，保持纯协议单测的行为不变。
   */
  async handleAsync(req: HttpRequest): Promise<HttpResponse> {
    if (req.path !== '/v1/screen' && req.path !== '/v1/fs/thumbnail') {
      return this.handle(req);
    }
    try {
      if (!this.authorized(req)) {
        return jsonResponse(401, errorBody('unauthorized', 'missing or invalid bearer token'));
      }
      if (req.method !== 'GET') {
        return jsonResponse(405, errorBody('method_not_allowed', 'method not allowed: ' + req.method));
      }
      if (req.path === '/v1/fs/thumbnail') {
        return await this.handleThumbnailAsync(req);
      }
      const handler = this.options.screen;
      if (handler === undefined || handler === null) {
        throw new ProtocolError(404, 'not_found', 'screen snapshot is not available on this HarmonyOS build yet');
      }
      if (!handler.available()) {
        throw new ProtocolError(403, 'screen_disabled',
          'screen snapshot is unavailable: grant the screenshot permission in PhoneBridge (设置 → 界面快照 → 去开启)');
      }
      const includeRaw = (req.query.get('includeImage') ?? '').toLowerCase();
      const includeImage = !(includeRaw === '0' || includeRaw === 'false');
      const maxEdge = this.intParam(req.query, 'maxEdge', 1080, 320, 2048);
      const maxNodes = this.intParam(req.query, 'maxNodes', 300, 1, 1000);
      const snapshot: ScreenSnapshotJson = await handler.snapshot(includeImage, maxEdge, maxNodes);
      return jsonResponse(200, snapshot);
    } catch (e) {
      if (e instanceof ProtocolError) {
        return jsonResponse(e.status, errorBody(e.code, e.message), e.extraHeaders);
      }
      return jsonResponse(500, errorBody('internal', 'internal error'));
    }
  }

  /**
   * `/v1/fs/thumbnail`（协议：图片缩略图，JPEG ≤ ~300KB 原始响应）。
   * 读取权限审批（202）与 Android 端一致；不可解码图片返回 415 not_image。
   */
  private async handleThumbnailAsync(req: HttpRequest): Promise<HttpResponse> {
    const decoder = this.options.makeThumbnail;
    if (decoder === undefined || decoder === null) {
      throw new ProtocolError(404, 'not_found', 'thumbnail is not available on this HarmonyOS build yet');
    }
    const g = this.gateReadPath(req, 'read.content');
    if (g !== null) {
      return g;
    }
    const query = req.query;
    const segs = this.readPath(query);
    if (segs.length === 0) {
      throw new ProtocolError(400, 'not_a_file', 'not a file: /');
    }
    const vpath = VirtualPath.join(segs);
    const node = this.resolveNode(segs, vpath);
    if (node.isDir) {
      throw new ProtocolError(400, 'not_a_file', 'not a file: ' + vpath);
    }
    const maxEdge = this.intParam(query, 'maxEdge', 1024, 64, 2048);
    const size = node.size;
    if (size > THUMBNAIL_MAX_SOURCE_BYTES) {
      throw new ProtocolError(413, 'too_large',
        'file is ' + size + ' bytes; thumbnail source is limited to ' + THUMBNAIL_MAX_SOURCE_BYTES + ' bytes');
    }
    const root = this.rootFor(segs[0]);
    let source: Uint8Array;
    try {
      source = root.fs.readRange(node, 0, size);
    } catch (e) {
      throw new ProtocolError(500, 'internal', 'cannot read file: ' + vpath);
    }
    const jpeg = await decoder(source, maxEdge);
    if (jpeg === null || jpeg.length === 0) {
      throw new ProtocolError(415, 'not_image', 'not an image: ' + vpath);
    }
    const headers = new Map<string, string>();
    headers.set('Content-Type', 'image/jpeg');
    headers.set('Content-Length', String(jpeg.length));
    headers.set('Cache-Control', 'no-store');
    return new HttpResponse(200, headers, jpeg, null);
  }

  private authorized(req: HttpRequest): boolean {
    const auth = req.headers.get('authorization') ?? '';
    if (constantTimeEquals(auth, 'Bearer ' + this.token)) {
      return true;
    }
    if (!auth.startsWith('Bearer ')) {
      return false;
    }
    const presented = auth.substring(7).trim();
    if (presented.length === 0) {
      return false;
    }
    const validator = this.deviceTokenValidator;
    return validator !== null && validator(presented);
  }

  private clientFor(req: HttpRequest): ClientInfo {
    const auth = req.headers.get('authorization') ?? '';
    if (constantTimeEquals(auth, 'Bearer ' + this.token)) {
      return { clientId: 'legacy', clientName: '手动令牌设备' };
    }
    if (auth.startsWith('Bearer ')) {
      const presented = auth.substring(7).trim();
      const resolver = this.options.clientResolver;
      if (resolver !== null && presented.length > 0) {
        const info = resolver(presented);
        if (info !== null) {
          return info;
        }
      }
    }
    return { clientId: 'unknown', clientName: '未知设备' };
  }

  // ---------------------------------------------------------------------
  // 文件夹权限网关（读/写 × 允许/询问/禁止）
  // ---------------------------------------------------------------------

  /**
   * 读取网关：按根 readMode 决定放行方式。
   *  - allow：返回 null（直接放行）；
   *  - deny：抛 403 read_denied；
   *  - ask：该电脑对该根已有放行租约（READ_GRANT_TTL_MS 内）→ 放行；
   *         否则提交一条待审批请求并返回 202（电脑轮询 /v1/fs/approval，点允许后重试即可）。
   */
  private gateRootRead(root: ServedRoot, action: string, vpath: string, client: ClientInfo): HttpResponse | null {
    if (root.readMode === 'deny') {
      throw new ProtocolError(403, 'read_denied',
        '读取 /' + root.alias + ' 已被手机端设为「禁止」；请在 PhoneBridge 的可访问文件夹里调整读取权限');
    }
    if (root.readMode === 'allow') {
      return null;
    }
    const now = Date.now();
    const key = client.clientId + '|' + root.alias;
    const until = this.readGrants.get(key);
    if (until !== undefined && until > now) {
      return null;
    }
    const queue = this.options.approval;
    if (queue === null) {
      throw new ProtocolError(403, 'read_needs_approval',
        '读取 /' + root.alias + ' 需要手机确认，但审批通道不可用');
    }
    const alias = root.alias;
    const grantKey = key;
    const reply = queue.submit(action, vpath, '', 0, client, (): string => {
      const expiresAtMs = Date.now() + READ_GRANT_TTL_MS;
      this.readGrants.set(grantKey, expiresAtMs);
      const out: ReadGrantResultJson = { root: alias, expiresAtMs: expiresAtMs };
      return JSON.stringify(out);
    });
    return rawJsonResponse(202, reply);
  }

  private fileRules(): FileSecurityRule[] {
    const provider = this.options.securityRules;
    return provider === undefined ? [] : provider();
  }

  private gateFileRuleRead(rule: FileSecurityRule, root: ServedRoot, action: string, vpath: string,
    client: ClientInfo): HttpResponse | null {
    const mode = securityMode(rule, 'read');
    if (mode === 'allow') {
      return null;
    }
    if (mode === 'deny') {
      throw new ProtocolError(403, 'read_denied', '读取 ' + vpath + ' 已被安全中心的文件规则禁止');
    }
    const key = client.clientId + '|rule:' + rule.id;
    const until = this.readGrants.get(key);
    if (until !== undefined && until > Date.now()) {
      return null;
    }
    const queue = this.options.approval;
    if (queue === null) {
      throw new ProtocolError(403, 'read_needs_approval', '读取 ' + vpath + ' 需要手机确认，但审批通道不可用');
    }
    const reply = queue.submit(action, vpath, '', 0, client, (): string => {
      const expiresAtMs = Date.now() + READ_GRANT_TTL_MS;
      this.readGrants.set(key, expiresAtMs);
      const out: ReadGrantResultJson = { root: root.alias, expiresAtMs: expiresAtMs };
      return JSON.stringify(out);
    });
    return rawJsonResponse(202, reply);
  }

  private gateReadSegments(segs: string[], action: string, client: ClientInfo,
    checkRoot: boolean = true): HttpResponse | null {
    if (segs.length === 0) {
      return null;
    }
    const root = this.rootFor(segs[0]);
    const vpath = VirtualPath.join(segs);
    if (root.readMode === 'deny') {
      return this.gateRootRead(root, action, vpath, client);
    }
    const rule = firstSecurityRule(this.fileRules(), vpath);
    if (rule !== null) {
      return this.gateFileRuleRead(rule, root, action, vpath, client);
    }
    return checkRoot ? this.gateRootRead(root, action, vpath, client) : null;
  }

  private readVisible(vpath: string, client: ClientInfo): boolean {
    const rule = firstSecurityRule(this.fileRules(), vpath);
    if (rule === null) {
      return true;
    }
    const mode = securityMode(rule, 'read');
    if (mode === 'allow') {
      return true;
    }
    if (mode === 'deny') {
      return false;
    }
    const until = this.readGrants.get(client.clientId + '|rule:' + rule.id);
    return until !== undefined && until > Date.now();
  }

  /** 对带 path 的读取请求做网关检查（根目录 "/" 本身只是别名列表，不涉及读文件） */
  private gateReadPath(req: HttpRequest, action: string): HttpResponse | null {
    const segs = this.readPath(req.query);
    return this.gateReadSegments(segs, action, this.clientFor(req));
  }

  /** search/recent：显式指定 root 时按该根的读取权限审批；不指定为多根汇总，只覆盖「允许」的根 */
  private gateScopedRead(req: HttpRequest, action: string): HttpResponse | null {
    const raw = req.query.get('root');
    if (raw === undefined || raw.length === 0 || raw === '/') {
      return null;
    }
    const segs = this.readPath(req.query, 'root');
    if (segs.length === 0) {
      return null;
    }
    return this.gateReadSegments(segs, action, this.clientFor(req));
  }

  /** 当前请求指定的根（未指定或多根时返回 null） */
  private scopedRoot(query: Map<string, string>): ServedRoot | null {
    const raw = query.get('root');
    if (raw === undefined || raw.length === 0 || raw === '/') {
      return null;
    }
    const segs = VirtualPath.parse(raw, 'root');
    if (segs.length === 0) {
      return null;
    }
    return this.rootFor(segs[0]);
  }

  private route(req: HttpRequest): HttpResponse {
    const path = req.path;
    const publicPair = path === '/v1/pair/request' || path === '/v1/pair/status';
    if ((path === '/v1' || path.startsWith('/v1/')) && !publicPair) {
      if (!this.authorized(req)) {
        throw new ProtocolError(401, 'unauthorized', 'missing or invalid bearer token');
      }
    }
    if (path === '/v1/pair/request') {
      if (req.method !== 'POST') {
        throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
      }
      const handler = this.pairing;
      if (handler === null) {
        throw new ProtocolError(404, 'not_found', 'pairing is not available');
      }
      const body = decodeUtf8(req.body);
      return rawJsonResponse(200, handler.handleRequest(body, req.remoteIp));
    }
    if (path === '/v1/pair/status') {
      if (req.method !== 'GET') {
        throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
      }
      const handler = this.pairing;
      if (handler === null) {
        throw new ProtocolError(404, 'not_found', 'pairing is not available');
      }
      const pairId = req.query.get('pairId');
      if (pairId === undefined || pairId.length === 0) {
        throw new ProtocolError(400, 'bad_request', 'missing query parameter: pairId');
      }
      const wait = this.intParam(req.query, 'wait', 0, 0, PAIR_POLL_MAX_MS);
      return rawJsonResponse(200, handler.handleStatus(pairId, wait));
    }

    // --- M2/M3 write/action routes -----------------------------------------
    if (path === '/v1/control') {
      if (req.method !== 'POST') {
        throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
      }
      throw new ProtocolError(403, 'control_unsupported',
        'HarmonyOS does not expose accessibility gesture injection to third-party apps; remote control is Android-only');
    }
    if (path === '/v1/cast/stream') {
      if (req.method === 'DELETE') {
        this.options.cast?.closeActive();
        return rawJsonResponse(200, '{"ok":true}');
      }
      if (req.method !== 'GET') {
        throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
      }
      const handler = this.options.cast;
      if (!this.options.castEnabled()) {
        throw new ProtocolError(403, 'cast_disabled', 'enable 实时投屏 in PhoneBridge settings before calling cast_start');
      }
      if (handler === undefined || handler === null) {
        throw new ProtocolError(403, 'cast_unsupported', 'continuous casting is not supported on this phone');
      }
      if (!handler.available()) {
        throw new ProtocolError(403, 'cast_disabled', 'continuous H.264 casting is unavailable');
      }
      const config = parseCastConfig(req.query);
      const description = handler.describe(config);
      const headers = new Map<string, string>();
      headers.set('Content-Type', CAST_CONTENT_TYPE);
      headers.set('Cache-Control', 'no-store');
      headers.set('X-PhoneBridge-Screen-Width', String(description.physicalWidth));
      headers.set('X-PhoneBridge-Screen-Height', String(description.physicalHeight));
      return new HttpResponse(200, headers, null, null, new CastStreamSpec(handler, config));
    }
    if (path === '/v1/fs/content' && req.method === 'PUT') {
      return this.handlePutContent(req);
    }
    if (path === '/v1/fs/mkdir') {
      if (req.method !== 'POST') {
        throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
      }
      return this.handleMkdir(req);
    }
    if (path === '/v1/fs/move') {
      if (req.method !== 'POST') {
        throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
      }
      return this.handleMove(req);
    }
    if (path === '/v1/fs/delete') {
      if (req.method !== 'POST') {
        throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
      }
      return this.handleDelete(req);
    }
    if (path === '/v1/inbox/clear') {
      if (req.method !== 'POST') {
        throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
      }
      return this.handleInboxClear(req);
    }
    if (path === '/v1/fs/zip') {
      if (req.method !== 'POST') {
        throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
      }
      return this.handleZip(req);
    }
    if (path === '/v1/index/rebuild') {
      if (req.method !== 'POST') {
        throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
      }
      const ok = this.options.indexEnabled;
      if (ok) {
        this.rebuildIndex();
      }
      return jsonResponse(200, this.indexStatusJson(ok));
    }
    if (path === '/v1/fs/approval') {
      if (req.method !== 'GET') {
        throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
      }
      const queue = this.options.approval;
      if (queue === null) {
        throw new ProtocolError(404, 'not_found', 'write approvals are not available');
      }
      const approvalId = req.query.get('approvalId');
      if (approvalId === undefined || approvalId.length === 0) {
        throw new ProtocolError(400, 'bad_request', 'missing query parameter: approvalId');
      }
      const wait = this.intParam(req.query, 'wait', 0, 0, APPROVAL_POLL_MAX_MS);
      return rawJsonResponse(200, queue.handleStatus(approvalId, wait));
    }
    if (path === '/v1/audit') {
      if (req.method !== 'GET') {
        throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
      }
      const audit = this.options.audit;
      if (audit === null) {
        throw new ProtocolError(404, 'not_found', 'audit log is not available');
      }
      const limit = this.intParam(req.query, 'limit', 50, 1, AUDIT_MAX);
      const since = this.optionalLong(req.query, 'since', 0);
      const action = req.query.get('action') ?? '';
      return rawJsonResponse(200, audit.queryJson(limit, since === null ? -1 : since, action));
    }

    if (req.method !== 'GET') {
      throw new ProtocolError(405, 'method_not_allowed', 'method not allowed: ' + req.method);
    }
    if (path === '/v1/info') {
      return jsonResponse(200, this.jsonInfo(req.query));
    }
    if (path === '/v1/index/status') {
      return jsonResponse(200, this.indexStatusJson(undefined));
    }
    if (path === '/v1/fs/list') {
      const g = this.gateReadPath(req, 'read.list');
      if (g !== null) {
        return g;
      }
      return jsonResponse(200, this.jsonList(req.query, this.clientFor(req)));
    }
    if (path === '/v1/fs/stat') {
      const g = this.gateReadPath(req, 'read.stat');
      if (g !== null) {
        return g;
      }
      return jsonResponse(200, this.jsonStat(req.query));
    }
    if (path === '/v1/fs/search') {
      const g = this.gateScopedRead(req, 'read.search');
      if (g !== null) {
        return g;
      }
      return jsonResponse(200, this.jsonSearch(req.query, this.clientFor(req)));
    }
    if (path === '/v1/fs/recent') {
      const g = this.gateScopedRead(req, 'read.recent');
      if (g !== null) {
        return g;
      }
      return jsonResponse(200, this.jsonRecent(req.query, this.clientFor(req)));
    }
    if (path === '/v1/fs/read_text') {
      const g = this.gateReadPath(req, 'read.read_text');
      if (g !== null) {
        return g;
      }
      return jsonResponse(200, this.jsonReadText(req.query));
    }
    if (path === '/v1/fs/content') {
      const g = this.gateReadPath(req, 'read.content');
      if (g !== null) {
        return g;
      }
      return this.streamContent(req, req.query);
    }
    if (path === '/v1/fs/thumbnail') {
      throw new ProtocolError(404, 'not_found', 'thumbnail is not available on this HarmonyOS build yet');
    }
    if (path === '/v1/screen') {
      throw new ProtocolError(404, 'not_found', 'screen snapshot is not available on this HarmonyOS build yet');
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

  private optionalLong(query: Map<string, string>, name: string, min: number): number | null {
    const raw = query.get(name);
    if (raw === undefined || raw.length === 0) {
      return null;
    }
    if (!new RegExp('^-?\\d+$').test(raw)) {
      throw new ProtocolError(400, 'bad_request', name + ' must be an integer');
    }
    const n = Number(raw);
    if (!isFinite(n) || n < min) {
      throw new ProtocolError(400, 'bad_request', name + ' must be >= ' + min);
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

  /** Read paths hide the reserved trash folder (404). */
  private readPath(query: Map<string, string>, key: string = 'path'): string[] {
    const segs = VirtualPath.parse(query.get(key), key);
    for (const s of segs) {
      if (s === TRASH_DIR) {
        throw new ProtocolError(404, 'not_found', 'path not found: /' + segs.join('/'));
      }
    }
    return segs;
  }

  private parseWritePath(raw: string | undefined): string[] {
    const segs = VirtualPath.parse(raw, 'path');
    for (const s of segs) {
      if (s === TRASH_DIR) {
        throw new ProtocolError(400, 'invalid_path', 'reserved path segment: ' + TRASH_DIR);
      }
    }
    return segs;
  }

  private parseJson(req: HttpRequest): Object {
    let parsed: Object;
    try {
      parsed = JSON.parse(decodeUtf8(req.body)) as Object;
    } catch (e) {
      throw new ProtocolError(400, 'bad_request', 'request body must be a JSON object');
    }
    if (parsed === null || parsed === undefined || Array.isArray(parsed)) {
      throw new ProtocolError(400, 'bad_request', 'request body must be a JSON object');
    }
    return parsed;
  }

  private requireStringField(v: string | undefined, name: string): string {
    if (typeof v !== 'string') {
      throw new ProtocolError(400, 'bad_request', 'invalid or missing field: ' + name);
    }
    const s = v.trim();
    if (s.length === 0 || s.length > 4096) {
      throw new ProtocolError(400, 'bad_request', 'invalid or missing field: ' + name);
    }
    return s;
  }

  // ---------------------------------------------------------------------
  // 索引（M2）
  // ---------------------------------------------------------------------

  /** 只有读取权限为「允许」的文件夹参与后台索引（「询问」「禁止」不提前扫描） */
  private indexRoots(): ServedRoot[] {
    const out: ServedRoot[] = [];
    for (const r of this.roots) {
      if (r.readMode === 'allow') {
        out.push(r);
      }
    }
    return out;
  }

  private ensureIndex(): BuiltIndex | null {
    if (!this.options.indexEnabled) {
      return null;
    }
    const now = Date.now();
    const cur = this.builtIndex;
    if (cur === null || this.indexDirty || now - cur.updatedAtMs > INDEX_MAX_AGE_MS) {
      const fresh = BuiltIndex.build(this.indexRoots(), SEARCH_MAX_VISITED, SEARCH_TIMEOUT_MS, TRASH_DIR);
      this.builtIndex = fresh;
      this.indexDirty = false;
      return fresh;
    }
    return cur;
  }

  private rebuildIndex(): BuiltIndex | null {
    if (!this.options.indexEnabled) {
      return null;
    }
    const fresh = BuiltIndex.build(this.indexRoots(), SEARCH_MAX_VISITED, SEARCH_TIMEOUT_MS, TRASH_DIR);
    this.builtIndex = fresh;
    this.indexDirty = false;
    return fresh;
  }

  private indexStatusJson(ok: boolean | undefined): IndexStatusJson {
    const idx = this.options.indexEnabled ? this.ensureIndex() : null;
    const rootStatus: IndexRootStatusJson[] = [];
    for (const r of this.roots) {
      if (r.readMode !== 'allow') {
        continue;
      }
      const stat = idx === null ? undefined : idx.rootStats.get(r.alias);
      rootStatus.push({
        alias: r.alias,
        entries: stat === undefined ? 0 : stat.entries,
        truncated: stat === undefined ? false : stat.truncated,
        updatedAtMs: stat === undefined ? 0 : stat.updatedAtMs
      });
    }
    const out: IndexStatusJson = {
      enabled: this.options.indexEnabled,
      ready: idx !== null,
      building: false,
      entries: idx === null ? 0 : idx.entries.length,
      truncated: idx === null ? false : idx.truncated,
      updatedAtMs: idx === null ? 0 : idx.updatedAtMs,
      source: idx !== null ? 'index' : 'none',
      roots: rootStatus
    };
    if (ok !== undefined) {
      out.ok = ok;
    }
    return out;
  }

  // ---------------------------------------------------------------------
  // 端点：info / list / stat
  // ---------------------------------------------------------------------

  private countRoot(root: ServedRoot): RootCountInfo {
    const deadline = Date.now() + SEARCH_TIMEOUT_MS;
    const stack: FsNode[] = [];
    stack.push(root.fs.rootNode());
    let count = 0;
    let bytes = 0;
    let truncated = false;
    let stop = false;
    while (stack.length > 0 && !stop) {
      if (Date.now() > deadline || count >= SEARCH_MAX_VISITED) {
        truncated = true;
        break;
      }
      const cur = stack.pop() as FsNode;
      let children: FsNode[] = [];
      try {
        children = root.fs.children(cur);
      } catch (e) {
        continue;
      }
      for (const child of children) {
        if (child.name === TRASH_DIR) {
          continue;
        }
        if (Date.now() > deadline || count >= SEARCH_MAX_VISITED) {
          truncated = true;
          stop = true;
          break;
        }
        count++;
        if (child.isDir) {
          stack.push(child);
        } else if (child.size > 0) {
          bytes += child.size;
        }
      }
    }
    return { entryCount: count, totalBytes: bytes, truncated: truncated };
  }

  private jsonInfo(query: Map<string, string>): InfoJson {
    const details = query.get('details') === '1' || query.get('details') === 'true';
    const rootDtos: RootInfoJson[] = [];
    for (const r of this.roots) {
      const item = rootInfoJson(r.alias, r.name, 'ok', r.readMode, r.writeMode);
      if (details && r.readMode === 'allow') {
        const counts = this.countRoot(r);
        item.entryCount = counts.entryCount;
        item.totalBytes = counts.totalBytes;
        item.truncated = counts.truncated;
      }
      rootDtos.push(item);
    }
    const screenHandler = this.options.screen;
    const screenReady = screenHandler !== undefined && screenHandler !== null && screenHandler.available();
    const castHandler = this.options.cast;
    const castReady = this.options.castEnabled() && castHandler !== undefined && castHandler !== null && castHandler.available();
    const caps: CapabilitiesJson = capabilitiesJson(this.options.indexEnabled, screenReady, false, castReady);
    const exp = this.options.sessionExpiresAtMs;
    return infoJson(PROTO_VERSION, this.deviceId, this.deviceName, this.platform, rootDtos, Date.now(),
      caps, exp === null ? undefined : exp);
  }

  private jsonList(query: Map<string, string>, client: ClientInfo): ListJson {
    const segs = this.readPath(query);
    const offset = this.intParam(query, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = this.intParam(query, 'limit', DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
    const vpath = VirtualPath.join(segs);

    const all: Listed[] = [];
    if (segs.length === 0) {
      for (const root of this.roots) {
        if (root.readMode === 'deny' || !this.readVisible('/' + root.alias, client)) {
          // 禁止或未获询问授权的路径不出现在列表里（/v1/info 仍可看到根权限档位）
          continue;
        }
        all.push(new Listed('/' + root.alias, root.alias, root.fs.rootNode()));
      }
    } else {
      const node = this.resolveNode(segs, vpath);
      if (!node.isDir) {
        throw new ProtocolError(400, 'not_a_directory', 'not a directory: ' + vpath);
      }
      const root = this.rootFor(segs[0]);
      for (const child of root.fs.children(node)) {
        if (child.name === TRASH_DIR) {
          continue;
        }
        const childPath = vpath + '/' + child.name;
        if (this.readVisible(childPath, client)) {
          all.push(new Listed(childPath, child.name, child));
        }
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
    const segs = this.readPath(query);
    if (segs.length === 0) {
      return { path: '/', name: '/', kind: 'dir', size: 0 };
    }
    const vpath = VirtualPath.join(segs);
    const node = this.resolveNode(segs, vpath);
    const name = segs.length === 1 ? segs[0] : segs[segs.length - 1];
    return entryJson(vpath, name, node);
  }

  private parseExtSet(raw: string | undefined): Set<string> | null {
    if (raw === undefined || raw.trim().length === 0) {
      return null;
    }
    const out: Set<string> = new Set<string>();
    for (const tokenRaw of raw.split(',')) {
      const token = tokenRaw.trim().toLowerCase();
      if (token.length === 0) {
        continue;
      }
      if (token.includes('/')) {
        throw new ProtocolError(400, 'bad_request', "ext tokens must not contain '/'");
      }
      const group = EXT_GROUPS.get(token);
      if (group !== undefined) {
        for (const e of group) {
          out.add(e);
        }
      } else {
        out.add(token.startsWith('.') ? token.substring(1) : token);
      }
    }
    return out.size > 0 ? out : null;
  }

  private parseFilter(query: Map<string, string>, defaultKind: string): EntryFilter {
    const kind = query.get('kind') ?? defaultKind;
    if (kind !== 'any' && kind !== 'file' && kind !== 'dir') {
      throw new ProtocolError(400, 'bad_request', 'kind must be any, file or dir');
    }
    return new EntryFilter(
      kind,
      this.parseExtSet(query.get('ext')),
      this.optionalLong(query, 'since', 0),
      this.optionalLong(query, 'until', 0),
      this.optionalLong(query, 'minSize', 0),
      this.optionalLong(query, 'maxSize', 0)
    );
  }

  private nodeMatches(name: string, node: FsNode, f: EntryFilter): boolean {
    const isDir = node.isDir;
    if (f.kind === 'file' && isDir) {
      return false;
    }
    if (f.kind === 'dir' && !isDir) {
      return false;
    }
    if (f.exts !== null) {
      if (isDir) {
        return false;
      }
      const dot = name.lastIndexOf('.');
      const ext = dot >= 0 ? name.substring(dot + 1).toLowerCase() : '';
      if (!f.exts.has(ext)) {
        return false;
      }
    }
    if (f.since !== null || f.until !== null) {
      const m = node.mtimeMs;
      if (m === null || m === undefined) {
        return false;
      }
      if (f.since !== null && m < f.since) {
        return false;
      }
      if (f.until !== null && m > f.until) {
        return false;
      }
    }
    if (f.minSize !== null || f.maxSize !== null) {
      if (isDir) {
        return false;
      }
      if (f.minSize !== null && node.size < f.minSize) {
        return false;
      }
      if (f.maxSize !== null && node.size > f.maxSize) {
        return false;
      }
    }
    return true;
  }

  private rootPrefix(query: Map<string, string>, what: string): string {
    const rootRaw = query.get('root');
    if (rootRaw === undefined || rootRaw.length === 0 || rootRaw === '/') {
      return '';
    }
    const segs = this.readPath(query, 'root');
    const vpath = VirtualPath.join(segs);
    const node = this.resolveNode(segs, vpath);
    if (!node.isDir) {
      throw new ProtocolError(400, 'not_a_directory', what + ' root is not a directory: ' + vpath);
    }
    return vpath;
  }

  private walk(query: Map<string, string>, defaultKind: string, requireName: boolean, client: ClientInfo): WalkOut {
    let q = '';
    if (requireName) {
      q = (query.get('q') ?? '').toLowerCase();
      if (q.length === 0) {
        throw new ProtocolError(400, 'bad_request', 'missing query parameter: q');
      }
    }
    const rootRaw = query.get('root');
    const rootSegs: string[] = (rootRaw === undefined || rootRaw.length === 0 || rootRaw === '/')
      ? [] : this.readPath(query, 'root');
    const filter = this.parseFilter(query, defaultKind);

    const starts: DirRef[] = [];
    if (rootSegs.length === 0) {
      // 多根汇总（全局搜索/最近文件）只覆盖读取权限为「允许」的文件夹；
      // 「询问」需电脑显式指定 root 并获批，「禁止」永不参与。
      for (const root of this.roots) {
        if (root.readMode !== 'allow' || !this.readVisible('/' + root.alias, client)) {
          continue;
        }
        starts.push(new DirRef('/' + root.alias, root.fs.rootNode(), root));
      }
    } else {
      const vpath = VirtualPath.join(rootSegs);
      const node = this.resolveNode(rootSegs, vpath);
      if (!node.isDir) {
        throw new ProtocolError(400, 'not_a_directory', 'root is not a directory: ' + vpath);
      }
      starts.push(new DirRef(vpath, node, this.rootFor(rootSegs[0])));
    }

    const deadline = Date.now() + SEARCH_TIMEOUT_MS;
    const hits: WalkHit[] = [];
    let visited = 0;
    let truncated = false;
    const stack: DirRef[] = [];
    for (let i = starts.length - 1; i >= 0; i--) {
      stack.push(starts[i]);
    }

    while (stack.length > 0) {
      if (Date.now() > deadline || visited >= SEARCH_MAX_VISITED || hits.length >= SEARCH_MATCH_CAP) {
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
      const sorted = children.slice();
      sorted.sort((a: FsNode, b: FsNode): number => {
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
      for (const child of sorted) {
        if (child.name === TRASH_DIR) {
          continue;
        }
        if (Date.now() > deadline || visited >= SEARCH_MAX_VISITED) {
          truncated = true;
          stop = true;
          break;
        }
        visited++;
        const childV = cur.vpath + '/' + child.name;
        if (!this.readVisible(childV, client)) {
          continue;
        }
        const nameOk = !requireName || child.name.toLowerCase().includes(q);
        if (nameOk && this.nodeMatches(child.name, child, filter)) {
          hits.push(new WalkHit(childV, child.name, child));
          if (hits.length >= SEARCH_MATCH_CAP) {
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
    return new WalkOut(hits, truncated, visited);
  }

  private jsonSearch(query: Map<string, string>, client: ClientInfo): SearchJson {
    const sortRaw = query.get('sort');
    const sort = sortRaw === undefined || sortRaw.length === 0 ? null : sortRaw;
    if (sort !== null && sort !== 'name' && sort !== 'mtime' && sort !== 'size') {
      throw new ProtocolError(400, 'bad_request', 'sort must be name, mtime or size');
    }
    const qLower = (query.get('q') ?? '').toLowerCase();
    if (qLower.length === 0) {
      throw new ProtocolError(400, 'bad_request', 'missing query parameter: q');
    }
    const limit = this.intParam(query, 'limit', DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
    const filter = this.parseFilter(query, 'any');
    const prefix = this.rootPrefix(query, 'search');

    // 指定了「询问」档的根（已获批放行）时，索引里没有它，退回现场遍历
    const scoped = this.scopedRoot(query);
    const idx = scoped !== null && scoped.readMode !== 'allow' ? null : this.ensureIndex();
    if (idx !== null) {
      const res: IndexQueryResult = idx.query(prefix, qLower,
        (name: string, node: FsNode): boolean => this.nodeMatches(name, node, filter), sort, limit);
      const matches: EntryJson[] = [];
      for (const hit of res.hits) {
        if (this.readVisible(hit.vpath, client)) {
          matches.push(entryJson(hit.vpath, hit.name, hit.node));
        }
      }
      return {
        matches: matches,
        truncated: res.truncated,
        visited: res.visited,
        total: res.total,
        source: 'index'
      };
    }

    const out = this.walk(query, 'any', true, client);
    const ordered = out.hits.slice();
    if (sort === 'name') {
      ordered.sort((a: WalkHit, b: WalkHit): number => {
        const la = a.name.toLowerCase();
        const lb = b.name.toLowerCase();
        return la < lb ? -1 : (la > lb ? 1 : 0);
      });
    } else if (sort === 'mtime') {
      ordered.sort((a: WalkHit, b: WalkHit): number => {
        const ma = a.node.mtimeMs ?? 0;
        const mb = b.node.mtimeMs ?? 0;
        if (mb !== ma) {
          return mb > ma ? 1 : -1;
        }
        return a.vpath < b.vpath ? -1 : (a.vpath > b.vpath ? 1 : 0);
      });
    } else if (sort === 'size') {
      ordered.sort((a: WalkHit, b: WalkHit): number => {
        const sa = a.node.isDir ? 0 : a.node.size;
        const sb = b.node.isDir ? 0 : b.node.size;
        if (sb !== sa) {
          return sb > sa ? 1 : -1;
        }
        return a.vpath < b.vpath ? -1 : (a.vpath > b.vpath ? 1 : 0);
      });
    }
    const total = ordered.length;
    const page = ordered.slice(0, Math.min(limit, total));
    const matches: EntryJson[] = [];
    for (const hit of page) {
      matches.push(entryJson(hit.vpath, hit.name, hit.node));
    }
    return {
      matches: matches,
      truncated: out.truncated || total > page.length,
      visited: out.visited,
      total: total,
      source: 'walk'
    };
  }

  private jsonRecent(query: Map<string, string>, client: ClientInfo): SearchJson {
    const limit = this.intParam(query, 'limit', DEFAULT_RECENT_LIMIT, 1, MAX_RECENT_LIMIT);
    const filter = this.parseFilter(query, 'file');
    const prefix = this.rootPrefix(query, 'recent');

    const scoped = this.scopedRoot(query);
    const idx = scoped !== null && scoped.readMode !== 'allow' ? null : this.ensureIndex();
    if (idx !== null) {
      const res: IndexQueryResult = idx.query(prefix, null,
        (name: string, node: FsNode): boolean => this.nodeMatches(name, node, filter), 'mtime', limit);
      const matches: EntryJson[] = [];
      for (const hit of res.hits) {
        if (this.readVisible(hit.vpath, client)) {
          matches.push(entryJson(hit.vpath, hit.name, hit.node));
        }
      }
      return {
        matches: matches,
        truncated: res.truncated,
        visited: res.visited,
        total: res.total,
        source: 'index'
      };
    }

    const out = this.walk(query, 'file', false, client);
    const ordered = out.hits.slice();
    ordered.sort((a: WalkHit, b: WalkHit): number => {
      const ma = a.node.mtimeMs ?? 0;
      const mb = b.node.mtimeMs ?? 0;
      if (mb !== ma) {
        return mb > ma ? 1 : -1;
      }
      return a.vpath < b.vpath ? -1 : (a.vpath > b.vpath ? 1 : 0);
    });
    const total = ordered.length;
    const page = ordered.slice(0, Math.min(limit, total));
    const matches: EntryJson[] = [];
    for (const hit of page) {
      matches.push(entryJson(hit.vpath, hit.name, hit.node));
    }
    return {
      matches: matches,
      truncated: out.truncated || total > page.length,
      visited: out.visited,
      total: total,
      source: 'walk'
    };
  }

  private jsonReadText(query: Map<string, string>): ReadTextJson {
    const segs = this.readPath(query);
    const offset = this.intParam(query, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = this.intParam(query, 'limit', 65536, 1, MAX_TEXT_READ);
    const encodingRaw = normalizeEncoding(query.get('encoding'));
    const linesSpec = parseLineSpec(query.get('lines'));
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
    const root = this.rootFor(segs[0]);

    if (linesSpec !== null) {
      const readLen = size >= 0 ? Math.min(size, MAX_TEXT_FILE + 1) : MAX_TEXT_FILE + 1;
      const bytes = root.fs.readRange(node, 0, readLen);
      if (bytes.length > MAX_TEXT_FILE) {
        throw new ProtocolError(413, 'too_large', 'file is larger than ' + MAX_TEXT_FILE + ' bytes');
      }
      const decoded = decodeText(bytes, encodingRaw, this.options.gbkDecoder);
      const sel = selectLines(decoded.text, linesSpec);
      return readTextJson(vpath, 0, encodeUtf8(sel.text).length,
        size >= 0 ? size : bytes.length, sel.truncated, sel.text, decoded.encoding,
        sel.lineStart, sel.lineEnd, sel.totalLines);
    }

    if (size >= 0 && offset >= size) {
      let enc = encodingRaw;
      if (enc === 'auto') {
        enc = 'utf-8';
      } else if (enc === 'utf-16') {
        enc = 'utf-16le';
      }
      return readTextJson(vpath, offset, 0, size, false, '', enc);
    }
    const readLen = size >= 0 ? Math.min(limit, size - offset) : limit;
    const bytes = root.fs.readRange(node, offset, readLen);
    const slice = bytes.length > limit ? bytes.slice(0, limit) : bytes;
    const wantsUtf16 = encodingRaw === 'utf-16' || encodingRaw === 'utf-16le' || encodingRaw === 'utf-16be';
    if (!wantsUtf16 && containsNul(slice)) {
      throw new ProtocolError(415, 'not_text', 'content contains NUL bytes; use /v1/fs/content instead');
    }
    const decoded = decodeText(slice, encodingRaw, this.options.gbkDecoder);
    const total = size >= 0 ? size : offset + slice.length;
    const bytesRead = slice.length;
    return readTextJson(vpath, offset, bytesRead, total, offset + bytesRead < total,
      decoded.text, decoded.encoding);
  }

  private streamContent(req: HttpRequest, query: Map<string, string>): HttpResponse {
    const segs = this.readPath(query);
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

  // ---------------------------------------------------------------------
  // ZIP（M2）
  // ---------------------------------------------------------------------

  private handleZip(req: HttpRequest): HttpResponse {
    const body = this.parseJson(req) as ZipBody;
    const rawPaths = body.paths;
    if (rawPaths === undefined || !Array.isArray(rawPaths)) {
      throw new ProtocolError(400, 'bad_request', 'paths must be a non-empty array');
    }
    const pathList = rawPaths as Object[];
    if (pathList.length === 0) {
      throw new ProtocolError(400, 'bad_request', 'paths must be a non-empty array');
    }
    if (pathList.length > MAX_ZIP_FILES) {
      throw new ProtocolError(400, 'bad_request', 'at most ' + MAX_ZIP_FILES + ' paths per zip');
    }
    const plans: ZipPlan[] = [];
    const used: Set<string> = new Set<string>();
    const gated: Set<string> = new Set<string>();
    const client = this.clientFor(req);
    let totalSize = 0;
    for (const raw of pathList) {
      if (typeof raw !== 'string') {
        throw new ProtocolError(400, 'bad_request', 'paths must be strings');
      }
      const q: Map<string, string> = new Map<string, string>();
      q.set('path', raw as string);
      const segs = this.readPath(q);
      if (segs.length === 0) {
        throw new ProtocolError(400, 'not_a_file', 'not a file: /');
      }
      const vpath = VirtualPath.join(segs);
      const fileRuleGate = this.gateReadSegments(segs, 'read.zip', client, false);
      if (fileRuleGate !== null) {
        return fileRuleGate;
      }
      const node = this.resolveNode(segs, vpath);
      if (node.isDir) {
        throw new ProtocolError(400, 'not_a_file', 'not a file: ' + vpath);
      }
      if (node.size > 0) {
        totalSize += node.size;
      }
      if (totalSize > MAX_ZIP_BYTES) {
        throw new ProtocolError(413, 'too_large', 'zip exceeds ' + MAX_ZIP_BYTES + ' bytes');
      }
      const root = this.rootFor(segs[0]);
      // 逐根过读取网关：deny → 403；ask 且未获批 → 202 待审批（按路径顺序逐个文件夹询问）
      if (!gated.has(root.alias)) {
        gated.add(root.alias);
        const g = this.gateRootRead(root, 'read.zip', '/' + root.alias, client);
        if (g !== null) {
          return g;
        }
      }
      let name = segs.join('/');
      if (used.has(name)) {
        const dot = name.lastIndexOf('.');
        const slash = name.lastIndexOf('/');
        const base = dot > slash ? name.substring(0, dot) : name;
        const ext = dot > slash ? name.substring(dot) : '';
        let i = 2;
        while (used.has(base + '~' + i + ext)) {
          i++;
        }
        name = base + '~' + i + ext;
      }
      used.add(name);
      plans.push(new ZipPlan(name, root, node));
    }
    const sources: ZipSource[] = [];
    for (const plan of plans) {
      const len = plan.node.size >= 0 ? plan.node.size : 0;
      const data = plan.root.fs.readRange(plan.node, 0, len);
      sources.push(new ZipSource(plan.name, data, plan.node.mtimeMs ?? Date.now()));
    }
    const zipBytes = buildStoreZip(sources);
    const headers = new Map<string, string>();
    headers.set('Content-Type', 'application/zip');
    headers.set('Cache-Control', 'no-store');
    return new HttpResponse(200, headers, zipBytes, null);
  }

  // ---------------------------------------------------------------------
  // M3 写入：此处只做校验并入队；审批通过后由 ApprovalQueue 执行闭包
  // ---------------------------------------------------------------------

  private requireWriteQueue(): ApprovalQueue {
    const queue = this.options.approval;
    if (queue === null) {
      throw new ProtocolError(403, 'write_disabled', '手机端审批通道不可用，无法写入');
    }
    return queue;
  }

  /** 写入权限为「禁止」直接 403；「允许」/「询问」交给 submitOrRun 决定是否弹窗 */
  private writeRoot(alias: string): ServedRoot {
    const root = this.rootFor(alias);
    if (root.writeMode === 'deny') {
      throw new ProtocolError(403, 'write_denied',
        '写入 /' + alias + ' 已被手机端设为「禁止」；请在 PhoneBridge 的可访问文件夹里调整写入权限');
    }
    return root;
  }

  /** 路径规则优先；目录「允许」默认免审批，只有最终模式为「询问」才进入 60 秒审批队列。 */
  private submitOrRun(root: ServedRoot, action: string, path: string, targetPath: string, bytes: number,
    client: ClientInfo, mode: PermissionMode, run: () => string): HttpResponse {
    if (mode === 'deny') {
      throw new ProtocolError(403, 'write_denied', '操作 ' + path + ' 已被安全中心的文件规则禁止');
    }
    if (mode === 'allow') {
      try {
        const result = run();
        this.options.audit?.log(action, client.clientId, client.clientName, path, targetPath, true, '');
        return rawJsonResponse(200, result);
      } catch (e) {
        this.options.audit?.log(action, client.clientId, client.clientName, path, targetPath, false, errText(e as Object));
        throw e as Error;
      }
    }
    const queue = this.requireWriteQueue();
    return rawJsonResponse(202, queue.submit(action, path, targetPath, bytes, client, run));
  }

  private entryResult(e: EntryJson): EntryResultJson {
    const out: EntryResultJson = { path: e.path, name: e.name, kind: e.kind, size: e.size };
    if (e.mtimeMs !== undefined) {
      out.mtimeMs = e.mtimeMs;
    }
    if (e.mime !== undefined) {
      out.mime = e.mime;
    }
    return out;
  }

  private ensureDir(fs: RootFs, segs: string[]): void {
    try {
      fs.mkdir(segs, true);
    } catch (e) {
      if (e instanceof ProtocolError && e.code === 'already_exists') {
        return;
      }
      throw e as Error;
    }
  }

  private handlePutContent(req: HttpRequest): HttpResponse {
    const segs = this.parseWritePath(req.query.get('path'));
    if (segs.length < 2) {
      throw new ProtocolError(400, 'bad_request', 'cannot write to a shared root');
    }
    const root = this.writeRoot(segs[0]);
    const rel = segs.slice(1);
    const vpath = '/' + segs.join('/');
    const parentSegs = segs.slice(0, segs.length - 1);
    const parentVpath = '/' + parentSegs.join('/');
    const parent = parentSegs.length === 1 ? root.fs.rootNode() : this.resolveNode(parentSegs, parentVpath);
    if (!parent.isDir) {
      throw new ProtocolError(400, 'not_a_directory', 'parent is not a directory: ' + parentVpath);
    }
    const name = rel[rel.length - 1];
    let existing: FsNode | null = null;
    for (const child of root.fs.children(parent)) {
      if (child.name === name) {
        existing = child;
        break;
      }
    }
    const overwriteRaw = req.query.get('overwrite') ?? '';
    const overwrite = overwriteRaw === '1' || overwriteRaw === 'true';
    if (existing !== null) {
      if (existing.isDir) {
        throw new ProtocolError(400, 'not_a_file', 'target is a directory: ' + vpath);
      }
      if (!overwrite) {
        throw new ProtocolError(409, 'already_exists', 'file already exists: ' + vpath + ' (pass overwrite=1)');
      }
    }
    const bytes = req.body;
    if (bytes.length > MAX_WRITE_BYTES) {
      throw new ProtocolError(413, 'too_large', 'request body exceeds ' + MAX_WRITE_BYTES + ' bytes');
    }
    const sha = toHex(sha256(bytes));
    const client = this.clientFor(req);
    const wasExisting = existing !== null;
    const fallbackWrite: PermissionMode = existing !== null || root.writeMode !== 'ask' ? root.writeMode : 'allow';
    const mode = securityModeFor(this.fileRules(), vpath, 'write', fallbackWrite);
    return this.submitOrRun(root, 'write.put', vpath, '', bytes.length, client, mode, (): string => {
      const node = root.fs.writeFile(rel, bytes, overwrite);
      const base = entryJson(vpath, node.name.length > 0 ? node.name : name, node);
      const out = this.entryResult(base);
      out.sha256 = sha;
      out.overwritten = wasExisting;
      this.indexDirty = true;
      return JSON.stringify(out);
    });
  }

  private handleMkdir(req: HttpRequest): HttpResponse {
    const body = this.parseJson(req) as MkdirBody;
    const segs = this.parseWritePath(this.requireStringField(body.path, 'path'));
    const parents = body.parents === undefined ? true : body.parents;
    if (segs.length < 2) {
      throw new ProtocolError(400, 'bad_request', 'cannot create a shared root');
    }
    const root = this.writeRoot(segs[0]);
    const rel = segs.slice(1);
    const vpath = '/' + segs.join('/');
    if (root.fs.resolve(rel) !== null) {
      throw new ProtocolError(409, 'already_exists', 'already exists: ' + vpath);
    }
    if (!parents && root.fs.resolve(rel.slice(0, rel.length - 1)) === null) {
      throw new ProtocolError(404, 'not_found', 'parent directory not found: ' + vpath);
    }
    const client = this.clientFor(req);
    const fallbackWrite: PermissionMode = root.writeMode === 'ask' ? 'allow' : root.writeMode;
    const mode = securityModeFor(this.fileRules(), vpath, 'write', fallbackWrite);
    return this.submitOrRun(root, 'write.mkdir', vpath, '', 0, client, mode, (): string => {
      const node = root.fs.mkdir(rel, parents);
      this.indexDirty = true;
      return JSON.stringify(this.entryResult(entryJson(vpath, node.name.length > 0 ? node.name : rel[rel.length - 1], node)));
    });
  }

  private handleMove(req: HttpRequest): HttpResponse {
    const body = this.parseJson(req) as MoveBody;
    const fromSegs = this.parseWritePath(this.requireStringField(body.from, 'from'));
    const toSegs = this.parseWritePath(this.requireStringField(body.to, 'to'));
    const overwrite = body.overwrite === undefined ? false : body.overwrite;
    if (fromSegs.length < 2 || toSegs.length < 2) {
      throw new ProtocolError(400, 'bad_request', 'cannot move a shared root');
    }
    if (fromSegs[0] !== toSegs[0]) {
      throw new ProtocolError(400, 'cross_root', 'move only supports paths inside the same root');
    }
    const root = this.writeRoot(fromSegs[0]);
    const fromRel = fromSegs.slice(1);
    const toRel = toSegs.slice(1);
    const fromVpath = '/' + fromSegs.join('/');
    const toVpath = '/' + toSegs.join('/');
    const src = this.resolveNode(fromSegs, fromVpath);
    if (src.isDir && toVpath.startsWith(fromVpath + '/')) {
      throw new ProtocolError(400, 'bad_request', 'cannot move a directory into itself');
    }
    if (fromVpath === toVpath) {
      throw new ProtocolError(400, 'bad_request', 'source and destination are the same');
    }
    const parentSegs = toSegs.slice(0, toSegs.length - 1);
    const destParentPath = '/' + parentSegs.join('/');
    let destParent: FsNode | null = null;
    try {
      destParent = parentSegs.length === 1 ? root.fs.rootNode() : this.resolveNode(parentSegs, destParentPath);
    } catch (e) {
      destParent = null;
    }
    if (destParent === null) {
      throw new ProtocolError(404, 'not_found', 'destination parent not found: ' + toVpath);
    }
    if (!destParent.isDir) {
      throw new ProtocolError(400, 'not_a_directory', 'destination parent is not a directory');
    }
    let existing: FsNode | null = null;
    for (const child of root.fs.children(destParent)) {
      if (child.name === toRel[toRel.length - 1]) {
        existing = child;
        break;
      }
    }
    if (existing !== null && !overwrite) {
      throw new ProtocolError(409, 'already_exists', 'destination already exists: ' + toVpath);
    }
    const client = this.clientFor(req);
    const mode = strictestSecurityMode(
      securityModeFor(this.fileRules(), fromVpath, 'write', root.writeMode),
      securityModeFor(this.fileRules(), toVpath, 'write', root.writeMode));
    return this.submitOrRun(root, 'write.move', fromVpath, toVpath, 0, client, mode, (): string => {
      const node = root.fs.move(fromRel, toRel, overwrite);
      this.indexDirty = true;
      return JSON.stringify(this.entryResult(entryJson(toVpath,
        node.name.length > 0 ? node.name : toRel[toRel.length - 1], node)));
    });
  }

  private handleDelete(req: HttpRequest): HttpResponse {
    const body = this.parseJson(req) as DeleteBody;
    const segs = this.parseWritePath(this.requireStringField(body.path, 'path'));
    const recursive = body.recursive === undefined ? false : body.recursive;
    if (segs.length < 2) {
      throw new ProtocolError(400, 'cannot_delete_root', 'cannot delete a shared root');
    }
    const root = this.writeRoot(segs[0]);
    const rel = segs.slice(1);
    const vpath = '/' + segs.join('/');
    const src = this.resolveNode(segs, vpath);
    if (src.isDir && !recursive) {
      let hasChild = false;
      for (const child of root.fs.children(src)) {
        if (child.name !== TRASH_DIR) {
          hasChild = true;
          break;
        }
      }
      if (hasChild) {
        throw new ProtocolError(409, 'not_empty', 'directory is not empty: ' + vpath + ' (pass recursive=1)');
      }
    }
    const client = this.clientFor(req);
    const mode = securityModeFor(this.fileRules(), vpath, 'delete', root.writeMode);
    return this.submitOrRun(root, 'write.delete', vpath, '', 0, client, mode, (): string => {
      const ts = String(Date.now());
      const trashParent: string[] = [TRASH_DIR, ts];
      for (let i = 0; i < rel.length - 1; i++) {
        trashParent.push(rel[i]);
      }
      this.ensureDir(root.fs, trashParent);
      const destRel: string[] = [];
      for (const s of trashParent) {
        destRel.push(s);
      }
      destRel.push(rel[rel.length - 1]);
      root.fs.move(rel, destRel, false);
      this.indexDirty = true;
      const out: PathTrashResultJson = {
        path: vpath,
        trashedTo: '/' + root.alias + '/' + destRel.join('/')
      };
      return JSON.stringify(out);
    });
  }

  private handleInboxClear(req: HttpRequest): HttpResponse {
    let inbox: ServedRoot | null = null;
    for (const r of this.roots) {
      if (r.alias === 'inbox') {
        inbox = r;
        break;
      }
    }
    if (inbox === null) {
      throw new ProtocolError(404, 'not_found', 'inbox is not available on this phone');
    }
    const root = inbox;
    const client = this.clientFor(req);
    const mode = securityModeFor(this.fileRules(), '/inbox', 'delete', 'ask');
    return this.submitOrRun(root, 'inbox.clear', '/inbox', '', 0, client, mode, (): string => {
      const kids: FsNode[] = [];
      for (const child of root.fs.children(root.fs.rootNode())) {
        if (child.name !== TRASH_DIR) {
          kids.push(child);
        }
      }
      if (kids.length === 0) {
        const empty: InboxClearResultJson = { removed: 0, trashedTo: null };
        return JSON.stringify(empty);
      }
      const ts = String(Date.now());
      const trashDir: string[] = [TRASH_DIR, ts];
      this.ensureDir(root.fs, trashDir);
      let removed = 0;
      for (const child of kids) {
        const dest: string[] = [TRASH_DIR, ts, child.name];
        root.fs.move([child.name], dest, false);
        removed++;
      }
      this.indexDirty = true;
      const out: InboxClearResultJson = {
        removed: removed,
        trashedTo: '/inbox/' + TRASH_DIR + '/' + ts
      };
      return JSON.stringify(out);
    });
  }
}

/** 传输层解析失败等场景直接构造 JSON 错误响应 */
export function jsonErrorResponse(status: number, code: string, message: string,
  extraHeaders?: Map<string, string>): HttpResponse {
  return jsonResponse(status, errorBody(code, message), extraHeaders);
}
