import { AppSettings } from '../storage/AppSettings';
import { PairingKeyMaterial, generateKeyMaterial, importPeerPublicKey, newDeviceToken, randomBytes, sealToken, sharedSecret } from '../protocol/PairingCrypto';
import { formatSas, hexEncode, sasCode, sha256HexText } from '../protocol/PairingKdf';
import { PairingHandler } from '../protocol/ProtocolRouter';
import { ProtocolError } from '../protocol/ProtocolError';
import { encodeUtf8 } from '../protocol/Utf8';
import { AuditLog } from '../protocol/AuditLog';

const TTL_MS: number = 60000;
const MAX_PENDING: number = 3;
const RETAIN_MS: number = 300000;
const POLL_MAX_MS: number = 25000;

interface PairRequestBody {
  v?: number;
  clientId?: string;
  clientName?: string;
  clientPlatform?: string;
  pubKey?: string;
}

interface PairedDeviceWire {
  clientId: string;
  name: string;
  platform: string;
  tokenHash: string;
  pairedAtMs: number;
}

interface PairPhoneJson {
  deviceId: string;
  name: string;
  platform: string;
}

interface PairStatusOnlyJson {
  status: string;
}

interface PairStatusApprovedJson {
  status: string;
  sealed: string;
  phone: PairPhoneJson;
}

interface PairRequestReplyJson {
  v: number;
  pairId: string;
  phoneDeviceId: string;
  phoneName: string;
  phonePlatform: string;
  pubKey: string;
  expiresInSec: number;
}

/** 待确认的配对请求（界面弹窗 / 通知展示） */
export class PairRequestInfo {
  pairId: string;
  clientId: string;
  clientName: string;
  clientPlatform: string;
  ip: string;
  sasCode: string;
  createdAtMs: number;
  expiresAtMs: number;

  constructor(pairId: string, clientId: string, clientName: string, clientPlatform: string, ip: string,
    sasCode: string, createdAtMs: number, expiresAtMs: number) {
    this.pairId = pairId;
    this.clientId = clientId;
    this.clientName = clientName;
    this.clientPlatform = clientPlatform;
    this.ip = ip;
    this.sasCode = sasCode;
    this.createdAtMs = createdAtMs;
    this.expiresAtMs = expiresAtMs;
  }

  displayCode(): string {
    return formatSas(this.sasCode);
  }
}

/** 已配对电脑（令牌只存 SHA-256） */
export class PairedDeviceInfo {
  clientId: string;
  name: string;
  platform: string;
  tokenHash: string;
  pairedAtMs: number;

  constructor(clientId: string, name: string, platform: string, tokenHash: string, pairedAtMs: number) {
    this.clientId = clientId;
    this.name = name;
    this.platform = platform;
    this.tokenHash = tokenHash;
    this.pairedAtMs = pairedAtMs;
  }
}

class PairingRecord {
  info: PairRequestInfo;
  keyMaterial: PairingKeyMaterial;
  shared: Uint8Array;
  phonePubKey: string;
  decision: string = 'pending';
  sealed: string = '';
  retainUntil: number = 0;

  constructor(info: PairRequestInfo, keyMaterial: PairingKeyMaterial, shared: Uint8Array, phonePubKey: string) {
    this.info = info;
    this.keyMaterial = keyMaterial;
    this.shared = shared;
    this.phonePubKey = phonePubKey;
  }
}

/**
 * 手机端配对状态机（协议 v0.2 §6.7，与 Android PairingServer / mock-phone 一致）：
 * 未鉴权的配对请求（最多 3 条、60 秒过期）→ 机主弹窗允许 → 生成设备令牌并用 ECDH 派生密钥密封。
 */
export class PairingManager implements PairingHandler {
  private deviceId: string;
  private deviceName: string;
  private settings: AppSettings;
  private logFn: (message: string) => void;
  private changedFn: (() => void) | null = null;
  private records: Map<string, PairingRecord> = new Map<string, PairingRecord>();
  private paired: PairedDeviceInfo[] = [];
  private audit: AuditLog | null;

  constructor(deviceId: string, deviceName: string, settings: AppSettings, logFn: (message: string) => void,
    audit?: AuditLog | null) {
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.settings = settings;
    this.logFn = logFn;
    this.audit = audit === undefined ? null : audit;
    this.loadPaired();
  }

  setOnChanged(callback: (() => void) | null): void {
    this.changedFn = callback;
  }

  private loadPaired(): void {
    try {
      const raw = this.settings.pairedDevicesJson();
      const parsed = JSON.parse(raw) as PairedDeviceWire[];
      const list: PairedDeviceInfo[] = [];
      for (const item of parsed) {
        if (item !== null && item !== undefined && item.clientId.length > 0 && item.tokenHash.length > 0) {
          list.push(new PairedDeviceInfo(item.clientId, item.name.length > 0 ? item.name : '电脑',
            item.platform.length > 0 ? item.platform : 'unknown', item.tokenHash, item.pairedAtMs));
        }
      }
      this.paired = list;
    } catch (e) {
      this.paired = [];
    }
  }

