#!/usr/bin/env node
/**
 * Mock phone server for PhoneBridge protocol v0.3 (M2 + M3).
 *
 * Emulates the Android/HarmonyOS companion app on top of a local directory so
 * the whole PC-side stack (phonebridge-mcp + MCP client) can be developed and
 * tested without a real device. Implements the exact same HTTP protocol as the apps:
 * read APIs + search/recent/thumbnail, text encoding/lines, zip, index, inbox,
 * audited write endpoints with phone-side approval (auto-approved/denied or manual),
 * and pairing.
 *
 *   node dist/mock-phone.js --root ./fixture --port 8787 --token devtoken \
 *     [--writable] [--security-rules '<JSON数组>'] [--write-mode approve|deny|manual] \
 *     [--index on|off] [--ttl-minutes 60] [--pair-mode approve|deny|manual]
 */
import {
  createCipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import {
  CAST_CONTENT_TYPE,
  CAST_FLAG_CODEC_CONFIG,
  CAST_FLAG_KEY_FRAME,
  encodeCastFrame,
} from "./cast-protocol.js";

const PROTO_VERSION = "0.3";
const MAX_TEXT_READ = 262_144;
const MAX_TEXT_FILE = 1_048_576;
const MAX_LIST_LIMIT = 1000;
const MAX_SEARCH_LIMIT = 500;
const DEFAULT_LIST_LIMIT = 200;
const DEFAULT_SEARCH_LIMIT = 50;
const DEFAULT_RECENT_LIMIT = 50;
const MAX_RECENT_LIMIT = 200;
const SEARCH_MAX_VISITED = 20_000;
const SEARCH_TIMEOUT_MS = 3000;
const SEARCH_MATCH_CAP = 2000;
const MAX_WRITE_BYTES = 67_108_864; // 64 MiB
const MAX_ZIP_FILES = 20;
const MAX_ZIP_BYTES = 268_435_456; // 256 MiB
const INDEX_MAX_AGE_MS = 60_000;
const AUDIT_MAX = 500;
const TRASH_DIR = ".phonebridge-trash";

const PAIR_TTL_MS = 60_000;
const PAIR_POLL_MAX_MS = 25_000;
const PAIR_BODY_LIMIT = 16_384;
const PAIR_MAX_PENDING = 3;
const PAIR_RETAIN_MS = 300_000;
const PAIR_CAPABILITY = "ecdh-p256-sas-v1";

const APPROVAL_TTL_MS = 60_000;
const APPROVAL_RETAIN_MS = 300_000;
const APPROVAL_POLL_MAX_MS = 25_000;
const TEXT_ENCODINGS = ["utf-8", "gbk", "utf-16le", "utf-16be"];

/** Extension categories accepted by `ext=` on search/recent. */
const EXT_GROUPS: Record<string, string[]> = {
  image: ["jpg", "jpeg", "png", "gif", "webp", "heic", "bmp"],
  video: ["mp4", "mov", "mkv", "webm", "3gp", "avi"],
  audio: ["mp3", "m4a", "wav", "ogg", "flac", "aac"],
  doc: ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "rtf", "csv"],
};

interface Entry {
  path: string;
  name: string;
  kind: "file" | "dir";
  size: number;
  mtimeMs?: number;
  mime?: string;
}

interface IndexEntry extends Entry {
  rootAlias: string;
  mtimeMs: number;
}

interface RootDef {
  alias: string;
  name: string;
  dir: string;
  writable: boolean;
  inbox?: boolean;
}

type PairMode = "approve" | "deny" | "manual";
type WriteMode = "approve" | "deny" | "manual";
type ReadMode = "allow" | "ask" | "deny";
type SecurityAction = "read" | "write" | "delete";

interface FileSecurityRule {
  id: string;
  path: string;
  read: ReadMode;
  write: ReadMode;
  delete: ReadMode;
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
  pairMode: PairMode;
  writable: boolean;
  writeMode: WriteMode;
  readMode: ReadMode;
  securityRules: FileSecurityRule[];
  indexEnabled: boolean;
  ttlMinutes: number;
  screenEnabled: boolean;
  controlEnabled: boolean;
  castEnabled: boolean;
}

type PairDecision = "pending" | "approved" | "denied" | "expired";

interface PairRecord {
  pairId: string;
  clientId: string;
  clientName: string;
  clientPlatform: string;
  ip: string;
  shared: Buffer;
  phonePubKey: string;
  sas: string;
  createdAt: number;
  expiresAt: number;
  decision: PairDecision;
  sealed?: string;
  retainUntil?: number;
}

interface DeviceRecord {
  clientId: string;
  name: string;
  platform: string;
  pairedAt: number;
}

interface PairState {
  mode: PairMode;
  records: Map<string, PairRecord>;
  devices: Map<string, DeviceRecord>;
}

type ApprovalDecision = "pending" | "approved" | "denied" | "expired" | "failed";

interface ApprovalRecord {
  approvalId: string;
  action: string;
  path?: string;
  targetPath?: string;
  bytes?: number;
  clientId: string;
  clientName: string;
  createdAtMs: number;
  expiresAtMs: number;
  decision: ApprovalDecision;
  retainUntil?: number;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
  run: () => Record<string, unknown>;
}

interface WriteState {
  mode: WriteMode;
  records: Map<string, ApprovalRecord>;
}

interface AuditEntry {
  atMs: number;
  action: string;
  clientId: string;
  clientName: string;
  path?: string;
  targetPath?: string;
  ok: boolean;
  detail?: string;
}

interface IndexState {
  enabled: boolean;
  ready: boolean;
  entries: IndexEntry[];
  updatedAtMs: number;
  truncated: boolean;
  dirty: boolean;
  perRoot: Map<string, { entries: number; truncated: boolean; updatedAtMs: number }>;
}

interface MockContext {
  roots: RootDef[];
  deviceId: string;
  deviceName: string;
  pair: PairState;
  index: IndexState;
  writes: WriteState;
  audit: AuditEntry[];
  readMode: ReadMode;
  securityRules: FileSecurityRule[];
  /** 读取权限「询问」获批后的放行租约：clientId|scope → 到期毫秒 */
  readLease: Map<string, number>;
  expiresAtMs: number | null;
  screenEnabled: boolean;
  controlEnabled: boolean;
  castEnabled: boolean;
  castActive: boolean;
  focusedNodeId: number | null;
  /** Simulated accessibility UI event counter (bumped when a control action visibly changes state). */
  uiEventCount: number;
  lastUiEventAtMs: number | null;
  lastUiEventType: string | null;
}

function recordMockUiEvent(ctx: MockContext, type: string): void {
  ctx.uiEventCount += 1;
  ctx.lastUiEventAtMs = Date.now();
  ctx.lastUiEventType = type;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shaHex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function randomId(bytes = 12): string {
  return randomBytes(bytes).toString("hex");
}

// ---------------------------------------------------------------------------
// Pairing crypto (protocol §6.9): P-256 ECDH + HKDF-SHA256 + AES-256-GCM
// ---------------------------------------------------------------------------

function hkdf(shared: Buffer, pairId: string, info: string, len: number): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.from(pairId, "utf8"), Buffer.from(info, "utf8"), len));
}

function sasCode(shared: Buffer, pairId: string): string {
  const d = hkdf(shared, pairId, "phonebridge-sas", 4);
  return String(d.readUInt32BE(0) % 1_000_000).padStart(6, "0");
}

function formatSas(sas: string): string {
  return `${sas.slice(0, 3)} ${sas.slice(3)}`;
}

function sealToken(token: string, shared: Buffer, pairId: string): string {
  const key = hkdf(shared, pairId, "phonebridge-token", 32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(pairId, "utf8"));
  const ct = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, ct, tag]).toString("base64");
}

function phoneDeviceIdFor(deviceId: string): string {
  return deviceId.startsWith("android-") || deviceId.startsWith("harmony-") ? deviceId : `mock-${deviceId}`;
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

function auditLog(ctx: MockContext, entry: Omit<AuditEntry, "atMs">): void {
  const full: AuditEntry = { atMs: Date.now(), ...entry };
  ctx.audit.push(full);
  if (ctx.audit.length > AUDIT_MAX) ctx.audit.splice(0, ctx.audit.length - AUDIT_MAX);
}

function handleAudit(ctx: MockContext, params: URLSearchParams): unknown {
  const limit = parseIntParam(params.get("limit"), "limit", 50, 1, 500);
  const since = optionalIntParam(params.get("since"), "since", 0, Number.MAX_SAFE_INTEGER);
  const action = params.get("action") ?? "";
  const filtered = ctx.audit
    .slice()
    .reverse()
    .filter((e) => (since === undefined || e.atMs >= since) && (action === "" || e.action.startsWith(action)));
  return { entries: filtered.slice(0, limit), total: filtered.length };
}

// ---------------------------------------------------------------------------
// Pairing handlers (unauthenticated but rate-limited)
// ---------------------------------------------------------------------------

function approvePair(ctx: MockContext, rec: PairRecord): void {
  if (rec.decision !== "pending") return;
  const token = randomBytes(32).toString("base64url");
  rec.decision = "approved";
  rec.sealed = sealToken(token, rec.shared, rec.pairId);
  rec.retainUntil = Date.now() + PAIR_RETAIN_MS;
  ctx.pair.devices.set(shaHex(token), {
    clientId: rec.clientId,
    name: rec.clientName,
    platform: rec.clientPlatform,
    pairedAt: Date.now(),
  });
  auditLog(ctx, {
    action: "pair.approve",
    clientId: rec.clientId,
    clientName: rec.clientName,
    path: phoneDeviceIdFor(ctx.deviceId),
    ok: true,
  });
  console.log(`[mock-phone] pairing approved: ${rec.clientName} (${rec.clientId}) pair=${rec.pairId}`);
}

function denyPair(ctx: MockContext, rec: PairRecord): void {
  if (rec.decision !== "pending") return;
  rec.decision = "denied";
  rec.retainUntil = Date.now() + PAIR_RETAIN_MS;
  auditLog(ctx, {
    action: "pair.deny",
    clientId: rec.clientId,
    clientName: rec.clientName,
    ok: false,
    detail: "denied on phone",
  });
  console.log(`[mock-phone] pairing denied: ${rec.clientName} (${rec.clientId}) pair=${rec.pairId}`);
}

async function readJsonBody(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > limit) throw new ApiError(413, "too_large", "request body too large");
    chunks.push(chunk);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch {
    throw new ApiError(400, "bad_request", "request body must be a JSON object");
  }
}

async function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > limit) throw new ApiError(413, "too_large", `request body exceeds ${limit} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function asStr(v: unknown, name: string, maxLen: number): string {
  if (typeof v !== "string" || v.trim().length === 0 || v.length > maxLen) {
    throw new ApiError(400, "bad_request", `invalid or missing field: ${name}`);
  }
  return v.trim();
}

function asBool(v: unknown, def: boolean): boolean {
  if (v === undefined || v === null) return def;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return v === "1" || v.toLowerCase() === "true";
  return def;
}

// ---------------------------------------------------------------------------
// Search / recent filter helpers
// ---------------------------------------------------------------------------

function parseExtSet(raw: string | null): Set<string> | null {
  if (raw === null || raw.trim() === "") return null;
  const out = new Set<string>();
  for (const token of raw.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean)) {
    if (token.includes("/")) throw new ApiError(400, "bad_request", "ext tokens must not contain '/'");
    const group = EXT_GROUPS[token];
    if (group) for (const e of group) out.add(e);
    else out.add(token.replace(/^\./, ""));
  }
  return out.size > 0 ? out : null;
}

function optionalIntParam(raw: string | null, name: string, min: number, max: number): number | undefined {
  if (raw === null || raw === "") return undefined;
  if (!/^-?\d+$/.test(raw)) throw new ApiError(400, "bad_request", `${name} must be an integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new ApiError(400, "bad_request", `${name} must be between ${min} and ${max}`);
  }
  return n;
}

