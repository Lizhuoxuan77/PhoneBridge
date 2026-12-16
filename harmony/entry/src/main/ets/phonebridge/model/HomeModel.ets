import { LinkStatus, P2pPhase, RootBadge } from '../service/LinkStatus';

export enum ServicePhase {
  Running = 0,
  Failed = 1,
  Stopped = 2
}

export interface LocalEndpoint {
  iface: string;
  ip: string;
}

/**
 * 首页展示模型（纯函数，移植自 Android 端 HomeModel.kt）：
 * 界面显示的每一段文案都由 LinkStatus + 共享根徽标 + 设置 + 本机地址推导，可在 Node 里单测。
 */
export class HomeModel {
  phase: ServicePhase = ServicePhase.Stopped;
  stateText: string = '';
  chipText: string = '';
  detail: string = '';
  showKeepAliveChip: boolean = false;
  mainText: string = '';
  mainEnabled: boolean = false;
  endpointsText: string = '';
  endpointsActive: boolean = false;
  p2pText: string = '';
}

export function buildHomeModel(status: LinkStatus, roots: RootBadge[], p2pEnabled: boolean,
  endpoints: LocalEndpoint[]): HomeModel {
  const running = status.running;
  const error = status.error;
  let phase: ServicePhase;
  if (running) {
    phase = ServicePhase.Running;
  } else if (error !== null) {
    phase = ServicePhase.Failed;
  } else {
    phase = ServicePhase.Stopped;
  }

  let stateText: string;
  let chipText: string;
  if (phase === ServicePhase.Running) {
    stateText = '运行中';
    chipText = '● 运行中';
  } else if (phase === ServicePhase.Failed) {
    stateText = '启动失败';
    chipText = '● 启动失败';
  } else {
    stateText = '未运行';
    chipText = '● 未运行';
  }

  let detail: string;
  if (running) {
    detail = '端口 ' + status.port + ' · ' + roots.length + ' 个可访问文件夹';
    if (status.keepAlive) {
      detail += ' · 后台长时任务运行中，锁屏不掉线';
    }
    if (status.p2p === P2pPhase.On) {
      detail += ' · P2P ' + status.p2pIp;
    }
  } else if (error !== null) {
    detail = '启动失败：' + error;
  } else if (roots.length === 0) {
    detail = '先添加可访问的文件夹，再启动服务';
  } else {
    detail = '已添加 ' + roots.length + ' 个可访问文件夹，点击下方按钮启动服务';
  }

  let endpointsText: string;
  if (!running) {
    endpointsText = '启动后在此显示';
  } else if (endpoints.length === 0) {
    endpointsText = '未发现可用的 IPv4 地址，请连接 Wi-Fi / 开启热点或开启 Wi-Fi P2P';
  } else {
    const lines: string[] = [];
    for (const ep of endpoints) {
      const tag = ep.iface.toLowerCase().startsWith('p2p') ? '   ← P2P 直连' : '';
      lines.push('http://' + ep.ip + ':' + status.port + tag);
    }
    endpointsText = lines.join('\n');
  }

  let p2pText: string;
  if (!running && !p2pEnabled) {
    p2pText = 'Wi-Fi P2P：已关闭（仅同一 Wi-Fi / 热点可用）';
  } else if (!running) {
    p2pText = 'Wi-Fi P2P：启动服务时创建直连组';
  } else if (status.p2p === P2pPhase.On) {
    const net = status.p2pNetwork.length > 0 ? status.p2pNetwork : '组网络';
    p2pText = 'Wi-Fi P2P：已开启 · ' + net + ' · ' + status.p2pIp;
  } else if (status.p2p === P2pPhase.Failed) {
    p2pText = 'Wi-Fi P2P：未开启（' + status.p2pReason + '）';
  } else {
    p2pText = 'Wi-Fi P2P：正在创建直连组…';
  }

  const m = new HomeModel();
  m.phase = phase;
  m.stateText = stateText;
  m.chipText = chipText;
  m.detail = detail;
  m.showKeepAliveChip = running && status.keepAlive;
  m.mainText = running ? '断开连接' : '启动服务';
  m.mainEnabled = running ? true : roots.length > 0;
  m.endpointsText = endpointsText;
  m.endpointsActive = running;
  m.p2pText = p2pText;
  return m;
}
