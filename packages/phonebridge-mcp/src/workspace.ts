import { createHash, randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { PhoneBridgeClient, PhoneBridgeError } from "./link/link.js";
import { extractZipEntries } from "./zip.js";

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Make one phone-supplied name safe to use as a single local path segment on
 * Windows, macOS and Linux. Only used for default destinations; names never
 * escape the workspace.
 */
export function safeLocalSegment(name: string): string {
  let s = name.replace(/[<>:"|?*\\/\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "");
  if (s === "" || s === "." || s === "..") s = "_";
  if (WINDOWS_RESERVED.test(s)) s = `_${s}`;
  return s;
}

/**
 * Validate a virtual phone path for local use. Rejects anything that could
 * escape a directory: empty segments, ".", "..", backslashes, NUL, colon.
 */
export function virtualSegments(vpath: string, opts: { allowRoot?: boolean } = {}): string[] {
  if (typeof vpath !== "string" || !vpath.startsWith("/")) {
    throw new PhoneBridgeError("invalid_path", `virtual path must start with '/': ${String(vpath)}`);
  }
  if (vpath === "/") {
    if (opts.allowRoot) return [];
    throw new PhoneBridgeError("invalid_path", "path must point to a file, not '/'");
  }
  const segs = vpath.slice(1).split("/");
  for (const seg of segs) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new PhoneBridgeError("invalid_path", `illegal path segment in '${vpath}'`);
    }
    if (/[\\\u0000:]/.test(seg)) {
      throw new PhoneBridgeError("invalid_path", `illegal character in '${vpath}'`);
    }
  }
  return segs;
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Resolve where a fetched file lands. `dest` is always confined to the
 * workspace; the default is <workspace>/<deviceId>/<virtual path>.
 */
export function resolveDestination(opts: {
  workspace: string;
  deviceId: string;
  virtualPath: string;
  dest?: string;
}): string {
  const ws = path.resolve(opts.workspace);
  const dest = opts.dest?.trim();
  if (!dest) {
    const segs = virtualSegments(opts.virtualPath);
    return path.join(ws, safeLocalSegment(opts.deviceId), ...segs.map(safeLocalSegment));
  }
  const abs = path.isAbsolute(dest) ? path.resolve(dest) : path.resolve(ws, dest);
  if (!isInside(ws, abs)) {
    throw new PhoneBridgeError("invalid_dest", `dest must stay inside the workspace (${ws}): ${dest}`);
  }
  return abs;
}

export interface FetchResult {
  localPath: string;
  size: number;
  sha256: string;
  source: string;
  mime?: string;
  mtimeMs?: number;
  unchanged?: boolean;
}

interface ManifestEntry {
  size: number;
  mtimeMs: number;
  sha256: string;
  localPath: string;
  updatedAt: string;
}

const MANIFEST_NAME = ".phonebridge-manifest.json";

async function readManifest(workspace: string): Promise<Record<string, ManifestEntry>> {
  try {
    const parsed: unknown = JSON.parse(await fsp.readFile(path.join(workspace, MANIFEST_NAME), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, ManifestEntry>;
  } catch {
    // missing or corrupt manifest: treat as empty
  }
  return {};
}

async function writeManifest(workspace: string, manifest: Record<string, ManifestEntry>): Promise<void> {
  const file = path.join(workspace, MANIFEST_NAME);
  const tmp = `${file}.tmp-${randomBytes(4).toString("hex")}`;
  await fsp.writeFile(tmp, JSON.stringify(manifest, null, 2), "utf8");
  await fsp.rename(tmp, file);
}

function manifestKey(deviceId: string, virtualPath: string, target: string): string {
  return createHash("sha256").update(`${deviceId}\n${virtualPath}\n${target}`, "utf8").digest("hex");
}

export async function fetchToWorkspace(
  link: PhoneBridgeClient,
  virtualPath: string,
  opts: { workspace: string; deviceId: string; dest?: string; maxBytes: number; ifChanged?: boolean },
): Promise<FetchResult> {
  const stat = await link.stat(virtualPath);
  if (stat.kind !== "file") {
    throw new PhoneBridgeError("not_a_file", `not a file: ${virtualPath}`);
  }
  const target = resolveDestination({
    workspace: opts.workspace,
    deviceId: opts.deviceId,
    virtualPath,
    dest: opts.dest,
  });
  if (stat.size > opts.maxBytes) {
    throw new PhoneBridgeError("too_large", `file is ${stat.size} bytes, above the fetch limit of ${opts.maxBytes} bytes`);
  }

  const key = manifestKey(opts.deviceId, virtualPath, target);
  const manifest = opts.ifChanged === false ? {} : await readManifest(opts.workspace);
  const cached = manifest[key];
  if (opts.ifChanged !== false && cached && stat.mtimeMs !== undefined && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    try {
      const local = await fsp.stat(target);
      if (local.isFile() && local.size === stat.size) {
        return {
          localPath: target,
          size: stat.size,
          sha256: cached.sha256,
          source: stat.path,
          mime: stat.mime,
          mtimeMs: stat.mtimeMs,
          unchanged: true,
        };
      }
    } catch {
      // local file missing: download again
    }
  }

  const { headers, stream } = await link.openContent(virtualPath);
  const rawLen = headers["content-length"];
  const headerLen = Number(Array.isArray(rawLen) ? rawLen[0] : (rawLen ?? Number.NaN));
  if (Number.isFinite(headerLen) && headerLen > opts.maxBytes) {
    stream.destroy();
    throw new PhoneBridgeError("too_large", `file is ${headerLen} bytes, above the fetch limit of ${opts.maxBytes} bytes`);
  }

  await fsp.mkdir(path.dirname(target), { recursive: true });
  const partPath = `${target}.part-${randomBytes(4).toString("hex")}`;
  const hash = createHash("sha256");
  const handle = await fsp.open(partPath, "w");
  let size = 0;
  let finished = false;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      size += chunk.byteLength;
      if (size > opts.maxBytes) {
        stream.destroy();
        throw new PhoneBridgeError("too_large", `file exceeds the fetch limit of ${opts.maxBytes} bytes`);
      }
      hash.update(chunk);
      await handle.write(chunk);
    }
    await handle.close();
    finished = true;
    await fsp.rename(partPath, target);
  } finally {
    if (!finished) {
      stream.destroy();
      await handle.close().catch(() => undefined);
      await fsp.rm(partPath, { force: true }).catch(() => undefined);
    }
  }
  const sha256 = hash.digest("hex");
  if (stat.mtimeMs !== undefined) {
    const latest: Record<string, ManifestEntry> = await readManifest(opts.workspace).catch(
      (): Record<string, ManifestEntry> => ({}),
    );
    latest[key] = { size, mtimeMs: stat.mtimeMs, sha256, localPath: target, updatedAt: new Date().toISOString() };
    await writeManifest(opts.workspace, latest).catch(() => undefined);
  }
  return {
    localPath: target,
    size,
    sha256,
    source: stat.path,
    mime: stat.mime,
    mtimeMs: stat.mtimeMs,
  };
}

/** Resolve a local file to push to the phone: absolute, or relative to the workspace. */
export async function resolveLocalSource(
  localPath: string,
  workspace: string,
): Promise<{ absPath: string; size: number; name: string }> {
  const raw = localPath.trim();
  if (!raw) throw new PhoneBridgeError("not_found", "localPath is required");
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspace, raw);
  let st: Awaited<ReturnType<typeof fsp.stat>>;
  try {
    st = await fsp.stat(abs);
  } catch {
    throw new PhoneBridgeError("not_found", `local file not found: ${raw}`);
  }
  if (!st.isFile()) throw new PhoneBridgeError("not_a_file", `not a file: ${raw}`);
  return { absPath: abs, size: st.size, name: path.basename(abs) };
}

/** Resolve a destination directory inside the workspace (default: fetched/<timestamp>). */
export function resolveWorkspaceDir(workspace: string, destDir?: string): string {
  const ws = path.resolve(workspace);
  if (!destDir || destDir.trim() === "") {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
    return path.join(ws, "fetched", stamp);
  }
  const abs = path.isAbsolute(destDir) ? path.resolve(destDir) : path.resolve(ws, destDir);
  if (!isInside(ws, abs)) {
    throw new PhoneBridgeError("invalid_dest", `destDir must stay inside the workspace (${ws}): ${destDir}`);
  }
  return abs;
}

/**
 * Extract a zip produced by the phone into destDir inside the workspace.
 * Rejects entry names that would escape destDir.
 */
export async function extractZipToWorkspace(
  zipBuf: Buffer,
  workspace: string,
  destDir?: string,
): Promise<{ destDir: string; files: { name: string; localPath: string; size: number; sha256: string }[] }> {
  const dir = resolveWorkspaceDir(workspace, destDir);
  const entries = extractZipEntries(zipBuf);
  const files: { name: string; localPath: string; size: number; sha256: string }[] = [];
  for (const entry of entries) {
    const cleanName = entry.name.replace(/\\/g, "/");
    if (cleanName.endsWith("/")) continue; // directory entry
    if (cleanName.startsWith("/") || cleanName.includes(":")) {
      throw new PhoneBridgeError("bad_zip", `unsafe zip entry name: ${entry.name}`);
    }
    const segs = cleanName.split("/");
    if (segs.some((s) => s === "" || s === "." || s === "..")) {
      throw new PhoneBridgeError("bad_zip", `unsafe zip entry name: ${entry.name}`);
    }
    const target = path.join(dir, ...segs.map(safeLocalSegment));
    if (!isInside(dir, target)) {
      throw new PhoneBridgeError("bad_zip", `zip entry escapes the destination: ${entry.name}`);
    }
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, entry.data);
    files.push({
      name: cleanName,
      localPath: target,
      size: entry.data.length,
      sha256: createHash("sha256").update(entry.data).digest("hex"),
    });
  }
  return { destDir: dir, files };
}
