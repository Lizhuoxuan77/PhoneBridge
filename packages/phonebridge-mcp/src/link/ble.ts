import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * BLE discovery. The phone advertises a tiny Manufacturer Specific Data record
 * (see docs/protocol.md §7.1). Scanning needs an OS-specific helper that prints
 * one JSON advert per line:
 *
 *   {"address":"<bt addr>","rssi":-60,"port":8787,"ip":"192.168.43.1","idHash":"1a2b3c4d","p2p":true}
 *
 * "p2p": true mirrors flags bit1 (P2P ready, GATT rendezvous info available).
 * On Windows the bundled tools/ble-scan.ps1 (PowerShell 5.1 + WinRT) is used by
 * default; any other helper can be supplied with PHONEBRIDGE_BLE_SCANNER.
 */

export interface BlePhone {
  /** Base URL for the phone HTTP service, e.g. http://192.168.43.1:8787 */
  address: string;
  host: string;
  port: number;
  idHash: string;
  rssi?: number;
  /** Bluetooth address reported by the scanner (decimal or AA:BB:...), for BLE GATT */
  btAddress?: string;
  /** flags bit1: the phone's GATT rendezvous info (Wi-Fi Direct ready) is available */
  p2pReady?: boolean;
}

export interface BleScanOutcome {
  phones: BlePhone[];
  error?: string;
}

/** Split a command string into argv, honouring double quotes. */
export function splitCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = false;
  let any = false;
  for (const ch of cmd) {
    if (ch === '"') {
      quote = !quote;
      any = true;
      continue;
    }
    if (!quote && /\s/.test(ch)) {
      if (any) {
        out.push(cur);
        cur = "";
        any = false;
      }
      continue;
    }
    cur += ch;
    any = true;
  }
  if (any) out.push(cur);
  return out;
}

/** Parse one scanner output line into a reachable phone endpoint. */
export function parseBleAdvert(line: string): BlePhone | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const ip = typeof o.ip === "string" ? o.ip.trim() : "";
  const port = typeof o.port === "number" ? o.port : Number(o.port);
  if (!ip || ip === "0.0.0.0" || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const rawAddr = o.address;
  const btAddress =
    typeof rawAddr === "string" && rawAddr.trim() !== ""
      ? rawAddr.trim()
      : typeof rawAddr === "number"
        ? String(rawAddr)
        : undefined;
  const p2pReady = o.p2p === true || o.p2p === 1 || o.p2p === "true";
  return {
    address: `http://${ip}:${port}`,
    host: ip,
    port,
    idHash: typeof o.idHash === "string" ? o.idHash : "",
    rssi: typeof o.rssi === "number" ? o.rssi : undefined,
    btAddress,
    p2pReady,
  };
}

function defaultScanner(timeoutMs: number): { command: string; args: string[] } | null {
  if (process.platform !== "win32") return null;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.resolve(here, "..", "..", "tools", "ble-scan.ps1");
  if (!fs.existsSync(script)) return null;
  const sysRoot = process.env.SystemRoot ?? "C:\\Windows";
  const ps = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!fs.existsSync(ps)) return null;
  return {
    command: ps,
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-TimeoutMs", String(timeoutMs)],
  };
}

export function scanBle(opts: { scanner?: string; timeoutMs?: number } = {}): Promise<BleScanOutcome> {
  const timeoutMs = opts.timeoutMs ?? 4000;
  let command: string;
  let args: string[];
  if (opts.scanner && opts.scanner.trim() !== "") {
    const parts = splitCommand(opts.scanner.trim());
    if (parts.length === 0) return Promise.resolve({ phones: [], error: "empty BLE scanner command" });
    command = parts[0];
    args = parts.slice(1);
  } else {
    const def = defaultScanner(timeoutMs);
    if (!def) return Promise.resolve({ phones: [], error: "no BLE scanner helper available on this platform" });
    command = def.command;
    args = def.args;
  }

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const finish = (outcome: BleScanOutcome): void => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      resolve(outcome);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ phones: [], error: `cannot start BLE scanner: ${(err as Error).message}` });
      return;
    }
    killTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish({ phones: [], error: "BLE scanner timed out" });
    }, timeoutMs + 4000);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => (stdout += d));
    child.stderr?.on("data", (d: string) => (stderr += d));
    child.on("error", (err) => finish({ phones: [], error: `cannot start BLE scanner: ${err.message}` }));
    child.on("close", (code) => {
      if (code !== 0) {
        finish({ phones: [], error: (stderr.trim() || `BLE scanner exited with code ${code}`).slice(0, 300) });
        return;
      }
      const seen = new Map<string, BlePhone>();
      for (const line of stdout.split(/\r?\n/)) {
        const p = parseBleAdvert(line.trim());
        if (p) seen.set(p.address, p);
      }
      const phones = [...seen.values()].sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
      finish({ phones, error: phones.length === 0 ? (stderr.trim() || undefined) : undefined });
    });
  });
}
