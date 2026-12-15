import { wifiManager } from '@kit.ConnectivityKit';
import { BusinessError } from '@kit.BasicServicesKit';

export type LogFn = (message: string) => void;
export type P2pReadyFn = (ip: string, network: string, ownerName: string) => void;
export type P2pFailedFn = (reason: string) => void;

const DEFAULT_GO_IP: string = '192.168.49.1';
const POLL_ATTEMPTS: number = 12;
const POLL_INTERVAL_MS: number = 300;

function errCode(e: Object): number {
  const be = e as BusinessError;
  if (be !== null && be !== undefined && be.code !== undefined) {
    return be.code;
  }
  return -1;
}

function errText(e: Object): string {
  const be = e as BusinessError;
  if (be !== null && be !== undefined && be.message !== undefined) {
    return be.message + (be.code !== undefined ? '（' + be.code + '）' : '');
  }
  return String(e);
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

/**
 * 让本机成为 Wi-Fi Direct（P2P）组的 Group Owner（对应 Android 端 P2pGroupOwner）：
 * 组内地址通常为 192.168.49.1，HTTP 服务监听 0.0.0.0 所以组内可直接访问。
 * HarmonyOS 上通过 wifiManager.createGroup 创建组，再轮询 getCurrentGroup 取 GO 信息。
 */
export class P2pGroupOwner {
  private log: LogFn;
  private stopped: boolean = false;
  private generation: number = 0;

  constructor(log: LogFn) {
    this.log = log;
  }

  start(onReady: P2pReadyFn, onFailed: P2pFailedFn): void {
    this.stopped = false;
    this.generation++;
    const gen = this.generation;
    if (!canIUse('SystemCapability.Communication.WiFi.P2P')) {
      onFailed('设备系统不支持 Wi-Fi Direct');
      return;
    }
    const config: wifiManager.WifiP2PConfig = {
      deviceAddress: '',
      netId: -1,
      passphrase: '',
      groupName: '',
      goBand: wifiManager.GroupOwnerBand.GO_BAND_AUTO
    };
    try {
      wifiManager.createGroup(config);
    } catch (e) {
      onFailed(this.reasonFromError(e as Object));
      return;
    }
    this.pollGroup(gen, onReady, onFailed);
  }

  private async pollGroup(gen: number, onReady: P2pReadyFn, onFailed: P2pFailedFn): Promise<void> {
    this.log('Wi-Fi P2P 组已创建，正在读取组信息…');
    for (let i = 0; i < POLL_ATTEMPTS; i++) {
      if (this.stopped || gen !== this.generation) {
        return;
      }
      try {
        const group = await wifiManager.getCurrentGroup();
        if (group !== undefined && group !== null && group.isP2pGo && group.goIpAddress.length > 0) {
          if (!this.stopped && gen === this.generation) {
            const owner = group.ownerInfo !== undefined && group.ownerInfo !== null
              ? (group.ownerInfo.deviceName ?? '') : '';
            onReady(group.goIpAddress, group.groupName ?? '', owner);
          }
          return;
        }
      } catch (e) {
        const code = errCode(e as Object);
        if (code === 801) {
          if (!this.stopped && gen === this.generation) {
            onFailed('系统不支持 Wi-Fi P2P（801）');
          }
          return;
        }
        if (code === 2801001) {
          if (!this.stopped && gen === this.generation) {
            onFailed('Wi-Fi 未开启');
          }
          return;
        }
        if (i === POLL_ATTEMPTS - 1) {
          if (!this.stopped && gen === this.generation) {
            onFailed('读取 P2P 组信息失败：' + errText(e as Object));
          }
          return;
        }
      }
      await sleep(POLL_INTERVAL_MS);
    }
    // 兜底：通过 P2P 连接信息读取 GO 地址
    try {
      const li = await wifiManager.getP2pLinkedInfo();
      if (!this.stopped && gen === this.generation && li.isGroupOwner && li.groupOwnerAddr.length > 0) {
        onReady(li.groupOwnerAddr, '', '');
        return;
      }
    } catch (e) {
      // ignore
    }
    if (!this.stopped && gen === this.generation) {
      onFailed('已创建 P2P 组但读不到组信息（部分系统版本限制第三方应用创建 P2P 组）');
    }
  }

  private reasonFromError(e: Object): string {
    const code = errCode(e);
    if (code === 201) {
      return '缺少 Wi-Fi 权限（GET_WIFI_INFO）';
    }
    if (code === 801) {
      return '设备或系统不支持 Wi-Fi Direct';
    }
    if (code === 2801001) {
      return 'Wi-Fi 未开启';
    }
    if (code === 2801000) {
      return '系统拒绝创建 P2P 组（可能被其他应用占用或系统限制）';
    }
    return '系统拒绝创建 P2P 组：' + errText(e);
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    if (!canIUse('SystemCapability.Communication.WiFi.P2P')) {
      return;
    }
    try {
      wifiManager.removeGroup();
    } catch (e) {
      // 没有组或系统不支持时忽略
    }
  }
}

/** 供日志/测试引用默认值 */
export function defaultGoIp(): string {
  return DEFAULT_GO_IP;
}
