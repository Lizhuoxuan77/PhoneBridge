import { AuditLog } from '../protocol/AuditLog';
import { ProtocolError } from '../protocol/ProtocolError';
import { ApprovalQueue, ClientInfo } from '../protocol/ProtocolRouter';

const TTL_MS: number = 60000;
const RETAIN_MS: number = 300000;
const POLL_MAX_MS: number = 25000;

/** 待确认的写入/删除请求（界面弹窗 / 通知展示） */
export class WriteApprovalInfo {
  approvalId: string;
  action: string;
  path: string;
  targetPath: string;
  bytes: number;
  clientId: string;
  clientName: string;
  createdAtMs: number;
  expiresAtMs: number;

  constructor(approvalId: string, action: string, path: string, targetPath: string, bytes: number,
    clientId: string, clientName: string, createdAtMs: number, expiresAtMs: number) {
    this.approvalId = approvalId;
    this.action = action;
    this.path = path;
    this.targetPath = targetPath;
    this.bytes = bytes;
    this.clientId = clientId;
    this.clientName = clientName;
    this.createdAtMs = createdAtMs;
    this.expiresAtMs = expiresAtMs;
  }

  /** 是否读取类审批（读取权限「询问」） */
  isRead(): boolean {
    return this.action.startsWith('read.');
  }

  title(): string {
    if (this.action === 'read.list' || this.action === 'read.search' || this.action === 'read.recent') {
      return '允许电脑查看文件夹？';
    }
    if (this.action === 'read.stat') {
      return '允许电脑查看文件信息？';
    }
    if (this.action.startsWith('read.')) {
      return '允许电脑读取文件？';
    }
    if (this.action === 'write.put') {
      return '允许写入文件？';
    }
    if (this.action === 'write.mkdir') {
      return '允许创建文件夹？';
    }
    if (this.action === 'write.move') {
      return '允许移动 / 重命名？';
    }
    if (this.action === 'write.delete') {
      return '允许删除（移入回收站）？';
    }
    if (this.action === 'inbox.clear') {
      return '允许清空收件箱？';
    }
    return '允许电脑操作手机文件？';
  }

  summary(): string {
    if (this.isRead()) {
      return this.path;
    }
    const sizeText = this.bytes > 0 ? ' · ' + formatBytes(this.bytes) : '';
    if (this.action === 'write.move') {
      return this.path + ' → ' + this.targetPath + sizeText;
    }
    return this.path + sizeText;
  }

  /** 弹窗/通知里的说明行 */
  decisionHint(): string {
    if (this.isRead()) {
      return '点「允许」后电脑可读取该文件夹（2 分钟内有效）；拒绝或 60 秒不处理将无法访问。';
    }
    return '点「允许」后才会执行；拒绝或 60 秒不处理不会改动任何文件。';
  }
}

function formatBytes(n: number): string {
  if (n >= 1048576) {
    return (n / 1048576).toFixed(1) + ' MB';
  }
  if (n >= 1024) {
    return (n / 1024).toFixed(1) + ' KB';
  }
  return n + ' B';
}

interface ApprovalReplyJson {
  status: string;
  approvalId: string;
  action: string;
  expiresInSec: number;
  path?: string;
  targetPath?: string;
  bytes?: number;
}

interface ApprovalErrorJson {
  code: string;
  message: string;
}

interface ApprovalStatusJson {
  status: string;
  action: string;
  result?: Object;
  error?: ApprovalErrorJson;
}

class ApprovalRecord {
  info: WriteApprovalInfo;
  run: () => string;
  decision: string = 'pending';
  result: Object | null = null;
  error: ApprovalErrorJson | null = null;
  retainUntil: number = 0;

  constructor(info: WriteApprovalInfo, run: () => string) {
    this.info = info;
    this.run = run;
  }
}

/**
 * 手机端写入审批状态机（协议 v0.3 §6.10，与 Android WriteApprovalServer / mock 一致）：
 * 协议层校验通过后，把最终权限为「询问」的操作提交等待确认（60 秒 TTL）；
 * 可写根默认直接执行，新建/覆盖/移动/删除均可被安全中心规则要求审批；机主在弹窗/通知点允许才执行闭包；
 * 拒绝/超时/执行失败都有明确状态，电脑轮询 /v1/fs/approval 获取结果。
 * 纯逻辑（不依赖 HarmonyOS API），可在 Node 里单测。
 */
export class WriteApprovalManager implements ApprovalQueue {
  private audit: AuditLog | null;
  private logFn: (message: string) => void;
  private changedFn: (() => void) | null = null;
  private records: Map<string, ApprovalRecord> = new Map<string, ApprovalRecord>();
  private seq: number = 0;

  constructor(audit?: AuditLog | null, logFn?: (message: string) => void) {
    this.audit = audit === undefined ? null : audit;
    this.logFn = logFn === undefined ? (message: string): void => {
    } : logFn;
  }

  setOnChanged(callback: (() => void) | null): void {
    this.changedFn = callback;
  }

  private notifyChanged(): void {
    if (this.changedFn !== null) {
      this.changedFn();
    }
  }

  private newId(): string {
    this.seq++;
    const rnd = Math.floor(Math.random() * 0xffffff).toString(16);
    return 'ap-' + Date.now().toString(16) + '-' + this.seq.toString(16) + '-' + rnd;
  }

