import { sha256 } from './Sha256';
import { encodeUtf8 } from './Utf8';

/**
 * BLE 会合报文格式（docs/protocol.md §7.1 / §7.1.1），与 Android 端字节级兼容。
 *
 * Manufacturer Specific Data（company id 0xFFFF，14 字节）：
 *   [0..1] magic "PL" | [2] version = 1 | [3] flags（bit0=含 IPv4，bit1=P2P 已就绪）
 *   [4..5] HTTP 端口（uint16 小端） | [6..9] IPv4（网络字节序） | [10..13] sha256(deviceId)[0..3]
 */
export const BLE_MANUFACTURER_ID: number = 0xFFFF;
export const BLE_ADVERT_LENGTH: number = 14;
export const BLE_SERVICE_UUID: string = '6e2f8a10-7b3c-4d5e-9f01-50484f4e454c';
export const BLE_INFO_CHAR_UUID: string = '6e2f8a11-7b3c-4d5e-9f01-50484f4e454c';

export function encodeAdvert(deviceId: string, port: number, ipv4: string | null, p2pReady: boolean): Uint8Array {
  const payload = new Uint8Array(BLE_ADVERT_LENGTH);
  payload[0] = 0x50; // 'P'
  payload[1] = 0x4C; // 'L'
  payload[2] = 1;
  let flags = 0;
  if (ipv4 !== null && ipv4.length > 0) {
    const parts = ipv4.split('.');
    let ok = parts.length === 4;
    const octets: number[] = [];
    if (ok) {
      for (const p of parts) {
        const re = new RegExp('^\\d{1,3}$');
        if (!re.test(p)) {
          ok = false;
          break;
        }
        const v = parseInt(p, 10);
        if (isNaN(v) || v < 0 || v > 255) {
          ok = false;
          break;
        }
        octets.push(v);
      }
    }
    if (ok) {
      flags = flags | 1;
      for (let i = 0; i < 4; i++) {
        payload[6 + i] = octets[i];
      }
    }
  }
  if (p2pReady) {
    flags = flags | 2;
  }
  payload[3] = flags;
  payload[4] = port & 0xFF;
  payload[5] = (port >> 8) & 0xFF;
  const digest = sha256(encodeUtf8(deviceId));
  for (let i = 0; i < 4; i++) {
    payload[10 + i] = digest[i];
  }
  return payload;
}

export interface GattInfo {
  v: number;
  ready: boolean;
  port: number;
  deviceName: string;
  goIp?: string;
  ssid?: string;
  p2pDeviceName?: string;
}

/** GATT 特征值 JSON；刻意不放 P2P 密码，也不放 HTTP 令牌。 */
export function gattInfoJson(ready: boolean, goIp: string | null, ssid: string | null,
  p2pDeviceName: string | null, port: number, deviceName: string): string {
  const info: GattInfo = {
    v: 1,
    ready: ready,
    port: port,
    deviceName: deviceName
  };
  if (ready && goIp !== null && goIp.length > 0) {
    info.goIp = goIp;
    if (ssid !== null && ssid.trim().length > 0) {
      info.ssid = ssid;
    }
    if (p2pDeviceName !== null && p2pDeviceName.trim().length > 0) {
      info.p2pDeviceName = p2pDeviceName;
    }
  }
  return JSON.stringify(info);
}
