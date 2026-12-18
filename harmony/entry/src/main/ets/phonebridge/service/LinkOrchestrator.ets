import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { ComponentState, LinkStatus, P2pPhase } from './LinkStatus';
import { StatusStore } from './StatusStore';
import { LogFn, PhoneHttpServer } from '../lan/PhoneHttpServer';
import { DiscoveryResponder } from '../lan/DiscoveryResponder';
import { BleEvents, BleRendezvousNode, P2pInfo } from '../nearby/BleRendezvousNode';
import { P2pGroupOwner } from '../nearby/P2pGroupOwner';
import { AppSettings } from '../storage/AppSettings';
import { HarmonyRootFs } from '../storage/HarmonyFs';
import { ClientInfo, DEFAULT_PORT, DISCOVERY_PORT, RouterOptions } from '../protocol/ProtocolRouter';
import { AuditLog } from '../protocol/AuditLog';
import { ServedRoot } from '../protocol/Types';
import { FileSecurityRule, parseFileSecurityRules } from '../protocol/FileSecurityRule';
import { SharedRootEntry, parseSharedRoots } from '../storage/SharedRoots';
import { listLocalIPv4, preferredLanIPv4 } from './Net';
import { PairingManager } from './PairingManager';
import { WriteApprovalManager } from './WriteApprovalManager';
import { HarmonyScreenHandler } from '../media/HarmonyScreenHandler';
import { HarmonyCastHandler } from '../media/HarmonyCastHandler';
import { makeThumbnailJpeg } from '../media/HarmonyThumbnail';

function errText(e: Object): string {
  if (e instanceof Error) {
    return e.message;
  }
  const obj = e as Record<string, string>;
  if (obj !== null && obj !== undefined) {
    return String(obj['message'] ?? e);
  }
  return String(e);
}

/**
 * 链路编排状态机（移植自 Android 端 LinkOrchestrator + LinkService 的职责）：
 * 持有所有传输组件的生命周期，是 StatusStore 的唯一写入方。
 *
 * 失败策略：HTTP 服务失败是致命的（停止全部组件并发布错误）；
 * UDP 发现、BLE/GATT、Wi-Fi P2P 失败只降级各自的组件。
 *
 * 共享根：
 *  - 机主通过系统文件夹选择器添加的「可访问的文件夹」，每个文件夹一个虚拟根 /<alias>，
 *    读取 / 写入权限各自独立（允许 / 询问 / 禁止），访问受限或已删除的文件夹启动时跳过；
 *  - /inbox → 应用私有收件箱（其他 App 分享进来的文件，必有，只读）。
 */
export class LinkOrchestrator {
  private settings: AppSettings;
  private statusStore: StatusStore;
  private log: LogFn;
  private deviceId: string;
  private deviceName: string;
  private sharedDir: string;
  private inboxDir: string;
  private pairing: PairingManager | null;
  private writeApproval: WriteApprovalManager | null;
  private audit: AuditLog | null;

  private lan: PhoneHttpServer | null = null;
  private discovery: DiscoveryResponder | null = null;
  private ble: BleRendezvousNode | null = null;
  private p2p: P2pGroupOwner | null = null;

  private sessionActive: boolean = false;
  private starting: boolean = false;
  private running: boolean = false;
  private boundPort: number = DEFAULT_PORT;
  private rootLabels: string[] = [];
  private lanState: ComponentState = ComponentState.Off;
  private discoveryState: ComponentState = ComponentState.Off;
  private bleState: ComponentState = ComponentState.Off;
  private p2pPhase: P2pPhase = P2pPhase.Off;
  private p2pIp: string = '';
  private p2pNetwork: string = '';
  private p2pOwner: string = '';
  private p2pReason: string = '';
  private errorText: string | null = null;
  private keepAlive: boolean = false;

  constructor(settings: AppSettings, statusStore: StatusStore, log: LogFn, deviceId: string,
    deviceName: string, sharedDir: string, pairing?: PairingManager | null,
    writeApproval?: WriteApprovalManager | null, audit?: AuditLog | null) {
    this.settings = settings;
    this.statusStore = statusStore;
    this.log = log;
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.sharedDir = sharedDir;
    this.pairing = pairing === undefined ? null : pairing;
    this.writeApproval = writeApproval === undefined ? null : writeApproval;
    this.audit = audit === undefined ? null : audit;
    // <filesDir>/shared → <filesDir>/inbox
    const idx = sharedDir.lastIndexOf('/');
    this.inboxDir = (idx > 0 ? sharedDir.substring(0, idx) : sharedDir) + '/inbox';
  }

  setKeepAlive(active: boolean): void {
    this.keepAlive = active;
  }

  isRunning(): boolean {
    return this.running;
  }

