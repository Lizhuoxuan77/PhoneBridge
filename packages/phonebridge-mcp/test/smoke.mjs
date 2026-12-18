// End-to-end smoke test: real MCP stdio client -> phonebridge-mcp -> mock phone.
// Run after `npm run build`:  node test/smoke.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AgentSessionManager, diffScreenSnapshots } from "../dist/agent-session.js";
import { runAgentFlow } from "../dist/agent-flow.js";
import WebSocket from "ws";
import {
  CastFrameReader,
  H264Converter,
  CAST_FLAG_CODEC_CONFIG,
  CAST_FLAG_KEY_FRAME,
  encodeCastFrame,
} from "../dist/cast-protocol.js";

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "smoke-token-" + randomBytes(4).toString("hex");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

let checks = 0;
function pass(label) {
  checks++;
  console.log(`  ok  ${label}`);
}

function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket("udp4");
    s.on("error", reject);
    s.bind(0, () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

function startMockPhone(rootDir, discoveryPort, opts = {}) {
  const args = [
    path.join(PKG_DIR, "dist", "mock-phone.js"),
    "--root", rootDir,
    "--port", "0",
    "--token", TOKEN,
    "--name", opts.name ?? "Smoke Phone",
    "--discovery-port", String(discoveryPort),
  ];
  if (opts.pairMode) args.push("--pair-mode", opts.pairMode);
  if (opts.noDiscovery) args.push("--no-discovery");
  if (opts.writes) args.push("--writes", opts.writes);
  if (opts.writable) args.push("--writable");
  if (opts.writeMode) args.push("--write-mode", opts.writeMode);
  if (opts.readMode) args.push("--read-mode", opts.readMode);
  if (opts.securityRules) args.push("--security-rules", JSON.stringify(opts.securityRules));
  if (opts.index) args.push("--index", opts.index);
  if (opts.ttlMinutes) args.push("--ttl-minutes", String(opts.ttlMinutes));
  if (opts.screen) args.push("--screen", opts.screen);
  if (opts.control) args.push("--control", opts.control);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => reject(new Error(`mock-phone did not start in time\nstdout:\n${out}\nstderr:\n${err}`)), 15_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => (err += d));
    child.stdout.on("data", (d) => {
      out += d;
      const m = /MOCK_PHONE_URL=(\S+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve({ child, url: m[1], getLogs: () => ({ out, err }) });
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`mock-phone exited early (${code})\nstdout:\n${out}\nstderr:\n${err}`));
    });
  });
}

