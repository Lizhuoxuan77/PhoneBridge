#!/usr/bin/env node
/**
 * Mock phone server for PhoneBridge protocol v0.1.
 *
 * Emulates the Android companion app on top of a local directory so the whole
 * PC-side stack (phonebridge-mcp + MCP client) can be developed and tested without
 * a real device. Implements the exact same HTTP protocol as the app.
 *
 *   node dist/mock-phone.js --root ./fixture --port 8787 --token devtoken
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";

const PROTO_VERSION = "0.1";
const MAX_TEXT_READ = 262_144;
const MAX_TEXT_FILE = 1_048_576;
const MAX_LIST_LIMIT = 1000;
const MAX_SEARCH_LIMIT = 500;
const DEFAULT_LIST_LIMIT = 200;
const DEFAULT_SEARCH_LIMIT = 50;
const SEARCH_MAX_VISITED = 20_000;
const SEARCH_TIMEOUT_MS = 3000;

interface Entry {
  path: string;
  name: string;
  kind: "file" | "dir";
  size: number;
  mtimeMs?: number;
  mime?: string;
}

interface RootDef {
  alias: string;
  name: string;
  dir: string;
}

interface CliOptions {
  root: string;
  port: number;
  host: string;
  token: string;
  name: string;
  deviceId: string;
  discoveryPort: number;
  noDiscovery: boolean;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".bmp": "image/bmp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".log": "text/plain",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
  ".zip": "application/zip",
  ".apk": "application/vnd.android.package-archive",
};

function mimeFor(name: string): string {
  return MIME_BY_EXT[path.extname(name).toLowerCase()] ?? "application/octet-stream";
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function illegalSegment(seg: string): boolean {
  return seg === "" || seg === "." || seg === ".." || /[\\\u0000]/.test(seg);
}

/** Parse `path` query param into segments. [] means the virtual root "/". */
function parseVirtualPath(raw: string | null): string[] {
  if (raw === null || raw === "") throw new ApiError(400, "bad_request", "missing query parameter: path");
  if (raw === "/") return [];
  if (!raw.startsWith("/")) throw new ApiError(400, "invalid_path", `path must be absolute: ${raw}`);
  const segs = raw.slice(1).split("/");
  if (segs.some(illegalSegment)) throw new ApiError(400, "invalid_path", `illegal path segment in '${raw}'`);
  return segs;
}

