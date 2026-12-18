// PhoneBridge 鸿蒙端协议与纯逻辑单元测试。
// 由 tests/run-tests.mjs 把 entry/src/main/ets 下的纯逻辑 .ets 复制成 .ts 后，用 Node 24 原生 TS 支持运行。
import assert from 'node:assert/strict';
import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { test } from 'node:test';

import { ProtocolError } from '../entry/src/main/ets/phonebridge/protocol/ProtocolError';
import {
  base64Decode,
  base64Encode,
  base64UrlEncodeNoPad,
  formatSas,
  hexEncode,
  hkdfSha256,
  hmacSha256,
  sasCode,
  sha256HexText
} from '../entry/src/main/ets/phonebridge/protocol/PairingKdf';
import { VirtualPath } from '../entry/src/main/ets/phonebridge/protocol/VirtualPath';
import { RangeKind, parseRange } from '../entry/src/main/ets/phonebridge/protocol/HttpRange';
import { encodeUtf8, decodeUtf8, containsNul, toHex } from '../entry/src/main/ets/phonebridge/protocol/Utf8';
import { sha256 } from '../entry/src/main/ets/phonebridge/protocol/Sha256';
import { FsNode, PermissionMode, RootFs, ServedRoot } from '../entry/src/main/ets/phonebridge/protocol/Types';
import {
  SharedRootEntry,
  allocateAlias,
  folderNameFromUri,
  normalizePermissionMode,
  parseSharedRoots,
  permissionLabel,
  permissionSummary,
  serializeSharedRoots
} from '../entry/src/main/ets/phonebridge/storage/SharedRoots';
import { entryJson, infoJson, rootInfoJson } from '../entry/src/main/ets/phonebridge/protocol/Dtos';
import { discoveryReplyJson, DISCOVERY_PROBE } from '../entry/src/main/ets/phonebridge/protocol/DiscoveryProtocol';
import { encodeAdvert, gattInfoJson } from '../entry/src/main/ets/phonebridge/protocol/BleRendezvous';
import { parseRequestHead } from '../entry/src/main/ets/phonebridge/protocol/HttpParse';
import {
  ProtocolRouter,
  PairingHandler,
  RouterOptions,
  defaultRouterOptions,
  jsonErrorResponse
} from '../entry/src/main/ets/phonebridge/protocol/ProtocolRouter';
import { AuditLog } from '../entry/src/main/ets/phonebridge/protocol/AuditLog';
import { WriteApprovalManager } from '../entry/src/main/ets/phonebridge/service/WriteApprovalManager';
import { BuiltIndex } from '../entry/src/main/ets/phonebridge/protocol/FileIndex';
import { buildStoreZip, crc32, ZipSource } from '../entry/src/main/ets/phonebridge/protocol/StoreZip';
import { decodeText, parseLineSpec, selectLines, normalizeEncoding } from '../entry/src/main/ets/phonebridge/protocol/TextCodec';
import { LinkStatus, ComponentState, P2pPhase, RootBadge } from '../entry/src/main/ets/phonebridge/service/LinkStatus';
import { buildHomeModel, ServicePhase } from '../entry/src/main/ets/phonebridge/model/HomeModel';
import { buildDeveloperModel, buildDiagnostics, DeveloperTone } from '../entry/src/main/ets/phonebridge/model/DeveloperModel';
import { dedupeFileName, sanitizeFileName, splitExtension } from '../entry/src/main/ets/phonebridge/storage/FileNaming';
import { encodeCastFrame, parseCastConfig, CAST_FLAG_KEY_FRAME } from '../entry/src/main/ets/phonebridge/protocol/CastProtocol';
import {
  FileSecurityRule,
  firstSecurityRule,
  normalizeSecurityPath,
  parseFileSecurityRules,
  securityModeFor,
  serializeFileSecurityRules
} from '../entry/src/main/ets/phonebridge/protocol/FileSecurityRule';

// ---------------------------------------------------------------------------
// 内存目录树：实现 RootFs，行为与 HarmonyRootFs 一致
// ---------------------------------------------------------------------------

interface FakeEntry {
  node: FsNode;
  children: FakeEntry[];
}

function makeTree(): Map<string, FakeEntry> {
  const now = 1765780000000;
  const mk = (name: string, isDir: boolean, size: number, mime: string, kids: FakeEntry[] = [], mtime: number | null = now): FakeEntry => {
    const e: FakeEntry = { node: new FsNode(name, name, isDir, isDir ? 0 : size, mtime, mime), children: kids };
    return e;
  };
  const readme = mk('readme.md', false, 20, 'text/markdown');
  const notes = mk('notes.txt', false, 5, 'text/plain');
  const bin = mk('blob.bin', false, 10, 'application/octet-stream');
  const empty = mk('empty.txt', false, 0, 'text/plain', [], null);
  const noMime = mk('noext', false, 3, '');
  const nul = mk('nul.bin', false, 4, 'text/plain');
  const big = mk('big.txt', false, 1048577, 'text/plain');
  const sub = mk('Sub', true, 0, 'inode/directory', [mk('a.txt', false, 1, 'text/plain'), mk('inner.md', false, 2, 'text/markdown')]);
  const subLower = mk('alpha', true, 0, 'inode/directory', [mk('x.log', false, 2, 'text/plain')]);
  const camera = mk('Camera', true, 0, 'inode/directory', [mk('IMG_0001.jpg', false, 12, 'image/jpeg')]);

  const blobContent = new Map<string, Uint8Array>();
  blobContent.set('/files/blob.bin', encodeUtf8('0123456789'));
  blobContent.set('/files/readme.md', encodeUtf8('hello # PhoneBridge!'));
  blobContent.set('/files/notes.txt', encodeUtf8('hello'));
  blobContent.set('/files/nul.bin', new Uint8Array([0x61, 0x00, 0x62, 0x63]));
  blobContent.set('/files/noext', encodeUtf8('xyz'));
  blobContent.set('/files/Sub/a.txt', encodeUtf8('a'));
  blobContent.set('/files/Sub/inner.md', encodeUtf8('hi'));
  blobContent.set('/camera/IMG_0001.jpg', encodeUtf8('0123456789ab'));

  const rootFiles = mk('files', true, 0, 'inode/directory', [bin, sub, notes, readme, subLower, empty, noMime, nul, big]);
  const rootCamera = mk('camera', true, 0, 'inode/directory', [camera]);
  const rootMap = new Map<string, FakeEntry>();
  rootMap.set('/files', rootFiles);
  rootMap.set('/camera', rootCamera);
  // blobContent map 通过闭包传给 FakeRootFs
  (rootMap as unknown as { blobContent: Map<string, Uint8Array> }).blobContent = blobContent;
  (rootMap as unknown as { bigNode: FsNode }).bigNode = big.node;
  return rootMap;
}

class FakeRootFs implements RootFs {
  private root: FakeEntry;
  private base: string;
  private blobs: Map<string, Uint8Array>;
  private bigNode: FsNode;

  constructor(root: FakeEntry, base: string, blobs: Map<string, Uint8Array>, bigNode: FsNode) {
    this.root = root;
    this.base = base;
    this.blobs = blobs;
    this.bigNode = bigNode;
  }

  rootNode(): FsNode {
    return new FsNode(this.base, this.root.node.name, true, 0, this.root.node.mtimeMs, 'inode/directory');
  }

  children(dir: FsNode): FsNode[] {
    const entry = this.find(this.root, dir.locator);
    if (entry === null) {
      return [];
    }
    return entry.children.map((c: FakeEntry) => new FsNode(this.join(dir.locator, c.node.name), c.node.name, c.node.isDir, c.node.size, c.node.mtimeMs, c.node.mime));
  }

  resolve(relative: string[]): FsNode | null {
    let cur: FakeEntry | null = this.root;
    let path = this.base;
    for (const seg of relative) {
      if (cur === null || !cur.node.isDir) {
        return null;
      }
      const next = cur.children.find((c: FakeEntry) => c.node.name === seg) ?? null;
      if (next === null) {
        return null;
      }
      cur = next;
      path = this.join(path, seg);
    }
    if (cur === null) {
      return null;
    }
    return new FsNode(path, cur.node.name, cur.node.isDir, cur.node.size, cur.node.mtimeMs, cur.node.mime);
  }

  readRange(node: FsNode, offset: number, maxBytes: number): Uint8Array {
    if (node.locator === this.bigNode.name || node.size > 1048576) {
      // big.txt：返回 offset 起全 0 的 maxBytes 字节（不真正分配大数组）
      return new Uint8Array(Math.min(maxBytes, Math.max(0, 1048577 - offset)));
    }
    const data = this.blobs.get(node.locator);
    if (data === undefined) {
      return new Uint8Array(0);
    }
    return data.slice(offset, Math.min(data.length, offset + maxBytes));
  }

  writeFile(relative: string[], data: Uint8Array, overwrite: boolean): FsNode {
    throw new ProtocolError(400, 'read_only', 'read-only test root');
  }

  mkdir(relative: string[], parents: boolean): FsNode {
    throw new ProtocolError(400, 'read_only', 'read-only test root');
  }

  move(from: string[], to: string[], overwrite: boolean): FsNode {
    throw new ProtocolError(400, 'read_only', 'read-only test root');
  }

  private join(a: string, b: string): string {
    return a + '/' + b;
  }

  private find(entry: FakeEntry, locator: string): FakeEntry | null {
    const prefix = this.base;
    if (locator === prefix) {
      return entry;
    }
    if (!locator.startsWith(prefix + '/')) {
      return null;
    }
    const rel = locator.substring(prefix.length + 1).split('/');
    let cur: FakeEntry = entry;
    for (const seg of rel) {
      const next = cur.children.find((c: FakeEntry) => c.node.name === seg);
      if (next === undefined) {
        return null;
      }
      cur = next;
    }
    return cur;
  }
}

function makeRouter(pairing?: PairingHandler | null, validator?: ((token: string) => boolean) | null): ProtocolRouter {
  const tree = makeTree();
  const blobs = (tree as unknown as { blobContent: Map<string, Uint8Array> }).blobContent;
  const bigNode = (tree as unknown as { bigNode: FsNode }).bigNode;
  const filesRoot = tree.get('/files') as FakeEntry;
  const cameraRoot = tree.get('/camera') as FakeEntry;
  const roots: ServedRoot[] = [
    new ServedRoot('files', 'Download', new FakeRootFs(filesRoot, '/files', blobs, bigNode)),
    new ServedRoot('camera', 'Camera', new FakeRootFs(cameraRoot, '/camera', blobs, bigNode))
  ];
  return new ProtocolRouter(roots, 'tok123', 'harmony-test', 'Test Phone', 'harmony', pairing, validator);
}

const TOKEN = 'tok123';

