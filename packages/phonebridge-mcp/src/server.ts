import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureClientId, saveCredential, type PhoneBridgeConfig, type StoredCredential, type TokenSource } from "./config.js";
import { scanBle } from "./link/ble.js";
import { discoverPhones } from "./link/discovery.js";
import { readGattInfo, type P2pGattInfo } from "./link/gatt.js";
import {
  PhoneBridgeClient,
  PhoneBridgeError,
  type ApprovalResult,
  type Entry,
  type SearchResult,
  type ScreenOptions,
  type ScreenSnapshot,
  type WriteSubmitResult,
} from "./link/link.js";
import { decryptSealedToken, pollPairing, requestPairing, type PairingSession, type PairStatusResult } from "./link/pairing.js";
import { joinP2p, releaseP2p } from "./link/p2p.js";
import { startPairPage, type PairPageHandle } from "./pair-page.js";
import { AgentSessionManager, validateControlCommand, type AgentControlAction } from "./agent-session.js";
import { CastManager } from "./cast.js";
import type { AgentFlowStep } from "./agent-flow.js";
import { projectScreen, type ProjectedScreenSnapshot, type ScreenViewOptions } from "./agent-screen.js";
import {
  extractZipToWorkspace,
  fetchToWorkspace,
  resolveLocalSource,
  resolveWorkspaceDir,
  safeLocalSegment,
} from "./workspace.js";

type LinkVia = "configured" | "udp" | "ble-p2p" | "p2p" | "ble";

export const SERVER_NAME = "phonebridge-mcp";
export const SERVER_VERSION = "0.3.0";

interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface ImageToolResult {
  [key: string]: unknown;
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
}

const screenMeta = (snap: ScreenSnapshot): ScreenSnapshot => ({
  ...snap,
  screenshot: snap.screenshot ? {
    mime: snap.screenshot.mime,
    width: snap.screenshot.width,
    height: snap.screenshot.height,
    bytes: snap.screenshot.bytes,
  } : null,
});

const withScreens = (payload: unknown, screens: Array<ScreenSnapshot | null | undefined>): ToolResult => {
  const content: ImageToolResult["content"] = [{ type: "text", text: JSON.stringify(payload, null, 2) }];
  for (const snap of screens) {
    const shot = snap?.screenshot;
    if (shot?.data) content.push({ type: "image", data: shot.data, mimeType: shot.mime });
  }
  return { content } as ToolResult;
};

const compactScreenMeta = (snap: ScreenSnapshot, limit = 30) => {
  const projected = snap as Partial<ProjectedScreenSnapshot>;
  return {
    capturedAtMs: snap.capturedAtMs,
    platform: snap.platform,
    width: snap.width,
    height: snap.height,
    orientation: snap.orientation,
    packageName: snap.packageName,
    activity: snap.activity,
    title: snap.title,
    nodeCount: snap.nodeCount,
    nodesTruncated: snap.nodesTruncated,
    accessibility: snap.accessibility,
    errors: snap.errors,
    nodes: projected.projection ? snap.nodes.slice(0, limit) : snap.nodes.filter((node) =>
      node.clickable || node.longClickable || node.editable || node.scrollable ||
      node.focused || node.selected || node.text || node.desc || node.hint
    ).slice(0, limit),
    ...(projected.projection ? { projection: projected.projection, removedNodes: projected.removedNodes } : {}),
    screenshot: snap.screenshot ? {
      mime: snap.screenshot.mime,
      width: snap.screenshot.width,
      height: snap.screenshot.height,
      bytes: snap.screenshot.bytes,
    } : null,
  };
};

const CONTROL_COMMAND_SHAPE = {
  action: z.enum(["tap", "long_press", "swipe", "key", "set_text"]).describe("Control action to execute"),
  x: z.number().min(0).max(20_000).optional().describe("Start X in physical screen pixels; required for tap/long_press/swipe"),
  y: z.number().min(0).max(20_000).optional().describe("Start Y in physical screen pixels; required for tap/long_press/swipe"),
  x2: z.number().min(0).max(20_000).optional().describe("End X in physical screen pixels; required for swipe"),
  y2: z.number().min(0).max(20_000).optional().describe("End Y in physical screen pixels; required for swipe"),
  durationMs: z.number().int().min(50).max(10_000).optional().describe("Gesture duration in milliseconds"),
  key: z.enum(["back", "home", "recents", "notifications", "quick_settings"]).optional().describe("System key; required when action=key"),
  text: z.string().max(4096).optional().describe("Replacement text for the focused editable input; required when action=set_text"),
};

const FLOW_TARGET_SCHEMA = z.object({
  viewId: z.string().min(1).optional(),
  text: z.string().optional(),
  desc: z.string().optional(),
  hint: z.string().optional(),
  pkg: z.string().min(1).optional(),
  cls: z.string().min(1).optional(),
  clickable: z.boolean().optional(),
  editable: z.boolean().optional(),
  enabled: z.boolean().optional(),
  visible: z.boolean().optional(),
  focused: z.boolean().optional(),
  selected: z.boolean().optional(),
});
const FLOW_CONDITION_SHAPE = {
  packageName: z.string().min(1).optional(),
  activity: z.string().min(1).optional(),
  activitySuffix: z.string().min(1).optional(),
  target: FLOW_TARGET_SCHEMA.optional(),
  stable: z.boolean().optional().describe("Require two consecutive matching, unchanged UI tree samples"),
  absent: z.boolean().optional().describe("Match target absence instead of presence; requires target"),
  stableFrames: z.number().int().min(1).max(20).optional().describe("Consecutive matching, unchanged samples required (overrides stable)"),
  idleTimeoutMs: z.number().int().min(0).max(30_000).optional().describe("Target-only wait: stop after this many ms without tree/event progress (default 1000, 0 disables)"),
};
const SCREEN_VIEW_SHAPE = {
  clickableOnly: z.boolean().optional().describe("Return only actionable nodes in model output (default false)"),
  includeWindows: z.boolean().optional().describe("Include window metadata in model output (default true)"),
  nodes: z.enum(["all", "changed"]).optional().describe("all returns the current tree; changed returns nodes changed since the previous snapshot returned on this device"),
};
const SCREEN_OPTIONS_SHAPE = {
  includeImage: z.boolean().optional(),
  maxEdge: z.number().int().min(320).max(2048).optional(),
  maxNodes: z.number().int().min(1).max(1000).optional(),
  ...SCREEN_VIEW_SHAPE,
};
const WAIT_CONDITION_SHAPE = {
  ...FLOW_CONDITION_SHAPE,
  timeoutMs: z.number().int().min(1).max(30_000).optional(),
  pollMs: z.number().int().min(25).max(5_000).optional(),
};
const ok = (payload: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
});

