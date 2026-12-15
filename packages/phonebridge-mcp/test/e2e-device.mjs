// 对真实手机/模拟器运行中的 PhoneBridge 做 MCP 端到端验证（电脑端工具链路）。
// 前置：手机端服务已启动；端口可从本机访问（同一 Wi-Fi 用手机 IP，模拟器可 hdc fport tcp:18787 tcp:8787）。
// 用法：
//   PHONEBRIDGE_URL=http://127.0.0.1:18787 PHONEBRIDGE_TOKEN=<App 上显示的令牌> node test/e2e-device.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const URL_ = process.env.PHONEBRIDGE_URL;
const TOKEN = process.env.PHONEBRIDGE_TOKEN;
if (!URL_ || !TOKEN) {
  console.error("需要设置 PHONEBRIDGE_URL 与 PHONEBRIDGE_TOKEN");
  process.exit(2);
}
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pb-e2e-ws-"));
let checks = 0;
const pass = (label) => {
  checks++;
  console.log(`  ok  ${label}`);
};
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(PKG_DIR, "dist", "index.js")],
  cwd: PKG_DIR,
  stderr: "pipe",
  env: {
    ...process.env,
    PHONEBRIDGE_URL: URL_,
    PHONEBRIDGE_TOKEN: TOKEN,
    PHONEBRIDGE_WORKSPACE: workspace,
    PHONEBRIDGE_P2P: "off",
  },
});
let serverLog = "";
transport.stderr?.on("data", (d) => (serverLog += d));
const client = new Client({ name: "phonebridge-e2e-device", version: "0.1.0" });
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

try {
  // status
  let r = await call("phonebridge_status");
  assert.equal(r.isError, false, r.text);
  assert.equal(r.payload.connected, true, JSON.stringify(r.payload));
  assert.equal(r.payload.link.via, "configured");
  assert.ok(r.payload.device.platform === "harmony" || r.payload.device.platform === "android", "platform: " + r.payload.device.platform);
  assert.equal(r.text.includes(TOKEN), false, "token must never leak");
  const dev = r.payload.device;
  pass(`phonebridge_status: connected, device=${dev.id} (${dev.name}, ${dev.platform}), roots=${r.payload.roots.map((x) => x.path).join(",")}`);

  // list
  r = await call("phonebridge_list_dir", { path: "/" });
  assert.equal(r.isError, false, r.text);
  assert.ok(r.payload.entries.length >= 1);
  const rootPaths = r.payload.entries.map((e) => e.path);
  const filesRoot = rootPaths.find((p) => p === "/files");
  assert.ok(filesRoot, "expected /files root, got " + rootPaths.join(","));
  pass(`phonebridge_list_dir / -> ${rootPaths.join(", ")}`);

  r = await call("phonebridge_list_dir", { path: "/files" });
  assert.equal(r.isError, false, r.text);
  const files = r.payload.entries;
  assert.ok(files.length >= 1, "expected at least one shared file");
  pass(`phonebridge_list_dir /files -> ${files.length} entries (${files.map((e) => e.name).slice(0, 3).join(", ")})`);

  // stat
  const target = files.find((e) => !e.name.toLowerCase().endsWith(".pdf")) || files[0];
  r = await call("phonebridge_stat", { path: target.path });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.payload.name, target.name);
  assert.equal(r.payload.size, target.size);
  pass(`phonebridge_stat ${target.path} -> kind=${r.payload.kind} size=${r.payload.size} mime=${r.payload.mime}`);

  // search
  r = await call("phonebridge_search", { query: target.name.slice(0, 3), kind: "file", limit: 10 });
  assert.equal(r.isError, false, r.text);
  assert.ok(r.payload.matches.some((m) => m.path === target.path));
  pass(`phonebridge_search -> ${r.payload.matches.length} matches, visited=${r.payload.visited}`);

  // read_text
  r = await call("phonebridge_read_text", { path: target.path });
  if (r.isError) {
    assert.equal(r.payload?.error?.code, "not_text", r.text);
    pass(`phonebridge_read_text ${target.path} -> not_text (binary), as expected`);
  } else {
    assert.equal(typeof r.payload.text, "string");
    pass(`phonebridge_read_text ${target.path} -> ${r.payload.bytesRead}/${r.payload.totalSize} bytes`);
  }

  // fetch binary
  const full = await fetch(`${URL_}/v1/fs/content?path=${encodeURIComponent(target.path)}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(full.status, 200);
  const fullBytes = Buffer.from(await full.arrayBuffer());
  assert.equal(fullBytes.length, target.size);
  assert.equal(sha256(fullBytes), await (async () => createHash("sha256").update(fullBytes).digest("hex"))());
  r = await call("phonebridge_fetch", { path: target.path });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.payload.size, target.size);
  assert.equal(r.payload.sha256, sha256(fullBytes));
  assert.ok(fs.existsSync(r.payload.localPath), "fetched file should exist in workspace");
  assert.equal(sha256(fs.readFileSync(r.payload.localPath)), r.payload.sha256);
  pass(`phonebridge_fetch ${target.path} -> ${r.payload.localPath} (${r.payload.size} B, sha256 ${r.payload.sha256.slice(0, 12)}… verified)`);

  // fetch a PDF ensures Range/stream path on bigger binary if available
  const pdf = files.find((e) => e.name.toLowerCase().endsWith(".pdf"));
  if (pdf) {
    r = await call("phonebridge_fetch", { path: pdf.path, dest: "nested/dir/" + pdf.name });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.payload.size, pdf.size);
    pass(`phonebridge_fetch(pdf, dest=nested/dir/…) -> ${r.payload.size} B sha256=${r.payload.sha256.slice(0, 12)}…`);
    assert.ok(r.payload.localPath.startsWith(path.join(workspace, "nested", "dir")), "dest honored");
  }

  // write attempt stays read_only
  const del = await fetch(`${URL_}/v1/fs/content?path=${encodeURIComponent(target.path)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(del.status, 400);
  assert.equal((await del.json()).error.code, "read_only");
  pass("DELETE -> 400 read_only");

  console.log(`\nE2E device test passed: ${checks} checks (workspace: ${workspace})`);
} finally {
  await client.close().catch(() => {});
  fs.rmSync(workspace, { recursive: true, force: true });
}
