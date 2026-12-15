import { ProtocolError } from './ProtocolError';

export enum RangeKind {
  Full = 0,
  Partial = 1,
  Unsatisfiable = 2
}

export interface RangeResult {
  kind: RangeKind;
  /** 仅 Partial 有效：闭区间 [start, endInclusive] */
  start: number;
  endInclusive: number;
}

const RANGE_RE: RegExp = new RegExp('^bytes=(\\d*)-(\\d*)$');

/** 单区间 `Range: bytes=...` 解析（docs/protocol.md §6.6）。 */
export function parseRange(header: string | null | undefined, size: number): RangeResult {
  const full: RangeResult = { kind: RangeKind.Full, start: 0, endInclusive: 0 };
  if (header === null || header === undefined || header.trim().length === 0) {
    return full;
  }
  const m = RANGE_RE.exec(header.trim());
  if (m === null) {
    return full;
  }
  const g1 = m[1];
  const g2 = m[2];
  if (g1.length === 0 && g2.length === 0) {
    return full;
  }
  let start = 0;
  let end = size - 1;
  if (g1.length === 0) {
    const suffix = parseInt(g2, 10);
    if (isNaN(suffix)) {
      throw new ProtocolError(400, 'bad_request', 'invalid Range header');
    }
    start = Math.max(0, size - suffix);
  } else {
    start = parseInt(g1, 10);
    if (isNaN(start)) {
      throw new ProtocolError(400, 'bad_request', 'invalid Range header');
    }
    if (g2.length > 0) {
      const e = parseInt(g2, 10);
      if (isNaN(e)) {
        throw new ProtocolError(400, 'bad_request', 'invalid Range header');
      }
      end = Math.min(e, size - 1);
    }
  }
  if (start < 0 || start >= size || start > end) {
    return { kind: RangeKind.Unsatisfiable, start: start, endInclusive: end };
  }
  return { kind: RangeKind.Partial, start: start, endInclusive: end };
}
