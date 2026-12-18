import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";

/**
 * Link layer: everything that talks to the phone.
 *
 * Plain HTTP + bearer-token client that lives in the same process as the MCP
 * server. All protocol v0.3 endpoints (read, index, zip, audit, writes with
 * phone-side approval) are exposed as methods here.
 */

export class PhoneBridgeError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "PhoneBridgeError";
    this.code = code;
    this.status = status;
  }
}

export interface PhoneRoot {
  alias: string;
  name: string;
  path: string;
  status?: "ok" | "missing" | "denied";
  writable?: boolean;
  /** 文件夹权限档位（协议 v0.3 扩展）：allow 允许 / ask 询问 / deny 禁止 */
  readMode?: "allow" | "ask" | "deny";
  writeMode?: "allow" | "ask" | "deny";
  entryCount?: number;
  totalBytes?: number;
  truncated?: boolean;
}

export interface PhoneCapabilities {
  pairing?: string;
  recent?: boolean;
  thumbnail?: boolean;
  searchFilters?: boolean;
  index?: boolean;
  zip?: boolean;
  inbox?: boolean;
  audit?: boolean;
  writes?: boolean;
  /** 界面快照能力：无障碍服务已启用且连接时为 true（`/v1/screen`） */
  screen?: boolean;
  /** Android 无障碍远程操控能力（POST /v1/control）。 */
  control?: boolean;
  /** 连续 H.264 屏幕采集与编码能力（GET /v1/cast/stream）。 */
  cast?: boolean;
  textEncodings?: string[];
}

export interface PhoneLimits {
  maxTextReadBytes: number;
  maxTextFileBytes: number;
  maxListLimit: number;
  maxSearchLimit: number;
  maxRecentLimit?: number;
  maxWriteBytes?: number;
  maxZipFiles?: number;
  maxZipBytes?: number;
}

export interface PhoneInfo {
  protoVersion: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  capabilities?: PhoneCapabilities;
  roots: PhoneRoot[];
  limits: PhoneLimits;
  timeMs: number;
  sessionExpiresAtMs?: number;
}

export interface Entry {
  path: string;
  name: string;
  kind: "file" | "dir";
  size: number;
  mtimeMs?: number;
  mime?: string;
}

export interface ListResult {
  path: string;
  entries: Entry[];
  nextOffset: number | null;
}

export interface SearchResult {
  matches: Entry[];
  truncated: boolean;
  visited?: number;
  total?: number;
  source?: "index" | "walk";
}

export interface SearchOptions {
  query: string;
  root?: string;
  kind?: SearchKind;
  limit?: number;
  ext?: string;
  since?: number;
  until?: number;
  minSize?: number;
  maxSize?: number;
  sort?: "name" | "mtime" | "size";
}

export interface RecentOptions {
  root?: string;
  kind?: "any" | "file" | "dir";
  ext?: string;
  since?: number;
  limit?: number;
}

export interface ThumbnailResult {
  data: Buffer;
  mimeType: string;
}

