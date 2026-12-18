export const CAST_CONTENT_TYPE = "application/x-phonebridge-h264";
export const CAST_FRAME_HEADER_BYTES = 32;
export const CAST_FLAG_CODEC_CONFIG = 1;
export const CAST_FLAG_KEY_FRAME = 2;

const MAGIC = Buffer.from("PBV1", "ascii");
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

export interface CastFrame {
  flags: number;
  width: number;
  height: number;
  ptsUs: bigint;
  sequence: number;
  payload: Buffer;
}

export function encodeCastFrame(frame: CastFrame): Buffer {
  if (frame.payload.length > MAX_PAYLOAD_BYTES) throw new Error("cast frame payload too large");
  const header = Buffer.alloc(CAST_FRAME_HEADER_BYTES);
  MAGIC.copy(header, 0);
  header.writeUInt16BE(CAST_FRAME_HEADER_BYTES, 4);
  header.writeUInt16BE(frame.flags, 6);
  header.writeUInt32BE(frame.width, 8);
  header.writeUInt32BE(frame.height, 12);
  header.writeBigInt64BE(frame.ptsUs, 16);
  header.writeUInt32BE(frame.sequence, 24);
  header.writeUInt32BE(frame.payload.length, 28);
  return Buffer.concat([header, frame.payload]);
}

/** Incremental parser for the phone's bounded, big-endian H.264 frame stream. */
export class CastFrameReader {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): CastFrame[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: CastFrame[] = [];
    for (;;) {
      if (this.buffer.length < 4) break;
      if (!this.buffer.subarray(0, 4).equals(MAGIC)) {
        const next = this.buffer.indexOf(MAGIC, 1);
        if (next < 0) {
          const keep = Math.min(3, this.buffer.length);
          this.buffer = this.buffer.subarray(this.buffer.length - keep);
          break;
        }
        this.buffer = this.buffer.subarray(next);
      }
      if (this.buffer.length < CAST_FRAME_HEADER_BYTES) break;
      const headerBytes = this.buffer.readUInt16BE(4);
      const payloadBytes = this.buffer.readUInt32BE(28);
      if (headerBytes !== CAST_FRAME_HEADER_BYTES || payloadBytes > MAX_PAYLOAD_BYTES) {
        this.buffer = this.buffer.subarray(1);
        continue;
      }
      const total = headerBytes + payloadBytes;
      if (this.buffer.length < total) break;
      frames.push({
        flags: this.buffer.readUInt16BE(6),
        width: this.buffer.readUInt32BE(8),
        height: this.buffer.readUInt32BE(12),
        ptsUs: this.buffer.readBigInt64BE(16),
        sequence: this.buffer.readUInt32BE(24),
        payload: Buffer.from(this.buffer.subarray(headerBytes, total)),
      });
      this.buffer = this.buffer.subarray(total);
    }
    return frames;
  }
}

/** Split Annex B byte-stream NAL units, accepting both 3- and 4-byte start codes. */
export function annexBNalus(payload: Buffer): Buffer[] {
  const starts: Array<{ at: number; length: number }> = [];
  let i = 0;
  while (i + 3 < payload.length) {
    if (payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 1) {
      starts.push({ at: i, length: 3 });
      i += 3;
    } else if (i + 4 < payload.length && payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 0 && payload[i + 3] === 1) {
      starts.push({ at: i, length: 4 });
      i += 4;
    } else {
      i++;
    }
  }
  if (starts.length === 0) return payload.length > 0 ? [payload] : [];
  const out: Buffer[] = [];
  for (let n = 0; n < starts.length; n++) {
    const start = starts[n].at + starts[n].length;
    const end = n + 1 < starts.length ? starts[n + 1].at : payload.length;
    if (end > start) out.push(payload.subarray(start, end));
  }
  return out;
}

function avcDescription(sps: Buffer, pps: Buffer): Buffer {
  if (sps.length < 4) throw new Error("invalid H.264 SPS");
  return Buffer.concat([
    Buffer.from([1, sps[1], sps[2], sps[3], 0xff, 0xe1]),
    (() => { const b = Buffer.alloc(2); b.writeUInt16BE(sps.length); return b; })(),
    sps,
    Buffer.from([1]),
    (() => { const b = Buffer.alloc(2); b.writeUInt16BE(pps.length); return b; })(),
    pps,
  ]);
}

export interface ConvertedCastFrame {
  config?: { codec: string; description: Buffer; width: number; height: number };
  data?: Buffer;
  key: boolean;
  ptsUs: bigint;
  sequence: number;
}

/** Keeps SPS/PPS out-of-band and converts each phone sample to WebCodecs AVCC. */
export class H264Converter {
  private sps: Buffer | null = null;
  private pps: Buffer | null = null;
  private description: Buffer | null = null;
  private codec: string | null = null;

  convert(frame: CastFrame): ConvertedCastFrame {
    const nalus = annexBNalus(frame.payload);
    let changed = false;
    for (const nal of nalus) {
      if (nal.length < 1) continue;
      const type = nal[0] & 0x1f;
      if (type === 7 && (this.sps === null || !this.sps.equals(nal))) {
        this.sps = Buffer.from(nal);
        changed = true;
      } else if (type === 8 && (this.pps === null || !this.pps.equals(nal))) {
        this.pps = Buffer.from(nal);
        changed = true;
      }
    }
    let config: ConvertedCastFrame["config"];
    if (changed && this.sps !== null && this.pps !== null) {
      this.description = avcDescription(this.sps, this.pps);
      this.codec = `avc1.${[this.sps[1], this.sps[2], this.sps[3]].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
      config = { codec: this.codec, description: this.description, width: frame.width, height: frame.height };
    }
    if ((frame.flags & CAST_FLAG_CODEC_CONFIG) !== 0) {
      return { config, key: true, ptsUs: frame.ptsUs, sequence: frame.sequence };
    }
    const parts: Buffer[] = [];
    for (const nal of nalus) {
      if (nal.length === 0) continue;
      const type = nal[0] & 0x1f;
      if (type === 7 || type === 8) continue;
      const length = Buffer.alloc(4);
      length.writeUInt32BE(nal.length);
      parts.push(length, nal);
    }
    return {
      config,
      data: parts.length > 0 ? Buffer.concat(parts) : undefined,
      key: (frame.flags & CAST_FLAG_KEY_FRAME) !== 0,
      ptsUs: frame.ptsUs,
      sequence: frame.sequence,
    };
  }
}