function get(router: ProtocolRouter, target: string, headers: Record<string, string> | null = null) {
  const h: Record<string, string> = { authorization: 'Bearer ' + TOKEN };
  if (headers !== null) {
    for (const k of Object.keys(headers)) {
      h[k] = headers[k];
    }
  }
  let head = 'GET ' + target + ' HTTP/1.1\r\n';
  for (const k of Object.keys(h)) {
    head += k + ': ' + h[k] + '\r\n';
  }
  return router.handle(parseRequestHead(head));
}

function parsedControlCapability(router: ProtocolRouter): boolean {
  return parseBody(get(router, '/v1/info').body).capabilities.control;
}

function method(router: ProtocolRouter, m: string, target: string) {
  return router.handle(parseRequestHead(m + ' ' + target + ' HTTP/1.1\r\nauthorization: Bearer ' + TOKEN + '\r\n'));
}

function bodyText(body: Uint8Array | null): string {
  return body === null ? '' : decodeUtf8(body);
}

function parseBody(body: Uint8Array | null): any {
  return JSON.parse(bodyText(body));
}

function expectProtocolError(fn: () => unknown, status: number, code: string): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof ProtocolError, 'expected ProtocolError, got ' + String(caught));
  const pe = caught as ProtocolError;
  assert.equal(pe.status, status);
  assert.equal(pe.code, code);
}

// ---------------------------------------------------------------------------
// VirtualPath
// ---------------------------------------------------------------------------

test('VirtualPath: root, segments and join', () => {
  assert.deepEqual(VirtualPath.parse('/'), []);
  assert.equal(VirtualPath.join([]), '/');
  assert.deepEqual(VirtualPath.parse('/files/Download/a.pdf'), ['files', 'Download', 'a.pdf']);
  assert.equal(VirtualPath.join(['files', 'Download', 'a.pdf']), '/files/Download/a.pdf');
});

test('VirtualPath: rejects missing/relative/illegal segments', () => {
  expectProtocolError(() => VirtualPath.parse(undefined), 400, 'bad_request');
  expectProtocolError(() => VirtualPath.parse('files/x'), 400, 'invalid_path');
  expectProtocolError(() => VirtualPath.parse('/a/../b'), 400, 'invalid_path');
  expectProtocolError(() => VirtualPath.parse('/a//b'), 400, 'invalid_path');
  expectProtocolError(() => VirtualPath.parse('/a/'), 400, 'invalid_path');
  expectProtocolError(() => VirtualPath.parse('/a/./b'), 400, 'invalid_path');
  expectProtocolError(() => VirtualPath.parse('/a\\b'), 400, 'invalid_path');
  expectProtocolError(() => VirtualPath.parse('/a\u0000b'), 400, 'invalid_path');
});

// ---------------------------------------------------------------------------
// HttpRange
// ---------------------------------------------------------------------------

test('HttpRange: absent/unsupported header means full content', () => {
  assert.equal(parseRange(null, 10).kind, RangeKind.Full);
  assert.equal(parseRange(undefined, 10).kind, RangeKind.Full);
  assert.equal(parseRange('   ', 10).kind, RangeKind.Full);
  assert.equal(parseRange('items=0-3', 10).kind, RangeKind.Full);
  assert.equal(parseRange('bytes=-', 10).kind, RangeKind.Full);
});

test('HttpRange: partial forms', () => {
  assert.deepEqual(parseRange('bytes=0-3', 10), { kind: RangeKind.Partial, start: 0, endInclusive: 3 });
  assert.deepEqual(parseRange('bytes=5-', 10), { kind: RangeKind.Partial, start: 5, endInclusive: 9 });
  assert.deepEqual(parseRange('bytes=-3', 10), { kind: RangeKind.Partial, start: 7, endInclusive: 9 });
  assert.deepEqual(parseRange('bytes=-100', 10), { kind: RangeKind.Partial, start: 0, endInclusive: 9 });
  assert.deepEqual(parseRange('bytes=0-100', 10), { kind: RangeKind.Partial, start: 0, endInclusive: 9 });
  assert.deepEqual(parseRange('bytes=0-0', 1), { kind: RangeKind.Partial, start: 0, endInclusive: 0 });
});

test('HttpRange: unsatisfiable', () => {
  assert.equal(parseRange('bytes=10-', 10).kind, RangeKind.Unsatisfiable);
  assert.equal(parseRange('bytes=0-', 0).kind, RangeKind.Unsatisfiable);
  assert.equal(parseRange('bytes=5-2', 10).kind, RangeKind.Unsatisfiable);
});

// ---------------------------------------------------------------------------
// UTF-8 / SHA-256
// ---------------------------------------------------------------------------

test('UTF-8: encode/decode round trip, surrogates and replacement', () => {
  const s = '你好 PhoneBridge 😀 é';
  const bytes = encodeUtf8(s);
  assert.equal(decodeUtf8(bytes), s);
  assert.equal(containsNul(bytes), false);
  assert.equal(containsNul(new Uint8Array([0x61, 0x00])), true);
  // 非法 UTF-8：单独的 0xFF 与截断的三字节序列都替换为 U+FFFD
  assert.equal(decodeUtf8(new Uint8Array([0xFF])), '\uFFFD');
  assert.equal(decodeUtf8(new Uint8Array([0xE4, 0xBD])), '\uFFFD\uFFFD');
  // 与 Node 标准解码一致
  const weird = new Uint8Array([0x61, 0xC3, 0x28, 0xE2, 0x82, 0xAC, 0xF0, 0x9F, 0x98, 0x80, 0xED, 0xA0, 0x80]);
  assert.equal(decodeUtf8(weird), new TextDecoder('utf-8').decode(weird));
});

test('SHA-256 matches node:crypto for known vectors', () => {
  const vectors = ['', 'abc', 'android-c4564091dfcc', 'harmony-abcdef123456', 'x'.repeat(1000)];
  for (const v of vectors) {
    const mine = toHex(sha256(encodeUtf8(v)));
    const ref = createHash('sha256').update(v, 'utf8').digest('hex');
    assert.equal(mine, ref, 'sha256 mismatch for ' + v.length + ' chars');
  }
});

// ---------------------------------------------------------------------------
// DTO / discovery / BLE rendezvous
// ---------------------------------------------------------------------------

test('CastProtocol: bounded PBV1 framing and video parameter validation', () => {
  const payload = new Uint8Array([0, 0, 0, 1, 0x65, 9, 8]);
  const out = encodeCastFrame({ payload, flags: CAST_FLAG_KEY_FRAME, width: 720, height: 1280, ptsUs: 66666 }, 42);
  const view = new DataView(out.buffer);
  assert.deepEqual(Array.from(out.slice(0, 4)), [80, 66, 86, 49]);
  assert.equal(view.getUint16(4, false), 32);
  assert.equal(view.getUint16(6, false), CAST_FLAG_KEY_FRAME);
  assert.equal(view.getUint32(8, false), 720);
  assert.equal(view.getUint32(12, false), 1280);
  assert.equal(view.getBigInt64(16, false), 66666n);
  assert.equal(view.getUint32(24, false), 42);
  assert.equal(view.getUint32(28, false), payload.length);
  assert.deepEqual(out.slice(32), payload);
  const config = parseCastConfig(new Map([['maxWidth', '1080'], ['fps', '30'], ['bitrate', '4000000']]));
  assert.deepEqual(config, { maxWidth: 1080, fps: 30, bitrate: 4000000 });
  assert.throws(() => parseCastConfig(new Map([['fps', '60']])), (e: unknown) => e instanceof ProtocolError && e.code === 'bad_request');
});

test('entryJson shapes follow protocol and omit unknown fields', () => {
  const file = new FsNode('x', 'a.txt', false, 12, 111, 'text/plain');
  assert.equal(JSON.stringify(entryJson('/files/a.txt', 'a.txt', file)),
    '{"path":"/files/a.txt","name":"a.txt","kind":"file","size":12,"mtimeMs":111,"mime":"text/plain"}');
  const dir = new FsNode('x', 'Download', true, 0, null, '');
  assert.equal(JSON.stringify(entryJson('/download', 'download', dir)),
    '{"path":"/download","name":"download","kind":"dir","size":0}');
  const unknown = new FsNode('x', 'x.bin', false, -1, null, '');
  assert.equal(JSON.stringify(entryJson('/files/x.bin', 'x.bin', unknown)),
    '{"path":"/files/x.bin","name":"x.bin","kind":"file","size":0,"mime":"application/octet-stream"}');
});

test('infoJson carries protoVersion, roots and limits, never token', () => {
  const json = JSON.stringify(infoJson('0.3', 'harmony-abc', 'Pura 80', 'harmony',
    [rootInfoJson('files', 'Download'), rootInfoJson('camera', 'Camera')], 12345));
  assert.ok(json.includes('"protoVersion":"0.3"'));
  assert.equal(json,
    '{"protoVersion":"0.3","deviceId":"harmony-abc","deviceName":"Pura 80","platform":"harmony",' +
    '"capabilities":{"pairing":"ecdh-p256-sas-v1","recent":true,"thumbnail":true,"searchFilters":true,"index":true,"zip":true,"inbox":true,"audit":true,"writes":true,"screen":false,"control":false,"cast":false,"textEncodings":["utf-8","gbk","utf-16le","utf-16be"]},' +
    '"roots":[{"alias":"files","name":"Download","path":"/files","status":"ok","writable":false,"readMode":"allow","writeMode":"deny"},{"alias":"camera","name":"Camera","path":"/camera","status":"ok","writable":false,"readMode":"allow","writeMode":"deny"}],' +
    '"limits":{"maxTextReadBytes":262144,"maxTextFileBytes":1048576,"maxListLimit":1000,"maxSearchLimit":500,"maxRecentLimit":200,"maxWriteBytes":67108864,"maxZipFiles":20,"maxZipBytes":268435456},"timeMs":12345}');
  assert.ok(!json.includes('token'));
});

test('discovery reply and advert bytes match docs/protocol.md', () => {
  assert.equal(DISCOVERY_PROBE, 'PHONEBRIDGE_DISCOVER 1');
  assert.equal(discoveryReplyJson('harmony-1', 'LMR-AL00', 8787),
    '{"phonebridge":1,"deviceId":"harmony-1","deviceName":"LMR-AL00","platform":"harmony","port":8787}');

  const deviceId = 'android-c4564091dfcc';
  const payload = encodeAdvert(deviceId, 8787, '192.168.43.1', true);
  assert.equal(payload.length, 14);
  assert.deepEqual(Array.from(payload.slice(0, 10)), [0x50, 0x4C, 1, 3, 0x53, 0x22, 192, 168, 43, 1]);
  const digest = createHash('sha256').update(deviceId, 'utf8').digest();
  assert.deepEqual(Array.from(payload.slice(10, 14)), Array.from(digest.subarray(0, 4)));

  const noIp = encodeAdvert(deviceId, 9001, null, false);
  assert.deepEqual(Array.from(noIp.slice(0, 10)), [0x50, 0x4C, 1, 0, 0x29, 0x23, 0, 0, 0, 0]);
  const badIp = encodeAdvert(deviceId, 8787, '999.1.1.1', false);
  assert.equal(badIp[3], 0);
});