  submit(action: string, path: string, targetPath: string, bytes: number, client: ClientInfo,
    run: () => string): string {
    const now = Date.now();
    this.pruneLocked(now);
    const info = new WriteApprovalInfo(this.newId(), action, path, targetPath, bytes,
      client.clientId, client.clientName, now, now + TTL_MS);
    this.records.set(info.approvalId, new ApprovalRecord(info, run));
    this.logFn((info.isRead() ? '电脑请求读取：' : '电脑请求写入：') + info.clientName + ' · ' + action + ' ' + info.summary());
    this.notifyChanged();
    const reply: ApprovalReplyJson = {
      status: 'pending',
      approvalId: info.approvalId,
      action: info.action,
      expiresInSec: TTL_MS / 1000
    };
    if (info.path.length > 0) {
      reply.path = info.path;
    }
    if (info.targetPath.length > 0) {
      reply.targetPath = info.targetPath;
    }
    if (info.bytes > 0) {
      reply.bytes = info.bytes;
    }
    return JSON.stringify(reply);
  }

  handleStatus(approvalId: string, waitMs: number): string {
    if (approvalId.length === 0) {
      throw new ProtocolError(400, 'bad_request', 'missing query parameter: approvalId');
    }
    if (!isFinite(waitMs) || waitMs < 0 || waitMs > POLL_MAX_MS) {
      throw new ProtocolError(400, 'bad_request', 'wait must be between 0 and ' + POLL_MAX_MS);
    }
    // Harmony 端不阻塞请求线程：立即返回当前状态，电脑端轮询重试
    const now = Date.now();
    this.pruneLocked(now);
    const rec = this.records.get(approvalId);
    if (rec === undefined) {
      throw new ProtocolError(404, 'not_found', 'approval request not found or expired');
    }
    return this.statusJson(rec);
  }

  private statusJson(rec: ApprovalRecord): string {
    const out: ApprovalStatusJson = { status: rec.decision, action: rec.info.action };
    if (rec.decision === 'approved' && rec.result !== null) {
      out.result = rec.result;
    }
    if (rec.decision === 'failed' && rec.error !== null) {
      out.error = rec.error;
    }
    return JSON.stringify(out);
  }

  approve(approvalId: string): boolean {
    const now = Date.now();
    this.pruneLocked(now);
    const rec = this.records.get(approvalId);
    if (rec === undefined || rec.decision !== 'pending') {
      return false;
    }
    if (now >= rec.info.expiresAtMs) {
      this.markExpiredLocked(rec, now);
      this.notifyChanged();
      return false;
    }
    try {
      const resultJson = rec.run();
      rec.result = JSON.parse(resultJson) as Object;
      rec.decision = 'approved';
      rec.retainUntil = now + RETAIN_MS;
      this.auditLog(rec.info.action, rec.info, true, '');
      this.logFn('已允许：' + rec.info.action + ' ' + rec.info.summary());
    } catch (e) {
      let code = 'internal';
      let message = 'operation failed';
      if (e instanceof ProtocolError) {
        code = e.code;
        message = e.message;
      } else {
        const err = e as Error;
        if (err !== null && err !== undefined && err.message !== undefined) {
          message = err.message;
        }
      }
      const errJson: ApprovalErrorJson = { code: code, message: message };
      rec.error = errJson;
      rec.decision = 'failed';
      rec.retainUntil = now + RETAIN_MS;
      this.auditLog(rec.info.action, rec.info, false, code + ': ' + message);
      this.logFn('写入操作失败：' + code + ' ' + message);
    }
    this.notifyChanged();
    return true;
  }

  deny(approvalId: string): boolean {
    const now = Date.now();
    this.pruneLocked(now);
    const rec = this.records.get(approvalId);
    if (rec === undefined || rec.decision !== 'pending') {
      return false;
    }
    rec.decision = 'denied';
    rec.retainUntil = now + RETAIN_MS;
    this.auditLog(rec.info.action + '.denied', rec.info, false, 'denied on phone');
    this.logFn('已拒绝：' + rec.info.action + ' ' + rec.info.summary());
    this.notifyChanged();
    return true;
  }

  pendingSnapshot(): WriteApprovalInfo[] {
    const now = Date.now();
    const before = this.records.size;
    this.pruneLocked(now);
    const out: WriteApprovalInfo[] = [];
    this.records.forEach((rec: ApprovalRecord) => {
      if (rec.decision === 'pending') {
        out.push(rec.info);
      }
    });
    out.sort((a: WriteApprovalInfo, b: WriteApprovalInfo): number => a.createdAtMs - b.createdAtMs);
    return out;
  }

  onServiceStopped(): void {
    const pending = this.pendingSnapshot();
    for (const req of pending) {
      this.deny(req.approvalId);
    }
    // Keep terminal records briefly so PCs polling /v1/fs/approval read `denied`
    // instead of an ambiguous 404; they are pruned after the retain window.
    this.notifyChanged();
  }

  private markExpiredLocked(rec: ApprovalRecord, now: number): void {
    rec.decision = 'expired';
    rec.retainUntil = now + RETAIN_MS;
    this.auditLog(rec.info.action + '.expired', rec.info, false, 'expired before approval');
  }

  private pruneLocked(now: number): boolean {
    let changed = false;
    const removeIds: string[] = [];
    this.records.forEach((rec: ApprovalRecord, id: string) => {
      if (rec.decision === 'pending' && now >= rec.info.expiresAtMs) {
        this.markExpiredLocked(rec, now);
        changed = true;
      }
      if (rec.decision !== 'pending' && rec.retainUntil > 0 && now > rec.retainUntil) {
        removeIds.push(id);
      }
    });
    for (const id of removeIds) {
      this.records.delete(id);
    }
    return changed;
  }

  private auditLog(action: string, info: WriteApprovalInfo, ok: boolean, detail: string): void {
    const audit = this.audit;
    if (audit !== null) {
      audit.log(action, info.clientId, info.clientName, info.path, info.targetPath, ok, detail);
    }
  }
}
