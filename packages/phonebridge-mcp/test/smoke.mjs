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

    const writeAttempt = await fetch(`${mock.url}/v1/fs/content?path=/docs/todo.md`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: Buffer.from("nope"),
    });
    assert.equal(writeAttempt.status, 403);
    assert.equal((await writeAttempt.json()).error.code, "write_disabled");
    pass("write attempt with writes disabled -> 403 write_disabled");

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
      "phonebridge_control",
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
      pass("M3 push: approval, sha256, overwrite guard, read-only root rejected, missing source");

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
      const denyDisc = await freeUdpPort();
      const denyWriteMock = await startMockPhone(denyRoot, denyDisc, {
        name: "Deny Write Phone",
        writes: "on",
        writable: true,
        writeMode: "deny",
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
        const dwRes = await dwClient.callTool({
          name: "phonebridge_push",
          arguments: { localPath: "push-src/hello.txt", path: "/docs/denied.txt" },
        });
        const dwPayload = JSON.parse(dwRes.content[0].text);
        assert.equal(dwRes.isError, undefined);
        assert.equal(dwPayload.ok, false, JSON.stringify(dwPayload));
        assert.equal(dwPayload.status, "denied");
        assert.equal(fs.existsSync(path.join(denyRoot, "Documents", "denied.txt")), false);
        const dwAudit = await dwClient.callTool({ name: "phonebridge_audit", arguments: { action: "write.put.denied" } });
        const dwAuditBody = JSON.parse(dwAudit.content[0].text);
        assert.equal(dwAuditBody.entries.length, 1);
        assert.equal(dwAuditBody.entries[0].ok, false);
      } finally {
        await dwClient.close();
        denyWriteMock.child.kill();
      }
      pass("M3 write denied on phone: ok=false status=denied, no file created, audit write.put.denied");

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
        assert.equal(wdPayload.error.code, "write_disabled");
        assert.match(wdPayload.error.hint, /允许电脑写入/);
      } finally {
        await wdClient.close();
      }
      pass("M3 push against writes-disabled phone -> write_disabled with hint");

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