function parseIntParam(
  raw: string | null,
  name: string,
  def: number,
  min: number,
  max: number,
): number {
  if (raw === null || raw === "") return def;
  if (!/^-?\d+$/.test(raw)) throw new ApiError(400, "bad_request", `${name} must be an integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new ApiError(400, "bad_request", `${name} must be between ${min} and ${max}`);
  }
  return n;
}

/** Resolve real path, rejecting anything that escapes the shared root (e.g. via symlink). */
function realInside(rootDir: string, target: string, virtualPath: string): string {
  let real: string;
  try {
    real = fs.realpathSync(target);
  } catch {
    throw new ApiError(404, "not_found", `path not found: ${virtualPath}`);
  }
  const rootReal = fs.realpathSync(rootDir);
  const rel = path.relative(rootReal, real);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ApiError(400, "invalid_path", `path escapes the shared root: ${virtualPath}`);
  }
  return real;
}

// ---------------------------------------------------------------------------
// Server state
// ---------------------------------------------------------------------------

interface MockContext {
  roots: RootDef[];
  deviceId: string;
  deviceName: string;
}

function joinVirtual(segs: string[], name: string): string {
  return `/${[...segs, name].join("/")}`;
}

function makeEntry(vpath: string, name: string, st: fs.Stats, realPath: string): Entry {
  const isDir = st.isDirectory();
  if (isDir) {
    return { path: vpath, name, kind: "dir", size: 0, mtimeMs: Math.round(st.mtimeMs) };
  }
  return {
    path: vpath,
    name,
    kind: "file",
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
    mime: mimeFor(realPath),
  };
}

/** Resolve a non-empty virtual path to {root, real, st, virtualPath}. */
function resolveExisting(
  ctx: MockContext,
  segs: string[],
): { root: RootDef; real: string; st: fs.Stats; vpath: string } {
  const root = ctx.roots.find((r) => r.alias === segs[0]);
  if (!root) throw new ApiError(404, "not_found", `unknown root: /${segs[0]}`);
  const vpath = `/${segs.join("/")}`;
  let target = root.dir;
  try {
    for (const seg of segs.slice(1)) {
      target = path.join(target, seg);
      // lstat catches symlinks early; realInside re-checks the final target.
      fs.lstatSync(target);
    }
    const real = realInside(root.dir, target, vpath);
    const st = fs.statSync(real);
    return { root, real, st, vpath };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(404, "not_found", `path not found: ${vpath}`);
  }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

function handleInfo(ctx: MockContext): unknown {
  return {
    protoVersion: PROTO_VERSION,
    deviceId: ctx.deviceId,
    deviceName: ctx.deviceName,
    platform: "mock",
    roots: ctx.roots.map((r) => ({ alias: r.alias, name: r.name, path: `/${r.alias}` })),
    limits: {
      maxTextReadBytes: MAX_TEXT_READ,
      maxTextFileBytes: MAX_TEXT_FILE,
      maxListLimit: MAX_LIST_LIMIT,
      maxSearchLimit: MAX_SEARCH_LIMIT,
    },
    timeMs: Date.now(),
  };
}

function handleList(ctx: MockContext, params: URLSearchParams): unknown {
  const segs = parseVirtualPath(params.get("path"));
  const offset = parseIntParam(params.get("offset"), "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = parseIntParam(params.get("limit"), "limit", DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
  const vpath = segs.length === 0 ? "/" : `/${segs.join("/")}`;

  let entries: Entry[];
  if (segs.length === 0) {
    entries = ctx.roots.map((r) => {
      const st = fs.statSync(r.dir);
      return { path: `/${r.alias}`, name: r.alias, kind: "dir" as const, size: 0, mtimeMs: Math.round(st.mtimeMs) };
    });
  } else {
    const { root, real, st, vpath: resolved } = resolveExisting(ctx, segs);
    if (!st.isDirectory()) throw new ApiError(400, "not_a_directory", `not a directory: ${resolved}`);
    const names = fs
      .readdirSync(real, { withFileTypes: true })
      .filter((d) => !d.isSymbolicLink())
      .map((d) => d.name);
    const all: Entry[] = [];
    for (const n of names) {
      let childReal: string;
      let childStat: fs.Stats;
      try {
        childReal = realInside(root.dir, path.join(real, n), joinVirtual(segs, n));
        childStat = fs.statSync(childReal);
      } catch {
        continue; // skip broken entries / links that escape the root
      }
      all.push(makeEntry(joinVirtual(segs, n), n, childStat, childReal));
    }
    all.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
    entries = all;
  }

  const page = entries.slice(offset, offset + limit);
  const nextOffset = offset + page.length < entries.length ? offset + page.length : null;
  return { path: vpath, entries: page, nextOffset };
}

function handleStat(ctx: MockContext, params: URLSearchParams): unknown {
  const segs = parseVirtualPath(params.get("path"));
  if (segs.length === 0) return { path: "/", name: "/", kind: "dir", size: 0 };
  if (segs.length === 1) {
    const root = ctx.roots.find((r) => r.alias === segs[0]);
    if (!root) throw new ApiError(404, "not_found", `unknown root: /${segs[0]}`);
    const st = fs.statSync(root.dir);
    return { path: `/${root.alias}`, name: root.alias, kind: "dir", size: 0, mtimeMs: Math.round(st.mtimeMs) };
  }
  const { st, vpath } = resolveExisting(ctx, segs);
  return makeEntry(vpath, segs[segs.length - 1], st, vpath);
}

function handleSearch(ctx: MockContext, params: URLSearchParams): unknown {
  const query = (params.get("q") ?? "").toLowerCase();
  if (query.length === 0) throw new ApiError(400, "bad_request", "missing query parameter: q");
  const rootRaw = params.get("root");
  const rootSegs = rootRaw === null || rootRaw === "" || rootRaw === "/" ? [] : parseVirtualPath(rootRaw);
  const kind = params.get("kind") ?? "any";
  if (kind !== "any" && kind !== "file" && kind !== "dir") {
    throw new ApiError(400, "bad_request", "kind must be any, file or dir");
  }
  const limit = parseIntParam(params.get("limit"), "limit", DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);

  interface Start {
    real: string;
    vpath: string;
  }
  let starts: Start[];
  if (rootSegs.length === 0) {
    starts = ctx.roots.map((r) => ({ real: r.dir, vpath: `/${r.alias}` }));
  } else {
    const resolved = resolveExisting(ctx, rootSegs);
    if (!resolved.st.isDirectory()) {
      throw new ApiError(400, "not_a_directory", `search root is not a directory: ${resolved.vpath}`);
    }
    starts = [{ real: resolved.real, vpath: resolved.vpath }];
  }
  const rootOf = (vpath: string): RootDef => {
    const alias = vpath.slice(1).split("/")[0];
    return ctx.roots.find((r) => r.alias === alias)!;
  };

  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  const matches: Entry[] = [];
  let visited = 0;
  let truncated = false;
  const stack: Start[] = [...starts].reverse();

  outer: while (stack.length > 0) {
    if (Date.now() > deadline || visited >= SEARCH_MAX_VISITED) {
      truncated = true;
      break;
    }
    const cur = stack.pop()!;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(cur.real, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    const root = rootOf(cur.vpath);
    const subdirs: Start[] = [];
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue;
      if (visited >= SEARCH_MAX_VISITED || Date.now() > deadline) {
        truncated = true;
        break outer;
      }
      visited++;
      let childReal: string;
      let st: fs.Stats;
      try {
        childReal = realInside(root.dir, path.join(cur.real, d.name), `${cur.vpath}/${d.name}`);
        st = fs.statSync(childReal);
      } catch {
        continue;
      }
      const isDir = st.isDirectory();
      const childV = `${cur.vpath}/${d.name}`;
      const kindOk = kind === "any" || (kind === "file" && !isDir) || (kind === "dir" && isDir);
      if (kindOk && d.name.toLowerCase().includes(query)) {
        matches.push(makeEntry(childV, d.name, st, childReal));
        if (matches.length >= limit) {
          truncated = true;
          break outer;
        }
      }
      if (isDir) subdirs.push({ real: childReal, vpath: childV });
    }
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]);
  }
  return { matches, truncated, visited };
}

function handleReadText(ctx: MockContext, params: URLSearchParams): unknown {
  const segs = parseVirtualPath(params.get("path"));
  const offset = parseIntParam(params.get("offset"), "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = parseIntParam(params.get("limit"), "limit", 65_536, 1, MAX_TEXT_READ);
  if (segs.length === 0) throw new ApiError(400, "not_a_file", "not a file: /");
  const { real, st, vpath } = resolveExisting(ctx, segs);
  if (st.isDirectory()) throw new ApiError(400, "not_a_file", `not a file: ${vpath}`);
  if (st.size > MAX_TEXT_FILE) {
    throw new ApiError(413, "too_large", `file is ${st.size} bytes; text reads are limited to ${MAX_TEXT_FILE} bytes`);
  }
  if (offset >= st.size) {
    return { path: vpath, encoding: "utf-8", offset, bytesRead: 0, totalSize: st.size, truncated: false, text: "" };
  }
  const want = Math.min(limit, st.size - offset);
  const buf = Buffer.alloc(want);
  const fd = fs.openSync(real, "r");
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, buf, 0, want, offset);
  } finally {
    fs.closeSync(fd);
  }
  const slice = buf.subarray(0, bytesRead);
  if (slice.includes(0)) throw new ApiError(415, "not_text", "content contains NUL bytes; use /v1/fs/content instead");
  return {
    path: vpath,
    encoding: "utf-8",
    offset,
    bytesRead,
    totalSize: st.size,
    truncated: offset + bytesRead < st.size,
    text: slice.toString("utf8"),
  };
}

function handleContent(ctx: MockContext, params: URLSearchParams, req: IncomingMessage, res: ServerResponse): void {
  const segs = parseVirtualPath(params.get("path"));
  if (segs.length === 0) throw new ApiError(400, "not_a_file", "not a file: /");
  const { real, st, vpath } = resolveExisting(ctx, segs);
  if (st.isDirectory()) throw new ApiError(400, "not_a_file", `not a file: ${vpath}`);

  const size = st.size;
  let start = 0;
  let end = size - 1;
  let partial = false;
  const range = req.headers.range;
  if (typeof range === "string" && range.trim() !== "") {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m && (m[1] !== "" || m[2] !== "")) {
      if (m[1] === "") {
        const suffix = Number(m[2]);
        start = Math.max(0, size - suffix);
      } else {
        start = Number(m[1]);
        if (m[2] !== "") end = Math.min(Number(m[2]), size - 1);
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
        throw new ApiError(416, "range_not_satisfiable", `range not satisfiable for size ${size}`, {
          "Content-Range": `bytes */${size}`,
        });
      }
      partial = true;
    }
  }

  const length = size === 0 ? 0 : end - start + 1;
  res.writeHead(partial ? 206 : 200, {
    "Content-Type": mimeFor(vpath),
    "Content-Length": String(length),
    "Accept-Ranges": "bytes",
    ...(partial ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    "Cache-Control": "no-store",
    Connection: "close",
  });
  if (length === 0 || req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = fs.createReadStream(real, { start, end });
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    Connection: "close",
    ...extraHeaders,
  });
  res.end(body);
}

function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header) return false;
  const a = Buffer.from(header, "utf8");
  const b = Buffer.from(`Bearer ${token}`, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function createMockServer(ctx: MockContext, token: string): http.Server {
  return http.createServer((req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;
      const params = url.searchParams;

      if (pathname === "/v1" || pathname.startsWith("/v1/")) {
        if (!tokenMatches(req.headers.authorization, token)) {
          throw new ApiError(401, "unauthorized", "missing or invalid bearer token");
        }
      }

      if (req.method !== "GET") {
        if (pathname.startsWith("/v1/fs/")) {
          throw new ApiError(400, "read_only", "write operations are not available in protocol v0.1 (P0 is read-only)");
        }
        throw new ApiError(405, "method_not_allowed", `method not allowed: ${req.method}`);
      }

      switch (pathname) {
        case "/v1/info":
          sendJson(res, 200, handleInfo(ctx));
          return;
        case "/v1/fs/list":
          sendJson(res, 200, handleList(ctx, params));
          return;
        case "/v1/fs/stat":
          sendJson(res, 200, handleStat(ctx, params));
          return;
        case "/v1/fs/search":
          sendJson(res, 200, handleSearch(ctx, params));
          return;
        case "/v1/fs/read_text":
          sendJson(res, 200, handleReadText(ctx, params));
          return;
        case "/v1/fs/content":
          handleContent(ctx, params, req, res);
          return;
        default:
          throw new ApiError(404, "not_found", `unknown route: ${pathname}`);
      }
    } catch (err) {
      if (err instanceof ApiError) {
        if (!res.headersSent) sendJson(res, err.status, { error: { code: err.code, message: err.message } }, err.headers);
        else res.destroy();
        return;
      }
      console.error("[mock-phone] internal error:", err);
      if (!res.headersSent) sendJson(res, 500, { error: { code: "internal", message: "internal error" } });
      else res.destroy();
    }
  });
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): CliOptions {
  const raw: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      raw[key] = "";
    } else {
      raw[key] = next;
      i++;
    }
  }
  const root = path.resolve(raw.root && raw.root !== "" ? raw.root : path.join(process.cwd(), "mock-phone-root"));
  fs.mkdirSync(root, { recursive: true });
  const portRaw = raw.port && raw.port !== "" ? Number(raw.port) : 8787;
  if (!Number.isInteger(portRaw) || portRaw < 0 || portRaw > 65535) throw new Error(`invalid --port: ${raw.port}`);
  const token = raw.token && raw.token !== "" ? raw.token : randomBytes(16).toString("hex");
  const discRaw = raw["discovery-port"] && raw["discovery-port"] !== "" ? Number(raw["discovery-port"]) : 8788;
  if (!Number.isInteger(discRaw) || discRaw < 1 || discRaw > 65535) throw new Error(`invalid --discovery-port: ${raw["discovery-port"]}`);
  const realRoot = fs.realpathSync(root);
  return {
    root: realRoot,
    port: portRaw,
    host: raw.host && raw.host !== "" ? raw.host : "0.0.0.0",
    token,
    name: raw.name && raw.name !== "" ? raw.name : "Mock Phone",
    deviceId: raw["device-id"] && raw["device-id"] !== "" ? raw["device-id"] : `mock-${sha(realRoot).slice(0, 12)}`,
    discoveryPort: discRaw,
    noDiscovery: raw["no-discovery"] !== undefined,
  };
}

function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function localIPv4s(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === "IPv4" && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

/** UDP responder for LAN discovery: answers "PHONEBRIDGE_DISCOVER 1" probes. */
function startDiscovery(ctx: MockContext, httpPort: number, discoveryPort: number): dgram.Socket {
  const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
  sock.on("error", (err) => {
    console.error(`[mock-phone] discovery unavailable on UDP ${discoveryPort}: ${err.message}`);
    try {
      sock.close();
    } catch {
      // ignore
    }
  });
  sock.on("message", (msg, rinfo) => {
    if (msg.toString("utf8").trim() !== "PHONEBRIDGE_DISCOVER 1") return;
    const reply = Buffer.from(
      JSON.stringify({
        phonebridge: 1,
        deviceId: ctx.deviceId,
        deviceName: ctx.deviceName,
        platform: "mock",
        port: httpPort,
      }),
      "utf8",
    );
    sock.send(reply, rinfo.port, rinfo.address, () => undefined);
  });
  sock.bind(discoveryPort, () => {
    console.log(`MOCK_PHONE_DISCOVERY_PORT=${discoveryPort}`);
  });
  return sock;
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const rootDefs: RootDef[] = [
    { alias: "camera", name: "Camera", dir: path.join(opts.root, "DCIM", "Camera") },
    { alias: "downloads", name: "Downloads", dir: path.join(opts.root, "Download") },
    { alias: "docs", name: "Documents", dir: path.join(opts.root, "Documents") },
  ];
  for (const r of rootDefs) fs.mkdirSync(r.dir, { recursive: true });

  const ctx: MockContext = { roots: rootDefs, deviceId: opts.deviceId, deviceName: opts.name };
  const server = createMockServer(ctx, opts.token);
  let discoverySock: dgram.Socket | null = null;

  server.on("error", (err) => {
    console.error(`[mock-phone] server error: ${err.message}`);
    process.exit(1);
  });

  server.listen(opts.port, opts.host, () => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : opts.port;
    console.log(`[mock-phone] device: ${opts.name} (${opts.deviceId})`);
    console.log(`[mock-phone] root dir: ${opts.root}`);
    for (const r of rootDefs) console.log(`[mock-phone] root /${r.alias} -> ${r.dir}`);
    console.log(`[mock-phone] listening on http://127.0.0.1:${port}`);
    for (const ip of localIPv4s()) console.log(`[mock-phone]              http://${ip}:${port}`);
    console.log(`MOCK_PHONE_URL=http://127.0.0.1:${port}`);
    console.log(`MOCK_PHONE_TOKEN=${opts.token}`);
    console.log(`[mock-phone] token: ${opts.token}`);
    if (!opts.noDiscovery) {
      discoverySock = startDiscovery(ctx, port, opts.discoveryPort);
      console.log(`[mock-phone] UDP discovery on :${opts.discoveryPort}`);
    }
  });

  const shutdown = (): void => {
    try {
      discoverySock?.close();
    } catch {
      // ignore
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