test('GATT info JSON carries no passphrase/token and matches Android shapes', () => {
  assert.equal(gattInfoJson(true, '192.168.49.1', 'DIRECT-x', 'PhoneBridge', 8787, 'LMR-AL00'),
    '{"v":1,"ready":true,"port":8787,"deviceName":"LMR-AL00","goIp":"192.168.49.1","ssid":"DIRECT-x","p2pDeviceName":"PhoneBridge"}');
  assert.equal(gattInfoJson(false, null, null, null, 8787, 'LMR-AL00'),
    '{"v":1,"ready":false,"port":8787,"deviceName":"LMR-AL00"}');
  assert.equal(gattInfoJson(true, '192.168.49.1', ' ', '', 8787, 'LMR-AL00'),
    '{"v":1,"ready":true,"port":8787,"deviceName":"LMR-AL00","goIp":"192.168.49.1"}');
});

// ---------------------------------------------------------------------------
// HTTP 请求头解析
// ---------------------------------------------------------------------------

test('parseRequestHead: method casing, query decoding, first duplicate wins, lowercase headers', () => {
  const req = parseRequestHead('get /v1/fs/list?path=%2Ffiles%2FSub%20Dir&limit=5&limit=9&q=a+b HTTP/1.1\r\n' +
    'Authorization: Bearer tok\r\nX-Test: 1\r\nX-Test: 2');
  assert.equal(req.method, 'GET');
  assert.equal(req.path, '/v1/fs/list');
  assert.equal(req.query.get('path'), '/files/Sub Dir');
  assert.equal(req.query.get('limit'), '5');
  assert.equal(req.query.get('q'), 'a b');
  assert.equal(req.headers.get('authorization'), 'Bearer tok');
  assert.equal(req.headers.get('x-test'), '2');
  expectProtocolError(() => parseRequestHead('GARBAGE'), 400, 'bad_request');
  expectProtocolError(() => parseRequestHead('GET /x?path=%E0%A4%A HTTP/1.1'), 400, 'bad_request');
});

// ---------------------------------------------------------------------------
// 路由与端点
// ---------------------------------------------------------------------------

test('auth: missing or wrong bearer token is 401; status JSON never leaks token', () => {
  const router = makeRouter();
  const noAuth = router.handle(parseRequestHead('GET /v1/info HTTP/1.1'));
  assert.equal(noAuth.status, 401);
  assert.equal(parseBody(noAuth.body).error.code, 'unauthorized');
  const wrong = get(router, '/v1/info', { authorization: 'Bearer nope' });
  assert.equal(wrong.status, 401);
  const info = get(router, '/v1/info');
  assert.equal(info.status, 200);
  assert.ok(!bodyText(info.body).includes(TOKEN));
  const parsed = parseBody(info.body);
  assert.equal(parsed.deviceId, 'harmony-test');
  assert.equal(parsed.platform, 'harmony');
  assert.equal(parsed.roots.length, 2);
  assert.equal(parsed.roots[0].path, '/files');
});

test('methods: write ops without approval queue are write_disabled/denied, other non-GET is 405', () => {
  const router = makeRouter();
  // makeRouter 的根默认 读取允许 / 写入禁止 → 403 write_denied
  const put = method(router, 'PUT', '/v1/fs/content?path=/files/readme.md');
  assert.equal(put.status, 403);
  assert.equal(parseBody(put.body).error.code, 'write_denied');
  const del = method(router, 'DELETE', '/v1/fs/content?path=/files/readme.md');
  assert.equal(del.status, 405);
  const post = method(router, 'POST', '/v1/info');
  assert.equal(post.status, 405);
  assert.equal(parseBody(post.body).error.code, 'method_not_allowed');
  const unknownGet = get(router, '/v2/nope');
  assert.equal(unknownGet.status, 404);
  assert.equal(parseBody(unknownGet.body).error.code, 'not_found');
  const unknownPost = method(router, 'POST', '/v2/nope');
  assert.equal(unknownPost.status, 405);
  const control = method(router, 'POST', '/v1/control');
  assert.equal(control.status, 403);
  assert.equal(parseBody(control.body).error.code, 'control_unsupported');
  assert.equal(parsedControlCapability(router), false);
  const unknownV1 = get(router, '/v1/nope');
  assert.equal(unknownV1.status, 404);
  assert.equal(parseBody(unknownV1.body).error.code, 'not_found');
});

test('list: root list, sorting, pagination and error paths', () => {
  const router = makeRouter();
  const root = parseBody(get(router, '/v1/fs/list?path=/').body);
  assert.equal(root.path, '/');
  assert.deepEqual(root.entries.map((e: any) => e.path), ['/files', '/camera']);
  assert.equal(root.entries[0].kind, 'dir');
  assert.equal(root.nextOffset, null);

  const files = parseBody(get(router, '/v1/fs/list?path=%2Ffiles').body);
  assert.deepEqual(files.entries.map((e: any) => e.name),
    ['alpha', 'Sub', 'big.txt', 'blob.bin', 'empty.txt', 'noext', 'notes.txt', 'nul.bin', 'readme.md']);
  assert.equal(files.entries[1].kind, 'dir');
  assert.equal(files.entries[1].size, 0);
  assert.equal(files.entries[2].size, 1048577);
  assert.equal(files.nextOffset, null);

  const page = parseBody(get(router, '/v1/fs/list?path=%2Ffiles&offset=1&limit=3').body);
  assert.deepEqual(page.entries.map((e: any) => e.name), ['Sub', 'big.txt', 'blob.bin']);
  assert.equal(page.nextOffset, 4);
  const tail = parseBody(get(router, '/v1/fs/list?path=%2Ffiles&offset=7&limit=100').body);
  assert.deepEqual(tail.entries.map((e: any) => e.name), ['nul.bin', 'readme.md']);
  assert.equal(tail.nextOffset, null);
  const beyond = parseBody(get(router, '/v1/fs/list?path=%2Ffiles&offset=99').body);
  assert.deepEqual(beyond.entries, []);

  const fileAsDir = get(router, '/v1/fs/list?path=%2Ffiles%2Freadme.md');
  assert.equal(fileAsDir.status, 400);
  assert.equal(parseBody(fileAsDir.body).error.code, 'not_a_directory');
  assert.equal(get(router, '/v1/fs/list?path=%2Fnope').status, 404);
  assert.equal(get(router, '/v1/fs/list?path=%2Ffiles%2Fmissing').status, 404);
  assert.equal(parseBody(get(router, '/v1/fs/list?path=%2Ffiles&limit=0').body).error.code, 'bad_request');
  assert.equal(parseBody(get(router, '/v1/fs/list?path=%2Ffiles&limit=1001').body).error.code, 'bad_request');
  assert.equal(parseBody(get(router, '/v1/fs/list?path=%2Ffiles&limit=abc').body).error.code, 'bad_request');
  assert.equal(parseBody(get(router, '/v1/fs/list').body).error.code, 'bad_request');
});

test('stat: root, root dir, nested file and 404', () => {
  const router = makeRouter();
  assert.deepEqual(parseBody(get(router, '/v1/fs/stat?path=/').body), { path: '/', name: '/', kind: 'dir', size: 0 });
  const rootDir = parseBody(get(router, '/v1/fs/stat?path=%2Ffiles').body);
  assert.equal(rootDir.path, '/files');
  assert.equal(rootDir.name, 'files');
  assert.equal(rootDir.kind, 'dir');
  const file = parseBody(get(router, '/v1/fs/stat?path=%2Ffiles%2Freadme.md').body);
  assert.equal(JSON.stringify(file),
    '{"path":"/files/readme.md","name":"readme.md","kind":"file","size":20,"mtimeMs":1765780000000,"mime":"text/markdown"}');
  assert.equal(get(router, '/v1/fs/stat?path=%2Ffiles%2Fzzz').status, 404);
  assert.equal(get(router, '/v1/fs/stat?path=%2Funknown%2Fx').status, 404);
});

test('search: name substring across roots, kind/root/limit filters', () => {
  const router = makeRouter();
  const all = parseBody(get(router, '/v1/fs/search?q=md').body);
  assert.deepEqual(all.matches.map((m: any) => m.path), ['/files/readme.md', '/files/Sub/inner.md']);
  assert.equal(all.truncated, false);
  assert.ok(all.visited > 0);

  const cameraHit = parseBody(get(router, '/v1/fs/search?q=IMG&root=%2Fcamera').body);
  assert.deepEqual(cameraHit.matches.map((m: any) => m.path), ['/camera/Camera/IMG_0001.jpg']);

  const onlyFiles = parseBody(get(router, '/v1/fs/search?q=md&kind=file&root=%2Ffiles').body);
  assert.deepEqual(onlyFiles.matches.map((m: any) => m.path), ['/files/readme.md', '/files/Sub/inner.md']);

  const dirs = parseBody(get(router, '/v1/fs/search?q=a&kind=dir').body);
  assert.ok(dirs.matches.every((m: any) => m.kind === 'dir'));
  assert.ok(dirs.matches.some((m: any) => m.path === '/files/alpha'));

  const limited = parseBody(get(router, '/v1/fs/search?q=txt&limit=2').body);
  assert.equal(limited.matches.length, 2);
  assert.equal(limited.truncated, true);

  assert.equal(parseBody(get(router, '/v1/fs/search').body).error.code, 'bad_request');
  assert.equal(parseBody(get(router, '/v1/fs/search?q=a&kind=weird').body).error.code, 'bad_request');
  const notDir = get(router, '/v1/fs/search?q=a&root=%2Ffiles%2Freadme.md');
  assert.equal(notDir.status, 400);
  assert.equal(parseBody(notDir.body).error.code, 'not_a_directory');
});

test('read_text: slicing, truncation, NUL rejection, size limits and errors', () => {
  const router = makeRouter();
  const full = parseBody(get(router, '/v1/fs/read_text?path=%2Ffiles%2Freadme.md').body);
  assert.deepEqual(full, { path: '/files/readme.md', encoding: 'utf-8', offset: 0, bytesRead: 20, totalSize: 20, truncated: false, text: 'hello # PhoneBridge!' });

  const part = parseBody(get(router, '/v1/fs/read_text?path=%2Ffiles%2Freadme.md&offset=6&limit=5').body);
  assert.equal(part.text, '# Pho');
  assert.equal(part.bytesRead, 5);
  assert.equal(part.truncated, true);

  const eof = parseBody(get(router, '/v1/fs/read_text?path=%2Ffiles%2Freadme.md&offset=20').body);
  assert.deepEqual(eof, { path: '/files/readme.md', encoding: 'utf-8', offset: 20, bytesRead: 0, totalSize: 20, truncated: false, text: '' });

  const empty = parseBody(get(router, '/v1/fs/read_text?path=%2Ffiles%2Fempty.txt').body);
  assert.equal(empty.bytesRead, 0);
  assert.equal(empty.totalSize, 0);

  const nul = get(router, '/v1/fs/read_text?path=%2Ffiles%2Fnul.bin');
  assert.equal(nul.status, 415);
  assert.equal(parseBody(nul.body).error.code, 'not_text');

  const tooBig = get(router, '/v1/fs/read_text?path=%2Ffiles%2Fbig.txt');
  assert.equal(tooBig.status, 413);
  assert.equal(parseBody(tooBig.body).error.code, 'too_large');

  const dir = get(router, '/v1/fs/read_text?path=%2Ffiles');
  assert.equal(dir.status, 400);
  assert.equal(parseBody(dir.body).error.code, 'not_a_file');
  const rootRead = get(router, '/v1/fs/read_text?path=/');
  assert.equal(parseBody(rootRead.body).error.code, 'not_a_file');
});