interface EntryFilter {
  kind: "any" | "file" | "dir";
  exts: Set<string> | null;
  since?: number;
  until?: number;
  minSize?: number;
  maxSize?: number;
}

function parseEntryFilter(params: URLSearchParams, defaultKind: "any" | "file" | "dir"): EntryFilter {
  const kind = params.get("kind") ?? defaultKind;
  if (kind !== "any" && kind !== "file" && kind !== "dir") {
    throw new ApiError(400, "bad_request", "kind must be any, file or dir");
  }
  const maxI = 9_007_199_254_740_991;
  return {
    kind,
    exts: parseExtSet(params.get("ext")),
    since: optionalIntParam(params.get("since"), "since", 0, maxI),
    until: optionalIntParam(params.get("until"), "until", 0, maxI),
    minSize: optionalIntParam(params.get("minSize"), "minSize", 0, maxI),
    maxSize: optionalIntParam(params.get("maxSize"), "maxSize", 0, maxI),
  };
}

function entryMatches(e: Entry, f: EntryFilter): boolean {
  const isDir = e.kind === "dir";
  if (f.kind === "file" && isDir) return false;
  if (f.kind === "dir" && !isDir) return false;
  if (f.exts) {
    if (isDir) return false;
    const ext = path.extname(e.name).slice(1).toLowerCase();
    if (!f.exts.has(ext)) return false;
  }
  if (f.since !== undefined || f.until !== undefined) {
    if (e.mtimeMs === undefined) return false;
    if (f.since !== undefined && e.mtimeMs < f.since) return false;
    if (f.until !== undefined && e.mtimeMs > f.until) return false;
  }
  if (f.minSize !== undefined || f.maxSize !== undefined) {
    if (isDir) return false;
    if (f.minSize !== undefined && e.size < f.minSize) return false;
    if (f.maxSize !== undefined && e.size > f.maxSize) return false;
  }
  return true;
}

