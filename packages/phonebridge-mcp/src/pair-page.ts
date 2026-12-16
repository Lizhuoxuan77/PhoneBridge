import http from "node:http";
import { spawn } from "node:child_process";

export interface PairPageHandle {
  url: string;
  close: () => void;
}

function openBrowser(url: string): void {
  if (process.env.PHONEBRIDGE_NO_BROWSER) return;
  try {
    let cmd: string;
    let args: string[];
    if (process.platform === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    } else if (process.platform === "darwin") {
      cmd = "open";
      args = [url];
    } else {
      cmd = "xdg-open";
      args = [url];
    }
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Opening the browser is best effort; the URL is returned to the caller anyway.
  }
}

/**
 * Optional PC-side pairing page (docs/plan-v2 §1.4 option B): a tiny local HTTP
 * server on 127.0.0.1 that shows the 6-digit code + live status while the user
 * approves on the phone. No external assets; polls /api/status once a second.
 */
export async function startPairPage(opts: {
  getState: () => Record<string, unknown>;
  openBrowser?: boolean;
}): Promise<PairPageHandle> {
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PhoneBridge 配对</title>
<style>
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#f4f6f8;color:#111827;display:flex;justify-content:center;align-items:center;min-height:100vh}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:18px;padding:32px 36px;max-width:420px;width:calc(100% - 48px);box-shadow:0 10px 30px rgba(0,0,0,.06);text-align:center}
h1{font-size:20px;margin:0 0 6px}
.sub{color:#6b7280;font-size:13px;margin-bottom:20px}
.code{font-family:ui-monospace,Consolas,monospace;font-size:48px;font-weight:700;letter-spacing:6px;background:#f3f4f6;border-radius:14px;padding:18px 10px;margin:8px 0 12px}
.hint{color:#6b7280;font-size:12px;line-height:1.6}
.status{margin-top:18px;padding:12px;border-radius:12px;background:#eef2ff;color:#3730a3;font-size:14px}
.status.ok{background:#dcfce7;color:#166534}
.status.bad{background:#fee2e2;color:#991b1b}
</style></head><body><div class="card">
<h1>允许这台电脑访问？</h1>
<div class="sub" id="phone">正在等待手机…</div>
<div class="code" id="code">000 000</div>
<div class="hint">请在手机上核对相同的 6 位数字，然后点「允许并记住」</div>
<div class="status" id="status">等待手机确认…</div>
</div><script>
async function tick(){
  try{
    const r=await fetch('/api/status',{cache:'no-store'}); const s=await r.json();
    document.getElementById('code').textContent=s.code||'------';
    document.getElementById('phone').textContent=s.phoneName?('手机：'+s.phoneName):'正在等待手机…';
    const el=document.getElementById('status'); el.className='status';
    if(s.status==='approved'){el.textContent='已允许 · 配对完成，可以回到对话窗口';el.classList.add('ok');}
    else if(s.status==='denied'){el.textContent='手机端拒绝了配对请求';el.classList.add('bad');}
    else if(s.status==='expired'){el.textContent='配对请求已过期，请在对话里重新发起';el.classList.add('bad');}
    else{el.textContent='等待手机确认…（60 秒内有效）';}
  }catch(e){document.getElementById('status').textContent='等待电脑端状态…';}
  setTimeout(tick,1000);
}
tick();
</script></body></html>`;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/status") {
      const body = Buffer.from(JSON.stringify(opts.getState()), "utf8");
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Length": String(body.length) });
      res.end(body);
      return;
    }
    if (url.pathname === "/" || url.pathname === "/pair") {
      const body = Buffer.from(html, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Length": String(body.length) });
      res.end(body);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}/`;
  if (opts.openBrowser !== false) openBrowser(url);
  return {
    url,
    close: () => {
      try {
        server.close();
      } catch {
        // ignore
      }
    },
  };
}