test('content: full, Range 206, suffix/open ranges, 416 and invalid header fallback', () => {
  const router = makeRouter();
  const full = get(router, '/v1/fs/content?path=%2Ffiles%2Fblob.bin');
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('Content-Length'), '10');
  assert.equal(full.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(full.headers.get('Content-Type'), 'application/octet-stream');
  assert.equal(full.stream?.offset, 0);
  assert.equal(full.stream?.length, 10);

  const r1 = get(router, '/v1/fs/content?path=%2Ffiles%2Fblob.bin', { Range: 'bytes=0-3' });
  assert.equal(r1.status, 206);
  assert.equal(r1.headers.get('Content-Range'), 'bytes 0-3/10');
  assert.equal(r1.headers.get('Content-Length'), '4');
  assert.equal(r1.stream?.offset, 0);
  assert.equal(r1.stream?.length, 4);

  const suffix = get(router, '/v1/fs/content?path=%2Ffiles%2Fblob.bin', { Range: 'bytes=-3' });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('Content-Range'), 'bytes 7-9/10');

  const open = get(router, '/v1/fs/content?path=%2Ffiles%2Fblob.bin', { Range: 'bytes=5-' });
  assert.equal(open.status, 206);
  assert.equal(open.headers.get('Content-Range'), 'bytes 5-9/10');

  const invalid = get(router, '/v1/fs/content?path=%2Ffiles%2Fblob.bin', { Range: 'bytes=abc' });
  assert.equal(invalid.status, 200);

  const unsat = get(router, '/v1/fs/content?path=%2Ffiles%2Fblob.bin', { Range: 'bytes=99-' });
  assert.equal(unsat.status, 416);
  assert.equal(unsat.headers.get('Content-Range'), 'bytes */10');
  assert.equal(parseBody(unsat.body).error.code, 'range_not_satisfiable');

  const empty = get(router, '/v1/fs/content?path=%2Ffiles%2Fempty.txt');
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('Content-Length'), '0');
  assert.equal(empty.stream?.length, 0);

  const dir = get(router, '/v1/fs/content?path=%2Ffiles');
  assert.equal(dir.status, 400);
  assert.equal(parseBody(dir.body).error.code, 'not_a_file');
});

test('jsonErrorResponse builds protocol-shaped errors with extra headers', () => {
  const headers = new Map<string, string>();
  headers.set('Content-Range', 'bytes */5');
  const resp = jsonErrorResponse(416, 'range_not_satisfiable', 'range not satisfiable for size 5', headers);
  assert.equal(resp.status, 416);
  assert.equal(resp.headers.get('Content-Range'), 'bytes */5');
  assert.equal(bodyText(resp.body), '{"error":{"code":"range_not_satisfiable","message":"range not satisfiable for size 5"}}');
});

// ---------------------------------------------------------------------------
// 首页模型 / 共享目录
// ---------------------------------------------------------------------------

test('HomeModel: stopped, running, failed phases and endpoint lines', () => {
  const roots = [new RootBadge('files', '共享文件夹', 1)];

  const stopped = buildHomeModel(new LinkStatus(), roots, []);
  assert.equal(stopped.phase, ServicePhase.Stopped);
  assert.equal(stopped.stateText, '未运行');
  assert.equal(stopped.chipText, '● 未运行');
  assert.equal(stopped.mainText, '启动服务');
  assert.equal(stopped.mainEnabled, true);
  assert.equal(stopped.endpointsText, '启动后在此显示');
  assert.equal(stopped.detail, '已添加 1 个可访问文件夹，点击下方按钮启动服务');

  const emptyRoots = buildHomeModel(new LinkStatus(), [], []);
  assert.equal(emptyRoots.mainEnabled, true);
  assert.equal(emptyRoots.detail, '未添加可访问文件夹，启动后仅开放收件箱');

  const running = new LinkStatus();
  running.running = true;
  running.port = 8787;
  running.keepAlive = true;
  running.p2pIp = '192.168.49.1';
  running.p2pNetwork = 'DIRECT-xy';
  const m = buildHomeModel(running, roots, [
    { iface: 'wlan0', ip: '192.168.1.101' },
    { iface: 'p2p-wlan0-0', ip: '192.168.49.1' }
  ]);
  assert.equal(m.phase, ServicePhase.Running);
  assert.equal(m.chipText, '● 运行中');
  assert.equal(m.mainText, '断开连接');
  assert.equal(m.showKeepAliveChip, true);
  assert.equal(m.detail, '端口 8787 · 1 个可访问文件夹 · 后台长时任务运行中，锁屏不掉线');
  assert.equal(m.endpointsText, 'http://192.168.1.101:8787\nhttp://192.168.49.1:8787   ← P2P 直连');
  assert.equal(m.endpointsActive, true);

  const failed = new LinkStatus();
  failed.error = 'HTTP 端口 8787 绑定失败';
  const fm = buildHomeModel(failed, roots, []);
  assert.equal(fm.phase, ServicePhase.Failed);
  assert.equal(fm.chipText, '● 启动失败');
  assert.equal(fm.detail, '启动失败：HTTP 端口 8787 绑定失败');

  const noEndpoints = buildHomeModel(running, roots, []);
  assert.ok(noEndpoints.endpointsText.startsWith('未发现可用的 IPv4 地址'));
  assert.equal(ComponentState.On, 2);
});


test('DeveloperModel: component roles, typed endpoints and failure states', () => {
  const status = new LinkStatus();
  status.running = true;
  status.port = 8787;
  status.keepAlive = true;
  status.lan = ComponentState.On;
  status.discovery = ComponentState.Degraded;
  status.ble = ComponentState.Off;
  status.p2p = P2pPhase.On;
  status.p2pIp = '192.168.49.1';
  const model = buildDeveloperModel(status, 2, [
    { iface: 'wlan0', ip: '192.168.1.8' },
    { iface: 'p2p-wlan0-0', ip: '192.168.49.1' }
  ]);
  assert.equal(model.serviceText, '运行中');
  assert.equal(model.serviceDetail, '端口 8787 · 2 个共享目录');
  assert.equal(model.keepAliveText, '后台保活已生效');
  assert.equal(model.components.length, 4);
  assert.equal(model.components[0].state, '正常');
  assert.equal(model.components[1].tone, DeveloperTone.Problem);
  assert.equal(model.components[2].role, '发现与配对');
  assert.equal(model.components[3].state, '已就绪 · 192.168.49.1');
  assert.equal(model.endpointsText,
    '局域网 · wlan0\nhttp://192.168.1.8:8787\nWi-Fi 直连 · p2p-wlan0-0\nhttp://192.168.49.1:8787');

  const failed = new LinkStatus();
  failed.error = '端口被占用';
  const stopped = buildDeveloperModel(failed, 0, []);
  assert.equal(stopped.serviceText, '启动失败');
  assert.equal(stopped.serviceDetail, '错误：端口被占用');
  assert.equal(stopped.endpointsText, '启动后在此显示');
});

test('DeveloperModel: diagnostics redact token and Bearer credentials', () => {
  const model = buildDeveloperModel(new LinkStatus(), 0, []);
  const token = 'secret-token';
  const text = buildDiagnostics(model, 'Harmony Phone', 'harmony-test', '0.3',
    'Authorization: Bearer abcdef\nmanual=' + token, '', token);
  assert.ok(text.includes('PhoneBridge 诊断信息'));
  assert.ok(text.includes('Bearer [已隐藏]'));
  assert.ok(text.includes('manual=[已隐藏]'));
  assert.ok(text.includes('（暂无事件）'));
  assert.equal(text.includes(token), false);
  assert.equal(text.includes('Bearer abcdef'), false);
});

test('FileNaming: sanitize, split extension and dedupe', () => {
  assert.equal(sanitizeFileName('a/b\\c\u0000.txt'), 'abc.txt');
  assert.equal(sanitizeFileName('  report.pdf  '), 'report.pdf');
  assert.equal(sanitizeFileName('.'), 'file');
  assert.equal(sanitizeFileName(''), 'file');
  assert.equal(sanitizeFileName('..'), 'file');
  assert.deepEqual(splitExtension('a.txt'), ['a', '.txt']);
  assert.deepEqual(splitExtension('photo'), ['photo', '']);
  assert.deepEqual(splitExtension('.hidden'), ['.hidden', '']);
  assert.deepEqual(splitExtension('report.tar.gz'), ['report.tar', '.gz']);
  assert.equal(dedupeFileName('a.txt', new Set()), 'a.txt');
  assert.equal(dedupeFileName('a.txt', new Set(['a.txt'])), 'a-2.txt');
  assert.equal(dedupeFileName('a.txt', new Set(['a.txt', 'a-2.txt'])), 'a-3.txt');
  assert.equal(dedupeFileName('photo', new Set(['photo'])), 'photo-2');
});

test('PairingKdf: HMAC, HKDF, SAS, base64 and hex match node:crypto', () => {  const key = randomBytes(40);
  const msg = encodeUtf8('hello pair');
  const mac = hmacSha256(new Uint8Array(key), msg);
  assert.deepEqual(mac, new Uint8Array(createHmac('sha256', key).update(msg).digest()));

  const shared = randomBytes(32);
  const salt = encodeUtf8('pair-abc');
  const info = encodeUtf8('phonebridge-token');
  const derived = hkdfSha256(new Uint8Array(shared), salt, info, 32);
  const expected = new Uint8Array(hkdfSync('sha256', shared, salt, info, 32) as ArrayBuffer);
  assert.deepEqual(derived, expected);

  const sas = sasCode(new Uint8Array(shared), 'pair-abc');
  assert.equal(sas.length, 6);
  // Same derivation as the Node/Android implementation used by mock-phone.
  const sasBytes = new Uint8Array(hkdfSync('sha256', shared, encodeUtf8('pair-abc'), encodeUtf8('phonebridge-sas'), 4) as ArrayBuffer);
  const sasView = new DataView(sasBytes.buffer, sasBytes.byteOffset, sasBytes.byteLength);
  const expectedSas = String(sasView.getUint32(0, false) % 1000000).padStart(6, '0');
  assert.equal(sas, expectedSas);
  assert.equal(formatSas(sas), sas.slice(0, 3) + ' ' + sas.slice(3));
  assert.equal(sha256HexText('abc'), createHash('sha256').update('abc').digest('hex'));

  for (const len of [0, 1, 2, 3, 7, 32, 65]) {
    const raw = randomBytes(len);
    const b64 = base64Encode(new Uint8Array(raw));
    assert.equal(b64, raw.toString('base64'));
    assert.deepEqual(base64Decode(b64), new Uint8Array(raw));
    assert.equal(base64UrlEncodeNoPad(new Uint8Array(raw)), raw.toString('base64url'));
  }
  assert.equal(hexEncode(new Uint8Array([0, 15, 255])), '000fff');
});

