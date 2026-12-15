import dgram from "node:dgram";
import os from "node:os";

export const DISCOVERY_PORT = 8788;
export const DISCOVERY_PROBE = "PHONEBRIDGE_DISCOVER 1";

export interface DiscoveredPhone {
  /** Base URL for the phone HTTP service, e.g. http://192.168.43.1:8787 */
  address: string;
  host: string;
  port: number;
  deviceId: string;
  deviceName: string;
  platform: string;
}

/** 255.255.255.255, loopback (same-machine mock) and the directed broadcast address of every IPv4 interface. */
function broadcastAddresses(): string[] {
  const out = new Set<string>(["255.255.255.255", "127.0.0.1"]);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family !== "IPv4" || ni.internal || !ni.netmask) continue;
      const ip = ni.address.split(".").map(Number);
      const mask = ni.netmask.split(".").map(Number);
      if (ip.length !== 4 || mask.length !== 4) continue;
      const broadcast = ip.map((o, i) => (o & mask[i]) | (~mask[i] & 255));
      out.add(broadcast.join("."));
    }
  }
  return [...out];
}

/**
 * Broadcast a discovery probe on the local L2 segment and collect UDP replies
 * from PhoneBridge devices. Works on a normal LAN and on a phone hotspot.
 */
export function discoverPhones(opts: { port?: number; timeoutMs?: number; targets?: string[] } = {}): Promise<DiscoveredPhone[]> {
  const port = opts.port ?? DISCOVERY_PORT;
  const timeoutMs = opts.timeoutMs ?? 1200;
  return new Promise((resolve) => {
    const found = new Map<string, DiscoveredPhone>();
    let sock: dgram.Socket;
    try {
      sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    } catch {
      resolve([]);
      return;
    }
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        // already closed
      }
      resolve([...found.values()].sort((a, b) => Number(b.host.startsWith("127.")) - Number(a.host.startsWith("127."))));
    };
    const timer = setTimeout(finish, timeoutMs);
    sock.on("error", finish);
    sock.on("message", (msg, rinfo) => {
      try {
        const data = JSON.parse(msg.toString("utf8")) as Record<string, unknown>;
        if (data.phonebridge !== 1 || typeof data.port !== "number") return;
        const host = rinfo.address;
        const address = `http://${host}:${data.port}`;
        if (found.has(address)) return;
        found.set(address, {
          address,
          host,
          port: data.port,
          deviceId: String(data.deviceId ?? ""),
          deviceName: String(data.deviceName ?? ""),
          platform: String(data.platform ?? ""),
        });
      } catch {
        // not our packet
      }
    });
    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
      } catch {
        // best effort
      }
      const payload = Buffer.from(DISCOVERY_PROBE, "utf8");
      for (const target of opts.targets ?? broadcastAddresses()) {
        try {
          sock.send(payload, 0, payload.length, port, target, () => undefined);
        } catch {
          // ignore unreachable interfaces
        }
      }
    });
  });
}