async function waitFor(fn, timeoutMs = 10_000, label = "condition") {
  const start = Date.now();
  for (;;) {
    try {
      if (await fn()) return;
    } catch {
      // retry
    }
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function main() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), "phonebridge-smoke-"));
  const phoneRoot = path.join(tmpBase, "phone");
  const workspace = path.join(tmpBase, "workspace");
  const imgBytes = randomBytes(64 * 1024);
  const pdfBytes = randomBytes(120_000);
  const binBytes = randomBytes(300_000);
  const notesText = "hello 世界 from the phone\nsecond line\n";
  const bigText = "A".repeat(1_200_000);

  await fsp.mkdir(path.join(phoneRoot, "DCIM", "Camera"), { recursive: true });
  await fsp.mkdir(path.join(phoneRoot, "Download", "archive"), { recursive: true });
  await fsp.mkdir(path.join(phoneRoot, "Download", "Empty"), { recursive: true });
  await fsp.mkdir(path.join(phoneRoot, "Documents", "Big"), { recursive: true });
  await fsp.writeFile(path.join(phoneRoot, "DCIM", "Camera", "IMG_0001.jpg"), imgBytes);
  await fsp.writeFile(path.join(phoneRoot, "DCIM", "Camera", "notes.txt"), notesText);
  await fsp.writeFile(path.join(phoneRoot, "Download", "report.pdf"), pdfBytes);
  await fsp.writeFile(path.join(phoneRoot, "Download", "archive", "data.bin"), binBytes);
  await fsp.writeFile(path.join(phoneRoot, "Documents", "todo.md"), "- fetch works\n");
  await fsp.writeFile(path.join(phoneRoot, "Documents", "Big", "big.txt"), bigText);

  let mock = null;
  let client = null;
  let bareClient = null;
  let transport = null;
  let bareTransport = null;
  let discClient = null;
  let discTransport = null;
  let bleClient = null;
  let bleTransport = null;
  let p2pClient = null;
  let p2pTransport = null;
  let directP2pClient = null;
  let directP2pTransport = null;

  try {
    const discoveryPort = await freeUdpPort();
    mock = await startMockPhone(phoneRoot, discoveryPort);
    console.log(`mock phone up at ${mock.url} (discovery UDP ${discoveryPort})`);

    // --- raw protocol checks -------------------------------------------------
    const noAuth = await fetch(`${mock.url}/v1/info`);
    assert.equal(noAuth.status, 401);
    assert.equal((await noAuth.json()).error.code, "unauthorized");
    pass("unauthenticated request -> 401 unauthorized");

    const controlTap = await fetch(`${mock.url}/v1/control`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "tap", x: 120, y: 340 }),
    });
    assert.equal(controlTap.status, 200);
    assert.equal((await controlTap.json()).action, "tap");
    const controlBad = await fetch(`${mock.url}/v1/control`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "tap", x: -1, y: 340 }),
    });
    assert.equal(controlBad.status, 400);
    assert.equal((await controlBad.json()).error.code, "bad_request");
    pass("raw /v1/control accepts tap and rejects invalid coordinates");

    const unitSps = Buffer.from("6742c01fda02802dc808080a02", "hex");
    const unitPps = Buffer.from("68ce06e2", "hex");
    const unitIdr = Buffer.from("6588840010", "hex");
    const startCode = Buffer.from([0, 0, 0, 1]);
    const unitConfig = encodeCastFrame({ flags: CAST_FLAG_CODEC_CONFIG | CAST_FLAG_KEY_FRAME, width: 720, height: 1280, ptsUs: 0n, sequence: 0, payload: Buffer.concat([startCode, unitSps, startCode, unitPps]) });
    const unitFrame = encodeCastFrame({ flags: CAST_FLAG_KEY_FRAME, width: 720, height: 1280, ptsUs: 66666n, sequence: 1, payload: Buffer.concat([startCode, unitIdr]) });
    const unitBytes = Buffer.concat([unitConfig, unitFrame]);
    const unitReader = new CastFrameReader();
    const unitParsed = [...unitReader.push(unitBytes.subarray(0, 11)), ...unitReader.push(unitBytes.subarray(11))];
    assert.equal(unitParsed.length, 2);
    const unitConverter = new H264Converter();
    const unitConfigOut = unitConverter.convert(unitParsed[0]);
    const unitFrameOut = unitConverter.convert(unitParsed[1]);
    assert.ok(unitConfigOut.config.codec.startsWith("avc1."));
    assert.equal(unitConfigOut.config.description[0], 1);
    assert.equal(unitFrameOut.data.readUInt32BE(0), unitIdr.length);
    assert.deepEqual(unitFrameOut.data.subarray(4), unitIdr);
    pass("PBV1 H.264 framing: fragmented input + Annex B to AVCC/SPS-PPS conversion");

    const writeAttempt = await fetch(`${mock.url}/v1/fs/content?path=/docs/todo.md`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: Buffer.from("nope"),
    });
    assert.equal(writeAttempt.status, 403);
    assert.equal((await writeAttempt.json()).error.code, "not_writable");
    pass("write attempt on read-only root -> 403 not_writable");

    const rangeRes = await fetch(`${mock.url}/v1/fs/content?path=/downloads/report.pdf`, {
      headers: { Authorization: `Bearer ${TOKEN}`, Range: "bytes=100-199" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), `bytes 100-199/${pdfBytes.length}`);
    assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), pdfBytes.subarray(100, 200));
    pass("Range request -> 206 with exact bytes");

    // --- MCP client over stdio ----------------------------------------------
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PKG_DIR, "dist", "index.js")],
      cwd: PKG_DIR,
      stderr: "pipe",
      env: {
        ...process.env,
        PHONEBRIDGE_URL: mock.url,
        PHONEBRIDGE_TOKEN: TOKEN,
        PHONEBRIDGE_WORKSPACE: workspace,
      },
    });
    let serverLog = "";
    transport.stderr?.on("data", (d) => (serverLog += d));
    client = new Client({ name: "phonebridge-smoke", version: "0.1.0" });
    await client.connect(transport);

    const call = async (name, args = {}) => {
      const res = await client.callTool({ name, arguments: args });
      const text = res.content?.[0]?.text ?? "";
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
      return { res, payload, text, isError: res.isError === true };
    };

    const tools = await client.listTools();
    const toolNames = tools.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "phonebridge_audit",
      "phonebridge_automate",
      "phonebridge_cast_start",
      "phonebridge_cast_status",
      "phonebridge_cast_stop",
      "phonebridge_control",
      "phonebridge_control_batch",
      "phonebridge_delete",
      "phonebridge_fetch",
      "phonebridge_fetch_many",
      "phonebridge_inbox",
      "phonebridge_list_dir",
      "phonebridge_mkdir",
      "phonebridge_move",
      "phonebridge_pair",
      "phonebridge_push",
      "phonebridge_read_text",
      "phonebridge_recent",
      "phonebridge_screen",
      "phonebridge_screen_session",
      "phonebridge_search",
      "phonebridge_stat",
      "phonebridge_status",
      "phonebridge_thumbnail",
      "phonebridge_tree",
    ]);
    pass(`tools/list exposes ${toolNames.length} phonebridge_* tools`);

    // phonebridge_status
    let r = await call("phonebridge_status");
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.connected, true);
    assert.equal(r.payload.device.name, "Smoke Phone");
    assert.equal(r.payload.roots.length, 4);
    assert.equal(r.payload.workspace, path.resolve(workspace));
    assert.equal(r.text.includes(TOKEN), false, "token must never leak into tool output");
    const deviceId = r.payload.device.id;
    pass("phonebridge_status: connected, roots, workspace, no token in output");

    // phonebridge_status with details: capabilities + per-root status/counts
    r = await call("phonebridge_status", { details: true });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.capabilities.pairing, "ecdh-p256-sas-v1");
    assert.equal(r.payload.capabilities.recent, true);
    assert.equal(r.payload.capabilities.screen, true);
    assert.equal(r.payload.capabilities.control, true);
    const cameraRoot = r.payload.roots.find((x) => x.path === "/camera");
    assert.equal(cameraRoot.status, "ok");
    assert.equal(cameraRoot.entryCount, 2);
    assert.equal(cameraRoot.totalBytes, imgBytes.length + Buffer.byteLength(notesText));
    assert.equal(r.payload.paired, false);
    pass("phonebridge_status details: capabilities + root status/entryCount/totalBytes");

    // phonebridge_list_dir: virtual root
    r = await call("phonebridge_list_dir", { path: "/" });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(
      r.payload.entries.map((e) => e.name),
      ["camera", "downloads", "docs", "inbox"],
    );
    assert.equal(r.payload.nextOffset, null);
    pass("phonebridge_list_dir('/') -> 4 roots (incl. inbox)");

    // phonebridge_list_dir: real directory
    r = await call("phonebridge_list_dir", { path: "/camera" });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(
      r.payload.entries.map((e) => e.name),
      ["IMG_0001.jpg", "notes.txt"],
    );
    const imgEntry = r.payload.entries[0];
    assert.equal(imgEntry.kind, "file");
    assert.equal(imgEntry.size, imgBytes.length);
    assert.equal(imgEntry.mime, "image/jpeg");
    assert.equal(imgEntry.path, "/camera/IMG_0001.jpg");
    pass("phonebridge_list_dir('/camera') -> entries with size/mime/path");

    // pagination
    r = await call("phonebridge_list_dir", { path: "/", limit: 1 });
    assert.equal(r.payload.entries.length, 1);
    assert.equal(r.payload.entries[0].name, "camera");
    assert.equal(r.payload.nextOffset, 1);
    r = await call("phonebridge_list_dir", { path: "/", offset: 1, limit: 1 });
    assert.equal(r.payload.entries[0].name, "downloads");
    assert.equal(r.payload.nextOffset, 2);
    r = await call("phonebridge_list_dir", { path: "/", offset: 4, limit: 5 });
    assert.deepEqual(r.payload.entries, []);
    assert.equal(r.payload.nextOffset, null);
    pass("phonebridge_list_dir pagination (limit/offset/nextOffset)");

    // empty directory
    r = await call("phonebridge_list_dir", { path: "/downloads/Empty" });
    assert.deepEqual(r.payload.entries, []);
    assert.equal(r.payload.nextOffset, null);
    pass("phonebridge_list_dir on empty directory");

    // phonebridge_stat
    r = await call("phonebridge_stat", { path: "/camera/notes.txt" });
    assert.equal(r.payload.kind, "file");
    assert.equal(r.payload.size, Buffer.byteLength(notesText));
    assert.equal(r.payload.mime, "text/plain");
    r = await call("phonebridge_stat", { path: "/camera" });
    assert.equal(r.payload.kind, "dir");
    r = await call("phonebridge_stat", { path: "/docs" });
    assert.equal(r.payload.kind, "dir");
    pass("phonebridge_stat file and roots");

    // phonebridge_search
    r = await call("phonebridge_search", { query: "img" });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(
      r.payload.matches.map((m) => m.path),
      ["/camera/IMG_0001.jpg"],
    );
    assert.equal(r.payload.truncated, false);
    r = await call("phonebridge_search", { query: "todo" });
    assert.deepEqual(
      r.payload.matches.map((m) => m.path),
      ["/docs/todo.md"],
    );
    r = await call("phonebridge_search", { query: "big", kind: "dir" });
    assert.deepEqual(
      r.payload.matches.map((m) => m.path),
      ["/docs/Big"],
    );
    r = await call("phonebridge_search", { query: "data.bin", root: "/downloads/archive" });
    assert.deepEqual(
      r.payload.matches.map((m) => m.path),
      ["/downloads/archive/data.bin"],
    );
    pass("phonebridge_search across roots, root filter, kind filter");

    // search filters: ext/category, size range, sort
    r = await call("phonebridge_search", { query: "img", ext: "image" });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.payload.matches.map((m) => m.path), ["/camera/IMG_0001.jpg"]);
    assert.equal(typeof r.payload.total, "number");
    r = await call("phonebridge_search", { query: "p", kind: "file", minSize: 100_000, maxSize: 200_000 });
    assert.deepEqual(r.payload.matches.map((m) => m.path), ["/downloads/report.pdf"]);
    r = await call("phonebridge_search", { query: "img", ext: "pdf" });
    assert.deepEqual(r.payload.matches, []);
    r = await call("phonebridge_search", { query: "i", kind: "file", since: 0, until: 1 });
    assert.deepEqual(r.payload.matches, []);
    r = await call("phonebridge_search", { query: "txt", kind: "file", sort: "size", limit: 1 });
    assert.equal(r.payload.matches.length, 1);
    assert.equal(r.payload.matches[0].name, "big.txt");
    assert.equal(r.payload.truncated, true);
    pass("phonebridge_search filters: ext/category, size range, time range, sort, total");

    // phonebridge_recent
    r = await call("phonebridge_recent", {});
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.matches.length >= 5, true);
    const mtimes = r.payload.matches.map((m) => m.mtimeMs ?? 0);
    assert.deepEqual(mtimes, [...mtimes].sort((a, b) => b - a));
    r = await call("phonebridge_recent", { ext: "image" });
    assert.deepEqual(r.payload.matches.map((m) => m.path), ["/camera/IMG_0001.jpg"]);
    r = await call("phonebridge_recent", { root: "/docs", kind: "file", limit: 1 });
    assert.equal(r.payload.matches.length, 1);
    assert.equal(r.payload.matches[0].path.startsWith("/docs/"), true);
    pass("phonebridge_recent: mtime desc, ext filter, root filter, limit");

    // phonebridge_tree
    r = await call("phonebridge_tree", { path: "/", depth: 2, limitPerDir: 10 });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(
      r.payload.tree.children.map((c) => c.name),
      ["camera", "downloads", "docs", "inbox"],
    );
    const docsNode = r.payload.tree.children.find((c) => c.name === "docs");
    assert.equal(docsNode.kind, "dir");
    assert.deepEqual(docsNode.children.map((c) => c.name), ["Big", "todo.md"]);
    assert.equal(docsNode.truncated, false);
    assert.equal(r.payload.dirsVisited >= 2, true);
    pass("phonebridge_tree: recursive overview, depth, counts");

    // phonebridge_thumbnail
    r = await call("phonebridge_thumbnail", { path: "/camera/IMG_0001.jpg" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.res.content[0].type, "image");
    assert.equal(r.res.content[0].mimeType, "image/jpeg");
    assert.deepEqual(Buffer.from(r.res.content[0].data, "base64"), imgBytes);
    const thumbMeta = JSON.parse(r.res.content[1].text);
    assert.equal(thumbMeta.bytes, imgBytes.length);
    r = await call("phonebridge_thumbnail", { path: "/camera/notes.txt" });
    assert.equal(r.res.isError, true);
    assert.equal(JSON.parse(r.res.content[0].text).error.code, "not_image");
    pass("phonebridge_thumbnail: image content block for image, not_image for text");

    // phonebridge_screen: screenshot image block + accessibility UI tree
    r = await call("phonebridge_screen");
    assert.equal(r.isError, false, r.text);
    assert.equal(r.res.content.length, 2);
    assert.equal(r.res.content[0].type, "image");
    assert.equal(r.res.content[0].mimeType, "image/png");
    const shotPng = Buffer.from(r.res.content[0].data, "base64");
    assert.equal(shotPng.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    const screenMeta = JSON.parse(r.res.content[1].text);
    assert.equal(screenMeta.packageName, "com.example.notes");
    assert.equal(screenMeta.title, "备忘录");
    assert.equal(screenMeta.width, 1080);
    assert.equal(screenMeta.height, 2400);
    assert.equal(screenMeta.screenshot.mime, "image/png");
    assert.equal(screenMeta.screenshot.bytes, shotPng.length);
    assert.equal(screenMeta.screenshot.data, undefined);
    assert.equal(screenMeta.nodes.some((n) => n.text === "会议纪要"), true);
    assert.equal(screenMeta.nodes.some((n) => n.desc === "返回" && n.clickable === true), true);
    assert.equal(screenMeta.nodeCount, 23);
    assert.equal(screenMeta.nodesTruncated, false);
    assert.equal(r.text.includes(shotPng.toString("base64").slice(0, 64)), false, "screenshot base64 must not be duplicated in the text block");
    pass("phonebridge_screen: returns screenshot image block + accessibility snapshot (app/nodes/bounds)");

    r = await call("phonebridge_screen", { includeImage: false, maxNodes: 5 });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.res.content.length, 1);
    assert.equal(r.res.content[0].type, "text");
    assert.equal(r.payload.screenshot, null);
    assert.equal(r.payload.nodes.length, 5);
    assert.equal(r.payload.nodeCount, 23);
    assert.equal(r.payload.nodesTruncated, true);
    pass("phonebridge_screen includeImage=false maxNodes=5: tree only, truncated flag");

    r = await call("phonebridge_screen", { includeImage: true, maxEdge: 320 });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.res.content[0].type, "image");
    const smallShot = JSON.parse(r.res.content[1].text);
    assert.equal(Math.max(smallShot.screenshot.width, smallShot.screenshot.height), 320);
    pass("phonebridge_screen maxEdge=320: screenshot downscaled");

    // Real H.264 cast: MCP -> phone long stream -> local viewer/WebSocket (no screenshots).
    r = await call("phonebridge_cast_start", { maxWidth: 640, fps: 20, control: true });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.state, "live");
    assert.equal(r.payload.transport, "h264-webcodecs");
    assert.equal(r.payload.audio, false);
    assert.equal(r.payload.width, 640);
    assert.ok(r.payload.frames >= 1);
    assert.equal(r.res.structuredContent.viewerUrl, r.payload.viewerUrl);
    const castId = r.payload.sessionId;
    const castViewerUrl = new URL(r.payload.viewerUrl);
    const viewerPage = await fetch(castViewerUrl);
    assert.equal(viewerPage.status, 200);
    assert.ok((await viewerPage.text()).includes("VideoDecoder"));
    const badViewerState = await fetch(`${castViewerUrl.origin}/cast/${castId}/api/state?key=wrong`);
    assert.equal(badViewerState.status, 404);
    const viewerState = await fetch(`${castViewerUrl.origin}/cast/${castId}/api/state${castViewerUrl.search}`);
    assert.equal(viewerState.status, 200);
    assert.equal((await viewerState.json()).state, "live");
    await waitFor(async () => {
      const current = await call("phonebridge_cast_status", { sessionId: castId });
      return current.payload.frames >= 3;
    }, 5000, "H.264 cast frames");
    const wsUrl = new URL(castViewerUrl);
    wsUrl.protocol = "ws:";
    wsUrl.pathname = `/cast/${castId}/ws`;
    const mediaSocket = new WebSocket(wsUrl);
    const mediaMessages = [];
    mediaSocket.on("message", (data, isBinary) => mediaMessages.push({ data, isBinary }));
    await waitFor(() => mediaMessages.some((m) => !m.isBinary && JSON.parse(String(m.data)).type === "config") &&
      mediaMessages.some((m) => m.isBinary), 5000, "viewer WebSocket config and media");
    const configMessage = mediaMessages.map((m) => !m.isBinary ? JSON.parse(String(m.data)) : null).find((m) => m?.type === "config");
    assert.ok(configMessage.codec.startsWith("avc1."));
    assert.ok(Buffer.from(configMessage.description, "base64").length > 10);
    const beforeViewerTap = await call("phonebridge_screen", { includeImage: false });
    mediaSocket.send(JSON.stringify({ action: "tap", x: 0.1, y: 0.2 }));
    await waitFor(async () => {
      const snapshot = await call("phonebridge_screen", { includeImage: false });
      return snapshot.payload.uiEvents.count > beforeViewerTap.payload.uiEvents.count;
    }, 5000, "viewer normalized tap");
    mediaSocket.close();
    r = await call("phonebridge_cast_start");
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "cast_busy");
    r = await call("phonebridge_cast_stop", { sessionId: castId });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.state, "stopped");
    assert.ok(r.payload.stoppedAtMs > 0);
    r = await call("phonebridge_cast_start", { maxWidth: 320, fps: 5 });
    assert.equal(r.isError, false, `explicit DELETE must release the phone session: ${r.text}`);
    r = await call("phonebridge_cast_stop", { sessionId: r.payload.sessionId });
    assert.equal(r.isError, false, r.text);
    pass("phonebridge_cast: live H.264 + right-pane viewer + WebSocket media/control + busy/stop/restart");

    r = await call("phonebridge_control", { action: "tap", x: 120, y: 340 });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, true);
    assert.equal(r.payload.action, "tap");
    assert.equal(typeof r.payload.performedAtMs, "number");
    r = await call("phonebridge_control", { action: "swipe", x: 540, y: 1800, x2: 540, y2: 600, durationMs: 300 });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.action, "swipe");
    r = await call("phonebridge_control", { action: "key", key: "back" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.action, "key");
    r = await call("phonebridge_control", { action: "set_text", text: "来自 MCP" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.action, "set_text");
    r = await call("phonebridge_control", { action: "tap", x: 120 });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "bad_request");
    pass("phonebridge_control: MCP tap/swipe/key/set_text + conditional parameter validation");

    r = await call("phonebridge_control", { action: "tap", x: 120, y: 340, returnScreen: true });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, true);
    assert.equal(r.payload.screen.screenshot.mime, "image/png");
    assert.equal(r.payload.screen.screenshot.data, undefined);
    assert.equal(r.res.content.length, 2);
    assert.equal(r.res.content[0].type, "text");
    assert.equal(r.res.content[1].type, "image");
    pass("phonebridge_control returnScreen=true: action + result screenshot in one MCP call");

    r = await call("phonebridge_control_batch", {
      actions: [
        { action: "tap", x: 120, y: 340 },
        { action: "key", key: "back", settleMs: 40 },
        { action: "swipe", x: 540, y: 1800, x2: 540, y2: 600, durationMs: 300 },
      ],
      returnScreen: "final",
      screenOptions: { maxEdge: 320, maxNodes: 5, clickableOnly: true, includeWindows: false, nodes: "all" },
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, true);
    assert.equal(r.payload.executed, 3);
    assert.equal(r.payload.results.map((v) => v.status).join(","), "executed,executed,executed");
    assert.equal(r.payload.results[1].settleMs, 40);
    assert.ok(r.payload.results[1].settledAtMs - r.payload.results[1].performedAtMs >= 30, "settleMs must delay the following action/screenshot");
    assert.equal(r.payload.finalScreen.screenshot.mime, "image/png");
    assert.equal(r.payload.finalScreen.screenshot.width, 144);
    assert.equal(r.payload.finalScreen.screenshot.height, 320);
    assert.equal(r.payload.finalScreen.windows.length, 0);
    assert.ok(r.payload.finalScreen.nodes.every((v) => v.clickable || v.longClickable || v.editable || v.scrollable));
    assert.equal(r.payload.finalScreen.projection.clickableOnly, true);
    assert.equal(r.res.content.filter((v) => v.type === "image").length, 1);
    pass("phonebridge_control_batch: three actions + settleMs timing + one final screenshot in one MCP call");

    r = await call("phonebridge_automate", {
      steps: [
        { action: "assert", packageName: "com.example.notes", target: { viewId: "com.example.notes:id/search", editable: true } },
        { action: "set_text", target: { viewId: "com.example.notes:id/search" }, text: "自动化" },
        { action: "tap", target: { desc: "更多选项" }, waitFor: { target: { viewId: "com.example.notes:id/tab_all", selected: true } } },
        { action: "wait_for", activitySuffix: ".MainActivity", stable: true },
      ],
      returnScreen: "never",
      returnSnapshot: "compact",
      screenOptions: { clickableOnly: true, includeWindows: false, nodes: "all" },
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, true, r.text);
    assert.equal(r.payload.completed, 4);
    assert.equal(r.payload.executed, 2);
    assert.equal(r.payload.final.packageName, "com.example.notes");
    assert.ok(r.payload.screen.nodes.length > 0 && r.payload.screen.nodes.length <= 30);
    assert.ok(r.payload.screen.nodes.every((v) => v.clickable || v.longClickable || v.editable || v.scrollable));
    assert.equal(r.payload.screen.projection.clickableOnly, true);
    assert.equal(r.payload.screen.windows, undefined);
    assert.equal(r.res.content.filter((v) => v.type === "image").length, 0);
    pass("phonebridge_automate: semantic assert/set_text/tap + post-action wait + stable condition + compact tree");

    r = await call("phonebridge_automate", {
      steps: [{ action: "tap", target: { viewId: "com.example.notes:id/item_title" } }],
      returnScreen: "on_error",
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, false);
    assert.equal(r.payload.error.code, "ambiguous_target");
    assert.equal(r.payload.failedStep.index, 0);
    assert.equal(r.payload.screen.nodes.length <= 30, true);
    assert.equal(r.res.content.filter((v) => v.type === "image").length, 1);
    pass("phonebridge_automate: ambiguous target stops safely + failure compact tree + one error screenshot");

    r = await call("phonebridge_automate", {
      steps: [{ action: "wait_for", packageName: "com.example.missing", timeoutMs: 150 }],
      pollMs: 50,
      returnScreen: "never",
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, false);
    assert.equal(r.payload.error.code, "wait_timeout");
    assert.equal(r.payload.executed, 0);
    pass("phonebridge_automate: condition timeout returns failedStep without a control action");

    r = await call("phonebridge_automate", {
      steps: [{ action: "tap", x: 120, y: 340 }],
      returnSnapshot: "compact",
      pollMs: 50,
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, true, r.text);
    assert.equal(r.payload.finalSettle.budgetMs, 800);
    assert.equal(r.payload.finalSettle.quiet, true);
    assert.equal(typeof r.payload.finalSettle.changed, "boolean");
    assert.ok(r.payload.finalSettle.samples >= 2, "final settle must sample until two identical trees");
    assert.ok(r.payload.finalSettle.waitedMs >= 50, "final settle must wait at least the initial poll interval");
    assert.equal(r.payload.screen.packageName, "com.example.notes");
    pass("phonebridge_automate: final screenshot/snapshot after control without waitFor waits for a quiet tree");

    await call("phonebridge_automate", { steps: [{ action: "tap", x: 120, y: 120 }], returnScreen: "never" });
    r = await call("phonebridge_automate", {
      steps: [{ action: "tap", x: 120, y: 120 }],
      returnSnapshot: "compact",
      pollMs: 50,
      finalSettleMs: 200,
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, true, r.text);
    assert.equal(r.payload.finalSettle.changed, false, "a tap that leaves the tree untouched is not a visible change");
    assert.equal(r.payload.finalSettle.quiet, true);
    assert.ok(r.payload.finalSettle.samples >= 2);
    assert.ok(r.payload.finalSettle.waitedMs < 200, "idle screen must exit before the settle budget expires");
    assert.equal(r.payload.finalSettle.uiEventsSinceAction, 0);
    assert.equal(r.payload.finalSettle.noUiEventsSinceAction, true);
    pass("phonebridge_automate: final quiet-wait exits early on an unchanged tree with no UI events");

    await call("phonebridge_automate", { steps: [{ action: "tap", x: 120, y: 120 }], returnScreen: "never" });
    r = await call("phonebridge_automate", {
      steps: [{ action: "tap", x: 120, y: 340 }],
      returnSnapshot: "compact",
      pollMs: 50,
      finalSettleMs: 400,
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, true, r.text);
    assert.equal(r.payload.finalSettle.changed, true);
    assert.ok(r.payload.finalSettle.uiEventsSinceAction >= 1, JSON.stringify(r.payload.finalSettle));
    assert.equal(r.payload.finalSettle.noUiEventsSinceAction, undefined);
    pass("phonebridge_automate: finalSettle reports accessibility uiEventsSinceAction for a reacting tap");

    r = await call("phonebridge_automate", {
      steps: [{ action: "tap", x: 120, y: 340 }],
      returnSnapshot: "compact",
      finalSettleMs: 0,
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, true, r.text);
    assert.equal(r.payload.finalSettle, undefined);
    assert.equal(r.payload.screen.packageName, "com.example.notes");
    pass("phonebridge_automate: finalSettleMs=0 disables the quiet wait");

    r = await call("phonebridge_automate", {
      steps: [{ action: "assert", target: { viewId: "com.example.notes:id/tab_all", selected: true } }],
      maxNodes: 5,
      returnScreen: "never",
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, true, r.text);
    assert.equal(r.payload.completed, 1);
    assert.equal(r.payload.final.nodesTruncated, false);
    pass("phonebridge_automate: assert sees a node beyond maxNodes after auto-expanding the truncated tree");

    r = await call("phonebridge_automate", {
      steps: [{ action: "tap", target: { viewId: "com.example.notes:id/nav_me" } }],
      maxNodes: 5,
      returnScreen: "never",
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, true, r.text);
    assert.equal(r.payload.executed, 1);
    assert.equal(r.payload.final.nodesTruncated, false);
    pass("phonebridge_automate: tap resolves a target beyond maxNodes after auto-expanding the truncated tree");

    r = await call("phonebridge_automate", {
      steps: [{ action: "tap", x: 120, y: 340 }, { action: "assert", target: { viewId: "com.example.notes:id/missing" } }],
      maxNodes: 5,
      returnScreen: "never",
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, false);
    assert.equal(r.payload.error.code, "assertion_failed");
    assert.ok(!r.payload.error.message.includes("truncated"), r.payload.error.message);
    assert.ok(r.payload.error.message.includes("foreground com.example.notes/com.example.notes.MainActivity"), r.payload.error.message);
    assert.equal(r.payload.final.nodesTruncated, false);
    pass("phonebridge_automate: auto-expanded assert failure reports foreground without a stale truncation hint");

    r = await call("phonebridge_automate", {
      steps: [{ action: "tap", target: { viewId: "com.example.notes:id/missing" } }],
      maxNodes: 5,
      returnScreen: "never",
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, false);
    assert.equal(r.payload.error.code, "target_not_found");
    assert.ok(!r.payload.error.message.includes("increase maxNodes"), r.payload.error.message);
    assert.equal(r.payload.final.nodesTruncated, false);
    pass("phonebridge_automate: auto-expanded target lookup declares target_not_found without truncation hint");

    r = await call("phonebridge_automate", {
      steps: [{ action: "wait_for", target: { viewId: "com.example.notes:id/tab_all" }, absent: true, timeoutMs: 150 }],
      pollMs: 50,
      returnScreen: "never",
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, false);
    assert.equal(r.payload.error.code, "wait_timeout");
    assert.ok(r.payload.error.message.includes('still match viewId="com.example.notes:id/tab_all"'), r.payload.error.message);
    assert.ok(r.payload.error.message.includes('"selected":true'), r.payload.error.message);
    assert.ok(r.payload.error.message.includes("no UI events during wait"), r.payload.error.message);
    pass("phonebridge_automate: wait_timeout lists near-matching nodes, current state and UI-event activity");

    // --- runAgentFlow assert: bounded settle window (an assert right after set_text must not race the tree refresh) ---
    {
      const makeChatTransport = ({ lagSamples = 0, exposeText = true } = {}) => {
        const state = { typed: null, lag: 0 };
        const calls = { screen: 0, control: 0 };
        const tree = (stale) => {
          const visible = state.typed !== null && exposeText && !stale;
          return {
            capturedAtMs: Date.now(),
            platform: "android",
            width: 1080,
            height: 2400,
            orientation: "portrait",
            packageName: "com.example.chat",
            activity: "com.example.chat.ChatActivity",
            title: "Chat",
            windows: [],
            nodeCount: 1,
            nodesTruncated: false,
            screenshot: null,
            nodes: [{
              id: 0,
              parent: null,
              depth: 0,
              viewId: "com.example.chat:id/compose",
              cls: "android.widget.EditText",
              pkg: "com.example.chat",
              bounds: [40, 1800, 900, 1900],
              editable: true,
              focused: true,
              clickable: true,
              ...(visible ? { text: state.typed } : { hint: "Text message" }),
            }],
          };
        };
        return {
          state,
          calls,
          transport: {
            screen: async (_device, options = {}) => {
              calls.screen++;
              const snapshot = state.typed !== null && state.lag > 0 ? (state.lag--, tree(true)) : tree(false);
              if (options.includeImage) {
                snapshot.screenshot = { mime: "image/jpeg", width: 320, height: 720, bytes: 3, data: "AAAA" };
              }
              return snapshot;
            },
            control: async (_device, cmd) => {
              calls.control++;
              if (cmd.action === "set_text") {
                state.typed = cmd.text;
                state.lag = lagSamples;
              }
              return { ok: true, action: cmd.action, performedAtMs: Date.now() };
            },
          },
        };
      };
      const flow = (steps, extra = {}) => ({
        steps,
        returnScreen: "never",
        returnSnapshot: "none",
        pollMs: 30,
        ...extra,
      });
      const typeThenAssert = [
        { action: "set_text", target: { viewId: "com.example.chat:id/compose", editable: true }, text: "阿斯加德卡号" },
        { action: "assert", target: { viewId: "com.example.chat:id/compose", text: "阿斯加德卡号" } },
      ];

      // 1) tree only exposes the typed text two samples after set_text: the assert polls and passes
      {
        const fake = makeChatTransport({ lagSamples: 2 });
        const res = await runAgentFlow(fake.transport, flow(typeThenAssert));
        assert.equal(res.ok, true, JSON.stringify(res.error));
        assert.equal(res.completed, 2);
        assert.equal(res.executed, 1);
        assert.equal(res.actions[0].verification.status, "verified");
        assert.equal(fake.calls.screen, 4, "target lookup + verification sample reused by assert + two fresh assert samples");
        pass("runAgentFlow: set_text verification reuses fresh trees and assert polls through lag");
      }

      // 2) editable node never exposes the typed text: request visual confirmation and attach one screenshot
      {
        const fake = makeChatTransport({ exposeText: false });
        const res = await runAgentFlow(fake.transport, flow(typeThenAssert));
        assert.equal(res.ok, false);
        assert.equal(res.error.code, "confirmation_required");
        assert.ok(res.error.message.includes('still match viewId="com.example.chat:id/compose"'), res.error.message);
        assert.ok(res.error.message.includes('"hint":"Text message"'), res.error.message);
        assert.ok(res.error.message.includes('"editable":true'), res.error.message);
        assert.ok(res.error.message.includes("use the attached screenshot"), res.error.message);
        assert.equal(res.confirmation.status, "required");
        assert.equal(res.confirmation.channel, "screenshot");
        assert.equal(res.confirmation.setTextStep, 0);
        assert.equal(res.actions[0].verification.status, "unverified");
        assert.equal(res.actions[0].verification.fallback, "screenshot");
        assert.equal(res.screen.screenshot.data, "AAAA", "visual fallback must reuse the same failure response");
        assert.ok(fake.calls.screen >= 3, "assert must poll more than once before failing");
        assert.ok(res.durationMs >= 250 && res.durationMs < 1500, `bounded window expected, got ${res.durationMs}ms`);
        assert.equal(res.executed, 1, "only set_text ran; the assert step requested confirmation");
        pass("runAgentFlow: unexposed text returns confirmation_required + verification state + attached screenshot");
      }

      // 3) timeoutMs bounds the assert window; non-editable failures carry no editable hint
      {
        const fake = makeChatTransport({ lagSamples: 5 });
        const res = await runAgentFlow(fake.transport, flow([
          { action: "set_text", target: { viewId: "com.example.chat:id/compose", editable: true }, text: "x" },
          { action: "assert", target: { viewId: "com.example.chat:id/compose", text: "x" }, timeoutMs: 45 },
        ]));
        assert.equal(res.ok, false);
        assert.equal(res.error.code, "confirmation_required");
        assert.ok(res.durationMs < 400, `timeoutMs=45 should bound the window, got ${res.durationMs}ms`);

        const fake2 = makeChatTransport();
        const res2 = await runAgentFlow(fake2.transport, flow([
          { action: "assert", target: { text: "does-not-exist" } },
        ]));
        assert.equal(res2.ok, false);
        assert.equal(res2.error.code, "assertion_failed");
        assert.ok(!res2.error.message.includes("editable text can lag ACTION_SET_TEXT"), res2.error.message);
        pass("runAgentFlow: assert timeoutMs bounds the poll window; editable hint only appears for editable targets");
      }

      // 4) target-only waits fail after idle progress stops, not after the full transition timeout
      {
        const fake = makeChatTransport();
        const startedAt = Date.now();
        const res = await runAgentFlow(fake.transport, flow([
          { action: "wait_for", target: { viewId: "com.example.chat:id/missing" }, timeoutMs: 5000, idleTimeoutMs: 120 },
        ], { pollMs: 20 }));
        assert.equal(res.ok, false);
        assert.equal(res.error.code, "wait_timeout");
        assert.ok(res.error.message.includes("no UI progress"), res.error.message);
        assert.ok(Date.now() - startedAt < 1000, "idle wait must not consume its 5000ms timeout");
        pass("runAgentFlow: target-only wait exits early when tree and accessibility events are idle");
      }

      // 5) verify:none skips the extra observation for latency-critical known fields
      {
        const fake = makeChatTransport();
        const res = await runAgentFlow(fake.transport, flow([
          { action: "set_text", target: { viewId: "com.example.chat:id/compose", editable: true }, text: "x", verify: "none" },
        ]));
        assert.equal(res.ok, true);
        assert.equal(res.actions, undefined);
        assert.equal(fake.calls.screen, 2, "target lookup + legacy final summary; no verification sample");
        pass("runAgentFlow: set_text verify=none avoids the verification tree sample");
      }
    }

    r = await call("phonebridge_screen", { includeImage: false, clickableOnly: true, includeWindows: false, nodes: "all" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.windows.length, 0);
    assert.ok(r.payload.nodes.length > 0);
    assert.ok(r.payload.nodes.every((v) => v.clickable || v.longClickable || v.editable || v.scrollable));
    r = await call("phonebridge_screen", { includeImage: false, nodes: "changed" });
    assert.equal(r.payload.nodes.length, 0, "unchanged direct snapshots should return no changed nodes");
    assert.deepEqual(r.payload.removedNodes, []);
    assert.equal(r.payload.projection.nodes, "changed");
    pass("screen projection: actionable-only/windows omission + changed nodes since previous returned snapshot");

    r = await call("phonebridge_control_batch", {
      actions: [
        {
          action: "tap", x: 120, y: 340,
          waitFor: { packageName: "com.example.notes", target: { viewId: "com.example.notes:id/title" }, stableFrames: 2, timeoutMs: 1000, pollMs: 25 },
        },
        {
          action: "key", key: "back",
          waitFor: { target: { viewId: "com.example.notes:id/not_present" }, absent: true, timeoutMs: 500 },
        },
      ],
      returnScreen: "never",
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.executed, 2);
    assert.equal(r.payload.results[0].waitFor.ok, true);
    assert.ok(r.payload.results[0].waitFor.durationMs >= 20);
    assert.equal(r.payload.results[1].waitFor.ok, true);
    r = await call("phonebridge_control_batch", {
      actions: [
        { action: "tap", x: 120, y: 340, waitFor: { packageName: "com.example.missing", timeoutMs: 80, pollMs: 25 } },
        { action: "tap", x: 120, y: 340 },
      ],
      returnScreen: "never",
      stopOnError: true,
    });
    assert.equal(r.payload.executed, 1);
    assert.equal(r.payload.failed, 1);
    assert.equal(r.payload.skipped, 1);
    assert.equal(r.payload.results[0].controlExecuted, true);
    assert.equal(r.payload.results[0].error.code, "wait_timeout");
    r = await call("phonebridge_control", {
      action: "tap", x: 120, y: 340,
      waitFor: { packageName: "com.example.missing", timeoutMs: 80, pollMs: 25 },
      returnScreen: false,
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.ok, false);
    assert.equal(r.payload.controlExecuted, true);
    assert.equal(r.payload.error.code, "wait_timeout");
    assert.ok(r.payload.error.message.includes("foreground is com.example.notes/com.example.notes.MainActivity"), r.payload.error.message);
    assert.ok(r.payload.error.message.includes("no UI events during wait"), r.payload.error.message);
    pass("control batch waitFor: presence/absence/stableFrames + timeout reports executed action, diagnostics and stops chain");

    const idleBatchStartedAt = Date.now();
    r = await call("phonebridge_control_batch", {
      actions: [{ action: "tap", x: 120, y: 340, waitFor: { target: { viewId: "com.example.notes:id/not_present" }, timeoutMs: 5000, idleTimeoutMs: 100, pollMs: 25 } }],
      returnScreen: "never",
      stopOnError: true,
    });
    assert.equal(r.payload.results[0].controlExecuted, true);
    assert.equal(r.payload.results[0].error.code, "wait_timeout");
    assert.ok(r.payload.results[0].error.message.includes("no UI progress"), r.payload.results[0].error.message);
    assert.ok(Date.now() - idleBatchStartedAt < 1000, "control_batch idle wait must not consume its 5000ms timeout");
    pass("control batch waitFor: target-only idle timeout exits early after the executed action");

    r = await call("phonebridge_screen_session", { action: "start", intervalMs: 100, includeImage: false, maxNodes: 5 });
    assert.equal(r.isError, false, r.text);
    const sessionId = r.payload.sessionId;
    const sessionRevision = r.payload.revision;
    assert.equal(sessionRevision, 1);
    assert.equal(r.payload.frameId, 1);
    assert.equal(r.payload.latestFrame.snapshot.nodes.length, 5);
    assert.equal(r.payload.latestFrame.snapshot.screenshot, null);
    assert.equal(r.payload.latestFrame.diff.added.length, 5);
    assert.equal(r.payload.history.length, 0);
    await waitFor(async () => {
      const current = await call("phonebridge_screen_session", { action: "status", sessionId, includeSnapshot: false });
      assert.equal(current.isError, false, current.text);
      assert.ok(current.payload.frameId >= 2);
      return true;
    }, 5000, "resident screen session frame 2");
    r = await call("phonebridge_screen_session", { action: "status", sessionId, includeSnapshot: false, historyLimit: 20 });
    assert.equal(r.payload.latestFrame.snapshot, null);
    assert.ok(r.payload.frameId >= 2);
    assert.equal(r.payload.latestFrame.diff.changed, false);
    assert.equal(r.payload.latestFrame.diff.added.length, 0);
    assert.equal(r.payload.stateId, 1, "unchanged polling samples must retain semantic stateId");
    assert.equal(r.payload.latestFrame.stateId, 1);
    assert.ok(r.payload.history.length >= 1);
    const beforeControlFrame = r.payload.frameId;
    r = await call("phonebridge_control_batch", {
      sessionId,
      planRevision: sessionRevision,
      basedOnState: 1,
      actions: [{ action: "tap", x: 120, y: 340 }],
      returnScreen: "never",
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.executed, 1, "unchanged frame samples must not stale basedOnState");
    r = await call("phonebridge_control_batch", {
      sessionId,
      planRevision: sessionRevision,
      actions: [{ action: "tap", x: 120, y: 340 }],
      returnScreen: "final",
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.executed, 1);
    r = await call("phonebridge_screen_session", { action: "status", sessionId, includeSnapshot: false });
    assert.ok(r.payload.frameId > beforeControlFrame, "result screenshot must advance the resident frame immediately");
    pass("phonebridge_screen_session: continuous frames + stable stateId + cached snapshot + no-op tree diff");

    r = await call("phonebridge_control_batch", {
      sessionId,
      planRevision: sessionRevision,
      contextHash: r.payload.contextHash,
      maxFrameAgeMs: 5000,
      actions: [{ action: "tap", x: 120, y: 340 }],
      returnScreen: "never",
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.executed, 1);
    r = await call("phonebridge_control_batch", {
      sessionId,
      planRevision: sessionRevision,
      contextHash: "wrong-context",
      actions: [{ action: "tap", x: 120, y: 340 }],
      returnScreen: "never",
    });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "context_changed");
    pass("screen guards: contextHash + maxFrameAge accept fresh matching state and reject changed context");

    r = await call("phonebridge_control_batch", {
      sessionId,
      planRevision: sessionRevision,
      basedOnFrame: 999999,
      actions: [{ action: "tap", x: 120, y: 340 }],
      returnScreen: "never",
    });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "stale_frame");
    r = await call("phonebridge_control_batch", {
      sessionId,
      planRevision: sessionRevision,
      actions: [
        { action: "tap", x: 1, y: 1, expiresAtMs: Date.now() - 1000 },
        { action: "tap", x: 120, y: 340 },
      ],
      returnScreen: "never",
      stopOnError: false,
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.executed, 0);
    assert.equal(r.payload.skipped, 2, "an expired prediction must stop later actions by default");
    assert.equal(r.payload.results[0].error.code, "action_expired");
    assert.equal(r.payload.results[1].error.code, "action_expired");
    r = await call("phonebridge_control_batch", {
      sessionId,
      planRevision: sessionRevision,
      actions: [
        { action: "tap", x: 1, y: 1, expiresAtMs: Date.now() - 1000 },
        { action: "tap", x: 120, y: 340 },
      ],
      returnScreen: "never",
      stopOnError: false,
      continueOnExpired: true,
    });
    assert.equal(r.payload.executed, 1);
    assert.equal(r.payload.skipped, 1);
    assert.equal(r.payload.results[1].status, "executed");
    pass("screen-gated control: stale frame rejected + expiry stops chain unless explicitly continued");

    r = await call("phonebridge_screen_session", { action: "cancel", sessionId });
    assert.equal(r.payload.revision, sessionRevision + 1);
    r = await call("phonebridge_control_batch", {
      sessionId,
      planRevision: sessionRevision,
      actions: [{ action: "tap", x: 120, y: 340 }],
      returnScreen: "never",
    });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "plan_stale");
    r = await call("phonebridge_screen_session", { action: "stop", sessionId });
    assert.equal(r.payload.running, false);
    pass("screen session cancel: revision invalidates old plan + stop ends session");

    const unitSnapshot = {
      capturedAtMs: 1,
      platform: "unit",
      width: 100,
      height: 100,
      orientation: "portrait",
      windows: [],
      nodes: [{ id: 1, parent: null, depth: 0, text: "old", bounds: [0, 0, 10, 10] }],
      nodeCount: 1,
      nodesTruncated: false,
      screenshot: null,
    };
    const changedSnapshot = {
      ...unitSnapshot,
      capturedAtMs: 2,
      nodes: [
        { id: 1, parent: null, depth: 0, text: "new", bounds: [0, 0, 10, 10] },
        { id: 2, parent: null, depth: 0, text: "added", bounds: [0, 10, 10, 20] },
      ],
      nodeCount: 2,
    };
    const unitDiff = diffScreenSnapshots(unitSnapshot, changedSnapshot, 1, 2);
    assert.equal(unitDiff.updated.length, 1);
    assert.equal(unitDiff.updated[0].before.text, "old");
    assert.equal(unitDiff.updated[0].after.text, "new");
    assert.equal(unitDiff.added.length, 1);
    pass("screen tree diff: updated text + added node are reported incrementally");

    const flowOld = {
      ...unitSnapshot,
      packageName: "unit.old",
      nodes: [{ id: 1, parent: null, depth: 0, viewId: "old_button", clickable: true, bounds: [0, 0, 100, 120] }],
    };
    const flowNew = {
      ...unitSnapshot,
      packageName: "unit.new",
      nodes: [{ id: 1, parent: null, depth: 0, viewId: "new_input", editable: true, focused: true, bounds: [0, 0, 100, 120] }],
    };
    const flowControls = [];
    let flowTapped = false;
    let flowReadsAfterTap = 0;
    const flowManager = new AgentSessionManager({
      screen: async () => {
        if (!flowTapped) return { ...flowOld, capturedAtMs: Date.now() };
        flowReadsAfterTap++;
        return { ...(flowReadsAfterTap === 1 ? flowOld : flowNew), capturedAtMs: Date.now() };
      },
      control: async (device, command) => {
        flowControls.push(command);
        if (command.action === "tap") flowTapped = true;
        return { ok: true, action: command.action, performedAtMs: Date.now() };
      },
    });
    const flowSession = await flowManager.start({ intervalMs: 10000, includeImage: false });
    const delayedFlow = await flowManager.executeFlow({
      steps: [
        { action: "tap", target: { viewId: "old_button" }, waitFor: { target: { viewId: "new_input", editable: true } }, timeoutMs: 1000 },
        { action: "set_text", target: { viewId: "new_input" }, text: "done" },
      ],
      pollMs: 20,
      returnScreen: "never",
      returnSnapshot: "none",
      sessionId: flowSession.sessionId,
      planRevision: flowSession.revision,
      basedOnState: flowSession.stateId,
    });
    assert.equal(delayedFlow.ok, true, JSON.stringify(delayedFlow));
    assert.equal(delayedFlow.final.packageName, "unit.new");
    assert.equal(delayedFlow.stateId, 2, "semantic UI changes must advance stateId");
    assert.equal(flowControls.length, 2);
    assert.deepEqual(flowControls.map((v) => [v.action, v.x, v.y, v.text]), [["tap", 50, 60, undefined], ["set_text", undefined, undefined, "done"]]);
    assert.ok(flowReadsAfterTap >= 2, "waitFor must ignore the first stale post-tap tree");
    flowManager.stop(flowSession.sessionId);
    pass("flow runner unit: fresh target coordinates + delayed UI condition + focused set_text + stateId transition");

    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    let markFirstStarted;
    const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
    let controlCalls = 0;
    const unitManager = new AgentSessionManager({
      screen: async () => ({ ...unitSnapshot, capturedAtMs: Date.now() }),
      control: async (device, command) => {
        assert.equal(command.basedOnState, undefined, "PC-only basedOnState must not enter the phone protocol");
        controlCalls++;
        if (controlCalls === 1) {
          markFirstStarted();
          await firstGate;
        }
        return { ok: true, action: "tap", performedAtMs: Date.now() };
      },
    });
    const unitSession = await unitManager.start({ intervalMs: 10000, includeImage: false });
    const unitBatchPromise = unitManager.executeBatch({
      sessionId: unitSession.sessionId,
      planRevision: unitSession.revision,
      actions: [{ action: "tap", x: 1, y: 1, basedOnState: unitSession.stateId }, { action: "tap", x: 2, y: 2 }],
      returnScreen: "never",
      stopOnError: true,
    });
    await firstStarted;
    unitManager.cancel(unitSession.sessionId);
    releaseFirst();
    const unitBatch = await unitBatchPromise;
    assert.equal(controlCalls, 1);
    assert.equal(unitBatch.executed, 1);
    assert.equal(unitBatch.cancelled, true);
    assert.equal(unitBatch.results[1].status, "skipped");
    assert.equal(unitBatch.results[1].error.code, "batch_cancelled");
    unitManager.stop(unitSession.sessionId);
    pass("in-flight batch cancel: current HTTP action finishes, remaining actions are cancelled");

    const guardManager = new AgentSessionManager({
      screen: async () => ({ ...unitSnapshot, packageName: "unit.guard", capturedAtMs: Date.now() }),
      control: async () => ({ ok: true, action: "tap", performedAtMs: Date.now() }),
    });
    const guardSession = await guardManager.start({ intervalMs: 10000, includeImage: false, adaptive: false });
    const guardResult = await guardManager.executeBatch({
      sessionId: guardSession.sessionId,
      planRevision: guardSession.revision,
      contextHash: guardSession.contextHash,
      maxFrameAgeMs: 1000,
      actions: [{ action: "tap", x: 1, y: 1 }],
      returnScreen: "never",
      stopOnError: true,
    });
    assert.equal(guardResult.executed, 1);
    await assert.rejects(() => guardManager.executeBatch({
      sessionId: guardSession.sessionId,
      planRevision: guardSession.revision,
      contextHash: "changed",
      actions: [{ action: "tap", x: 1, y: 1 }],
      returnScreen: "never",
      stopOnError: true,
    }), (err) => err.code === "context_changed");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(() => guardManager.executeBatch({
      sessionId: guardSession.sessionId,
      planRevision: guardSession.revision,
      maxFrameAgeMs: 1,
      actions: [{ action: "tap", x: 1, y: 1 }],
      returnScreen: "never",
      stopOnError: true,
    }), (err) => err.code === "stale_frame");
    guardManager.stop(guardSession.sessionId);
    pass("frame guard unit: matching context/fresh frame accepted + changed context and old frame rejected");

    let settleControlStarted;
    const settleStarted = new Promise((resolve) => { settleControlStarted = resolve; });
    let waitFlowReads = 0;
    let markWaitFlowReading;
    const waitFlowReading = new Promise((resolve) => { markWaitFlowReading = resolve; });
    const waitManager = new AgentSessionManager({
      screen: async () => {
        waitFlowReads++;
        if (waitFlowReads >= 2) markWaitFlowReading();
        return { ...unitSnapshot, packageName: "unit.wait", capturedAtMs: Date.now() };
      },
      control: async () => {
        settleControlStarted();
        return { ok: true, action: "tap", performedAtMs: Date.now() };
      },
    });
    const waitSession = await waitManager.start({ intervalMs: 10000, includeImage: false, adaptive: false });
    const settlingBatchPromise = waitManager.executeBatch({
      sessionId: waitSession.sessionId,
      planRevision: waitSession.revision,
      actions: [{ action: "tap", x: 1, y: 1, settleMs: 10000 }],
      returnScreen: "never",
      stopOnError: true,
    });
    await settleStarted;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const cancelStartedAt = Date.now();
    waitManager.cancel(waitSession.sessionId);
    const settlingBatch = await settlingBatchPromise;
    assert.ok(Date.now() - cancelStartedAt < 1000, "cancel must interrupt settleMs immediately");
    assert.equal(settlingBatch.executed, 1);
    assert.equal(settlingBatch.cancelled, true);
    assert.equal(settlingBatch.results[0].controlExecuted, true);
    assert.equal(settlingBatch.results[0].error.code, "batch_cancelled");
    const cancelledFlow = await (async () => {
      const revision = waitManager.status(waitSession.sessionId).revision;
      const promise = waitManager.executeFlow({
        steps: [{ action: "wait_for", packageName: "unit.never", timeoutMs: 10000 }],
        sessionId: waitSession.sessionId,
        planRevision: revision,
        returnScreen: "never",
        returnSnapshot: "none",
      });
      await waitFlowReading;
      await new Promise((resolve) => setTimeout(resolve, 20));
      waitManager.cancel(waitSession.sessionId);
      return promise;
    })();
    assert.equal(cancelledFlow.ok, false);
    assert.equal(cancelledFlow.cancelled, true);
    assert.equal(cancelledFlow.error.code, "batch_cancelled");
    waitManager.stop(waitSession.sessionId);
    pass("cancellable waits: settleMs and flow condition waits stop immediately without hiding executed control");

    let adaptiveCurrent = { ...unitSnapshot, packageName: "unit.adaptive" };
    let adaptiveError = false;
    const adaptiveManager = new AgentSessionManager({
      screen: async () => {
        if (adaptiveError) {
          adaptiveError = false;
          throw new Error("injected capture failure");
        }
        return { ...adaptiveCurrent, capturedAtMs: Date.now() };
      },
      control: async () => ({ ok: true, action: "tap", performedAtMs: Date.now() }),
    });
    const adaptiveSession = await adaptiveManager.start({
      intervalMs: 200, minIntervalMs: 100, maxIntervalMs: 400, adaptive: true, includeImage: false,
    });
    await waitFor(async () => {
      const status = adaptiveManager.status(adaptiveSession.sessionId);
      assert.ok(status.stableSamples >= 2);
      assert.ok(status.intervalMs > 200);
      return true;
    }, 5000, "adaptive stable backoff");
    const beforeChangeInterval = adaptiveManager.status(adaptiveSession.sessionId).intervalMs;
    adaptiveCurrent = {
      ...adaptiveCurrent,
      nodes: [{ id: 1, parent: null, depth: 0, text: "changed", bounds: [0, 0, 10, 10] }],
    };
    await waitFor(async () => {
      const status = adaptiveManager.status(adaptiveSession.sessionId);
      assert.ok(status.stateId >= 2);
      assert.ok(status.intervalMs < beforeChangeInterval);
      return true;
    }, 5000, "adaptive change acceleration");
    adaptiveError = true;
    await waitFor(async () => {
      const status = adaptiveManager.status(adaptiveSession.sessionId);
      assert.equal(status.lastError.code, "internal");
      assert.ok(status.consecutiveErrors >= 1);
      assert.equal(status.intervalMs, 400);
      return true;
    }, 5000, "adaptive error backoff");
    adaptiveManager.stop(adaptiveSession.sessionId);
    pass("adaptive polling: stable frames slow down + UI changes accelerate + capture errors back off");

    // raw protocol: invalid param -> 400; screen disabled -> 403 screen_disabled
    const badScreen = await fetch(`${mock.url}/v1/screen?maxNodes=abc`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(badScreen.status, 400);
    assert.equal((await badScreen.json()).error.code, "bad_request");
    const offScreenMock = await startMockPhone(phoneRoot, await freeUdpPort(), {
      name: "NoScreen Phone",
      screen: "off",
      control: "off",
      noDiscovery: true,
    });
    try {
      const offInfo = await (await fetch(`${offScreenMock.url}/v1/info`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
      assert.equal(offInfo.capabilities.screen, false);
      const offRes = await fetch(`${offScreenMock.url}/v1/screen`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(offRes.status, 403);
      assert.equal((await offRes.json()).error.code, "screen_disabled");
      assert.equal(offInfo.capabilities.control, false);
      const offControl = await fetch(`${offScreenMock.url}/v1/control`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ action: "key", key: "home" }),
      });
      assert.equal(offControl.status, 403);
      assert.equal((await offControl.json()).error.code, "control_disabled");
    } finally {
      offScreenMock.child.kill();
    }
    pass("screen endpoint: invalid param -> 400, capability screen=false + 403 screen_disabled when off");
    pass("control endpoint: capability control=false + 403 control_disabled when off");

    // phonebridge_read_text
    r = await call("phonebridge_read_text", { path: "/camera/notes.txt" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.text, notesText);
    assert.equal(r.payload.truncated, false);
    assert.equal(r.payload.bytesRead, Buffer.byteLength(notesText));
    r = await call("phonebridge_read_text", { path: "/camera/notes.txt", offset: 0, limit: 5 });
    assert.equal(r.payload.text, "hello");
    assert.equal(r.payload.truncated, true);
    pass("phonebridge_read_text full + paged");

    r = await call("phonebridge_read_text", { path: "/camera/IMG_0001.jpg" });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "not_text");
    assert.match(r.payload.error.hint, /phonebridge_fetch/);
    pass("phonebridge_read_text on binary -> not_text with hint");

    r = await call("phonebridge_read_text", { path: "/docs/Big/big.txt" });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "too_large");
    pass("phonebridge_read_text on >1MiB file -> too_large with hint");

    // phonebridge_fetch: default destination
    const expectedLocal = path.join(workspace, deviceId, "downloads", "report.pdf");
    r = await call("phonebridge_fetch", { path: "/downloads/report.pdf" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.localPath, expectedLocal);
    assert.equal(r.payload.size, pdfBytes.length);
    assert.equal(r.payload.sha256, sha256(pdfBytes));
    assert.deepEqual(await fsp.readFile(expectedLocal), pdfBytes);
    pass("phonebridge_fetch -> default workspace path, sha256 matches");

    // phonebridge_fetch: custom dest
    const customDest = path.join(workspace, "imports", "renamed.pdf");
    r = await call("phonebridge_fetch", { path: "/downloads/report.pdf", dest: "imports/renamed.pdf" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.localPath, customDest);
    assert.deepEqual(await fsp.readFile(customDest), pdfBytes);
    pass("phonebridge_fetch with dest -> workspace/imports/renamed.pdf");

    // nested file
    r = await call("phonebridge_fetch", { path: "/downloads/archive/data.bin" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.sha256, sha256(binBytes));
    pass("phonebridge_fetch nested file -> sha256 matches");

    // overwrite an existing target
    r = await call("phonebridge_fetch", { path: "/downloads/archive/data.bin", dest: "imports/renamed.pdf" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.sha256, sha256(binBytes));
    assert.deepEqual(await fsp.readFile(customDest), binBytes);
    pass("phonebridge_fetch overwrites existing file atomically");

    // ifChanged: the previous fetch wrote data.bin to imports/renamed.pdf, so fetching
    // report.pdf there again must notice the mismatch and download.
    r = await call("phonebridge_fetch", { path: "/downloads/report.pdf", dest: "imports/renamed.pdf" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.unchanged, undefined);
    assert.equal(r.payload.sha256, sha256(pdfBytes));
    assert.equal(r.payload.mime, "application/pdf");
    assert.equal(typeof r.payload.mtimeMs, "number");
    assert.deepEqual(await fsp.readFile(customDest), pdfBytes);
    // Now a repeat fetch of the same path+dest is unchanged (no re-download)
    r = await call("phonebridge_fetch", { path: "/downloads/report.pdf", dest: "imports/renamed.pdf" });
    assert.equal(r.payload.unchanged, true);
    assert.equal(r.payload.sha256, sha256(pdfBytes));
    pass("phonebridge_fetch ifChanged: re-downloads when local changed, skips when unchanged");

    // batch paths
    r = await call("phonebridge_fetch", { paths: ["/camera/notes.txt", "/downloads/report.pdf", "/camera/missing.bin"] });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.results.length, 2);
    assert.equal(r.payload.failed.length, 1);
    assert.equal(r.payload.failed[0].error.code, "not_found");
    const notesLocal = path.join(workspace, deviceId, "camera", "notes.txt");
    assert.equal(await fsp.readFile(notesLocal, "utf8"), notesText);
    pass("phonebridge_fetch batch: downloads multiple files and reports per-path failures");

    // error cases
    r = await call("phonebridge_fetch", { path: "/downloads/report.pdf", dest: "../escape.pdf" });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "invalid_dest");
    assert.equal(fs.existsSync(path.join(tmpBase, "escape.pdf")), false);
    r = await call("phonebridge_fetch", { path: "/downloads/report.pdf", dest: path.join(tmpBase, "abs-escape.pdf") });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "invalid_dest");
    pass("phonebridge_fetch dest escaping workspace -> invalid_dest");

    r = await call("phonebridge_fetch", { path: "/camera" });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "not_a_file");
    r = await call("phonebridge_fetch", { path: "/camera/missing.bin" });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "not_found");
    pass("phonebridge_fetch on directory / missing file -> proper errors");

    r = await call("phonebridge_list_dir", { path: "/camera/../docs" });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "invalid_path");
    r = await call("phonebridge_list_dir", { path: "/etc" });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "not_found");
    r = await call("phonebridge_stat", { path: "camera" });
    assert.equal(r.isError, true);
    assert.equal(r.payload.error.code, "invalid_path");
    pass("path traversal / unknown root / relative path rejected");

    // no temp .part files left behind
    const leftovers = [];
    const walk = (dir) => {
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, d.name);
        if (d.isDirectory()) walk(p);
        else if (d.name.includes(".part-")) leftovers.push(p);
      }
    };
    walk(workspace);
    assert.deepEqual(leftovers, []);
    pass("no .part temp files left in workspace");

    await client.close();
    client = null;

    // --- auto discovery (no PHONEBRIDGE_URL) ----------------------------------
    discTransport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PKG_DIR, "dist", "index.js")],
      cwd: PKG_DIR,
      stderr: "pipe",
      env: {
        ...process.env,
        PHONEBRIDGE_URL: "",
        PHONEBRIDGE_TOKEN: TOKEN,
        PHONEBRIDGE_WORKSPACE: workspace,
        PHONEBRIDGE_DISCOVERY_PORT: String(discoveryPort),
        HOME: tmpBase,
        USERPROFILE: tmpBase,
      },
    });
    discClient = new Client({ name: "phonebridge-smoke-discovery", version: "0.1.0" });
    await discClient.connect(discTransport);
    const dStatus = JSON.parse((await discClient.callTool({ name: "phonebridge_status", arguments: {} })).content[0].text);
    assert.equal(dStatus.connected, true, JSON.stringify(dStatus));
    assert.equal(dStatus.link.mode, "discovery");
    assert.equal(dStatus.link.url, mock.url);
    assert.equal(dStatus.device.name, "Smoke Phone");
    const dList = JSON.parse((await discClient.callTool({ name: "phonebridge_list_dir", arguments: { path: "/" } })).content[0].text);
    assert.deepEqual(
      dList.entries.map((e) => e.name),
      ["camera", "downloads", "docs", "inbox"],
    );
    pass("auto discovery: phonebridge_status + phonebridge_list_dir with no PHONEBRIDGE_URL");

    // A URL saved during pairing is only a hint. When it is stale, discovery must
    // recover automatically instead of pinning every later call to the old LAN IP.
    await discClient.close();
    discClient = null;
    const staleHome = path.join(tmpBase, "stale-url-home");
    await fsp.mkdir(path.join(staleHome, ".phonebridge"), { recursive: true });
    await fsp.writeFile(path.join(staleHome, ".phonebridge", "config.json"), JSON.stringify({
      clientId: "stale-url-smoke",
      credentials: [{
        phoneDeviceId: deviceId,
        phoneName: "Smoke Phone",
        phonePlatform: "mock",
        token: TOKEN,
        pairedAt: "2026-01-01T00:00:00Z",
        url: "http://127.0.0.1:1",
      }],
    }));
    discTransport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PKG_DIR, "dist", "index.js")],
      cwd: PKG_DIR,
      stderr: "pipe",
      env: {
        ...process.env,
        PHONEBRIDGE_URL: "",
        PHONEBRIDGE_TOKEN: "",
        PHONEBRIDGE_WORKSPACE: workspace,
        PHONEBRIDGE_DISCOVERY_PORT: String(discoveryPort),
        PHONEBRIDGE_P2P: "off",
        HOME: staleHome,
        USERPROFILE: staleHome,
      },
    });
    discClient = new Client({ name: "phonebridge-smoke-stale-url", version: "0.1.0" });
    await discClient.connect(discTransport);
    const staleStatus = JSON.parse((await discClient.callTool({ name: "phonebridge_status", arguments: {} })).content[0].text);
    assert.equal(staleStatus.connected, true, JSON.stringify(staleStatus));
    assert.equal(staleStatus.link.via, "udp");
    assert.equal(staleStatus.link.url, mock.url);
    assert.equal(staleStatus.device.id, deviceId);
    pass("stale paired LAN URL is probed and automatically falls back to UDP/P2P discovery");

    // close the UDP-discovery client before the P2P / BLE fallback tests
    await discClient.close();
    discClient = null;
    const deadUdpPort = await freeUdpPort();
    const mockHttpPort = new URL(mock.url).port;

    const fakeP2pPath = path.join(PKG_DIR, "test", "fake-p2p-helper.mjs");
    const fakeScannerPath = path.join(PKG_DIR, "test", "fake-ble-scanner.mjs");
    const fakeGattPath = path.join(PKG_DIR, "test", "fake-gatt-helper.mjs");

    // --- BLE rendezvous discovery (UDP silent, BLE advert -> GATT info -> P2P join) ---
    p2pTransport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PKG_DIR, "dist", "index.js")],
      cwd: PKG_DIR,
      stderr: "pipe",
      env: {
        ...process.env,
        PHONEBRIDGE_URL: "",
        PHONEBRIDGE_TOKEN: TOKEN,
        PHONEBRIDGE_WORKSPACE: workspace,
        PHONEBRIDGE_DISCOVERY_PORT: String(deadUdpPort),
        PHONEBRIDGE_P2P_HELPER: `"${process.execPath}" "${fakeP2pPath}" ${mockHttpPort}`,
        PHONEBRIDGE_GATT_HELPER: `"${process.execPath}" "${fakeGattPath}" ${mockHttpPort} ready PhoneBridge-Smoke`,
        PHONEBRIDGE_BLE_SCANNER: `"${process.execPath}" "${fakeScannerPath}" ${mockHttpPort} 127.0.0.1 -55 --p2p`,
        HOME: tmpBase,
        USERPROFILE: tmpBase,
      },
    });
    p2pClient = new Client({ name: "phonebridge-smoke-ble-p2p", version: "0.1.0" });
    await p2pClient.connect(p2pTransport);
    const pStatus = JSON.parse((await p2pClient.callTool({ name: "phonebridge_status", arguments: {} })).content[0].text);
    assert.equal(pStatus.connected, true, JSON.stringify(pStatus));
    assert.equal(pStatus.link.mode, "discovery");
    assert.equal(pStatus.link.via, "ble-p2p");
    assert.equal(pStatus.link.url, mock.url);
    assert.equal(pStatus.device.name, "Smoke Phone");
    const pList = JSON.parse((await p2pClient.callTool({ name: "phonebridge_list_dir", arguments: { path: "/" } })).content[0].text);
    assert.deepEqual(
      pList.entries.map((e) => e.name),
      ["camera", "downloads", "docs", "inbox"],
    );
    pass("BLE rendezvous: UDP silent -> BLE advert (p2p) -> GATT info -> P2P join -> tools work");
    await p2pClient.close();
    p2pClient = null;

    // --- BLE address-only fallback (advert without P2P flag; no GATT) ---
    bleTransport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PKG_DIR, "dist", "index.js")],
      cwd: PKG_DIR,
      stderr: "pipe",
      env: {
        ...process.env,
        PHONEBRIDGE_URL: "",
        PHONEBRIDGE_TOKEN: TOKEN,
        PHONEBRIDGE_WORKSPACE: workspace,
        PHONEBRIDGE_DISCOVERY_PORT: String(deadUdpPort),
        PHONEBRIDGE_P2P: "off",
        PHONEBRIDGE_BLE_SCANNER: `"${process.execPath}" "${fakeScannerPath}" ${mockHttpPort}`,
        HOME: tmpBase,
        USERPROFILE: tmpBase,
      },
    });
    bleClient = new Client({ name: "phonebridge-smoke-ble", version: "0.1.0" });
    await bleClient.connect(bleTransport);
    const bStatus = JSON.parse((await bleClient.callTool({ name: "phonebridge_status", arguments: {} })).content[0].text);
    assert.equal(bStatus.connected, true, JSON.stringify(bStatus));
    assert.equal(bStatus.link.mode, "discovery");
    assert.equal(bStatus.link.via, "ble");
    assert.equal(bStatus.link.url, mock.url);
    const bList = JSON.parse((await bleClient.callTool({ name: "phonebridge_list_dir", arguments: { path: "/" } })).content[0].text);
    assert.deepEqual(
      bList.entries.map((e) => e.name),
      ["camera", "downloads", "docs", "inbox"],
    );
    pass("BLE address fallback: advert without P2P flag -> direct HTTP using advert IP -> tools work");
    await bleClient.close();
    bleClient = null;

    // --- direct Wi-Fi Direct fallback (no BLE on the PC: scanner unavailable -> join P2P by name) ---
    directP2pTransport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PKG_DIR, "dist", "index.js")],
      cwd: PKG_DIR,
      stderr: "pipe",
      env: {
        ...process.env,
        PHONEBRIDGE_URL: "",
        PHONEBRIDGE_TOKEN: TOKEN,
        PHONEBRIDGE_WORKSPACE: workspace,
        PHONEBRIDGE_DISCOVERY_PORT: String(deadUdpPort),
        PHONEBRIDGE_P2P_HELPER: `"${process.execPath}" "${fakeP2pPath}" ${mockHttpPort}`,
        PHONEBRIDGE_BLE_SCANNER: `"${process.execPath}" -e process.exit(3)`,
        HOME: tmpBase,
        USERPROFILE: tmpBase,
      },
    });
    directP2pClient = new Client({ name: "phonebridge-smoke-p2p-direct", version: "0.1.0" });
    await directP2pClient.connect(directP2pTransport);
    const dpStatus = JSON.parse((await directP2pClient.callTool({ name: "phonebridge_status", arguments: {} })).content[0].text);
    assert.equal(dpStatus.connected, true, JSON.stringify(dpStatus));
    assert.equal(dpStatus.link.mode, "discovery");
    assert.equal(dpStatus.link.via, "p2p");
    assert.equal(dpStatus.link.url, mock.url);
    const dpList = JSON.parse((await directP2pClient.callTool({ name: "phonebridge_list_dir", arguments: { path: "/" } })).content[0].text);
    assert.deepEqual(
      dpList.entries.map((e) => e.name),
      ["camera", "downloads", "docs", "inbox"],
    );
    pass("direct Wi-Fi Direct fallback: no BLE advert -> P2P join by name -> tools work");
    await directP2pClient.close();
    directP2pClient = null;

    // --- pairing (no token configured; phone approval popup simulated by mock) ----
    const pairHome = path.join(tmpBase, "pair-home");
    await fsp.mkdir(pairHome, { recursive: true });
    const pairEnv = {
      ...process.env,
      PHONEBRIDGE_URL: "",
      PHONEBRIDGE_TOKEN: "",
      PHONEBRIDGE_WORKSPACE: workspace,
      PHONEBRIDGE_DISCOVERY_PORT: String(discoveryPort),
      HOME: pairHome,
      USERPROFILE: pairHome,
    };
    const pairTransport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PKG_DIR, "dist", "index.js")],
      cwd: PKG_DIR,
      stderr: "pipe",
      env: pairEnv,
    });
    const pairClient = new Client({ name: "phonebridge-smoke-pair", version: "0.2.0" });
    await pairClient.connect(pairTransport);
    const pairCall = async (name, args = {}) => {
      const res = await pairClient.callTool({ name, arguments: args });
      const text = res.content?.[0]?.text ?? "";
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
      return { res, payload, text };
    };
    let pr = await pairCall("phonebridge_status");
    assert.equal(pr.payload.connected, false, pr.text);
    assert.equal(pr.payload.error.code, "pairing_required");
    assert.equal(pr.payload.paired, false);
    assert.match(pr.payload.error.hint, /phonebridge_pair/);
    pass("unpaired status -> connected=false, pairing_required + phonebridge_pair hint");

    pr = await pairCall("phonebridge_pair", { waitMs: 10_000 });
    assert.equal(pr.payload.paired, true, pr.text);
    assert.equal(pr.payload.status, "approved");
    assert.equal(pr.payload.phone.name, "Smoke Phone");
    assert.equal(pr.payload.link.url, mock.url);
    assert.equal(pr.payload.link.via, "udp");
    const savedCfg = JSON.parse(await fsp.readFile(path.join(pairHome, ".phonebridge", "config.json"), "utf8"));
    assert.equal(typeof savedCfg.clientId, "string");
    assert.equal(savedCfg.credentials.length, 1);
    assert.equal(savedCfg.credentials[0].phoneName, "Smoke Phone");
    assert.equal(savedCfg.credentials[0].token.length > 20, true);
    assert.equal(savedCfg.credentials[0].url, mock.url);
    assert.equal(pr.text.includes(savedCfg.credentials[0].token), false, "device token must never leak into tool output");
    pass("phonebridge_pair: discovers phone, approves, decrypts + stores device credential (no token in output)");

    pr = await pairCall("phonebridge_status");
    assert.equal(pr.payload.connected, true, pr.text);
    assert.equal(pr.payload.paired, true);
    assert.equal(pr.payload.roots.length, 4);
    pr = await pairCall("phonebridge_list_dir", { path: "/" });
    assert.deepEqual(
      pr.payload.entries.map((e) => e.name),
      ["camera", "downloads", "docs", "inbox"],
    );
    pr = await pairCall("phonebridge_pair", { waitMs: 0 });
    assert.equal(pr.payload.paired, true);
    assert.equal(pr.payload.already, true);
    pass("pairing persists: later status/list_dir work with the device token; re-pair reports already paired");
    await pairClient.close();

    // pairing denied on the phone
    const denyPort = await freeUdpPort();
    const denyMock = await startMockPhone(phoneRoot, denyPort, { pairMode: "deny", noDiscovery: true });
    const denyHome = path.join(tmpBase, "deny-home");
    await fsp.mkdir(denyHome, { recursive: true });
    const denyTransport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PKG_DIR, "dist", "index.js")],
      cwd: PKG_DIR,
      stderr: "pipe",
      env: {
        ...process.env,
        PHONEBRIDGE_URL: denyMock.url,
        PHONEBRIDGE_TOKEN: "",
        PHONEBRIDGE_WORKSPACE: workspace,
        HOME: denyHome,
        USERPROFILE: denyHome,
      },
    });
    const denyClient = new Client({ name: "phonebridge-smoke-deny", version: "0.2.0" });
    await denyClient.connect(denyTransport);
    const denyRes = await denyClient.callTool({ name: "phonebridge_pair", arguments: { waitMs: 3000 } });
    const denyPayload = JSON.parse(denyRes.content[0].text);
    assert.equal(denyPayload.paired, false, JSON.stringify(denyPayload));
    assert.equal(denyPayload.status, "denied");
    const denySaved = fs.existsSync(path.join(denyHome, ".phonebridge", "config.json"))
      ? await fsp.readFile(path.join(denyHome, ".phonebridge", "config.json"), "utf8")
      : "{}";
    assert.equal(denySaved.includes("credentials"), false);
    await denyClient.close();
    denyMock.child.kill();
    pass("phonebridge_pair denied -> status=denied, nothing stored");

    // --- unconfigured server behaves gracefully ------------------------------
    const cleanEnv = { ...process.env };
    delete cleanEnv.PHONEBRIDGE_URL;
    delete cleanEnv.PHONEBRIDGE_TOKEN;
    bareTransport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PKG_DIR, "dist", "index.js")],
      cwd: PKG_DIR,
      stderr: "pipe",
      env: { ...cleanEnv, HOME: tmpBase, USERPROFILE: tmpBase },
    });
    bareClient = new Client({ name: "phonebridge-smoke-bare", version: "0.1.0" });
    await bareClient.connect(bareTransport);
    const bare = await bareClient.callTool({ name: "phonebridge_status", arguments: {} });
    const barePayload = JSON.parse(bare.content[0].text);
    assert.equal(barePayload.connected, false);
    assert.equal(barePayload.error.code, "pairing_required");
    pass("unconfigured phonebridge-mcp: phonebridge_status reports pairing_required + hint");
    await bareClient.close();
    bareClient = null;


    // =====================================================================
    // M2 + M3: index, encodings/lines, zip, inbox, writes, audit, multi-device
    // =====================================================================
    console.log("\n-- M2/M3 feature suite --");
    const featBase = path.join(tmpBase, "features");
    const featRoot = path.join(featBase, "phone");
    const featWorkspace = path.join(featBase, "workspace");
    const featHome = path.join(featBase, "home");
    await fsp.mkdir(path.join(featRoot, "DCIM", "Camera"), { recursive: true });
    await fsp.mkdir(path.join(featRoot, "Download"), { recursive: true });
    await fsp.mkdir(path.join(featRoot, "Documents"), { recursive: true });
    await fsp.mkdir(path.join(featRoot, "Inbox"), { recursive: true });
    await fsp.mkdir(featHome, { recursive: true });
    const linesText = "line one\nline two\nline three\nline four\nline five\n";
    await fsp.writeFile(path.join(featRoot, "Documents", "lines.txt"), linesText, "utf8");
    // GBK bytes for "你好\n第二行\nthird\n"
    const gbkBytes = Buffer.from([
      0xc4, 0xe3, 0xba, 0xc3, 0x0a,
      0xb5, 0xda, 0xb6, 0xfe, 0xd0, 0xd0, 0x0a,
      0x74, 0x68, 0x69, 0x72, 0x64, 0x0a,
    ]);
    await fsp.writeFile(path.join(featRoot, "Documents", "gbk.txt"), gbkBytes);
    const utf16Text = "第一行\nsecond line\n第三行\n";
    const utf16Bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Text, "utf16le")]);
    await fsp.writeFile(path.join(featRoot, "Documents", "utf16.txt"), utf16Bytes);
    const featImg = randomBytes(16 * 1024);
    await fsp.writeFile(path.join(featRoot, "DCIM", "Camera", "pic.jpg"), featImg);
    await fsp.writeFile(path.join(featRoot, "Inbox", "shared.txt"), "shared from another app\n");
    await fsp.writeFile(path.join(featRoot, "Inbox", "clip.jpg"), randomBytes(2048));
    const pushedBytes = Buffer.from("pushed content 你好\n", "utf8");
    await fsp.mkdir(path.join(featWorkspace, "push-src"), { recursive: true });
    await fsp.writeFile(path.join(featWorkspace, "push-src", "hello.txt"), pushedBytes);

    const featDiscoveryPort = await freeUdpPort();
    const featMock = await startMockPhone(featRoot, featDiscoveryPort, {
      name: "Feature Phone",
      writes: "on",
      writable: true,
      writeMode: "approve",
      securityRules: [{ path: "/downloads/Policy", read: "allow", write: "ask", delete: "ask" }],
      index: "on",
    });
    const featTransport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(PKG_DIR, "dist", "index.js")],
      cwd: PKG_DIR,
      stderr: "pipe",
      env: {
        ...process.env,
        PHONEBRIDGE_URL: featMock.url,
        PHONEBRIDGE_TOKEN: TOKEN,
        PHONEBRIDGE_WORKSPACE: featWorkspace,
        HOME: featHome,
        USERPROFILE: featHome,
        PHONEBRIDGE_NO_BROWSER: "1",
      },
    });
    const featClient = new Client({ name: "phonebridge-smoke-m2m3", version: "0.3.0" });
    await featClient.connect(featTransport);
    const fcall = async (name, args = {}) => {
      const res = await featClient.callTool({ name, arguments: args });
      const text = res.content?.[0]?.text ?? "";
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
      return { res, payload, text, isError: res.isError === true, content: res.content };
    };
    try {
      // --- unmatched writes are immediate; a matched ask rule also covers new files/dirs
      const rawHeaders = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
      const immediateMkdir = await fetch(`${featMock.url}/v1/fs/mkdir`, {
        method: "POST", headers: rawHeaders, body: JSON.stringify({ path: "/downloads/Immediate" }),
      });
      assert.equal(immediateMkdir.status, 200);
      const mkdirPolicy = await fetch(`${featMock.url}/v1/fs/mkdir`, {
        method: "POST", headers: rawHeaders, body: JSON.stringify({ path: "/downloads/Policy/Deep" }),
      });
      assert.equal(mkdirPolicy.status, 202);
      const mkdirApprovalId = (await mkdirPolicy.json()).approvalId;
      await waitFor(async () => {
        const r = await fetch(`${featMock.url}/v1/fs/approval?approvalId=${mkdirApprovalId}`, { headers: rawHeaders });
        return (await r.json()).status === "approved";
      }, 5000, "mkdir approval");
      const putPolicy = await fetch(`${featMock.url}/v1/fs/content?path=/downloads/Policy/Deep/note.txt`, {
        method: "PUT", headers: rawHeaders, body: "nested",
      });
      assert.equal(putPolicy.status, 202);
      const putApprovalId = (await putPolicy.json()).approvalId;
      await waitFor(async () => {
        const r = await fetch(`${featMock.url}/v1/fs/approval?approvalId=${putApprovalId}`, { headers: rawHeaders });
        return (await r.json()).status === "approved";
      }, 5000, "create approval");
      const nestedRead = await fetch(`${featMock.url}/v1/fs/read_text?path=/downloads/Policy/Deep/note.txt`, { headers: rawHeaders });
      assert.equal(nestedRead.status, 200);
      assert.equal((await nestedRead.json()).text, "nested");
      const overwritePolicy = await fetch(`${featMock.url}/v1/fs/content?path=/downloads/Policy/Deep/note.txt&overwrite=1`, {
        method: "PUT", headers: rawHeaders, body: "modified",
      });
      assert.equal(overwritePolicy.status, 202);
      const policyApprovalId = (await overwritePolicy.json()).approvalId;
      await waitFor(async () => {
        const r = await fetch(`${featMock.url}/v1/fs/approval?approvalId=${policyApprovalId}`, { headers: rawHeaders });
        return (await r.json()).status === "approved";
      }, 5000, "overwrite approval");
      const movePolicy = await fetch(`${featMock.url}/v1/fs/move`, {
        method: "POST", headers: rawHeaders,
        body: JSON.stringify({ from: "/downloads/Policy/Deep/note.txt", to: "/downloads/Policy/Deep/moved.txt" }),
      });
      assert.equal(movePolicy.status, 202);
      const deletePolicy = await fetch(`${featMock.url}/v1/fs/delete`, {
        method: "POST", headers: rawHeaders, body: JSON.stringify({ path: "/downloads/Policy/Deep/note.txt" }),
      });
      assert.equal(deletePolicy.status, 202);
      pass("file security: unmatched mkdir is immediate; matched ask rule requires approval for create/overwrite/move/delete");

      // --- status capabilities + index status
      let fr = await fcall("phonebridge_status", { details: true });
      assert.equal(fr.isError, false, fr.text);
      assert.equal(fr.payload.roots.length, 4);
      assert.equal(fr.payload.capabilities.index, true);
      assert.equal(fr.payload.capabilities.zip, true);
      assert.equal(fr.payload.capabilities.inbox, true);
      assert.equal(fr.payload.capabilities.audit, true);
      assert.equal(fr.payload.capabilities.writes, true);
      assert.ok(fr.payload.capabilities.textEncodings.includes("gbk"));
      assert.equal(fr.payload.roots.find((x) => x.path === "/docs").writable, true);
      assert.equal(fr.payload.roots.find((x) => x.path === "/inbox").writable, false);
      assert.equal(fr.payload.index.enabled, true);
      assert.equal(fr.payload.index.ready, true);
      assert.equal(fr.payload.devices.length, 0);
      pass("M2 status: new capabilities, per-root writable, index status");

      // --- indexed search / recent
      fr = await fcall("phonebridge_search", { query: "lines" });
      assert.equal(fr.payload.source, "index");
      assert.deepEqual(fr.payload.matches.map((m) => m.path), ["/docs/lines.txt"]);
      assert.equal(fr.payload.truncated, false);
      assert.equal(fr.payload.total, 1);
      fr = await fcall("phonebridge_recent", { root: "/docs", limit: 2 });
      assert.equal(fr.payload.source, "index");
      assert.equal(fr.payload.matches.length, 2);
      const recentRaw = await fetch(`${featMock.url}/v1/index/rebuild`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(recentRaw.status, 200);
      const rebuilt = await recentRaw.json();
      assert.equal(rebuilt.ok, true);
      assert.equal(rebuilt.entries >= 5, true);
      pass("M2 index: search/recent use index; POST /v1/index/rebuild refreshes it");

      // --- read_text: encodings + line ranges
      fr = await fcall("phonebridge_read_text", { path: "/docs/lines.txt", lines: "2-3" });
      assert.equal(fr.isError, false, fr.text);
      assert.equal(fr.payload.text, "line two\nline three");
      assert.equal(fr.payload.lineStart, 2);
      assert.equal(fr.payload.lineEnd, 3);
      assert.equal(fr.payload.totalLines, 5);
      assert.equal(fr.payload.encoding, "utf-8");
      fr = await fcall("phonebridge_read_text", { path: "/docs/lines.txt", lines: "4-" });
      assert.equal(fr.payload.text, "line four\nline five");
      assert.equal(fr.payload.lineStart, 4);
      assert.equal(fr.payload.lineEnd, 5);
      fr = await fcall("phonebridge_read_text", { path: "/docs/lines.txt", lines: "3" });
      assert.equal(fr.payload.text, "line three");
      assert.equal(fr.payload.lineStart, 3);
      assert.equal(fr.payload.lineEnd, 3);
      fr = await fcall("phonebridge_read_text", { path: "/docs/lines.txt", lines: "99-" });
      assert.equal(fr.payload.text, "");
      assert.equal(fr.payload.totalLines, 5);
      fr = await fcall("phonebridge_read_text", { path: "/docs/gbk.txt", encoding: "gbk", lines: "1-2" });
      assert.equal(fr.isError, false, fr.text);
      assert.equal(fr.payload.encoding, "gbk");
      assert.equal(fr.payload.text, "你好\n第二行".replace(/\n/g, "\n"));
      assert.equal(fr.payload.text.includes("你好"), true);
      assert.equal(fr.payload.text.includes("第二行"), true);
      fr = await fcall("phonebridge_read_text", { path: "/docs/gbk.txt", encoding: "gbk", offset: 0, limit: 4 });
      assert.equal(fr.payload.encoding, "gbk");
      assert.equal(fr.payload.text, "你好");
      fr = await fcall("phonebridge_read_text", { path: "/docs/utf16.txt", lines: "1-3" });
      assert.equal(fr.payload.encoding, "utf-16le");
      assert.equal(fr.payload.text, "第一行\nsecond line\n第三行");
      assert.equal(fr.payload.totalLines, 3);
      fr = await fcall("phonebridge_read_text", { path: "/docs/utf16.txt", encoding: "utf-16be", lines: "1" });
      assert.equal(fr.payload.encoding, "utf-16be");
      const badLines = await fetch(`${featMock.url}/v1/fs/read_text?path=/docs/lines.txt&lines=abc`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(badLines.status, 400);
      assert.equal((await badLines.json()).error.code, "bad_request");
      const badEnc = await fetch(`${featMock.url}/v1/fs/read_text?path=/docs/lines.txt&encoding=latin1`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(badEnc.status, 400);
      pass("M2 read_text: GBK / UTF-16 auto-BOM + line ranges (2-3, 4-, single, out of range)");

      // --- zip via fetch_many
      fr = await fcall("phonebridge_fetch_many", {
        paths: ["/camera/pic.jpg", "/docs/lines.txt"],
        zip: true,
        destDir: "zipout",
      });
      assert.equal(fr.isError, false, fr.text);
      assert.equal(fr.payload.mode, "zip");
      assert.equal(fr.payload.files.length, 2);
      const byName = new Map(fr.payload.files.map((f) => [f.name, f]));
      assert.equal(byName.get("camera/pic.jpg").sha256, sha256(featImg));
      assert.equal(byName.get("docs/lines.txt").sha256, sha256(Buffer.from(linesText, "utf8")));
      assert.deepEqual(await fsp.readFile(byName.get("camera/pic.jpg").localPath), featImg);
      assert.equal(fr.payload.files.every((f) => f.localPath.startsWith(path.join(featWorkspace, "zipout"))), true);
      assert.equal(fr.payload.zipBytes > 0, true);
      pass("M2 fetch_many zip=true: phone packs, PC extracts with sha256 match");

      fr = await fcall("phonebridge_fetch_many", {
        paths: ["/docs/lines.txt", "/docs/missing.txt"],
        destDir: "manyout",
      });
      assert.equal(fr.isError, false, fr.text);
      assert.equal(fr.payload.mode, "files");
      assert.equal(fr.payload.results.length, 1);
      assert.equal(fr.payload.failed.length, 1);
      assert.equal(fr.payload.failed[0].error.code, "not_found");
      assert.equal(await fsp.readFile(fr.payload.results[0].localPath, "utf8"), linesText);
      pass("M2 fetch_many zip=false: per-file results + failure report");

      fr = await fcall("phonebridge_fetch_many", { paths: ["/docs/lines.txt", "/docs/nope.txt"], zip: true });
      assert.equal(fr.isError, true);
      assert.equal(fr.payload.error.code, "not_found");
      const tooMany = await fetch(`${featMock.url}/v1/fs/zip`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ paths: Array.from({ length: 21 }, () => "/docs/lines.txt") }),
      });
      assert.equal(tooMany.status, 400);
      assert.equal((await tooMany.json()).error.code, "bad_request");
      pass("M2 zip error paths: missing file -> not_found, >20 files -> bad_request");

      // --- inbox: list / fetch / clear (approval + trash)
      fr = await fcall("phonebridge_inbox", { action: "list" });
      assert.equal(fr.isError, false, fr.text);
      assert.deepEqual(fr.payload.entries.map((e) => e.name).sort(), ["clip.jpg", "shared.txt"]);
      fr = await fcall("phonebridge_inbox", { action: "fetch", path: "/inbox/shared.txt" });
      assert.equal(fr.isError, false, fr.text);
      assert.equal(fr.payload.results.length, 1);
      assert.equal(await fsp.readFile(fr.payload.results[0].localPath, "utf8"), "shared from another app\n");
      fr = await fcall("phonebridge_inbox", { action: "fetch" });
      assert.equal(fr.isError, false, fr.text);
      assert.equal(fr.payload.results.length, 2);
      assert.equal(fr.payload.failed.length, 0);
      fr = await fcall("phonebridge_inbox", { action: "clear" });
      assert.equal(fr.isError, false, fr.text);
      assert.equal(fr.payload.ok, true);
      assert.equal(fr.payload.status, "approved");
      assert.equal(fr.payload.result.removed, 2);
      assert.match(fr.payload.result.trashedTo, /^\/inbox\/\.phonebridge-trash\//);
      fr = await fcall("phonebridge_inbox", { action: "list" });
      assert.deepEqual(fr.payload.entries, []);
      const inboxDisk = await fsp.readdir(path.join(featRoot, "Inbox"));
      assert.equal(inboxDisk.includes("shared.txt"), false);
      assert.equal(inboxDisk.includes(".phonebridge-trash"), true);
      pass("M2 inbox: list, fetch one/all, clear -> approval + moved to hidden trash");

      // --- M3 writes: push / mkdir / move / delete + index refresh
      fr = await fcall("phonebridge_push", { localPath: "push-src/hello.txt", path: "/docs/pushed.txt" });
      assert.equal(fr.isError, false, fr.text);
      assert.equal(fr.payload.ok, true, fr.text);
      assert.equal(fr.payload.status, "approved");
      assert.equal(fr.payload.result.path, "/docs/pushed.txt");
      assert.equal(fr.payload.result.size, pushedBytes.length);
      assert.equal(fr.payload.result.sha256, sha256(pushedBytes));
      assert.deepEqual(await fsp.readFile(path.join(featRoot, "Documents", "pushed.txt")), pushedBytes);
      fr = await fcall("phonebridge_push", { localPath: "push-src/hello.txt", path: "/docs/pushed.txt" });
      assert.equal(fr.isError, true);
      assert.equal(fr.payload.error.code, "already_exists");
      assert.match(fr.payload.error.hint, /overwrite/);
      fr = await fcall("phonebridge_push", { localPath: "push-src/hello.txt", path: "/docs/pushed.txt", overwrite: true });
      assert.equal(fr.isError, false, fr.text);
      assert.equal(fr.payload.result.overwritten, true);
      fr = await fcall("phonebridge_push", { localPath: "push-src/hello.txt", path: "/inbox/nope.txt" });
      assert.equal(fr.isError, true);
      assert.equal(fr.payload.error.code, "not_writable");
      fr = await fcall("phonebridge_push", { localPath: "push-src/missing.txt", path: "/docs/x.txt" });
      assert.equal(fr.isError, true);
      assert.equal(fr.payload.error.code, "not_found");
      pass("M3 push: writable root needs no approval, sha256, overwrite guard, read-only root rejected, missing source");

      fr = await fcall("phonebridge_mkdir", { path: "/downloads/NewDir/Sub" });
      assert.equal(fr.isError, false, fr.text);
      assert.equal(fr.payload.result.kind, "dir");
      assert.equal(fs.statSync(path.join(featRoot, "Download", "NewDir", "Sub")).isDirectory(), true);
      fr = await fcall("phonebridge_mkdir", { path: "/downloads/NewDir/Sub" });
      assert.equal(fr.isError, true);
      assert.equal(fr.payload.error.code, "already_exists");
      fr = await fcall("phonebridge_mkdir", { path: "/downloads/NoParent/Child", parents: false });
      assert.equal(fr.isError, true);
      assert.equal(fr.payload.error.code, "not_found");
      pass("M3 mkdir: parents, already_exists, missing parent with parents=false");

      fr = await fcall("phonebridge_move", { from: "/docs/pushed.txt", to: "/downloads/pushed.txt" });
      assert.equal(fr.isError, true);
      assert.equal(fr.payload.error.code, "cross_root");
      fr = await fcall("phonebridge_move", { from: "/docs/pushed.txt", to: "/docs/Renamed.txt" });
      assert.equal(fr.isError, false, fr.text);
      assert.equal(fr.payload.result.path, "/docs/Renamed.txt");
      assert.equal(fs.existsSync(path.join(featRoot, "Documents", "pushed.txt")), false);
      assert.deepEqual(await fsp.readFile(path.join(featRoot, "Documents", "Renamed.txt")), pushedBytes);
      fr = await fcall("phonebridge_move", { from: "/docs/Renamed.txt", to: "/docs/lines.txt" });
      assert.equal(fr.isError, true);
      assert.equal(fr.payload.error.code, "already_exists");
      fr = await fcall("phonebridge_move", { from: "/docs/Renamed.txt", to: "/docs/lines.txt", overwrite: true });
      assert.equal(fr.isError, false, fr.text);
      assert.deepEqual(await fsp.readFile(path.join(featRoot, "Documents", "lines.txt")), pushedBytes);
      pass("M3 move: cross_root rejected, rename, overwrite guard + overwrite=true");

      // index reflects writes (dirty → rebuild)
      fr = await fcall("phonebridge_search", { query: "Renamed" });
      assert.equal(fr.payload.matches.length, 0);
      fr = await fcall("phonebridge_search", { query: "lines" });
      assert.equal(fr.payload.source, "index");
      assert.equal(fr.payload.matches.length, 1);
      pass("M3 writes invalidate the phone index (search sees new state)");

      fr = await fcall("phonebridge_delete", { path: "/downloads/NewDir" });
      assert.equal(fr.isError, true);
      assert.equal(fr.payload.error.code, "not_empty");
      fr = await fcall("phonebridge_delete", { path: "/downloads/NewDir", recursive: true });
      assert.equal(fr.isError, false, fr.text);
      assert.match(fr.payload.result.trashedTo, /^\/downloads\/\.phonebridge-trash\/\d+\/NewDir$/);
      assert.equal(fs.existsSync(path.join(featRoot, "Download", "NewDir")), false);
      fr = await fcall("phonebridge_list_dir", { path: "/downloads" });
      assert.equal(fr.payload.entries.some((e) => e.name === ".phonebridge-trash"), false);
      fr = await fcall("phonebridge_stat", { path: "/downloads/.phonebridge-trash" });
      assert.equal(fr.isError, true);
      assert.equal(fr.payload.error.code, "not_found");
      fr = await fcall("phonebridge_delete", { path: "/docs" });
      assert.equal(fr.isError, true);
      assert.equal(fr.payload.error.code, "cannot_delete_root");
      pass("M3 delete: recursive guard, recoverable trash, trash hidden from list/stat, root protected");

      // --- audit log
      fr = await fcall("phonebridge_audit", { limit: 200 });
      assert.equal(fr.isError, false, fr.text);
      const actions = fr.payload.entries.map((e) => e.action);
      for (const need of ["write.put", "write.mkdir", "write.move", "write.delete", "inbox.clear"]) {
        assert.equal(actions.includes(need), true, `missing audit action ${need}: ${actions.join(",")}`);
      }
      assert.equal(fr.payload.entries[0].action, "write.delete");
      assert.equal(fr.payload.entries[0].ok, true);
      for (let i = 1; i < fr.payload.entries.length; i++) {
        assert.equal(fr.payload.entries[i - 1].atMs >= fr.payload.entries[i].atMs, true);
      }
      fr = await fcall("phonebridge_audit", { action: "write.put", limit: 5 });
      assert.equal(fr.payload.entries.length > 0, true);
      assert.equal(fr.payload.entries.every((e) => e.action.startsWith("write.put")), true);
      assert.equal(fr.text.includes(TOKEN), false, "audit output must not leak tokens");
      pass("M3 audit: write/inbox/pair events recorded newest-first, filter + limit");

      // --- write denial (phone rejects) keeps the phone unchanged
      const denyRoot = path.join(featBase, "deny-phone");
      await fsp.mkdir(path.join(denyRoot, "Documents"), { recursive: true });
      await fsp.writeFile(path.join(denyRoot, "Documents", "denied.txt"), "keep me");
      await fsp.writeFile(path.join(denyRoot, "Documents", "blocked.txt"), "blocked");
      const denyDisc = await freeUdpPort();
      const denyWriteMock = await startMockPhone(denyRoot, denyDisc, {
        name: "Deny Write Phone",
        writes: "on",
        writable: true,
        writeMode: "deny",
        securityRules: [
          { path: "/docs/denied.txt", read: "allow", write: "allow", delete: "ask" },
          { path: "/docs/blocked.txt", read: "deny", write: "deny", delete: "deny" },
          { path: "/", read: "allow", write: "allow", delete: "allow" },
        ],
        noDiscovery: true,
      });
      const denyHome2 = path.join(featBase, "deny-home");
      await fsp.mkdir(denyHome2, { recursive: true });
      const dwTransport = new StdioClientTransport({
        command: process.execPath,
        args: [path.join(PKG_DIR, "dist", "index.js")],
        cwd: PKG_DIR,
        stderr: "pipe",
        env: {
          ...process.env,
          PHONEBRIDGE_URL: denyWriteMock.url,
          PHONEBRIDGE_TOKEN: TOKEN,
          PHONEBRIDGE_WORKSPACE: featWorkspace,
          HOME: denyHome2,
          USERPROFILE: denyHome2,
        },
      });
      const dwClient = new Client({ name: "phonebridge-smoke-write-deny", version: "0.3.0" });
      await dwClient.connect(dwTransport);
      try {
        const blockedRead = await fetch(`${denyWriteMock.url}/v1/fs/read_text?path=/docs/blocked.txt`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        assert.equal(blockedRead.status, 403);
        assert.equal((await blockedRead.json()).error.code, "read_denied");
        const blockedDelete = await fetch(`${denyWriteMock.url}/v1/fs/delete`, {
          method: "POST",
          headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ path: "/docs/blocked.txt" }),
        });
        assert.equal(blockedDelete.status, 403);
        assert.equal((await blockedDelete.json()).error.code, "write_denied");
        const dwRes = await dwClient.callTool({
          name: "phonebridge_delete",
          arguments: { path: "/docs/denied.txt" },
        });
        const dwPayload = JSON.parse(dwRes.content[0].text);
        assert.equal(dwRes.isError, undefined);
        assert.equal(dwPayload.ok, false, JSON.stringify(dwPayload));
        assert.equal(dwPayload.status, "denied");
        assert.equal(await fsp.readFile(path.join(denyRoot, "Documents", "denied.txt"), "utf8"), "keep me");
        const dwAudit = await dwClient.callTool({ name: "phonebridge_audit", arguments: { action: "write.delete.denied" } });
        const dwAuditBody = JSON.parse(dwAudit.content[0].text);
        assert.equal(dwAuditBody.entries.length, 1);
        assert.equal(dwAuditBody.entries[0].ok, false);
      } finally {
        await dwClient.close();
        denyWriteMock.child.kill();
      }
      pass("file security: deny rules reject read/delete; ask denial leaves file unchanged + audit");

      // --- multi-device: two credentials with saved URLs, selectable by deviceId/name/index
      const multiHome = path.join(featBase, "multi-home");
      await fsp.mkdir(path.join(multiHome, ".phonebridge"), { recursive: true });
      const featInfo = await (await fetch(`${featMock.url}/v1/info`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
      const mainInfo = await (await fetch(`${mock.url}/v1/info`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
      await fsp.writeFile(
        path.join(multiHome, ".phonebridge", "config.json"),
        JSON.stringify(
          {
            clientId: "multi-device-smoke",
            credentials: [
              { phoneDeviceId: mainInfo.deviceId, phoneName: "Smoke Phone", phonePlatform: "mock", token: TOKEN, pairedAt: "2026-01-01T00:00:00Z", url: mock.url },
              { phoneDeviceId: featInfo.deviceId, phoneName: "Feature Phone", phonePlatform: "mock", token: TOKEN, pairedAt: "2026-01-02T00:00:00Z", url: featMock.url },
            ],
          },
          null,
          2,
        ),
      );
      const multiTransport = new StdioClientTransport({
        command: process.execPath,
        args: [path.join(PKG_DIR, "dist", "index.js")],
        cwd: PKG_DIR,
        stderr: "pipe",
        env: {
          ...process.env,
          PHONEBRIDGE_URL: "",
          PHONEBRIDGE_TOKEN: "",
          PHONEBRIDGE_WORKSPACE: featWorkspace,
          HOME: multiHome,
          USERPROFILE: multiHome,
        },
      });
      const multiClient = new Client({ name: "phonebridge-smoke-multi", version: "0.3.0" });
      await multiClient.connect(multiTransport);
      try {
        const mcall = async (name, args = {}) => {
          const res = await multiClient.callTool({ name, arguments: args });
          return { res, payload: JSON.parse(res.content[0].text), isError: res.isError === true };
        };
        let mr = await mcall("phonebridge_status", {});
        assert.equal(mr.payload.connected, true, JSON.stringify(mr.payload));
        assert.equal(mr.payload.device.name, "Smoke Phone");
        assert.equal(mr.payload.devices.length, 2);
        assert.equal(mr.payload.devices[0].current, true);
        assert.equal(mr.payload.devices[1].name, "Feature Phone");
        assert.equal(mr.payload.paired, true);
        mr = await mcall("phonebridge_list_dir", { path: "/downloads", device: "Feature Phone" });
        assert.equal(mr.payload.entries.some((e) => e.name === "NewDir" || e.name === ".phonebridge-trash"), false);
        mr = await mcall("phonebridge_status", { device: "Feature Phone" });
        assert.equal(mr.payload.device.name, "Feature Phone");
        mr = await mcall("phonebridge_list_dir", { path: "/", device: featInfo.deviceId });
        assert.deepEqual(mr.payload.entries.map((e) => e.name), ["camera", "downloads", "docs", "inbox"]);
        mr = await mcall("phonebridge_search", { query: "lines", device: "2" });
        assert.equal(mr.isError, false);
        assert.deepEqual(mr.payload.matches.map((m) => m.path), ["/docs/lines.txt"]);
        mr = await mcall("phonebridge_status", { device: "no-such-phone" });
        assert.equal(mr.isError, true);
        assert.equal(mr.payload.error.code, "unknown_device");
      } finally {
        await multiClient.close();
      }
      pass("M3 multi-device: status lists paired phones; device param routes by name/deviceId/index");

      // --- temporary share (TTL) advertises sessionExpiresAtMs and auto-stops
      const ttlRoot = path.join(featBase, "ttl-phone");
      await fsp.mkdir(path.join(ttlRoot, "Documents"), { recursive: true });
      const ttlDisc = await freeUdpPort();
      const ttlMock = await startMockPhone(ttlRoot, ttlDisc, { name: "TTL Phone", ttlMinutes: 0.03, noDiscovery: true });
      const ttlInfo = await (await fetch(`${ttlMock.url}/v1/info`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
      assert.equal(typeof ttlInfo.sessionExpiresAtMs, "number");
      assert.equal(ttlInfo.sessionExpiresAtMs > Date.now(), true);
      await new Promise((resolve) => {
        if (ttlMock.child.exitCode !== null) return resolve();
        ttlMock.child.once("exit", resolve);
        setTimeout(resolve, 5000);
      });
      assert.notEqual(ttlMock.child.exitCode, null);
      pass("M2 temporary share: sessionExpiresAtMs exposed; server stops after TTL");

      // --- pairing page (option B): local page shows code + pending status
      const pageRoot = path.join(featBase, "page-phone");
      await fsp.mkdir(path.join(pageRoot, "Documents"), { recursive: true });
      const pageDisc = await freeUdpPort();
      const pageMock = await startMockPhone(pageRoot, pageDisc, { name: "Page Phone", pairMode: "manual", noDiscovery: true });
      const pageHome = path.join(featBase, "page-home");
      await fsp.mkdir(pageHome, { recursive: true });
      const pgTransport = new StdioClientTransport({
        command: process.execPath,
        args: [path.join(PKG_DIR, "dist", "index.js")],
        cwd: PKG_DIR,
        stderr: "pipe",
        env: {
          ...process.env,
          PHONEBRIDGE_URL: pageMock.url,
          PHONEBRIDGE_TOKEN: "",
          PHONEBRIDGE_WORKSPACE: featWorkspace,
          PHONEBRIDGE_NO_BROWSER: "1",
          HOME: pageHome,
          USERPROFILE: pageHome,
        },
      });
      const pgClient = new Client({ name: "phonebridge-smoke-page", version: "0.3.0" });
      await pgClient.connect(pgTransport);
      try {
        const pgRes = await pgClient.callTool({ name: "phonebridge_pair", arguments: { waitMs: 0, openPage: true } });
        const pgPayload = JSON.parse(pgRes.content[0].text);
        assert.equal(pgPayload.paired, false, JSON.stringify(pgPayload));
        assert.equal(pgPayload.status, "pending");
        assert.equal(/^[0-9]{3} [0-9]{3}$/.test(pgPayload.code), true);
        assert.equal(pgPayload.pageUrl.startsWith("http://127.0.0.1:"), true);
        assert.equal(pgPayload.pageUrl.endsWith("/"), true);
        const pageHtml = await (await fetch(pgPayload.pageUrl)).text();
        assert.ok(pageHtml.includes("允许这台电脑访问"));
        assert.ok(pageHtml.includes("000 000"));
        const api = await (await fetch(pgPayload.pageUrl + "api/status")).json();
        assert.equal(api.status, "pending");
        assert.equal(api.code, pgPayload.code);
      } finally {
        await pgClient.close();
        pageMock.child.kill();
      }
      pass("M2 pairing page: local page serves code + live status while pending");

      // --- write disabled on the original (default) mock via MCP
      const wdHome = path.join(featBase, "wd-home");
      await fsp.mkdir(wdHome, { recursive: true });
      const wdTransport = new StdioClientTransport({
        command: process.execPath,
        args: [path.join(PKG_DIR, "dist", "index.js")],
        cwd: PKG_DIR,
        stderr: "pipe",
        env: {
          ...process.env,
          PHONEBRIDGE_URL: mock.url,
          PHONEBRIDGE_TOKEN: TOKEN,
          PHONEBRIDGE_WORKSPACE: featWorkspace,
          HOME: wdHome,
          USERPROFILE: wdHome,
        },
      });
      const wdClient = new Client({ name: "phonebridge-smoke-write-disabled", version: "0.3.0" });
      await wdClient.connect(wdTransport);
      try {
        const wdRes = await wdClient.callTool({
          name: "phonebridge_push",
          arguments: { localPath: "push-src/hello.txt", path: "/docs/x.txt" },
        });
        const wdPayload = JSON.parse(wdRes.content[0].text);
        assert.equal(wdRes.isError, true);
        assert.equal(wdPayload.error.code, "not_writable");
        assert.match(wdPayload.error.hint, /read-only|允许写入/);
      } finally {
        await wdClient.close();
      }
      pass("M3 push against read-only root -> not_writable with hint");

      // --- folder permission modes: read ask (202 → phone approval → retry) / deny
      const permRoot = path.join(featBase, "perm-phone");
      await fsp.mkdir(path.join(permRoot, "Documents"), { recursive: true });
      await fsp.writeFile(path.join(permRoot, "Documents", "perm.txt"), "permission ok\n", "utf8");
      const permAskMock = await startMockPhone(permRoot, await freeUdpPort(), {
        name: "Read Ask Phone",
        readMode: "ask",
        index: "off",
        noDiscovery: true,
      });
      const permAskHome = path.join(featBase, "perm-ask-home");
      await fsp.mkdir(permAskHome, { recursive: true });
      const paTransport = new StdioClientTransport({
        command: process.execPath,
        args: [path.join(PKG_DIR, "dist", "index.js")],
        cwd: PKG_DIR,
        stderr: "pipe",
        env: {
          ...process.env,
          PHONEBRIDGE_URL: permAskMock.url,
          PHONEBRIDGE_TOKEN: TOKEN,
          PHONEBRIDGE_WORKSPACE: featWorkspace,
          HOME: permAskHome,
          USERPROFILE: permAskHome,
        },
      });
      const paClient = new Client({ name: "phonebridge-smoke-read-ask", version: "0.3.0" });
      await paClient.connect(paTransport);
      try {
        // list → 202 pending → auto-approved on mock → retry with lease → 200
        const listRes = await paClient.callTool({ name: "phonebridge_list_dir", arguments: { path: "/docs" } });
        const listText = listRes.content?.[0]?.text ?? "";
        assert.notEqual(listRes.isError, true, listText);
        const listPayload = JSON.parse(listText);
        assert.equal(listPayload.entries.some((e) => e.name === "perm.txt"), true, listText);
        // 同一文件夹后续读取在租约内不再弹窗（stat + read_text 直接成功）
        const statRes = await paClient.callTool({ name: "phonebridge_stat", arguments: { path: "/docs/perm.txt" } });
        assert.notEqual(statRes.isError, true, statRes.content?.[0]?.text ?? "");
        const readRes = await paClient.callTool({ name: "phonebridge_read_text", arguments: { path: "/docs/perm.txt" } });
        const readText = readRes.content?.[0]?.text ?? "";
        assert.notEqual(readRes.isError, true, readText);
        assert.equal(JSON.parse(readText).text, "permission ok\n");
        // fetch（内容流同样透明处理 202）
        const fetchRes = await paClient.callTool({ name: "phonebridge_fetch", arguments: { path: "/docs/perm.txt", dest: "perm/perm.txt" } });
        const fetchText = fetchRes.content?.[0]?.text ?? "";
        assert.notEqual(fetchRes.isError, true, fetchText);
        assert.equal(await fsp.readFile(path.join(featWorkspace, "perm", "perm.txt"), "utf8"), "permission ok\n");
      } finally {
        await paClient.close().catch(() => undefined);
        permAskMock.child.kill();
      }
      pass("permission read=ask: MCP reads transparently through phone approval (202 → poll → retry) incl. fetch stream");

      const permDenyMock = await startMockPhone(permRoot, await freeUdpPort(), {
        name: "Read Deny Phone",
        readMode: "deny",
        index: "off",
        noDiscovery: true,
      });
      const permDenyHome = path.join(featBase, "perm-deny-home");
      await fsp.mkdir(permDenyHome, { recursive: true });
      const pdTransport = new StdioClientTransport({
        command: process.execPath,
        args: [path.join(PKG_DIR, "dist", "index.js")],
        cwd: PKG_DIR,
        stderr: "pipe",
        env: {
          ...process.env,
          PHONEBRIDGE_URL: permDenyMock.url,
          PHONEBRIDGE_TOKEN: TOKEN,
          PHONEBRIDGE_WORKSPACE: featWorkspace,
          HOME: permDenyHome,
          USERPROFILE: permDenyHome,
        },
      });
      const pdClient = new Client({ name: "phonebridge-smoke-read-deny", version: "0.3.0" });
      await pdClient.connect(pdTransport);
      try {
        const denyRes = await pdClient.callTool({ name: "phonebridge_list_dir", arguments: { path: "/docs" } });
        assert.equal(denyRes.isError, true);
        const denyPayload = JSON.parse(denyRes.content[0].text);
        assert.equal(denyPayload.error.code, "read_denied");
      } finally {
        await pdClient.close().catch(() => undefined);
        permDenyMock.child.kill();
      }
      pass("permission read=deny: MCP read fails fast with read_denied");
    } finally {
      await featClient.close().catch(() => undefined);
      featMock.child.kill();
    }

    console.log(`\nSMOKE OK — ${checks} checks passed`);
    void serverLog;
  } finally {
    try {
      await client?.close();
    } catch {}
    try {
      await discClient?.close();
    } catch {}
    try {
      await bleClient?.close();
    } catch {}
    try {
      await p2pClient?.close();
    } catch {}
    try {
      await directP2pClient?.close();
    } catch {}
    try {
      await bareClient?.close();
    } catch {}
    try {
      mock?.child.kill();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error("\nSMOKE FAILED:", err);
  process.exitCode = 1;
});
