import { display } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { ScreenHandler, ScreenNodeJson, ScreenSnapshotJson, ScreenWindowJson } from '../protocol/ScreenTypes';
import { captureScreenJpeg, isScreenCaptureGranted } from './HarmonyScreenShot';

function errText(e: Object): string {
  const be = e as BusinessError;
  if (be !== null && be !== undefined && be.message !== undefined) {
    return be.message;
  }
  return String(e);
}

/**
 * 鸿蒙端的界面快照处理器（实现 ScreenHandler，供 ProtocolRouter /v1/screen 与 /v1/info 使用）：
 * 仅提供屏幕截图 —— screenshot.capture()（CUSTOM_SCREEN_CAPTURE，用户授权一次即长期生效）。
 *
 * 说明：鸿蒙商用版已对三方应用关闭无障碍节点树查询（AccessibilityExtensionAbility 自 API 12
 * 起废弃、新接口为系统接口，需 system_basic 权限），因此本端不再实现 UI 树；快照中的
 * accessibility.enabled 恒为 false，Android 端通过无障碍服务提供 UI 树。
 */
export class HarmonyScreenHandler implements ScreenHandler {
  private static instance: HarmonyScreenHandler | null = null;

  static get(): HarmonyScreenHandler {
    if (HarmonyScreenHandler.instance === null) {
      HarmonyScreenHandler.instance = new HarmonyScreenHandler();
    }
    return HarmonyScreenHandler.instance;
  }

  available(): boolean {
    return isScreenCaptureGranted();
  }

  async snapshot(includeImage: boolean, maxEdge: number, maxNodes: number): Promise<ScreenSnapshotJson> {
    const errors: string[] = [];
    let width = 0;
    let height = 0;
    let density = 0;
    try {
      const d = display.getDefaultDisplaySync();
      width = d.width;
      height = d.height;
      density = d.densityPixels;
    } catch (e) {
      errors.push('display_info_unavailable');
    }
    const snap: ScreenSnapshotJson = {
      capturedAtMs: Date.now(),
      platform: 'harmony',
      width: width,
      height: height,
      orientation: height >= width ? 'portrait' : 'landscape',
      windows: [] as ScreenWindowJson[],
      nodes: [] as ScreenNodeJson[],
      nodeCount: 0,
      nodesTruncated: false,
      accessibility: { enabled: false, windowsIncluded: false },
      screenshot: null
    };
    if (density > 0) {
      snap.density = density;
    }
    if (includeImage) {
      try {
        snap.screenshot = await captureScreenJpeg(maxEdge);
      } catch (e) {
        errors.push('screenshot_failed_' + errText(e as Object));
      }
    }
    if (errors.length > 0) {
      snap.errors = errors;
    }
    return snap;
  }
}
