import { image } from '@kit.ImageKit';

const MAX_THUMB_BYTES: number = 300 * 1024;

/**
 * 把图片文件字节解码并压缩为 JPEG 缩略图（协议：`/v1/fs/thumbnail`，JPEG ≤ ~300KB）。
 * 返回 null 表示不是可解码图片（调用方转为 415 not_image）。
 */
export async function makeThumbnailJpeg(bytes: Uint8Array, maxEdge: number): Promise<Uint8Array | null> {
  let src: image.ImageSource | null = null;
  try {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    src = image.createImageSource(ab);
    const info = await src.getImageInfo();
    const w = info.size.width;
    const h = info.size.height;
    if (w <= 0 || h <= 0) {
      return null;
    }
    const factor = Math.min(1, maxEdge / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * factor));
    const th = Math.max(1, Math.round(h * factor));
    const pm = await src.createPixelMap({ desiredSize: { width: tw, height: th } });
    try {
      let cur = await pm.getImageInfo();
      const longest = Math.max(cur.size.width, cur.size.height);
      if (longest > maxEdge) {
        await pm.scale(maxEdge / longest, maxEdge / longest);
        cur = await pm.getImageInfo();
      }
      const packer = image.createImagePacker();
      try {
        let quality = 80;
        let buf = await packer.packToData(pm, { format: 'image/jpeg', quality: quality });
        let steps = 0;
        while (buf.byteLength > MAX_THUMB_BYTES &&
          Math.max(cur.size.width, cur.size.height) > 64 && steps < 4) {
          await pm.scale(0.75, 0.75);
          cur = await pm.getImageInfo();
          quality = Math.max(32, quality - 16);
          buf = await packer.packToData(pm, { format: 'image/jpeg', quality: quality });
          steps++;
        }
        return new Uint8Array(buf);
      } finally {
        packer.release().catch(() => {
          // ignore
        });
      }
    } finally {
      pm.release().catch(() => {
        // ignore
      });
    }
  } catch (e) {
    return null;
  } finally {
    if (src !== null) {
      src.release().catch(() => {
        // ignore
      });
    }
  }
}
