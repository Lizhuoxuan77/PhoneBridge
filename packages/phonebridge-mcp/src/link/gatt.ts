import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { splitCommand } from "./ble.js";

/**
 * BLE GATT rendezvous reader.
 *
 * After a PhoneBridge BLE advert with the "P2P ready" flag is seen, the PC
 * connects to the phone over GATT and reads the info characteristic
 * (docs/protocol.md §7.1) to learn the P2P group-owner info:
 *
 *   {"v":1,"ready":true,"goIp":"192.168.49.1","port":8787,
 *    "ssid":"DIRECT-...","p2pDeviceName":"PhoneBridge","deviceName":"LMR-AL00"}
 *
 * On Windows the bundled tools/ble-gatt.ps1 (PowerShell 5.1 + WinRT
 * BluetoothLEDevice) is used by default; any helper that prints one JSON line
 *   {"event":"gatt","ok":true,"info":{...}}
 * can be supplied with PHONEBRIDGE_GATT_HELPER.
 */

export const GATT_SERVICE_UUID = "6e2f8a10-7b3c-4d5e-9f01-50484f4e454c";
export const GATT_INFO_CHAR_UUID = "6e2f8a11-7b3c-4d5e-9f01-50484f4e454c";
const DEFAULT_TIMEOUT_MS = 8000;

export interface P2pGattInfo {
  ready: boolean;
  goIp?: string;
  port?: number;
  ssid?: string;
  p2pDeviceName?: string;
  deviceName?: string;
}

export interface GattReadOutcome {
  info?: P2pGattInfo;
  error?: string;
}

function defaultHelper(): { command: string; baseArgs: string[] } | null {
  if (process.platform !== "win32") return null;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.resolve(here, "..", "..", "tools", "ble-gatt.ps1");
  if (!fs.existsSync(script)) return null;
  const sysRoot = process.env.SystemRoot ?? "C:\\Windows";
  const ps = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!fs.existsSync(ps)) return null;
  return {
    command: ps,
    baseArgs: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
  };
}

function ipv4(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(s) && s !== "0.0.0.0" ? s : undefined;
}

function parseGattLine(line: string): P2pGattInfo | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (o.event !== "gatt" || o.ok !== true) return null;
  const info = (o.info && typeof o.info === "object" ? o.info : {}) as Record<string, unknown>;
  const ready = info.ready === true;
  const portRaw = typeof info.port === "number" ? info.port : Number(info.port);
  const parsed: P2pGattInfo = {
    ready,
    port: Number.isInteger(portRaw) && portRaw >= 1 && portRaw <= 65535 ? portRaw : undefined,
    deviceName: typeof info.deviceName === "string" ? info.deviceName : undefined,
  };
  if (ready) {
    const goIp = ipv4(info.goIp);
    if (!goIp) return null; // malformed: ready but no reachable group-owner address
    parsed.goIp = goIp;
    if (typeof info.ssid === "string" && info.ssid !== "") parsed.ssid = info.ssid;
    if (typeof info.p2pDeviceName === "string" && info.p2pDeviceName !== "") {
      parsed.p2pDeviceName = info.p2pDeviceName;
    }
  }
  return parsed;
}

export function readGattInfo(opts: { helper?: string; address: string; timeoutMs?: number }): Promise<GattReadOutcome> {
  const address = opts.address.trim();
  if (!address) return Promise.resolve({ error: "missing Bluetooth address for GATT read" });
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let command: string;
  let args: string[];
  if (opts.helper && opts.helper.trim() !== "") {
    const parts = splitCommand(opts.helper.trim());
    if (parts.length === 0) return Promise.resolve({ error: "empty GATT helper command" });
    command = parts[0];
    args = [...parts.slice(1), "-Address", address];
  } else {
    const def = defaultHelper();
    if (!def) {
      return Promise.resolve({
        error:
          process.platform === "win32"
            ? "GATT helper script (tools/ble-gatt.ps1) not found"
            : "BLE GATT rendezvous is only implemented on Windows for now",
      });
    }
    command = def.command;
    args = [...def.baseArgs, "-Address", address];
  }

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ error: `cannot start GATT helper: ${(err as Error).message}` });
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const finish = (outcome: GattReadOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // ignore
      }
      resolve(outcome);
    };
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish({ error: `GATT read timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => (stdout += d));
    child.stderr?.on("data", (d: string) => (stderr += d));
    child.on("error", (err) => finish({ error: `cannot start GATT helper: ${err.message}` }));
    child.on("close", (code) => {
      if (code !== 0) {
        finish({ error: (stderr.trim() || `GATT helper exited with code ${code}`).slice(0, 300) });
        return;
      }
      for (const line of stdout.split(/\r?\n/)) {
        const info = parseGattLine(line.trim());
        if (info) {
          finish({ info });
          return;
        }
      }
      finish({ error: (stderr.trim() || "GATT helper returned no valid info line").slice(0, 300) });
    });
  });
}
