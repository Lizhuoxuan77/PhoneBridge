import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DISCOVERY_PORT } from "./link/discovery.js";

export interface PhoneBridgeConfig {
  /** Phone base URL, e.g. http://192.168.1.23:8787. Optional: omitted means UDP broadcast discovery. */
  url?: string;
  token?: string;
  /** Local directory where fetched files are stored */
  workspace: string;
  deviceLabel: string;
  maxFetchBytes: number;
  /** UDP port used for device discovery broadcasts */
  discoveryPort: number;
  /** Optional custom BLE scanner command (defaults to the bundled Windows helper) */
  bleScanner?: string;
  /** Try joining the phone's Wi-Fi Direct group when UDP/BLE discovery is not enough (default on) */
  p2pEnabled: boolean;
  /** Substring of the P2P device name to join (default "PhoneBridge") */
  p2pDevice: string;
  /** Optional custom Wi-Fi Direct helper command (defaults to tools/wifidirect.ps1 on Windows) */
  p2pHelper?: string;
  /** Optional custom BLE GATT reader command (defaults to tools/ble-gatt.ps1 on Windows) */
  gattHelper?: string;
}

export function configFilePath(): string {
  return path.join(os.homedir(), ".phonebridge", "config.json");
}

function readConfigFile(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configFilePath(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

export function normalizeBaseUrl(raw: string): string {
  let u = raw.trim();
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`;
  return u.replace(/\/+$/, "");
}

function offValue(raw: unknown): boolean {
  if (raw === false) return true;
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    return v === "off" || v === "false" || v === "0" || v === "no" || v === "disabled";
  }
  return false;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PhoneBridgeConfig {
  const file = readConfigFile();
  const url = nonEmpty(env.PHONEBRIDGE_URL) ?? nonEmpty(file.url);
  const token = nonEmpty(env.PHONEBRIDGE_TOKEN) ?? nonEmpty(file.token);
  const workspaceRaw =
    nonEmpty(env.PHONEBRIDGE_WORKSPACE) ?? nonEmpty(file.workspace) ?? path.join(os.homedir(), ".phonebridge", "workspace");
  const maxRaw = nonEmpty(env.PHONEBRIDGE_MAX_FETCH_BYTES) ?? file.maxFetchBytes;
  const maxNum = typeof maxRaw === "number" ? maxRaw : typeof maxRaw === "string" ? Number(maxRaw) : Number.NaN;
  const discRaw = nonEmpty(env.PHONEBRIDGE_DISCOVERY_PORT) ?? file.discoveryPort;
  const discNum = typeof discRaw === "number" ? discRaw : typeof discRaw === "string" ? Number(discRaw) : Number.NaN;
  return {
    url: url ? normalizeBaseUrl(url) : undefined,
    token,
    workspace: path.resolve(workspaceRaw),
    deviceLabel: nonEmpty(env.PHONEBRIDGE_DEVICE_LABEL) ?? nonEmpty(file.deviceLabel) ?? "phone",
    maxFetchBytes: Number.isFinite(maxNum) && maxNum > 0 ? Math.floor(maxNum) : 512 * 1024 * 1024,
    discoveryPort:
      Number.isInteger(discNum) && discNum > 0 && discNum <= 65535 ? Math.floor(discNum) : DISCOVERY_PORT,
    bleScanner: nonEmpty(env.PHONEBRIDGE_BLE_SCANNER) ?? nonEmpty(file.bleScanner),
    p2pEnabled: !(offValue(env.PHONEBRIDGE_P2P) || offValue(file.p2p)),
    p2pDevice: nonEmpty(env.PHONEBRIDGE_P2P_DEVICE) ?? nonEmpty(file.p2pDevice) ?? "PhoneBridge",
    p2pHelper: nonEmpty(env.PHONEBRIDGE_P2P_HELPER) ?? nonEmpty(file.p2pHelper),
    gattHelper: nonEmpty(env.PHONEBRIDGE_GATT_HELPER) ?? nonEmpty(file.gattHelper),
  };
}
