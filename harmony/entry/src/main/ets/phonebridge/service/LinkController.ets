import { common, wantAgent, WantAgent, Want } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { notificationManager } from '@kit.NotificationKit';
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit';
import { AppSettings } from '../storage/AppSettings';
import { ImportOutcome, SharedFile, SharedFolder } from '../storage/SharedFolder';
import { LinkStatus, P2pPhase, RootBadge } from './LinkStatus';
import { LinkLog } from './LinkLog';
import { LinkOrchestrator } from './LinkOrchestrator';
import { StatusStore } from './StatusStore';

const NOTIF_ID: number = 1001;

function errText(e: Object): string {
  const be = e as BusinessError;
  if (be !== null && be !== undefined && be.message !== undefined) {
    return be.message + (be.code !== undefined ? '（' + be.code + '）' : '');
  }
  return String(e);
}

/**
 * 界面/Ability 与服务编排之间的桥（单例，进程内共享）：
 *  - 持有 AppSettings / StatusStore / LinkLog / LinkOrchestrator / SharedFolder；
 *  - 负责后台长时任务（startBackgroundRunning）与常驻通知（含「断开连接」按钮）；
 *  - 负责共享文件夹的文件导入与删除（只复制副本，不改动机主原始文件）。
 */
export class LinkController {
  private static instance: LinkController | null = null;

  static get(): LinkController {
    if (LinkController.instance === null) {
      LinkController.instance = new LinkController();
    }
    return LinkController.instance;
  }

  private context: common.UIAbilityContext | null = null;
  private settings: AppSettings | null = null;
  private sharedFolder: SharedFolder | null = null;
  private statusStore: StatusStore = new StatusStore();
  private log: LinkLog = new LinkLog();
  private orchestrator: LinkOrchestrator | null = null;
  private initialized: boolean = false;
  private deviceId: string = '';
  private deviceName: string = 'HarmonyOS Phone';

  private keepAliveActive: boolean = false;
  private notificationShown: boolean = false;
  private lastNotifText: string = '';
  private uiListener: (() => void) | null = null;
  private startingService: boolean = false;

  async init(context: common.UIAbilityContext): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.context = context;
    const settings = await AppSettings.open(context);
    this.settings = settings;
    this.deviceId = settings.deviceId();
    const market = deviceInfo.marketName;
    const model = deviceInfo.productModel;
    this.deviceName = market.length > 0 ? market : (model.length > 0 ? model : 'HarmonyOS Phone');
    // 确保令牌已生成
    settings.token();

    const sharedDir = context.filesDir + '/shared';
    const folder = new SharedFolder(sharedDir);
    try {
      folder.ensureExists();
    } catch (e) {
      this.log.log('共享文件夹初始化失败：' + errText(e as Object));
    }
    this.sharedFolder = folder;

