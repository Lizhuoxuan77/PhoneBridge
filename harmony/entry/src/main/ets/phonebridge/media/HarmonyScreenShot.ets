import { screenshot } from '@kit.ArkUI';
import { image } from '@kit.ImageKit';
import { util } from '@kit.ArkTS';
import { abilityAccessCtrl, bundleManager, common, Permissions } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { ScreenShotJson } from '../protocol/ScreenTypes';

const SCREENSHOT_MAX_BYTES: number = 300 * 1024;
const SCREENSHOT_PERMISSION: string = 'ohos.permission.CUSTOM_SCREEN_CAPTURE';

function errText(e: Object): string {
  const be = e as BusinessError;
  if (be !== null && be !== undefined && be.message !== undefined) {
    return be.message;
  }
  return String(e);
}

/** 是否已授予自定义截屏权限（normal 级 user_grant，API 14+） */
export function isScreenCaptureGranted(): boolean {
  try {
    const atManager = abilityAccessCtrl.createAtManager();
    const info = bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_APPLICATION);
    const tokenId = info.appInfo.accessTokenId;
    const status = atManager.checkAccessTokenSync(tokenId, SCREENSHOT_PERMISSION as Permissions);
    return status === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED;
  } catch (e) {
    return false;
  }
}

/** 弹出系统授权对话框申请截屏权限；返回是否已授予 */
export async function requestScreenCapture(ctx: common.UIAbilityContext): Promise<boolean> {
  if (isScreenCaptureGranted()) {
    return true;
  }
  try {
    const atManager = abilityAccessCtrl.createAtManager();
    const result = await atManager.requestPermissionsFromUser(ctx, [SCREENSHOT_PERMISSION as Permissions]);
    if (result.authResults.length === 0) {
      return isScreenCaptureGranted();
    }
    for (const r of result.authResults) {
      if (r !== 0) {
        return false;
      }
    }
    return true;
  } catch (e) {
    console.info('[PhoneBridgeScreen] request screenshot permission failed: ' + errText(e as Object));
    return isScreenCaptureGranted();
  }
}

/**
 * 截取全屏并压缩为 JPEG（协议 §6.16 screenshot 字段）：
 *  - screenshot.capture() 取全屏 PixelMap（需 CUSTOM_SCREEN_CAPTURE 权限）；
 *  - 等比缩到最长边 maxEdge，packer 压 JPEG，超过 ~300KB 时继续缩小/降质量。
 */
export async function captureScreenJpeg(maxEdge: number): Promise<ScreenShotJson> {
  if (!isScreenCaptureGranted()) {
    throw new Error('screenshot_permission_not_granted');
  }
  const pm = await screenshot.capture();
  try {
    let info = await pm.getImageInfo();
    const longest = Math.max(info.size.width, info.size.height);
    const factor = Math.min(1, maxEdge / longest);
    if (factor < 1) {
      await pm.scale(factor, factor);
      info = await pm.getImageInfo();
    }
    const packer = image.createImagePacker();
    try {
      let quality = 85;
      let buf = await packer.packToData(pm, { format: 'image/jpeg', quality: quality });
      let steps = 0;
      while (buf.byteLength > SCREENSHOT_MAX_BYTES &&
        Math.max(info.size.width, info.size.height) > 320 && steps < 4) {
        await pm.scale(0.75, 0.75);
        info = await pm.getImageInfo();
        quality = Math.max(45, quality - 15);
        buf = await packer.packToData(pm, { format: 'image/jpeg', quality: quality });
        steps++;
      }
      const data = new util.Base64Helper().encodeToStringSync(new Uint8Array(buf));
      const out: ScreenShotJson = {
        mime: 'image/jpeg',
        width: info.size.width,
        height: info.size.height,
        bytes: buf.byteLength,
        data: data
      };
      return out;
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
}
