import { ble } from '@kit.ConnectivityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { BLE_INFO_CHAR_UUID, BLE_SERVICE_UUID, gattInfoJson } from '../protocol/BleRendezvous';
import { encodeUtf8 } from '../protocol/Utf8';

export type LogFn = (message: string) => void;

function errText(e: Object): string {
  const be = e as BusinessError;
  if (be !== null && be !== undefined && be.message !== undefined) {
    return be.message + (be.code !== undefined ? '（' + be.code + '）' : '');
  }
  return String(e);
}

/**
 * BLE GATT 会合服务（docs/protocol.md §7.1.1，对应 Android 端 BleGattServer）：
 * 电脑连上 GATT 后读取一个只读特征值，拿到当前 P2P 连接信息（goIp / p2pDeviceName 等）。
 * 特征值不包含 P2P 密码，也不包含 HTTP 令牌。
 */
export class BleGattServer {
  private httpPort: number;
  private deviceName: string;
  private log: LogFn;
  private server: ble.GattServer | null = null;
  private infoValue: Uint8Array;

  constructor(httpPort: number, deviceName: string, log: LogFn) {
    this.httpPort = httpPort;
    this.deviceName = deviceName;
    this.log = log;
    this.infoValue = encodeUtf8(gattInfoJson(false, null, null, null, httpPort, deviceName));
  }

  /** @return null 表示成功；否则为不可用原因 */
  start(): string | null {
    if (!canIUse('SystemCapability.Communication.Bluetooth.Core')) {
      return '设备不支持低功耗蓝牙';
    }
    if (this.server !== null) {
      return null;
    }
    try {
      const srv = ble.createGattServer();
      const initial = this.infoValue.buffer.slice(this.infoValue.byteOffset,
        this.infoValue.byteOffset + this.infoValue.byteLength) as ArrayBuffer;
      const characteristic: ble.BLECharacteristic = {
        serviceUuid: BLE_SERVICE_UUID,
        characteristicUuid: BLE_INFO_CHAR_UUID,
        characteristicValue: initial,
        descriptors: [],
        properties: {
          read: true,
          write: false,
          writeNoResponse: false,
          notify: false,
          indicate: false
        },
        permissions: {
          read: true,
          write: false,
          readEncrypted: false,
          writeEncrypted: false,
          readEncryptedMitm: false,
          writeEncryptedMitm: false,
          writeSigned: false,
          writeSignedMitm: false
        }
      };
      const service: ble.GattService = {
        serviceUuid: BLE_SERVICE_UUID,
        isPrimary: true,
        characteristics: [characteristic]
      };
      srv.on('characteristicRead', (req: ble.CharacteristicReadRequest) => {
        this.onCharacteristicRead(srv, req);
      });
      srv.addService(service);
      this.server = srv;
      return null;
    } catch (e) {
      return 'GATT 服务启动失败：' + errText(e as Object);
    }
  }

  private onCharacteristicRead(srv: ble.GattServer, req: ble.CharacteristicReadRequest): void {
    const payload = this.infoValue;
    let value: ArrayBuffer;
    if (req.offset >= payload.length) {
      value = new ArrayBuffer(0);
    } else {
      const sliced = payload.slice(req.offset);
      value = sliced.buffer.slice(sliced.byteOffset, sliced.byteOffset + sliced.byteLength) as ArrayBuffer;
    }
    try {
      srv.sendResponse({
        deviceId: req.deviceId,
        transId: req.transId,
        status: 0,
        offset: req.offset,
        value: value
      });
    } catch (e) {
      this.log('GATT 应答发送失败：' + errText(e as Object));
    }
    if (req.offset === 0) {
      this.log('电脑通过 BLE GATT 读取了连接信息');
    }
  }

  updateP2pInfo(goIp: string, ssid: string, p2pDeviceName: string): void {
    this.infoValue = encodeUtf8(gattInfoJson(true, goIp, ssid, p2pDeviceName, this.httpPort, this.deviceName));
  }

  clearP2pInfo(): void {
    this.infoValue = encodeUtf8(gattInfoJson(false, null, null, null, this.httpPort, this.deviceName));
  }

  stop(): void {
    const srv = this.server;
    this.server = null;
    if (srv !== null) {
      try {
        srv.off('characteristicRead');
      } catch (e) {
        // ignore
      }
      try {
        srv.close();
      } catch (e) {
        // ignore
      }
    }
  }
}
