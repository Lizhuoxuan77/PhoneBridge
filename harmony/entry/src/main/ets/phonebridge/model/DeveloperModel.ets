import { ComponentState, LinkStatus, P2pPhase } from '../service/LinkStatus';
import { LocalEndpoint } from './HomeModel';

export enum DeveloperTone {
  Normal = 0,
  Busy = 1,
  Problem = 2,
  Off = 3
}

export class DeveloperComponent {
  name: string = '';
  role: string = '';
  state: string = '';
  tone: DeveloperTone = DeveloperTone.Off;
}

export class DeveloperModel {
  serviceText: string = '未运行';
  serviceDetail: string = '';
  keepAliveText: string = '后台保活未生效';
  components: DeveloperComponent[] = [];
  endpointsText: string = '启动后在此显示';
}

function makeComponent(name: string, role: string, state: string, tone: DeveloperTone): DeveloperComponent {
  const item = new DeveloperComponent();
  item.name = name;
  item.role = role;
  item.state = state;
  item.tone = tone;
  return item;
}

function component(name: string, role: string, state: ComponentState): DeveloperComponent {
  if (state === ComponentState.On) {
    return makeComponent(name, role, '正常', DeveloperTone.Normal);
  }
  if (state === ComponentState.Starting) {
    return makeComponent(name, role, '启动中', DeveloperTone.Busy);
  }
  if (state === ComponentState.Degraded) {
    return makeComponent(name, role, '降级', DeveloperTone.Problem);
  }
  return makeComponent(name, role, '未运行', DeveloperTone.Off);
}

export function buildDeveloperModel(status: LinkStatus, rootCount: number,
  endpoints: LocalEndpoint[]): DeveloperModel {
  const model = new DeveloperModel();
  if (status.running) {
    model.serviceText = '运行中';
  } else if (status.error !== null) {
    model.serviceText = '启动失败';
  }
  model.serviceDetail = status.error !== null ? '错误：' + status.error :
    '端口 ' + status.port + ' · ' + rootCount + ' 个共享目录';
  model.keepAliveText = status.keepAlive ? '后台保活已生效' : '后台保活未生效';

  let p2p: DeveloperComponent;
  if (status.p2p === P2pPhase.On) {
    p2p = makeComponent('Wi-Fi P2P', '跨网络文件直连',
      status.p2pIp.length > 0 ? '已就绪 · ' + status.p2pIp : '已就绪', DeveloperTone.Normal);
  } else if (status.p2p === P2pPhase.Failed) {
    p2p = makeComponent('Wi-Fi P2P', '跨网络文件直连', '失败 · ' + status.p2pReason, DeveloperTone.Problem);
  } else if (status.p2p === P2pPhase.Starting) {
    p2p = makeComponent('Wi-Fi P2P', '跨网络文件直连', '启动中', DeveloperTone.Busy);
  } else {
    p2p = makeComponent('Wi-Fi P2P', '跨网络文件直连', '未运行', DeveloperTone.Off);
  }
  model.components = [
    component('局域网传输', '文件访问', status.lan),
    component('局域网发现', '自动发现与配对', status.discovery),
    component('蓝牙 BLE', '发现与配对', status.ble),
    p2p
  ];

  if (status.running && endpoints.length === 0) {
    model.endpointsText = '未发现可用地址，请检查 Wi-Fi、热点或直连状态';
  } else if (status.running) {
    const lines: string[] = [];
    for (const endpoint of endpoints) {
      const kind = endpoint.iface.toLowerCase().startsWith('p2p') ? 'Wi-Fi 直连' : '局域网';
      lines.push(kind + ' · ' + endpoint.iface + '\nhttp://' + endpoint.ip + ':' + status.port);
    }
    model.endpointsText = lines.join('\n');
  }
  return model;
}

function redactDiagnostic(value: string, token: string): string {
  const withoutToken = token.length > 0 ? value.split(token).join('[已隐藏]') : value;
  return withoutToken.replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]');
}

/** 诊断文本不包含手动访问令牌，并清理意外写入日志的 Bearer/令牌。 */
export function buildDiagnostics(model: DeveloperModel, deviceName: string, deviceId: string,
  protoVersion: string, logText: string, auditText: string, token: string): string {
  const components: string[] = [];
  for (const item of model.components) {
    components.push(item.name + '：' + item.state + '（' + item.role + '）');
  }
  const audit = redactDiagnostic(auditText, token);
  const logs = redactDiagnostic(logText, token);
  return [
    'PhoneBridge 诊断信息',
    '设备：' + deviceName,
    '设备 ID：' + deviceId,
    '协议版本：' + protoVersion,
    '服务：' + model.serviceText,
    '状态：' + model.serviceDetail,
    model.keepAliveText,
    '',
    '链路状态',
    components.join('\n'),
    '',
    '可用连接地址',
    model.endpointsText,
    '',
    '最近审计事件',
    audit.length > 0 ? audit : '（暂无事件）',
    '',
    '运行日志',
    logs.length > 0 ? logs : '（暂无日志）'
  ].join('\n');
}
