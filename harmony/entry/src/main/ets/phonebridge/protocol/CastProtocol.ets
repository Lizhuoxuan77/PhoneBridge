import { ProtocolError } from './ProtocolError';

export const CAST_CONTENT_TYPE: string = 'application/x-phonebridge-h264';
export const CAST_FLAG_CODEC_CONFIG: number = 1;
export const CAST_FLAG_KEY_FRAME: number = 2;
export const CAST_HEADER_BYTES: number = 32;

export interface CastVideoConfig {
  maxWidth: number;
  fps: number;
  bitrate: number;
}

function intParam(query: Map<string, string>, name: string, fallback: number, min: number, max: number): number {
  const raw = query.get(name);
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ProtocolError(400, 'bad_request', name + ' must be an integer between ' + min + ' and ' + max);
  }
  return value;
}

export function parseCastConfig(query: Map<string, string>): CastVideoConfig {
  return {
    maxWidth: intParam(query, 'maxWidth', 720, 320, 1920),
    fps: intParam(query, 'fps', 15, 1, 30),
    bitrate: intParam(query, 'bitrate', 2000000, 250000, 12000000)
  };
}

export interface CastPacket {
  payload: Uint8Array;
  flags: number;
  width: number;
  height: number;
  ptsUs: number;
}

export function encodeCastFrame(packet: CastPacket, sequence: number): Uint8Array {
  if (packet.payload.length > 8 * 1024 * 1024) {
    throw new Error('cast payload too large');
  }
  const out = new Uint8Array(CAST_HEADER_BYTES + packet.payload.length);
  out.set([80, 66, 86, 49], 0);
  const view = new DataView(out.buffer);
  view.setUint16(4, CAST_HEADER_BYTES, false);
  view.setUint16(6, packet.flags, false);
  view.setUint32(8, packet.width, false);
  view.setUint32(12, packet.height, false);
  view.setBigInt64(16, BigInt(packet.ptsUs), false);
  view.setUint32(24, sequence, false);
  view.setUint32(28, packet.payload.length, false);
  out.set(packet.payload, CAST_HEADER_BYTES);
  return out;
}

export interface CastDescription {
  physicalWidth: number;
  physicalHeight: number;
  width: number;
  height: number;
}

export interface CastSession {
  readonly closed: Promise<void>;
  readonly error: string | null;
  close(): void;
}

/** Native/video implementation SPI; HTTP transport does not depend on platform media APIs. */
export interface CastHandler {
  available(): boolean;
  describe(config: CastVideoConfig): CastDescription;
  open(config: CastVideoConfig, onPacket: (packet: CastPacket) => void): CastSession;
  closeActive(): void;
}

export class CastStreamSpec {
  handler: CastHandler;
  config: CastVideoConfig;

  constructor(handler: CastHandler, config: CastVideoConfig) {
    this.handler = handler;
    this.config = config;
  }
}
