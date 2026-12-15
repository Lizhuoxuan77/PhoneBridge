import { socket } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { DISCOVERY_PROBE, discoveryReplyJson } from '../protocol/DiscoveryProtocol';
import { decodeUtf8 } from '../protocol/Utf8';

export type LogFn = (message: string) => void;

function errText(e: Object): string {
  const be = e as BusinessError;
  if (be !== null && be !== undefined && be.message !== undefined) {
    return be.message + (be.code !== undefined ? '（' + be.code + '）' : '');
  }
  return String(e);
}

/**
 * 应答同一二层网段的 UDP 发现探测（"PHONEBRIDGE_DISCOVER 1"），实现见 docs/protocol.md §7。
 * 系统在手机切网/休眠时可能让 UDP 套接字失效（ECONNABORTED）：出错后关闭并从 generation 确认后重建。
 */
export class DiscoveryResponder {
  private discoveryPort: number;
  private httpPort: number;
  private deviceId: string;
  private deviceName: string;
  private log: LogFn;
  private udp: socket.UDPSocket | null = null;
  private running: boolean = false;
  private generation: number = 0;

  constructor(discoveryPort: number, httpPort: number, deviceId: string, deviceName: string, log: LogFn) {
    this.discoveryPort = discoveryPort;
    this.httpPort = httpPort;
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.log = log;
  }

  /** @throws Error 首次绑定失败时抛出，由调用方记为「UDP 发现降级」 */
  async start(): Promise<void> {
    this.running = true;
    this.generation++;
    await this.open(this.generation);
  }

  private async open(gen: number): Promise<void> {
    const sock = socket.constructUDPSocketInstance();
    sock.on('message', (info: socket.SocketMessageInfo) => {
      this.onMessage(sock, info, gen);
    });
    sock.on('error', (err: BusinessError) => {
      if (!this.running || gen !== this.generation) {
        return;
      }
      this.log('发现应答异常，重建 UDP 套接字：' + errText(err));
      this.recreate(gen);
    });
    try {
      await sock.setExtraOptions({ broadcast: true, reuseAddress: true, receiveBufferSize: 4096 });
    } catch (e) {
      // 忽略不支持的可选设置
    }
    await sock.bind({ address: '0.0.0.0', port: this.discoveryPort, family: 1 });
    if (!this.running || gen !== this.generation) {
      sock.close().catch((e: Error) => {
        // ignore
      });
      return;
    }
    this.udp = sock;
  }

  private onMessage(sock: socket.UDPSocket, info: socket.SocketMessageInfo, gen: number): void {
    if (!this.running || gen !== this.generation) {
      return;
    }
    const message = decodeUtf8(new Uint8Array(info.message)).trim();
    if (message !== DISCOVERY_PROBE) {
      return;
    }
    const reply = discoveryReplyJson(this.deviceId, this.deviceName, this.httpPort);
    sock.send({
      data: reply,
      address: {
        address: info.remoteInfo.address,
        port: info.remoteInfo.port,
        family: 1
      }
    }).catch((e: Error) => {
      if (this.running && gen === this.generation) {
        this.log('发现应答发送失败：' + e.message);
        this.recreate(gen);
      }
    });
  }

  private recreate(oldGen: number): void {
    if (!this.running || oldGen !== this.generation) {
      return;
    }
    this.generation++;
    const newGen = this.generation;
    const old = this.udp;
    this.udp = null;
    if (old !== null) {
      old.close().catch((e: Error) => {
        // ignore
      });
    }
    setTimeout(() => {
      if (!this.running || newGen !== this.generation) {
        return;
      }
      this.open(newGen).then(() => {
        if (this.running && newGen === this.generation) {
          this.log('UDP 发现套接字已重建：端口 ' + this.discoveryPort);
        }
      }).catch((e: Error) => {
        if (this.running && newGen === this.generation) {
          this.log('UDP 发现套接字重建失败：' + e.message);
          this.recreate(newGen);
        }
      });
    }, 300);
  }

  stop(): void {
    this.running = false;
    this.generation++;
    const sock = this.udp;
    this.udp = null;
    if (sock !== null) {
      sock.close().catch((e: Error) => {
        // ignore
      });
    }
  }
}
