import http from "node:http";
import { randomBytes } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { PhoneBridgeError, type ControlCommand } from "./link/link.js";
import {
  CastFrameReader,
  H264Converter,
  CAST_CONTENT_TYPE,
  type ConvertedCastFrame,
} from "./cast-protocol.js";

export interface CastOptions {
  device?: string;
  maxWidth?: number;
  fps?: number;
  bitrate?: number;
  control?: boolean;
}

export interface OpenedCast {
  response: Response;
  deviceName: string;
  platform: string;
  controlAvailable: boolean;
}

interface CastTransport {
  open(options: CastOptions, signal: AbortSignal): Promise<OpenedCast>;
  stop(device: string | undefined): Promise<void>;
  control(device: string | undefined, command: ControlCommand): Promise<unknown>;
}

interface CastSession {
  id: string;
  key: string;
  device?: string;
  deviceName: string;
  platform: string;
  controlRequested: boolean;
  controlAvailable: boolean;
  state: "connecting" | "live" | "stopped" | "error";
  createdAtMs: number;
  stoppedAtMs?: number;
  lastFrameAtMs?: number;
  frames: number;
  bytes: number;
  width: number;
  height: number;
  physicalWidth: number;
  physicalHeight: number;
  codec?: string;
  description?: Buffer;
  error?: string;
  abort: AbortController;
  response: Response;
  converter: H264Converter;
  clients: Set<WebSocket>;
  ready: Promise<void>;
  readyResolve: () => void;
  readyReject: (error: Error) => void;
  run: Promise<void>;
}

const json = (res: http.ServerResponse, status: number, value: unknown): void => {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
};

const readBody = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.from(chunk);
    size += b.length;
    if (size > 16 * 1024) throw new PhoneBridgeError("bad_request", "local viewer request too large");
    chunks.push(b);
  }
  if (size === 0) return {};
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PhoneBridgeError("bad_request", "local viewer body must be an object");
  }
  return value as Record<string, unknown>;
};

const ratio = (value: unknown, name: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new PhoneBridgeError("bad_request", `${name} must be between 0 and 1`);
  }
  return value;
};

