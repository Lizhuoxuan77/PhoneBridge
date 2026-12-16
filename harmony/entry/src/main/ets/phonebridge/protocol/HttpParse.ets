import { ProtocolError } from './ProtocolError';

/** 解析后的 HTTP 请求（单请求短连接） */
export class HttpRequest {
  method: string;
  path: string;
  query: Map<string, string>;
  headers: Map<string, string>;
  body: Uint8Array;
  remoteIp: string;

  constructor(method: string, path: string, query: Map<string, string>, headers: Map<string, string>,
    body: Uint8Array = new Uint8Array(0), remoteIp: string = '') {
    this.method = method;
    this.path = path;
    this.query = query;
    this.headers = headers;
    this.body = body;
    this.remoteIp = remoteIp;
  }
}

function urlDecode(s: string): string {
  const plusFixed = s.split('+').join(' ');
  try {
    return decodeURIComponent(plusFixed);
  } catch (e) {
    throw new ProtocolError(400, 'bad_request', 'invalid url encoding');
  }
}

/**
 * 解析 HTTP 请求头（请求行 + 头部行，不含末尾空行）。与 Android 端 readRequest 行为一致：
 * 方法大写、头名小写、query 同名参数取第一个。
 */
export function parseRequestHead(rawHead: string): HttpRequest {
  const lines = rawHead.split('\r\n');
  if (lines.length === 0 || lines[0].length === 0) {
    throw new ProtocolError(400, 'bad_request', 'malformed request line');
  }
  const parts = lines[0].split(' ');
  if (parts.length < 3) {
    throw new ProtocolError(400, 'bad_request', 'malformed request line');
  }
  const method = parts[0].toUpperCase();
  const target = parts[1];

  const headers: Map<string, string> = new Map<string, string>();
  let headerCount = 0;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.length === 0) {
      break;
    }
    headerCount++;
    if (headerCount > 100) {
      throw new ProtocolError(400, 'bad_request', 'too many headers');
    }
    const idx = line.indexOf(':');
    if (idx > 0) {
      headers.set(line.substring(0, idx).trim().toLowerCase(), line.substring(idx + 1).trim());
    }
  }

  const qIdx = target.indexOf('?');
  const rawPath = qIdx >= 0 ? target.substring(0, qIdx) : target;
  const rawQuery = qIdx >= 0 ? target.substring(qIdx + 1) : '';
  const query: Map<string, string> = new Map<string, string>();
  if (rawQuery.length > 0) {
    for (const pair of rawQuery.split('&')) {
      if (pair.length === 0) {
        continue;
      }
      const eq = pair.indexOf('=');
      const key = urlDecode(eq >= 0 ? pair.substring(0, eq) : pair);
      const value = urlDecode(eq >= 0 ? pair.substring(eq + 1) : '');
      if (!query.has(key)) {
        query.set(key, value);
      }
    }
  }
  return new HttpRequest(method, rawPath, query, headers);
}