test('search filters, sort, recent endpoint and pairing routes', () => {
  const router = makeRouter();
  const jpg = parseBody(get(router, '/v1/fs/search?q=img&ext=image').body);
  assert.deepEqual(jpg.matches.map((m: any) => m.path), ['/camera/Camera/IMG_0001.jpg']);
  assert.equal(jpg.total, 1);
  const sized = parseBody(get(router, '/v1/fs/search?q=md&kind=file&minSize=15&maxSize=25').body);
  assert.deepEqual(sized.matches.map((m: any) => m.path), ['/files/readme.md']);
  const sorted = parseBody(get(router, '/v1/fs/search?q=txt&kind=file&sort=size&limit=1').body);
  assert.equal(sorted.matches[0].name, 'big.txt');
  assert.equal(sorted.truncated, true);
  assert.ok(sorted.total > 1);

  const recent = parseBody(get(router, '/v1/fs/recent?ext=image').body);
  assert.deepEqual(recent.matches.map((m: any) => m.path), ['/camera/Camera/IMG_0001.jpg']);
  const recentLimited = parseBody(get(router, '/v1/fs/recent?limit=1').body);
  assert.equal(recentLimited.matches.length, 1);
  assert.equal(recentLimited.total > 1, true);

  // Pairing routes bypass bearer auth and delegate to the handler
  const calls: string[] = [];
  const handler: PairingHandler = {
    handleRequest(body: string, ip: string): string {
      calls.push('req|' + body + '|' + ip);
      return '{"v":1,"pairId":"p1"}';
    },
    handleStatus(pairId: string, waitMs: number): string {
      calls.push('status|' + pairId + '|' + waitMs);
      return '{"status":"pending"}';
    }
  };
  const pairRouter = makeRouter(handler, (t: string): boolean => t === 'devtok');
  const post = parseRequestHead('POST /v1/pair/request HTTP/1.1\r\ncontent-length: 12\r\n\r\n');
  post.body = encodeUtf8('{"v":1,"x":1}');
  post.remoteIp = '192.168.1.9';
  const postRes = pairRouter.handle(post);
  assert.equal(postRes.status, 200);
  assert.equal(bodyText(postRes.body), '{"v":1,"pairId":"p1"}');
  assert.equal(calls[0], 'req|{"v":1,"x":1}|192.168.1.9');

  const st = pairRouter.handle(parseRequestHead('GET /v1/pair/status?pairId=p1&wait=25000 HTTP/1.1\r\n\r\n'));
  assert.equal(bodyText(st.body), '{"status":"pending"}');
  assert.equal(calls[1], 'status|p1|25000');
  const badWait = pairRouter.handle(parseRequestHead('GET /v1/pair/status?pairId=p1&wait=99999 HTTP/1.1\r\n\r\n'));
  assert.equal(badWait.status, 400);
  assert.equal(parseBody(badWait.body).error.code, 'bad_request');
  // Device token validator accepts paired device tokens while legacy token still works
  const okDev = parseRequestHead('GET /v1/info HTTP/1.1\r\nauthorization: Bearer devtok\r\n\r\n');
  assert.equal(pairRouter.handle(okDev).status, 200);
  const bad = parseRequestHead('GET /v1/info HTTP/1.1\r\nauthorization: Bearer nope\r\n\r\n');
  assert.equal(pairRouter.handle(bad).status, 401);
  const okLegacy = parseRequestHead('GET /v1/info HTTP/1.1\r\nauthorization: Bearer tok123\r\n\r\n');
  assert.equal(pairRouter.handle(okLegacy).status, 200);
});


// ---------------------------------------------------------------------------
// M2 / M3: encodings, index, zip, inbox, writes approval, audit
// ---------------------------------------------------------------------------

interface MemEntry {
  data: Uint8Array;
  dir: boolean;
  mtime: number;
}

class MemFs implements RootFs {
  files: Map<string, MemEntry> = new Map<string, MemEntry>();
  basePath: string;

  constructor(basePath: string) {
    this.basePath = basePath;
    this.files.set('', { data: new Uint8Array(0), dir: true, mtime: 1000 });
  }

  put(path: string, data: Uint8Array, mtime: number = 2000): void {
    const parts = path.split('/');
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur.length === 0 ? parts[i] : cur + '/' + parts[i];
      if (!this.files.has(cur)) {
        this.files.set(cur, { data: new Uint8Array(0), dir: true, mtime: 1000 });
      }
    }
    this.files.set(path, { data: data.slice(), dir: false, mtime: mtime });
  }

  private nodeOf(path: string): FsNode | null {
    const e = this.files.get(path);
    if (e === undefined) {
      return null;
    }
    const name = path.length === 0 ? 'root' : path.substring(path.lastIndexOf('/') + 1);
    const mime = e.dir ? 'inode/directory' : (name.endsWith('.jpg') ? 'image/jpeg' : 'text/plain');
    return new FsNode(this.basePath + (path.length === 0 ? '' : '/' + path), name, e.dir,
      e.dir ? 0 : e.data.length, e.mtime, mime);
  }

  private pathOf(node: FsNode): string {
    const prefix = this.basePath;
    if (node.locator === prefix) {
      return '';
    }
    return node.locator.startsWith(prefix + '/') ? node.locator.substring(prefix.length + 1) : node.locator;
  }

  rootNode(): FsNode {
    return this.nodeOf('') as FsNode;
  }

  children(dir: FsNode): FsNode[] {
    const base = this.pathOf(dir);
    if (!this.files.has(base) || !(this.files.get(base) as MemEntry).dir) {
      return [];
    }
    const out: FsNode[] = [];
    const prefix = base.length === 0 ? '' : base + '/';
    this.files.forEach((_v: MemEntry, k: string) => {
      if (k.length === 0 || !k.startsWith(prefix)) {
        return;
      }
      const rest = k.substring(prefix.length);
      if (rest.length > 0 && rest.indexOf('/') < 0) {
        const n = this.nodeOf(k);
        if (n !== null) {
          out.push(n);
        }
      }
    });
    return out;
  }

  resolve(relative: string[]): FsNode | null {
    return this.nodeOf(relative.join('/'));
  }

  readRange(node: FsNode, offset: number, maxBytes: number): Uint8Array {
    const e = this.files.get(this.pathOf(node));
    if (e === undefined || e.dir) {
      return new Uint8Array(0);
    }
    return e.data.slice(offset, Math.min(e.data.length, offset + Math.max(0, maxBytes)));
  }

  writeFile(relative: string[], data: Uint8Array, overwrite: boolean): FsNode {
    const key = relative.join('/');
    const parentKey = relative.slice(0, relative.length - 1).join('/');
    const parent = this.files.get(parentKey);
    if (parent === undefined) {
      throw new ProtocolError(404, 'not_found', 'parent missing');
    }
    if (!parent.dir) {
      throw new ProtocolError(400, 'not_a_directory', 'parent is not a directory');
    }
    const existing = this.files.get(key);
    if (existing !== undefined) {
      if (existing.dir) {
        throw new ProtocolError(400, 'not_a_file', 'target is a directory');
      }
      if (!overwrite) {
        throw new ProtocolError(409, 'already_exists', 'already exists');
      }
    }
    this.files.set(key, { data: data.slice(), dir: false, mtime: Date.now() });
    return this.nodeOf(key) as FsNode;
  }

  mkdir(relative: string[], parents: boolean): FsNode {
    const key = relative.join('/');
    if (this.files.has(key)) {
      throw new ProtocolError(409, 'already_exists', 'already exists');
    }
    const parentKey = relative.slice(0, relative.length - 1).join('/');
    if (!parents && !this.files.has(parentKey)) {
      throw new ProtocolError(404, 'not_found', 'parent missing');
    }
    this.put(key + '/.keep', new Uint8Array(0));
    this.files.delete(key + '/.keep');
    this.files.set(key, { data: new Uint8Array(0), dir: true, mtime: Date.now() });
    return this.nodeOf(key) as FsNode;
  }

  move(from: string[], to: string[], overwrite: boolean): FsNode {
    const fromKey = from.join('/');
    const toKey = to.join('/');
    const src = this.files.get(fromKey);
    if (src === undefined) {
      throw new ProtocolError(404, 'not_found', 'source missing');
    }
    const toParent = to.slice(0, to.length - 1).join('/');
    if (!this.files.has(toParent)) {
      throw new ProtocolError(404, 'not_found', 'destination parent missing');
    }
    if (this.files.has(toKey)) {
      if (!overwrite) {
        throw new ProtocolError(409, 'already_exists', 'destination exists');
      }
      const remove: string[] = [];
      this.files.forEach((_v: MemEntry, k: string) => {
        if (k === toKey || k.startsWith(toKey + '/')) {
          remove.push(k);
        }
      });
      for (const k of remove) {
        this.files.delete(k);
      }
    }
    const moved: [string, MemEntry][] = [];
    this.files.forEach((v: MemEntry, k: string) => {
      if (k === fromKey || k.startsWith(fromKey + '/')) {
        moved.push([k, v]);
      }
    });
    for (const [k, v] of moved) {
      this.files.delete(k);
    }
    for (const [k, v] of moved) {
      const nk = toKey + k.substring(fromKey.length);
      this.files.set(nk, v);
    }
    return this.nodeOf(toKey) as FsNode;
  }
}

