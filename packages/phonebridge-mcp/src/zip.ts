import { inflateRawSync } from "node:zlib";
import { PhoneBridgeError } from "./link/link.js";

export interface ZipEntry {
  name: string;
  data: Buffer;
}

const MAX_TOTAL_UNCOMPRESSED = 512 * 1024 * 1024;

/**
 * Minimal zip reader for archives produced by the phone endpoints (store or
 * deflate, no encryption, no zip64). Uses the central directory so data
 * descriptors (flags bit 3) from Java's ZipOutputStream work as well.
 */
export function extractZipEntries(buf: Buffer): ZipEntry[] {
  if (buf.length < 22) throw new PhoneBridgeError("bad_zip", "zip archive is truncated");
  let eocd = -1;
  const minEocd = Math.max(0, buf.length - 22 - 65_535);
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new PhoneBridgeError("bad_zip", "zip end-of-central-directory record not found");
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset >= buf.length) throw new PhoneBridgeError("bad_zip", "zip central directory offset is out of range");

  const entries: ZipEntry[] = [];
  let pos = cdOffset;
  let totalOut = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new PhoneBridgeError("bad_zip", "corrupt zip central directory");
    }
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    if (flags & 0x1) throw new PhoneBridgeError("bad_zip", `encrypted zip entry is not supported: ${name}`);
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new PhoneBridgeError("bad_zip", `corrupt zip local header for ${name}`);
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) throw new PhoneBridgeError("bad_zip", `zip entry data is truncated: ${name}`);
    const raw = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(raw);
    } else if (method === 8) {
      try {
        data = inflateRawSync(raw);
      } catch {
        throw new PhoneBridgeError("bad_zip", `cannot inflate zip entry: ${name}`);
      }
    } else {
      throw new PhoneBridgeError("bad_zip", `unsupported zip compression method ${method} for ${name}`);
    }
    if (uncompSize !== 0xffffffff && data.length !== uncompSize) {
      throw new PhoneBridgeError("bad_zip", `zip entry size mismatch for ${name}`);
    }
    totalOut += data.length;
    if (totalOut > MAX_TOTAL_UNCOMPRESSED) {
      throw new PhoneBridgeError("too_large", "zip contents exceed the extraction limit");
    }
    entries.push({ name, data });
  }
  return entries;
}
