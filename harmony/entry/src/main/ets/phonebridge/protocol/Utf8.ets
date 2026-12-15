/**
 * 纯 TS/ArkTS 的 UTF-8 编解码与 NUL 检查，避免协议层依赖平台 API（便于 Node 单测）。
 */

export function encodeUtf8(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xDC00 && low <= 0xDFFF) {
        code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00);
        i++;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F));
    } else if (code < 0x10000) {
      out.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F));
    } else {
      out.push(
        0xF0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3F),
        0x80 | ((code >> 6) & 0x3F),
        0x80 | (code & 0x3F)
      );
    }
  }
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) {
    bytes[i] = out[i];
  }
  return bytes;
}

function appendCodePoint(chars: string[], cp: number): void {
  if (cp < 0x10000) {
    chars.push(String.fromCharCode(cp));
  } else {
    const v = cp - 0x10000;
    chars.push(String.fromCharCode(0xD800 + (v >> 10), 0xDC00 + (v & 0x3FF)));
  }
}

/** 非法 UTF-8 序列替换为 U+FFFD，与 Kotlin String(bytes, UTF_8) 行为一致。 */
export function decodeUtf8(bytes: Uint8Array, start: number = 0, end: number = -1): string {
  const stop = end < 0 ? bytes.length : Math.min(end, bytes.length);
  const chars: string[] = [];
  let i = start;
  while (i < stop) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      chars.push(String.fromCharCode(b0));
      i++;
      continue;
    }
    let need = 0;
    let cp = 0;
    let min = 0;
    if ((b0 & 0xE0) === 0xC0) {
      need = 2;
      cp = b0 & 0x1F;
      min = 0x80;
    } else if ((b0 & 0xF0) === 0xE0) {
      need = 3;
      cp = b0 & 0x0F;
      min = 0x800;
    } else if ((b0 & 0xF8) === 0xF0) {
      need = 4;
      cp = b0 & 0x07;
      min = 0x10000;
    } else {
      chars.push('\uFFFD');
      i++;
      continue;
    }
    let valid = true;
    if (i + need > stop) {
      valid = false;
    } else {
      for (let k = 1; k < need; k++) {
        const bk = bytes[i + k];
        if ((bk & 0xC0) !== 0x80) {
          valid = false;
          break;
        }
        cp = (cp << 6) | (bk & 0x3F);
      }
    }
    if (!valid || cp < min || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) {
      // 与标准解码器一致：只消耗当前首字节，后续字节各自重新判定。
      chars.push('\uFFFD');
      i++;
      continue;
    }
    appendCodePoint(chars, cp);
    i += need;
  }
  return chars.join('');
}

export function containsNul(bytes: Uint8Array, start: number = 0, end: number = -1): boolean {
  const stop = end < 0 ? bytes.length : Math.min(end, bytes.length);
  for (let i = start; i < stop; i++) {
    if (bytes[i] === 0) {
      return true;
    }
  }
  return false;
}

export function toHex(bytes: Uint8Array, count: number = -1): string {
  const hexChars = '0123456789abcdef';
  const n = count < 0 ? bytes.length : Math.min(count, bytes.length);
  let out = '';
  for (let i = 0; i < n; i++) {
    const v = bytes[i];
    out += hexChars.charAt((v >> 4) & 0x0F) + hexChars.charAt(v & 0x0F);
  }
  return out;
}
