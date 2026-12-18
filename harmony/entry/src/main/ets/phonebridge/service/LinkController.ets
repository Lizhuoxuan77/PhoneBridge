import { common, wantAgent, WantAgent, Want } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { notificationManager } from '@kit.NotificationKit';
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit';
import { fileShare, picker } from '@kit.CoreFileKit';
import { AppSettings } from '../storage/AppSettings';
import { ImportOutcome, SharedFile, SharedFolder } from '../storage/SharedFolder';
import { HarmonyRootFs } from '../storage/HarmonyFs';
import {
  MAX_ROOTS,
  SharedRootEntry,
  allocateAlias,
  folderNameFromUri,
  parseSharedRoots,
  permissionLabel,
  serializeSharedRoots
} from '../storage/SharedRoots';
import { PermissionMode } from '../protocol/Types';
import { LinkStatus, P2pPhase, RootBadge } from './LinkStatus';
import { LinkLog } from './LinkLog';
import { LinkOrchestrator } from './LinkOrchestrator';
import { StatusStore } from './StatusStore';
import { PairedDeviceInfo, PairRequestInfo, PairingManager } from './PairingManager';
import { WriteApprovalInfo, WriteApprovalManager } from './WriteApprovalManager';
import { AuditEntry, AuditLog } from '../protocol/AuditLog';
import { VirtualPath } from '../protocol/VirtualPath';
import {
  FileSecurityAction,
  FileSecurityRule,
  SecurityBrowserEntry,
  normalizeSecurityPath,
  parseFileSecurityRules,
  serializeFileSecurityRules
} from '../protocol/FileSecurityRule';
import { isScreenCaptureGranted, requestScreenCapture } from '../media/HarmonyScreenShot';
import { HarmonyCastHandler } from '../media/HarmonyCastHandler';

const NOTIF_ID: number = 1001;
const PAIR_NOTIF_ID: number = 1003;
const WRITE_NOTIF_ID: number = 1004;
const TEMP_SHARE_MS: number = 3600000;

/** 文件夹持久授权申请的权限位：读 / 写 / 新建 / 删除 / 重命名（API 20+ 提供后三位） */
const FULL_OPERATION_MODE: number = fileShare.OperationMode.READ_MODE | fileShare.OperationMode.WRITE_MODE |
  fileShare.OperationMode.CREATE_MODE | fileShare.OperationMode.DELETE_MODE | fileShare.OperationMode.RENAME_MODE;
const READ_WRITE_OPERATION_MODE: number = fileShare.OperationMode.READ_MODE | fileShare.OperationMode.WRITE_MODE;

function errText(e: Object): string {
  const be = e as BusinessError;
  if (be !== null && be !== undefined && be.message !== undefined) {
    return be.message + (be.code !== undefined ? '（' + be.code + '）' : '');
  }
  return String(e);
}

