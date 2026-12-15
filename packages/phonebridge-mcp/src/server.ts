import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { PhoneBridgeConfig } from "./config.js";
import { scanBle } from "./link/ble.js";
import { discoverPhones } from "./link/discovery.js";
import { readGattInfo, type P2pGattInfo } from "./link/gatt.js";
import { PhoneBridgeClient, PhoneBridgeError } from "./link/link.js";
import { joinP2p, releaseP2p } from "./link/p2p.js";
import { fetchToWorkspace } from "./workspace.js";

type LinkVia = "configured" | "udp" | "ble-p2p" | "p2p" | "ble";

export const SERVER_NAME = "phonebridge-mcp";
export const SERVER_VERSION = "0.1.0";

interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

const ok = (payload: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
});

function hintFor(code: string): string | undefined {
  switch (code) {
    case "not_configured":
      return "Set PHONEBRIDGE_TOKEN in the MCP server config (env), or create ~/.phonebridge/config.json with {\"token\":\"...\"}. PHONEBRIDGE_URL is optional: when omitted, phonebridge-mcp finds the phone automatically on the local network.";
    case "no_device":
      return "No phone answered discovery. Make sure the PhoneBridge app service is running and the app is allowed to run in the background. On the same Wi-Fi or hotspot UDP broadcast finds it; on different networks the PC reads the phone's BLE advert + GATT connection info (phone: Bluetooth on, Wi-Fi P2P enabled in the app; PC: Bluetooth adapter) and joins its Wi-Fi Direct group, or joins Wi-Fi Direct directly when the PC has no Bluetooth (Windows + Wi-Fi Direct capable adapter). You can also set PHONEBRIDGE_URL explicitly.";
    case "unreachable":
      return "Check that the PhoneBridge app is running on the phone and the token is current; when discovery picked an address you cannot reach (cross-subnet Wi-Fi, AP isolation), enable Wi-Fi P2P in the app so the PC can join the phone's Wi-Fi Direct group instead. Call phonebridge_status to inspect.";
    case "unauthorized":
      return "The phone rejected the token. Copy the current token from the PhoneBridge app into PHONEBRIDGE_TOKEN (or ~/.phonebridge/config.json).";
    case "not_found":
      return "Path does not exist. Call phonebridge_list_dir on the parent directory, or phonebridge_status to see the shared roots.";
    case "not_text":
    case "too_large":
      return "Content is not returned inline. Use phonebridge_fetch to download it into the workspace and work on the returned localPath with local file tools.";
    case "invalid_path":
    case "invalid_dest":
      return "Use virtual absolute paths like /files/Download (see phonebridge_status roots). For phonebridge_fetch, dest must stay inside the workspace.";
    default:
      return undefined;
  }
}

const fail = (err: unknown): ToolResult => {
  let code = "internal";
  let message = err instanceof Error ? err.message : String(err);
  if (err instanceof PhoneBridgeError) code = err.code;
  const hint = hintFor(code);
  const payload = { error: { code, message, ...(hint ? { hint } : {}) } };
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: true };
};