    this.orchestrator = new LinkOrchestrator(settings, this.statusStore, (msg: string) => {
      this.log.log(msg);
    }, this.deviceId, this.deviceName, sharedDir);
    this.statusStore.addListener((status: LinkStatus) => {
      if (status.running) {
        this.syncNotification(status);
      }
      this.notifyUi();
    });
    this.initialized = true;
  }

  isReady(): boolean {
    return this.initialized;
  }

  getContext(): common.UIAbilityContext | null {
    return this.context;
  }

  getStatus(): LinkStatus {
    return this.statusStore.snapshot();
  }

  getToken(): string {
    return this.settings !== null ? this.settings.token() : '';
  }

  getP2pEnabled(): boolean {
    return this.settings !== null ? this.settings.p2pEnabled() : true;
  }

  getLogText(): string {
    return this.log.text();
  }

  getDeviceId(): string {
    return this.deviceId;
  }

  getDeviceName(): string {
    return this.deviceName;
  }

  getSharedDir(): string {
    return this.sharedFolder !== null ? this.sharedFolder.path() : '';
  }

  getSharedFiles(): SharedFile[] {
    return this.sharedFolder !== null ? this.sharedFolder.listFiles() : [];
  }

  /** 界面「共享目录」卡片展示用：当前会暴露给电脑的根徽标 */
  getRootBadges(): RootBadge[] {
    const files = this.getSharedFiles();
    return [new RootBadge('files', '共享文件夹', files.length)];
  }

  setUiListener(listener: (() => void) | null): void {
    this.uiListener = listener;
  }

  private notifyUi(): void {
    if (this.uiListener !== null) {
      this.uiListener();
    }
  }

  // ---------------------------------------------------------------------
  // 启动 / 停止
  // ---------------------------------------------------------------------

  async startService(): Promise<void> {
    const orch = this.orchestrator;
    if (orch === null || this.startingService) {
      return;
    }
    if (this.statusStore.snapshot().running) {
      return;
    }
    this.startingService = true;
    try {
      this.log.log('正在启动服务…');
      if (this.sharedFolder !== null) {
        try {
          this.sharedFolder.ensureExists();
        } catch (e) {
          this.log.log('共享文件夹不可用：' + errText(e as Object));
        }
      }
      const kept = await this.acquireKeepAlive();
      orch.setKeepAlive(kept);
      if (!kept) {
        this.log.log('后台长时任务未生效：应用在前台时仍可提供服务，退到后台可能被系统冻结');
      }
      await orch.start();
      const st = this.statusStore.snapshot();
      if (st.running) {
        await this.publishNotification(st);
      } else {
        await this.releaseKeepAlive();
        await this.cancelNotification();
      }
      this.notifyUi();
    } finally {
      this.startingService = false;
    }
  }

  async stopService(): Promise<void> {
    const orch = this.orchestrator;
    if (orch === null) {
      return;
    }
    orch.stop();
    await this.releaseKeepAlive();
    await this.cancelNotification();
    this.notifyUi();
  }

  private async acquireKeepAlive(): Promise<boolean> {
    if (this.keepAliveActive) {
      return true;
    }
    const ctx = this.context;
    if (ctx === null) {
      return false;
    }
    try {
      const agent = await this.buildWantAgent(1001, false);
      await backgroundTaskManager.startBackgroundRunning(ctx, backgroundTaskManager.BackgroundMode.DATA_TRANSFER, agent);
      this.keepAliveActive = true;
      this.log.log('后台长时任务已生效（dataTransfer），锁屏后服务继续运行');
      return true;
    } catch (e) {
      this.log.log('后台长时任务申请失败：' + errText(e as Object));
      this.keepAliveActive = false;
      return false;
    }
  }

  private async releaseKeepAlive(): Promise<void> {
    if (!this.keepAliveActive) {
      return;
    }
    this.keepAliveActive = false;
    if (this.orchestrator !== null) {
      this.orchestrator.setKeepAlive(false);
    }
    const ctx = this.context;
    if (ctx === null) {
      return;
    }
    try {
      await backgroundTaskManager.stopBackgroundRunning(ctx);
    } catch (e) {
      // 本来就没有长时任务时忽略
    }
  }

  // ---------------------------------------------------------------------
  // 通知与 WantAgent
  // ---------------------------------------------------------------------

  private async buildWantAgent(requestCode: number, stopAction: boolean): Promise<WantAgent> {
    const ctx = this.context;
    if (ctx === null) {
      throw new Error('context not ready');
    }
    const want: Want = {
      bundleName: ctx.abilityInfo.bundleName,
      abilityName: ctx.abilityInfo.name
    };
    if (stopAction) {
      const params: Record<string, Object> = {};
      params['pbAction'] = 'stop';
      want.parameters = params;
    }
    const info: wantAgent.WantAgentInfo = {
      wants: [want],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: requestCode,
      actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
    };
    return await wantAgent.getWantAgent(info);
  }

  private notificationText(status: LinkStatus): string {
    let text = '端口 ' + status.port + ' · ' + status.roots.length + ' 个目录';
    if (status.p2p === P2pPhase.On) {
      text += ' · P2P ' + status.p2pIp;
    } else {
      text += ' · 等待电脑连接';
    }
    return text;
  }

  private async publishNotification(status: LinkStatus): Promise<void> {
    const ctx = this.context;
    if (ctx === null) {
      return;
    }
    const text = this.notificationText(status);
    if (this.notificationShown && text === this.lastNotifText) {
      return;
    }
    try {
      const openAgent = await this.buildWantAgent(1001, false);
      const stopAgent = await this.buildWantAgent(1002, true);
      const request: notificationManager.NotificationRequest = {
        id: NOTIF_ID,
        notificationSlotType: notificationManager.SlotType.SERVICE_INFORMATION,
        content: {
          notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: {
            title: 'PhoneBridge 运行中',
            text: text,
            additionalText: '点按打开 PhoneBridge'
          }
        },
        wantAgent: openAgent,
        actionButtons: [
          {
            title: '断开连接',
            wantAgent: stopAgent
          }
        ],
        isOngoing: true,
        tapDismissed: false
      };
      await notificationManager.publish(request);
      this.notificationShown = true;
      this.lastNotifText = text;
    } catch (e) {
      this.log.log('通知发布失败（不影响服务）：' + errText(e as Object));
    }
  }

  private syncNotification(status: LinkStatus): void {
    if (!this.notificationShown) {
      return;
    }
    this.publishNotification(status).catch((e: Error) => {
      // publishNotification 内部已捕获
    });
  }

  private async cancelNotification(): Promise<void> {
    this.notificationShown = false;
    this.lastNotifText = '';
    try {
      await notificationManager.cancel(NOTIF_ID);
    } catch (e) {
      // 通知不存在时忽略
    }
  }

  /** 首次启动前请求通知权限（用户拒绝也能继续，只是看不到常驻通知） */
  async ensureNotificationEnabled(): Promise<void> {
    const ctx = this.context;
    if (ctx === null) {
      return;
    }
    try {
      const enabled = await notificationManager.isNotificationEnabled();
      if (!enabled) {
        await notificationManager.requestEnableNotification(ctx);
      }
    } catch (e) {
      // 用户拒绝或系统不支持时静默降级
    }
  }

  /** 通知里的「断开连接」按钮会在拉起 EntryAbility 时带上 pbAction=stop */
  handleWant(want: Want | undefined): void {
    if (want === undefined || want === null) {
      return;
    }
    const params = want.parameters;
    if (params === undefined || params === null) {
      return;
    }
    const action = params['pbAction'];
    if (action === 'stop') {
      this.stopService().catch((e: Error) => {
        console.error('PhoneBridge stop from want failed: ' + e.message);
      });
    }
  }

  // ---------------------------------------------------------------------
  // 共享文件管理
  // ---------------------------------------------------------------------

  /** 把系统文件选择器返回的文件 URI 复制到共享文件夹；返回给界面做 toast 的摘要 */
  importFiles(uris: string[]): string {
    const folder = this.sharedFolder;
    if (folder === null) {
      return '应用尚未就绪';
    }
    if (uris.length === 0) {
      return '未选择文件';
    }
    const outcome: ImportOutcome = folder.importUris(uris, (msg: string) => {
      this.log.log(msg);
    });
    this.log.log('导入完成：成功 ' + outcome.imported + ' 个，失败 ' + outcome.failed + ' 个');
    if (outcome.imported > 0) {
      this.reloadIfRunning().catch((e: Error) => {
        console.error('PhoneBridge reload failed: ' + e.message);
      });
    }
    this.notifyUi();
    if (outcome.failed === 0) {
      return '已导入 ' + outcome.imported + ' 个文件到共享文件夹';
    }
    if (outcome.imported === 0) {
      return '导入失败：' + outcome.messages[0];
    }
    return '已导入 ' + outcome.imported + ' 个，失败 ' + outcome.failed + ' 个';
  }

  /** 从共享文件夹删除一个副本；服务运行中会刷新共享根 */
  removeSharedFile(name: string): void {
    const folder = this.sharedFolder;
    if (folder === null) {
      return;
    }
    if (folder.remove(name)) {
      this.log.log('已从共享文件夹删除：' + name);
      this.reloadIfRunning().catch((e: Error) => {
        console.error('PhoneBridge reload failed: ' + e.message);
      });
    }
    this.notifyUi();
  }

  private async reloadIfRunning(): Promise<void> {
    const orch = this.orchestrator;
    if (orch === null || !this.statusStore.snapshot().running) {
      return;
    }
    this.log.log('共享内容已更新，刷新服务');
    await orch.start();
    const st = this.statusStore.snapshot();
    if (st.running) {
      await this.publishNotification(st);
    }
  }

  setP2pEnabled(enabled: boolean): void {
    const settings = this.settings;
    if (settings === null) {
      return;
    }
    settings.setP2pEnabled(enabled);
    this.notifyUi();
  }
}
