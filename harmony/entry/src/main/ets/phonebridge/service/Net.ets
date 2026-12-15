import { connection } from '@kit.NetworkKit';
import { LocalEndpoint } from '../model/HomeModel';

const IPV4_RE: RegExp = new RegExp('^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$');

export function isIPv4(ip: string): boolean {
  const m = IPV4_RE.exec(ip);
  if (m === null) {
    return false;
  }
  for (let i = 1; i <= 4; i++) {
    const v = parseInt(m[i], 10);
    if (isNaN(v) || v < 0 || v > 255) {
      return false;
    }
  }
  return true;
}

function score(ip: string): number {
  const o = ip.split('.');
  if (o.length !== 4) {
    return 9;
  }
  const a = parseInt(o[0], 10);
  const b = parseInt(o[1], 10);
  if (a === 192 && b === 168) {
    return 0;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return 1;
  }
  if (a === 10) {
    return 2;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return 3;
  }
  return 5;
}

/** 枚举本机所有非回环 IPv4 地址（接口名 + 地址），供界面展示与 BLE 广播使用 */
export async function listLocalIPv4(): Promise<LocalEndpoint[]> {
  const out: LocalEndpoint[] = [];
  const seen: Set<string> = new Set<string>();
  try {
    const nets = await connection.getAllNets();
    for (const handle of nets) {
      try {
        const props = await connection.getConnectionProperties(handle);
        const iface = props.interfaceName ?? '';
        if (iface.startsWith('lo')) {
          continue;
        }
        for (const la of props.linkAddresses) {
          const ip = la.address.address;
          if (ip.length === 0 || ip.startsWith('127.') || !isIPv4(ip) || seen.has(ip)) {
            continue;
          }
          seen.add(ip);
          out.push({ iface: iface, ip: ip });
        }
      } catch (e) {
        // 单个网络查询失败不影响其他网卡
      }
    }
  } catch (e) {
    // 查询失败按无地址处理
  }
  return out;
}

/** 选出最可能被同一局域网/热点对端访问的地址：跳过蜂窝/VPN/P2P，优先私网段 */
export function preferredLanIPv4(endpoints: LocalEndpoint[]): string | null {
  let best: string | null = null;
  let bestScore = 100;
  for (const ep of endpoints) {
    const name = ep.iface;
    if (name.startsWith('rmnet') || name.startsWith('ccmni') || name.startsWith('pdp') ||
      name.startsWith('tun') || name.startsWith('ppp') || name.startsWith('dummy') ||
      name.startsWith('sit') || name.startsWith('p2p')) {
      continue;
    }
    const s = score(ep.ip);
    if (s < bestScore) {
      bestScore = s;
      best = ep.ip;
    }
  }
  return best;
}