function makeMemRouter(withWrites: boolean, writeMode?: PermissionMode): { router: ProtocolRouter; fs: MemFs; approval: WriteApprovalManager; audit: AuditLog; roots: ServedRoot[] } {
  const fs = new MemFs('/files');
  fs.put('lines.txt', encodeUtf8('line one\nline two\nline three\nline four\nline five\n'));
  fs.put('sub/a.txt', encodeUtf8('aaa'), 4000);
  fs.put('pic.jpg', new Uint8Array([1, 2, 3, 4, 5, 6]), 3000);
  const gbk = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3, 0x0a, 0xb5, 0xda, 0xb6, 0xfe, 0xd0, 0xd0, 0x0a]);
  fs.put('gbk.txt', gbk);
  const utf16 = new Uint8Array([0xff, 0xfe]);
  const textBytes = encodeUtf16Le('第一行\nsecond line\n第三行\n');
  const merged = new Uint8Array(utf16.length + textBytes.length);
  merged.set(utf16, 0);
  merged.set(textBytes, utf16.length);
  fs.put('utf16.txt', merged);

  const inbox = new MemFs('/inbox');
  inbox.put('shared.txt', encodeUtf8('shared!\n'));
  inbox.put('clip.jpg', new Uint8Array([9, 8, 7]));

  const audit = new AuditLog();
  const approval = new WriteApprovalManager(audit);
  const opts: RouterOptions = defaultRouterOptions();
  opts.indexEnabled = true;
  opts.audit = audit;
  opts.gbkDecoder = (b: Uint8Array): string => new TextDecoder('gbk').decode(b);
  if (withWrites) {
    opts.approval = approval;
  }
  const fileWriteMode: PermissionMode = writeMode !== undefined ? writeMode : (withWrites ? 'ask' : 'deny');
  const roots: ServedRoot[] = [
    new ServedRoot('files', 'Files', fs, 'allow', fileWriteMode),
    new ServedRoot('inbox', '收件箱', inbox, 'allow', 'deny')
  ];
  const router = new ProtocolRouter(roots, TOKEN, 'harmony-test', 'Test Phone', 'harmony', null, null, opts);
  return { router, fs, approval, audit, roots };
}

function encodeUtf16Le(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out[i * 2] = code & 0xff;
    out[i * 2 + 1] = (code >> 8) & 0xff;
  }
  return out;
}

function send(router: ProtocolRouter, m: string, target: string, body: Uint8Array | null = null,
  headers: Record<string, string> | null = null) {
  const h: Record<string, string> = { authorization: 'Bearer ' + TOKEN };
  if (headers !== null) {
    for (const k of Object.keys(headers)) {
      h[k] = headers[k];
    }
  }
  if (body !== null) {
    h['content-length'] = String(body.length);
  }
  let head = m + ' ' + target + ' HTTP/1.1\r\n';
  for (const k of Object.keys(h)) {
    head += k + ': ' + h[k] + '\r\n';
  }
  const req = parseRequestHead(head + '\r\n');
  req.body = body === null ? new Uint8Array(0) : body;
  req.remoteIp = '127.0.0.1';
  return router.handle(req);
}

test('M2 TextCodec: GBK / UTF-16 BOM and line ranges', () => {
  assert.equal(normalizeEncoding('utf8'), 'utf-8');
  expectProtocolError(() => normalizeEncoding('latin1'), 400, 'bad_request');
  const gbk = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3, 0x0a, 0xb5, 0xda, 0xb6, 0xfe, 0xd0, 0xd0, 0x0a]);
  const d = decodeText(gbk, 'gbk', (b: Uint8Array): string => new TextDecoder('gbk').decode(b));
  assert.equal(d.encoding, 'gbk');
  assert.equal(d.text, '你好\n第二行\n');
  const auto = decodeText(new Uint8Array([0xff, 0xfe, 0x2c, 0x7b]), 'auto');
  assert.equal(auto.encoding, 'utf-16le');
  assert.equal(auto.text, '第');
  const sel = selectLines('a\nb\nc\nd\n', parseLineSpec('2-3') as any);
  assert.equal(sel.text, 'b\nc');
  assert.equal(sel.totalLines, 4);
  assert.equal(selectLines('a\nb\nc\nd\n', parseLineSpec('3-') as any).text, 'c\nd');
  assert.equal(selectLines('a\nb\nc\nd\n', parseLineSpec('2') as any).text, 'b');
  assert.equal(selectLines('a\nb\nc\nd\n', parseLineSpec('9-') as any).text, '');
  expectProtocolError(() => parseLineSpec('x'), 400, 'bad_request');
});

test('M2 read_text endpoint: encodings + line ranges', () => {
  const { router } = makeMemRouter(true);
  const r1 = parseBody(get(router, '/v1/fs/read_text?path=/files/lines.txt&lines=2-3').body);
  assert.equal(r1.text, 'line two\nline three');
  assert.equal(r1.lineStart, 2);
  assert.equal(r1.lineEnd, 3);
  assert.equal(r1.totalLines, 5);
  assert.equal(r1.encoding, 'utf-8');
  const r2 = parseBody(get(router, '/v1/fs/read_text?path=/files/gbk.txt&encoding=gbk&lines=1-2').body);
  assert.equal(r2.encoding, 'gbk');
  assert.equal(r2.text, '你好\n第二行');
  const r3 = parseBody(get(router, '/v1/fs/read_text?path=/files/utf16.txt&lines=1-3').body);
  assert.equal(r3.encoding, 'utf-16le');
  assert.equal(r3.text, '第一行\nsecond line\n第三行');
  const bad = get(router, '/v1/fs/read_text?path=/files/lines.txt&lines=abc');
  assert.equal(bad.status, 400);
  assert.equal(parseBody(bad.body).error.code, 'bad_request');
});

test('M2 index: search/recent use index, rebuild + invalidation', () => {
  const { router, fs, approval } = makeMemRouter(true);
  let r = parseBody(get(router, '/v1/fs/search?q=lines').body);
  assert.equal(r.source, 'index');
  assert.deepEqual(r.matches.map((m: any) => m.path), ['/files/lines.txt']);
  r = parseBody(get(router, '/v1/fs/recent?limit=1').body);
  assert.equal(r.source, 'index');
  assert.equal(r.matches[0].path, '/files/sub/a.txt');
  const status = parseBody(get(router, '/v1/index/status').body);
  assert.equal(status.enabled, true);
  assert.equal(status.ready, true);
  assert.equal(status.entries, 8);
  const rebuilt = parseBody(send(router, 'POST', '/v1/index/rebuild', encodeUtf8('{}'),
    { 'content-type': 'application/json' }).body);
  assert.equal(rebuilt.ok, true);
  // 新建文件直接执行并令索引失效，不产生审批
  const put = send(router, 'PUT', '/v1/fs/content?path=/files/fresh.txt', encodeUtf8('fresh'));
  assert.equal(put.status, 200);
  assert.equal(parseBody(put.body).path, '/files/fresh.txt');
  assert.equal(approval.pendingSnapshot().length, 0);
  r = parseBody(get(router, '/v1/fs/search?q=fresh').body);
  assert.equal(r.source, 'index');
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].path, '/files/fresh.txt');
  void fs;
});

test('M2 zip: store zip structure and validation', () => {
  const { router } = makeMemRouter(true);
  const body = encodeUtf8(JSON.stringify({ paths: ['/files/lines.txt', '/files/sub/a.txt'] }));
  const res = send(router, 'POST', '/v1/fs/zip', body, { 'content-type': 'application/json' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'application/zip');
  const zip = res.body as Uint8Array;
  assert.equal(zip[0], 0x50);
  assert.equal(zip[1], 0x4b);
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50);
  const eocd = zip.length - 22;
  assert.equal(view.getUint32(eocd, true), 0x06054b50);
  assert.equal(view.getUint16(eocd + 10, true), 2);
  assert.equal(parseBody(send(router, 'POST', '/v1/fs/zip', encodeUtf8(JSON.stringify({ paths: [] }))).body).error.code, 'bad_request');
  assert.equal(send(router, 'POST', '/v1/fs/zip', encodeUtf8(JSON.stringify({ paths: ['/files/nope.txt'] }))).status, 404);
  assert.equal(crc32(encodeUtf8('123456789')), 0xcbf43926);
  // pure buildStoreZip sanity
  const built = buildStoreZip([new ZipSource('a/b.txt', encodeUtf8('hi'), 1000)]);
  assert.equal(built[0], 0x50);
});

test('M3 writes: approval queue, validation errors, trash, inbox clear, audit', () => {
  const { router, fs, approval, audit } = makeMemRouter(true);
  // 新建 PUT -> 200 直接写入，不产生审批
  let res = send(router, 'PUT', '/v1/fs/content?path=/files/new.txt', encodeUtf8('hello'));
  assert.equal(res.status, 200);
  assert.equal(parseBody(res.body).size, 5);
  assert.equal(parseBody(res.body).overwritten, false);
  assert.equal(approval.pendingSnapshot().length, 0);
  assert.equal(decodeUtf8(fs.readRange(fs.resolve(['new.txt']) as FsNode, 0, 100)), 'hello');
  let pending: any;
  let st: any;
  // conflict without overwrite
  res = send(router, 'PUT', '/v1/fs/content?path=/files/new.txt', encodeUtf8('x'));
  assert.equal(res.status, 409);
  assert.equal(parseBody(res.body).error.code, 'already_exists');
  // overwrite ok
  res = send(router, 'PUT', '/v1/fs/content?path=/files/new.txt&overwrite=1', encodeUtf8('hello2'));
  pending = parseBody(res.body);
  assert.equal(approval.approve(pending.approvalId), true);
  st = parseBody(get(router, '/v1/fs/approval?approvalId=' + pending.approvalId).body);
  assert.equal(st.result.overwritten, true);
  // 新建目录同样直接执行，支持共享根下的多级子目录
  res = send(router, 'POST', '/v1/fs/mkdir', encodeUtf8(JSON.stringify({ path: '/files/NewDir/Sub' })));
  assert.equal(res.status, 200);
  assert.equal(approval.pendingSnapshot().length, 0);
  assert.notEqual(fs.resolve(['NewDir', 'Sub']), null);
  const nested = send(router, 'PUT', '/v1/fs/content?path=/files/NewDir/Sub/deep.txt', encodeUtf8('deep'));
  assert.equal(nested.status, 200);
  assert.equal(parseBody(get(router, '/v1/fs/read_text?path=/files/NewDir/Sub/deep.txt').body).text, 'deep');
  // move cross root + rename + overwrite
  res = send(router, 'POST', '/v1/fs/move', encodeUtf8(JSON.stringify({ from: '/files/new.txt', to: '/inbox/new.txt' })));
  assert.equal(res.status, 400);
  assert.equal(parseBody(res.body).error.code, 'cross_root');
  res = send(router, 'POST', '/v1/fs/move', encodeUtf8(JSON.stringify({ from: '/files/new.txt', to: '/files/Renamed.txt' })));
  pending = parseBody(res.body);
  assert.equal(approval.approve(pending.approvalId), true);
  assert.equal(fs.resolve(['new.txt']), null);
  assert.notEqual(fs.resolve(['Renamed.txt']), null);
  // delete non-empty dir needs recursive
  res = send(router, 'POST', '/v1/fs/delete', encodeUtf8(JSON.stringify({ path: '/files/sub' })));
  assert.equal(res.status, 409);
  assert.equal(parseBody(res.body).error.code, 'not_empty');
  res = send(router, 'POST', '/v1/fs/delete', encodeUtf8(JSON.stringify({ path: '/files/sub', recursive: true })));
  pending = parseBody(res.body);
  assert.equal(approval.approve(pending.approvalId), true);
  st = parseBody(get(router, '/v1/fs/approval?approvalId=' + pending.approvalId).body);
  assert.ok(st.result.trashedTo.startsWith('/files/.phonebridge-trash/'));
  assert.equal(fs.resolve(['sub']), null);
  // trash hidden from list/search
  const listRes = parseBody(get(router, '/v1/fs/list?path=/files').body);
  assert.equal(listRes.entries.some((e: any) => e.name === '.phonebridge-trash'), false);
  assert.equal(get(router, '/v1/fs/stat?path=/files/.phonebridge-trash').status, 404);
  // cannot delete root
  res = send(router, 'POST', '/v1/fs/delete', encodeUtf8(JSON.stringify({ path: '/files' })));
  assert.equal(res.status, 400);
  assert.equal(parseBody(res.body).error.code, 'cannot_delete_root');
  // inbox ephemeral file + clear
  const inboxFs = (router as any).roots[1].fs as MemFs;
  inboxFs.put('extra.txt', encodeUtf8('extra'));
  res = send(router, 'POST', '/v1/inbox/clear', encodeUtf8('{}'), { 'content-type': 'application/json' });
  assert.equal(res.status, 202);
  pending = parseBody(res.body);
  assert.equal(pending.action, 'inbox.clear');
  assert.equal(approval.approve(pending.approvalId), true);
  st = parseBody(get(router, '/v1/fs/approval?approvalId=' + pending.approvalId).body);
  assert.equal(st.result.removed, 3);
  const inboxList = parseBody(get(router, '/v1/fs/list?path=/inbox').body);
  assert.deepEqual(inboxList.entries, []);
  // audit
  const auditBody = parseBody(get(router, '/v1/audit?limit=100').body);
  assert.equal(auditBody.total >= 6, true);
  const actions = auditBody.entries.map((e: any) => e.action);
  for (const need of ['write.put', 'write.mkdir', 'write.move', 'write.delete', 'inbox.clear']) {
    assert.ok(actions.includes(need), 'missing audit action ' + need + ' in ' + actions.join(','));
  }
  assert.equal(audit.snapshot().length, auditBody.total);
  const filtered = parseBody(get(router, '/v1/audit?action=write.put&limit=1').body);
  assert.equal(filtered.entries.length, 1);
  assert.equal(filtered.entries[0].action, 'write.put');
  // audit never contains tokens
  assert.equal(bodyText(get(router, '/v1/audit').body).includes(TOKEN), false);
});

