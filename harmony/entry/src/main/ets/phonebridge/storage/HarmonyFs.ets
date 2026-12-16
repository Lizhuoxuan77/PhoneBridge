import { fileIo as fs, fileUri } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { FsNode, RootFs } from '../protocol/Types';
import { ProtocolError } from '../protocol/ProtocolError';

const MIME_TABLE: Map<string, string> = new Map<string, string>([
  ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['png', 'image/png'], ['gif', 'image/gif'],
  ['webp', 'image/webp'], ['bmp', 'image/bmp'], ['heic', 'image/heic'], ['heif', 'image/heif'],
  ['svg', 'image/svg+xml'], ['ico', 'image/x-icon'],
  ['mp4', 'video/mp4'], ['m4v', 'video/mp4'], ['mov', 'video/quicktime'], ['mkv', 'video/x-matroska'],
  ['webm', 'video/webm'], ['3gp', 'video/3gpp'], ['avi', 'video/x-msvideo'],
  ['mp3', 'audio/mpeg'], ['m4a', 'audio/mp4'], ['wav', 'audio/wav'], ['flac', 'audio/flac'],
  ['ogg', 'audio/ogg'], ['aac', 'audio/aac'], ['amr', 'audio/amr'],
  ['txt', 'text/plain'], ['md', 'text/markdown'], ['markdown', 'text/markdown'], ['csv', 'text/csv'],
  ['log', 'text/plain'], ['json', 'application/json'], ['xml', 'application/xml'],
  ['html', 'text/html'], ['htm', 'text/html'], ['css', 'text/css'], ['js', 'text/javascript'],
  ['ts', 'text/typescript'], ['ets', 'text/plain'], ['py', 'text/x-python'], ['java', 'text/x-java'],
  ['kt', 'text/x-kotlin'], ['c', 'text/x-c'], ['h', 'text/x-c'], ['cpp', 'text/x-c++'],
  ['sh', 'text/x-shellscript'], ['yaml', 'application/yaml'], ['yml', 'application/yaml'],
  ['ini', 'text/plain'], ['conf', 'text/plain'],
  ['pdf', 'application/pdf'], ['zip', 'application/zip'], ['rar', 'application/vnd.rar'],
  ['7z', 'application/x-7z-compressed'], ['tar', 'application/x-tar'], ['gz', 'application/gzip'],
  ['doc', 'application/msword'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xls', 'application/vnd.ms-excel'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['ppt', 'application/vnd.ms-powerpoint'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['apk', 'application/vnd.android.package-archive'], ['hap', 'application/octet-stream'],
  ['epub', 'application/epub+zip'], ['ttf', 'font/ttf'], ['otf', 'font/otf'],
  ['woff', 'font/woff'], ['woff2', 'font/woff2']
]);

/** 按扩展名推断 MIME（HarmonyOS fileIo 的 Stat 不提供 MIME），未知按二进制流处理 */
export function guessMime(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) {
    return 'application/octet-stream';
  }
  const ext = name.substring(dot + 1).toLowerCase();
  const mime = MIME_TABLE.get(ext);
  return mime !== undefined ? mime : 'application/octet-stream';
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : dir + '/' + name;
}

function stripTrailingSlash(p: string): string {
  let out = p;
  while (out.length > 1 && out.endsWith('/')) {
    out = out.substring(0, out.length - 1);
  }
  return out;
}

function baseName(p: string): string {
  const clean = stripTrailingSlash(p);
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.substring(idx + 1) : clean;
}

/**
 * 只读 RootFs 实现（对应 Android 端 SafFs）：
 * 共享根对应一个目录路径（应用沙箱内的共享文件夹，或设备支持时的公共目录）。
 * 所有子路径都从根路径逐级拼接，resolve 永不越出根目录；不跟随符号链接。
 */
export class HarmonyRootFs implements RootFs {
  private rootPath: string;

