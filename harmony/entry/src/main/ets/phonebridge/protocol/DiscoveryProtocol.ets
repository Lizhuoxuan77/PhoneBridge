/**
 * UDP 自动发现报文（docs/protocol.md §7）。
 */
export interface DiscoveryReply {
  phonebridge: number;
  deviceId: string;
  deviceName: string;
  platform: string;
  port: number;
}

export const DISCOVERY_PROBE: string = 'PHONEBRIDGE_DISCOVER 1';

export function discoveryReplyJson(deviceId: string, deviceName: string, port: number): string {
  const reply: DiscoveryReply = {
    phonebridge: 1,
    deviceId: deviceId,
    deviceName: deviceName,
    platform: 'harmony',
    port: port
  };
  return JSON.stringify(reply);
}
