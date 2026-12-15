import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { splitCommand } from "./ble.js";

/**
 * Wi-Fi Direct (P2P) transport bootstrap.
 *
 * The Android app is the P2P Group Owner; the PC joins its group through an
 * OS helper and then talks plain HTTP to the group-owner address (usually
 * 192.168.49.1). The helper prints one JSON line when joined and stays alive
 * holding the P2P connection, so the child process must be kept around for as
 * long as the link is in use.
 *
 * On Windows the bundled tools/wifidirect.ps1 (PowerShell 5.1 + WinRT
 * WiFiDirectDevice) is used by default; any helper that follows the same
 * protocol can be supplied with PHONEBRIDGE_P2P_HELPER.
 */

export const P2P_HTTP_PORT = 8787;
const DEFAULT_JOIN_TIMEOUT_MS = 30_000;
const DEFAULT_DEVICE_NAME = "PhoneBridge";

export interface P2pPhone {
  /** Base URL for the phone HTTP service over the P2P link, e.g. http://192.168.49.1:8787 */
  address: string;
  /** Group owner (phone) IPv4 address */
  host: string;
  port: number;
  /** This PC's address inside the P2P group */
  pcIp?: string;
  deviceName?: string;
}

export interface P2pJoinOutcome {
  phone?: P2pPhone;
  error?: string;
}

interface ActiveSession {
  child: ChildProcess;
  phone: P2pPhone;
}

let active: ActiveSession | null = null;

function defaultHelper(): { command: string; baseArgs: string[] } | null {
  if (process.platform !== "win32") return null;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.resolve(here, "..", "..", "tools", "wifidirect.ps1");
  if (!fs.existsSync(script)) return null;
  const sysRoot = process.env.SystemRoot ?? "C:\\Windows";
  const ps = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!fs.existsSync(ps)) return null;
  return {
    command: ps,
    baseArgs: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
  };
}

/**
 * Join the phone's Wi-Fi Direct group (or reuse an existing live session).
 * Resolves with the phone's P2P HTTP endpoint, or `error` when the helper is
 * unavailable / the group cannot be joined. Never throws.
 */
export function joinP2p(
  opts: { helper?: string; deviceName?: string; timeoutMs?: number } = {},
): Promise<P2pJoinOutcome> {
  if (active && active.child.exitCode === null && !active.child.killed) {
    return Promise.resolve({ phone: active.phone });
  }
  active = null;

  const timeoutMs = opts.timeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
  const deviceName = opts.deviceName?.trim() || DEFAULT_DEVICE_NAME;

  let command: string;
  let args: string[];
  if (opts.helper && opts.helper.trim() !== "") {
    const parts = splitCommand(opts.helper.trim());
    if (parts.length === 0) return Promise.resolve({ error: "empty Wi-Fi Direct helper command" });
    command = parts[0];
    args = [...parts.slice(1), "-Action", "join", "-DeviceName", deviceName, "-ParentPid", String(process.pid)];
  } else {
    const def = defaultHelper();
    if (!def) {
      return Promise.resolve({
        error:
          process.platform === "win32"
            ? "Wi-Fi Direct helper script (tools/wifidirect.ps1) not found"
            : "joining a Wi-Fi Direct group is only implemented on Windows for now",
      });
    }
    command = def.command;
    args = [
      ...def.baseArgs,
      "-Action",
      "join",
      "-DeviceName",
      deviceName,
      "-ParentPid",
      String(process.pid),
      "-TimeoutMs",
      "12000",
    ];
  }

  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ error: `cannot start Wi-Fi Direct helper: ${(err as Error).message}` });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const detach = (): void => {
      try {
        child.stdout?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stderr?.destroy();
      } catch {
        // ignore
      }
      try {
        child.unref();
      } catch {
        // ignore
      }
    };

    const finish = (outcome: P2pJoinOutcome, keepRunning: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (!keepRunning) {
        try {
          child.kill();
        } catch {
          // ignore
        }
        detach();
        resolve(outcome);
        return;
      }
      active = { child, phone: outcome.phone! };
      child.once("exit", () => {
        if (active?.child === child) active = null;
      });
      detach();
      resolve(outcome);
    };

    timer = setTimeout(() => {
      finish({ error: `Wi-Fi Direct join timed out after ${timeoutMs} ms` }, false);
    }, timeoutMs);

    const handleLine = (raw: string): void => {
      const line = raw.trim();
      if (!line.startsWith("{")) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.event !== "joined") return;
      const host = typeof msg.goIp === "string" ? msg.goIp.trim() : "";
      const port = typeof msg.port === "number" ? msg.port : Number(msg.port);
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
        finish({ error: `Wi-Fi Direct helper returned an invalid join result: ${line}` }, false);
        return;
      }
      finish(
        {
          phone: {
            address: `http://${host}:${port}`,
            host,
            port,
            pcIp: typeof msg.pcIp === "string" && msg.pcIp !== "" ? msg.pcIp : undefined,
            deviceName: typeof msg.deviceName === "string" && msg.deviceName !== "" ? msg.deviceName : undefined,
          },
        },
        true,
      );
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      let idx: number;
      while ((idx = stdout.indexOf("\n")) >= 0) {
        const line = stdout.slice(0, idx);
        stdout = stdout.slice(idx + 1);
        handleLine(line);
      }
    });
    child.stderr?.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (err) => finish({ error: `cannot start Wi-Fi Direct helper: ${err.message}` }, false));
    child.on("close", (code) => {
      if (settled) return;
      const reason = stderr.trim() || stdout.trim() || `exit code ${code}`;
      finish({ error: `Wi-Fi Direct join failed: ${reason.slice(0, 400)}` }, false);
    });
  });
}

/** Drop the P2P connection held by the helper process (if any). */
export function releaseP2p(): void {
  const current = active;
  active = null;
  if (!current) return;
  try {
    current.child.kill();
  } catch {
    // ignore
  }
}

process.once("exit", () => releaseP2p());
