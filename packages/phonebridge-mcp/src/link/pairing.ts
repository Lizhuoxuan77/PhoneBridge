import {
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
} from "node:crypto";
import { PhoneBridgeError } from "./link.js";

/**
 * Pairing client (protocol v0.2 §6.7): P-256 ECDH + HKDF-SHA256 + AES-256-GCM.
 *
 * The PC generates an ephemeral key pair per pairing request. The phone shows a
 * 6-digit SAS derived from the shared secret; the device token is only encrypted
 * with a key from the same secret, so the user comparing the digits on both
 * sides catches a man-in-the-middle.
 */

export interface PairingSession {
  baseUrl: string;
  pairId: string;
  privateKey: KeyObject;
  shared: Buffer;
  /** 6 digits without separator, e.g. "482913" */
  code: string;
  /** Display form, e.g. "482 913" */
  displayCode: string;
  phoneDeviceId: string;
  phoneName: string;
  phonePlatform: string;
  expiresAt: number;
}

export interface PairStatusResult {
  status: "pending" | "approved" | "denied" | "expired";
  sealed?: string;
  phone?: { deviceId: string; name: string; platform: string };
}

function hkdf(shared: Buffer, pairId: string, info: string, len: number): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.from(pairId, "utf8"), Buffer.from(info, "utf8"), len));
}

export function sasCode(shared: Buffer, pairId: string): string {
  const d = hkdf(shared, pairId, "phonebridge-sas", 4);
  return String(d.readUInt32BE(0) % 1_000_000).padStart(6, "0");
}

export function formatSas(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

export function decryptSealedToken(sealedB64: string, shared: Buffer, pairId: string): string {
  let raw: Buffer;
  try {
    raw = Buffer.from(sealedB64, "base64");
  } catch {
    throw new PhoneBridgeError("pairing_failed", "phone returned malformed sealed token");
  }
  if (raw.length < 12 + 16 + 1) throw new PhoneBridgeError("pairing_failed", "phone returned truncated sealed token");
  const key = hkdf(shared, pairId, "phonebridge-token", 32);
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(Buffer.from(pairId, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new PhoneBridgeError("sas_mismatch", "could not decrypt the device token; pairing check failed");
  }
}

async function parseError(res: Response, baseUrl: string): Promise<PhoneBridgeError> {
  let code = "http_error";
  let message = `HTTP ${res.status} from phone`;
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    if (body?.error?.code) {
      code = String(body.error.code);
      message = String(body.error.message ?? message);
    }
  } catch {
    // keep defaults
  }
  if (code === "unreachable") return new PhoneBridgeError("unreachable", `cannot reach phone at ${baseUrl}: ${message}`);
  return new PhoneBridgeError(code, message, res.status);
}

async function fetchJson(
  baseUrl: string,
  pathname: string,
  init: RequestInit & { timeoutMs: number },
): Promise<Record<string, unknown>> {
  const { timeoutMs, ...rest } = init;
  const url = baseUrl.replace(/\/+$/, "") + pathname;
  let res: Response;
  try {
    res = await fetch(url, { ...rest, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new PhoneBridgeError("unreachable", `cannot reach phone at ${baseUrl}: ${reason}`);
  }
  if (!res.ok) throw await parseError(res, baseUrl);
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    throw new PhoneBridgeError("bad_response", `phone returned invalid JSON for ${pathname}`, res.status);
  }
}

export async function requestPairing(
  baseUrl: string,
  input: { clientId: string; clientName: string; clientPlatform: string },
): Promise<PairingSession> {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const body = {
    v: 1,
    clientId: input.clientId,
    clientName: input.clientName,
    clientPlatform: input.clientPlatform,
    pubKey: publicDer.toString("base64"),
  };
  const reply = await fetchJson(baseUrl, "/v1/pair/request", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    timeoutMs: 12_000,
  });
  const pairId = typeof reply.pairId === "string" ? reply.pairId : "";
  const phonePubB64 = typeof reply.pubKey === "string" ? reply.pubKey : "";
  if (!pairId || !phonePubB64) {
    throw new PhoneBridgeError("bad_response", "phone pairing reply is missing pairId or pubKey");
  }
  let shared: Buffer;
  try {
    const phonePub = createPublicKey({ key: Buffer.from(phonePubB64, "base64"), format: "der", type: "spki" });
    shared = diffieHellman({ privateKey, publicKey: phonePub });
  } catch {
    throw new PhoneBridgeError("pairing_failed", "phone returned an invalid pairing public key");
  }
  const expiresInSec = typeof reply.expiresInSec === "number" && reply.expiresInSec > 0 ? reply.expiresInSec : 60;
  const code = sasCode(shared, pairId);
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    pairId,
    privateKey,
    shared,
    code,
    displayCode: formatSas(code),
    phoneDeviceId: typeof reply.phoneDeviceId === "string" ? reply.phoneDeviceId : "",
    phoneName: typeof reply.phoneName === "string" ? reply.phoneName : "Phone",
    phonePlatform: typeof reply.phonePlatform === "string" ? reply.phonePlatform : "unknown",
    expiresAt: Date.now() + expiresInSec * 1000,
  };
}

export async function pollPairing(session: PairingSession, waitMs: number): Promise<PairStatusResult> {
  const wait = Math.max(0, Math.min(25_000, Math.floor(waitMs)));
  const qs = new URLSearchParams({ pairId: session.pairId });
  if (wait > 0) qs.set("wait", String(wait));
  try {
    const reply = await fetchJson(session.baseUrl, `/v1/pair/status?${qs.toString()}`, {
      method: "GET",
      timeoutMs: wait + 8_000,
    });
    const status = reply.status;
    if (status === "approved") {
      return {
        status: "approved",
        sealed: typeof reply.sealed === "string" ? reply.sealed : undefined,
        phone:
          reply.phone && typeof reply.phone === "object"
            ? (reply.phone as { deviceId: string; name: string; platform: string })
            : undefined,
      };
    }
    if (status === "denied" || status === "expired") return { status };
    return { status: "pending" };
  } catch (err) {
    if (err instanceof PhoneBridgeError && err.code === "not_found") return { status: "expired" };
    throw err;
  }
}
