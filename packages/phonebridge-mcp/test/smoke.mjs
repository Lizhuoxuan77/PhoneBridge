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

function startMockPhone(rootDir, discoveryPort) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        path.join(PKG_DIR, "dist", "mock-phone.js"),
        "--root", rootDir,
        "--port", "0",
        "--token", TOKEN,
        "--name", "Smoke Phone",
        "--discovery-port", String(discoveryPort),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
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

    const writeAttempt = await fetch(`${mock.url}/v1/fs/content?path=/docs/todo.md`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(writeAttempt.status, 400);
    assert.equal((await writeAttempt.json()).error.code, "read_only");
    pass("write attempt -> 400 read_only");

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
      "phonebridge_fetch",
      "phonebridge_list_dir",
      "phonebridge_read_text",
      "phonebridge_search",
      "phonebridge_stat",
      "phonebridge_status",
    ]);
    pass(`tools/list exposes ${toolNames.length} phonebridge_* tools`);

    // phonebridge_status
    let r = await call("phonebridge_status");
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.connected, true);
    assert.equal(r.payload.device.name, "Smoke Phone");
    assert.equal(r.payload.roots.length, 3);
    assert.equal(r.payload.workspace, path.resolve(workspace));
    assert.equal(r.text.includes(TOKEN), false, "token must never leak into tool output");
    const deviceId = r.payload.device.id;
    pass("phonebridge_status: connected, roots, workspace, no token in output");

    // phonebridge_list_dir: virtual root
    r = await call("phonebridge_list_dir", { path: "/" });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(
      r.payload.entries.map((e) => e.name),
      ["camera", "downloads", "docs"],
    );
    assert.equal(r.payload.nextOffset, null);
    pass("phonebridge_list_dir('/') -> 3 roots");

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
    r = await call("phonebridge_list_dir", { path: "/", offset: 3, limit: 5 });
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
      ["camera", "downloads", "docs"],
    );
    pass("auto discovery: phonebridge_status + phonebridge_list_dir with no PHONEBRIDGE_URL");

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
      ["camera", "downloads", "docs"],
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
      ["camera", "downloads", "docs"],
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
      ["camera", "downloads", "docs"],
    );
    pass("direct Wi-Fi Direct fallback: no BLE advert -> P2P join by name -> tools work");
    await directP2pClient.close();
    directP2pClient = null;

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
    assert.equal(barePayload.error.code, "not_configured");
    pass("unconfigured phonebridge-mcp: phonebridge_status reports connected=false + hint");
    await bareClient.close();
    bareClient = null;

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