export interface ReadTextResult {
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

export interface ScreenNode {
  id: number;
  parent: number | null;
  depth: number;
  text?: string;
  desc?: string;
  hint?: string;
  viewId?: string;
  cls?: string;
  pkg?: string;
  /** [left, top, right, bottom] in screen pixels */
  bounds: [number, number, number, number];
  clickable?: boolean;
  longClickable?: boolean;
  editable?: boolean;
  checkable?: boolean;
  checked?: boolean;
  selected?: boolean;
  enabled?: boolean;
  focusable?: boolean;
  focused?: boolean;
  scrollable?: boolean;
  visible?: boolean;
}

export interface ScreenWindow {
  id: number;
  type: string;
  packageName?: string;
  title?: string;
  bounds?: [number, number, number, number];
  focused?: boolean;
  active?: boolean;
}

export interface ScreenScreenshot {
  mime: string;
  width: number;
  height: number;
  bytes: number;
  data?: string;
}

/** Accessibility UI event counter reported by phones that expose an accessibility tree (Android). */
export interface ScreenUiEvents {
  /** Monotonic count of window state / content change events seen by the phone so far. */
  count: number;
  lastAtMs?: number;
  lastType?: string;
}

export interface ScreenSnapshot {
  capturedAtMs: number;
  platform: string;
  width: number;
  height: number;
  orientation: "portrait" | "landscape";
  density?: number;
  packageName?: string;
  activity?: string;
  title?: string;
  windows: ScreenWindow[];
  nodes: ScreenNode[];
  nodeCount: number;
  nodesTruncated: boolean;
  accessibility?: { enabled: boolean; windowsIncluded?: boolean };
  /** Absent on phones without accessibility events (HarmonyOS, older builds). */
  uiEvents?: ScreenUiEvents;
  screenshot: ScreenScreenshot | null;
  errors?: string[];
}

export interface ScreenOptions {
  includeImage?: boolean;
  maxEdge?: number;
  maxNodes?: number;
}

export type ControlAction = "tap" | "long_press" | "swipe" | "key" | "set_text";

export interface ControlCommand {
  action: ControlAction;
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  durationMs?: number;
  key?: "back" | "home" | "recents" | "notifications" | "quick_settings";
  text?: string;
}

export interface ControlResult {
  ok: boolean;
  action: ControlAction;
  performedAtMs: number;
  /** uiEvents.count as of action completion (Android only): compare with later snapshots to detect UI activity. */
  uiEventCount?: number;
}

export interface ReadTextOptions {
  offset?: number;
  limit?: number;
  encoding?: "auto" | "utf-8" | "gbk" | "utf-16" | "utf-16le" | "utf-16be";
  lines?: string;
}

export interface IndexStatus {
  enabled: boolean;
  ready: boolean;
  building: boolean;
  entries: number;
  truncated?: boolean;
  updatedAtMs: number;
  source?: string;
  roots: { alias: string; entries: number; truncated: boolean; updatedAtMs: number }[];
  ok?: boolean;
}

export interface ApprovalResult {
  status: "pending" | "approved" | "denied" | "expired" | "failed";
  action?: string;
  approvalId?: string;
  expiresInSec?: number;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

export interface WriteSubmitResult {
  httpStatus: number;
  body: ApprovalResult & Record<string, unknown>;
}

export interface AuditEntry {
  atMs: number;
  action: string;
  clientId: string;
  clientName: string;
  path?: string;
  targetPath?: string;
  ok: boolean;
  detail?: string;
}

export interface AuditResult {
  entries: AuditEntry[];
  total: number;
}

export type SearchKind = "any" | "file" | "dir";

type QueryValue = string | number | undefined;

interface RequestOptions {
  query?: Record<string, QueryValue>;
  timeoutMs?: number;
}

export class PhoneBridgeClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
  }

  get target(): string {
    return this.baseUrl;
  }