function sortEntries(entries: Entry[], sort: string | null): void {
  if (!sort || sort === "name") {
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return;
  }
  if (sort === "mtime") {
    entries.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || a.path.localeCompare(b.path));
    return;
  }
  if (sort === "size") {
    entries.sort((a, b) => b.size - a.size || a.path.localeCompare(b.path));
    return;
  }
  throw new ApiError(400, "bad_request", "sort must be name, mtime or size");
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
  if (segs.includes(TRASH_DIR)) {
    throw new ApiError(404, "not_found", `path not found: /${segs.join("/")}`);
  }
  const root = ctx.roots.find((r) => r.alias === segs[0]);
  if (!root) throw new ApiError(404, "not_found", `unknown root: /${segs[0]}`);
  const vpath = `/${segs.join("/")}`;
  if (segs.length === 1) {
    const st = fs.statSync(root.dir);
    return { root, real: fs.realpathSync(root.dir), st, vpath };
  }
  let target = root.dir;
  try {
    for (const seg of segs.slice(1)) {
      target = path.join(target, seg);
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
// Index (M2): light per-root index with bounded rebuilds, used by search/recent
// ---------------------------------------------------------------------------

function buildIndex(ctx: MockContext): void {
  const started = Date.now();
  const deadline = started + SEARCH_TIMEOUT_MS;
  const entries: IndexEntry[] = [];
  const perRoot = new Map<string, { entries: number; truncated: boolean; updatedAtMs: number }>();
  let truncated = false;
  let visited = 0;

  outer: for (const root of ctx.roots) {
    let rootCount = 0;
    let rootTruncated = false;
    const stack: { real: string; vpath: string }[] = [{ real: root.dir, vpath: `/${root.alias}` }];
    while (stack.length > 0) {
      if (Date.now() > deadline || visited >= SEARCH_MAX_VISITED) {
        truncated = true;
        rootTruncated = true;
        break outer;
      }
      const cur = stack.pop()!;
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(cur.real, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of dirents) {
        if (d.isSymbolicLink() || d.name === TRASH_DIR) continue;
        if (Date.now() > deadline || visited >= SEARCH_MAX_VISITED) {
          truncated = true;
          rootTruncated = true;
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
        const vpath = `${cur.vpath}/${d.name}`;
        entries.push({
          path: vpath,
          name: d.name,
          kind: isDir ? "dir" : "file",
          size: isDir ? 0 : st.size,
          mtimeMs: Math.round(st.mtimeMs),
          ...(isDir ? {} : { mime: mimeFor(childReal) }),
          rootAlias: root.alias,
        });
        rootCount++;
        if (isDir) stack.push({ real: childReal, vpath });
      }
    }
    perRoot.set(root.alias, { entries: rootCount, truncated: rootTruncated, updatedAtMs: Date.now() });
  }

  ctx.index.entries = entries;
  ctx.index.perRoot = perRoot;
  ctx.index.updatedAtMs = Date.now();
  ctx.index.truncated = truncated;
  ctx.index.ready = true;
  ctx.index.dirty = false;
}

/** Make sure the index is usable; returns false when disabled. */
function ensureIndex(ctx: MockContext): boolean {
  if (!ctx.index.enabled) return false;
  if (!ctx.index.ready || ctx.index.dirty || Date.now() - ctx.index.updatedAtMs > INDEX_MAX_AGE_MS) {
    buildIndex(ctx);
  }
  return ctx.index.ready;
}

function markIndexDirty(ctx: MockContext): void {
  ctx.index.dirty = true;
}

function indexStatusJson(ctx: MockContext): Record<string, unknown> {
  if (ctx.index.enabled) ensureIndex(ctx);
  const roots: Record<string, unknown>[] = [];
  for (const r of ctx.roots) {
    const stat = ctx.index.perRoot.get(r.alias);
    roots.push({
      alias: r.alias,
      entries: stat?.entries ?? 0,
      truncated: stat?.truncated ?? false,
      updatedAtMs: stat?.updatedAtMs ?? 0,
    });
  }
  return {
    enabled: ctx.index.enabled,
    ready: ctx.index.ready,
    building: false,
    entries: ctx.index.entries.length,
    truncated: ctx.index.truncated,
    updatedAtMs: ctx.index.updatedAtMs,
    source: ctx.index.ready ? "index" : "none",
    roots,
  };
}

// ---------------------------------------------------------------------------
// Read handlers
// ---------------------------------------------------------------------------

function countRoot(root: RootDef): { entryCount: number; totalBytes: number; truncated: boolean } {
  let entryCount = 0;
  let totalBytes = 0;
  let truncated = false;
  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  const stack = [root.dir];
  while (stack.length > 0) {
    if (entryCount >= SEARCH_MAX_VISITED || Date.now() > deadline) {
      truncated = true;
      break;
    }
    const cur = stack.pop()!;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (d.isSymbolicLink() || d.name === TRASH_DIR) continue;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(path.join(cur, d.name));
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      entryCount++;
      if (st.isFile()) totalBytes += st.size;
      else if (st.isDirectory()) stack.push(path.join(cur, d.name));
    }
  }
  return { entryCount, totalBytes, truncated };
}

function handleInfo(ctx: MockContext, params: URLSearchParams): unknown {
  const details = params.get("details") === "1" || params.get("details") === "true";
  const info: Record<string, unknown> = {
    protoVersion: PROTO_VERSION,
    deviceId: ctx.deviceId,
    deviceName: ctx.deviceName,
    platform: "mock",
    capabilities: {
      pairing: PAIR_CAPABILITY,
      recent: true,
      thumbnail: true,
      searchFilters: true,
      index: ctx.index.enabled,
      zip: true,
      inbox: true,
      audit: true,
      writes: true,
      screen: ctx.screenEnabled,
      control: ctx.controlEnabled,
      cast: ctx.castEnabled,
      textEncodings: TEXT_ENCODINGS,
    },
    roots: ctx.roots.map((r) => {
      const base: Record<string, unknown> = {
        alias: r.alias,
        name: r.name,
        path: `/${r.alias}`,
        status: "ok",
        writable: r.writable,
        readMode: ctx.readMode,
        writeMode: r.writable ? "allow" : "deny",
      };
      if (details) Object.assign(base, countRoot(r));
      return base;
    }),
    limits: {
      maxTextReadBytes: MAX_TEXT_READ,
      maxTextFileBytes: MAX_TEXT_FILE,
      maxListLimit: MAX_LIST_LIMIT,
      maxSearchLimit: MAX_SEARCH_LIMIT,
      maxRecentLimit: MAX_RECENT_LIMIT,
      maxWriteBytes: MAX_WRITE_BYTES,
      maxZipFiles: MAX_ZIP_FILES,
      maxZipBytes: MAX_ZIP_BYTES,
    },
    timeMs: Date.now(),
  };
  if (ctx.expiresAtMs !== null) info.sessionExpiresAtMs = ctx.expiresAtMs;
  return info;
}

function handleList(ctx: MockContext, params: URLSearchParams, client: { clientId: string; clientName: string }): unknown {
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
      .filter((d) => !d.isSymbolicLink() && d.name !== TRASH_DIR)
      .map((d) => d.name);
    const all: Entry[] = [];
    for (const n of names) {
      let childReal: string;
      let childStat: fs.Stats;
      try {
        childReal = realInside(root.dir, path.join(real, n), joinVirtual(segs, n));
        childStat = fs.statSync(childReal);
      } catch {
        continue;
      }
      all.push(makeEntry(joinVirtual(segs, n), n, childStat, childReal));
    }
    all.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
    entries = all;
  }

  entries = entries.filter((e) => securityReadVisible(ctx, e.path, client));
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
  const { st, real, vpath } = resolveExisting(ctx, segs);
  return makeEntry(vpath, segs[segs.length - 1], st, real);
}

/** Validate a search/recent root and return its virtual prefix ("" = all roots). */
function rootPrefix(ctx: MockContext, params: URLSearchParams, what: string): string {
  const rootRaw = params.get("root");
  if (rootRaw === null || rootRaw === "" || rootRaw === "/") return "";
  const segs = parseVirtualPath(rootRaw);
  const resolved = resolveExisting(ctx, segs);
  if (!resolved.st.isDirectory()) {
    throw new ApiError(400, "not_a_directory", `${what} root is not a directory: ${resolved.vpath}`);
  }
  return resolved.vpath;
}

function handleSearch(ctx: MockContext, params: URLSearchParams, client: { clientId: string; clientName: string }): unknown {
  const query = (params.get("q") ?? "").toLowerCase();
  if (query.length === 0) throw new ApiError(400, "bad_request", "missing query parameter: q");
  const filter = parseEntryFilter(params, "any");
  const sort = params.get("sort");
  if (sort !== null && sort !== "" && sort !== "name" && sort !== "mtime" && sort !== "size") {
    throw new ApiError(400, "bad_request", "sort must be name, mtime or size");
  }
  const limit = parseIntParam(params.get("limit"), "limit", DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
  const prefix = rootPrefix(ctx, params, "search");

  if (ensureIndex(ctx)) {
    const matched: IndexEntry[] = ctx.index.entries.filter(
      (e) =>
        (prefix === "" || e.path === prefix || e.path.startsWith(prefix + "/")) &&
        e.path !== prefix &&
        securityReadVisible(ctx, e.path, client) &&
        e.name.toLowerCase().includes(query) &&
        entryMatches(e, filter),
    );
    const ordered = matched.slice();
    if (sort) sortEntries(ordered, sort);
    const total = ordered.length;
    const matches = ordered.slice(0, limit);
    return {
      matches,
      truncated: ctx.index.truncated || total > matches.length,
      visited: ctx.index.entries.length,
      total,
      source: "index",
    };
  }

  const rootRaw = params.get("root");
  const rootSegs = rootRaw === null || rootRaw === "" || rootRaw === "/" ? [] : parseVirtualPath(rootRaw);
  interface Start {
    real: string;
    vpath: string;
  }
  let starts: Start[];
  if (rootSegs.length === 0) {
    starts = ctx.roots.filter((r) => securityReadVisible(ctx, `/${r.alias}`, client)).map((r) => ({ real: r.dir, vpath: `/${r.alias}` }));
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
  const candidates: Entry[] = [];
  let visited = 0;
  let truncated = false;
  const stack: Start[] = [...starts].reverse();

  outer: while (stack.length > 0) {
    if (Date.now() > deadline || visited >= SEARCH_MAX_VISITED || candidates.length >= SEARCH_MATCH_CAP) {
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
      if (d.isSymbolicLink() || d.name === TRASH_DIR) continue;
      if (visited >= SEARCH_MAX_VISITED || Date.now() > deadline || candidates.length >= SEARCH_MATCH_CAP) {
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
      const childV = `${cur.vpath}/${d.name}`;
      if (!securityReadVisible(ctx, childV, client)) continue;
      const entry = makeEntry(childV, d.name, st, childReal);
      if (d.name.toLowerCase().includes(query) && entryMatches(entry, filter)) {
        candidates.push(entry);
      }
      if (st.isDirectory()) subdirs.push({ real: childReal, vpath: childV });
    }
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]);
  }
  if (sort) sortEntries(candidates, sort);
  const total = candidates.length;
  const matches = candidates.slice(0, limit);
  if (total > matches.length) truncated = true;
  return { matches, truncated, visited, total, source: "walk" };
}

function handleRecent(ctx: MockContext, params: URLSearchParams, client: { clientId: string; clientName: string }): unknown {
  const filter = parseEntryFilter(params, "file");
  const limit = parseIntParam(params.get("limit"), "limit", DEFAULT_RECENT_LIMIT, 1, MAX_RECENT_LIMIT);
  const prefix = rootPrefix(ctx, params, "recent");

  if (ensureIndex(ctx)) {
    const matched: IndexEntry[] = ctx.index.entries.filter(
      (e) =>
        (prefix === "" || e.path === prefix || e.path.startsWith(prefix + "/")) &&
        e.path !== prefix &&
        securityReadVisible(ctx, e.path, client) &&
        entryMatches(e, filter),
    );
    matched.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
    const total = matched.length;
    const matches = matched.slice(0, limit);
    return {
      matches,
      truncated: ctx.index.truncated || total > matches.length,
      visited: ctx.index.entries.length,
      total,
      source: "index",
    };
  }

  const rootRaw = params.get("root");
  const rootSegs = rootRaw === null || rootRaw === "" || rootRaw === "/" ? [] : parseVirtualPath(rootRaw);
  interface Start {
    real: string;
    vpath: string;
  }
  let starts: Start[];
  if (rootSegs.length === 0) {
    starts = ctx.roots.filter((r) => securityReadVisible(ctx, `/${r.alias}`, client)).map((r) => ({ real: r.dir, vpath: `/${r.alias}` }));
  } else {
    const resolved = resolveExisting(ctx, rootSegs);
    if (!resolved.st.isDirectory()) {
      throw new ApiError(400, "not_a_directory", `recent root is not a directory: ${resolved.vpath}`);
    }
    starts = [{ real: resolved.real, vpath: resolved.vpath }];
  }
  const rootOf = (vpath: string): RootDef => {
    const alias = vpath.slice(1).split("/")[0];
    return ctx.roots.find((r) => r.alias === alias)!;
  };

  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  const candidates: Entry[] = [];
  let visited = 0;
  let truncated = false;
  const stack: Start[] = [...starts].reverse();
  outer: while (stack.length > 0) {
    if (Date.now() > deadline || visited >= SEARCH_MAX_VISITED || candidates.length >= SEARCH_MATCH_CAP) {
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
    const root = rootOf(cur.vpath);
    for (const d of dirents) {
      if (d.isSymbolicLink() || d.name === TRASH_DIR) continue;
      if (visited >= SEARCH_MAX_VISITED || Date.now() > deadline || candidates.length >= SEARCH_MATCH_CAP) {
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
      const childV = `${cur.vpath}/${d.name}`;
      if (!securityReadVisible(ctx, childV, client)) continue;
      const entry = makeEntry(childV, d.name, st, childReal);
      if (entryMatches(entry, filter)) candidates.push(entry);
      if (st.isDirectory()) stack.push({ real: childReal, vpath: childV });
    }
  }
  candidates.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || a.path.localeCompare(b.path));
  const total = candidates.length;
  const matches = candidates.slice(0, limit);
  if (total > matches.length) truncated = true;
  return { matches, truncated, visited, total, source: "walk" };
}

function handleThumbnail(ctx: MockContext, params: URLSearchParams, res: ServerResponse): void {
  const segs = parseVirtualPath(params.get("path"));
  const maxEdge = parseIntParam(params.get("maxEdge"), "maxEdge", 1024, 64, 2048);
  void maxEdge; // mock passes image bytes through unchanged
  if (segs.length === 0) throw new ApiError(400, "not_a_file", "not a file: /");
  const { real, st, vpath } = resolveExisting(ctx, segs);
  if (st.isDirectory()) throw new ApiError(400, "not_a_file", `not a file: ${vpath}`);
  const mime = mimeFor(real);
  if (!mime.startsWith("image/")) throw new ApiError(415, "not_image", `not an image: ${vpath}`);
  if (st.size > 1_500_000) {
    throw new ApiError(413, "too_large", "image is too large for the mock thumbnail passthrough");
  }
  const body = fs.readFileSync(real);
  res.writeHead(200, {
    "Content-Type": mime,
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    Connection: "close",
  });
  res.end(body);
}

// ---------------------------------------------------------------------------
// read_text: encoding + line ranges (M2)
// ---------------------------------------------------------------------------

const ENCODING_ALIASES: Record<string, string> = {
  auto: "auto",
  "utf-8": "utf-8",
  utf8: "utf-8",
  gbk: "gbk",
  "utf-16": "utf-16",
  utf16: "utf-16",
  "utf-16le": "utf-16le",
  utf16le: "utf-16le",
  "utf-16be": "utf-16be",
  utf16be: "utf-16be",
};

function normalizeEncoding(raw: string | null): string {
  const key = (raw ?? "auto").trim().toLowerCase();
  const normalized = ENCODING_ALIASES[key];
  if (!normalized) {
    throw new ApiError(400, "bad_request", "encoding must be auto, utf-8, gbk, utf-16, utf-16le or utf-16be");
  }
  return normalized;
}

function detectBom(buf: Buffer): { encoding: string; skip: number } | null {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { encoding: "utf-8", skip: 3 };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { encoding: "utf-16le", skip: 2 };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { encoding: "utf-16be", skip: 2 };
  return null;
}

/** Decode bytes according to the requested encoding; returns the resolved encoding name. */
function decodeBytes(buf: Buffer, requested: string): { text: string; encoding: string } {
  let enc = requested;
  let slice = buf;
  if (enc === "auto" || enc === "utf-16") {
    const bom = detectBom(buf);
    if (bom) {
      enc = bom.encoding;
      slice = buf.subarray(bom.skip);
    } else {
      enc = requested === "utf-16" ? "utf-16le" : "utf-8";
    }
  } else if (enc === "utf-8") {
    const bom = detectBom(buf);
    if (bom && bom.encoding === "utf-8") slice = buf.subarray(bom.skip);
  }
  let text: string;
  if (enc === "utf-8") {
    text = slice.toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  } else {
    const label = enc === "gbk" ? "gbk" : enc === "utf-16be" ? "utf-16be" : "utf-16le";
    text = new TextDecoder(label).decode(slice);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  }
  return { text, encoding: enc };
}

function parseLinesSpec(raw: string | null): { start: number; end: number | null } | null {
  if (raw === null || raw.trim() === "") return null;
  const m = /^(\d+)(?:-(\d*))?$/.exec(raw.trim());
  if (!m) throw new ApiError(400, "bad_request", "lines must look like '10-20', '10-' or '10'");
  const start = Number(m[1]);
  if (!Number.isSafeInteger(start) || start < 1) {
    throw new ApiError(400, "bad_request", "lines start must be >= 1");
  }
  let end: number | null = null;
  if (m[2] === undefined) end = start;
  else if (m[2] !== "") end = Number(m[2]);
  if (end !== null && (!Number.isSafeInteger(end) || end < start)) {
    throw new ApiError(400, "bad_request", "lines end must be >= start");
  }
  return { start, end };
}

function handleReadText(ctx: MockContext, params: URLSearchParams): unknown {
  const segs = parseVirtualPath(params.get("path"));
  const offset = parseIntParam(params.get("offset"), "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = parseIntParam(params.get("limit"), "limit", 65_536, 1, MAX_TEXT_READ);
  const encodingReq = normalizeEncoding(params.get("encoding"));
  const linesSpec = parseLinesSpec(params.get("lines"));
  if (segs.length === 0) throw new ApiError(400, "not_a_file", "not a file: /");
  const { real, st, vpath } = resolveExisting(ctx, segs);
  if (st.isDirectory()) throw new ApiError(400, "not_a_file", `not a file: ${vpath}`);
  if (st.size > MAX_TEXT_FILE) {
    throw new ApiError(413, "too_large", `file is ${st.size} bytes; text reads are limited to ${MAX_TEXT_FILE} bytes`);
  }
  const isUtf16Requested = encodingReq === "utf-16" || encodingReq === "utf-16le" || encodingReq === "utf-16be";
  const bomPeek = fs.readFileSync(real).subarray(0, 3);
  const bom = detectBom(bomPeek.length >= 3 ? bomPeek : fs.readFileSync(real).subarray(0, Math.min(st.size, 3)));
  const looksUtf16 = encodingReq === "auto" && bom !== null && bom.encoding.startsWith("utf-16");

  if (linesSpec !== null) {
    const raw = fs.readFileSync(real);
    const decoded = decodeBytes(raw, encodingReq);
    const lines = decoded.text.split(/\r\n|\n|\r/);
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const totalLines = decoded.text === "" ? 0 : lines.length;
    const endLine = linesSpec.end === null ? totalLines : Math.min(linesSpec.end, totalLines);
    let picked = "";
    let lineEnd = Math.max(0, endLine);
    if (linesSpec.start <= totalLines && endLine >= linesSpec.start) {
      picked = lines.slice(linesSpec.start - 1, endLine).join("\n");
      lineEnd = endLine;
    }
    let truncated = false;
    if (picked.length > MAX_TEXT_READ) {
      picked = picked.slice(0, MAX_TEXT_READ);
      truncated = true;
    }
    return {
      path: vpath,
      encoding: decoded.encoding,
      offset: 0,
      bytesRead: Buffer.byteLength(picked, "utf8"),
      totalSize: st.size,
      truncated,
      text: picked,
      lineStart: linesSpec.start,
      lineEnd,
      totalLines,
    };
  }

  if (offset >= st.size) {
    return {
      path: vpath,
      encoding: looksUtf16 ? (bom?.encoding ?? "utf-16le") : encodingReq === "auto" ? "utf-8" : encodingReq,
      offset,
      bytesRead: 0,
      totalSize: st.size,
      truncated: false,
      text: "",
    };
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
  const utf16 = isUtf16Requested || looksUtf16;
  if (!utf16 && slice.includes(0)) {
    throw new ApiError(415, "not_text", "content contains NUL bytes; use /v1/fs/content instead");
  }
  const decoded = decodeBytes(slice, looksUtf16 ? (bom?.encoding ?? "utf-16le") : encodingReq);
  return {
    path: vpath,
    encoding: decoded.encoding,
    offset,
    bytesRead,
    totalSize: st.size,
    truncated: offset + bytesRead < st.size,
    text: decoded.text,
  };
}

// ---------------------------------------------------------------------------
// zip (M2): store-only zip built in memory so the mock has no deps
// ---------------------------------------------------------------------------

const CRC_TABLE: number[] = (() => {
  const table: number[] = new Array<number>(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | (Math.floor(d.getSeconds() / 2) & 0x1f),
    date: (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f),
  };
}

function buildStoreZip(files: { name: string; data: Buffer; mtimeMs: number }[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const crc = crc32(f.data);
    const { time, date } = dosDateTime(new Date(f.mtimeMs || Date.now()));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(f.data.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, f.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(f.data.length, 20);
    central.writeUInt32LE(f.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += 30 + nameBuf.length + f.data.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, end]);
}

// ---------------------------------------------------------------------------
// Write helpers + approval state machine (M3)
// ---------------------------------------------------------------------------

function clientOf(ctx: MockContext, legacyToken: string, authHeader: string | undefined): { clientId: string; clientName: string } {
  if (authHeader && tokenMatches(authHeader, legacyToken)) {
    return { clientId: "legacy", clientName: "手动令牌设备" };
  }
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const presented = authHeader.slice(7).trim();
    const dev = ctx.pair.devices.get(shaHex(presented));
    if (dev) return { clientId: dev.clientId, clientName: dev.name };
  }
  return { clientId: "unknown", clientName: "未知设备" };
}

function securityModeFor(ctx: MockContext, vpath: string, action: SecurityAction, fallback: ReadMode): ReadMode {
  const rule = ctx.securityRules.find((r) => r.path === "/" || vpath === r.path || vpath.startsWith(r.path + "/"));
  return rule?.[action] ?? fallback;
}

function requireSecurityMode(mode: ReadMode, vpath: string): ReadMode {
  if (mode === "deny") throw new ApiError(403, "write_denied", `operation is denied by a file security rule: ${vpath}`);
  return mode;
}

function strictestSecurityMode(a: ReadMode, b: ReadMode): ReadMode {
  if (a === "deny" || b === "deny") return "deny";
  return a === "ask" || b === "ask" ? "ask" : "allow";
}

function requireWritableRoot(ctx: MockContext, segs: string[]): RootDef {
  if (segs.length === 0) throw new ApiError(400, "bad_request", "a virtual path is required");
  if (segs.some((s) => s === TRASH_DIR)) {
    throw new ApiError(400, "invalid_path", `reserved path segment: ${TRASH_DIR}`);
  }
  const root = ctx.roots.find((r) => r.alias === segs[0]);
  if (!root) throw new ApiError(404, "not_found", `unknown root: /${segs[0]}`);
  if (!root.writable) {
    throw new ApiError(403, "not_writable", `root /${root.alias} is not writable; enable write access for it in the app`);
  }
  return root;
}

/** Resolve the parent directory for a write target. Rejects missing/ non-directory parents. */
function resolveWriteParent(
  ctx: MockContext,
  segs: string[],
): { root: RootDef; parentReal: string; name: string; targetReal: string; vpath: string; parentVpath: string } {
  if (segs.length < 2) throw new ApiError(400, "bad_request", "cannot write to a shared root");
  const root = requireWritableRoot(ctx, segs);
  const rel = segs.slice(1);
  const name = rel[rel.length - 1];
  const parentRel = rel.slice(0, -1);
  const parentVpath = parentRel.length === 0 ? `/${root.alias}` : `/${[root.alias, ...parentRel].join("/")}`;
  let parentReal: string;
  if (parentRel.length === 0) {
    parentReal = fs.realpathSync(root.dir);
  } else {
    const parent = resolveExisting(ctx, [root.alias, ...parentRel]);
    if (!parent.st.isDirectory()) throw new ApiError(400, "not_a_directory", `parent is not a directory: ${parent.vpath}`);
    parentReal = parent.real;
  }
  const targetReal = path.join(parentReal, name);
  const relCheck = path.relative(fs.realpathSync(root.dir), path.dirname(targetReal));
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    throw new ApiError(400, "invalid_path", `path escapes the shared root: /${segs.join("/")}`);
  }
  return { root, parentReal, name, targetReal, vpath: `/${segs.join("/")}`, parentVpath };
}

function pathExists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function statEntry(vpath: string, name: string, targetReal: string): Record<string, unknown> {
  const st = fs.statSync(targetReal);
  const isDir = st.isDirectory();
  return {
    path: vpath,
    name,
    kind: isDir ? "dir" : "file",
    size: isDir ? 0 : st.size,
    mtimeMs: Math.round(st.mtimeMs),
    ...(isDir ? {} : { mime: mimeFor(targetReal) }),
  };
}

function moveToTrash(root: RootDef, rel: string[], ts: string): string {
  const trashDirReal = path.join(root.dir, TRASH_DIR, ts);
  const destReal = path.join(trashDirReal, ...rel);
  fs.mkdirSync(path.dirname(destReal), { recursive: true });
  fs.renameSync(path.join(root.dir, ...rel), destReal);
  return `/${root.alias}/${TRASH_DIR}/${ts}/${rel.join("/")}`;
}

function pruneApprovals(ctx: MockContext): void {
  const now = Date.now();
  for (const [id, rec] of ctx.writes.records) {
    if (rec.decision === "pending" && now >= rec.expiresAtMs) {
      rec.decision = "expired";
      rec.retainUntil = now + APPROVAL_RETAIN_MS;
      auditLog(ctx, {
        action: `${rec.action}.expired`,
        clientId: rec.clientId,
        clientName: rec.clientName,
        path: rec.path,
        targetPath: rec.targetPath,
        ok: false,
        detail: "expired before approval",
      });
    }
    if (rec.decision !== "pending" && rec.retainUntil !== undefined && now > rec.retainUntil) {
      ctx.writes.records.delete(id);
    }
  }
}

function applyApproval(ctx: MockContext, rec: ApprovalRecord, approve: boolean): boolean {
  if (rec.decision !== "pending") return false;
  const now = Date.now();
  if (now >= rec.expiresAtMs) {
    rec.decision = "expired";
    rec.retainUntil = now + APPROVAL_RETAIN_MS;
    auditLog(ctx, {
      action: `${rec.action}.expired`,
      clientId: rec.clientId,
      clientName: rec.clientName,
      path: rec.path,
      targetPath: rec.targetPath,
      ok: false,
      detail: "expired before approval",
    });
    return true;
  }
  if (!approve) {
    rec.decision = "denied";
    rec.retainUntil = now + APPROVAL_RETAIN_MS;
    auditLog(ctx, {
      action: `${rec.action}.denied`,
      clientId: rec.clientId,
      clientName: rec.clientName,
      path: rec.path,
      targetPath: rec.targetPath,
      ok: false,
      detail: "denied on phone",
    });
    return true;
  }
  try {
    rec.result = rec.run();
    rec.decision = "approved";
    rec.retainUntil = now + APPROVAL_RETAIN_MS;
    markIndexDirty(ctx);
    auditLog(ctx, {
      action: rec.action,
      clientId: rec.clientId,
      clientName: rec.clientName,
      path: rec.path,
      targetPath: rec.targetPath,
      ok: true,
    });
  } catch (err) {
    const code = err instanceof ApiError ? err.code : "internal";
    const message = err instanceof Error ? err.message : String(err);
    rec.decision = "failed";
    rec.error = { code, message };
    rec.retainUntil = now + APPROVAL_RETAIN_MS;
    auditLog(ctx, {
      action: rec.action,
      clientId: rec.clientId,
      clientName: rec.clientName,
      path: rec.path,
      targetPath: rec.targetPath,
      ok: false,
      detail: `${code}: ${message}`,
    });
  }
  return true;
}

type ApprovalOperation = Omit<ApprovalRecord, "approvalId" | "createdAtMs" | "expiresAtMs" | "decision" | "clientId" | "clientName">;

function submitApproval(
  ctx: MockContext,
  client: { clientId: string; clientName: string },
  op: ApprovalOperation,
): Record<string, unknown> {
  pruneApprovals(ctx);
  const now = Date.now();
  const approvalId = randomId(12);
  const rec: ApprovalRecord = {
    ...op,
    approvalId,
    clientId: client.clientId,
    clientName: client.clientName,
    createdAtMs: now,
    expiresAtMs: now + APPROVAL_TTL_MS,
    decision: "pending",
  };
  ctx.writes.records.set(approvalId, rec);
  console.log(
    `[mock-phone] approval requested: ${rec.action} ${rec.path ?? ""} by ${rec.clientName} (${ctx.writes.mode})`,
  );
  if (ctx.writes.mode === "approve") {
    setTimeout(() => {
      applyApproval(ctx, rec, true);
    }, 60).unref();
  } else if (ctx.writes.mode === "deny") {
    setTimeout(() => {
      applyApproval(ctx, rec, false);
    }, 60).unref();
  }
  const reply: Record<string, unknown> = {
    status: "pending",
    approvalId,
    action: rec.action,
    expiresInSec: Math.round(APPROVAL_TTL_MS / 1000),
  };
  if (rec.path !== undefined) reply.path = rec.path;
  if (rec.targetPath !== undefined) reply.targetPath = rec.targetPath;
  if (rec.bytes !== undefined) reply.bytes = rec.bytes;
  return reply;
}

/** New files/directories run immediately; modifications and deletions still require approval. */
function submitWrite(
  ctx: MockContext,
  client: { clientId: string; clientName: string },
  op: ApprovalOperation,
  needsApproval: boolean,
): Record<string, unknown> {
  if (needsApproval) return submitApproval(ctx, client, op);
  try {
    const result = op.run();
    markIndexDirty(ctx);
    auditLog(ctx, {
      action: op.action,
      clientId: client.clientId,
      clientName: client.clientName,
      path: op.path,
      targetPath: op.targetPath,
      ok: true,
    });
    return result;
  } catch (err) {
    const code = err instanceof ApiError ? err.code : "internal";
    const message = err instanceof Error ? err.message : String(err);
    auditLog(ctx, {
      action: op.action,
      clientId: client.clientId,
      clientName: client.clientName,
      path: op.path,
      targetPath: op.targetPath,
      ok: false,
      detail: `${code}: ${message}`,
    });
    throw err;
  }
}

async function handleApprovalStatus(ctx: MockContext, params: URLSearchParams): Promise<unknown> {
  const approvalId = params.get("approvalId");
  if (!approvalId) throw new ApiError(400, "bad_request", "missing query parameter: approvalId");
  const wait = parseIntParam(params.get("wait"), "wait", 0, 0, APPROVAL_POLL_MAX_MS);
  const deadline = Date.now() + wait;
  while (true) {
    pruneApprovals(ctx);
    const rec = ctx.writes.records.get(approvalId);
    if (!rec) throw new ApiError(404, "not_found", "approval request not found or expired");
    if (rec.decision !== "pending") return approvalReply(rec);
    if (Date.now() >= deadline || Date.now() >= rec.expiresAtMs) {
      pruneApprovals(ctx);
      return approvalReply(rec);
    }
    await sleep(60);
  }
}

function approvalReply(rec: ApprovalRecord): Record<string, unknown> {
  if (rec.decision === "approved") return { status: "approved", action: rec.action, result: rec.result };
  if (rec.decision === "failed") return { status: "failed", action: rec.action, error: rec.error };
  return { status: rec.decision, action: rec.action };
}

// ---------------------------------------------------------------------------
// Write endpoint handlers
// ---------------------------------------------------------------------------

async function handlePutContent(
  ctx: MockContext,
  req: IncomingMessage,
  params: URLSearchParams,
  legacyToken: string,
): Promise<Record<string, unknown>> {
  const segs = parseVirtualPath(params.get("path"));
  const overwrite = params.get("overwrite") === "1" || params.get("overwrite") === "true";
  const target = resolveWriteParent(ctx, segs);
  const existing = pathExists(target.targetReal);
  if (existing) {
    if (fs.statSync(target.targetReal).isDirectory()) {
      throw new ApiError(400, "not_a_file", `target is a directory: ${target.vpath}`);
    }
    if (!overwrite) throw new ApiError(409, "already_exists", `file already exists: ${target.vpath} (pass overwrite=1)`);
  }
  const body = await readRawBody(req, MAX_WRITE_BYTES);
  const client = clientOf(ctx, legacyToken, req.headers.authorization);
  const targetReal = target.targetReal;
  const vpath = target.vpath;
  const name = target.name;
  const sha256 = createHash("sha256").update(body).digest("hex");
  const mode = requireSecurityMode(securityModeFor(ctx, vpath, "write", "allow"), vpath);
  return submitWrite(ctx, client, {
    action: "write.put",
    path: vpath,
    bytes: body.length,
    run: () => {
      const parentNow = fs.realpathSync(target.parentReal);
      const finalReal = path.join(parentNow, name);
      const relCheck = path.relative(fs.realpathSync(target.root.dir), path.dirname(finalReal));
      if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        throw new ApiError(400, "invalid_path", `path escapes the shared root: ${vpath}`);
      }
      const tmp = `${finalReal}.pb-tmp-${randomId(4)}`;
      try {
        fs.writeFileSync(tmp, body);
        fs.renameSync(tmp, finalReal);
      } catch (err) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // ignore
        }
        throw err;
      }
      return { ...statEntry(vpath, name, finalReal), sha256, overwritten: existing };
    },
  }, mode === "ask");
}

function handleMkdir(ctx: MockContext, body: Record<string, unknown>, client: { clientId: string; clientName: string }): Record<string, unknown> {
  const segs = parseVirtualPath(typeof body.path === "string" ? body.path : null);
  const parents = asBool(body.parents, true);
  if (segs.length < 2) throw new ApiError(400, "bad_request", "cannot mkdir over a shared root");
  const root = requireWritableRoot(ctx, segs);
  const rel = segs.slice(1);
  const vpath = `/${segs.join("/")}`;
  const targetReal = path.join(root.dir, ...rel);
  if (pathExists(targetReal)) throw new ApiError(409, "already_exists", `already exists: ${vpath}`);
  if (!parents) {
    const parentReal = path.join(root.dir, ...rel.slice(0, -1));
    if (!pathExists(parentReal) || !fs.statSync(parentReal).isDirectory()) {
      throw new ApiError(404, "not_found", `parent directory not found: ${vpath}`);
    }
  } else if (rel.some((s) => s === TRASH_DIR)) {
    throw new ApiError(400, "invalid_path", `reserved path segment: ${TRASH_DIR}`);
  }
  const mode = requireSecurityMode(securityModeFor(ctx, vpath, "write", "allow"), vpath);
  return submitWrite(ctx, client, {
    action: "write.mkdir",
    path: vpath,
    run: () => {
      fs.mkdirSync(targetReal, { recursive: parents });
      return statEntry(vpath, rel[rel.length - 1], targetReal);
    },
  }, mode === "ask");
}

function handleMove(ctx: MockContext, body: Record<string, unknown>, client: { clientId: string; clientName: string }): Record<string, unknown> {
  const fromSegs = parseVirtualPath(typeof body.from === "string" ? body.from : null);
  const toSegs = parseVirtualPath(typeof body.to === "string" ? body.to : null);
  const overwrite = asBool(body.overwrite, false);
  if (fromSegs.length < 2 || toSegs.length < 2) throw new ApiError(400, "bad_request", "cannot move a shared root");
  if (fromSegs[0] !== toSegs[0]) throw new ApiError(400, "cross_root", "move only supports paths inside the same root");
  requireWritableRoot(ctx, fromSegs);
  requireWritableRoot(ctx, toSegs);
  const src = resolveExisting(ctx, fromSegs);
  if (src.vpath === `/${src.root.alias}`) throw new ApiError(400, "bad_request", "cannot move a shared root");
  const target = resolveWriteParent(ctx, toSegs);
  if (target.targetReal === src.real) throw new ApiError(400, "bad_request", "source and destination are the same");
  const srcPrefix = src.real + path.sep;
  if (src.st.isDirectory() && target.targetReal.startsWith(srcPrefix)) {
    throw new ApiError(400, "bad_request", "cannot move a directory into itself");
  }
  const destExists = pathExists(target.targetReal);
  if (destExists && !overwrite) {
    throw new ApiError(409, "already_exists", `destination already exists: ${target.vpath}`);
  }
  if (destExists && path.resolve(target.targetReal) === path.resolve(src.real)) {
    throw new ApiError(400, "bad_request", "source and destination are the same");
  }
  const mode = requireSecurityMode(strictestSecurityMode(
    securityModeFor(ctx, src.vpath, "write", "allow"),
    securityModeFor(ctx, target.vpath, "write", "allow"),
  ), src.vpath);
  return submitWrite(ctx, client, {
    action: "write.move",
    path: src.vpath,
    targetPath: target.vpath,
    run: () => {
      if (destExists) fs.rmSync(target.targetReal, { recursive: true, force: true });
      fs.renameSync(src.real, target.targetReal);
      return statEntry(target.vpath, target.name, target.targetReal);
    },
  }, mode === "ask");
}

function handleDelete(ctx: MockContext, body: Record<string, unknown>, client: { clientId: string; clientName: string }): Record<string, unknown> {
  const segs = parseVirtualPath(typeof body.path === "string" ? body.path : null);
  const recursive = asBool(body.recursive, false);
  if (segs.length < 2) throw new ApiError(400, "cannot_delete_root", "cannot delete a shared root");
  const root = requireWritableRoot(ctx, segs);
  const src = resolveExisting(ctx, segs);
  if (src.st.isDirectory() && !recursive) {
    const entries = fs.readdirSync(src.real).filter((n) => n !== TRASH_DIR);
    if (entries.length > 0) {
      throw new ApiError(409, "not_empty", `directory is not empty: ${src.vpath} (pass recursive=1)`);
    }
  }
  const rel = segs.slice(1);
  const mode = requireSecurityMode(securityModeFor(ctx, src.vpath, "delete", "allow"), src.vpath);
  return submitWrite(ctx, client, {
    action: "write.delete",
    path: src.vpath,
    run: () => {
      const ts = String(Date.now());
      const trashedTo = moveToTrash(root, rel, ts);
      return { path: src.vpath, trashedTo };
    },
  }, mode === "ask");
}

function handleInboxClear(ctx: MockContext, client: { clientId: string; clientName: string }): Record<string, unknown> {
  const root = ctx.roots.find((r) => r.alias === "inbox");
  if (!root) throw new ApiError(404, "not_found", "inbox is not available on this phone");
  const names = fs.readdirSync(root.dir).filter((n) => n !== TRASH_DIR);
  const mode = requireSecurityMode(securityModeFor(ctx, "/inbox", "delete", "ask"), "/inbox");
  return submitWrite(ctx, client, {
    action: "inbox.clear",
    path: "/inbox",
    run: () => {
      const ts = String(Date.now());
      let removed = 0;
      for (const name of names) {
        if (!pathExists(path.join(root.dir, name))) continue;
        moveToTrash(root, [name], ts);
        removed++;
      }
      return { removed, trashedTo: removed > 0 ? `/inbox/${TRASH_DIR}/${ts}` : null };
    },
  }, mode === "ask");
}

function handleZip(ctx: MockContext, body: Record<string, unknown>): Buffer {
  const rawPaths = body.paths;
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new ApiError(400, "bad_request", "paths must be a non-empty array");
  }
  if (rawPaths.length > MAX_ZIP_FILES) {
    throw new ApiError(400, "bad_request", `at most ${MAX_ZIP_FILES} paths per zip`);
  }
  const files: { name: string; data: Buffer; mtimeMs: number }[] = [];
  const usedNames = new Set<string>();
  let total = 0;
  for (const raw of rawPaths) {
    if (typeof raw !== "string") throw new ApiError(400, "bad_request", "paths must be strings");
    const segs = parseVirtualPath(raw);
    if (segs.length === 0) throw new ApiError(400, "not_a_file", "not a file: /");
    const { real, st, vpath } = resolveExisting(ctx, segs);
    if (st.isDirectory()) throw new ApiError(400, "not_a_file", `not a file: ${vpath}`);
    total += st.size;
    if (total > MAX_ZIP_BYTES) throw new ApiError(413, "too_large", `zip exceeds ${MAX_ZIP_BYTES} bytes`);
    let name = `${segs[0]}/${segs.slice(1).join("/")}`;
    if (usedNames.has(name)) {
      const ext = path.extname(name);
      let i = 2;
      while (usedNames.has(`${name.slice(0, name.length - ext.length)}~${i}${ext}`)) i++;
      name = `${name.slice(0, name.length - ext.length)}~${i}${ext}`;
    }
    usedNames.add(name);
    files.push({ name, data: fs.readFileSync(real), mtimeMs: st.mtimeMs });
  }
  return buildStoreZip(files);
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function sendWriteJson(res: ServerResponse, payload: Record<string, unknown>): void {
  sendJson(res, payload.status === "pending" ? 202 : 200, payload);
}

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

function isAuthorized(ctx: MockContext, legacyToken: string, header: string | undefined): boolean {
  if (!header) return false;
  if (tokenMatches(header, legacyToken)) return true;
  if (!header.toLowerCase().startsWith("bearer ")) return false;
  const presented = header.slice(7).trim();
  if (presented.length === 0) return false;
  return ctx.pair.devices.has(shaHex(presented));
}

function securityReadVisible(ctx: MockContext, vpath: string, client: { clientId: string }): boolean {
  const rule = ctx.securityRules.find((r) => r.path === "/" || vpath === r.path || vpath.startsWith(r.path + "/"));
  if (!rule) return true;
  if (rule.read === "allow") return true;
  if (rule.read === "deny") return false;
  return (ctx.readLease.get(`${client.clientId}|rule:${rule.id}`) ?? 0) > Date.now();
}

/** 读取权限网关（与 HarmonyOS 端 ProtocolRouter 行为一致）：deny → 403；ask 且无租约 → 202 待审批 */
function gateMockRead(
  ctx: MockContext,
  client: { clientId: string; clientName: string },
  action: string,
  vpath: string,
): Record<string, unknown> | null {
  if (ctx.readMode === "deny") throw new ApiError(403, "read_denied", "reading is blocked in the app");
  const rule = ctx.securityRules.find((r) => r.path === "/" || vpath === r.path || vpath.startsWith(r.path + "/"));
  const mode = rule?.read ?? ctx.readMode;
  if (mode === "allow") return null;
  if (mode === "deny") throw new ApiError(403, "read_denied", `reading is denied by a file security rule: ${vpath}`);
  const scope = rule ? `rule:${rule.id}` : "root";
  const grantKey = `${client.clientId}|${scope}`;
  const now = Date.now();
  const until = ctx.readLease.get(grantKey) ?? 0;
  if (until > now) return null;
  return submitApproval(ctx, client, {
    action,
    path: vpath,
    run: () => {
      const expiresAtMs = Date.now() + 120000;
      ctx.readLease.set(grantKey, expiresAtMs);
      return { root: vpath.split("/")[1] ?? "", expiresAtMs };
    },
  });
}

// ---------------------------------------------------------------------------
// Mock screen snapshot (protocol §6.16): synthetic UI + PNG screenshot
// ---------------------------------------------------------------------------

interface MockScreenNode {
  text?: string;
  desc?: string;
  hint?: string;
  viewId?: string;
  cls: string;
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

interface MockScreenNodeSpec extends MockScreenNode {
  parent: number | null;
  depth: number;
}

const MOCK_SCREEN_W = 1080;
const MOCK_SCREEN_H = 2400;

const MOCK_SCREEN_NODES: MockScreenNodeSpec[] = [
  { parent: null, depth: 0, cls: "android.widget.FrameLayout", viewId: "com.example.notes:id/root", bounds: [0, 0, 1080, 2400] },
  { parent: 0, depth: 1, cls: "android.view.View", viewId: "com.example.notes:id/status_bar", bounds: [0, 0, 1080, 72] },
  { parent: 0, depth: 1, cls: "android.widget.LinearLayout", viewId: "com.example.notes:id/app_bar", bounds: [0, 72, 1080, 232] },
  { parent: 2, depth: 2, desc: "返回", cls: "android.widget.ImageButton", viewId: "com.example.notes:id/back", bounds: [24, 104, 120, 200], clickable: true, focusable: true },
  { parent: 2, depth: 2, text: "备忘录", cls: "android.widget.TextView", viewId: "com.example.notes:id/title", bounds: [420, 112, 660, 196] },
  { parent: 2, depth: 2, desc: "更多选项", cls: "android.widget.ImageButton", viewId: "com.example.notes:id/more", bounds: [960, 104, 1056, 200], clickable: true, focusable: true },
  { parent: 0, depth: 1, hint: "搜索备忘录", cls: "android.widget.EditText", viewId: "com.example.notes:id/search", bounds: [48, 264, 1032, 368], clickable: true, editable: true, focusable: true, enabled: true },
  { parent: 0, depth: 1, text: "全部", cls: "android.widget.Button", viewId: "com.example.notes:id/tab_all", bounds: [60, 400, 240, 488], clickable: true, selected: true, checkable: true, checked: true, focusable: true },
  { parent: 0, depth: 1, text: "收藏", cls: "android.widget.Button", viewId: "com.example.notes:id/tab_fav", bounds: [280, 400, 460, 488], clickable: true, checkable: true, checked: false, focusable: true },
  { parent: 0, depth: 1, cls: "android.widget.LinearLayout", viewId: "com.example.notes:id/card_1", bounds: [48, 520, 1032, 720], clickable: true, longClickable: true, focusable: true },
  { parent: 9, depth: 2, text: "会议纪要", cls: "android.widget.TextView", viewId: "com.example.notes:id/item_title", bounds: [96, 552, 500, 608] },
  { parent: 9, depth: 2, text: "周五产品评审：确认无障碍快照方案", cls: "android.widget.TextView", viewId: "com.example.notes:id/item_snippet", bounds: [96, 624, 900, 676] },
  { parent: 9, depth: 2, text: "09:20", cls: "android.widget.TextView", viewId: "com.example.notes:id/item_time", bounds: [900, 556, 996, 604] },
  { parent: 0, depth: 1, cls: "android.widget.LinearLayout", viewId: "com.example.notes:id/card_2", bounds: [48, 744, 1032, 944], clickable: true, longClickable: true, focusable: true },
  { parent: 13, depth: 2, text: "购物清单", cls: "android.widget.TextView", viewId: "com.example.notes:id/item_title", bounds: [96, 776, 500, 832] },
  { parent: 13, depth: 2, text: "牛奶、面包、咖啡豆", cls: "android.widget.TextView", viewId: "com.example.notes:id/item_snippet", bounds: [96, 848, 900, 900] },
  { parent: 0, depth: 1, cls: "android.widget.LinearLayout", viewId: "com.example.notes:id/card_3", bounds: [48, 968, 1032, 1168], clickable: true, longClickable: true, focusable: true },
  { parent: 16, depth: 2, text: "旅行计划", cls: "android.widget.TextView", viewId: "com.example.notes:id/item_title", bounds: [96, 1000, 500, 1056] },
  { parent: 16, depth: 2, text: "12 月 28 日出发，杭州 → 成都", cls: "android.widget.TextView", viewId: "com.example.notes:id/item_snippet", bounds: [96, 1072, 900, 1124] },
  { parent: 0, depth: 1, cls: "android.widget.LinearLayout", viewId: "com.example.notes:id/bottom_nav", bounds: [0, 2192, 1080, 2400] },
  { parent: 19, depth: 2, text: "备忘录", cls: "android.widget.Button", viewId: "com.example.notes:id/nav_notes", bounds: [60, 2240, 300, 2340], clickable: true, selected: true, focusable: true },
  { parent: 19, depth: 2, text: "待办", cls: "android.widget.Button", viewId: "com.example.notes:id/nav_todo", bounds: [400, 2240, 640, 2340], clickable: true, focusable: true },
  { parent: 19, depth: 2, text: "我的", cls: "android.widget.Button", viewId: "com.example.notes:id/nav_me", bounds: [740, 2240, 980, 2340], clickable: true, focusable: true },
];

const pngCrcTable: number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table.push(c >>> 0);
  }
  return table;
})();

function pngCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = pngCrcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

const mockShotCache = new Map<string, { width: number; height: number; png: Buffer }>();

function mockScreenshot(maxEdge: number): { width: number; height: number; png: Buffer } {
  const scale = Math.min(1, maxEdge / Math.max(MOCK_SCREEN_W, MOCK_SCREEN_H));
  const width = Math.max(1, Math.round(MOCK_SCREEN_W * scale));
  const height = Math.max(1, Math.round(MOCK_SCREEN_H * scale));
  const key = `${width}x${height}`;
  const hit = mockShotCache.get(key);
  if (hit) return hit;
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  const sx = MOCK_SCREEN_W / width;
  const sy = MOCK_SCREEN_H / height;
  for (let y = 0; y < height; y++) {
    const v = Math.floor((y + 0.5) * sy);
    const row = y * stride;
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const u = Math.floor((x + 0.5) * sx);
      let r = 244;
      let g = 246;
      let b = 248;
      if (v < 72) {
        r = 15; g = 118; b = 110;
      } else if (v < 232) {
        r = 15; g = 118; b = 110;
      } else if (u > 48 && u < 1032 && v > 264 && v < 368 && !(u > 96 && u < 500 && v > 552 && v < 676)) {
        r = 255; g = 255; b = 255;
      }
      // cards & search & bottom nav backgrounds
      for (const n of MOCK_SCREEN_NODES) {
        if (!n.viewId) continue;
        if (n.viewId.endsWith("card_1") || n.viewId.endsWith("card_2") || n.viewId.endsWith("card_3") || n.viewId.endsWith("search") || n.viewId.endsWith("bottom_nav")) {
          const [l, t, rr, bb] = n.bounds;
          if (u >= l && u < rr && v >= t && v < bb) {
            if (n.viewId.endsWith("bottom_nav")) { r = 255; g = 255; b = 255; }
            else if (n.viewId.endsWith("search")) { r = 226; g = 232; b = 238; }
            else { r = 255; g = 255; b = 255; }
          }
        }
      }
      // accent bars for list cards (left stripe)
      if (v > 520 && v < 1168 && u >= 48 && u < 72 && (v < 720 || (v >= 744 && v < 944) || (v >= 968 && v < 1168))) {
        r = 15; g = 118; b = 110;
      }
      const o = row + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 6 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  const out = { width, height, png };
  mockShotCache.set(key, out);
  return out;
}

function handleControl(ctx: MockContext, body: Record<string, unknown>): unknown {
  if (!ctx.controlEnabled) {
    throw new ApiError(403, "control_disabled", "remote control is disabled on the phone");
  }
  const action = typeof body.action === "string" ? body.action : "";
  const coordinate = (name: string): number => {
    const value = body[name];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 20_000) {
      throw new ApiError(400, "bad_request", "missing or invalid numeric field: " + name);
    }
    return value;
  };
  const duration = (def: number, min: number, max: number): number => {
    if (body.durationMs === undefined) return def;
    const value = body.durationMs;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new ApiError(400, "bad_request", `durationMs must be between ${min} and ${max}`);
    }
    return value;
  };
  switch (action) {
    case "tap":
      {
        const x = coordinate("x");
        const y = coordinate("y");
        const focused = MOCK_SCREEN_NODES.findIndex((node) =>
          node.editable && x >= node.bounds[0] && x <= node.bounds[2] &&
          y >= node.bounds[1] && y <= node.bounds[3]
        );
        const nextFocused = focused >= 0 ? focused : null;
        if (ctx.focusedNodeId !== nextFocused) {
          ctx.focusedNodeId = nextFocused;
          recordMockUiEvent(ctx, "TYPE_WINDOW_CONTENT_CHANGED");
        }
      }
      break;
    case "long_press":
      coordinate("x"); coordinate("y"); duration(700, 100, 10_000);
      break;
    case "swipe":
      coordinate("x"); coordinate("y"); coordinate("x2"); coordinate("y2"); duration(300, 50, 5_000);
      break;
    case "key":
      if (typeof body.key !== "string" || !["back", "home", "recents", "notifications", "quick_settings"].includes(body.key)) {
        throw new ApiError(400, "bad_request", "unsupported key");
      }
      break;
    case "set_text":
      if (typeof body.text !== "string" || body.text.length > 4096) {
        throw new ApiError(400, "bad_request", "text must be a string of at most 4096 characters");
      }
      break;
    default:
      throw new ApiError(400, "bad_request", "action must be one of: tap, long_press, swipe, key, set_text");
  }
  return { ok: true, action, performedAtMs: Date.now(), uiEventCount: ctx.uiEventCount };
}

