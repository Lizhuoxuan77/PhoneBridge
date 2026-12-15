import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";

/**
 * Link layer: everything that talks to the phone.
 *
 * In P0 this is a plain HTTP + bearer-token client and lives in the same
 * process as the MCP server. In P1 it moves behind the `phonebridged` daemon
 * (pairing, TLS, reconnects, P2P transports) without changing the tool layer.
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
}

export interface PhoneLimits {
  maxTextReadBytes: number;
  maxTextFileBytes: number;
  maxListLimit: number;
  maxSearchLimit: number;
}

export interface PhoneInfo {
  protoVersion: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  roots: PhoneRoot[];
  limits: PhoneLimits;
  timeMs: number;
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
}

export interface ReadTextResult {
  path: string;
  encoding: string;
  offset: number;
  bytesRead: number;
  totalSize: number;
  truncated: boolean;
  text: string;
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

  getInfo(): Promise<PhoneInfo> {
    return this.requestJson<PhoneInfo>("/v1/info");
  }

  listDir(path: string, opts: { offset?: number; limit?: number } = {}): Promise<ListResult> {
    return this.requestJson<ListResult>("/v1/fs/list", { query: { path, offset: opts.offset, limit: opts.limit } });
  }

  stat(path: string): Promise<Entry> {
    return this.requestJson<Entry>("/v1/fs/stat", { query: { path } });
  }

  search(opts: { query: string; root?: string; kind?: SearchKind; limit?: number }): Promise<SearchResult> {
    return this.requestJson<SearchResult>("/v1/fs/search", {
      query: { q: opts.query, root: opts.root, kind: opts.kind, limit: opts.limit },
      timeoutMs: 20_000,
    });
  }

  readText(path: string, opts: { offset?: number; limit?: number } = {}): Promise<ReadTextResult> {
    return this.requestJson<ReadTextResult>("/v1/fs/read_text", { query: { path, offset: opts.offset, limit: opts.limit } });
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
