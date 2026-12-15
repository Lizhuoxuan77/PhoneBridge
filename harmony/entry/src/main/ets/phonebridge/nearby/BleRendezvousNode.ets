import { BleAdvertiser, LogFn } from './BleAdvertiser';
import { BleGattServer } from './BleGattServer';

export interface BleEvents {
  onBleState: (ok: boolean, reason: string) => void;
  onGattState: (ok: boolean, reason: string) => void;
}

export class P2pInfo {
  goIp: string;
  network: string;
  ownerName: string;

  constructor(goIp: string, network: string, ownerName: string) {
    this.goIp = goIp;
    this.network = network;
    this.ownerName = ownerName;
  }
}

/**
 * 近场会合传输（对应 Android 端 BleRendezvousNode）：
 * 可连接 BLE 广播 + GATT 特征值。广播失败使整个节点降级；GATT 单独失败只影响 P2P 会合信息。
 */
export class BleRendezvousNode {
  private log: LogFn;
  private advertiser: BleAdvertiser | null = null;
  private gatt: BleGattServer | null = null;

  constructor(log: LogFn) {
    this.log = log;
  }

  /** @return null 表示广播已开启；否则为不可用原因（GATT 结果经 onGattState 单独报告） */
  start(port: number, deviceId: string, deviceName: string, lanIp: string | null, events: BleEvents): string | null {
    this.stop();
    const advertiser = new BleAdvertiser(port, deviceId, lanIp, this.log);
    const advError = advertiser.start();
    if (advError !== null) {
      advertiser.stop();
      events.onBleState(false, advError);
      return advError;
    }
    this.advertiser = advertiser;
    events.onBleState(true, '');

    const gatt = new BleGattServer(port, deviceName, this.log);
    const gattError = gatt.start();
    if (gattError === null) {
      this.gatt = gatt;
      events.onGattState(true, '');
    } else {
      events.onGattState(false, gattError);
    }
    return null;
  }

  updateP2pInfo(info: P2pInfo | null): void {
    const gatt = this.gatt;
    if (gatt === null) {
      return;
    }
    if (info === null) {
      gatt.clearP2pInfo();
    } else {
      gatt.updateP2pInfo(info.goIp, info.network, info.ownerName);
    }
  }

  setP2pReady(ready: boolean): void {
    const adv = this.advertiser;
    if (adv !== null) {
      adv.setP2pReady(ready);
    }
    if (!ready && this.gatt !== null) {
      this.gatt.clearP2pInfo();
    }
  }

  stop(): void {
    if (this.gatt !== null) {
      this.gatt.stop();
      this.gatt = null;
    }
    if (this.advertiser !== null) {
      this.advertiser.stop();
      this.advertiser = null;
    }
  }
}