function handleScreen(ctx: MockContext, params: URLSearchParams): unknown {
  if (!ctx.screenEnabled) {
    throw new ApiError(403, "screen_disabled", "accessibility screen snapshot is disabled on the phone");
  }
  const includeImage = !(params.get("includeImage") === "0" || params.get("includeImage") === "false");
  const maxEdge = parseIntParam(params.get("maxEdge"), "maxEdge", 1080, 320, 2048);
  const maxNodes = parseIntParam(params.get("maxNodes"), "maxNodes", 300, 1, 1000);
  const emitted = MOCK_SCREEN_NODES.slice(0, maxNodes).map((n) => {
    const out: Record<string, unknown> = {
      id: MOCK_SCREEN_NODES.indexOf(n),
      parent: n.parent,
      depth: n.depth,
      cls: n.cls,
      bounds: n.bounds,
      enabled: n.enabled !== false,
    };
    if (n.text !== undefined) out.text = n.text;
    if (n.desc !== undefined) out.desc = n.desc;
    if (n.hint !== undefined) out.hint = n.hint;
    if (n.viewId !== undefined) out.viewId = n.viewId;
    if (n.clickable) out.clickable = true;
    if (n.longClickable) out.longClickable = true;
    if (n.editable) out.editable = true;
    if (n.checkable) out.checkable = true;
    if (n.checked !== undefined) out.checked = n.checked;
    if (n.selected !== undefined) out.selected = n.selected;
    if (n.focusable) out.focusable = true;
    if (n.focused || MOCK_SCREEN_NODES.indexOf(n) === ctx.focusedNodeId) out.focused = true;
    if (n.scrollable) out.scrollable = true;
    if (n.visible !== false) out.visible = true;
    return out;
  });
  const nodeCount = MOCK_SCREEN_NODES.length;
  const payload: Record<string, unknown> = {
    capturedAtMs: Date.now(),
    platform: "mock",
    width: MOCK_SCREEN_W,
    height: MOCK_SCREEN_H,
    orientation: "portrait",
    density: 2.75,
    packageName: "com.example.notes",
    activity: "com.example.notes.MainActivity",
    title: "备忘录",
    windows: [
      {
        id: 1,
        type: "application",
        packageName: "com.example.notes",
        title: "备忘录",
        bounds: [0, 0, MOCK_SCREEN_W, MOCK_SCREEN_H],
        focused: true,
        active: true,
      },
    ],
    nodes: emitted,
    nodeCount,
    nodesTruncated: nodeCount > emitted.length,
    accessibility: { enabled: true, windowsIncluded: true },
    uiEvents: {
      count: ctx.uiEventCount,
      ...(ctx.uiEventCount > 0
        ? { lastAtMs: ctx.lastUiEventAtMs ?? Date.now(), lastType: ctx.lastUiEventType ?? "TYPE_WINDOW_CONTENT_CHANGED" }
        : {}),
    },
    screenshot: null,
  };
  if (includeImage) {
    const shot = mockScreenshot(maxEdge);
    payload.screenshot = {
      mime: "image/png",
      width: shot.width,
      height: shot.height,
      bytes: shot.png.length,
      data: shot.png.toString("base64"),
    };
  }
  return payload;
}

