import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DISCOVERY_PORT } from "./link/discovery.js";

export interface StoredCredential {
  phoneDeviceId: string;
  phoneName: string;
  phonePlatform?: string;
  token: string;
  pairedAt: string;
  /** Base URL saved during pairing so several phones can be addressed by id/name. */
  url?: string;
}

export type TokenSource = "env" | "file" | "credential" | "none";

export interface PhoneBridgeConfig {
  /** Phone base URL, e.g. http://192.168.1.23:8787. Optional: omitted means UDP broadcast discovery. */
  url?: string;
  token?: string;
  tokenSource: TokenSource;
  /** Stable per-PC identifier used for pairing and credential keys. */
  clientId: string;
  /** Device tokens issued by the phone during pairing (never logged). */
  credentials: StoredCredential[];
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

/** Merge fields into ~/.phonebridge/config.json atomically, preserving other keys. */
export function writeConfigFile(patch: Record<string, unknown>): void {
  const current = readConfigFile();
  const next = { ...current, ...patch };
  const file = configFilePath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function parseCredentials(raw: unknown): StoredCredential[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredCredential[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    const token = nonEmpty(c.token);
    const phoneDeviceId = nonEmpty(c.phoneDeviceId);
    if (!token || !phoneDeviceId) continue;
    const url = nonEmpty(c.url);
    out.push({
      phoneDeviceId,
      phoneName: nonEmpty(c.phoneName) ?? "Phone",
      phonePlatform: nonEmpty(c.phonePlatform),
      token,
      pairedAt: nonEmpty(c.pairedAt) ?? "",
      ...(url ? { url: normalizeBaseUrl(url) } : {}),
    });
  }
  return out;
}

/** Return the persistent client id, creating and saving one on first use. */
export function ensureClientId(preferred?: string): string {
  const fromEnv = nonEmpty(process.env.PHONEBRIDGE_CLIENT_ID);
  if (preferred) return preferred;
  if (fromEnv) return fromEnv;
  const file = readConfigFile();
  const existing = nonEmpty(file.clientId);
  if (existing) return existing;
  const fresh = randomUUID();
  writeConfigFile({ clientId: fresh });
  return fresh;
}

/** Replace any credential for the same phone and persist it. */
export function saveCredential(cred: StoredCredential): void {
  const file = readConfigFile();
  const existing = parseCredentials(file.credentials).filter((c) => c.phoneDeviceId !== cred.phoneDeviceId);
  existing.push(cred);
  writeConfigFile({ credentials: existing });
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
  const credentials = parseCredentials(file.credentials);
  const envToken = nonEmpty(env.PHONEBRIDGE_TOKEN);
  const fileToken = nonEmpty(file.token);
  const credToken = credentials.length > 0 ? credentials[0].token : undefined;
  const token = envToken ?? fileToken ?? credToken;
  const tokenSource: TokenSource = envToken ? "env" : fileToken ? "file" : credToken ? "credential" : "none";
  const url = nonEmpty(env.PHONEBRIDGE_URL) ?? nonEmpty(file.url);
  const workspaceRaw =
    nonEmpty(env.PHONEBRIDGE_WORKSPACE) ?? nonEmpty(file.workspace) ?? path.join(os.homedir(), ".phonebridge", "workspace");
  const maxRaw = nonEmpty(env.PHONEBRIDGE_MAX_FETCH_BYTES) ?? file.maxFetchBytes;
  const maxNum = typeof maxRaw === "number" ? maxRaw : typeof maxRaw === "string" ? Number(maxRaw) : Number.NaN;
  const discRaw = nonEmpty(env.PHONEBRIDGE_DISCOVERY_PORT) ?? file.discoveryPort;
  const discNum = typeof discRaw === "number" ? discRaw : typeof discRaw === "string" ? Number(discRaw) : Number.NaN;
  return {
    url: url ? normalizeBaseUrl(url) : undefined,
    token,
    tokenSource,
    clientId: nonEmpty(env.PHONEBRIDGE_CLIENT_ID) ?? nonEmpty(file.clientId) ?? "",
    credentials,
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