  /** locator 可以是普通绝对路径，也可以是 file:// URI（自动转成路径） */
  constructor(locator: string) {
    let path = locator;
    if (locator.startsWith('file://')) {
      try {
        const fu = new fileUri.FileUri(locator);
        path = fu.path;
      } catch (e) {
        path = locator;
      }
    }
    this.rootPath = stripTrailingSlash(path);
  }

  rootNode(): FsNode {
    const st = fs.lstatSync(this.rootPath);
    const isDir = st.isDirectory();
    if (!isDir) {
      throw new Error('不是目录');
    }
    const mtimeMs = Math.round(st.mtime * 1000);
    return new FsNode(this.rootPath, baseName(this.rootPath), true, 0, mtimeMs, 'inode/directory');
  }

  children(dir: FsNode): FsNode[] {
    if (!dir.isDir) {
      return [];
    }
    const names = fs.listFileSync(dir.locator);
    const out: FsNode[] = [];
    for (const name of names) {
      const childPath = joinPath(dir.locator, name);
      try {
        const st = fs.lstatSync(childPath);
        const isDir = st.isDirectory();
        if (!isDir && !st.isFile()) {
          continue;
        }
        const mtimeMs = Math.round(st.mtime * 1000);
        out.push(new FsNode(childPath, name, isDir, isDir ? 0 : st.size, mtimeMs,
          isDir ? 'inode/directory' : guessMime(name)));
      } catch (e) {
        // 单个条目不可 stat（权限/已删除/链接断开）时跳过，不影响其余目录项
      }
    }
    return out;
  }

  resolve(relative: string[]): FsNode | null {
    let current = this.rootNode();
    for (const seg of relative) {
      if (!current.isDir) {
        return null;
      }
      let next: FsNode | null = null;
      for (const child of this.children(current)) {
        if (child.name === seg) {
          next = child;
          break;
        }
      }
      if (next === null) {
        return null;
      }
      current = next;
    }
    return current;
  }

  /** 从 offset 开始最多读取 maxBytes 字节（短读会继续补齐，直到 EOF 或达到上限） */
  readRange(node: FsNode, offset: number, maxBytes: number): Uint8Array {
    if (maxBytes <= 0) {
      return new Uint8Array(0);
    }
    const buf = new ArrayBuffer(maxBytes);
    const dst = new Uint8Array(buf);
    const file = fs.openSync(node.locator, fs.OpenMode.READ_ONLY);
    const fd: number = file.fd;
    let total = 0;
    try {
      // ReadOptions.offset 是相对当前文件指针的偏移；文件刚打开时指针为 0，只需首轮带 offset。
      const first = fs.readSync(fd, buf, { offset: offset, length: maxBytes });
      if (first > 0) {
        total = first;
      }
      while (total < maxBytes) {
        const rest = new ArrayBuffer(maxBytes - total);
        const n = fs.readSync(fd, rest);
        if (n <= 0) {
          break;
        }
        dst.set(new Uint8Array(rest, 0, n), total);
        total += n;
      }
    } finally {
      fs.closeSync(file);
    }
    return dst.slice(0, total);
  }

  // ---------------------------------------------------------------------
  // M3 writes (used for the app-private shared folder & inbox only)
  // ---------------------------------------------------------------------

  private pathFor(relative: string[]): string {
    let p = this.rootPath;
    for (const seg of relative) {
      if (seg.length === 0 || seg === '.' || seg === '..' || seg.indexOf('\\') >= 0 || seg.indexOf('/') >= 0) {
        throw new ProtocolError(400, 'invalid_path', 'illegal path segment: ' + seg);
      }
      p = joinPath(p, seg);
    }
    return p;
  }

  private makeNode(path: string, name: string, st: fs.Stat): FsNode {
    const isDir = st.isDirectory();
    return new FsNode(path, name, isDir, isDir ? 0 : st.size, Math.round(st.mtime * 1000),
      isDir ? 'inode/directory' : guessMime(name));
  }

  private exists(path: string): boolean {
    try {
      return fs.accessSync(path);
    } catch (e) {
      return false;
    }
  }

