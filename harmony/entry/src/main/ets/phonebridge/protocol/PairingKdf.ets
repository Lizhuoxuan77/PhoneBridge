import { encodeUtf8, toHex } from './Utf8';
import { sha256 } from './Sha256';

/**
 * 配对用的纯逻辑密码学辅助（协议 v0.2 §6.7）：HMAC-SHA256、HKDF-SHA256、SAS 码、
 * Base64/Base64URL 与十六进制。不依赖平台 API，可在 Node 单测中与 node:crypto 对照。
 */

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  const block = new Uint8Array(64);
  if (key.length > 64) {
    block.set(sha256(key), 0);
  } else {
    block.set(key, 0);
  }
  const inner = new Uint8Array(64 + message.length);
  const outer = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    inner[i] = block[i] ^ 0x36;
    outer[i] = block[i] ^ 0x5c;
  }
  inner.set(message, 64);
  outer.set(sha256(inner), 64);
  return sha256(outer);
}

/** RFC 5869 HKDF-SHA256（Extract + Expand），与 Node crypto.hkdfSync / Android 实现一致。 */
export function hkdfSha256(shared: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  const saltKey = salt.length === 0 ? new Uint8Array(32) : salt;
  const prk = hmacSha256(saltKey, shared);
  const blocks = Math.ceil(length / 32);
  const out = new Uint8Array(blocks * 32);
  let prev = new Uint8Array(0);
  let offset = 0;
  for (let i = 1; i <= blocks; i++) {
    let input = concat(prev, info);
    input = concat(input, new Uint8Array([i & 0xff]));
    const t = hmacSha256(prk, input);
    out.set(t, offset);
    offset += 32;
    prev = t;
  }
  return out.slice(0, length);
}

export function sasCode(shared: Uint8Array, pairId: string): string {
  const d = hkdfSha256(shared, encodeUtf8(pairId), encodeUtf8('phonebridge-sas'), 4);
  const n = ((d[0] * 0x1000000) + (d[1] << 16) + (d[2] << 8) + d[3]) >>> 0;
  return String(n % 1000000).padStart(6, '0');
}

export function formatSas(code: string): string {
  return code.length === 6 ? code.substring(0, 3) + ' ' + code.substring(3) : code;
}

export function sha256HexText(text: string): string {
  return toHex(sha256(encodeUtf8(text)));
}

export function hexEncode(bytes: Uint8Array): string {
  return toHex(bytes);
}

export function base64Encode(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i + 2 < bytes.length) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64_ALPHABET.charAt((n >> 18) & 0x3f) + B64_ALPHABET.charAt((n >> 12) & 0x3f) +
      B64_ALPHABET.charAt((n >> 6) & 0x3f) + B64_ALPHABET.charAt(n & 0x3f);
    i += 3;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i] << 16;
    out += B64_ALPHABET.charAt((n >> 18) & 0x3f) + B64_ALPHABET.charAt((n >> 12) & 0x3f) + '==';
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64_ALPHABET.charAt((n >> 18) & 0x3f) + B64_ALPHABET.charAt((n >> 12) & 0x3f) +
      B64_ALPHABET.charAt((n >> 6) & 0x3f) + '=';
  }
  return out;
}

export function base64Decode(text: string): Uint8Array {
  const clean = text.split('\r').join('').split('\n').join('').trim();
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean.charAt(i);
    if (ch === '=') {
      break;
    }
    const idx = B64_ALPHABET.indexOf(ch);
    if (idx < 0) {
      throw new Error('invalid base64');
    }
    buffer = (buffer << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  const result = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) {
    result[i] = out[i];
  }
  return result;
}

export function base64UrlEncodeNoPad(bytes: Uint8Array): string {
  return base64Encode(bytes).split('+').join('-').split('/').join('_').split('=').join('');
}
