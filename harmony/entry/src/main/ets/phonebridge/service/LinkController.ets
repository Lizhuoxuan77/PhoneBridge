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
import { PairedDeviceInfo, PairRequestInfo, PairingManager } from './PairingManager';
import { WriteApprovalInfo, WriteApprovalManager } from './WriteApprovalManager';
import { AuditEntry, AuditLog } from '../protocol/AuditLog';

const NOTIF_ID: number = 1001;
const PAIR_NOTIF_ID: number = 1003;
const WRITE_NOTIF_ID: number = 1004;
const TEMP_SHARE_MS: number = 3600000;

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
  private pairing: PairingManager | null = null;
  private writeApproval: WriteApprovalManager | null = null;
  private audit: AuditLog | null = null;
  private inboxFolder: SharedFolder | null = null;
  private tempTimer: number = -1;
  private writeNotifShown: boolean = false;
  private writeNotifKey: string = '';
  private initialized: boolean = false;
  private deviceId: string = '';
  private deviceName: string = 'HarmonyOS Phone';
  private uiForeground: boolean = true;
  private pairNotifShown: boolean = false;
  private lastPairNotifKey: string = '';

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

    const inboxDir = context.filesDir + '/inbox';
    const inbox = new SharedFolder(inboxDir);
    try {
      inbox.ensureExists();
    } catch (e) {
      this.log.log('收件箱初始化失败：' + errText(e as Object));
    }
    this.inboxFolder = inbox;

    const audit = new AuditLog();
    this.audit = audit;
    const writeApproval = new WriteApprovalManager(audit, (msg: string) => {
      this.log.log(msg);
    });
    writeApproval.setOnChanged(() => {
      this.onWriteChanged();
    });
    this.writeApproval = writeApproval;

    const pairing = new PairingManager(this.deviceId, this.deviceName, settings, (msg: string) => {
      this.log.log(msg);
    }, audit);
    pairing.setOnChanged(() => {
      this.onPairingChanged();
    });
    this.pairing = pairing;
    this.orchestrator = new LinkOrchestrator(settings, this.statusStore, (msg: string) => {
      this.log.log(msg);
    }, this.deviceId, this.deviceName, sharedDir, pairing, writeApproval, audit);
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

  // ---------------------------------------------------------------------
  // 配对（协议 v0.2）：待确认请求 / 已配对电脑 / 撤销
  // ---------------------------------------------------------------------

  getPendingPairing(): PairRequestInfo | null {
    const manager = this.pairing;
    if (manager === null) {
      return null;
    }
    const pending = manager.pendingSnapshot();
    return pending.length > 0 ? pending[0] : null;
  }

  getPairedDevices(): PairedDeviceInfo[] {
    return this.pairing !== null ? this.pairing.devices() : [];
  }

  approvePairing(pairId: string): boolean {
    const manager = this.pairing;
    if (manager === null) {
      return false;
    }
    return manager.approve(pairId);
  }

  denyPairing(pairId: string): boolean {
    const manager = this.pairing;
    if (manager === null) {
      return false;
    }
    return manager.deny(pairId);
  }

  revokePaired(clientId: string): void {
    this.pairing?.revoke(clientId);
    this.notifyUi();
  }

  /** 界面在前台时用应用内弹窗；在后台时发高优先级通知（带允许/拒绝按钮） */
  setUiForeground(visible: boolean): void {
    this.uiForeground = visible;
    if (visible) {
      this.cancelPairNotification().catch((e: Error) => {
        // ignore
      });
      this.cancelWriteNotification().catch((e: Error) => {
        // ignore
      });
    } else {
      this.refreshPairNotification().catch((e: Error) => {
        // ignore
      });
      this.refreshWriteNotification().catch((e: Error) => {
        // ignore
      });
    }
  }

  // ---------------------------------------------------------------------
  // 写入审批（M3）/ 审计 / 设置
  // ---------------------------------------------------------------------

  getPendingWrite(): WriteApprovalInfo | null {
    const mgr = this.writeApproval;
    if (mgr === null) {
      return null;
    }
    const pending = mgr.pendingSnapshot();
    return pending.length > 0 ? pending[0] : null;
  }

  approveWrite(approvalId: string): boolean {
    const mgr = this.writeApproval;
    return mgr === null ? false : mgr.approve(approvalId);
  }

  denyWrite(approvalId: string): boolean {
    const mgr = this.writeApproval;
    return mgr === null ? false : mgr.deny(approvalId);
  }

  getAuditEntries(): AuditEntry[] {
    return this.audit === null ? [] : this.audit.snapshot();
  }

  getWritesEnabled(): boolean {
    return this.settings !== null ? this.settings.writesEnabled() : false;
  }

  getIndexEnabled(): boolean {
    return this.settings !== null ? this.settings.indexEnabled() : true;
  }

  getTempShareUntilMs(): number {
    return this.settings !== null ? this.settings.tempShareUntilMs() : 0;
  }

  setWritesEnabled(enabled: boolean): void {
    const settings = this.settings;
    if (settings === null) {
      return;
    }
    settings.setWritesEnabled(enabled);
    this.log.log(enabled ? '已开启「允许电脑写入」：每次写入仍需手机确认' : '已关闭「允许电脑写入」');
    this.reloadIfRunning().catch((e: Error) => {
      // ignore
    });
    this.notifyUi();
  }

  setIndexEnabled(enabled: boolean): void {
    const settings = this.settings;
    if (settings === null) {
      return;
    }
    settings.setIndexEnabled(enabled);
    this.log.log(enabled ? '已开启搜索索引' : '已关闭搜索索引（搜索/最近文件改为限时遍历）');
    this.reloadIfRunning().catch((e: Error) => {
      // ignore
    });
    this.notifyUi();
  }

  toggleTempShare(): void {
    const settings = this.settings;
    if (settings === null) {
      return;
    }
    const now = Date.now();
    if (settings.tempShareUntilMs() > now) {
      settings.setTempShareUntilMs(0);
      this.clearTempTimer();
      this.log.log('已关闭临时共享');
      this.reloadIfRunning().catch((e: Error) => {
        // ignore
      });
      this.notifyUi();
      return;
    }
    settings.setTempShareUntilMs(now + TEMP_SHARE_MS);
    this.log.log('已开启临时共享：1 小时后自动停止服务');
    if (this.statusStore.snapshot().running) {
      this.reloadIfRunning().catch((e: Error) => {
        // ignore
      });
    } else {
      this.startService().catch((e: Error) => {
        // ignore
      });
    }
    this.notifyUi();
  }

  private clearTempTimer(): void {
    if (this.tempTimer >= 0) {
      clearTimeout(this.tempTimer);
      this.tempTimer = -1;
    }
  }

  private scheduleTempTimer(): void {
    this.clearTempTimer();
    const settings = this.settings;
    if (settings === null) {
      return;
    }
    const until = settings.tempShareUntilMs();
    if (until <= 0) {
      return;
    }
    const delay = until - Date.now();
    if (delay <= 0) {
      this.onTempShareExpired();
      return;
    }
    this.tempTimer = setTimeout(() => {
      this.tempTimer = -1;
      this.onTempShareExpired();
    }, delay);
  }

  private onTempShareExpired(): void {
    const settings = this.settings;
    if (settings === null || !this.statusStore.snapshot().running) {
      return;
    }
    settings.setTempShareUntilMs(0);
    this.log.log('临时共享已到期，自动停止服务');
    this.stopService().catch((e: Error) => {
      // ignore
    });
  }

  // ---------------------------------------------------------------------
  // 写入确认通知（后台路径）
  // ---------------------------------------------------------------------

  private onWriteChanged(): void {
    this.notifyUi();
    this.refreshWriteNotification().catch((e: Error) => {
      // ignore
    });
  }

  private async refreshWriteNotification(): Promise<void> {
    const pending = this.getPendingWrite();
    if (pending === null || this.uiForeground) {
      await this.cancelWriteNotification();
      return;
    }
    const key = pending.approvalId;
    if (this.writeNotifShown && this.writeNotifKey === key) {
      return;
    }
    const ctx = this.context;
    if (ctx === null) {
      return;
    }
    try {
      const openAgent = await this.buildActionWantAgent(1001, null, '', '');
      const denyAgent = await this.buildActionWantAgent(3001, 'write_deny', '', pending.approvalId);
      const approveAgent = await this.buildActionWantAgent(3002, 'write_approve', '', pending.approvalId);
      const request: notificationManager.NotificationRequest = {
        id: WRITE_NOTIF_ID,
        notificationSlotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
        content: {
          notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: {
            title: pending.title(),
            text: pending.clientName + ' · ' + pending.summary(),
            additionalText: '点「允许」后才会执行；拒绝或 60 秒未处理不会改动文件'
          }
        },
        wantAgent: openAgent,
        actionButtons: [
          { title: '拒绝', wantAgent: denyAgent },
          { title: '允许', wantAgent: approveAgent }
        ],
        tapDismissed: true
      };
      await notificationManager.publish(request);
      this.writeNotifShown = true;
      this.writeNotifKey = key;
    } catch (e) {
      this.log.log('写入确认通知发布失败：' + errText(e as Object));
    }
  }

  private async cancelWriteNotification(): Promise<void> {
    if (!this.writeNotifShown) {
      return;
    }
    this.writeNotifShown = false;
    this.writeNotifKey = '';
    try {
      await notificationManager.cancel(WRITE_NOTIF_ID);
    } catch (e) {
      // ignore
    }
  }

  private onPairingChanged(): void {
    this.notifyUi();
    this.refreshPairNotification().catch((e: Error) => {
      // ignore
    });
  }

  private async refreshPairNotification(): Promise<void> {
    const pending = this.getPendingPairing();
    if (pending === null || this.uiForeground) {
      await this.cancelPairNotification();
      return;
    }
    const key = pending.pairId + '|' + pending.sasCode;
    if (this.pairNotifShown && this.lastPairNotifKey === key) {
      return;
    }
    const ctx = this.context;
    if (ctx === null) {
      return;
    }
    try {
      const openAgent = await this.buildActionWantAgent(1001, null, '');
      const denyAgent = await this.buildActionWantAgent(2001, 'pair_deny', pending.pairId);
      const approveAgent = await this.buildActionWantAgent(2002, 'pair_approve', pending.pairId);
      const request: notificationManager.NotificationRequest = {
        id: PAIR_NOTIF_ID,
        notificationSlotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
        content: {
          notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: {
            title: '允许 ' + pending.clientName + ' 访问？',
            text: '核对码 ' + pending.displayCode() + ' · ' + pending.clientPlatform + ' · 点击查看',
            additionalText: '在电脑上核对相同数字后点「允许」'
          }
        },
        wantAgent: openAgent,
        actionButtons: [
          { title: '拒绝', wantAgent: denyAgent },
          { title: '允许', wantAgent: approveAgent }
        ],
        tapDismissed: true
      };
      await notificationManager.publish(request);
      this.pairNotifShown = true;
      this.lastPairNotifKey = key;
    } catch (e) {
      this.log.log('配对通知发布失败：' + errText(e as Object));
    }
  }

  private async cancelPairNotification(): Promise<void> {
    if (!this.pairNotifShown) {
      return;
    }
    this.pairNotifShown = false;
    this.lastPairNotifKey = '';
    try {
      await notificationManager.cancel(PAIR_NOTIF_ID);
    } catch (e) {
      // 通知不存在时忽略
    }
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
    const inbox = this.getInboxFiles();
    const badges: RootBadge[] = [new RootBadge('files', '共享文件夹', files.length)];
    badges.push(new RootBadge('inbox', '收件箱', inbox.length));
    return badges;
  }

  getInboxFiles(): SharedFile[] {
    return this.inboxFolder !== null ? this.inboxFolder.listFiles() : [];
  }

  /** 接收其他 App 分享到 PhoneBridge 的文件：复制到应用私有收件箱（/inbox） */
  importInboxUris(uris: string[]): string {
    const folder = this.inboxFolder;
    if (folder === null) {
      return '应用尚未就绪';
    }
    if (uris.length === 0) {
      return '未收到文件';
    }
    const outcome: ImportOutcome = folder.importUris(uris, (msg: string) => {
      this.log.log('[收件箱] ' + msg);
    });
    if (outcome.imported > 0) {
      this.auditLog('inbox.receive', outcome.imported + ' 项');
      this.notifyUi();
    }
    if (outcome.imported === 0) {
      return '分享失败：' + outcome.messages[0];
    }
    return '已加入收件箱 ' + outcome.imported + ' 项';
  }

  private auditLog(action: string, detail: string): void {
    if (this.audit !== null) {
      this.audit.log(action, 'system', '本机分享', '/inbox', '', true, detail);
    }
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
        this.scheduleTempTimer();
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
    const pairing = this.pairing;
    if (pairing !== null) {
      pairing.onServiceStopped();
    }
    await this.cancelPairNotification();
    await this.cancelWriteNotification();
    await this.releaseKeepAlive();
    await this.cancelNotification();
    this.clearTempTimer();
    if (this.settings !== null) {
      this.settings.setTempShareUntilMs(0);
    }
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
    return await this.buildActionWantAgent(requestCode, stopAction ? 'stop' : null, '');
  }

  /** 拉起本 Ability 并携带 pbAction（可选 pairId）；通知按钮/点击都走这里 */
  private async buildActionWantAgent(requestCode: number, pbAction: string | null,
    pairId: string, approvalId?: string): Promise<WantAgent> {
    const ctx = this.context;
    if (ctx === null) {
      throw new Error('context not ready');
    }
    const want: Want = {
      bundleName: ctx.abilityInfo.bundleName,
      abilityName: ctx.abilityInfo.name
    };
    if (pbAction !== null) {
      const params: Record<string, Object> = {};
      params['pbAction'] = pbAction;
      if (pairId.length > 0) {
        params['pairId'] = pairId;
      }
      if (approvalId !== undefined && approvalId.length > 0) {
        params['approvalId'] = approvalId;
      }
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
    const wantAction = want.action ?? '';
    if (wantAction === 'ohos.want.action.sendData' || wantAction === 'ohos.want.action.sendMultipleData') {
      const uris: string[] = [];
      if (typeof want.uri === 'string' && want.uri.length > 0) {
        uris.push(want.uri);
      }
      const wsp = want.parameters;
      if (wsp !== undefined && wsp !== null) {
        const keys: string[] = ['ability.params.stream', 'uris'];
        for (const key of keys) {
          const v = wsp[key];
          if (typeof v === 'string' && v.length > 0) {
            uris.push(v);
          } else if (Array.isArray(v)) {
            const arr = v as Object[];
            for (const item of arr) {
              if (typeof item === 'string' && item.length > 0) {
                uris.push(item);
              }
            }
          }
        }
      }
      if (uris.length > 0) {
        const msg = this.importInboxUris(uris);
        this.log.log(msg);
        this.notifyUi();
      }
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
      return;
    }
    const approvalId = params['approvalId'];
    if (typeof approvalId === 'string' && approvalId.length > 0) {
      if (action === 'write_approve') {
        this.approveWrite(approvalId);
      } else if (action === 'write_deny') {
        this.denyWrite(approvalId);
      }
      return;
    }
    const pairId = params['pairId'];
    if (typeof pairId !== 'string' || pairId.length === 0) {
      return;
    }
    if (action === 'pair_approve') {
      this.approvePairing(pairId);
    } else if (action === 'pair_deny') {
      this.denyPairing(pairId);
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

  async reloadIfRunning(): Promise<void> {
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
