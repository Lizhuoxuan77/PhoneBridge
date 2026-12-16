import { encodeUtf8 } from './Utf8';

/** Minimal store-only (uncompressed) zip writer used by POST /v1/fs/zip on HarmonyOS. */

export class ZipSource {
  name: string;
  data: Uint8Array;
  mtimeMs: number;

  constructor(name: string, data: Uint8Array, mtimeMs: number) {
    this.name = name;
    this.data = data;
    this.mtimeMs = mtimeMs;
  }
}

const CRC_TABLE: number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table.push(c >>> 0);
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = (CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeU16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value & 0xffff, true);
}

function writeU32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, true);
}

function encodeName(name: string): Uint8Array {
  return encodeUtf8(name);
}

function dosDateTime(ms: number): [number, number] {
  const d = new Date(ms > 0 ? ms : Date.now());
  const year = Math.max(1980, d.getFullYear());
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f);
  const date = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return [time, date];
}

export function buildStoreZip(files: ZipSource[]): Uint8Array {
  const preparedNames: Uint8Array[] = [];
  let localTotal = 0;
  for (const f of files) {
    const nb = encodeName(f.name);
    preparedNames.push(nb);
    localTotal += 30 + nb.length + f.data.length;
  }
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const nameBytes = preparedNames[i];
    const crc = crc32(f.data);
    const dt = dosDateTime(f.mtimeMs);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    writeU32(lv, 0, 0x04034b50);
    writeU16(lv, 4, 20);
    writeU16(lv, 6, 0x0800);
    writeU16(lv, 8, 0);
    writeU16(lv, 10, dt[0]);
    writeU16(lv, 12, dt[1]);
    writeU32(lv, 14, crc);
    writeU32(lv, 18, f.data.length);
    writeU32(lv, 22, f.data.length);
    writeU16(lv, 26, nameBytes.length);
    writeU16(lv, 28, 0);
    local.set(nameBytes, 30);
    localParts.push(local, f.data);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    writeU32(cv, 0, 0x02014b50);
    writeU16(cv, 4, 20);
    writeU16(cv, 6, 20);
    writeU16(cv, 8, 0x0800);
    writeU16(cv, 10, 0);
    writeU16(cv, 12, dt[0]);
    writeU16(cv, 14, dt[1]);
    writeU32(cv, 16, crc);
    writeU32(cv, 20, f.data.length);
    writeU32(cv, 24, f.data.length);
    writeU16(cv, 28, nameBytes.length);
    writeU16(cv, 30, 0);
    writeU16(cv, 32, 0);
    writeU16(cv, 34, 0);
    writeU16(cv, 36, 0);
    writeU32(cv, 38, 0);
    writeU32(cv, 42, offset);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += 30 + nameBytes.length + f.data.length;
  }
  let centralSize = 0;
  for (const c of centralParts) {
    centralSize += c.length;
  }
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  writeU32(ev, 0, 0x06054b50);
  writeU16(ev, 4, 0);
  writeU16(ev, 6, 0);
  writeU16(ev, 8, files.length);
  writeU16(ev, 10, files.length);
  writeU32(ev, 12, centralSize);
  writeU32(ev, 16, offset);
  writeU16(ev, 20, 0);

  const total = localTotal + centralSize + 22;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(end, pos);
  return out;
}
