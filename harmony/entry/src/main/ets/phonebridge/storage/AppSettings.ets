import { preferences } from '@kit.ArkData';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { common } from '@kit.AbilityKit';
import { toHex } from '../protocol/Utf8';

const STORE_NAME: string = 'phonebridge';
const KEY_TOKEN: string = 'token';
const KEY_P2P: string = 'p2p_enabled';
const KEY_DEVICE_ID: string = 'device_id';

function randomHex(bytes: number): string {
  const rnd = cryptoFramework.createRandom();
  const blob = rnd.generateRandomSync(bytes);
  return toHex(new Uint8Array(blob.data));
}

/**
 * 应用设置的唯一读写入口（对应 Android 端 AppSettings）：
 * 访问令牌、P2P 开关、持久化的设备 ID。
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

  p2pEnabled(): boolean {
    return this.prefs.getSync(KEY_P2P, true) as boolean;
  }

  setP2pEnabled(enabled: boolean): void {
    this.prefs.putSync(KEY_P2P, enabled);
    this.flushQuietly();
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
}
