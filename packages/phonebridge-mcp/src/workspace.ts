import { createHash, randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { PhoneBridgeClient, PhoneBridgeError } from "./link/link.js";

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
}

export async function fetchToWorkspace(
  link: PhoneBridgeClient,
  virtualPath: string,
  opts: { workspace: string; deviceId: string; dest?: string; maxBytes: number },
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
  return { localPath: target, size, sha256: hash.digest("hex"), source: stat.path };
}