  /** 组装本次要暴露的共享根（用户添加的可访问文件夹 + 收件箱；失效的文件夹只记日志跳过） */
  private buildRoots(): ServedRoot[] {
    const roots: ServedRoot[] = [];
    const entries: SharedRootEntry[] = parseSharedRoots(this.settings.sharedRootsJson());
    for (const entry of entries) {
      try {
        const folderFs = new HarmonyRootFs(entry.uri);
        const node = folderFs.rootNode();
        if (!node.isDir) {
          this.log('跳过不可访问的文件夹：/' + entry.alias + '（不是目录）');
          continue;
        }
        roots.push(new ServedRoot(entry.alias, entry.name, folderFs, entry.readMode, entry.writeMode));
      } catch (e) {
        this.log('跳过不可访问的文件夹：/' + entry.alias + '（授权失效或已删除：' + errText(e as Object) + '）');
      }
    }

    if (entries.length > 0 && roots.length === 0) {
      throw new Error('可访问文件夹的授权已全部失效，请重新选择');
    }

    // /inbox: app-private folder for files shared to PhoneBridge from other apps
    try {
      fs.mkdirSync(this.inboxDir, true);
    } catch (e) {
      // already exists is fine
    }
    const inboxFs = new HarmonyRootFs(this.inboxDir);
    roots.push(new ServedRoot('inbox', '收件箱', inboxFs, 'allow', 'deny'));
    return roots;
  }

  private labelFor(root: ServedRoot): string {
    let count = -1;
    try {
      count = root.fs.children(root.fs.rootNode()).length;
    } catch (e) {
      count = -1;
    }
    const suffix = count >= 0 ? '（' + count + ' 项）' : '';
    return '/' + root.alias + ' → ' + root.name + suffix;
  }

  async start(): Promise<void> {
    if (this.starting) {
      return;
    }
    this.starting = true;
    try {
      this.sessionActive = true;
      this.teardownComponents();
      this.running = false;
      this.errorText = null;
      this.lanState = ComponentState.Off;
      this.discoveryState = ComponentState.Off;
      this.bleState = ComponentState.Off;
      this.p2pPhase = P2pPhase.Off;
      this.p2pIp = '';
      this.p2pNetwork = '';
      this.p2pOwner = '';
      this.p2pReason = '';
      this.rootLabels = [];

      let roots: ServedRoot[] = [];
      try {
        roots = this.buildRoots();
      } catch (e) {
        this.failStart('可访问文件夹读取失败：' + errText(e as Object));
        return;
      }
      // 1) 同局域网 HTTP 服务（绑定失败是致命的）
      const port = DEFAULT_PORT;
      const lan = new PhoneHttpServer(this.log);
      this.lan = lan;
      const pairing = this.pairing;
      const validator = pairing === null ? null : (token: string): boolean => pairing.isValidToken(token);
      const expiry = this.settings.tempShareUntilMs();
      const options: RouterOptions = {
        indexEnabled: this.settings.indexEnabled(),
        securityRules: (): FileSecurityRule[] => parseFileSecurityRules(this.settings.fileSecurityRulesJson()),
        approval: this.writeApproval,
        audit: this.audit,
        clientResolver: (token: string): ClientInfo | null => {
          if (pairing === null) {
            return null;
          }
          const d = pairing.identify(token);
          return d === null ? null : { clientId: d.clientId, clientName: d.name };
        },
        sessionExpiresAtMs: expiry > Date.now() ? expiry : null,
        gbkDecoder: (bytes: Uint8Array): string => {
          const decoder = util.TextDecoder.create('gbk');
          return decoder.decodeToString(bytes);
        },
        screen: HarmonyScreenHandler.get(),
        makeThumbnail: makeThumbnailJpeg,
        castEnabled: (): boolean => this.settings.castEnabled(),
        cast: HarmonyCastHandler.get()
      };
      try {
        await lan.start(port, roots, this.settings.token(), this.deviceId, this.deviceName, pairing, validator, options);
      } catch (e) {
        this.failStart(errText(e as Object));
        return;
      }
      this.boundPort = port;

      // 2) UDP 自动发现（可选，失败只降级）
      const responder = new DiscoveryResponder(DISCOVERY_PORT, port, this.deviceId, this.deviceName, this.log);
      try {
        await responder.start();
        this.discovery = responder;
        this.discoveryState = ComponentState.On;
        this.log('UDP 自动发现已开启：端口 ' + DISCOVERY_PORT);
      } catch (e) {
        this.discoveryState = ComponentState.Degraded;
        this.log('UDP 发现未能启动（不影响手动填地址）：' + errText(e as Object));
        responder.stop();
      }

      this.running = true;
      this.lanState = ComponentState.On;
      const labels: string[] = [];
      for (const r of roots) {
        labels.push(this.labelFor(r));
      }
      this.rootLabels = labels;
      this.log('服务已启动：端口 ' + port + '，共享根 ' + roots.length + ' 个：' + labels.join('，'));
      this.log('界面快照（屏幕截图）：' + (HarmonyScreenHandler.get().available() ? '已就绪' : '未开启（可在「设置」页开启截屏权限）'));

      // 3) BLE 广播 + GATT 会合（非致命）
      const endpoints = await listLocalIPv4();
      const lanIp = preferredLanIPv4(endpoints);
      const bleNode = new BleRendezvousNode(this.log);
      this.ble = bleNode;
      const events: BleEvents = {
        onBleState: (ok: boolean, reason: string) => {
          if (ok) {
            this.bleState = ComponentState.On;
            this.log('BLE 广播已开启（可连接；支持 BLE 的电脑会先读连接信息再走 P2P）');
          } else {
            this.bleState = ComponentState.Degraded;
            this.log('BLE 广播未开启：' + reason + '（不影响 UDP 发现；需开启蓝牙并授予「蓝牙」权限）');
          }
        },
        onGattState: (ok: boolean, reason: string) => {
          if (ok) {
            this.log('BLE GATT 会合服务已开启');
          } else {
            this.log('BLE GATT 未开启：' + reason + '（BLE 只能提供地址线索）');
          }
        }
      };
      const bleErr = bleNode.start(port, this.deviceId, this.deviceName, lanIp, events);
      if (bleErr !== null) {
        this.ble = null;
        this.bleState = ComponentState.Degraded;
      } else {
        this.bleState = ComponentState.On;
      }

      // 4) Wi-Fi Direct 组所有者（非致命）。始终准备跨网段自动备用链路；
      // 电脑端仍优先 UDP/LAN，只有局域网发现不可用时才加入 P2P。
      const owner = new P2pGroupOwner(this.log);
      this.p2p = owner;
      this.p2pPhase = P2pPhase.Starting;
      owner.start(
        (ip: string, network: string, ownerName: string) => {
          this.onP2pReady(ip, network, ownerName);
        },
        (reason: string) => {
          this.onP2pFailed(reason);
        }
      );
      this.publish();
    } finally {
      this.starting = false;
    }
  }