test('M3 writes: deny → write_denied, ask without queue → write_disabled, inbox deny', () => {
  const { router } = makeMemRouter(false);
  const put = send(router, 'PUT', '/v1/fs/content?path=/files/x.txt', encodeUtf8('x'));
  assert.equal(put.status, 403);
  assert.equal(parseBody(put.body).error.code, 'write_denied');
  // 「询问」档新建不依赖审批队列；修改已有文件仍必须有审批通道
  const noQueue = makeMemRouter(false, 'ask');
  const putNoQueue = send(noQueue.router, 'PUT', '/v1/fs/content?path=/files/x.txt', encodeUtf8('x'));
  assert.equal(putNoQueue.status, 200);
  assert.equal(parseBody(putNoQueue.body).path, '/files/x.txt');
  const modifyNoQueue = send(noQueue.router, 'PUT', '/v1/fs/content?path=/files/lines.txt&overwrite=1', encodeUtf8('x'));
  assert.equal(modifyNoQueue.status, 403);
  assert.equal(parseBody(modifyNoQueue.body).error.code, 'write_disabled');
  const withWrites = makeMemRouter(true);
  const mkInbox = send(withWrites.router, 'POST', '/v1/fs/mkdir', encodeUtf8(JSON.stringify({ path: '/inbox/dir' })));
  assert.equal(mkInbox.status, 403);
  assert.equal(parseBody(mkInbox.body).error.code, 'write_denied');
});

test('permissions: read deny/ask/allow gate, lease reuse, cross-client isolation', () => {
  // 读取「禁止」
  const deny = makeMemRouter(true, 'deny');
  deny.roots[0].readMode = 'deny';
  const denied = get(deny.router, '/v1/fs/list?path=%2Ffiles');
  assert.equal(denied.status, 403);
  assert.equal(parseBody(denied.body).error.code, 'read_denied');
  const infoDeny = parseBody(get(deny.router, '/v1/info').body);
  assert.equal(infoDeny.roots[0].readMode, 'deny');
  assert.equal(infoDeny.roots[0].writeMode, 'deny');
  // 显式指定 root 的 search 被拒绝；全局 search 跳过它（仍覆盖 inbox）
  assert.equal(get(deny.router, '/v1/fs/search?q=a&root=%2Ffiles').status, 403);
  const globalMatches = parseBody(get(deny.router, '/v1/fs/search?q=a').body).matches;
  assert.ok(globalMatches.length > 0);
  assert.equal(globalMatches.every((m: any) => m.path.startsWith('/inbox/')), true);
  assert.deepEqual(parseBody(get(deny.router, '/v1/fs/list?path=%2F').body).entries.map((e: any) => e.path), ['/inbox']);

  // 读取「询问」：首次 202 → 手机允许 → 重试放行 → 租约期内不再弹窗
  const ask = makeMemRouter(true, 'deny');
  ask.roots[0].readMode = 'ask';
  const first = get(ask.router, '/v1/fs/list?path=%2Ffiles');
  assert.equal(first.status, 202);
  const pending = parseBody(first.body);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.action, 'read.list');
  assert.equal(ask.approval.pendingSnapshot().length, 1);
  assert.equal(ask.approval.pendingSnapshot()[0].isRead(), true);
  // 未审批前重试仍是 202（不会泄漏内容；每次请求各自入队一条待审批）
  const secondAsk = get(ask.router, '/v1/fs/list?path=%2Ffiles');
  assert.equal(secondAsk.status, 202);
  assert.equal(ask.approval.pendingSnapshot().length, 2);
  assert.equal(ask.approval.approve(pending.approvalId), true);
  assert.equal(ask.approval.deny(parseBody(secondAsk.body).approvalId), true);
  const approved = parseBody(get(ask.router, '/v1/fs/approval?approvalId=' + pending.approvalId).body);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.result.root, 'files');
  assert.ok(approved.result.expiresAtMs > Date.now());
  // 获批后重试放行
  const ok = get(ask.router, '/v1/fs/list?path=%2Ffiles');
  assert.equal(ok.status, 200);
  assert.ok(parseBody(ok.body).entries.length > 0);
  // 租约期内读文本/内容/stat 不再弹窗
  assert.equal(get(ask.router, '/v1/fs/stat?path=%2Ffiles%2Fsub%2Fa.txt').status, 200);
  assert.equal(get(ask.router, '/v1/fs/read_text?path=%2Ffiles%2Fsub%2Fa.txt').status, 200);
  assert.equal(get(ask.router, '/v1/fs/content?path=%2Ffiles%2Fsub%2Fa.txt').status, 200);
  assert.equal(get(ask.router, '/v1/fs/search?q=a&root=%2Ffiles').status, 200);
  assert.equal(ask.approval.pendingSnapshot().length, 0);
  // 根目录列表与 info 不需要审批
  assert.equal(get(ask.router, '/v1/fs/list?path=%2F').status, 200);
  assert.equal(get(ask.router, '/v1/info').status, 200);

  // 拒绝 → 审批状态 denied；其它电脑（不同 clientId）不受该电脑租约影响
  const ask2 = makeMemRouter(true, 'deny');
  ask2.roots[0].readMode = 'ask';
  const legacyReq = get(ask2.router, '/v1/fs/stat?path=%2Ffiles%2Fsub%2Fa.txt');
  assert.equal(legacyReq.status, 202);
  const appr = ask2.approval.approve(parseBody(legacyReq.body).approvalId);
  assert.equal(appr, true);
  const same = get(ask2.router, '/v1/fs/stat?path=%2Ffiles%2Fsub%2Fa.txt');
  assert.equal(same.status, 200);
  // 同一组根上再建一个带设备凭据解析的路由器，另一台电脑（clientId=c2）仍需要自己的审批
  const clientOpts: RouterOptions = defaultRouterOptions();
  clientOpts.approval = ask2.approval;
  clientOpts.clientResolver = (t: string) => (t === 'device-token' ? { clientId: 'c2', clientName: 'Other PC' } : null);
  const otherRouter = new ProtocolRouter(ask2.roots, TOKEN, 'd', 'P', 'harmony', null,
    (t: string): boolean => t === 'device-token', clientOpts);
  const other = send(otherRouter, 'GET', '/v1/fs/stat?path=%2Ffiles%2Fsub%2Fa.txt', null,
    { authorization: 'Bearer device-token' });
  assert.equal(other.status, 202);
  const otherPending = parseBody(other.body);
  assert.ok(otherPending.approvalId !== parseBody(legacyReq.body).approvalId);
  assert.equal(ask2.approval.deny(otherPending.approvalId), true);
  const st = parseBody(get(ask2.router, '/v1/fs/approval?approvalId=' + otherPending.approvalId).body);
  assert.equal(st.status, 'denied');
  // 被拒绝后该电脑重试仍然是 202
  const retryOther = send(otherRouter, 'GET', '/v1/fs/stat?path=%2Ffiles%2Fsub%2Fa.txt', null,
    { authorization: 'Bearer device-token' });
  assert.equal(retryOther.status, 202);
});

