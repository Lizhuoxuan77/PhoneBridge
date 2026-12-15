import { fileIo as fs, fileUri } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { dedupeFileName, sanitizeFileName } from './FileNaming';

/** 共享文件夹里的一个文件（对应电脑端 /files/<name>） */
export interface SharedFile {
  name: string;
  size: number;
  mtimeMs: number;
}

export interface ImportOutcome {
  imported: number;
  failed: number;
  /** 每个文件的导入结果说明，用于日志与 toast 摘要 */
  messages: string[];
}

function errText(e: Object): string {
  const be = e as BusinessError;
  if (be !== null && be !== undefined && be.message !== undefined) {
    return be.message + (be.code !== undefined ? '（' + be.code + '）' : '');
  }
  return String(e);
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : dir + '/' + name;
}

/** 从 Picker 返回的文件 URI 推断原始文件名（解码后的最后一段路径） */
export function fileNameFromUri(uri: string): string {
  let raw = '';
  try {
    const p = new fileUri.FileUri(uri).path;
    const parts = p.split('/');
    raw = parts.length > 0 ? parts[parts.length - 1] : '';
  } catch (e) {
    const parts = uri.split('/');
    raw = parts.length > 0 ? parts[parts.length - 1] : '';
  }
  if (raw.length > 0) {
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded.length > 0) {
        return decoded;
      }
    } catch (e) {
      return raw;
    }
  }
  return 'imported-file';
}

/**
 * 应用沙箱内的共享文件夹（HarmonyOS 手机无法把任意公共目录长期授权给第三方应用，
 * 因此共享内容放在 <filesDir>/shared：机主通过系统文件选择器挑选文件，应用复制一份副本进来，
 * 副本永久可读、无需受限权限；电脑端看到的是 /files 下的这些文件）。
 */
export class SharedFolder {
  private dirPath: string;

  constructor(dirPath: string) {
    this.dirPath = dirPath;
  }

  path(): string {
    return this.dirPath;
  }

  /** 确保目录存在（不存在则递归创建） */
  ensureExists(): void {
    try {
      fs.mkdirSync(this.dirPath, true);
    } catch (e) {
      if (!fs.accessSync(this.dirPath)) {
        throw new Error('无法创建共享文件夹：' + errText(e as Object));
      }
    }
  }

  listFiles(): SharedFile[] {
    const out: SharedFile[] = [];
    let names: string[] = [];
    try {
      names = fs.listFileSync(this.dirPath);
    } catch (e) {
      return out;
    }
    for (const name of names) {
      try {
        const st = fs.lstatSync(joinPath(this.dirPath, name));
        if (st.isDirectory()) {
          continue;
        }
        out.push({ name: name, size: st.size, mtimeMs: Math.round(st.mtime * 1000) });
      } catch (e) {
        // 单个文件不可 stat 时跳过
      }
    }
    out.sort((a: SharedFile, b: SharedFile): number => {
      const la = a.name.toLowerCase();
      const lb = b.name.toLowerCase();
      if (la < lb) {
        return -1;
      }
      if (la > lb) {
        return 1;
      }
      return 0;
    });
    return out;
  }

  /** 已存在文件加上目录中的全部名字，用于同名去重 */
  private existingNames(): Set<string> {
    const used: Set<string> = new Set<string>();
    try {
      for (const n of fs.listFileSync(this.dirPath)) {
        used.add(n);
      }
    } catch (e) {
      // 目录不存在时按空处理
    }
    return used;
  }

  /**
   * 把 Picker 选中的文件复制到共享文件夹（只读源文件，不改动原件）。
   * 同名文件自动改名（name-2.ext），单文件失败不影响其余文件。
   */
  importUris(uris: string[], log: (msg: string) => void): ImportOutcome {
    const outcome: ImportOutcome = { imported: 0, failed: 0, messages: [] };
    this.ensureExists();
    const used = this.existingNames();
    for (const uri of uris) {
      const original = sanitizeFileName(fileNameFromUri(uri), 'imported-file');
      const finalName = dedupeFileName(original, used);
      const destPath = joinPath(this.dirPath, finalName);
      try {
        this.copyInto(uri, destPath);
        used.add(finalName);
        outcome.imported++;
        outcome.messages.push((finalName === original ? original : original + ' → ' + finalName) + ' 已导入');
        log('已导入文件：' + finalName);
      } catch (e) {
        outcome.failed++;
        outcome.messages.push(original + ' 导入失败：' + errText(e as Object));
        log('导入文件失败：' + original + '：' + errText(e as Object));
        try {
          if (fs.accessSync(destPath)) {
            fs.unlinkSync(destPath);
          }
        } catch (cleanupError) {
          // 清理半成品失败时忽略
        }
      }
    }
    return outcome;
  }

  private copyInto(srcUri: string, destPath: string): void {
    const src = fs.openSync(srcUri, fs.OpenMode.READ_ONLY);
    const srcFd: number = src.fd;
    let dst: fs.File | null = null;
    try {
      dst = fs.openSync(destPath, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      const dstFd: number = dst.fd;
      const buf = new ArrayBuffer(65536);
      while (true) {
        const n = fs.readSync(srcFd, buf);
        if (n <= 0) {
          break;
        }
        const view = new Uint8Array(buf, 0, n).slice();
        let written = 0;
        while (written < n) {
          const piece = view.slice(written);
          const w = fs.writeSync(dstFd, piece.buffer as ArrayBuffer);
          if (w <= 0) {
            throw new Error('写入共享文件夹失败');
          }
          written += w;
        }
      }
    } finally {
      try {
        fs.closeSync(src);
      } catch (e) {
        // ignore
      }
      if (dst !== null) {
        try {
          fs.closeSync(dst);
        } catch (e) {
          // ignore
        }
      }
    }
  }

  /** 从共享文件夹删除一个文件（只影响共享副本，不动机主原始文件） */
  remove(name: string): boolean {
    if (name.length === 0 || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
      return false;
    }
    const target = joinPath(this.dirPath, name);
    try {
      if (!fs.accessSync(target)) {
        return false;
      }
      fs.unlinkSync(target);
      return true;
    } catch (e) {
      return false;
    }
  }
}