/**
 * 界面/Ability 与服务编排之间的桥（单例，进程内共享）：
 *  - 持有 AppSettings / StatusStore / LinkLog / LinkOrchestrator / 收件箱；
 *  - 负责后台长时任务（startBackgroundRunning）与常驻通知（含「断开连接」按钮）；
 *  - 负责可访问文件夹的添加（系统文件夹选择器 + 持久授权）、移除与读写权限（允许/询问/禁止）修改。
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
    this.migrateLegacySharedFolder(sharedDir);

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

  getFileSecurityRules(): FileSecurityRule[] {
    return this.settings === null ? [] : parseFileSecurityRules(this.settings.fileSecurityRulesJson());
  }

  /** 仅在机主已授权的共享根内浏览，供安全规则选择文件/文件夹。 */
  browseSecurityPath(alias: string, path: string): SecurityBrowserEntry[] {
    const root = this.getSharedRoots().find((item: SharedRootEntry): boolean => item.alias === alias);
    if (root === undefined) {
      return [];
    }
    const segs = VirtualPath.parse(path, 'path');
    if (segs.length === 0 || segs[0] !== alias) {
      return [];
    }
    const relative = segs.slice(1);
    const fs = new HarmonyRootFs(root.uri);
    const node = relative.length === 0 ? fs.rootNode() : fs.resolve(relative);
    if (node === null || !node.isDir) {
      return [];
    }
    const out: SecurityBrowserEntry[] = [];
    for (const child of fs.children(node)) {
      if (child.name === '.phonebridge-trash') {
        continue;
      }
      out.push(new SecurityBrowserEntry(child.name, path.replace(/\/$/, '') + '/' + child.name, child.isDir));
    }
    out.sort((a: SecurityBrowserEntry, b: SecurityBrowserEntry): number => {
      if (a.isDir !== b.isDir) {
        return a.isDir ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
    return out;
  }

  private saveFileSecurityRules(rules: FileSecurityRule[]): FileSecurityRule[] {
    const saved = rules.slice(0, 100);
    this.settings?.setFileSecurityRulesJson(serializeFileSecurityRules(saved));
    this.notifyUi();
    return saved;
  }

  addFileSecurityRule(path: string): FileSecurityRule[] {
    const normalized = normalizeSecurityPath(path);
    const rules = this.getFileSecurityRules();
    const id = Date.now().toString(36) + '-' + Math.floor(Math.random() * 0x7fffffff).toString(36);
    rules.unshift(new FileSecurityRule(id, normalized));
    this.log.log('已添加文件安全规则：' + normalized);
    return this.saveFileSecurityRules(rules);
  }

  setFileSecurityMode(id: string, action: FileSecurityAction, mode: PermissionMode): FileSecurityRule[] {
    if (mode !== 'allow' && mode !== 'ask' && mode !== 'deny') {
      return this.getFileSecurityRules();
    }
    const rules = this.getFileSecurityRules();
    for (const rule of rules) {
      if (rule.id !== id) {
        continue;
      }
      if (action === 'read') {
        rule.read = mode;
      } else if (action === 'write') {
        rule.write = mode;
      } else {
        rule.delete = mode;
      }
      break;
    }
    return this.saveFileSecurityRules(rules);
  }

  removeFileSecurityRule(id: string): FileSecurityRule[] {
    return this.saveFileSecurityRules(this.getFileSecurityRules().filter((r: FileSecurityRule): boolean => r.id !== id));
  }

  moveFileSecurityRule(id: string, delta: number): FileSecurityRule[] {
    const rules = this.getFileSecurityRules();
    const from = rules.findIndex((r: FileSecurityRule): boolean => r.id === id);
    if (from < 0) {
      return rules;
    }
    const to = Math.max(0, Math.min(rules.length - 1, from + delta));
    if (from !== to) {
      const rule = rules.splice(from, 1)[0];
      rules.splice(to, 0, rule);
    }
    return this.saveFileSecurityRules(rules);
  }

  /** 截屏权限（CUSTOM_SCREEN_CAPTURE）是否已授予（供设置页显示状态） */
  isScreenCaptureGranted(): boolean {
    return isScreenCaptureGranted();
  }

  /** 弹出系统授权对话框申请截屏权限；返回是否已授予 */
  async requestScreenCapturePermission(): Promise<boolean> {
    const ctx = this.context;
    if (ctx === null) {
      return isScreenCaptureGranted();
    }
    const ok = await requestScreenCapture(ctx);
    this.log.log(ok ? '已授予截屏权限：电脑可查看当前界面截图' : '未授予截屏权限');
    return ok;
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

  getCastEnabled(): boolean {
    return this.settings !== null ? this.settings.castEnabled() : false;
  }

  setCastEnabled(enabled: boolean): void {
    this.settings?.setCastEnabled(enabled);
    if (!enabled) HarmonyCastHandler.get().closeActive();
  }

  getIndexEnabled(): boolean {
    return this.settings !== null ? this.settings.indexEnabled() : true;
  }

  getTempShareUntilMs(): number {
    return this.settings !== null ? this.settings.tempShareUntilMs() : 0;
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
            additionalText: pending.isRead() ? '点「允许」后 2 分钟内可读取该文件夹；拒绝或 60 秒未处理将无法访问'
              : '点「允许」后才会执行；拒绝或 60 秒未处理不会改动文件'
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

  getLogText(): string {
    return this.log.text();
  }

  getDeviceId(): string {
    return this.deviceId;
  }

  getDeviceName(): string {
    return this.deviceName;
  }

  // ---------------------------------------------------------------------
  // 可访问的文件夹（文件夹选择器 + 读写权限）
  // ---------------------------------------------------------------------

  /** 旧版「共享文件」迁移：把已导入到沙箱 shared 目录的副本保留为一个普通可访问文件夹 /files */
  private migrateLegacySharedFolder(sharedDir: string): void {
    const settings = this.settings;
    if (settings === null || settings.sharedRootsJson() !== null) {
      return;
    }
    const legacy = new SharedFolder(sharedDir);
    let count = 0;
    try {
      count = legacy.listFiles().length;
    } catch (e) {
      count = 0;
    }
    if (count > 0) {
      const entry = new SharedRootEntry(sharedDir, '共享文件夹', 'files', 'allow', 'deny', count);
      settings.setSharedRootsJson(serializeSharedRoots([entry]));
      this.log.log('已把旧版共享文件夹（' + count + ' 个导入文件）保留为可访问文件夹 /files（读取：允许，写入：禁止）');
    } else {
      settings.setSharedRootsJson('[]');
    }
  }

  /** 当前配置的可访问文件夹（带运行期条目数；itemCount = -1 表示当前无法访问/授权失效） */
  getSharedRoots(): SharedRootEntry[] {
    const settings = this.settings;
    if (settings === null) {
      return [];
    }
    const entries = parseSharedRoots(settings.sharedRootsJson());
    for (const entry of entries) {
      entry.itemCount = -1;
      try {
        const folderFs = new HarmonyRootFs(entry.uri);
        const node = folderFs.rootNode();
        if (node.isDir) {
          entry.itemCount = folderFs.children(node).length;
        }
      } catch (e) {
        entry.itemCount = -1;
      }
    }
    return entries;
  }

  /** 概览页「可访问文件夹」数字用：每个已添加文件夹一个徽标 */
  getRootBadges(): RootBadge[] {
    const badges: RootBadge[] = [];
    for (const entry of this.getSharedRoots()) {
      badges.push(new RootBadge(entry.alias, entry.name, entry.itemCount));
    }
    return badges;
  }

  getInboxFiles(): SharedFile[] {
    return this.inboxFolder !== null ? this.inboxFolder.listFiles() : [];
  }

  /** 打开系统文件夹选择器（单选一个文件夹），授权成功后加入可访问列表；返回给界面做 toast 的摘要 */
  async pickAndAddFolder(): Promise<string> {
    const ctx = this.context;
    if (ctx === null) {
      return '应用尚未就绪';
    }
    if (!canIUse('SystemCapability.FileManagement.UserFileService.FolderSelection')) {
      return '当前系统不支持选择文件夹（需要 HarmonyOS 6.1 及以上）';
    }
    let uris: string[] = [];
    try {
      const options = new picker.DocumentSelectOptions();
      options.selectMode = picker.DocumentSelectMode.FOLDER;
      options.maxSelectNumber = 1;
      const documentPicker = new picker.DocumentViewPicker(ctx);
      uris = await documentPicker.select(options);
    } catch (e) {
      const msg = errText(e as Object);
      if (msg.includes('cancel') || msg.includes('取消') || msg.includes('13')) {
        // 用户取消选择不算错误
        return '';
      }
      return '选择文件夹失败：' + msg;
    }
    if (uris === undefined || uris === null || uris.length === 0) {
      return '';
    }
    return await this.addAccessibleFolder(uris[0]);
  }

  /** 把一个文件夹 URI 加入可访问列表：持久授权 → 校验可读 → 分配别名 → 保存（默认 读取允许 / 写入禁止） */
  async addAccessibleFolder(uri: string): Promise<string> {
    const settings = this.settings;
    if (settings === null) {
      return '应用尚未就绪';
    }
    const target = uri.trim();
    if (target.length === 0) {
      return '未选择文件夹';
    }
    const entries = parseSharedRoots(settings.sharedRootsJson());
    if (entries.length >= MAX_ROOTS) {
      return '最多添加 ' + MAX_ROOTS + ' 个文件夹';
    }
    for (const e of entries) {
      if (e.uri === target) {
        return '该文件夹已在可访问列表中';
      }
    }
    const persisted = await this.persistFolderPermission(target);
    let readable = false;
    try {
      const folderFs = new HarmonyRootFs(target);
      readable = folderFs.rootNode().isDir;
    } catch (e) {
      return '无法访问该文件夹：' + errText(e as Object);
    }
    if (!readable) {
      return '所选位置不是文件夹';
    }
    const name = folderNameFromUri(target);
    const used: Set<string> = new Set<string>();
    for (const e of entries) {
      used.add(e.alias);
    }
    const alias = allocateAlias(name, used);
    entries.push(new SharedRootEntry(target, name, alias, 'allow', 'deny'));
    settings.setSharedRootsJson(serializeSharedRoots(entries));
    this.log.log('已添加可访问文件夹：/' + alias + ' → ' + name + '（读取：允许，写入：禁止）' +
      (persisted ? '' : '；系统未授予持久权限，重启应用后可能需要重新添加'));
    await this.reloadIfRunning();
    this.notifyUi();
    return '已添加文件夹「' + name + '」→ /' + alias;
  }

  /** 申请系统持久授权（重启应用后仍可访问）；返回是否成功持久化 */
  private async persistFolderPermission(uri: string): Promise<boolean> {
    try {
      await fileShare.persistPermission([{ uri: uri, operationMode: FULL_OPERATION_MODE as fileShare.OperationMode }]);
      return true;
    } catch (e) {
      try {
        await fileShare.persistPermission([{ uri: uri, operationMode: READ_WRITE_OPERATION_MODE as fileShare.OperationMode }]);
        return true;
      } catch (e2) {
        this.log.log('文件夹授权未能持久化：' + errText(e2 as Object));
        return false;
      }
    }
  }

  /** 从可访问列表移除文件夹（只停止对电脑开放，不删除手机里的原文件夹），并尽量撤销持久授权 */
  async removeAccessibleFolder(alias: string): Promise<string> {
    const settings = this.settings;
    if (settings === null) {
      return '应用尚未就绪';
    }
    const entries = parseSharedRoots(settings.sharedRootsJson());
    let removed: SharedRootEntry | null = null;
    const kept: SharedRootEntry[] = [];
    for (const e of entries) {
      if (e.alias === alias && removed === null) {
        removed = e;
      } else {
        kept.push(e);
      }
    }
    if (removed === null) {
      return '文件夹不存在';
    }
    settings.setSharedRootsJson(serializeSharedRoots(kept));
    if (!removed.uri.startsWith('/')) {
      try {
        await fileShare.revokePermission([{ uri: removed.uri, operationMode: FULL_OPERATION_MODE as fileShare.OperationMode }]);
      } catch (e) {
        try {
          await fileShare.revokePermission([{ uri: removed.uri, operationMode: READ_WRITE_OPERATION_MODE as fileShare.OperationMode }]);
        } catch (e2) {
          // 可能本来就不是持久授权，忽略
        }
      }
    }
    this.log.log('已移除可访问文件夹：/' + alias + '（手机里的原文件夹不会被删除）');
    await this.reloadIfRunning();
    this.notifyUi();
    return '已移除「' + removed.name + '」';
  }

  /** 修改某个文件夹的读取 / 写入权限（kind: 'read' | 'write'；mode: allow / ask / deny） */
  setFolderPermission(alias: string, kind: string, mode: PermissionMode): void {
    const settings = this.settings;
    if (settings === null) {
      return;
    }
    const entries = parseSharedRoots(settings.sharedRootsJson());
    let changed = false;
    let display = '';
    for (const e of entries) {
      if (e.alias !== alias) {
        continue;
      }
      if (kind === 'read') {
        if (e.readMode !== mode) {
          e.readMode = mode;
          changed = true;
        }
        display = '读取权限：' + permissionLabel(mode);
      } else {
        if (e.writeMode !== mode) {
          e.writeMode = mode;
          changed = true;
        }
        display = '写入权限：' + permissionLabel(mode);
      }
      break;
    }
    if (!changed) {
      return;
    }
    settings.setSharedRootsJson(serializeSharedRoots(entries));
    this.log.log('文件夹 /' + alias + ' ' + display);
    this.reloadIfRunning().catch((e: Error) => {
      console.error('PhoneBridge reload failed: ' + e.message);
    });
    this.notifyUi();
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

}