test('permissions: write allow runs all; ask only approves overwrite/move/delete', () => {
  const allow = makeMemRouter(true, 'allow');
  const put = send(allow.router, 'PUT', '/v1/fs/content?path=%2Ffiles%2Fnew.txt', encodeUtf8('hello'));
  assert.equal(put.status, 200);
  const created = parseBody(put.body);
  assert.equal(created.path, '/files/new.txt');
  assert.equal(created.size, 5);
  assert.equal(created.overwritten, false);
  assert.equal(allow.approval.pendingSnapshot().length, 0);
  const mk = send(allow.router, 'POST', '/v1/fs/mkdir', encodeUtf8(JSON.stringify({ path: '/files/dir1' })));
  assert.equal(mk.status, 200);
  const mv = send(allow.router, 'POST', '/v1/fs/move', encodeUtf8(JSON.stringify({ from: '/files/new.txt', to: '/files/dir1/new.txt' })));
  assert.equal(mv.status, 200);
  const del = send(allow.router, 'POST', '/v1/fs/delete', encodeUtf8(JSON.stringify({ path: '/files/dir1/new.txt' })));
  assert.equal(del.status, 200);
  assert.equal(parseBody(del.body).trashedTo.startsWith('/files/.phonebridge-trash/'), true);

  // 询问：新建直接执行；覆盖、移动/重命名、删除仍需逐次审批
  const ask = makeMemRouter(true, 'ask');
  const putAsk = send(ask.router, 'PUT', '/v1/fs/content?path=%2Ffiles%2Fsub%2Fy.txt', encodeUtf8('y'));
  assert.equal(putAsk.status, 200);
  assert.equal(ask.approval.pendingSnapshot().length, 0);
  const overwriteAsk = send(ask.router, 'PUT', '/v1/fs/content?path=%2Ffiles%2Fsub%2Fy.txt&overwrite=1', encodeUtf8('yy'));
  assert.equal(overwriteAsk.status, 202);
  assert.equal(ask.approval.approve(parseBody(overwriteAsk.body).approvalId), true);
  const moveAsk = send(ask.router, 'POST', '/v1/fs/move', encodeUtf8(JSON.stringify({ from: '/files/sub/y.txt', to: '/files/sub/z.txt' })));
  assert.equal(moveAsk.status, 202);
  assert.equal(ask.approval.approve(parseBody(moveAsk.body).approvalId), true);
  const deleteAsk = send(ask.router, 'POST', '/v1/fs/delete', encodeUtf8(JSON.stringify({ path: '/files/sub/z.txt' })));
  assert.equal(deleteAsk.status, 202);
  assert.equal(ask.approval.approve(parseBody(deleteAsk.body).approvalId), true);
  const info = parseBody(get(ask.router, '/v1/info').body);
  assert.equal(info.roots[0].writable, true);
  assert.equal(info.roots[0].readMode, 'allow');
  assert.equal(info.roots[0].writeMode, 'ask');
});

test('permissions: read ask gates zip per root and thumbnail/content streams', () => {
  const { router, approval } = makeMemRouter(true, 'deny');
  (router as unknown as { roots: ServedRoot[] }).roots[0].readMode = 'ask';
  const zipBody = encodeUtf8(JSON.stringify({ paths: ['/files/sub/a.txt', '/inbox/shared.txt'] }));
  const z1 = send(router, 'POST', '/v1/fs/zip', zipBody);
  assert.equal(z1.status, 202);
  const p1 = parseBody(z1.body);
  assert.equal(p1.action, 'read.zip');
  assert.equal(approval.approve(p1.approvalId), true);
  const z2 = send(router, 'POST', '/v1/fs/zip', zipBody);
  assert.equal(z2.status, 200);
  assert.equal(new TextDecoder().decode(z2.body.slice(0, 2)), 'PK');
});

test('thumbnail: injected decoder serves jpeg; undecodable -> 415; no decoder -> 404', async () => {
  const { router } = makeMemRouter(true, 'deny');
  const mk = (target: string) => {
    const req = parseRequestHead('GET ' + target + ' HTTP/1.1\r\nauthorization: Bearer ' + TOKEN + '\r\n\r\n');
    req.body = new Uint8Array(0);
    req.remoteIp = '127.0.0.1';
    return req;
  };
  const r404 = await router.handleAsync(mk('/v1/fs/thumbnail?path=/files/pic.jpg'));
  assert.equal(r404.status, 404);
  const opts = (router as unknown as { options: RouterOptions }).options;
  opts.makeThumbnail = async (bytes: Uint8Array, maxEdge: number) => {
    if (bytes.length === 6 && maxEdge === 1024) {
      return encodeUtf8('JPEG');
    }
    return null;
  };
  const ok = await router.handleAsync(mk('/v1/fs/thumbnail?path=/files/pic.jpg'));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Content-Type'), 'image/jpeg');
  assert.equal(new TextDecoder().decode(ok.body as Uint8Array), 'JPEG');
  const r415 = await router.handleAsync(mk('/v1/fs/thumbnail?path=/files/pic.jpg&maxEdge=512'));
  assert.equal(r415.status, 415);
  assert.equal(JSON.parse(new TextDecoder().decode(r415.body as Uint8Array)).error.code, 'not_image');
  const r404p = await router.handleAsync(mk('/v1/fs/thumbnail?path=/files/missing.jpg'));
  assert.equal(r404p.status, 404);
});

test('SharedRoots: permissions, alias allocation, folder names, JSON round trip', () => {
  assert.equal(permissionLabel('allow'), '允许');
  assert.equal(permissionLabel('ask'), '询问');
  assert.equal(permissionLabel('deny'), '禁止');
  assert.equal(permissionSummary('allow', 'ask'), '读取：允许 · 写入：询问');
  assert.equal(normalizePermissionMode('ask', 'allow'), 'ask');
  assert.equal(normalizePermissionMode('bogus', 'deny'), 'deny');
  assert.equal(normalizePermissionMode(undefined, 'allow'), 'allow');

  assert.equal(allocateAlias('Download', new Set<string>()), 'download');
  assert.equal(allocateAlias('我的 文档 (2026)', new Set<string>()), '2026');
  assert.equal(allocateAlias('我的文档', new Set<string>()), 'dir');
  assert.equal(allocateAlias('DCIM', new Set<string>(['dcim'])), 'dcim-2');
  assert.equal(allocateAlias('DCIM', new Set<string>(['dcim', 'dcim-2'])), 'dcim-3');
  assert.equal(allocateAlias('inbox', new Set<string>()), 'inbox-2');
  assert.equal(allocateAlias('A'.repeat(40) + ' tail', new Set<string>()).length <= 24, true);

  assert.equal(folderNameFromUri('file://docs/storage/Users/currentUser/Download/%E9%A1%B9%E7%9B%AE'), '项目');
  assert.equal(folderNameFromUri('file://docs/storage/Users/currentUser/Download/'), 'Download');
  assert.equal(folderNameFromUri('/data/storage/el2/base/files/shared'), 'shared');
  assert.equal(folderNameFromUri('file://docs/storage?x=1'), 'storage');
  assert.equal(folderNameFromUri(''), '文件夹');

  const entries = [
    new SharedRootEntry('file://docs/a/Download', 'Download', 'download', 'allow', 'ask'),
    new SharedRootEntry('file://docs/b/inbox', 'inbox', 'inbox', 'deny', 'deny')
  ];
  const json = serializeSharedRoots(entries);
  assert.equal(json.indexOf('itemCount'), -1);
  const parsed = parseSharedRoots(json);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].alias, 'download');
  assert.equal(parsed[0].readMode, 'allow');
  assert.equal(parsed[0].writeMode, 'ask');
  // 保留别名 inbox 会被重新分配；未知档位回退默认（读允许/写禁止）
  assert.equal(parsed[1].alias, 'inbox-2');
  assert.equal(parsed[1].readMode, 'deny');
  // 重复 URI 去重、坏数据跳过、损坏 JSON 返回空
  assert.equal(parseSharedRoots('[{"uri":"u1","name":"A","alias":"a","readMode":"weird"},{"uri":"u1"},{"name":"no-uri"},42]').length, 1);
  assert.equal(parseSharedRoots('[{"uri":"u1"}]')[0].readMode, 'allow');
  assert.equal(parseSharedRoots('[{"uri":"u1"}]')[0].writeMode, 'deny');
  assert.equal(parseSharedRoots('[{"uri":"u1"}]')[0].alias, 'u1');
  assert.equal(parseSharedRoots('[{"uri":"file:///我的文档"}]')[0].alias, 'dir');
  assert.equal(parseSharedRoots('[{"uri":"file:///我的文档"}]')[0].name, '我的文档');
  assert.deepEqual(parseSharedRoots('not json'), []);
  assert.deepEqual(parseSharedRoots(null), []);
  assert.deepEqual(parseSharedRoots('[]'), []);
});

test('M3 WriteApprovalManager: expiry + service stop denies pending', () => {
  const audit = new AuditLog();
  const mgr = new WriteApprovalManager(audit);
  let ran = 0;
  const reply = JSON.parse(mgr.submit('write.put', '/files/a.txt', '', 3, { clientId: 'c1', clientName: 'PC' }, () => {
    ran++;
    return '{"path":"/files/a.txt"}';
  }));
  assert.equal(reply.status, 'pending');
  assert.equal(mgr.pendingSnapshot().length, 1);
  assert.equal(mgr.approve(reply.approvalId), true);
  assert.equal(ran, 1);
  assert.equal(mgr.approve(reply.approvalId), false);
  const st = JSON.parse(mgr.handleStatus(reply.approvalId, 0));
  assert.equal(st.status, 'approved');
  // failed execution
  const bad = JSON.parse(mgr.submit('write.mkdir', '/files/x', '', 0, { clientId: 'c1', clientName: 'PC' }, () => {
    throw new ProtocolError(409, 'already_exists', 'exists');
  }));
  assert.equal(mgr.approve(bad.approvalId), true);
  const badSt = JSON.parse(mgr.handleStatus(bad.approvalId, 0));
  assert.equal(badSt.status, 'failed');
  assert.equal(badSt.error.code, 'already_exists');
  // pending denied on service stop
  const p = JSON.parse(mgr.submit('write.delete', '/files/y', '', 0, { clientId: 'c2', clientName: 'PC2' }, () => {
    return '{}';
  }));
  mgr.onServiceStopped();
  assert.equal(mgr.pendingSnapshot().length, 0);
  const pSt = JSON.parse(mgr.handleStatus(p.approvalId, 0));
  assert.equal(pSt.status, 'denied');
  // unknown id 404
  expectProtocolError(() => mgr.handleStatus('nope', 0), 404, 'not_found');
});

test('file security rules: ordered path matching, persistence and router enforcement', () => {
  const rules = [
    new FileSecurityRule('private', '/files/private', 'deny', 'ask', 'deny'),
    new FileSecurityRule('root', '/files', 'allow', 'allow', 'allow')
  ];
  assert.equal(normalizeSecurityPath('files/private/'), '/files/private');
  assert.equal(firstSecurityRule(rules, '/files/private/a.txt')?.id, 'private');
  assert.equal(firstSecurityRule(rules, '/files/public/a.txt')?.id, 'root');
  assert.equal(securityModeFor(rules, '/files/private/a.txt', 'write', 'allow'), 'ask');
  assert.equal(securityModeFor(rules, '/other/a.txt', 'write', 'allow'), 'allow');
  assert.equal(parseFileSecurityRules(serializeFileSecurityRules(rules)).length, 2);

  const env = makeMemRouter(true, 'allow');
  (env.router as any).options.securityRules = () => [
    new FileSecurityRule('ask-new', '/files/security-new.txt', 'allow', 'ask', 'allow'),
    new FileSecurityRule('deny-lines', '/files/lines.txt', 'deny', 'allow', 'allow')
  ];
  const denied = get(env.router, '/v1/fs/read_text?path=/files/lines.txt');
  assert.equal(denied.status, 403);
  assert.equal(parseBody(denied.body).error.code, 'read_denied');
  const ask = send(env.router, 'PUT', '/v1/fs/content?path=/files/security-new.txt', encodeUtf8('x'));
  assert.equal(ask.status, 202);
  assert.equal(env.approval.pendingSnapshot().length, 1);
});