function viewerHtml(): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PhoneBridge 实时投屏</title>
<style>
:root{color-scheme:dark;font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#0b0f14;color:#edf2f7}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#0b0f14;display:flex;flex-direction:column}
header{height:54px;display:flex;align-items:center;gap:12px;padding:0 16px;border-bottom:1px solid #25303b;background:#111820}
.brand{font-size:14px;font-weight:600}.state{font-size:12px;color:#9fb0c0}.spacer{flex:1}
button{border:1px solid #354452;background:#1b2833;color:#edf2f7;border-radius:7px;padding:7px 11px;cursor:pointer}
button:hover{background:#263746}button.danger{border-color:#6f3434;color:#ffb4b4}
main{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;position:relative;background:#05080b}
canvas{display:block;max-width:100%;max-height:calc(100vh - 102px);width:auto;height:auto;touch-action:none;outline:none}
#empty{position:absolute;text-align:center;color:#8fa1b2;font-size:13px;line-height:1.8;padding:24px}
#empty strong{display:block;color:#d8e2eb;font-size:15px;font-weight:500}
footer{min-height:48px;display:flex;align-items:center;justify-content:center;gap:8px;padding:8px 12px;border-top:1px solid #25303b;background:#111820}
.meta{margin-left:auto;color:#8295a6;font-size:11px}.hidden{display:none!important}
</style></head><body>
<header><span class="brand">PhoneBridge 投屏</span><span class="state" id="state">正在连接…</span><span class="spacer"></span><button id="stop" class="danger">停止投屏</button></header>
<main><canvas id="screen" tabindex="0"></canvas><div id="empty"><strong>正在等待视频流</strong>首次使用需要先在手机上授权连续屏幕采集</div></main>
<footer id="controls" class="hidden"><button data-key="back">返回</button><button data-key="home">桌面</button><button data-key="recents">最近任务</button><span class="meta" id="meta">H.264 · WebCodecs</span></footer>
<script>
const canvas=document.getElementById('screen'),ctx=canvas.getContext('2d'),stateEl=document.getElementById('state'),empty=document.getElementById('empty');
const key=new URLSearchParams(location.search).get('key')||'',base=location.pathname.replace(/\\/$/,'');
let decoder=null,decoderConfig=null,configured=false,latest=null,ws=null,stopped=false,frames=0,pending=null,queue=0;
function stateText(s){return s==='live'?'实时连接':s==='connecting'?'正在连接':s==='stopped'?'已停止':'连接异常'}
async function poll(){
  try{
    const r=await fetch(base+'/api/state?key='+encodeURIComponent(key),{cache:'no-store'}),s=await r.json();latest=s;
    stateEl.textContent=stateText(s.state)+(s.error?' · '+s.error:'');
    document.getElementById('controls').classList.toggle('hidden',!(s.controlRequested&&s.controlAvailable&&s.state==='live'));
    document.getElementById('meta').textContent=s.frames?('H.264 · '+s.width+'×'+s.height+' · '+s.frames+' 帧'):'H.264 · WebCodecs';
    if(s.state==='stopped'||s.state==='error'){stopped=true;stateEl.textContent=stateText(s.state)+(s.error?' · '+s.error:'');empty.classList.remove('hidden');empty.innerHTML='<strong>'+stateText(s.state)+'</strong>'+(s.error||'可以返回对话重新打开投屏');}
  }catch(e){stateEl.textContent='预览服务连接失败'}
  if(!stopped)setTimeout(poll,1000);
}
function send(obj){if(ws&&ws.readyState===1)ws.send(JSON.stringify(obj))}
function connect(){
  const proto=location.protocol==='https:'?'wss':'ws';ws=new WebSocket(proto+'://'+location.host+base+'/ws?key='+encodeURIComponent(key));ws.binaryType='arraybuffer';
  ws.onopen=()=>{stateEl.textContent='媒体通道已连接'};
  ws.onmessage=(ev)=>{
    if(typeof ev.data==='string'){
      const m=JSON.parse(ev.data);
      if(m.type==='config'){
        if(decoder)decoder.close();configured=false;queue=0;
        const raw=atob(m.description),description=new Uint8Array(raw.length);for(let i=0;i<raw.length;i++)description[i]=raw.charCodeAt(i);
        decoder=new VideoDecoder({output(frame){canvas.width=frame.displayWidth;canvas.height=frame.displayHeight;ctx.drawImage(frame,0,0);frame.close();frames++;empty.classList.add('hidden');queue=Math.max(0,queue-1)},error(e){stateEl.textContent='解码失败：'+e.message}});
        decoderConfig={codec:m.codec,description,optimizeForLatency:true,hardwareAcceleration:'prefer-hardware'};
        decoder.configure(decoderConfig);configured=true;
      }else if(m.type==='frame'){pending=m}
      return;
    }
    if(!configured||!pending||!decoder||decoder.state!=='configured')return;
    if(queue>8){if(!pending.key)return;decoder.reset();queue=0;decoder.configure(decoderConfig);}
    queue++;decoder.decode(new EncodedVideoChunk({type:pending.key?'key':'delta',timestamp:Number(pending.ptsUs),data:ev.data}));pending=null;
  };
  ws.onclose=()=>{if(!stopped){stateEl.textContent='媒体通道断开，正在重连…';setTimeout(connect,1000)}};
  ws.onerror=()=>ws.close();
}
let down=null;
canvas.addEventListener('pointerdown',e=>{if(!latest?.controlRequested||!latest?.controlAvailable)return;canvas.setPointerCapture(e.pointerId);down={x:e.offsetX,y:e.offsetY,t:performance.now()};e.preventDefault()});
canvas.addEventListener('pointerup',e=>{
  if(!down||!latest?.controlRequested||!latest?.controlAvailable)return;const dx=e.offsetX-down.x,dy=e.offsetY-down.y,duration=Math.round(performance.now()-down.t),w=canvas.clientWidth,h=canvas.clientHeight;
  const body=Math.hypot(dx,dy)<12&&duration<550?{action:'tap',x:down.x/w,y:down.y/h}:duration>=550&&Math.hypot(dx,dy)<12?{action:'long_press',x:down.x/w,y:down.y/h,durationMs:Math.max(600,duration)}:{action:'swipe',x:down.x/w,y:down.y/h,x2:e.offsetX/w,y2:e.offsetY/h,durationMs:Math.max(80,Math.min(1500,duration))};
  send(body);down=null;e.preventDefault();
});
document.querySelectorAll('[data-key]').forEach(b=>b.addEventListener('click',()=>send({action:'key',key:b.dataset.key})));
document.getElementById('stop').onclick=async()=>{stopped=true;await fetch(base+'/api/stop?key='+encodeURIComponent(key),{method:'POST'});stateEl.textContent='已停止';empty.classList.remove('hidden');empty.innerHTML='<strong>投屏已停止</strong>可以返回对话重新打开';if(ws)ws.close()};
if(!('VideoDecoder' in window)){empty.innerHTML='<strong>当前预览环境不支持 WebCodecs</strong>请使用新版 Chromium 内核浏览器'}else{connect()}poll();
</script></body></html>`;
}

export class CastManager {
  private readonly sessions = new Map<string, CastSession>();
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private port = 0;

  constructor(private readonly transport: CastTransport) {}

  private async ensureServer(): Promise<void> {
    if (this.server) return;
    const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
    const server = http.createServer((req, res) => void this.handleHttp(req, res).catch((err) => {
      if (!res.headersSent) json(res, err instanceof PhoneBridgeError ? err.status ?? 400 : 500, { error: { message: err instanceof Error ? err.message : String(err) } });
      else res.end();
    }));
    server.on("upgrade", (req, socket, head) => {
      const session = this.sessionFromUrl(req.url ?? "", "/ws");
      if (!session || session.state === "stopped" || session.state === "error") {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        session.clients.add(ws);
        ws.on("close", () => session.clients.delete(ws));
        ws.on("message", (data) => void this.handleViewerCommand(session, data).catch((err) => {
          ws.send(JSON.stringify({ type: "error", message: err instanceof Error ? err.message : String(err) }));
        }));
        this.sendConfig(session, ws);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    this.server = server;
    this.wss = wss;
  }

  private sessionFromUrl(raw: string, suffix: string): CastSession | null {
    const url = new URL(raw, "http://127.0.0.1");
    const match = /^\/cast\/([A-Za-z0-9_-]+)\//.exec(url.pathname + (url.pathname.endsWith("/") ? "" : "/"));
    if (!match || !url.pathname.endsWith(suffix) && suffix !== "/") return null;
    const session = this.sessions.get(match[1]);
    if (!session || url.searchParams.get("key") !== session.key) return null;
    return session;
  }

  private viewerUrl(session: CastSession): string {
    return `http://127.0.0.1:${this.port}/cast/${session.id}/?key=${session.key}`;
  }

  private payload(session: CastSession): Record<string, unknown> {
    return {
      sessionId: session.id,
      state: session.state,
      deviceName: session.deviceName,
      platform: session.platform,
      viewerUrl: this.viewerUrl(session),
      transport: "h264-webcodecs",
      audio: false,
      controlRequested: session.controlRequested,
      controlAvailable: session.controlAvailable,
      createdAtMs: session.createdAtMs,
      stoppedAtMs: session.stoppedAtMs,
      lastFrameAtMs: session.lastFrameAtMs,
      frames: session.frames,
      bytes: session.bytes,
      width: session.width,
      height: session.height,
      codec: session.codec,
      error: session.error,
    };
  }

  async start(options: CastOptions): Promise<Record<string, unknown>> {
    await this.ensureServer();
    const abort = new AbortController();
    const opened = await this.transport.open(options, abort.signal);
    if (opened.response.headers.get("content-type")?.split(";", 1)[0] !== CAST_CONTENT_TYPE) {
      abort.abort();
      throw new PhoneBridgeError("bad_response", "phone did not return a PhoneBridge H.264 stream");
    }
    let readyResolve!: () => void;
    let readyReject!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const id = randomBytes(9).toString("base64url");
    const physicalWidth = Number(opened.response.headers.get("x-phonebridge-screen-width")) || 0;
    const physicalHeight = Number(opened.response.headers.get("x-phonebridge-screen-height")) || 0;
    const session: CastSession = {
      id,
      key: randomBytes(18).toString("base64url"),
      device: options.device,
      deviceName: opened.deviceName,
      platform: opened.platform,
      controlRequested: options.control === true,
      controlAvailable: opened.controlAvailable,
      state: "connecting",
      createdAtMs: Date.now(),
      frames: 0,
      bytes: 0,
      width: 0,
      height: 0,
      physicalWidth,
      physicalHeight,
      abort,
      response: opened.response,
      converter: new H264Converter(),
      clients: new Set(),
      ready,
      readyResolve,
      readyReject,
      run: Promise.resolve(),
    };
    this.sessions.set(id, session);
    session.run = this.pump(session);
    const timer = setTimeout(() => readyReject(new PhoneBridgeError("cast_timeout", "timed out waiting for the first H.264 frame")), 15_000);
    try {
      await ready;
      return this.payload(session);
    } catch (err) {
      await this.stop(id);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  status(id: string): Record<string, unknown> {
    const session = this.sessions.get(id);
    if (!session) throw new PhoneBridgeError("cast_not_found", `unknown cast session: ${id}`, 404);
    return this.payload(session);
  }

  async stop(id: string): Promise<Record<string, unknown>> {
    const session = this.sessions.get(id);
    if (!session) throw new PhoneBridgeError("cast_not_found", `unknown cast session: ${id}`, 404);
    if (session.state !== "stopped") {
      session.state = "stopped";
      session.stoppedAtMs = Date.now();
      await this.transport.stop(session.device).catch(() => undefined);
      session.abort.abort();
      for (const client of session.clients) client.close(1000, "cast stopped");
      session.clients.clear();
      await session.response.body?.cancel().catch(() => undefined);
    }
    return this.payload(session);
  }

  private async pump(session: CastSession): Promise<void> {
    try {
      if (!session.response.body) throw new PhoneBridgeError("bad_response", "phone returned an empty cast stream");
      const reader = new CastFrameReader();
      for await (const chunk of session.response.body) {
        const frames = reader.push(Buffer.from(chunk));
        for (const frame of frames) {
          const converted = session.converter.convert(frame);
          this.broadcast(session, converted);
          if (converted.data && session.state === "connecting") {
            session.state = "live";
            session.readyResolve();
          }
        }
      }
      if (session.state !== "stopped") throw new PhoneBridgeError("cast_disconnected", "phone ended the H.264 stream");
    } catch (err) {
      if (session.state === "stopped") return;
      session.state = "error";
      session.error = err instanceof Error ? err.message : String(err);
      session.readyReject(err instanceof Error ? err : new Error(String(err)));
      for (const client of session.clients) client.close(1011, "cast failed");
      session.clients.clear();
    }
  }

  private sendConfig(session: CastSession, client: WebSocket): void {
    if (!session.codec || !session.description || client.readyState !== WebSocket.OPEN) return;
    client.send(JSON.stringify({
      type: "config",
      codec: session.codec,
      description: session.description.toString("base64"),
      width: session.width,
      height: session.height,
    }));
  }

  private broadcast(session: CastSession, converted: ConvertedCastFrame): void {
    if (converted.config) {
      session.codec = converted.config.codec;
      session.description = converted.config.description;
      session.width = converted.config.width;
      session.height = converted.config.height;
      if (session.physicalWidth <= 0) session.physicalWidth = session.width;
      if (session.physicalHeight <= 0) session.physicalHeight = session.height;
      for (const client of session.clients) this.sendConfig(session, client);
    }
    if (!converted.data) return;
    session.frames++;
    session.bytes += converted.data.length;
    session.lastFrameAtMs = Date.now();
    const meta = JSON.stringify({ type: "frame", key: converted.key, ptsUs: converted.ptsUs.toString(), sequence: converted.sequence });
    for (const client of session.clients) {
      if (client.readyState !== WebSocket.OPEN || client.bufferedAmount > 4 * 1024 * 1024) continue;
      client.send(meta);
      client.send(converted.data);
    }
  }

  private async handleViewerCommand(session: CastSession, data: import("ws").RawData): Promise<void> {
    if (session.state !== "live" || !session.controlRequested || !session.controlAvailable) {
      throw new PhoneBridgeError("control_disabled", "viewer control is not enabled");
    }
    const body = JSON.parse(String(data)) as Record<string, unknown>;
    const action = body.action;
    const width = session.physicalWidth || session.width;
    const height = session.physicalHeight || session.height;
    let command: ControlCommand;
    if (action === "key" && ["back", "home", "recents", "notifications", "quick_settings"].includes(String(body.key))) {
      command = { action: "key", key: body.key as "back" | "home" | "recents" | "notifications" | "quick_settings" };
    } else if (action === "tap" || action === "long_press") {
      command = {
        action,
        x: Math.round(ratio(body.x, "x") * width),
        y: Math.round(ratio(body.y, "y") * height),
        ...(action === "long_press" ? { durationMs: Math.max(100, Math.min(10_000, Number(body.durationMs) || 700)) } : {}),
      };
    } else if (action === "swipe") {
      command = {
        action,
        x: Math.round(ratio(body.x, "x") * width),
        y: Math.round(ratio(body.y, "y") * height),
        x2: Math.round(ratio(body.x2, "x2") * width),
        y2: Math.round(ratio(body.y2, "y2") * height),
        durationMs: Math.max(50, Math.min(5_000, Number(body.durationMs) || 300)),
      };
    } else {
      throw new PhoneBridgeError("bad_request", "unsupported viewer control action");
    }
    await this.transport.control(session.device, command);
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.endsWith("/api/state")) {
      const session = this.sessionFromUrl(req.url ?? "", "/api/state");
      if (!session) return json(res, 404, { error: { code: "cast_not_found" } });
      return json(res, 200, this.payload(session));
    }
    if (url.pathname.endsWith("/api/stop")) {
      const session = this.sessionFromUrl(req.url ?? "", "/api/stop");
      if (!session || req.method !== "POST") return json(res, 404, { error: { code: "cast_not_found" } });
      return json(res, 200, await this.stop(session.id));
    }
    const session = this.sessionFromUrl(req.url ?? "", "/");
    if (!session || req.method !== "GET") return json(res, 404, { error: { code: "cast_not_found" } });
    const body = Buffer.from(viewerHtml(), "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; media-src 'self' blob:",
    });
    res.end(body);
  }

  async close(): Promise<void> {
    for (const id of [...this.sessions.keys()]) await this.stop(id);
    this.wss?.close();
    this.wss = null;
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
