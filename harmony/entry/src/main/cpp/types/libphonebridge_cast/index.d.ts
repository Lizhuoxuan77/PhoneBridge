export interface PhoneBridgeCastPacket {
  payload?: ArrayBuffer;
  flags?: number;
  width?: number;
  height?: number;
  ptsUs?: number;
  error?: string;
}

export interface PhoneBridgeCastOptions {
  width: number;
  height: number;
  fps: number;
  bitrate: number;
}

export interface PhoneBridgeCastStartResult {
  sessionId: number;
  width: number;
  height: number;
}

export function available(): boolean;
export function start(options: PhoneBridgeCastOptions,
  callback: (packet: PhoneBridgeCastPacket) => void): PhoneBridgeCastStartResult;
export function stop(sessionId: number): void;