const okStructured = (payload: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  structuredContent: payload,
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function hintFor(code: string): string | undefined {
  switch (code) {
    case "pairing_required":
      return "This PC is not paired (or its pairing was revoked on the phone). Call phonebridge_pair: the phone shows an approval dialog with a 6-digit code, the user taps Allow, and the credential is stored automatically. No token copying is needed. A manual PHONEBRIDGE_TOKEN/PHONEBRIDGE_URL setup still works for mock-phone / headless use.";
    case "pairing_busy":
      return "The phone already has too many pending pairing requests. Approve or deny them on the phone, then call phonebridge_pair again.";
    case "sas_mismatch":
    case "pairing_failed":
      return "Pairing failed its code/token check. Call phonebridge_pair again and make sure the PC and phone show the same 6-digit code before tapping Allow.";
    case "no_device":
      return "No phone answered discovery. Make sure the PhoneBridge app service is running and the app is allowed to run in the background. The app prepares Wi-Fi P2P automatically: on the same Wi-Fi or hotspot UDP broadcast finds it; on different networks the PC reads the phone's BLE advert + GATT connection info (phone: Bluetooth and Wi-Fi on, nearby-device permission granted; PC: Bluetooth adapter) and joins its Wi-Fi Direct group, or joins Wi-Fi Direct directly when the PC has no Bluetooth (Windows + Wi-Fi Direct capable adapter). You can also set PHONEBRIDGE_URL explicitly.";
    case "unreachable":
      return "Check that the PhoneBridge app is running, Wi-Fi is on and nearby-device permission is granted. Wi-Fi P2P is prepared automatically; after an old LAN address becomes unreachable, retry so the PC can rediscover the phone and join its Wi-Fi Direct group. Call phonebridge_status to inspect.";
    case "unauthorized":
      return "The phone rejected this credential. If this PC was unpaired on the phone, call phonebridge_pair to pair again. If you configured PHONEBRIDGE_TOKEN manually, copy the current token from the app's Advanced section.";
    case "unknown_device":
      return "No paired phone matches the device parameter. Call phonebridge_status to list paired phones (use deviceId, name substring or 1-based index).";
    case "not_found":
      return "Path does not exist. Call phonebridge_list_dir on the parent directory, or phonebridge_status to see the shared roots.";
    case "not_image":
      return "File is not an image (or the phone could not render a thumbnail). Use phonebridge_fetch to download it and inspect it locally.";
    case "not_text":
    case "too_large":
      return "Content is not returned inline. Use phonebridge_fetch to download it into the workspace and work on the returned localPath with local file tools.";
    case "invalid_path":
    case "invalid_dest":
      return "Use virtual absolute paths like /camera/DCIM/Camera/IMG_0001.jpg (see phonebridge_status roots). For fetch, dest/destDir must stay inside the workspace.";
    case "write_disabled":
      return "Writes are disabled on the phone. Enable 「允许电脑写入」 in the app's 高级 (Advanced) section, then retry. Read-only tools keep working.";
    case "not_writable":
      return "This shared root is read-only on the phone. Enable 「允许写入」 for that folder in the app, or copy into a writable root such as /downloads.";
    case "already_exists":
      return "The target already exists on the phone. Pass overwrite: true to replace it, or choose another path.";
    case "not_empty":
      return "The directory is not empty. Pass recursive: true to move it (with its contents) to the phone's trash.";
    case "cross_root":
      return "move only works inside one shared root. Fetch the file and push it to the other root instead.";
    case "cannot_delete_root":
      return "A shared root itself cannot be deleted from the PC; remove it in the phone app's 共享目录 section.";
    case "control_disabled":
      return "Remote control is off. On an Android phone enable the PhoneBridge accessibility service, then open PhoneBridge → 设置 → 电脑访问权限 → 允许电脑操控, and retry phonebridge_control.";
    case "control_unsupported":
      return "This phone does not support remote gesture injection. phonebridge_control is available on Android only; HarmonyOS can still use phonebridge_screen for screenshots.";
    case "cast_disabled":
      return "The phone's 实时投屏 feature switch is off. Enable it in PhoneBridge settings, then retry phonebridge_cast_start; the tool will request system screen-capture consent automatically.";
    case "cast_denied":
      return "Screen-capture consent was denied. Ask the user to approve the system prompt, then retry phonebridge_cast_start.";
    case "cast_timeout":
      return "Screen-capture consent timed out. Ask the user to open PhoneBridge or the cast-request notification and approve the system prompt, then retry.";
    case "cast_busy":
      return "This phone already has an active cast. Stop it before starting another one.";
    case "cast_unsupported":
      return "This PhoneBridge app version does not provide continuous H.264 casting. Update the phone app; screenshot polling is not used as a fallback.";
    case "no_focused_input":
      return "No editable input is focused. Use phonebridge_screen to locate the input, call phonebridge_control action=tap on its bounds center, then retry set_text.";
    case "control_failed":
    case "control_timeout":
      return "Android could not complete the control action. Take a fresh phonebridge_screen snapshot, verify the coordinates and foreground app, then retry once.";
    case "session_not_found":
      return "Start a phonebridge_screen_session first, or use the sessionId returned by a currently running session.";
    case "session_stopped":
      return "This perception session is stopped. Start a new phonebridge_screen_session and use its new sessionId and revision.";
    case "plan_stale":
    case "batch_cancelled":
      return "Read phonebridge_screen_session status for the current revision and latest frame, then rebuild the remaining actions.";
    case "stale_frame":
      return "The screen advanced after the plan was created. Read the latestFrame.frameId and snapshot, then recalculate coordinates before retrying.";
    case "stale_state":
      return "The semantic UI state changed after the plan was created. Read the latestFrame.stateId and snapshot, then rebuild the action.";
    case "target_not_found":
    case "ambiguous_target":
    case "target_not_actionable":
      return "The automation target could not be used safely. Inspect the returned compact screen, add more specific selectors, or choose a visible enabled node.";
    case "wait_timeout":
      return "The awaited condition never matched within the timeout. The message lists what the target looks like now (near matches sharing viewId/text/desc, foreground app, UI events during the wait): if the node is still present with a different desc/text, waiting for it to disappear cannot succeed — wait for the changed field instead, or drop waitFor and confirm from the final screenshot; if no UI events arrived at all, the UI likely never reacted (missed tap or slow app). Control/commit actions were not retried automatically.";
    case "confirmation_required":
      return "The text action executed, but its value is not exposed in the accessibility tree. Inspect the attached screenshot before any commit; do not repeat set_text or treat this as evidence of wrong text.";
    case "assertion_failed":
    case "flow_timeout":
      return "The UI did not reach the expected state. Inspect failedStep and the returned compact screen before submitting a revised flow; commit actions are not retried automatically.";
    case "action_expired":
      return "The action TTL elapsed before execution. Issue a fresh action with a later expiresAtMs, or omit it for non-time-sensitive work.";    case "screen_disabled":
      return "The phone's accessibility service is not enabled/connected. On the phone open PhoneBridge → 设置 → 界面快照（无障碍）→ 开启无障碍服务，然后重试 phonebridge_screen. Pass includeImage:false if you only need the UI structure (no screenshot).";
    case "write_pending":
      return "The phone has not decided yet. Make sure the PhoneBridge app is open (or notifications allowed) and the user approves the request, then retry the same tool call.";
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

function clientPlatform(): string {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  return process.platform;
}

interface WriteOutcome {
  ok: boolean;
  status: string;
  result?: Record<string, unknown>;
  approvalId?: string;
  message?: string;
}

export function createPhoneServer(config: PhoneBridgeConfig): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  let clientId = config.clientId;
  const getClientId = (): string => {
    if (!clientId) clientId = ensureClientId();
    return clientId;
  };

  /** Paired phones; each entry holds its own device token (never logged/returned) and saved URL. */
  let credentials: StoredCredential[] = config.credentials.slice();

  interface Target {
    url: string;
    via: LinkVia;
  }

  /** Resolved endpoint cache (URL + how it was found). Cleared when a request turns unreachable. */
  let discovered: { url: string; via: LinkVia; deviceId?: string; at: number } | null = null;
  let pendingPair: { session: PairingSession; via: LinkVia } | null = null;
  let pairPage: PairPageHandle | null = null;
  let pairPageState: Record<string, unknown> = {};

  const manualToken = (): string | undefined =>
    config.tokenSource === "env" || config.tokenSource === "file" ? config.token : undefined;

  const findCredential = (device?: string): StoredCredential | undefined => {
    if (device === undefined) return credentials[0];
    if (credentials.length === 0) {
      throw new PhoneBridgeError("unknown_device", `no paired phone matches '${device}': no phones are paired yet (call phonebridge_pair)`);
    }
    const raw = device.trim();
    const exact = credentials.find((c) => c.phoneDeviceId === raw);
    if (exact) return exact;
    if (/^\d+$/.test(raw)) {
      const idx = Number(raw);
      if (idx >= 1 && idx <= credentials.length) return credentials[idx - 1];
    }
    const low = raw.toLowerCase();
    const byName = credentials.find(
      (c) => c.phoneDeviceId.toLowerCase().includes(low) || c.phoneName.toLowerCase().includes(low),
    );
    if (byName) return byName;
    const avail = credentials.map((c, i) => `${i + 1}. ${c.phoneName} (${c.phoneDeviceId})`).join("; ");
    throw new PhoneBridgeError("unknown_device", `no paired phone matches '${device}'. Paired phones: ${avail}`);
  };

  interface SelectedAuth {
    token?: string;
    source: TokenSource;
    cred?: StoredCredential;
  }

  const selectAuth = (device?: string): SelectedAuth => {
    if (device !== undefined) {
      const cred = findCredential(device) as StoredCredential;
      return { token: cred.token, source: "credential", cred };
    }
    const manual = manualToken();
    if (manual) return { token: manual, source: config.tokenSource };
    if (credentials.length > 0) return { token: credentials[0].token, source: "credential", cred: credentials[0] };
    return { token: undefined, source: "none" };
  };

  const linkMode = (): string => (config.url ? "configured" : manualToken() || credentials.length > 0 ? "discovery" : "none");

  /** Locate the phone's HTTP base URL without requiring a credential. */
  const resolveTarget = async (cred?: StoredCredential): Promise<Target> => {
    // An explicit URL is a manual override. A URL saved during pairing is only a hint:
    // probe it cheaply, then rediscover when the phone has moved to another network.
    if (config.url) return { url: config.url, via: "configured" };
    if (
      discovered &&
      Date.now() - discovered.at < 60_000 &&
      (!cred || discovered.deviceId === cred.phoneDeviceId)
    ) {
      return { url: discovered.url, via: discovered.via };
    }
    const savedTarget = cred?.url ? { url: cred.url, via: "configured" as const } : undefined;
    if (cred?.url) {
      try {
        const info = await new PhoneBridgeClient(cred.url, cred.token).getInfo({ timeoutMs: 1_200 });
        if (info.deviceId === cred.phoneDeviceId) {
          discovered = { url: cred.url, via: "configured", deviceId: cred.phoneDeviceId, at: Date.now() };
          return { url: cred.url, via: "configured" };
        }
      } catch (err) {
        // Preserve authentication/protocol errors for the normal error path. Only an
        // unreachable saved address triggers UDP -> BLE/P2P rediscovery.
        if (!(err instanceof PhoneBridgeError && err.code === "unreachable")) {
          return { url: cred.url, via: "configured" };
        }
      }
    }
    // ① UDP broadcast: same L2 segment (same Wi-Fi / hotspot).
    const udp = await discoverPhones({ port: config.discoveryPort });
    if (udp.length > 0) {
      const match = cred ? udp.find((u) => u.deviceId === cred.phoneDeviceId) : undefined;
      const picked = match ?? udp[0];
      discovered = { url: picked.address, via: "udp", deviceId: picked.deviceId || cred?.phoneDeviceId, at: Date.now() };
      return { url: discovered.url, via: "udp" };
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
      const shouldTryP2p = config.p2pEnabled && advert.p2pReady === true && (gattInfo ? gattInfo.ready : true);
      if (shouldTryP2p) {
        const joined = await joinP2p({
          helper: config.p2pHelper,
          deviceName: gattInfo?.p2pDeviceName?.trim() || config.p2pDevice,
        });
        if (joined.phone) {
          const url = joined.phone.address;
          const via: Exclude<LinkVia, "configured"> = gattInfo?.ready ? "ble-p2p" : "p2p";
          discovered = { url, via, deviceId: cred?.phoneDeviceId, at: Date.now() };
          return { url, via };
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
      discovered = { url: advert.address, via: "ble", deviceId: cred?.phoneDeviceId, at: Date.now() };
      return { url: advert.address, via: "ble" };
    }

    // ③ No BLE advert (e.g. this PC has no Bluetooth): join Wi-Fi Direct directly by name.
    if (config.p2pEnabled) {
      const joined = await joinP2p({ helper: config.p2pHelper, deviceName: config.p2pDevice });
      if (joined.phone) {
        const url = joined.phone.address;
        discovered = { url, via: "p2p", deviceId: cred?.phoneDeviceId, at: Date.now() };
        return { url, via: "p2p" };
      }
      p2pError = joined.error ?? "join failed";
    }

    // Keep the old unicast address as a last resort for networks where broadcast,
    // Bluetooth and Wi-Fi Direct are unavailable but the saved route still works.
    if (savedTarget) return savedTarget;

    throw new PhoneBridgeError(
      "no_device",
      `no PhoneBridge device found: UDP broadcast on port ${config.discoveryPort} got no reply; BLE rendezvous: ${bleError}${
        gattError ? ` (GATT: ${gattError})` : ""
      }; Wi-Fi Direct: ${p2pError}`,
    );
  };

  const resolvePairTarget = async (): Promise<Target> => {
    if (config.url) return { url: config.url, via: "configured" };
    return resolveTarget(credentials[0]);
  };

  const requireLink = async (
    device?: string,
  ): Promise<{ client: PhoneBridgeClient; via: LinkVia; url: string; source: TokenSource }> => {
    const sel = selectAuth(device);
    if (!sel.token) {
      throw new PhoneBridgeError("pairing_required", "no paired phone credential for this PC");
    }
    const target = await resolveTarget(sel.cred);
    return { client: new PhoneBridgeClient(target.url, sel.token), via: target.via, url: target.url, source: sel.source };
  };

  /** Resolve the link, run fn, and drop the discovery cache when the phone is gone. */
  const withLink = async <T>(fn: (link: PhoneBridgeClient) => Promise<T>, device?: string): Promise<T> => {
    let source: TokenSource = "none";
    try {
      const resolved = await requireLink(device);
      source = resolved.source;
      return await fn(resolved.client);
    } catch (err) {
      if (err instanceof PhoneBridgeError) {
        if (err.code === "unreachable") {
          discovered = null;
          releaseP2p();
        }
        if (err.code === "unauthorized" && source === "credential") {
          throw new PhoneBridgeError("pairing_required", "the phone revoked this PC's pairing; call phonebridge_pair to pair again", 401);
        }
      }
      throw err;
    }
  };

  const agentSessions = new AgentSessionManager({
    screen: (device, options) => withLink((link) => link.screen(options), device),
    control: (device, command) => withLink((link) => link.control(command), device),
  });
  const castManager = new CastManager({
    open: async (options, signal) => withLink(async (link) => {
      const info = await link.getInfo();
      if (info.capabilities?.cast !== true) {
        throw new PhoneBridgeError(
          "cast_disabled",
          "continuous H.264 casting is disabled on this phone; enable the 实时投屏 feature switch in the PhoneBridge app",
          403,
        );
      }
      const response = await link.castStream(options, signal);
      return {
        response,
        deviceName: info.deviceName,
        platform: info.platform,
        controlAvailable: info.capabilities?.control === true,
      };
    }, options.device),
    stop: async (device) => withLink((link) => link.castStop(), device),
    control: (device, command) => withLink((link) => link.control(command), device),
  });
  const lastReturnedScreens = new Map<string, ScreenSnapshot>();
  const presentScreen = (device: string | undefined, snapshot: ScreenSnapshot, options?: ScreenViewOptions) => {
    const key = device ?? "default";
    const projected = projectScreen(snapshot, lastReturnedScreens.get(key) ?? null, options);
    lastReturnedScreens.set(key, { ...snapshot, screenshot: null });
    return projected;
  };
  /**
   * Submit one write request and wait for the phone's decision (202 pending →
   * poll /v1/fs/approval until approved/denied/expired/failed).
   */
  const performWrite = async (link: PhoneBridgeClient, submit: () => Promise<WriteSubmitResult>): Promise<WriteOutcome> => {
    const first = await submit();
    if (first.httpStatus !== 202) {
      return { ok: true, status: "approved", result: first.body as unknown as Record<string, unknown> };
    }
    const approvalId = typeof first.body.approvalId === "string" ? first.body.approvalId : "";
    if (!approvalId) throw new PhoneBridgeError("bad_response", "phone returned 202 without an approvalId");
    const deadline = Date.now() + 66_000;
    let status: ApprovalResult = { status: "pending", approvalId };
    for (;;) {
      const remain = Math.max(0, deadline - Date.now());
      const pollStarted = Date.now();
      status = await link.approval(approvalId, Math.min(25_000, remain));
      if (status.status !== "pending") break;
      if (Date.now() >= deadline) break;
      const elapsed = Date.now() - pollStarted;
      if (elapsed < 250) await sleep(Math.min(250 - elapsed, Math.max(0, deadline - Date.now())));
    }
    if (status.status === "approved") {
      return { ok: true, status: "approved", result: status.result ?? {} };
    }
    if (status.status === "failed") {
      const e = status.error ?? { code: "write_failed", message: "the phone failed to execute the operation" };
      throw new PhoneBridgeError(e.code, e.message);
    }
    if (status.status === "denied") {
      return { ok: false, status: "denied", message: "手机端拒绝了本次操作（未做任何改动）。" };
    }
    if (status.status === "expired") {
      return { ok: false, status: "expired", message: "手机端未在 60 秒内确认，操作已过期取消（未做任何改动）。" };
    }
    return {
      ok: false,
      status: "pending",
      approvalId,
      message: "手机端尚未确认；请在手机上点「允许」后重新调用（或查看手机弹窗/通知）。",
    };
  };

  const devicesSummary = (): Record<string, unknown>[] =>
    credentials.map((c, i) => ({
      index: i + 1,
      id: c.phoneDeviceId,
      name: c.phoneName,
      platform: c.phonePlatform ?? "unknown",
      url: c.url ?? null,
      pairedAt: c.pairedAt,
      current: i === 0,
    }));

  const DEVICE_SCHEMA = z
    .string()
    .min(1)
    .optional()
    .describe("Paired phone to target: deviceId, name substring or 1-based index (default: the current/first phone)");

  // ---------------------------------------------------------------------------
  // Pairing tool
  // ---------------------------------------------------------------------------

  server.registerTool(
    "phonebridge_pair",
    {
      title: "Pair this PC with the phone",
      description:
        "Pair this computer with the PhoneBridge app so no token has to be copied. The phone shows an approval dialog with a 6-digit code; the user compares it and taps Allow; the device credential is then received encrypted and stored automatically in ~/.phonebridge/config.json (together with the phone's URL so several phones can be used). Call it when phonebridge_status reports pairing_required, or to pair another phone. It waits up to waitMs (default 30000, max 55000) for approval; if still pending it returns status=pending with the code — call it again to keep waiting (the same pending request is reused, no duplicate dialog). Set openPage=true to also serve a local pairing page (http://127.0.0.1:<port>) showing the code and live status.",
      inputSchema: {
        waitMs: z
          .number()
          .int()
          .min(0)
          .max(55_000)
          .optional()
          .describe("How long to wait for the user to approve on the phone (ms, default 30000; 0 returns immediately with the code)"),
        openPage: z
          .boolean()
          .optional()
          .describe("Also start a local PC pairing page (127.0.0.1) with the 6-digit code and live status; opens the browser"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ waitMs, openPage }) => {
      const totalWait = waitMs ?? 30_000;
      try {
        // Already paired? Verify the stored credential before creating a new request.
        const sel = selectAuth(undefined);
        if (sel.token) {
          const target = await resolveTarget(sel.cred);
          try {
            const info = await new PhoneBridgeClient(target.url, sel.token).getInfo();
            return ok({
              paired: true,
              already: true,
              status: "approved",
              phone: { id: info.deviceId, name: info.deviceName, platform: info.platform },
              link: { url: target.url, mode: linkMode(), via: target.via },
            });
          } catch (err) {
            if (err instanceof PhoneBridgeError && err.code === "unauthorized" && sel.source === "credential") {
              // A revoked device credential is replaced by pairing again. Manual
              // env/config tokens are reported as errors instead of silently pairing.
              if (sel.cred) credentials = credentials.filter((c) => c !== sel.cred);
              pendingPair = null;
            } else {
              throw err;
            }
          }
        }

        const target = await resolvePairTarget();
        let session: PairingSession;
        if (pendingPair && pendingPair.session.baseUrl === target.url && Date.now() < pendingPair.session.expiresAt - 1000) {
          session = pendingPair.session;
        } else {
          session = await requestPairing(target.url, {
            clientId: getClientId(),
            clientName: os.hostname() || "PC",
            clientPlatform: clientPlatform(),
          });
          pendingPair = { session, via: target.via };
          console.error(`[phonebridge-mcp] pairing requested (code ${session.displayCode}); waiting for approval on the phone`);
        }

        pairPageState = { status: "pending", code: session.displayCode, phoneName: session.phoneName };
        if (openPage) {
          pairPage?.close();
          pairPage = await startPairPage({ getState: () => pairPageState });
          console.error(`[phonebridge-mcp] pairing page: ${pairPage.url}`);
        }

        const deadline = Date.now() + totalWait;
        let status: PairStatusResult = { status: "pending" };
        for (;;) {
          const remain = Math.max(0, deadline - Date.now());
          const pollStarted = Date.now();
          status = await pollPairing(session, Math.min(25_000, remain));
          if (status.status !== "pending") break;
          if (Date.now() >= deadline) break;
          // Some phones return pending immediately instead of holding the long poll;
          // throttle retries so we do not spin HTTP requests against the phone.
          const elapsed = Date.now() - pollStarted;
          if (elapsed < 250) {
            await sleep(Math.min(250 - elapsed, Math.max(0, deadline - Date.now())));
          }
        }

        if (status.status === "pending") {
          const expiresInSec = Math.max(1, Math.ceil((session.expiresAt - Date.now()) / 1000));
          pairPageState = { ...pairPageState, status: "pending", expiresInSec };
          return ok({
            paired: false,
            status: "pending",
            code: session.displayCode,
            expiresInSec,
            phoneHint: session.phoneName,
            ...(pairPage ? { pageUrl: pairPage.url } : {}),
            message:
              "在手机上核对相同的 6 位核对码并点「允许」，然后再次调用 phonebridge_pair 继续等待（复用同一请求，不会重复弹窗）。",
          });
        }
        if (status.status === "denied") {
          pendingPair = null;
          pairPageState = { ...pairPageState, status: "denied" };
          return ok({
            paired: false,
            status: "denied",
            ...(pairPage ? { pageUrl: pairPage.url } : {}),
            message: "手机端拒绝了配对请求；可再次调用 phonebridge_pair 重试。",
          });
        }
        if (status.status === "expired") {
          pendingPair = null;
          pairPageState = { ...pairPageState, status: "expired" };
          return ok({
            paired: false,
            status: "expired",
            ...(pairPage ? { pageUrl: pairPage.url } : {}),
            message: "配对请求已过期；请再次调用 phonebridge_pair 重新发起。",
          });
        }

        if (!status.sealed) {
          throw new PhoneBridgeError("pairing_failed", "phone approved but returned no sealed credential");
        }
        const token = decryptSealedToken(status.sealed, session.shared, session.pairId);
        const phone = status.phone ?? {
          deviceId: session.phoneDeviceId || "unknown",
          name: session.phoneName,
          platform: session.phonePlatform,
        };
        const cred: StoredCredential = {
          phoneDeviceId: phone.deviceId,
          phoneName: phone.name,
          phonePlatform: phone.platform,
          token,
          pairedAt: new Date().toISOString(),
          url: session.baseUrl,
        };
        saveCredential(cred);
        credentials = [cred, ...credentials.filter((c) => c.phoneDeviceId !== cred.phoneDeviceId)];
        pendingPair = null;
        if (target.via !== "configured") {
          discovered = { url: session.baseUrl, via: target.via, deviceId: phone.deviceId, at: Date.now() };
        }
        pairPageState = { ...pairPageState, status: "approved" };
        const info = await new PhoneBridgeClient(session.baseUrl, token).getInfo();
        console.error(`[phonebridge-mcp] paired with ${info.deviceName} (${phone.platform})`);
        const approvedPayload = {
          paired: true,
          status: "approved",
          phone: { id: info.deviceId, name: info.deviceName, platform: info.platform },
          link: { url: session.baseUrl, mode: linkMode(), via: target.via },
          ...(pairPage ? { pageUrl: pairPage.url } : {}),
        };
        return ok(approvedPayload);
      } catch (err) {
        return fail(err);
      } finally {
        if (pairPage) {
          const last = pairPageState.status;
          if (last === "approved" || last === "denied" || last === "expired") {
            const page = pairPage;
            setTimeout(() => page.close(), 1500).unref();
            pairPage = null;
          }
        }
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Status / index
  // ---------------------------------------------------------------------------

  server.registerTool(
    "phonebridge_status",
    {
      title: "Phone link status",
      description:
        "Check whether the phone is reachable and report device info, capabilities, the shared roots (virtual paths accepted by the other phonebridge_* tools, with status and writable flag), pairing state, paired phones list and the local workspace directory where phonebridge_fetch saves files. Call this first. When not paired yet it returns connected=false with error.code=pairing_required — call phonebridge_pair next (no token copying needed). Set details=true to also count files/bytes per root and read the phone's search index status. Pass device to inspect a specific paired phone.",
      inputSchema: {
        details: z.boolean().optional().describe("Include per-root entryCount/totalBytes and index status (bounded traversal, slower)"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ details, device }) => {
      try {
        const { client: link, via, url, source } = await requireLink(device);
        const info = await link.getInfo({ details: !!details });
        let index: Record<string, unknown> | undefined;
        if (details && info.capabilities?.index) {
          try {
            const st = await link.indexStatus();
            index = { enabled: st.enabled, ready: st.ready, entries: st.entries, updatedAtMs: st.updatedAtMs };
          } catch {
            // index status is best-effort
          }
        }
        return ok({
          connected: true,
          protoVersion: info.protoVersion,
          device: { id: info.deviceId, name: info.deviceName, platform: info.platform },
          capabilities: info.capabilities ?? null,
          roots: info.roots.map((r) => ({
            path: r.path,
            name: r.name,
            status: r.status ?? "ok",
            writable: r.writable === true,
            ...(r.entryCount !== undefined ? { entryCount: r.entryCount } : {}),
            ...(r.totalBytes !== undefined ? { totalBytes: r.totalBytes } : {}),
            ...(r.truncated !== undefined ? { truncated: r.truncated } : {}),
          })),
          limits: info.limits,
          ...(info.sessionExpiresAtMs !== undefined ? { sessionExpiresAtMs: info.sessionExpiresAtMs } : {}),
          ...(index ? { index } : {}),
          workspace: config.workspace,
          paired: source === "credential",
          devices: devicesSummary(),
          link: { url, mode: linkMode(), via },
        });
      } catch (err) {
        if (
          err instanceof PhoneBridgeError &&
          (err.code === "unreachable" || err.code === "no_device" || err.code === "pairing_required" || err.code === "unknown_device")
        ) {
          if (err.code === "unreachable") {
            discovered = null;
            releaseP2p();
          }
          if (err.code === "unknown_device") return fail(err);
          return ok({
            connected: false,
            error: { code: err.code, message: err.message, hint: hintFor(err.code) },
            paired: credentials.length > 0 && manualToken() === undefined,
            workspace: config.workspace,
            devices: devicesSummary(),
            link: { url: config.url ?? null, mode: linkMode(), via: null },
          });
        }
        return fail(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Read-only file tools
  // ---------------------------------------------------------------------------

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
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path: dirPath, offset, limit, device }) => {
      try {
        return ok(await withLink((l) => l.listDir(dirPath, { offset, limit }), device));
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
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path: targetPath, device }) => {
      try {
        return ok(await withLink((l) => l.stat(targetPath), device));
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
        "Case-insensitive substring search over file and directory names on the phone. Optionally narrow with `root`, `kind`, `ext` (comma list like 'jpg,mp4' or categories image/video/audio/doc), `since`/`until` (epoch ms), `minSize`/`maxSize` (bytes), and choose `sort` (name | mtime | size; mtime/size are descending). Bounded on the phone side (timeout + visited-node cap, or the phone's search index); `truncated: true` means results may be incomplete. `source` tells whether the phone used its index or a live walk.",
      inputSchema: {
        query: z.string().min(1).describe("Substring of the file or directory name"),
        root: z.string().min(1).optional().describe("Virtual directory to start from (default '/')"),
        kind: z.enum(["any", "file", "dir"]).optional().describe("Restrict to files or directories (default any)"),
        limit: z.number().int().min(1).max(500).optional().describe("Max matches (default 50)"),
        ext: z.string().min(1).optional().describe("Comma-separated extensions (jpg,mp4,pdf) or categories (image,video,audio,doc)"),
        since: z.number().int().min(0).optional().describe("Only entries modified at/after this epoch time (ms)"),
        until: z.number().int().min(0).optional().describe("Only entries modified at/before this epoch time (ms)"),
        minSize: z.number().int().min(0).optional().describe("Minimum file size in bytes"),
        maxSize: z.number().int().min(0).optional().describe("Maximum file size in bytes"),
        sort: z.enum(["name", "mtime", "size"]).optional().describe("Sort order; mtime/size are descending"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, root, kind, limit, ext, since, until, minSize, maxSize, sort, device }) => {
      try {
        return ok(await withLink((l) => l.search({ query, root, kind, limit, ext, since, until, minSize, maxSize, sort }), device));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_recent",
    {
      title: "List recently modified phone files",
      description:
        "List files ordered by modification time (newest first). Defaults to files only across all shared roots. Narrow with `root`, `kind`, `ext` (comma list or category image/video/audio/doc), `since` (epoch ms) and `limit` (default 50, max 200). Uses the phone's index when available (`source`); `truncated: true` means results may be incomplete.",
      inputSchema: {
        root: z.string().min(1).optional().describe("Virtual directory to start from (default all roots)"),
        kind: z.enum(["any", "file", "dir"]).optional().describe("Restrict to files or directories (default file)"),
        ext: z.string().min(1).optional().describe("Comma-separated extensions or categories (image,video,audio,doc)"),
        since: z.number().int().min(0).optional().describe("Only entries modified at/after this epoch time (ms)"),
        limit: z.number().int().min(1).max(200).optional().describe("Max entries (default 50)"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ root, kind, ext, since, limit, device }) => {
      try {
        return ok(await withLink((l) => l.recent({ root, kind, ext, since, limit }), device));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_tree",
    {
      title: "Recursive overview of phone directories",
      description:
        "Return a compact recursive directory tree (depth default 2, max 4; limitPerDir default 50; maxDirs bounds expanded subdirectories) with per-directory `truncated` flags. Use this instead of calling phonebridge_list_dir repeatedly to understand a folder structure.",
      inputSchema: {
        path: z.string().min(1).optional().describe("Virtual directory to start from (default '/')"),
        depth: z.number().int().min(1).max(4).optional().describe("Levels to expand below path (default 2)"),
        limitPerDir: z.number().int().min(1).max(200).optional().describe("Max entries listed per directory (default 50)"),
        maxDirs: z.number().int().min(1).max(200).optional().describe("Max subdirectories expanded in total (default 40)"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path: startPath, depth, limitPerDir, maxDirs, device }) => {
      const rootPath = startPath ?? "/";
      const levels = depth ?? 2;
      const perDir = limitPerDir ?? 50;
      const dirBudget = maxDirs ?? 40;
      const budget = { dirsVisited: 0, dirsOmitted: 0 };
      type TreeEntry = Record<string, unknown>;
      interface TreeDir extends TreeEntry {
        path: string;
        name: string;
        kind: "dir";
        children?: TreeEntry[];
        truncated?: boolean;
      }
      try {
        const result = await withLink(async (l) => {
          const walk = async (p: string, remaining: number): Promise<TreeDir> => {
            const stat = await l.stat(p);
            const list = await l.listDir(p, { limit: perDir });
            const children: TreeEntry[] = [];
            const truncated = list.nextOffset !== null;
            for (const e of list.entries) {
              if (e.kind === "file") {
                children.push({
                  path: e.path,
                  name: e.name,
                  kind: "file",
                  size: e.size,
                  ...(e.mtimeMs !== undefined ? { mtimeMs: e.mtimeMs } : {}),
                  ...(e.mime ? { mime: e.mime } : {}),
                });
                continue;
              }
              if (remaining <= 1) {
                children.push({ path: e.path, name: e.name, kind: "dir", collapsed: true });
                continue;
              }
              if (budget.dirsVisited >= dirBudget) {
                budget.dirsOmitted++;
                children.push({ path: e.path, name: e.name, kind: "dir", omitted: true });
                continue;
              }
              budget.dirsVisited++;
              try {
                children.push(await walk(e.path, remaining - 1));
              } catch (err) {
                children.push({
                  path: e.path,
                  name: e.name,
                  kind: "dir",
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
            return {
              path: p,
              name: stat.name || (p === "/" ? "/" : p),
              kind: "dir",
              ...(stat.mtimeMs !== undefined ? { mtimeMs: stat.mtimeMs } : {}),
              children,
              truncated,
            };
          };
          const tree = await walk(rootPath, levels);
          return {
            path: rootPath,
            depth: levels,
            limitPerDir: perDir,
            maxDirs: dirBudget,
            dirsVisited: budget.dirsVisited,
            dirsOmitted: budget.dirsOmitted,
            tree,
          };
        }, device);
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_thumbnail",
    {
      title: "Get an image thumbnail from the phone",
      description:
        "Return a downscaled JPEG thumbnail of an image file on the phone as an MCP image content block plus a small JSON metadata block. maxEdge is the longest side in pixels (default 1024, 64..2048); the phone keeps the JPEG within ~300 KB. Use it to actually see screenshots/photos without fetching the original; fetch the original with phonebridge_fetch when full resolution is needed. Non-image files return not_image.",
      inputSchema: {
        path: z.string().min(1).describe("Virtual absolute path of the image file"),
        maxEdge: z.number().int().min(64).max(2048).optional().describe("Longest edge in pixels (default 1024)"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path: targetPath, maxEdge, device }) => {
      try {
        const thumb = await withLink((l) => l.thumbnail(targetPath, { maxEdge }), device);
        const meta = { path: targetPath, mimeType: thumb.mimeType, bytes: thumb.data.length, maxEdge: maxEdge ?? 1024 };
        const result: ImageToolResult = {
          content: [
            { type: "image", data: thumb.data.toString("base64"), mimeType: thumb.mimeType },
            { type: "text", text: JSON.stringify(meta, null, 2) },
          ],
        };
        return result as unknown as ToolResult;
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_screen",
    {
      title: "See what is currently on the phone screen",
      description:
        "Capture the phone's CURRENT screen so you can understand what the user is looking at: returns an MCP image content block (screenshot, JPEG/PNG) plus a JSON accessibility snapshot — foreground app package/activity/title, screen size, window list, and a flat list of visible UI nodes with text/contentDescription/hint, viewId, class, bounds [left,top,right,bottom], and clickable/editable/scrollable/checked/selected/enabled flags. Requires the phone's accessibility service to be enabled (PhoneBridge → 设置 → 界面快照（无障碍））; if it is off the call fails with screen_disabled. Use includeImage:false for a fast text-only tree (smaller payload), maxEdge (320..2048, default 1080) to control screenshot size, maxNodes (1..1000, default 300) to cap the tree (nodesTruncated tells whether nodes were cut). clickableOnly, includeWindows=false and nodes=changed reduce model output without changing the phone protocol. This captures a snapshot only — it does not tap, type or modify anything on the phone.",
      inputSchema: {
        includeImage: z.boolean().optional().describe("Include the screenshot image block (default true); false returns only the accessibility UI tree"),
        maxEdge: z.number().int().min(320).max(2048).optional().describe("Longest side of the screenshot in pixels (default 1080)"),
        maxNodes: z.number().int().min(1).max(1000).optional().describe("Max accessibility nodes to return (default 300)"),
        ...SCREEN_VIEW_SHAPE,
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ includeImage, maxEdge, maxNodes, clickableOnly, includeWindows, nodes, device }) => {
      try {
        const snap = await withLink((l) => l.screen({ includeImage, maxEdge, maxNodes }), device);
        const presented = presentScreen(device, snap, { clickableOnly, includeWindows, nodes });
        const shot = snap.screenshot;
        const imageData = shot?.data;
        const meta = {
          ...presented,
          screenshot: shot
            ? { mime: shot.mime, width: shot.width, height: shot.height, bytes: shot.bytes }
            : null,
        };
        const textBlock = { type: "text" as const, text: JSON.stringify(meta, null, 2) };
        if (imageData && shot) {
          const result: ImageToolResult = {
            content: [
              { type: "image", data: imageData, mimeType: shot.mime },
              textBlock,
            ],
          };
          return result as unknown as ToolResult;
        }
        return { content: [textBlock] };
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_cast_start",
    {
      title: "Open a live H.264 phone cast",
      description:
        "Start continuous hardware screen capture on the phone and serve a local WebCodecs viewer. Returns viewerUrl; the Agent must immediately present this URL as a web preview so WorkBuddy opens it in the right result pane. This is a real H.264 video stream, not screenshot polling. The phone's 实时投屏 feature switch must be enabled; this tool triggers system consent and waits for the user before streaming. Video frames never enter the model context. Optional control enables tap/swipe/system-key controls on Android only.",
      inputSchema: {
        maxWidth: z.number().int().min(320).max(1920).optional().describe("Maximum encoded width in pixels (default 720); height follows screen aspect ratio"),
        fps: z.number().int().min(1).max(30).optional().describe("Target video frame rate (default 15)"),
        bitrate: z.number().int().min(250_000).max(12_000_000).optional().describe("H.264 bitrate in bit/s (default 2000000)"),
        control: z.boolean().optional().describe("Enable viewer tap/swipe/system-key controls (default false); requires the phone's separate control permission"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ maxWidth, fps, bitrate, control, device }) => {
      try {
        return okStructured(await castManager.start({ maxWidth, fps, bitrate, control, device }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_cast_status",
    {
      title: "Inspect a live phone cast",
      description: "Read PC-side cast state, frame/byte counters, dimensions and viewerUrl without contacting the phone.",
      inputSchema: { sessionId: z.string().min(1) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ sessionId }) => {
      try {
        return okStructured(castManager.status(sessionId));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_cast_stop",
    {
      title: "Stop a live phone cast",
      description: "Abort the phone H.264 stream, close its local viewer sockets and release capture/encoder resources.",
      inputSchema: { sessionId: z.string().min(1) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ sessionId }) => {
      try {
        return okStructured(await castManager.stop(sessionId));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_screen_session",
    {
      title: "Run a persistent screen perception session",
      description:
        "Start a PC-side resident screen session that polls the existing /v1/screen endpoint and shares the per-device execution lock with batches/flows. frameId increments for every sample; stateId increments only for semantic UI changes, so basedOnState is not invalidated by unchanged polls. The session caches only the latest frame plus 20 tree diffs. start returns the first frame; status reads the cache without another phone request; cancel increments revision to invalidate queued batches/flows; stop ends polling. Adaptive polling is on by default: stable UI slows sampling, changes accelerate it and errors back off within minIntervalMs/maxIntervalMs. includeImage controls whether frames contain screenshots (default false). Uses existing phone routes on Android and HarmonyOS within their screen capabilities; not a video stream or physical-touch takeover detector.",
      inputSchema: {
        action: z.enum(["start", "status", "cancel", "stop"]),
        sessionId: z.string().min(1).optional().describe("Required for status/cancel/stop"),
        intervalMs: z.number().int().min(50).max(30_000).optional().describe("Requested polling interval after the previous capture finishes (default 500)"),
        adaptive: z.boolean().optional().describe("Adapt polling to UI changes and errors (default true)"),
        minIntervalMs: z.number().int().min(50).max(30_000).optional(),
        maxIntervalMs: z.number().int().min(50).max(30_000).optional(),
        includeImage: z.boolean().optional().describe("start: retain screenshots in frames (default false); status/cancel/stop: return the cached image block (default false)"),
        maxEdge: z.number().int().min(320).max(2048).optional(),
        maxNodes: z.number().int().min(1).max(1000).optional(),
        ...SCREEN_VIEW_SHAPE,
        includeSnapshot: z.boolean().optional().describe("status: include the latest full snapshot (default true); false returns only frame metadata and diffs"),
        historyLimit: z.number().int().min(0).max(20).optional().describe("Number of recent tree diffs (default 3, max 20)"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => {
      try {
        if (input.action !== "start" && !input.sessionId) {
          throw new PhoneBridgeError("bad_request", `action=${input.action} requires sessionId`);
        }
        const status = input.action === "start"
          ? await agentSessions.start(input)
          : input.action === "status"
            ? agentSessions.status(input.sessionId!, {
                includeSnapshot: input.includeSnapshot,
                historyLimit: input.historyLimit,
              })
            : input.action === "cancel"
              ? agentSessions.cancel(input.sessionId!)
              : agentSessions.stop(input.sessionId!);
        const snapshot = status.latestFrame?.snapshot ?? null;
        const presented = snapshot ? presentScreen(input.device, snapshot, input) : null;
        const payload = {
          ...status,
          latestFrame: status.latestFrame ? {
            ...status.latestFrame,
            snapshot: presented ? screenMeta(presented) : null,
          } : null,
        };
        return withScreens(payload, input.includeImage === true ? [snapshot] : []);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_automate",
    {
      title: "Run a complete phone UI flow inside MCP",
      description:
        "Prefer this for multi-step Android UI tasks: submit 1..50 steps and let the MCP process resolve fresh semantic targets, tap/type, wait for conditions and assert state without per-action model turns. Targets match exact viewId/text/desc/hint/pkg/cls plus optional flags; action targets must be unique. wait_for accepts packageName/activity/activitySuffix/target and optional stable=true. Target-only waits stop after 1000ms without tree/event progress by default (idleTimeoutMs adjusts, 0 disables); foreground transitions keep their full timeout. Control steps accept waitFor for post-action readiness. set_text with a target focuses the editable node automatically and reports actions[].verification.status=verified|unverified through the accessibility tree (verify:none skips this sample); unverified means text is not exposed, not that input failed. assert checks state before critical actions and polls for a short bounded window (timeoutMs, default 300ms) before failing, so an assert right after set_text does not race the accessibility refresh. If a just-written value remains unexposed, confirmation_required automatically attaches one screenshot in the same response for visual confirmation before any commit; other assertion_failed messages describe near-matching nodes like wait_timeout. commit marks an externally visible action explicitly requested by the user; no failed action is automatically retried. returnScreen defaults never; on_error/final attach at most one final screenshot. When the last executed control step had no waitFor and a final screenshot/snapshot is requested, the runner waits for a quiet UI tree (two identical samples) up to finalSettleMs (default 800, 0 disables) and reports finalSettle {quiet, changed, samples, waitedMs}: with a pre-action baseline it ends early once the tree has changed and become stable, or when two identical trees have no new accessibility events; changed:false means the screen never reacted (slow UI or missed tap) rather than a settled result. When the phone reports accessibility events (Android), finalSettle also carries uiEventsSinceAction (events counted after the action) and, if the tree never changed and no event arrived, noUiEventsSinceAction:true — events are supporting evidence only; the tree comparison stays authoritative. returnSnapshot defaults none; failures include a compact tree plus truncation hints when nodesTruncated. When a check (assert/wait_for/control step) samples a truncated tree, the runner re-samples once with a larger maxNodes before concluding absence. wait_timeout messages describe near-matching nodes (same viewId/text/desc with different state), the foreground app, and whether any accessibility UI events arrived during the wait (Android). Optional sessionId/planRevision/basedOnState provide cancellation and stale-state protection. HarmonyOS returns control_unsupported for control steps.",
      inputSchema: {
        steps: z.array(z.object({
          action: z.enum(["tap", "long_press", "swipe", "key", "set_text", "wait_for", "assert"]),
          ...FLOW_CONDITION_SHAPE,
          waitFor: z.object(FLOW_CONDITION_SHAPE).optional().describe("Condition to await after this control action"),
          timeoutMs: z.number().int().min(1).max(30_000).optional().describe("Post-action/wait timeout in ms (default 5000); for assert: bounded window in which the condition may still become true (default 300)"),
          x: z.number().min(0).max(20_000).optional(),
          y: z.number().min(0).max(20_000).optional(),
          x2: z.number().min(0).max(20_000).optional(),
          y2: z.number().min(0).max(20_000).optional(),
          durationMs: z.number().int().min(50).max(10_000).optional(),
          key: z.enum(["back", "home", "recents", "notifications", "quick_settings"]).optional(),
          text: z.string().max(4096).optional().describe("Replacement text for action=set_text"),
          verify: z.enum(["auto", "none"]).optional().describe("set_text accessibility verification (default auto); unverified is not an action failure"),
          commit: z.boolean().optional().describe("Mark an externally visible/non-idempotent action explicitly requested by the user"),
        })).min(1).max(50),
        timeoutMs: z.number().int().min(100).max(120_000).optional().describe("Global flow timeout (default 15000)"),
        pollMs: z.number().int().min(50).max(1000).optional().describe("Tree-only condition polling interval (default 120)"),
        maxNodes: z.number().int().min(1).max(1000).optional().describe("Maximum UI nodes per tree sample (default 300)"),
        maxEdge: z.number().int().min(320).max(2048).optional(),
        screenOptions: z.object(SCREEN_VIEW_SHAPE).optional().describe("PC-side projection for the returned snapshot"),
        returnScreen: z.enum(["never", "final", "on_error"]).optional().describe("Screenshot mode (default never)"),
        returnSnapshot: z.enum(["none", "compact", "full"]).optional().describe("Final tree detail (default none; failures always include compact unless full is requested)"),
        finalSettleMs: z.number().int().min(0).max(5_000).optional().describe("PC-only quiet-wait budget before the final screen/snapshot when the last control step had no waitFor (default 800, 0 disables)"),
        sessionId: z.string().min(1).optional(),
        planRevision: z.number().int().min(1).optional(),
        basedOnState: z.number().int().min(1).optional().describe("Require the session's current semantic stateId before starting"),
        contextHash: z.string().min(1).optional(),
        maxFrameAgeMs: z.number().int().min(1).max(60_000).optional(),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        const returnScreen = input.returnScreen ?? "never";
        const returnSnapshot = input.returnSnapshot ?? "none";
        const flow = await agentSessions.executeFlow({
          steps: input.steps as AgentFlowStep[],
          device: input.device,
          timeoutMs: input.timeoutMs,
          pollMs: input.pollMs,
          maxNodes: input.maxNodes,
          maxEdge: input.maxEdge,
          returnScreen,
          returnSnapshot,
          finalSettleMs: input.finalSettleMs,
          sessionId: input.sessionId,
          planRevision: input.planRevision,
          basedOnState: input.basedOnState,
          contextHash: input.contextHash,
          maxFrameAgeMs: input.maxFrameAgeMs,
        });
        const mode = flow.ok ? returnSnapshot : returnSnapshot === "full" ? "full" : "compact";
        const snapshot = flow.screen;
        const presented = snapshot ? presentScreen(input.device, snapshot, input.screenOptions) : null;
        return withScreens({
          ...flow,
          screen: presented && mode !== "none" ? mode === "full" ? screenMeta(presented) : compactScreenMeta(presented) : null,
        }, [snapshot]);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_control_batch",
    {
      title: "Execute a cancellable batch of phone actions",
      description:
        "Execute 1..50 validated Android control actions in one MCP call, serially per device. returnScreen=final (default) captures once after the batch, each captures after every action, never skips verification images. Per-action settleMs waits locally after an action before the next action or screenshot, enabling timed predictions without extra model round trips. stopOnError defaults true. When sessionId from phonebridge_screen_session is supplied, cancellation/revision changes stop the remaining actions; basedOnFrame rejects a different sample while basedOnState tolerates unchanged polls and rejects semantic UI changes. Per-action expiresAtMs plus maxFrameAgeMs/contextHash reject expired or stale predictions; expiry stops the remaining chain by default unless continueOnExpired=true. Per-action waitFor supports package/activity/target presence/absence and stable frames. settleMs and waits are cancellable. Results include per-action status and optional screenshot blocks. HarmonyOS still returns control_unsupported.",
      inputSchema: {
        actions: z.array(z.object({
          ...CONTROL_COMMAND_SHAPE,
          basedOnFrame: z.number().int().min(1).optional().describe("Require the session's current frame ID to equal this value immediately before this action"),
          basedOnState: z.number().int().min(1).optional().describe("Require the session's semantic state ID; unchanged polls do not invalidate it"),
          contextHash: z.string().min(1).optional().describe("Require the current package/activity/orientation/window context hash"),
          maxFrameAgeMs: z.number().int().min(1).max(60_000).optional().describe("Reject when the latest observed frame is older than this"),
          expiresAtMs: z.number().int().min(0).optional().describe("Unix epoch milliseconds after which this action is skipped"),
          settleMs: z.number().int().min(0).max(10_000).optional().describe("Cancellable PC-only wait after this action before the next action or screenshot"),
          waitFor: z.object(WAIT_CONDITION_SHAPE).optional().describe("Generic post-action UI condition; supports target presence/absence and stable frames"),
        })).min(1).max(50),
        sessionId: z.string().min(1).optional(),
        planRevision: z.number().int().min(1).optional(),
        basedOnFrame: z.number().int().min(1).optional().describe("Validate this frame once before starting the batch"),
        basedOnState: z.number().int().min(1).optional().describe("Validate this semantic state once before starting the batch"),
        contextHash: z.string().min(1).optional().describe("Validate the current context before starting"),
        maxFrameAgeMs: z.number().int().min(1).max(60_000).optional().describe("Validate frame freshness before every action"),
        continueOnExpired: z.boolean().optional().describe("Explicitly allow later actions after an expired action (default false)"),
        pollMs: z.number().int().min(25).max(5_000).optional().describe("Default waitFor polling interval (default 120)"),
        screenOptions: z.object(SCREEN_OPTIONS_SHAPE).optional().describe("Capture and PC-side projection options for final/each screenshots"),
        returnScreen: z.enum(["never", "final", "each"]).optional().describe("Screenshot verification mode (default final)"),
        stopOnError: z.boolean().optional().describe("Stop remaining actions after a normal control error (default true); stale/cancelled actions always stop the batch"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        const batch = await agentSessions.executeBatch({
          actions: input.actions as AgentControlAction[],
          device: input.device,
          sessionId: input.sessionId,
          planRevision: input.planRevision,
          basedOnFrame: input.basedOnFrame,
          basedOnState: input.basedOnState,
          contextHash: input.contextHash,
          maxFrameAgeMs: input.maxFrameAgeMs,
          continueOnExpired: input.continueOnExpired ?? false,
          pollMs: input.pollMs,
          screenOptions: input.screenOptions as ScreenOptions | undefined,
          returnScreen: input.returnScreen ?? "final",
          stopOnError: input.stopOnError ?? true,
        });
        const screens: ScreenSnapshot[] = [];
        const results = batch.results.map((result) => {
          const screen = result.screen as ScreenSnapshot | undefined;
          const presented = screen ? presentScreen(input.device, screen, input.screenOptions) : undefined;
          if (presented) screens.push(presented);
          return { ...result, screen: presented ? screenMeta(presented) : undefined };
        });
        const finalScreen = batch.finalScreen ? presentScreen(input.device, batch.finalScreen, input.screenOptions) : undefined;
        if (finalScreen) screens.push(finalScreen);
        return withScreens({
          ...batch,
          results,
          finalScreen: finalScreen ? screenMeta(finalScreen) : null,
        }, screens);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_control",
    {
      title: "Control the Android phone with accessibility gestures",
      description:
        "Perform one remote-control action through Android accessibility. Screenshots are NOT mandatory after deterministic actions: by default no screenshot is taken; set returnScreen=true to execute and capture the result in this single MCP call. For several known coordinate actions use phonebridge_control_batch; for semantic multi-step UI tasks prefer phonebridge_automate. Optional sessionId/planRevision/basedOnFrame/basedOnState/contextHash/maxFrameAgeMs/expiresAtMs provide cancellation and stale-action protection; settleMs/waitFor and screenOptions provide generic readiness and compact result capture using phonebridge_screen_session. set_text replaces the focused editable field. Requires accessibility plus 设置 → 电脑访问权限 → 允许电脑操控; HarmonyOS returns control_unsupported.",
      inputSchema: {
        ...CONTROL_COMMAND_SHAPE,
        returnScreen: z.boolean().optional().describe("Capture a result screenshot in the same tool call (default false)"),
        sessionId: z.string().min(1).optional(),
        planRevision: z.number().int().min(1).optional(),
        basedOnFrame: z.number().int().min(1).optional(),
        basedOnState: z.number().int().min(1).optional().describe("Require the session's semantic state ID; unchanged polls do not invalidate it"),
        contextHash: z.string().min(1).optional(),
        maxFrameAgeMs: z.number().int().min(1).max(60_000).optional(),
        expiresAtMs: z.number().int().min(0).optional(),
        settleMs: z.number().int().min(0).max(10_000).optional(),
        waitFor: z.object(WAIT_CONDITION_SHAPE).optional(),
        screenOptions: z.object(SCREEN_OPTIONS_SHAPE).optional(),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        const {
          device, returnScreen, sessionId, planRevision, basedOnFrame, basedOnState,
          contextHash, maxFrameAgeMs, expiresAtMs, settleMs, waitFor, screenOptions,
          ...command
        } = input;
        validateControlCommand(command);
        const batch = await agentSessions.executeBatch({
          actions: [{ ...command, basedOnFrame, basedOnState, contextHash, maxFrameAgeMs, expiresAtMs, settleMs, waitFor }],
          device,
          sessionId,
          planRevision,
          screenOptions: screenOptions as ScreenOptions | undefined,
          returnScreen: returnScreen === true ? "final" : "never",
          stopOnError: true,
        });
        const first = batch.results[0];
        if (first.status !== "executed") {
          const error = first.error as { code?: string; message?: string } | undefined;
          if (first.controlExecuted === true) {
            return ok({
              ok: false,
              action: first.action,
              performedAtMs: first.performedAtMs,
              controlExecuted: true,
              error,
              batchId: batch.batchId,
              planRevision: batch.planRevision,
            });
          }
          throw new PhoneBridgeError(error?.code ?? "control_failed", error?.message ?? "control action was not executed");
        }
        const finalScreen = batch.finalScreen ? presentScreen(device, batch.finalScreen, screenOptions) : undefined;
        return withScreens({
          ok: true,
          action: first.action,
          performedAtMs: first.performedAtMs,
          settledAtMs: first.settledAtMs,
          waitFor: first.waitFor,
          batchId: batch.batchId,
          planRevision: batch.planRevision,
          screen: finalScreen ? screenMeta(finalScreen) : null,
          screenError: batch.finalScreenError,
        }, [finalScreen]);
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
        "Read text inline from a phone file. Only for short text: files above 1 MiB are rejected (too_large), and binary content is rejected (not_text) unless a UTF-16 encoding is requested. Supports byte offset/limit paging, `encoding` (auto | utf-8 | gbk | utf-16 | utf-16le | utf-16be; auto detects BOM) and `lines` line ranges like '10-20', '10-' or '7' (1-based, returns lineStart/lineEnd/totalLines). On too_large/not_text use phonebridge_fetch instead.",
      inputSchema: {
        path: z.string().min(1).describe("Virtual absolute path of the file"),
        offset: z.number().int().min(0).optional().describe("Byte offset to start from (default 0; ignored when lines is set)"),
        limit: z.number().int().min(1).max(262144).optional().describe("Max bytes to return (default 65536)"),
        encoding: z
          .enum(["auto", "utf-8", "gbk", "utf-16", "utf-16le", "utf-16be"])
          .optional()
          .describe("Text encoding (default auto: BOM sniff, otherwise UTF-8)"),
        lines: z
          .string()
          .regex(/^\d+(-\d*)?$/)
          .optional()
          .describe("Line range to return, 1-based inclusive: '10-20', '10-' (to end) or '7'"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path: targetPath, offset, limit, encoding, lines, device }) => {
      try {
        return ok(await withLink((l) => l.readText(targetPath, { offset, limit, encoding, lines }), device));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Fetch tools
  // ---------------------------------------------------------------------------

  server.registerTool(
    "phonebridge_fetch",
    {
      title: "Download phone file(s) into the workspace",
      description:
        "Stream file(s) from the phone into phonebridge-mcp's local workspace. Use a single `path` (returns { localPath, size, sha256, source, mime, mtimeMs }) or `paths` (up to 20; returns { results, failed }). `dest` is optional for a single path and confined to the workspace; omit it to store under <workspace>/<deviceId>/<virtual path>. By default `ifChanged` skips re-downloading when the phone file's size+mtime matches a previous fetch of the same path+dest (returns unchanged:true). Work on the returned localPath with normal local file tools instead of pulling bytes into context.",
      inputSchema: {
        path: z.string().min(1).optional().describe("Virtual absolute path of the file on the phone"),
        paths: z.array(z.string().min(1)).min(1).max(20).optional().describe("Batch: up to 20 virtual file paths"),
        dest: z.string().min(1).optional().describe("Optional destination inside the workspace (single path only), e.g. 'imports/photo.jpg'"),
        ifChanged: z.boolean().optional().describe("Skip download when size+mtime match the previous fetch of this path+dest (default true)"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: single, paths, dest, ifChanged, device }) => {
      try {
        if (paths && paths.length > 0 && single) {
          throw new PhoneBridgeError("bad_request", "provide either path or paths, not both");
        }
        const list = paths && paths.length > 0 ? paths : single ? [single] : [];
        if (list.length === 0) throw new PhoneBridgeError("bad_request", "provide path or paths");
        if (paths && paths.length > 0 && dest) {
          throw new PhoneBridgeError("bad_request", "dest can only be used with a single path");
        }
        const result = await withLink(async (l) => {
          const info = await l.getInfo();
          if (paths && paths.length > 0) {
            const results: Record<string, unknown>[] = [];
            const failed: { path: string; error: { code: string; message: string } }[] = [];
            for (const p of paths) {
              try {
                const one = await fetchToWorkspace(l, p, {
                  workspace: config.workspace,
                  deviceId: info.deviceId,
                  maxBytes: config.maxFetchBytes,
                  ifChanged: ifChanged ?? true,
                });
                results.push({ path: p, ...one });
              } catch (err) {
                failed.push({
                  path: p,
                  error: {
                    code: err instanceof PhoneBridgeError ? err.code : "internal",
                    message: err instanceof Error ? err.message : String(err),
                  },
                });
              }
            }
            return { results, failed };
          }
          return fetchToWorkspace(l, single!, {
            workspace: config.workspace,
            deviceId: info.deviceId,
            dest,
            maxBytes: config.maxFetchBytes,
            ifChanged: ifChanged ?? true,
          });
        }, device);
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_fetch_many",
    {
      title: "Batch-download phone files (optionally zipped on the phone)",
      description:
        "Download up to 20 phone files in one call. With `zip: true` the phone packs them into one zip archive (fewer round trips) and phonebridge-mcp extracts it into `destDir` inside the workspace, returning { mode:'zip', destDir, files:[{name,localPath,size,sha256}], zipBytes }. With `zip: false` each file is fetched individually into the default workspace layout (or under destDir) and failures are reported per path. `destDir` is confined to the workspace (default fetched/<timestamp> for zip).",
      inputSchema: {
        paths: z.array(z.string().min(1)).min(1).max(20).describe("Virtual absolute file paths on the phone (1..20)"),
        zip: z.boolean().optional().describe("Let the phone pack the files into one zip archive (default false)"),
        destDir: z.string().min(1).optional().describe("Workspace-relative (or absolute inside workspace) directory to extract/save into"),
        ifChanged: z.boolean().optional().describe("Non-zip only: skip files whose size+mtime are unchanged (default true)"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ paths, zip, destDir, ifChanged, device }) => {
      try {
        const result = await withLink(async (l) => {
          const info = await l.getInfo();
          if (zip) {
            const archive = await l.zip(paths);
            const extracted = await extractZipToWorkspace(archive, config.workspace, destDir);
            return {
              mode: "zip" as const,
              paths,
              destDir: extracted.destDir,
              zipBytes: archive.length,
              files: extracted.files,
            };
          }
          const base = destDir ? resolveWorkspaceDir(config.workspace, destDir) : null;
          const results: Record<string, unknown>[] = [];
          const failed: { path: string; error: { code: string; message: string } }[] = [];
          for (const p of paths) {
            try {
              let dest: string | undefined;
              if (base) {
                const segs = p.split("/").filter((s) => s.length > 0);
                dest = path.join(base, ...segs.map(safeLocalSegment));
              }
              const one = await fetchToWorkspace(l, p, {
                workspace: config.workspace,
                deviceId: info.deviceId,
                dest,
                maxBytes: config.maxFetchBytes,
                ifChanged: ifChanged ?? true,
              });
              results.push({ path: p, ...one });
            } catch (err) {
              failed.push({
                path: p,
                error: {
                  code: err instanceof PhoneBridgeError ? err.code : "internal",
                  message: err instanceof Error ? err.message : String(err),
                },
              });
            }
          }
          return { mode: "files" as const, results, failed };
        }, device);
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Inbox (phone → PC share target)
  // ---------------------------------------------------------------------------

  server.registerTool(
    "phonebridge_inbox",
    {
      title: "Phone inbox: list, fetch or clear shared files",
      description:
        "The phone app exposes an /inbox root (收件箱) for files the user shares to PhoneBridge from other apps. action='list' lists inbox entries; action='fetch' downloads one file (with `path`) or all inbox files into the workspace (returns { results, failed }); action='clear' moves all inbox files to the phone's trash and needs approval on the phone (returns { ok, status, result } — status 'denied'/'expired' means nothing changed).",
      inputSchema: {
        action: z.enum(["list", "fetch", "clear"]).describe("What to do with the inbox"),
        path: z.string().min(1).optional().describe("fetch: specific inbox file (default all files)"),
        limit: z.number().int().min(1).max(200).optional().describe("list: max entries (default 100)"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ action, path: onePath, limit, device }) => {
      try {
        if (action === "list") {
          return ok(await withLink((l) => l.listDir("/inbox", { limit: limit ?? 100 }), device));
        }
        if (action === "clear") {
          return ok(await withLink((l) => performWrite(l, () => l.inboxClear()), device));
        }
        const result = await withLink(async (l) => {
          const info = await l.getInfo();
          const targets: string[] = onePath ? [onePath] : [];
          if (targets.length === 0) {
            const listing = await l.listDir("/inbox", { limit: limit ?? 50 });
            for (const e of listing.entries) {
              if (e.kind === "file") targets.push(e.path);
              if (targets.length >= 20) break;
            }
          }
          const results: Record<string, unknown>[] = [];
          const failed: { path: string; error: { code: string; message: string } }[] = [];
          for (const p of targets) {
            try {
              const one = await fetchToWorkspace(l, p, {
                workspace: config.workspace,
                deviceId: info.deviceId,
                maxBytes: config.maxFetchBytes,
                ifChanged: true,
              });
              results.push({ path: p, ...one });
            } catch (err) {
              failed.push({
                path: p,
                error: {
                  code: err instanceof PhoneBridgeError ? err.code : "internal",
                  message: err instanceof Error ? err.message : String(err),
                },
              });
            }
          }
          return { results, failed };
        }, device);
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // M3 writes: push / mkdir / move / delete (phone-side approval + trash)
  // ---------------------------------------------------------------------------

  server.registerTool(
    "phonebridge_push",
    {
      title: "Copy a local file to the phone",
      description:
        "Upload a local file (absolute path, or relative to the workspace) to a virtual path on the phone, e.g. path='/downloads/report.pdf'. Writes must be enabled in the phone app and allowed on that root; the phone shows an approval dialog/notification and only then writes the file (returns { ok:true, status:'approved', result:{path,size,sha256,...} }). If the user denies or does not answer, returns { ok:false, status:'denied'|'expired' } without changing anything. Existing targets need overwrite:true (otherwise error already_exists).",
      inputSchema: {
        localPath: z.string().min(1).describe("Local file to upload: absolute path, or relative to the workspace"),
        path: z.string().min(1).describe("Destination virtual path on the phone including file name, e.g. '/downloads/photo.jpg'"),
        overwrite: z.boolean().optional().describe("Replace an existing file (default false)"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ localPath, path: remotePath, overwrite, device }) => {
      try {
        const src = await resolveLocalSource(localPath, config.workspace);
        const outcome = await withLink(async (l) => {
          const info = await l.getInfo();
          const maxWrite = info.limits.maxWriteBytes ?? 64 * 1024 * 1024;
          if (src.size > maxWrite) {
            throw new PhoneBridgeError("too_large", `file is ${src.size} bytes, above the phone write limit of ${maxWrite} bytes`);
          }
          const data = await fsp.readFile(src.absPath);
          return performWrite(l, () => l.putContent(remotePath, data, { overwrite: overwrite ?? false }));
        }, device);
        return ok({ ...outcome, source: src.absPath, bytes: src.size, path: remotePath });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_mkdir",
    {
      title: "Create a directory on the phone",
      description:
        "Create a directory at a virtual path on the phone (e.g. '/downloads/Invoices'). Requires writes enabled and a writable root; the phone asks the owner for approval before creating it. parents defaults to true (create missing parents).",
      inputSchema: {
        path: z.string().min(1).describe("Virtual directory path to create"),
        parents: z.boolean().optional().describe("Create missing parent directories (default true)"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ path: remotePath, parents, device }) => {
      try {
        const outcome = await withLink((l) => performWrite(l, () => l.mkdir(remotePath, { parents: parents ?? true })), device);
        return ok(outcome);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_move",
    {
      title: "Move or rename a path on the phone",
      description:
        "Move/rename a file or directory inside the same shared root on the phone (virtual paths, e.g. from='/downloads/a.pdf', to='/downloads/2026/a.pdf'). Requires writes enabled + writable root + phone approval. Existing destinations need overwrite:true.",
      inputSchema: {
        from: z.string().min(1).describe("Source virtual path"),
        to: z.string().min(1).describe("Destination virtual path"),
        overwrite: z.boolean().optional().describe("Replace an existing destination (default false)"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ from, to, overwrite, device }) => {
      try {
        const outcome = await withLink((l) => performWrite(l, () => l.move(from, to, { overwrite: overwrite ?? false })), device);
        return ok(outcome);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "phonebridge_delete",
    {
      title: "Move a phone file or directory to the trash",
      description:
        "Delete a file or directory on the phone by moving it into the hidden .phonebridge-trash/<timestamp>/ folder inside the same root (recoverable manually, not shown in listings). Requires writes enabled + writable root; the phone asks the owner for approval. Non-empty directories need recursive:true (otherwise error not_empty). Shared roots themselves cannot be deleted.",
      inputSchema: {
        path: z.string().min(1).describe("Virtual path to remove"),
        recursive: z.boolean().optional().describe("Allow removing a non-empty directory (default false)"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ path: remotePath, recursive, device }) => {
      try {
        const outcome = await withLink((l) => performWrite(l, () => l.delete(remotePath, { recursive: recursive ?? false })), device);
        return ok(outcome);
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Audit log (M3)
  // ---------------------------------------------------------------------------

  server.registerTool(
    "phonebridge_audit",
    {
      title: "Read the phone's audit log",
      description:
        "Return recent security-relevant events recorded on the phone (newest first): pairing approvals/denials, file writes/mkdir/move/delete/inbox-clear outcomes (including denied/expired attempts). Filter with `action` prefix (e.g. 'write', 'pair', 'write.put'), `since` (epoch ms) and `limit` (default 50, max 500). The phone keeps a bounded in-memory ring of the last 500 entries.",
      inputSchema: {
        limit: z.number().int().min(1).max(500).optional().describe("Max entries to return (default 50)"),
        since: z.number().int().min(0).optional().describe("Only entries at/after this epoch time (ms)"),
        action: z.string().min(1).optional().describe("Only entries whose action starts with this prefix"),
        device: DEVICE_SCHEMA,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit, since, action, device }) => {
      try {
        return ok(await withLink((l) => l.audit({ limit, since, action }), device));
      } catch (err) {
        return fail(err);
      }
    },
  );

  return server;
}

export type { Entry, SearchResult };
