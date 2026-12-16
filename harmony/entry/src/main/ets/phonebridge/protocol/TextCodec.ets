import { ProtocolError } from './ProtocolError';
import { decodeUtf8, containsNul } from './Utf8';

/** Decoded text + the concrete encoding that was used (utf-8 / gbk / utf-16le / utf-16be). */
export class DecodedText {
  text: string;
  encoding: string;

  constructor(text: string, encoding: string) {
    this.text = text;
    this.encoding = encoding;
  }
}

export class LineSpec {
  start: number;
  /** null means "to the last line" */
  end: number | null;

  constructor(start: number, end: number | null) {
    this.start = start;
    this.end = end;
  }
}

export class LineSelection {
  text: string;
  lineStart: number;
  lineEnd: number;
  totalLines: number;
  truncated: boolean;

  constructor(text: string, lineStart: number, lineEnd: number, totalLines: number, truncated: boolean) {
    this.text = text;
    this.lineStart = lineStart;
    this.lineEnd = lineEnd;
    this.totalLines = totalLines;
    this.truncated = truncated;
  }
}

export type GbkDecoder = (bytes: Uint8Array) => string;

const MAX_TEXT_CHARS: number = 262144;

export function normalizeEncoding(raw?: string): string {
  const key = (raw === undefined || raw === null ? 'auto' : raw).trim().toLowerCase();
  if (key === 'auto') {
    return 'auto';
  }
  if (key === 'utf-8' || key === 'utf8') {
    return 'utf-8';
  }
  if (key === 'gbk') {
    return 'gbk';
  }
  if (key === 'utf-16' || key === 'utf16') {
    return 'utf-16';
  }
  if (key === 'utf-16le' || key === 'utf16le') {
    return 'utf-16le';
  }
  if (key === 'utf-16be' || key === 'utf16be') {
    return 'utf-16be';
  }
  throw new ProtocolError(400, 'bad_request',
    'encoding must be auto, utf-8, gbk, utf-16, utf-16le or utf-16be');
}

/** @return [encoding, bomLength] or null when there is no BOM. */
export function detectBom(bytes: Uint8Array): [string, number] | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return ['utf-8', 3];
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return ['utf-16le', 2];
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return ['utf-16be', 2];
  }
  return null;
}

function decodeUtf16(bytes: Uint8Array, le: boolean): string {
  const n = bytes.length;
  if (n === 0) {
    return '';
  }
  let out = '';
  let i = 0;
  while (i + 1 < n) {
    const a = bytes[i];
    const b = bytes[i + 1];
    const code = le ? (a | (b << 8)) : ((a << 8) | b);
    if (code >= 0xd800 && code <= 0xdbff && i + 3 < n) {
      const c = bytes[i + 2];
      const d = bytes[i + 3];
      const low = le ? (c | (d << 8)) : ((c << 8) | d);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        out += String.fromCharCode(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff));
        i += 4;
        continue;
      }
    }
    out += String.fromCharCode(code);
    i += 2;
  }
  if (out.length > 0 && out.charCodeAt(0) === 0xfeff) {
    out = out.substring(1);
  }
  return out;
}

function sliceBytes(bytes: Uint8Array, skip: number): Uint8Array {
  if (skip <= 0) {
    return bytes;
  }
  return bytes.slice(skip);
}

/**
 * Decode bytes with auto/utf-8/gbk/utf-16le/utf-16be. GBK needs a platform decoder injected
 * (`gbkDecoder`: HarmonyOS util.TextDecoder('gbk') in the app, Node TextDecoder('gbk') in tests).
 */
export function decodeText(bytes: Uint8Array, requested?: string, gbkDecoder?: GbkDecoder | null): DecodedText {
  let enc = normalizeEncoding(requested);
  let slice = bytes;
  if (enc === 'auto' || enc === 'utf-16') {
    const bom = detectBom(bytes);
    if (bom !== null) {
      enc = bom[0];
      slice = sliceBytes(bytes, bom[1]);
    } else {
      enc = enc === 'utf-16' ? 'utf-16le' : 'utf-8';
    }
  } else if (enc === 'utf-8') {
    const bom = detectBom(bytes);
    if (bom !== null && bom[0] === 'utf-8') {
      slice = sliceBytes(bytes, bom[1]);
    }
  }
  let text: string;
  if (enc === 'gbk') {
    if (gbkDecoder === undefined || gbkDecoder === null) {
      throw new ProtocolError(500, 'internal', 'GBK text decoding is not configured on this phone');
    }
    text = gbkDecoder(slice);
  } else if (enc === 'utf-16le' || enc === 'utf-16be') {
    text = decodeUtf16(slice, enc === 'utf-16le');
  } else {
    text = decodeUtf8(slice);
    if (text.length > 0 && text.charCodeAt(0) === 0xfeff) {
      text = text.substring(1);
    }
  }
  return new DecodedText(text, enc);
}

export function parseLineSpec(raw?: string): LineSpec | null {
  if (raw === undefined || raw === null || raw.trim().length === 0) {
    return null;
  }
  const s = raw.trim();
  const re = new RegExp('^(\\d+)(?:-(\\d*))?$');
  const m = re.exec(s);
  if (m === null) {
    throw new ProtocolError(400, 'bad_request', "lines must look like '10-20', '10-' or '10'");
  }
  const start = Number(m[1]);
  if (!isFinite(start) || start < 1) {
    throw new ProtocolError(400, 'bad_request', 'lines start must be >= 1');
  }
  const hasDash = s.indexOf('-') >= 0;
  let end: number | null = null;
  if (hasDash) {
    if (m[2] !== '') {
      const e = Number(m[2]);
      if (!isFinite(e) || e < start) {
        throw new ProtocolError(400, 'bad_request', 'lines end must be >= start');
      }
      end = e;
    }
  } else {
    end = start;
  }
  return new LineSpec(start, end);
}

/** Split lines; a trailing newline does not produce an extra empty line. */
export function splitLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(new RegExp('\\r\\n', 'g'), '\n').replace(new RegExp('\\r', 'g'), '\n');
  const parts = normalized.split('\n');
  if (parts.length > 1 && parts[parts.length - 1] === '') {
    parts.pop();
  }
  return parts;
}

export function selectLines(text: string, spec: LineSpec): LineSelection {
  const parts = splitLines(text);
  const totalLines = parts.length;
  let endLine = totalLines;
  if (spec.end !== null && spec.end < totalLines) {
    endLine = spec.end;
  }
  const lineEnd = endLine > 0 ? endLine : 0;
  let picked = '';
  if (spec.start <= totalLines && endLine >= spec.start) {
    const chosen: string[] = [];
    for (let i = spec.start - 1; i < endLine; i++) {
      chosen.push(parts[i]);
    }
    picked = chosen.join('\n');
  }
  let truncated = false;
  if (picked.length > MAX_TEXT_CHARS) {
    picked = picked.substring(0, MAX_TEXT_CHARS);
    truncated = true;
  }
  return new LineSelection(picked, spec.start, lineEnd, totalLines, truncated);
}

/** True when the slice has no NUL bytes (checked only for 8-bit encodings). */
export function hasNul(bytes: Uint8Array): boolean {
  return containsNul(bytes);
}
