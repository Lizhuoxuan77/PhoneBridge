#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createPhoneServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const server = createPhoneServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const target =
    config.url ?? (config.p2pEnabled ? "auto (UDP → BLE 会合 → P2P)" : "auto (UDP → BLE 地址)");
  console.error(`[phonebridge-mcp] ready (target: ${target}, workspace: ${config.workspace})`);
}

main().catch((err: unknown) => {
  console.error("[phonebridge-mcp] fatal:", err);
  process.exit(1);
});
