import { display } from '@kit.ArkUI';
import nativeCast from 'libphonebridge_cast.so';
import {
  CastDescription,
  CastHandler,
  CastPacket,
  CastSession,
  CastVideoConfig
} from '../protocol/CastProtocol';
import { ProtocolError } from '../protocol/ProtocolError';

interface NativeCastPacket {
  payload?: ArrayBuffer;
  flags?: number;
  width?: number;
  height?: number;
  ptsUs?: number;
  error?: string;
}

interface NativeCastStartResult {
  sessionId: number;
  width: number;
  height: number;
}

interface NativeCastOptions {
  width: number;
  height: number;
  fps: number;
  bitrate: number;
}

interface NativeCastApi {
  available(): boolean;
  start(options: NativeCastOptions, callback: (packet: NativeCastPacket) => void): NativeCastStartResult;
  stop(sessionId: number): void;
}

const api = nativeCast as NativeCastApi;

class HarmonyCastSession implements CastSession {
  readonly closed: Promise<void>;
  error: string | null = null;
  private nativeId: number;
  private resolveClosed: (() => void) | null = null;
  private stopped = false;
  private onStopped: () => void;

  constructor(nativeId: number, onStopped: () => void) {
    this.nativeId = nativeId;
    this.onStopped = onStopped;
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  fail(message: string): void {
    this.error = message;
    this.close();
  }

  close(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    try {
      api.stop(this.nativeId);
    } catch (e) {
      // Native resources are also released when the process exits.
    }
    this.onStopped();
    this.resolveClosed?.();
    this.resolveClosed = null;
  }
}

/** Real-time AVScreenCapture -> H.264 encoder bridge; no screenshot or MP4 file path. */
export class HarmonyCastHandler implements CastHandler {
  private static instance: HarmonyCastHandler | null = null;
  private active: HarmonyCastSession | null = null;

  static get(): HarmonyCastHandler {
    if (HarmonyCastHandler.instance === null) {
      HarmonyCastHandler.instance = new HarmonyCastHandler();
    }
    return HarmonyCastHandler.instance;
  }

  available(): boolean {
    try {
      return api.available();
    } catch (e) {
      return false;
    }
  }

  describe(config: CastVideoConfig): CastDescription {
    const d = display.getDefaultDisplaySync();
    const scale = Math.min(1, config.maxWidth / d.width);
    const width = Math.max(2, Math.floor(d.width * scale) & ~1);
    const height = Math.max(2, Math.floor(d.height * scale) & ~1);
    return {
      physicalWidth: d.width,
      physicalHeight: d.height,
      width: width,
      height: height
    };
  }

  open(config: CastVideoConfig, onPacket: (packet: CastPacket) => void): CastSession {
    if (this.active !== null) {
      throw new ProtocolError(409, 'cast_busy', 'another cast is already active');
    }
    const description = this.describe(config);
    let session: HarmonyCastSession | null = null;
    try {
      const options: NativeCastOptions = {
        width: description.width,
        height: description.height,
        fps: config.fps,
        bitrate: config.bitrate
      };
      const started = api.start(options, (nativePacket: NativeCastPacket) => {
        if (nativePacket.error !== undefined && nativePacket.error.length > 0) {
          session?.fail(nativePacket.error);
          return;
        }
        onPacket({
          payload: new Uint8Array(nativePacket.payload ?? new ArrayBuffer(0)),
          flags: nativePacket.flags ?? 0,
          width: nativePacket.width ?? description.width,
          height: nativePacket.height ?? description.height,
          ptsUs: Math.round(nativePacket.ptsUs ?? 0)
        });
      });
      session = new HarmonyCastSession(started.sessionId, () => {
        if (this.active === session) {
          this.active = null;
        }
      });
      this.active = session;
      return session;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message.includes('cast_busy')) {
        throw new ProtocolError(409, 'cast_busy', message);
      }
      throw new ProtocolError(403, 'cast_disabled', message);
    }
  }

  closeActive(): void {
    this.active?.close();
    this.active = null;
  }
}