export function createPhoneServer(config: PhoneBridgeConfig): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  /** Fixed client when PHONEBRIDGE_URL is configured. */
  const fixedClient = config.url && config.token ? new PhoneBridgeClient(config.url, config.token) : null;
  /** Cached client resolved through UDP broadcast or BLE scan (PHONEBRIDGE_URL omitted). */
  let discovered: { client: PhoneBridgeClient; via: LinkVia; at: number } | null = null;

  const requireLink = async (): Promise<{ client: PhoneBridgeClient; via: LinkVia }> => {
    if (fixedClient) return { client: fixedClient, via: "configured" };
    if (!config.token) {
      throw new PhoneBridgeError("not_configured", "PHONEBRIDGE_TOKEN is not configured for phonebridge-mcp");
    }
    if (discovered && Date.now() - discovered.at < 60_000) {
      return { client: discovered.client, via: discovered.via };
    }
    // ① UDP broadcast: same L2 segment (same Wi-Fi / hotspot).
    const udp = await discoverPhones({ port: config.discoveryPort });
    if (udp.length > 0) {
      const client = new PhoneBridgeClient(udp[0].address, config.token);
      discovered = { client, via: "udp", at: Date.now() };
      return { client, via: "udp" };
    }

    // ② BLE rendezvous: scan advert → read GATT connection info → join the phone's P2P group.
    let gattError: string | undefined;
    let p2pError = "not tried";
    const ble = await scanBle({ scanner: config.bleScanner });
    const bleError = ble.error ?? "no matching advertisement";
    if (ble.phones.length > 0) {
      const advert = ble.phones[0];
      let gattInfo: P2pGattInfo | undefined;
      if (advert.p2pReady && advert.btAddress) {
        const gatt = await readGattInfo({ helper: config.gattHelper, address: advert.btAddress });
        if (gatt.info) gattInfo = gatt.info;
        else gattError = gatt.error ?? "GATT read failed";
      }
      // Join P2P when GATT confirms the group is ready; if GATT info is unusable
      // (helper failed / not available), still try when the advert says P2P is ready.
      const shouldTryP2p = config.p2pEnabled && advert.p2pReady === true && (gattInfo ? gattInfo.ready : true);
      if (shouldTryP2p) {
        const joined = await joinP2p({
          helper: config.p2pHelper,
          deviceName: gattInfo?.p2pDeviceName?.trim() || config.p2pDevice,
        });
        if (joined.phone) {
          const client = new PhoneBridgeClient(joined.phone.address, config.token);
          const via: LinkVia = gattInfo?.ready ? "ble-p2p" : "p2p";
          discovered = { client, via, at: Date.now() };
          return { client, via };
        }
        p2pError = joined.error ?? "join failed";
      } else if (!config.p2pEnabled) {
        p2pError = "disabled";
      } else if (gattError) {
        p2pError = "not attempted: " + gattError;
      } else if (gattInfo?.ready === false) {
        p2pError = "not attempted: phone reported P2P not ready";
      }
      // Fallback: use the address carried in the advert directly (no P2P).
      const client = new PhoneBridgeClient(advert.address, config.token);
      discovered = { client, via: "ble", at: Date.now() };
      return { client, via: "ble" };
    }

    // ③ No BLE advert (e.g. this PC has no Bluetooth): join Wi-Fi Direct directly by name.
    if (config.p2pEnabled) {
      const joined = await joinP2p({ helper: config.p2pHelper, deviceName: config.p2pDevice });
      if (joined.phone) {
        const client = new PhoneBridgeClient(joined.phone.address, config.token);
        discovered = { client, via: "p2p", at: Date.now() };
        return { client, via: "p2p" };
      }
      p2pError = joined.error ?? "join failed";
    }

    throw new PhoneBridgeError(
      "no_device",
      `no PhoneBridge device found: UDP broadcast on port ${config.discoveryPort} got no reply; BLE rendezvous: ${bleError}${
        gattError ? ` (GATT: ${gattError})` : ""
      }; Wi-Fi Direct: ${p2pError}`,
    );
  };

  /** Resolve the link, run fn, and drop the discovery cache when the phone is gone. */
  const withLink = async <T>(fn: (link: PhoneBridgeClient) => Promise<T>): Promise<T> => {
    try {
      const { client } = await requireLink();
      return await fn(client);
    } catch (err) {
      if (err instanceof PhoneBridgeError && err.code === "unreachable") {
        discovered = null;
        releaseP2p();
      }
      throw err;
    }
  };

  const linkMode = (): string => (config.url ? "configured" : config.token ? "discovery" : "none");

  server.registerTool(
    "phonebridge_status",
    {
      title: "Phone link status",
      description:
        "Check whether the phone is reachable and report device info, the shared roots (virtual paths accepted by the other phonebridge_* tools) and the local workspace directory where phonebridge_fetch saves files. Call this first. When PHONEBRIDGE_URL is not configured the phone is located automatically on the local network.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const { client: link, via } = await requireLink();
        const info = await link.getInfo();
        return ok({
          connected: true,
          protoVersion: info.protoVersion,
          device: { id: info.deviceId, name: info.deviceName, platform: info.platform },
          roots: info.roots.map((r) => ({ path: r.path, name: r.name })),
          limits: info.limits,
          workspace: config.workspace,
          link: { url: link.target, mode: linkMode(), via },
        });
      } catch (err) {
        if (
          err instanceof PhoneBridgeError &&
          (err.code === "unreachable" || err.code === "no_device" || err.code === "not_configured")
        ) {
          if (err.code === "unreachable") {
            discovered = null;
            releaseP2p();
          }
          return ok({
            connected: false,
            error: { code: err.code, message: err.message, hint: hintFor(err.code) },
            workspace: config.workspace,
            link: { url: fixedClient?.target ?? null, mode: linkMode(), via: null },
          });
        }
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_list_dir",
    {
      title: "List a phone directory",
      description:
        "List entries of a directory on the phone. Paths are virtual absolute paths: '/' lists the shared roots; other paths look like /files/Download. Entries are sorted directories first, then by name. Returns at most `limit` entries plus `nextOffset` (null when done) for paging.",
      inputSchema: {
        path: z.string().min(1).describe("Virtual absolute path, e.g. '/' or '/files/Download'"),
        offset: z.number().int().min(0).optional().describe("Pagination offset, taken from a previous nextOffset"),
        limit: z.number().int().min(1).max(1000).optional().describe("Max entries to return (default 200)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path, offset, limit }) => {
      try {
        return ok(await withLink((l) => l.listDir(path, { offset, limit })));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_stat",
    {
      title: "Stat a phone path",
      description: "Get metadata (kind, size, mtime, mime) for one file or directory on the phone, given a virtual absolute path.",
      inputSchema: {
        path: z.string().min(1).describe("Virtual absolute path, e.g. '/', '/files' or '/files/Download/a.pdf'"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path }) => {
      try {
        return ok(await withLink((l) => l.stat(path)));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_search",
    {
      title: "Search phone files by name",
      description:
        "Case-insensitive substring search over file and directory names on the phone. Optionally narrow with `root` (virtual directory path) and `kind`. Bounded on the phone side (timeout + visited-node cap); `truncated: true` means results may be incomplete.",
      inputSchema: {
        query: z.string().min(1).describe("Substring of the file or directory name"),
        root: z.string().min(1).optional().describe("Virtual directory to start from (default '/')"),
        kind: z.enum(["any", "file", "dir"]).optional().describe("Restrict to files or directories (default any)"),
        limit: z.number().int().min(1).max(500).optional().describe("Max matches (default 50)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, root, kind, limit }) => {
      try {
        return ok(await withLink((l) => l.search({ query, root, kind, limit })));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_read_text",
    {
      title: "Read a short text file from the phone",
      description:
        "Read UTF-8 text inline from a phone file. Only for short text: files above 1 MiB are rejected (too_large), and binary content is rejected (not_text). On either error, use phonebridge_fetch instead. Supports byte offset/limit for paging.",
      inputSchema: {
        path: z.string().min(1).describe("Virtual absolute path of the file"),
        offset: z.number().int().min(0).optional().describe("Byte offset to start from (default 0)"),
        limit: z.number().int().min(1).max(262144).optional().describe("Max bytes to return (default 65536)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path, offset, limit }) => {
      try {
        return ok(await withLink((l) => l.readText(path, { offset, limit })));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_fetch",
    {
      title: "Download a phone file into the workspace",
      description:
        "Stream a file from the phone into phonebridge-mcp's local workspace and return { localPath, size, sha256, source }. Use this for any binary file and for large text files, then work on localPath with normal local file tools instead of pulling bytes into context. `dest` is optional and confined to the workspace; omit it to store under <workspace>/<deviceId>/<virtual path>.",
      inputSchema: {
        path: z.string().min(1).describe("Virtual absolute path of the file on the phone"),
        dest: z.string().min(1).optional().describe("Optional destination inside the workspace, e.g. 'imports/photo.jpg'"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path, dest }) => {
      try {
        const result = await withLink(async (l) => {
          const info = await l.getInfo();
          return fetchToWorkspace(l, path, {
            workspace: config.workspace,
            deviceId: info.deviceId,
            dest,
            maxBytes: config.maxFetchBytes,
          });
        });
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    },
  );

  return server;
}