  writeFile(relative: string[], data: Uint8Array, overwrite: boolean): FsNode {
    if (relative.length === 0) {
      throw new ProtocolError(400, 'bad_request', 'cannot write to a shared root');
    }
    const parentRel = relative.slice(0, relative.length - 1);
    const parent = this.resolve(parentRel);
    if (parent === null) {
      throw new ProtocolError(404, 'not_found', 'parent directory not found: /' + relative.join('/'));
    }
    if (!parent.isDir) {
      throw new ProtocolError(400, 'not_a_directory', 'parent is not a directory: /' + relative.join('/'));
    }
    const name = relative[relative.length - 1];
    const target = this.pathFor(relative);
    if (this.exists(target)) {
      const st = fs.lstatSync(target);
      if (st.isDirectory()) {
        throw new ProtocolError(400, 'not_a_file', 'target is a directory: /' + relative.join('/'));
      }
      if (!overwrite) {
        throw new ProtocolError(409, 'already_exists', 'file already exists: /' + relative.join('/'));
      }
    }
    const file = fs.openSync(target, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
    try {
      if (data.length > 0) {
        const ab = new ArrayBuffer(data.length);
        new Uint8Array(ab).set(data);
        fs.writeSync(file.fd, ab);
      }
    } finally {
      fs.closeSync(file);
    }
    return this.makeNode(target, name, fs.statSync(target));
  }

  mkdir(relative: string[], parents: boolean): FsNode {
    if (relative.length === 0) {
      throw new ProtocolError(400, 'bad_request', 'cannot create a shared root');
    }
    const target = this.pathFor(relative);
    if (this.exists(target)) {
      throw new ProtocolError(409, 'already_exists', 'already exists: /' + relative.join('/'));
    }
    if (!parents) {
      const parentPath = this.pathFor(relative.slice(0, relative.length - 1));
      if (!this.exists(parentPath) || !fs.lstatSync(parentPath).isDirectory()) {
        throw new ProtocolError(404, 'not_found', 'parent directory not found: /' + relative.join('/'));
      }
    }
    fs.mkdirSync(target, parents);
    return this.makeNode(target, relative[relative.length - 1], fs.statSync(target));
  }

  move(from: string[], to: string[], overwrite: boolean): FsNode {
    if (from.length === 0 || to.length === 0) {
      throw new ProtocolError(400, 'bad_request', 'relative paths required');
    }
    const src = this.resolve(from);
    if (src === null) {
      throw new ProtocolError(404, 'not_found', 'path not found: /' + from.join('/'));
    }
    const srcPath = this.pathFor(from);
    const destPath = this.pathFor(to);
    const destParent = this.resolve(to.slice(0, to.length - 1));
    if (destParent === null) {
      throw new ProtocolError(404, 'not_found', 'destination parent not found: /' + to.join('/'));
    }
    if (!destParent.isDir) {
      throw new ProtocolError(400, 'not_a_directory', 'destination parent is not a directory');
    }
    if (this.exists(destPath)) {
      if (!overwrite) {
        throw new ProtocolError(409, 'already_exists', 'destination already exists: /' + to.join('/'));
      }
      if (srcPath === destPath) {
        throw new ProtocolError(400, 'bad_request', 'source and destination are the same');
      }
      if (src.isDir && destPath.startsWith(srcPath + '/')) {
        throw new ProtocolError(400, 'bad_request', 'cannot move a directory into itself');
      }
      const destSt = fs.lstatSync(destPath);
      if (destSt.isDirectory()) {
        fs.rmdirSync(destPath);
      } else {
        fs.unlinkSync(destPath);
      }
    }
    fs.renameSync(srcPath, destPath);
    return this.makeNode(destPath, to[to.length - 1], fs.statSync(destPath));
  }
}

/** 把平台异常转成可读文案 */
export function describeError(e: Object): string {
  const be = e as BusinessError;
  if (be !== null && be !== undefined && be.message !== undefined) {
    return be.message + (be.code !== undefined ? '（' + be.code + '）' : '');
  }
  return String(e);
}
