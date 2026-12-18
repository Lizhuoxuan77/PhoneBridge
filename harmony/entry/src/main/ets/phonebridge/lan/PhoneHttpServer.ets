import { socket } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { HttpRequest, parseRequestHead } from '../protocol/HttpParse';
import {
  HttpResponse,
  PairingHandler,
  ProtocolRouter,
  RouterOptions,
  StreamSpec,
  jsonErrorResponse
} from '../protocol/ProtocolRouter';
import { ProtocolError } from '../protocol/ProtocolError';
import { decodeUtf8, encodeUtf8 } from '../protocol/Utf8';
import { ServedRoot } from '../protocol/Types';
import { CastSession, CastStreamSpec, encodeCastFrame } from '../protocol/CastProtocol';

const MAX_HEAD_BYTES: number = 16384;
const MAX_REQUEST_BODY_BYTES: number = 67174400;
const STREAM_CHUNK: number = 65536;

export type LogFn = (message: string) => void;
export type HttpStateFn = (running: boolean, reason: string) => void;

function reasonPhrase(status: number): string {
  switch (status) {
    case 200:
      return 'OK';
    case 202:
      return 'Accepted';
    case 206:
      return 'Partial Content';
    case 400:
      return 'Bad Request';
    case 401:
      return 'Unauthorized';
    case 403:
      return 'Forbidden';
    case 404:
      return 'Not Found';
    case 405:
      return 'Method Not Allowed';
    case 409:
      return 'Conflict';
    case 413:
      return 'Payload Too Large';
    case 415:
      return 'Unsupported Media Type';
    case 416:
      return 'Range Not Satisfiable';
    case 429:
      return 'Too Many Requests';
    case 500:
      return 'Internal Server Error';
    default:
      return 'Error';
  }
}