const MOCK_SPS = Buffer.from("6742c01fda02802dc808080a02", "hex");
const MOCK_PPS = Buffer.from("68ce06e2", "hex");
const MOCK_IDR = Buffer.from("6588840010", "hex");
const annexB = (...nalus: Buffer[]): Buffer => Buffer.concat(nalus.flatMap((nal) => [Buffer.from([0, 0, 0, 1]), nal]));

/** Protocol-reference H.264 stream: bounded PBV1 frames, never screenshot data. */
async function streamMockCast(ctx: MockContext, params: URLSearchParams, res: ServerResponse): Promise<void> {
  if (!ctx.castEnabled) throw new ApiError(403, "cast_disabled", "continuous casting is disabled on the mock phone");
  if (ctx.castActive) throw new ApiError(409, "cast_busy", "another cast is already active");
  const maxWidth = parseIntParam(params.get("maxWidth"), "maxWidth", 720, 320, 1920);
  const fps = parseIntParam(params.get("fps"), "fps", 15, 1, 30);
  parseIntParam(params.get("bitrate"), "bitrate", 2_000_000, 250_000, 12_000_000);
  const width = Math.min(720, maxWidth);
  const height = Math.round(width * 16 / 9);
  ctx.castActive = true;
  res.writeHead(200, {
    "Content-Type": CAST_CONTENT_TYPE,
    "Cache-Control": "no-store",
    "X-PhoneBridge-Screen-Width": "1080",
    "X-PhoneBridge-Screen-Height": "1920",
    Connection: "close",
  });
  res.flushHeaders();
  let closed = false;
  res.on("close", () => { closed = true; ctx.castActive = false; });
  const started = Date.now();
  let sequence = 0;
  const send = (flags: number, payload: Buffer): boolean => res.write(encodeCastFrame({
    flags,
    width,
    height,
    ptsUs: BigInt(sequence) * BigInt(Math.round(1_000_000 / fps)),
    sequence,
    payload,
  }));
  send(CAST_FLAG_CODEC_CONFIG | CAST_FLAG_KEY_FRAME, annexB(MOCK_SPS, MOCK_PPS));
  while (!closed && ctx.castActive && !res.destroyed) {
    sequence++;
    send(CAST_FLAG_KEY_FRAME, annexB(MOCK_SPS, MOCK_PPS, MOCK_IDR));
    await sleep(Math.max(5, Math.round(1000 / fps)));
  }
  if (!res.destroyed) res.end();
  ctx.castActive = false;
  console.log(`[mock-phone] cast ended after ${Date.now() - started}ms`);
}

