import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { LinkController } from '../phonebridge/service/LinkController';

const DOMAIN: number = 0x0000;
const TAG: string = 'PhoneBridge';

export default class EntryAbility extends UIAbility {
  private ready: Promise<void> = Promise.resolve();

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    const ctrl = LinkController.get();
    this.ready = ctrl.init(this.context).then(() => {
      // 通知栏「断开连接」按钮 / 点击通知会带 pbAction 参数拉起 Ability
      ctrl.handleWant(want);
    }).catch((e: Error) => {
      hilog.error(DOMAIN, TAG, 'init failed: %{public}s', e.message);
    });
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    LinkController.get().handleWant(want);
  }

  onForeground(): void {
    LinkController.get().setUiForeground(true);
  }

  onBackground(): void {
    LinkController.get().setUiForeground(false);
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    this.ready.then(() => {
      windowStage.loadContent('pages/Index', (err) => {
        if (err.code) {
          hilog.error(DOMAIN, TAG, 'Failed to load content: %{public}s', JSON.stringify(err));
        }
      });
    }).catch((e: Error) => {
      hilog.error(DOMAIN, TAG, 'load content failed: %{public}s', e.message);
    });
  }

  onDestroy(): void {
    // 长时任务与通知由系统管理：进程被回收时随之释放；界面销毁不主动停服务
    hilog.info(DOMAIN, TAG, 'EntryAbility onDestroy');
  }
}