  private savePaired(): void {
    const wire: PairedDeviceWire[] = [];
    for (const d of this.paired) {
      wire.push({
        clientId: d.clientId,
        name: d.name,
        platform: d.platform,
        tokenHash: d.tokenHash,
        pairedAtMs: d.pairedAtMs
      });
    }
    this.settings.setPairedDevicesJson(JSON.stringify(wire));
  }

  devices(): PairedDeviceInfo[] {
    return this.paired.slice();
  }

  /** 识别出示设备令牌的电脑（写入确认弹窗与审计日志使用） */
  identify(token: string): PairedDeviceInfo | null {
    if (token.length === 0 || this.paired.length === 0) {
      return null;
    }
    const hash = sha256HexText(token);
    for (const d of this.paired) {
      if (d.tokenHash === hash) {
        return d;
      }
    }
    return null;
  }

  isValidToken(token: string): boolean {
    if (token.length === 0 || this.paired.length === 0) {
      return false;
    }
    const hash = sha256HexText(token);
    for (const d of this.paired) {
      if (d.tokenHash === hash) {
        return true;
      }
    }
    return false;
  }

  revoke(clientId: string): boolean {
    const before = this.paired.length;
    const kept: PairedDeviceInfo[] = [];
    for (const d of this.paired) {
      if (d.clientId !== clientId) {
        kept.push(d);
      }
    }
    if (kept.length === before) {
      return false;
    }
    const removed = this.paired.find((d: PairedDeviceInfo): boolean => d.clientId === clientId);
    this.paired = kept;
    this.savePaired();
    this.logFn('已解除配对电脑：' + clientId);
    if (this.audit !== null) {
      this.audit.log('pair.revoke', clientId, removed === undefined ? clientId : removed.name);
    }
    this.notifyChanged();
    return true;
  }

  revokeAll(): void {
    if (this.paired.length === 0) {
      return;
    }
    this.paired = [];
    this.savePaired();
    this.logFn('已解除全部配对电脑');
    if (this.audit !== null) {
      this.audit.log('pair.revoke_all', 'all', '全部电脑');
    }
    this.notifyChanged();
  }

  private notifyChanged(): void {
    if (this.changedFn !== null) {
      this.changedFn();
    }
  }

  private trimField(value: string | undefined, name: string, maxLen: number): string {
    const v = value === undefined ? '' : value.trim();
    if (v.length === 0 || v.length > maxLen) {
      throw new ProtocolError(400, 'bad_request', 'invalid or missing field: ' + name);
    }
    return v;
  }

  private pruneLocked(now: number): boolean {
    let changed = false;
    const removeIds: string[] = [];
    this.records.forEach((rec: PairingRecord, pairId: string) => {
      if (rec.decision === 'pending' && now >= rec.info.expiresAtMs) {
        rec.decision = 'expired';
        rec.retainUntil = now + RETAIN_MS;
        changed = true;
      }
      if (rec.decision !== 'pending' && rec.retainUntil > 0 && now > rec.retainUntil) {
        removeIds.push(pairId);
      }
    });
    for (const id of removeIds) {
      this.records.delete(id);
    }
    return changed;
  }

  private pendingList(now: number): PairRequestInfo[] {
    const out: PairRequestInfo[] = [];
    this.records.forEach((rec: PairingRecord) => {
      if (rec.decision === 'pending') {
        out.push(rec.info);
      }
    });
    out.sort((a: PairRequestInfo, b: PairRequestInfo): number => a.createdAtMs - b.createdAtMs);
    return out;
  }

  pendingSnapshot(): PairRequestInfo[] {
    const now = Date.now();
    if (this.pruneLocked(now)) {
      this.notifyChanged();
    }
    return this.pendingList(now);
  }