function createMockServer(ctx: MockContext, token: string): http.Server {
  return http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        const pathname = url.pathname;
        const params = url.searchParams;

        const publicPairRoute = pathname === "/v1/pair/request" || pathname === "/v1/pair/status";
        if (pathname === "/v1" || pathname.startsWith("/v1/")) {
          if (!publicPairRoute && !isAuthorized(ctx, token, req.headers.authorization)) {
            throw new ApiError(401, "unauthorized", "missing or invalid bearer token");
          }
        }

        if (pathname === "/v1/pair/request") {
          if (req.method !== "POST") {
            throw new ApiError(405, "method_not_allowed", `method not allowed: ${req.method}`);
          }
          const body = await readJsonBody(req, PAIR_BODY_LIMIT);
          const ip = req.socket.remoteAddress ?? "?";
          sendJson(res, 200, handlePairRequest(ctx, body, ip));
          return;
        }
        if (pathname === "/v1/pair/status") {
          if (req.method !== "GET") {
            throw new ApiError(405, "method_not_allowed", `method not allowed: ${req.method}`);
          }
          sendJson(res, 200, await handlePairStatus(ctx, params));
          return;
        }

        if (pathname === "/v1/control") {
          if (req.method !== "POST") throw new ApiError(405, "method_not_allowed", `method not allowed: ${req.method}`);
          const body = await readJsonBody(req, PAIR_BODY_LIMIT);
          sendJson(res, 200, handleControl(ctx, body));
          return;
        }

        // --- write/action routes (M2/M3) ---------------------------------
        if (pathname === "/v1/fs/content" && req.method === "PUT") {
          sendWriteJson(res, await handlePutContent(ctx, req, params, token));
          return;
        }
        if (pathname === "/v1/fs/mkdir" && req.method === "POST") {
          const body = await readJsonBody(req, PAIR_BODY_LIMIT);
          sendWriteJson(res, handleMkdir(ctx, body, clientOf(ctx, token, req.headers.authorization)));
          return;
        }
        if (pathname === "/v1/fs/move" && req.method === "POST") {
          const body = await readJsonBody(req, PAIR_BODY_LIMIT);
          sendWriteJson(res, handleMove(ctx, body, clientOf(ctx, token, req.headers.authorization)));
          return;
        }
        if (pathname === "/v1/fs/delete" && req.method === "POST") {
          const body = await readJsonBody(req, PAIR_BODY_LIMIT);
          sendWriteJson(res, handleDelete(ctx, body, clientOf(ctx, token, req.headers.authorization)));
          return;
        }
        if (pathname === "/v1/inbox/clear" && req.method === "POST") {
          await readRawBody(req, PAIR_BODY_LIMIT);
          sendWriteJson(res, handleInboxClear(ctx, clientOf(ctx, token, req.headers.authorization)));
          return;
        }
        if (pathname === "/v1/fs/zip" && req.method === "POST") {
          const body = await readJsonBody(req, PAIR_BODY_LIMIT);
          const zipClient = clientOf(ctx, token, req.headers.authorization);
          if (Array.isArray(body.paths)) {
            for (const raw of body.paths) {
              if (typeof raw !== "string") continue;
              const gateZip = gateMockRead(ctx, zipClient, "read.zip", raw);
              if (gateZip !== null) {
                sendJson(res, 202, gateZip);
                return;
              }
            }
          }
          const zip = handleZip(ctx, body);
          res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Length": String(zip.length),
            "Cache-Control": "no-store",
            Connection: "close",
          });
          res.end(zip);
          return;
        }
        if (pathname === "/v1/index/rebuild") {
          if (req.method !== "POST") throw new ApiError(405, "method_not_allowed", `method not allowed: ${req.method}`);
          if (ctx.index.enabled) buildIndex(ctx);
          sendJson(res, 200, { ok: ctx.index.enabled, ...indexStatusJson(ctx) });
          return;
        }

        if (pathname === "/v1/cast/stream") {
          if (req.method === "DELETE") {
            ctx.castActive = false;
            sendJson(res, 200, { ok: true });
            return;
          }
          if (req.method !== "GET") throw new ApiError(405, "method_not_allowed", `method not allowed: ${req.method}`);
          await streamMockCast(ctx, params, res);
          return;
        }

        if (req.method !== "GET") {
          throw new ApiError(405, "method_not_allowed", `method not allowed: ${req.method}`);
        }

        if (pathname === "/v1/fs/list" || pathname === "/v1/fs/stat" || pathname === "/v1/fs/search" ||
            pathname === "/v1/fs/recent" || pathname === "/v1/fs/thumbnail" || pathname === "/v1/fs/read_text" ||
            pathname === "/v1/fs/content") {
          const gate = gateMockRead(ctx, clientOf(ctx, token, req.headers.authorization),
            "read." + pathname.split("/").pop(), params.get("path") ?? params.get("root") ?? "/");
          if (gate !== null) {
            sendJson(res, 202, gate);
            return;
          }
        }

        switch (pathname) {
          case "/v1/info":
            sendJson(res, 200, handleInfo(ctx, params));
            return;
          case "/v1/fs/list":
            sendJson(res, 200, handleList(ctx, params, clientOf(ctx, token, req.headers.authorization)));
            return;
          case "/v1/fs/stat":
            sendJson(res, 200, handleStat(ctx, params));
            return;
          case "/v1/fs/search":
            sendJson(res, 200, handleSearch(ctx, params, clientOf(ctx, token, req.headers.authorization)));
            return;
          case "/v1/fs/recent":
            sendJson(res, 200, handleRecent(ctx, params, clientOf(ctx, token, req.headers.authorization)));
            return;
          case "/v1/fs/thumbnail":
            handleThumbnail(ctx, params, res);
            return;
          case "/v1/fs/read_text":
            sendJson(res, 200, handleReadText(ctx, params));
            return;
          case "/v1/fs/content":
            handleContent(ctx, params, req, res);
            return;
          case "/v1/index/status":
            sendJson(res, 200, indexStatusJson(ctx));
            return;
          case "/v1/fs/approval":
            sendJson(res, 200, await handleApprovalStatus(ctx, params));
            return;
          case "/v1/audit":
            sendJson(res, 200, handleAudit(ctx, params));
            return;
          case "/v1/screen":
            sendJson(res, 200, handleScreen(ctx, params));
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
    })();
  });
}