function findHeaderEnd(bytes: Uint8Array, total: number): number {
  for (let i = 0; i + 3 < total; i++) {
    if (bytes[i] === 0x0D && bytes[i + 1] === 0x0A && bytes[i + 2] === 0x0D && bytes[i + 3] === 0x0A) {
      return i;
    }
  }
  return -1;
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function errText(e: Object): string {
  const be = e as BusinessError;
  if (be !== null && be !== undefined && be.message !== undefined) {
    return be.message + (be.code !== undefined ? '（' + be.code + '）' : '');
  }
  return String(e);
}

/**
 * 同局域网 HTTP 文件服务（docs/protocol.md v0.1）：
 * HarmonyOS TCPSocketServer 只提供 TCP 流，这里负责 HTTP/1.1 短连接的解析、响应封帧与文件流写出；
 * 协议语义全部委托给 ProtocolRouter，文件内容经 RootFs SPI 读取。
 */
export class PhoneHttpServer {
  private log: LogFn;
  private server: socket.TCPSocketServer | null = null;
  private router: ProtocolRouter | null = null;
  private running: boolean = false;
  private rebinding: boolean = false;
  private boundPort: number = 0;
  private onState: HttpStateFn | null = null;
  private activeCast: CastSession | null = null;

  constructor(log: LogFn) {
    this.log = log;
  }

  /** @throws Error 端口绑定失败（致命：服务无法提供） */
  async start(port: number, roots: ServedRoot[], token: string, deviceId: string,
    deviceName: string, pairing?: PairingHandler | null, deviceTokenValidator?: ((token: string) => boolean) | null,
    options?: RouterOptions, onState?: HttpStateFn): Promise<number> {
    this.router = new ProtocolRouter(roots, token, deviceId, deviceName, 'harmony',
      pairing === undefined ? null : pairing, deviceTokenValidator === undefined ? null : deviceTokenValidator,
      options);
    this.boundPort = port;
    this.onState = onState ?? null;
    try {
      await this.bind(port);
    } catch (e) {
      const msg = errText(e as Object);
      throw new Error('HTTP 端口 ' + port + ' 绑定失败：' + msg);
    }
    this.running = true;
    return port;
  }

  private async bind(port: number): Promise<void> {
    const srv = socket.constructTCPSocketServerInstance();
    srv.on('connect', (conn: socket.TCPSocketConnection) => {
      this.handleConnection(conn);
    });
    srv.on('error', (err: BusinessError) => {
      if (!this.running) {
        return;
      }
      this.log('HTTP 监听异常：' + errText(err) + '；准备重建监听');
      this.scheduleRebind();
    });
    try {
      await srv.setExtraOptions({ reuseAddress: true, receiveBufferSize: 65536 });
    } catch (e) {
      // 某些系统版本不允许设置额外选项时继续尝试监听
    }
    await srv.listen({ address: '0.0.0.0', port: port, family: 1 });
    this.server = srv;
  }

  private scheduleRebind(): void {
    if (!this.running || this.rebinding) {
      return;
    }
    this.rebinding = true;
    const old = this.server;
    this.server = null;
    if (old !== null) {
      old.close().catch((e: Error) => {
        // ignore
      });
    }
    setTimeout(() => {
      this.rebinding = false;
      if (!this.running) {
        return;
      }
      this.bind(this.boundPort).then(() => {
        this.log('HTTP 监听已重建：端口 ' + this.boundPort);
        if (this.onState !== null) {
          this.onState(true, '');
        }
      }).catch((e: Error) => {
        this.log('HTTP 监听重建失败：' + e.message);
        if (this.running) {
          this.scheduleRebind();
        }
      });
    }, 300);
  }

  stop(): void {
    this.running = false;
    this.activeCast?.close();
    this.activeCast = null;
    const srv = this.server;
    this.server = null;
    this.router = null;
    if (srv !== null) {
      srv.close().catch((e: Error) => {
        // 关闭失败无需处理
      });
    }
  }

  // ---------------------------------------------------------------------
  // 单连接处理：累积到请求头结束 → 路由 → 写回 → 关闭
  // ---------------------------------------------------------------------

  private handleConnection(conn: socket.TCPSocketConnection): void {
    const chunks: Uint8Array[] = [];
    let received = 0;
    let handled = false;
    let chain: Promise<void> = Promise.resolve();
    let head: HttpRequest | null = null;
    let headEndPos = 0;
    let contentLength = 0;
    let remoteIp = '';

    conn.on('error', (err: BusinessError) => {
      // 客户端提前断开属正常现象
    });

    conn.on('message', (info: socket.SocketMessageInfo) => {
      if (handled) {
        return;
      }
      const chunk = new Uint8Array(info.message).slice();
      chunks.push(chunk);
      received += chunk.length;
      if (remoteIp.length === 0 && info.remoteInfo !== undefined && info.remoteInfo !== null) {
        remoteIp = info.remoteInfo.address ?? '';
      }
      const merged = concatChunks(chunks, received);
      if (head === null) {
        const headEnd = findHeaderEnd(merged, received);
        if (headEnd < 0) {
          if (received > MAX_HEAD_BYTES) {
            handled = true;
            chain = chain.then(() => this.sendError(conn, 400, 'bad_request', 'header line too long'));
          }
          return;
        }
        try {
          head = parseRequestHead(decodeUtf8(merged, 0, headEnd));
        } catch (e) {
          handled = true;
          if (e instanceof ProtocolError) {
            chain = chain.then(() => this.sendError(conn, e.status, e.code, e.message));
          } else {
            chain = chain.then(() => this.sendError(conn, 400, 'bad_request', 'malformed request'));
          }
          return;
        }
        head.remoteIp = remoteIp;
        const clRaw = head.headers.get('content-length') ?? '';
        if (clRaw.length > 0) {
          const n = Number(clRaw);
          if (!isFinite(n) || n < 0 || n > MAX_REQUEST_BODY_BYTES) {
            handled = true;
            chain = chain.then(() => this.sendError(conn, 413, 'too_large', 'request body exceeds limit'));
            return;
          }
          contentLength = n;
        }
        headEndPos = headEnd + 4;
      }
      if (received < headEndPos + contentLength) {
        return;
      }
      handled = true;
      const req = head;
      req.body = merged.slice(headEndPos, headEndPos + contentLength);
      chain = chain.then(() => this.process(conn, req)).catch((e: Error) => {
        this.log('连接处理异常：' + e.message);
        return this.closeQuietly(conn);
      });
    });
  }

  private async process(conn: socket.TCPSocketConnection, req: HttpRequest): Promise<void> {
    const router = this.router;
    if (router === null) {
      await this.closeQuietly(conn);
      return;
    }
    let resp: HttpResponse;
    try {
      resp = await router.handleAsync(req);
    } catch (e) {
      this.log('处理请求出错：' + errText(e as Object));
      resp = jsonErrorResponse(500, 'internal', 'internal error');
    }
    await this.writeResponse(conn, resp);
  }

  private async writeResponse(conn: socket.TCPSocketConnection, resp: HttpResponse): Promise<void> {
    if (resp.cast !== null) {
      await this.writeCastResponse(conn, resp.cast, resp.headers);
      return;
    }
    const headers = resp.headers;
    if (resp.body !== null) {
      headers.set('Content-Length', String(resp.body.length));
    }
    headers.set('Connection', 'close');
    let head = 'HTTP/1.1 ' + resp.status + ' ' + reasonPhrase(resp.status) + '\r\n';
    headers.forEach((value: string, key: string) => {
      head += key + ': ' + value + '\r\n';
    });
    head += '\r\n';
    const headBytes = encodeUtf8(head);

    if (resp.body !== null) {
      const total = headBytes.length + resp.body.length;
      const buf = new ArrayBuffer(total);
      const view = new Uint8Array(buf);
      view.set(headBytes, 0);
      view.set(resp.body, headBytes.length);
      await this.sendQuietly(conn, buf);
      await this.closeQuietly(conn);
      return;
    }

    await this.sendQuietly(conn, headBytes.buffer as ArrayBuffer);
    const spec: StreamSpec | null = resp.stream;
    if (spec !== null) {
      await this.streamFile(conn, spec);
    }
    await this.closeQuietly(conn);
  }

  private async writeCastResponse(conn: socket.TCPSocketConnection, spec: CastStreamSpec,
    headers: Map<string, string>): Promise<void> {
    if (this.activeCast !== null) {
      await this.writeResponse(conn, jsonErrorResponse(409, 'cast_busy', 'another cast is already active'));
      return;
    }
    let session: CastSession | null = null;
    let sequence = 0;
    let chain: Promise<void> = Promise.resolve();
    try {
      session = spec.handler.open(spec.config, (packet) => {
        chain = chain.then(async () => {
          if (session === null) {
            return;
          }
          const bytes = encodeCastFrame(packet, sequence++);
          const exact = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          const ok = await this.sendQuietly(conn, exact as ArrayBuffer);
          if (!ok) {
            session?.close();
          }
        });
      });
      this.activeCast = session;
      headers.set('Connection', 'close');
      let head = 'HTTP/1.1 200 OK\r\n';
      headers.forEach((value: string, key: string) => {
        head += key + ': ' + value + '\r\n';
      });
      head += '\r\n';
      const headBytes = encodeUtf8(head);
      const sent = await this.sendQuietly(conn, headBytes.buffer as ArrayBuffer);
      if (!sent) {
        session.close();
      } else {
        conn.on('close', () => {
          session?.close();
        });
        await session.closed;
      }
      await chain;
      if (session.error !== null) {
        this.log('投屏中断：' + session.error);
      }
    } catch (e) {
      if (e instanceof ProtocolError) {
        await this.writeResponse(conn, jsonErrorResponse(e.status, e.code, e.message));
      } else {
        await this.writeResponse(conn, jsonErrorResponse(403, 'cast_disabled', errText(e as Object)));
      }
    } finally {
      session?.close();
      if (this.activeCast === session) {
        this.activeCast = null;
      }
      await this.closeQuietly(conn);
    }
  }

  private async streamFile(conn: socket.TCPSocketConnection, spec: StreamSpec): Promise<void> {
    const known = spec.length >= 0;
    let remaining = spec.length;
    let pos = spec.offset;
    while (!known || remaining > 0) {
      const want = known ? Math.min(STREAM_CHUNK, remaining) : STREAM_CHUNK;
      if (want <= 0) {
        break;
      }
      let chunk: Uint8Array;
      try {
        chunk = spec.root.fs.readRange(spec.node, pos, want);
      } catch (e) {
        // 读文件失败只能中断连接（响应头已发出）
        this.log('读取文件失败：' + errText(e as Object));
        break;
      }
      if (chunk.length === 0) {
        break;
      }
      const exact = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
      const ok = await this.sendQuietly(conn, exact as ArrayBuffer);
      if (!ok) {
        break;
      }
      pos += chunk.length;
      if (known) {
        remaining -= chunk.length;
      }
    }
  }

  private async sendError(conn: socket.TCPSocketConnection, status: number, code: string,
    message: string): Promise<void> {
    const resp = jsonErrorResponse(status, code, message);
    await this.writeResponse(conn, resp);
  }

  private async sendQuietly(conn: socket.TCPSocketConnection, data: ArrayBuffer): Promise<boolean> {
    try {
      await conn.send({ data: data });
      return true;
    } catch (e) {
      return false;
    }
  }

  private async closeQuietly(conn: socket.TCPSocketConnection): Promise<void> {
    try {
      await conn.close();
    } catch (e) {
      // ignore
    }
  }
}