  private buildUrl(pathname: string, query?: Record<string, QueryValue>): string {
    const u = new URL(this.baseUrl + pathname);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) u.searchParams.set(k, String(v));
      }
    }
    return u.toString();
  }

  private async toError(res: Response): Promise<PhoneBridgeError> {
    let code = "http_error";
    let message = `HTTP ${res.status} from phone`;
    try {
      const body = (await res.json()) as { error?: { code?: string; message?: string } };
      if (body?.error?.code) {
        code = String(body.error.code);
        message = String(body.error.message ?? message);
      }
    } catch {
      // keep defaults
    }
    return new PhoneBridgeError(code, message, res.status);
  }

  private async fetchOrThrow(url: string, init: RequestInit = {}): Promise<Response> {
    try {
      return await fetch(url, {
        ...init,
        redirect: "error",
        headers: { Authorization: `Bearer ${this.token}`, ...(init.headers ?? {}) },
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new PhoneBridgeError("unreachable", `cannot reach phone at ${this.baseUrl}: ${reason}`);
    }
  }

  private async requestJson<T>(pathname: string, opts: RequestOptions = {}): Promise<T> {
    const { query, timeoutMs = 15_000 } = opts;
    const url = this.buildUrl(pathname, query);
    for (let attempt = 0; attempt < 6; attempt++) {
      const res = await this.fetchOrThrow(url, { signal: AbortSignal.timeout(timeoutMs) });
      const approvalId = await this.pendingApprovalId(res, pathname);
      if (approvalId !== null) {
        await this.waitForReadApproval(approvalId);
        continue;
      }
      if (!res.ok) throw await this.toError(res);
      try {
        return (await res.json()) as T;
      } catch {
        throw new PhoneBridgeError("bad_response", `phone returned invalid JSON for ${pathname}`, res.status);
      }
    }
    throw new PhoneBridgeError("approval_pending", "手机端多次询问读取权限仍未放行；请在手机上点「允许」后重试。");
  }

  /**
   * 读取权限为「询问」时手机对读请求返回 202 {status:"pending", approvalId}；
   * 此时轮询 /v1/fs/approval 等机主点允许（60 秒 TTL），获批后调用方重试原请求即可
   * （手机端按 电脑+文件夹 记 2 分钟放行租约，后续同文件夹读取不再重复弹窗）。
   * 返回 null 表示不是待审批响应。
   */
  private async pendingApprovalId(res: Response, what: string): Promise<string | null> {
    if (res.status !== 202) return null;
    let body: { status?: string; approvalId?: string } | null = null;
    try {
      body = (await res.json()) as { status?: string; approvalId?: string };
    } catch {
      body = null;
    }
    if (body && body.status === "pending" && typeof body.approvalId === "string" && body.approvalId.length > 0) {
      return body.approvalId;
    }
    throw new PhoneBridgeError("bad_response", `phone returned an unexpected 202 for ${what}`, 202);
  }

  private async waitForReadApproval(approvalId: string): Promise<void> {
    const deadline = Date.now() + 66_000;
    let status: ApprovalResult = { status: "pending", approvalId };
    for (;;) {
      const remain = Math.max(0, deadline - Date.now());
      const started = Date.now();
      status = await this.approval(approvalId, Math.min(25_000, remain));
      if (status.status !== "pending") break;
      if (Date.now() >= deadline) break;
      const elapsed = Date.now() - started;
      if (elapsed < 250) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(250 - elapsed, Math.max(0, deadline - Date.now()))));
      }
    }
    if (status.status === "approved") return;
    if (status.status === "failed") {
      const e = status.error ?? { code: "read_failed", message: "the phone failed to handle the read request" };
      throw new PhoneBridgeError(e.code, e.message);
    }
    if (status.status === "denied") {
      throw new PhoneBridgeError("approval_denied", "手机端拒绝了本次读取（该文件夹的读取权限为「询问」，机主未点允许）。");
    }
    if (status.status === "expired") {
      throw new PhoneBridgeError("approval_expired", "手机端未在 60 秒内确认读取请求，已过期；请在手机上点「允许」后重试。");
    }
    throw new PhoneBridgeError("approval_pending", "手机端尚未确认读取请求；请在手机上点「允许」后重试（或查看手机弹窗/通知）。");
  }

  private async postJson<T>(pathname: string, payload: unknown, timeoutMs = 20_000): Promise<T> {
    const res = await this.fetchOrThrow(this.baseUrl + pathname, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw await this.toError(res);
    try {
      return (await res.json()) as T;
    } catch {
      throw new PhoneBridgeError("bad_response", `phone returned invalid JSON for ${pathname}`, res.status);
    }
  }

  getInfo(opts: { details?: boolean; timeoutMs?: number } = {}): Promise<PhoneInfo> {
    return this.requestJson<PhoneInfo>("/v1/info", {
      query: { details: opts.details ? 1 : undefined },
      timeoutMs: opts.timeoutMs,
    });
  }

  listDir(path: string, opts: { offset?: number; limit?: number } = {}): Promise<ListResult> {
    return this.requestJson<ListResult>("/v1/fs/list", { query: { path, offset: opts.offset, limit: opts.limit } });
  }

  stat(path: string): Promise<Entry> {
    return this.requestJson<Entry>("/v1/fs/stat", { query: { path } });
  }

  search(opts: SearchOptions): Promise<SearchResult> {
    return this.requestJson<SearchResult>("/v1/fs/search", {
      query: {
        q: opts.query,
        root: opts.root,
        kind: opts.kind,
        limit: opts.limit,
        ext: opts.ext,
        since: opts.since,
        until: opts.until,
        minSize: opts.minSize,
        maxSize: opts.maxSize,
        sort: opts.sort,
      },
      timeoutMs: 20_000,
    });
  }

  recent(opts: RecentOptions = {}): Promise<SearchResult> {
    return this.requestJson<SearchResult>("/v1/fs/recent", {
      query: {
        root: opts.root,
        kind: opts.kind,
        ext: opts.ext,
        since: opts.since,
        limit: opts.limit,
      },
      timeoutMs: 20_000,
    });
  }

  /** Fetch a phone-rendered image thumbnail (JPEG ≤ ~300 KB). */
  async thumbnail(path: string, opts: { maxEdge?: number } = {}): Promise<ThumbnailResult> {
    const url = this.buildUrl("/v1/fs/thumbnail", { path, maxEdge: opts.maxEdge });
    for (let attempt = 0; attempt < 6; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, {
          redirect: "error",
          headers: { Authorization: `Bearer ${this.token}` },
          signal: AbortSignal.timeout(20_000),
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new PhoneBridgeError("unreachable", `cannot reach phone at ${this.baseUrl}: ${reason}`);
      }
      const approvalId = await this.pendingApprovalId(res, "/v1/fs/thumbnail");
      if (approvalId !== null) {
        await this.waitForReadApproval(approvalId);
        continue;
      }
      if (!res.ok) throw await this.toError(res);
      const mimeType = (res.headers.get("content-type") ?? "image/jpeg").split(";")[0].trim();
      if (!mimeType.startsWith("image/")) {
        throw new PhoneBridgeError("not_image", `phone returned non-image content for ${path}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new PhoneBridgeError("not_image", `phone returned an empty thumbnail for ${path}`);
      return { data: buf, mimeType };
    }
    throw new PhoneBridgeError("approval_pending", "手机端多次询问读取权限仍未放行；请在手机上点「允许」后重试。");
  }

  /** Capture the phone's current screen: accessibility UI tree + optional screenshot (base64). */
  screen(opts: ScreenOptions = {}): Promise<ScreenSnapshot> {
    return this.requestJson<ScreenSnapshot>("/v1/screen", {
      query: {
        includeImage: opts.includeImage === false ? 0 : undefined,
        maxEdge: opts.maxEdge,
        maxNodes: opts.maxNodes,
      },
      timeoutMs: 20_000,
    });
  }

  /** Open the continuous hardware-encoded H.264 stream. The caller owns/aborts the response body. */
  async castStream(
    opts: { maxWidth?: number; fps?: number; bitrate?: number },
    signal: AbortSignal,
  ): Promise<Response> {
    const url = this.buildUrl("/v1/cast/stream", {
      maxWidth: opts.maxWidth,
      fps: opts.fps,
      bitrate: opts.bitrate,
    });
    const res = await this.fetchOrThrow(url, { signal });
    if (!res.ok) throw await this.toError(res);
    return res;
  }

  /** Explicitly stop phone-side capture; closing the HTTP body remains a fallback. */
  async castStop(): Promise<void> {
    const res = await this.fetchOrThrow(this.baseUrl + "/v1/cast/stream", {
      method: "DELETE",
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw await this.toError(res);
    await res.arrayBuffer();
  }

  /** Execute an accessibility control command on the phone (internal transport for phonebridge_control). */
  control(command: ControlCommand): Promise<ControlResult> {
    return this.postJson<ControlResult>("/v1/control", command, 20_000);
  }

  readText(path: string, opts: ReadTextOptions = {}): Promise<ReadTextResult> {
    return this.requestJson<ReadTextResult>("/v1/fs/read_text", {
      query: { path, offset: opts.offset, limit: opts.limit, encoding: opts.encoding, lines: opts.lines },
      timeoutMs: 20_000,
    });
  }

  indexStatus(): Promise<IndexStatus> {
    return this.requestJson<IndexStatus>("/v1/index/status");
  }

  indexRebuild(): Promise<IndexStatus> {
    return this.postJson<IndexStatus>("/v1/index/rebuild", {});
  }

  /** Ask the phone to pack files (≤ maxZipFiles) into a zip archive. */
  async zip(paths: string[]): Promise<Buffer> {
    for (let attempt = 0; attempt < 6; attempt++) {
      let res: Response;
      try {
        res = await fetch(this.baseUrl + "/v1/fs/zip", {
          method: "POST",
          redirect: "error",
          headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ paths }),
          signal: AbortSignal.timeout(120_000),
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new PhoneBridgeError("unreachable", `cannot reach phone at ${this.baseUrl}: ${reason}`);
      }
      const approvalId = await this.pendingApprovalId(res, "/v1/fs/zip");
      if (approvalId !== null) {
        await this.waitForReadApproval(approvalId);
        continue;
      }
      if (!res.ok) throw await this.toError(res);
      return Buffer.from(await res.arrayBuffer());
    }
    throw new PhoneBridgeError("approval_pending", "手机端多次询问读取权限仍未放行；请在手机上点「允许」后重试。");
  }

  audit(opts: { limit?: number; since?: number; action?: string } = {}): Promise<AuditResult> {
    return this.requestJson<AuditResult>("/v1/audit", {
      query: { limit: opts.limit, since: opts.since, action: opts.action },
    });
  }

  // --- M3 writes: every call returns 202 pending approval or 200 immediate ---

  private async submitWrite(url: string, init: RequestInit): Promise<WriteSubmitResult> {
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        redirect: "error",
        headers: { Authorization: `Bearer ${this.token}`, ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(120_000),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new PhoneBridgeError("unreachable", `cannot reach phone at ${this.baseUrl}: ${reason}`);
    }
    if (!res.ok) throw await this.toError(res);
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new PhoneBridgeError("bad_response", `phone returned invalid JSON (HTTP ${res.status})`);
    }
    return { httpStatus: res.status, body: body as WriteSubmitResult["body"] };
  }

  putContent(path: string, data: Buffer, opts: { overwrite?: boolean } = {}): Promise<WriteSubmitResult> {
    const url = this.buildUrl("/v1/fs/content", { path, overwrite: opts.overwrite ? 1 : undefined });
    return this.submitWrite(url, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(data),
    });
  }

  mkdir(path: string, opts: { parents?: boolean } = {}): Promise<WriteSubmitResult> {
    return this.postWrite("/v1/fs/mkdir", { path, parents: opts.parents ?? true });
  }

  move(from: string, to: string, opts: { overwrite?: boolean } = {}): Promise<WriteSubmitResult> {
    return this.postWrite("/v1/fs/move", { from, to, overwrite: opts.overwrite ?? false });
  }

  delete(path: string, opts: { recursive?: boolean } = {}): Promise<WriteSubmitResult> {
    return this.postWrite("/v1/fs/delete", { path, recursive: opts.recursive ?? false });
  }

  inboxClear(): Promise<WriteSubmitResult> {
    return this.postWrite("/v1/inbox/clear", {});
  }

  private async postWrite(pathname: string, payload: unknown): Promise<WriteSubmitResult> {
    const res = await this.fetchOrThrow(this.baseUrl + pathname, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw await this.toError(res);
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new PhoneBridgeError("bad_response", `phone returned invalid JSON for ${pathname}`);
    }
    return { httpStatus: res.status, body: body as WriteSubmitResult["body"] };
  }

  approval(approvalId: string, waitMs: number): Promise<ApprovalResult> {
    const wait = Math.max(0, Math.min(25_000, Math.floor(waitMs)));
    return this.requestJson<ApprovalResult>("/v1/fs/approval", {
      query: { approvalId, wait: wait > 0 ? wait : undefined },
      timeoutMs: wait + 8_000,
    });
  }

  /**
   * Open a raw byte stream for a phone file. Uses node:http(s) instead of
   * fetch/undici because the body must be consumed slowly under backpressure
   * while hashing and writing to disk. The caller owns the stream and must
   * consume or destroy it. No overall timeout: large files may take a while;
   * only a 30 s socket-inactivity timeout applies.
   */
  openContent(path: string, opts: { start?: number } = {}): Promise<ContentStream> {
    return this.openContentAttempt(path, opts, 0);
  }

  private openContentAttempt(path: string, opts: { start?: number }, attempt: number): Promise<ContentStream> {
    const url = new URL(this.buildUrl("/v1/fs/content", { path }));
    const mod = url.protocol === "https:" ? https : http;
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
    if (opts.start !== undefined && opts.start > 0) headers.Range = `bytes=${opts.start}-`;
    return new Promise<ContentStream>((resolve, reject) => {
      const req = mod.request(url, { method: "GET", headers, timeout: 30_000 }, (res) => {
        const status = res.statusCode ?? 0;
        if (status === 202) {
          // 读取权限「询问」：手机先回 202 待审批；读完 JSON、等机主允许后重试原请求
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            let approvalId = "";
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { status?: string; approvalId?: string };
              if (body?.status === "pending" && typeof body.approvalId === "string") approvalId = body.approvalId;
            } catch {
              // fallthrough: reject below
            }
            if (!approvalId) {
              reject(new PhoneBridgeError("bad_response", "phone returned 202 without an approvalId for /v1/fs/content", 202));
              return;
            }
            if (attempt >= 6) {
              reject(new PhoneBridgeError("approval_pending", "手机端多次询问读取权限仍未放行；请在手机上点「允许」后重试。"));
              return;
            }
            this.waitForReadApproval(approvalId).then(
              () => resolve(this.openContentAttempt(path, opts, attempt + 1)),
              (err: unknown) => reject(err),
            );
          });
          res.on("error", () => reject(new PhoneBridgeError("http_error", "HTTP 202 from phone", 202)));
          return;
        }
        if (status < 200 || status >= 300) {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (c: Buffer) => {
            total += c.length;
            if (total <= 65_536) chunks.push(c);
          });
          res.on("end", () => {
            let code = "http_error";
            let message = `HTTP ${status} from phone`;
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                error?: { code?: string; message?: string };
              };
              if (body?.error?.code) {
                code = String(body.error.code);
                message = String(body.error.message ?? message);
              }
            } catch {
              // keep defaults
            }
            reject(new PhoneBridgeError(code, message, status));
          });
          res.on("error", () => reject(new PhoneBridgeError("http_error", `HTTP ${status} from phone`, status)));
          return;
        }
        resolve({ status, headers: res.headers, stream: res });
      });
      req.on("timeout", () => {
        req.destroy(new PhoneBridgeError("unreachable", `timed out talking to phone at ${this.baseUrl}`));
      });
      req.on("error", (err: Error) => {
        reject(
          err instanceof PhoneBridgeError
            ? err
            : new PhoneBridgeError("unreachable", `cannot reach phone at ${this.baseUrl}: ${err.message}`),
        );
      });
      req.end();
    });
  }
}

export interface ContentStream {
  status: number;
  headers: http.IncomingHttpHeaders;
  stream: Readable;
}