function handlePairRequest(ctx: MockContext, body: Record<string, unknown>, ip: string): unknown {
  if (body.v !== 1) throw new ApiError(400, "bad_request", "unsupported pairing version");
  const clientId = asStr(body.clientId, "clientId", 128);
  const clientName = asStr(body.clientName, "clientName", 128);
  const clientPlatform = typeof body.clientPlatform === "string" ? body.clientPlatform.slice(0, 32) : "unknown";
  const pubKeyB64 = asStr(body.pubKey, "pubKey", 2048);
  let clientPub: KeyObject;
  try {
    clientPub = createPublicKey({ key: Buffer.from(pubKeyB64, "base64"), format: "der", type: "spki" });
  } catch {
    throw new ApiError(400, "bad_request", "invalid pubKey");
  }

  const now = Date.now();
  for (const rec of ctx.pair.records.values()) {
    if (rec.decision === "pending" && rec.expiresAt <= now) {
      rec.decision = "expired";
      rec.retainUntil = now + PAIR_RETAIN_MS;
    }
  }
  const pending = [...ctx.pair.records.values()].filter((r) => r.decision === "pending" && r.expiresAt > now);
  const existing = pending.find((r) => r.clientId === clientId);
  if (existing) return pairRequestReply(ctx, existing);
  if (pending.length >= PAIR_MAX_PENDING) {
    throw new ApiError(429, "pairing_busy", "too many pending pairing requests; try again later");
  }

  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const phoneSpki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  let shared: Buffer;
  try {
    shared = diffieHellman({ privateKey, publicKey: clientPub });
  } catch {
    throw new ApiError(400, "bad_request", "pubKey is not a P-256 EC key");
  }
  const pairId = randomBytes(16).toString("hex");
  const sas = sasCode(shared, pairId);
  const rec: PairRecord = {
    pairId,
    clientId,
    clientName,
    clientPlatform,
    ip,
    shared,
    phonePubKey: phoneSpki.toString("base64"),
    sas,
    createdAt: now,
    expiresAt: now + PAIR_TTL_MS,
    decision: "pending",
  };
  ctx.pair.records.set(pairId, rec);
  console.log(
    `[mock-phone] pairing request: ${clientName} (${clientPlatform}) from ${ip} · code ${formatSas(sas)} · id=${pairId}`,
  );
  setTimeout(() => {
    const cur = ctx.pair.records.get(pairId);
    if (!cur || cur.expiresAt <= Date.now()) return;
    if (ctx.pair.mode === "approve") approvePair(ctx, cur);
    else if (ctx.pair.mode === "deny") denyPair(ctx, cur);
  }, ctx.pair.mode === "manual" ? 0 : 120).unref();
  return pairRequestReply(ctx, rec);
}

function pairRequestReply(ctx: MockContext, rec: PairRecord): Record<string, unknown> {
  return {
    v: 1,
    pairId: rec.pairId,
    phoneDeviceId: phoneDeviceIdFor(ctx.deviceId),
    phoneName: ctx.deviceName,
    phonePlatform: "mock",
    pubKey: rec.phonePubKey,
    expiresInSec: Math.max(1, Math.round(PAIR_TTL_MS / 1000)),
  };
}

async function handlePairStatus(ctx: MockContext, params: URLSearchParams): Promise<unknown> {
  const pairId = params.get("pairId");
  if (!pairId) throw new ApiError(400, "bad_request", "missing query parameter: pairId");
  const wait = parseIntParam(params.get("wait"), "wait", 0, 0, PAIR_POLL_MAX_MS);
  const rec = ctx.pair.records.get(pairId);
  if (!rec) throw new ApiError(404, "not_found", "pairing session not found or expired");
  const deadline = Date.now() + wait;
  while (rec.decision === "pending" && Date.now() < deadline) {
    if (Date.now() >= rec.expiresAt) break;
    await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
  }
  if (rec.decision === "pending" && Date.now() >= rec.expiresAt) {
    rec.decision = "expired";
    rec.retainUntil = Date.now() + PAIR_RETAIN_MS;
  }
  if (rec.decision === "approved") {
    return {
      status: "approved",
      sealed: rec.sealed,
      phone: { deviceId: phoneDeviceIdFor(ctx.deviceId), name: ctx.deviceName, platform: "mock" },
    };
  }
  return { status: rec.decision };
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
  const pairModeRaw = (raw["pair-mode"] ?? "approve").toLowerCase();
  const pairMode: PairMode = pairModeRaw === "deny" || pairModeRaw === "manual" ? pairModeRaw : "approve";
  const writeModeRaw = (raw["write-mode"] ?? "approve").toLowerCase();
  const writeMode: WriteMode = writeModeRaw === "deny" || writeModeRaw === "manual" ? writeModeRaw : "approve";
  const readModeRaw = (raw["read-mode"] ?? "allow").toLowerCase();
  const readMode: ReadMode = readModeRaw === "ask" || readModeRaw === "deny" ? readModeRaw : "allow";
  const indexEnabled = !(raw.index === "off" || raw.index === "0" || raw.index === "false");
  const screenEnabled = !(raw.screen === "off" || raw.screen === "0" || raw.screen === "false");
  const controlEnabled = !(raw.control === "off" || raw.control === "0" || raw.control === "false");
  const castEnabled = !(raw.cast === "off" || raw.cast === "0" || raw.cast === "false");
  const ttlRaw = raw["ttl-minutes"] && raw["ttl-minutes"] !== "" ? Number(raw["ttl-minutes"]) : 0;
  if (!Number.isFinite(ttlRaw) || ttlRaw < 0) throw new Error(`invalid --ttl-minutes: ${raw["ttl-minutes"]}`);
  const securityRules: FileSecurityRule[] = [];
  if (raw["security-rules"]) {
    const parsed = JSON.parse(raw["security-rules"]) as unknown;
    if (!Array.isArray(parsed)) throw new Error("--security-rules must be a JSON array");
    for (const [index, value] of parsed.entries()) {
      const r = value as Partial<FileSecurityRule>;
      const modes = [r.read, r.write, r.delete];
      if (typeof r.path !== "string" || !r.path.startsWith("/") || modes.some((m) => !["allow", "ask", "deny"].includes(m ?? ""))) {
        throw new Error(`invalid security rule at index ${index}`);
      }
      securityRules.push({
        id: typeof r.id === "string" && r.id ? r.id : `cli-${index + 1}`,
        path: r.path,
        read: r.read as ReadMode,
        write: r.write as ReadMode,
        delete: r.delete as ReadMode,
      });
    }
  }
  return {
    root: realRoot,
    port: portRaw,
    host: raw.host && raw.host !== "" ? raw.host : "0.0.0.0",
    token,
    name: raw.name && raw.name !== "" ? raw.name : "Mock Phone",
    deviceId: raw["device-id"] && raw["device-id"] !== "" ? raw["device-id"] : `mock-${shaHex(realRoot).slice(0, 12)}`,
    discoveryPort: discRaw,
    noDiscovery: raw["no-discovery"] !== undefined,
    pairMode,
    writable: raw.writable !== undefined,
    writeMode,
    readMode,
    securityRules,
    indexEnabled,
    ttlMinutes: ttlRaw,
    screenEnabled,
    controlEnabled,
    castEnabled,
  };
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
    { alias: "camera", name: "Camera", dir: path.join(opts.root, "DCIM", "Camera"), writable: opts.writable },
    { alias: "downloads", name: "Downloads", dir: path.join(opts.root, "Download"), writable: opts.writable },
    { alias: "docs", name: "Documents", dir: path.join(opts.root, "Documents"), writable: opts.writable },
    { alias: "inbox", name: "收件箱", dir: path.join(opts.root, "Inbox"), writable: false, inbox: true },
  ];
  for (const r of rootDefs) fs.mkdirSync(r.dir, { recursive: true });

  const ctx: MockContext = {
    roots: rootDefs,
    deviceId: opts.deviceId,
    deviceName: opts.name,
    pair: { mode: opts.pairMode, records: new Map(), devices: new Map() },
    index: {
      enabled: opts.indexEnabled,
      ready: false,
      entries: [],
      updatedAtMs: 0,
      truncated: false,
      dirty: true,
      perRoot: new Map(),
    },
    writes: { mode: opts.writeMode, records: new Map() },
    audit: [],
    readMode: opts.readMode,
    securityRules: opts.securityRules,
    readLease: new Map<string, number>(),
    expiresAtMs: opts.ttlMinutes > 0 ? Date.now() + opts.ttlMinutes * 60_000 : null,
    screenEnabled: opts.screenEnabled,
    controlEnabled: opts.controlEnabled,
    castEnabled: opts.castEnabled,
    castActive: false,
    focusedNodeId: null,
    uiEventCount: 0,
    lastUiEventAtMs: null,
    lastUiEventType: null,
  };
  const server = createMockServer(ctx, opts.token);
  let discoverySock: dgram.Socket | null = null;
  let ttlTimer: NodeJS.Timeout | null = null;

  server.on("error", (err) => {
    console.error(`[mock-phone] server error: ${err.message}`);
    process.exit(1);
  });

  const shutdown = (): void => {
    if (ttlTimer !== null) clearTimeout(ttlTimer);
    try {
      discoverySock?.close();
    } catch {
      // ignore
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };

  server.listen(opts.port, opts.host, () => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : opts.port;
    console.log(`[mock-phone] device: ${opts.name} (${opts.deviceId})`);
    console.log(`[mock-phone] root dir: ${opts.root}`);
    for (const r of rootDefs) console.log(`[mock-phone] root /${r.alias} -> ${r.dir}${r.writable ? " (writable)" : ""}`);
    console.log(`[mock-phone] listening on http://127.0.0.1:${port}`);
    for (const ip of localIPv4s()) console.log(`[mock-phone]              http://${ip}:${port}`);
    console.log(`MOCK_PHONE_URL=http://127.0.0.1:${port}`);
    console.log(`MOCK_PHONE_TOKEN=${opts.token}`);
    console.log(`[mock-phone] token: ${opts.token}`);
    console.log(`[mock-phone] pairing mode: ${opts.pairMode}`);
    console.log(`[mock-phone] writable roots: ${opts.writable ? "yes (no approval by default)" : "no"}; security rules: ${opts.securityRules.length}`);
    console.log(`[mock-phone] index: ${opts.indexEnabled ? "on" : "off"}`);
    console.log(`[mock-phone] read perm: ${opts.readMode}`);
    console.log(`[mock-phone] screen: ${opts.screenEnabled ? "on" : "off"}`);
    console.log(`[mock-phone] control: ${opts.controlEnabled ? "on" : "off"}`);
    console.log(`[mock-phone] cast: ${opts.castEnabled ? "on" : "off"}`);
    if (ctx.expiresAtMs !== null) {
      console.log(`[mock-phone] temporary share: auto stop at ${new Date(ctx.expiresAtMs).toISOString()}`);
      ttlTimer = setTimeout(() => {
        console.log("[mock-phone] temporary share expired; stopping");
        shutdown();
      }, Math.max(1, ctx.expiresAtMs - Date.now()));
      ttlTimer.unref();
    }
    if (!opts.noDiscovery) {
      discoverySock = startDiscovery(ctx, port, opts.discoveryPort);
      console.log(`[mock-phone] UDP discovery on :${opts.discoveryPort}`);
    }
  });

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