  handleRequest(body: string, ip: string): string {
    let parsed: PairRequestBody;
    try {
      parsed = JSON.parse(body) as PairRequestBody;
    } catch (e) {
      throw new ProtocolError(400, 'bad_request', 'request body must be a JSON object');
    }
    if (parsed === null || parsed === undefined || typeof parsed !== 'object') {
      throw new ProtocolError(400, 'bad_request', 'request body must be a JSON object');
    }
    if (parsed.v !== 1) {
      throw new ProtocolError(400, 'bad_request', 'unsupported pairing version');
    }
    const clientId = this.trimField(parsed.clientId, 'clientId', 128);
    const clientName = this.trimField(parsed.clientName, 'clientName', 128);
    const platformRaw = parsed.clientPlatform === undefined ? '' : parsed.clientPlatform.trim().substring(0, 32);
    const clientPlatform = platformRaw.length > 0 ? platformRaw : 'unknown';
    const pubKey = this.trimField(parsed.pubKey, 'pubKey', 2048);

    // 密码学在改动共享状态前完成：无效公钥不会产生待确认记录
    const peerPublic = importPeerPublicKey(pubKey);
    const keyMaterial = generateKeyMaterial();
    const shared = sharedSecret(keyMaterial.privateKey, peerPublic);
    const pairId = hexEncode(randomBytes(16));
    const sas = sasCode(shared, pairId);
    const now = Date.now();

    let reply: string = '';
    let notify = false;
    this.pruneLocked(now);
    let existing: PairingRecord | null = null;
    let pendingCount = 0;
    this.records.forEach((rec: PairingRecord) => {
      if (rec.decision === 'pending' && rec.info.clientId === clientId) {
        existing = rec;
      }
      if (rec.decision === 'pending') {
        pendingCount++;
      }
    });
    if (existing !== null) {
      reply = this.requestReply(existing as PairingRecord);
    } else {
      if (pendingCount >= MAX_PENDING) {
        throw new ProtocolError(429, 'pairing_busy', 'too many pending pairing requests; try again later');
      }
      const info = new PairRequestInfo(pairId, clientId, clientName, clientPlatform, ip, sas, now, now + TTL_MS);
      const rec = new PairingRecord(info, keyMaterial, shared, keyMaterial.publicKeyBase64);
      this.records.set(pairId, rec);
      reply = this.requestReply(rec);
      notify = true;
      this.logFn('收到电脑配对请求：' + clientName + '（' + clientPlatform + '）· 核对码 ' + formatSas(sas));
    }
    if (notify) {
      this.notifyChanged();
    }
    return reply;
  }

  private requestReply(rec: PairingRecord): string {
    const reply: PairRequestReplyJson = {
      v: 1,
      pairId: rec.info.pairId,
      phoneDeviceId: this.deviceId,
      phoneName: this.deviceName,
      phonePlatform: 'harmony',
      pubKey: rec.phonePubKey,
      expiresInSec: TTL_MS / 1000
    };
    return JSON.stringify(reply);
  }

  handleStatus(pairId: string, waitMs: number): string {
    if (pairId.length === 0) {
      throw new ProtocolError(400, 'bad_request', 'missing query parameter: pairId');
    }
    if (!isFinite(waitMs) || waitMs < 0 || waitMs > POLL_MAX_MS) {
      throw new ProtocolError(400, 'bad_request', 'wait must be between 0 and ' + POLL_MAX_MS);
    }
    const now = Date.now();
    this.pruneLocked(now);
    const rec = this.records.get(pairId);
    if (rec === undefined) {
      throw new ProtocolError(404, 'not_found', 'pairing session not found or expired');
    }
    if (rec.decision === 'approved') {
      const phone: PairPhoneJson = { deviceId: this.deviceId, name: this.deviceName, platform: 'harmony' };
      const approved: PairStatusApprovedJson = { status: 'approved', sealed: rec.sealed, phone: phone };
      return JSON.stringify(approved);
    }
    // Harmony 端不阻塞请求线程：立即返回当前状态，电脑端轮询重试
    const only: PairStatusOnlyJson = { status: rec.decision };
    return JSON.stringify(only);
  }

  approve(pairId: string): boolean {
    const now = Date.now();
    this.pruneLocked(now);
    const rec = this.records.get(pairId);
    if (rec === undefined || rec.decision !== 'pending') {
      return false;
    }
    const token = newDeviceToken();
    rec.sealed = sealToken(token, rec.shared, pairId);
    rec.decision = 'approved';
    rec.retainUntil = now + RETAIN_MS;

    // 先持久化设备令牌哈希，电脑随后轮询即可直接通过鉴权
    this.paired = this.paired.filter((d: PairedDeviceInfo): boolean => d.clientId !== rec.info.clientId);
    this.paired.push(new PairedDeviceInfo(rec.info.clientId, rec.info.clientName, rec.info.clientPlatform,
      sha256HexText(token), now));
    this.savePaired();
    this.logFn('已允许电脑配对：' + rec.info.clientName);
    if (this.audit !== null) {
      this.audit.log('pair.approve', rec.info.clientId, rec.info.clientName, this.deviceId, '', true);
    }
    this.notifyChanged();
    return true;
  }

  deny(pairId: string): boolean {
    const now = Date.now();
    this.pruneLocked(now);
    const rec = this.records.get(pairId);
    if (rec === undefined || rec.decision !== 'pending') {
      return false;
    }
    rec.decision = 'denied';
    rec.retainUntil = now + RETAIN_MS;
    this.logFn('已拒绝电脑配对：' + rec.info.clientName);
    if (this.audit !== null) {
      this.audit.log('pair.deny', rec.info.clientId, rec.info.clientName, '', '', false, 'denied on phone');
    }
    this.notifyChanged();
    return true;
  }

  onServiceStopped(): void {
    const pending = this.pendingList(Date.now());
    for (const req of pending) {
      this.deny(req.pairId);
    }
    this.records.clear();
  }
}
