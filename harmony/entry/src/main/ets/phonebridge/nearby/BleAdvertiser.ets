import { access, ble } from '@kit.ConnectivityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { BLE_ADVERT_LENGTH, BLE_MANUFACTURER_ID, encodeAdvert } from '../protocol/BleRendezvous';

export type LogFn = (message: string) => void;

function errText(e: Object): string {
  const be = e as BusinessError;
  if (be !== null && be !== undefined && be.message !== undefined) {
    return be.message + (be.code !== undefined ? '（' + be.code + '）' : '');
  }
  return String(e);
}

/**
 * 可连接 BLE 广播（对应 Android 端 BleAdvertiser）：
 * Manufacturer Data 负载由 BleRendezvous.encodeAdvert 生成，P2P 就绪后翻转 flags bit1 并重启广播。
 */
export class BleAdvertiser {
  private httpPort: number;
  private deviceId: string;
  private ipv4: string | null;
  private log: LogFn;
  private started: boolean = false;
  private p2pReady: boolean = false;
  private generation: number = 0;

  constructor(httpPort: number, deviceId: string, ipv4: string | null, log: LogFn) {
    this.httpPort = httpPort;
    this.deviceId = deviceId;
    this.ipv4 = ipv4;
    this.log = log;
  }

  /** @return null 表示成功；否则为无法广播的可读原因 */
  start(): string | null {
    if (!canIUse('SystemCapability.Communication.Bluetooth.Core')) {
      return '设备不支持低功耗蓝牙';
    }
    try {
      if (access.getState() !== access.BluetoothState.STATE_ON) {
        return '蓝牙未开启';
      }
    } catch (e) {
      return '无法读取蓝牙状态（缺少「蓝牙」权限）';
    }
    this.started = true;
    this.generation++;
    return this.advertise();
  }

  private advertise(): string | null {
    const payload = encodeAdvert(this.deviceId, this.httpPort, this.ipv4, this.p2pReady);
    const setting: ble.AdvertiseSetting = { interval: 1600, connectable: true };
    const value = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) as ArrayBuffer;
    const advData: ble.AdvertiseData = {
      serviceUuids: [],
      manufactureData: [{ manufactureId: BLE_MANUFACTURER_ID, manufactureValue: value }],
      serviceData: []
    };
    try {
      ble.startAdvertising(setting, advData);
      this.log('BLE 广播已生效（可连接，port=' + this.httpPort + '，P2P就绪=' + this.p2pReady + '，负载' +
        BLE_ADVERT_LENGTH + '字节）');
      return null;
    } catch (e) {
      return 'BLE 广播启动失败：' + errText(e as Object);
    }
  }

  /** 翻转 "P2P 已就绪" 标志位（约 300ms 后以新负载重启广播） */
  setP2pReady(ready: boolean): void {
    if (this.p2pReady === ready) {
      return;
    }
    this.p2pReady = ready;
    if (!this.started) {
      return;
    }
    this.restartAdvertising();
  }

  private restartAdvertising(): void {
    this.generation++;
    const gen = this.generation;
    try {
      ble.stopAdvertising();
    } catch (e) {
      // 尚未广播时停止会报错，忽略
    }
    setTimeout(() => {
      if (!this.started || gen !== this.generation) {
        return;
      }
      const err = this.advertise();
      if (err !== null) {
        this.log(err);
      }
    }, 300);
  }

  stop(): void {
    this.started = false;
    this.generation++;
    try {
      ble.stopAdvertising();
    } catch (e) {
      // ignore
    }
  }
}
