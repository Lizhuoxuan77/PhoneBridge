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
    const res = await this.fetchOrThrow(this.buildUrl(pathname, query), { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw await this.toError(res);
    try {
      return (await res.json()) as T;
    } catch {
      throw new PhoneBridgeError("bad_response", `phone returned invalid JSON for ${pathname}`, res.status);
    }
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

  getInfo(opts: { details?: boolean } = {}): Promise<PhoneInfo> {
    return this.requestJson<PhoneInfo>("/v1/info", { query: { details: opts.details ? 1 : undefined } });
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
    if (!res.ok) throw await this.toError(res);
    const mimeType = (res.headers.get("content-type") ?? "image/jpeg").split(";")[0].trim();
    if (!mimeType.startsWith("image/")) {
      throw new PhoneBridgeError("not_image", `phone returned non-image content for ${path}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) throw new PhoneBridgeError("not_image", `phone returned an empty thumbnail for ${path}`);
    return { data: buf, mimeType };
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
    if (!res.ok) throw await this.toError(res);
    return Buffer.from(await res.arrayBuffer());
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
    const url = new URL(this.buildUrl("/v1/fs/content", { path }));
    const mod = url.protocol === "https:" ? https : http;
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
    if (opts.start !== undefined && opts.start > 0) headers.Range = `bytes=${opts.start}-`;
    return new Promise<ContentStream>((resolve, reject) => {
      const req = mod.request(url, { method: "GET", headers, timeout: 30_000 }, (res) => {
        const status = res.statusCode ?? 0;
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
