import { preferences } from '@kit.ArkData';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { common } from '@kit.AbilityKit';
import { toHex } from '../protocol/Utf8';

const STORE_NAME: string = 'phonebridge';
const KEY_TOKEN: string = 'token';
const KEY_DEVICE_ID: string = 'device_id';
const KEY_PAIRED_DEVICES: string = 'paired_devices';
const KEY_SHARED_ROOTS: string = 'shared_roots_v1';
const KEY_INDEX: string = 'index_enabled';
const KEY_CAST: string = 'cast_enabled';
const KEY_TEMP_UNTIL: string = 'temp_share_until';
const KEY_FILE_SECURITY_RULES: string = 'file_security_rules_v1';

function randomHex(bytes: number): string {
  const rnd = cryptoFramework.createRandom();
  const blob = rnd.generateRandomSync(bytes);
  return toHex(new Uint8Array(blob.data));
}

/**
 * 应用设置的唯一读写入口（对应 Android 端 AppSettings）：
 * 访问令牌、访问设置、持久化的设备 ID。
 */
export class AppSettings {
  private prefs: preferences.Preferences;

  constructor(prefs: preferences.Preferences) {
    this.prefs = prefs;
  }

  static async open(context: common.Context): Promise<AppSettings> {
    const prefs = await preferences.getPreferences(context, { name: STORE_NAME });
    return new AppSettings(prefs);
  }

  private flushQuietly(): void {
    this.prefs.flush().catch((e: Error) => {
      console.error('PhoneBridge prefs flush failed: ' + e.message);
    });
  }

  /** 当前访问令牌（首次访问自动生成 32 位十六进制） */
  token(): string {
    const existing = this.prefs.getSync(KEY_TOKEN, '') as string;
    if (existing.length > 0) {
      return existing;
    }
    const fresh = randomHex(16);
    this.prefs.putSync(KEY_TOKEN, fresh);
    this.flushQuietly();
    return fresh;
  }

  /** 持久化的设备 ID（首次生成本机随机值，不复用系统硬件标识） */
  deviceId(): string {
    const existing = this.prefs.getSync(KEY_DEVICE_ID, '') as string;
    if (existing.length > 0) {
      return existing;
    }
    const fresh = 'harmony-' + randomHex(6);
    this.prefs.putSync(KEY_DEVICE_ID, fresh);
    this.flushQuietly();
    return fresh;
  }

  /** 可访问文件夹列表（JSON 数组：uri/name/alias/readMode/writeMode；首次为 null 表示尚未迁移） */
  sharedRootsJson(): string | null {
    const existing = this.prefs.getSync(KEY_SHARED_ROOTS, '') as string;
    return existing.length > 0 ? existing : null;
  }

  setSharedRootsJson(json: string): void {
    this.prefs.putSync(KEY_SHARED_ROOTS, json);
    this.flushQuietly();
  }

  /** 搜索索引（M2，默认开启；关闭后 search/recent 退回限时遍历） */
  indexEnabled(): boolean {
    return this.prefs.getSync(KEY_INDEX, true) as boolean;
  }

  setIndexEnabled(enabled: boolean): void {
    this.prefs.putSync(KEY_INDEX, enabled);
    this.flushQuietly();
  }

  /** 是否允许 MCP 请求实时投屏；每次采集仍由 cast_start 和系统授权触发 */
  castEnabled(): boolean {
    return this.prefs.getSync(KEY_CAST, false) as boolean;
  }

  setCastEnabled(enabled: boolean): void {
    this.prefs.putSync(KEY_CAST, enabled);
    this.flushQuietly();
  }

  /** 临时共享到期时间（毫秒时间戳；0 表示关闭） */
  tempShareUntilMs(): number {
    return this.prefs.getSync(KEY_TEMP_UNTIL, 0) as number;
  }

  setTempShareUntilMs(untilMs: number): void {
    this.prefs.putSync(KEY_TEMP_UNTIL, untilMs);
    this.flushQuietly();
  }

  /** 安全中心 → 文件安全的有序路径规则（JSON 数组） */
  fileSecurityRulesJson(): string {
    return this.prefs.getSync(KEY_FILE_SECURITY_RULES, '[]') as string;
  }

  setFileSecurityRulesJson(json: string): void {
    this.prefs.putSync(KEY_FILE_SECURITY_RULES, json);
    this.flushQuietly();
  }

  /** 已配对电脑列表（JSON 字符串，由 PairingManager 读写） */
  pairedDevicesJson(): string {
    return this.prefs.getSync(KEY_PAIRED_DEVICES, '[]') as string;
  }

  setPairedDevicesJson(json: string): void {
    this.prefs.putSync(KEY_PAIRED_DEVICES, json);
    this.flushQuietly();
  }
}
