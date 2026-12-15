/**
 * 共享根徽标（纯数据）：界面与首页模型只需要别名/名称/条目数，不依赖存储实现。
 */
export class RootBadge {
  alias: string;
  name: string;
  items: number;

  constructor(alias: string, name: string, items: number) {
    this.alias = alias;
    this.name = name;
    this.items = items;
  }
}

/** 各传输组件的运行状态，让 UI 能区分「HTTP 正常、BLE 降级、P2P 失败」 */
export enum ComponentState {
  Off = 0,
  Starting = 1,
  On = 2,
  Degraded = 3
}

export enum P2pPhase {
  Off = 0,
  Starting = 1,
  On = 2,
  Failed = 3
}

/**
 * 链路会话快照（不可变语义：每次 publish 都生成新对象）。
 * 只由 LinkOrchestrator 通过 StatusStore 发布，界面与通知订阅读取。
 */
export class LinkStatus {
  running: boolean = false;
  port: number = 8787;
  /** 当前共享根的可读标签，例如 "/download → Download" */
  roots: string[] = [];
  error: string | null = null;
  /** 长时任务是否已生效（对应 Android 端 WakeLock） */
  keepAlive: boolean = false;
  lan: ComponentState = ComponentState.Off;
  discovery: ComponentState = ComponentState.Off;
  ble: ComponentState = ComponentState.Off;
  p2p: P2pPhase = P2pPhase.Off;
  p2pIp: string = '';
  p2pNetwork: string = '';
  p2pOwner: string = '';
  p2pReason: string = '';
  revision: number = 0;
}

export function cloneStatus(s: LinkStatus, newRevision: number): LinkStatus {
  const n = new LinkStatus();
  n.running = s.running;
  n.port = s.port;
  n.roots = s.roots.slice();
  n.error = s.error;
  n.keepAlive = s.keepAlive;
  n.lan = s.lan;
  n.discovery = s.discovery;
  n.ble = s.ble;
  n.p2p = s.p2p;
  n.p2pIp = s.p2pIp;
  n.p2pNetwork = s.p2pNetwork;
  n.p2pOwner = s.p2pOwner;
  n.p2pReason = s.p2pReason;
  n.revision = newRevision;
  return n;
}