  stop(): void {
    if (!this.sessionActive) {
      return;
    }
    this.sessionActive = false;
    this.teardownComponents();
    const pairing = this.pairing;
    if (pairing !== null) {
      pairing.onServiceStopped();
    }
    const approval = this.writeApproval;
    if (approval !== null) {
      approval.onServiceStopped();
    }
    this.running = false;
    this.rootLabels = [];
    this.errorText = null;
    this.log('已断开连接，服务停止');
    this.publish();
  }

  private failStart(reason: string): void {
    this.sessionActive = false;
    this.teardownComponents();
    this.running = false;
    this.rootLabels = [];
    this.errorText = reason;
    this.log('启动失败：' + reason);
    this.publish();
  }

  private teardownComponents(): void {
    HarmonyCastHandler.get().closeActive();
    const owner = this.p2p;
    this.p2p = null;
    this.p2pPhase = P2pPhase.Off;
    this.p2pIp = '';
    this.p2pNetwork = '';
    this.p2pOwner = '';
    this.p2pReason = '';
    if (owner !== null) {
      owner.stop();
    }

    const bleNode = this.ble;
    this.ble = null;
    if (bleNode !== null) {
      bleNode.setP2pReady(false);
      bleNode.stop();
    }
    this.bleState = ComponentState.Off;

    const responder = this.discovery;
    this.discovery = null;
    if (responder !== null) {
      responder.stop();
    }
    this.discoveryState = ComponentState.Off;

    const lan = this.lan;
    this.lan = null;
    if (lan !== null) {
      lan.stop();
    }
    this.lanState = ComponentState.Off;
  }

  private onP2pReady(ip: string, network: string, ownerName: string): void {
    if (!this.running) {
      return;
    }
    this.p2pPhase = P2pPhase.On;
    this.p2pIp = ip;
    this.p2pNetwork = network;
    this.p2pOwner = ownerName;
    this.p2pReason = '';
    this.log('Wi-Fi P2P 已开启：网络 ' + (network.length > 0 ? network : '?') + '，本机 IP ' + ip +
      '，P2P 设备名 ' + (ownerName.length > 0 ? ownerName : '?'));
    const node = this.ble;
    if (node !== null) {
      node.updateP2pInfo(new P2pInfo(ip, network, ownerName));
      node.setP2pReady(true);
      this.log('BLE GATT 已写入 P2P 连接信息，广播标记 P2P 就绪；电脑可 BLE 会合后加入组');
    }
    this.publish();
  }

  private onP2pFailed(reason: string): void {
    if (!this.running) {
      return;
    }
    this.p2pPhase = P2pPhase.Failed;
    this.p2pReason = reason;
    this.log('Wi-Fi P2P 未开启：' + reason + '（不影响同一 Wi-Fi / 热点使用）');
    this.publish();
  }

  private publish(): void {
    const s = new LinkStatus();
    s.running = this.running;
    s.port = this.boundPort;
    s.roots = this.rootLabels.slice();
    s.error = this.errorText;
    s.keepAlive = this.keepAlive;
    s.lan = this.lanState;
    s.discovery = this.discoveryState;
    s.ble = this.bleState;
    s.p2p = this.p2pPhase;
    s.p2pIp = this.p2pIp;
    s.p2pNetwork = this.p2pNetwork;
    s.p2pOwner = this.p2pOwner;
    s.p2pReason = this.p2pReason;
    this.statusStore.publish(s);
  }
}
