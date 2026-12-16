import { abilityAccessCtrl, Permissions } from '@kit.AbilityKit';
import { pasteboard, BusinessError } from '@kit.BasicServicesKit';
import { LinkController } from '../phonebridge/service/LinkController';
import { LinkStatus, P2pPhase, RootBadge } from '../phonebridge/service/LinkStatus';
import { PairedDeviceInfo, PairRequestInfo } from '../phonebridge/service/PairingManager';
import { HomeModel, LocalEndpoint, buildHomeModel } from '../phonebridge/model/HomeModel';
import { SharedRootEntry, permissionLabel } from '../phonebridge/storage/SharedRoots';
import { PermissionMode } from '../phonebridge/protocol/Types';
import { AuditEntry } from '../phonebridge/protocol/AuditLog';
import { WriteApprovalInfo } from '../phonebridge/service/WriteApprovalManager';
import { listLocalIPv4 } from '../phonebridge/service/Net';
import { Pb } from '../phonebridge/ui/Theme';

function platformLabel(raw: string): string {
  const v = raw.toLowerCase();
  if (v === 'windows') {
    return 'Windows';
  }
  if (v === 'macos' || v === 'darwin') {
    return 'macOS';
  }
  if (v === 'linux') {
    return 'Linux';
  }
  if (v === 'android') {
    return 'Android';
  }
  if (v === 'harmony' || v === 'harmonyos') {
    return 'HarmonyOS';
  }
  return raw.length > 0 ? raw : '电脑';
}

function formatPairedDate(ms: number): string {
  if (ms <= 0) {
    return '未知';
  }
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return mm + '-' + dd + ' ' + hh + ':' + mi;
}

@Entry
@Component
struct Index {
  @State status: LinkStatus = new LinkStatus();
  @State rootBadges: RootBadge[] = [];
  @State folders: SharedRootEntry[] = [];
  @State pendingWriteIsRead: boolean = false;
  @State p2pEnabled: boolean = true;
  @State logText: string = '';
  @State endpoints: LocalEndpoint[] = [];
  @State model: HomeModel = new HomeModel();
  @State token: string = '';
  @State busy: boolean = false;
  @State ready: boolean = false;
  @State pendingPairId: string = '';
  @State pendingPairName: string = '';
  @State pendingPairMeta: string = '';
  @State pendingPairCode: string = '';
  @State pairedDevices: PairedDeviceInfo[] = [];
  @State revokeClientId: string = '';
  @State revokeName: string = '';
  @State activeTab: number = 0;
  @State advancedExpanded: boolean = false;
  @State logExpanded: boolean = false;
  @State pendingWriteId: string = '';
  @State pendingWriteTitle: string = '';
  @State pendingWriteClient: string = '';
  @State pendingWriteSummary: string = '';
  @State indexEnabled: boolean = true;
  @State tempShareActive: boolean = false;
  @State auditText: string = '';

  private ctrl: LinkController = LinkController.get();
  private timer: number = -1;

  aboutToAppear(): void {
    this.ctrl.setUiListener(() => {
      this.refresh();
    });
    this.timer = setInterval(() => {
      this.logText = this.ctrl.getLogText();
      this.auditText = this.buildAuditText();
      this.tempShareActive = this.ctrl.getTempShareUntilMs() > Date.now();
      this.refreshPairing();
      this.refreshWrite();
    }, 1000);
    this.ctrl.setUiForeground(true);
    this.bootstrap();
  }

  aboutToDisappear(): void {
    if (this.timer >= 0) {
      clearInterval(this.timer);
      this.timer = -1;
    }
    this.ctrl.setUiListener(null);
  }

  private refreshPairing(): void {
    const next: PairRequestInfo | null = this.ctrl.getPendingPairing();
    if (next === null) {
      this.pendingPairId = '';
      this.pendingPairName = '';
      this.pendingPairMeta = '';
      this.pendingPairCode = '';
    } else {
      this.pendingPairId = next.pairId;
      this.pendingPairName = next.clientName;
      this.pendingPairMeta = platformLabel(next.clientPlatform) + ' · ' + next.ip;
      this.pendingPairCode = next.displayCode();
    }
    this.pairedDevices = this.ctrl.getPairedDevices();
  }

  private refreshWrite(): void {
    const next: WriteApprovalInfo | null = this.ctrl.getPendingWrite();
    if (next === null) {
      this.pendingWriteId = '';
      this.pendingWriteTitle = '';
      this.pendingWriteClient = '';
      this.pendingWriteSummary = '';
      this.pendingWriteIsRead = false;
    } else {
      this.pendingWriteId = next.approvalId;
      this.pendingWriteTitle = next.title();
      this.pendingWriteClient = next.clientName;
      this.pendingWriteSummary = next.summary();
      this.pendingWriteIsRead = next.isRead();
    }
  }

  private buildAuditText(): string {
    const entries: AuditEntry[] = this.ctrl.getAuditEntries();
    if (entries.length === 0) {
      return '（暂无事件）';
    }
    const lines: string[] = [];
    const start = Math.max(0, entries.length - 6);
    for (let i = entries.length - 1; i >= start; i--) {
      const e = entries[i];
      const d = new Date(e.atMs);
      const hh = String(d.getHours()).padStart(2, '0');
      const mi = String(d.getMinutes()).padStart(2, '0');
      const ss = String(d.getSeconds()).padStart(2, '0');
      const mark = e.ok ? 'OK' : '拒绝';
      const target = e.path.length > 0 ? e.path : e.targetPath;
      lines.push(hh + ':' + mi + ':' + ss + ' ' + mark + ' ' + e.clientName + ' ' + e.action + ' ' + target);
    }
    return lines.join('\n');
  }

  private approveWritePending(): void {
    if (this.pendingWriteId.length === 0) {
      return;
    }
    if (this.ctrl.approveWrite(this.pendingWriteId)) {
      this.toast('已允许电脑操作');
    }
    this.refreshWrite();
  }

  private denyWritePending(): void {
    if (this.pendingWriteId.length === 0) {
      return;
    }
    this.ctrl.denyWrite(this.pendingWriteId);
    this.refreshWrite();
  }

  private onIndexToggle(enabled: boolean): void {
    this.indexEnabled = enabled;
    this.ctrl.setIndexEnabled(enabled);
  }

  private onTempShareClick(): void {
    this.ctrl.toggleTempShare();
    this.tempShareActive = this.ctrl.getTempShareUntilMs() > Date.now();
    this.toast(this.tempShareActive ? '已开启临时共享：1 小时后自动停止' : '已关闭临时共享');
  }

  private bootstrap(): void {
    if (this.ctrl.isReady()) {
      this.ready = true;
      this.refresh();
      return;
    }
    // 正常情况下 EntryAbility 会在 init 完成后才加载本页；这里做一次兜底轮询
    let tries = 0;
    const handle = setInterval(() => {
      tries++;
      if (this.ctrl.isReady()) {
        clearInterval(handle);
        this.ready = true;
        this.refresh();
      } else if (tries > 50) {
        clearInterval(handle);
      }
    }, 100);
  }

  private refresh(): void {
    this.status = this.ctrl.getStatus();
    this.rootBadges = this.ctrl.getRootBadges();
    this.folders = this.ctrl.getSharedRoots();
    this.p2pEnabled = this.ctrl.getP2pEnabled();
    this.token = this.ctrl.getToken();
    this.logText = this.ctrl.getLogText();
    this.auditText = this.buildAuditText();
    this.indexEnabled = this.ctrl.getIndexEnabled();
    this.tempShareActive = this.ctrl.getTempShareUntilMs() > Date.now();
    this.refreshPairing();
    this.refreshWrite();
    if (this.status.running) {
      listLocalIPv4().then((eps: LocalEndpoint[]) => {
        this.endpoints = eps;
        this.rebuildModel();
      }).catch((e: Error) => {
        this.rebuildModel();
      });
    } else {
      this.endpoints = [];
    }
    this.rebuildModel();
  }

  private approvePending(): void {
    if (this.pendingPairId.length === 0) {
      return;
    }
    if (this.ctrl.approvePairing(this.pendingPairId)) {
      this.toast('已允许 ' + this.pendingPairName);
    }
    this.refreshPairing();
  }

  private denyPending(): void {
    if (this.pendingPairId.length === 0) {
      return;
    }
    this.ctrl.denyPairing(this.pendingPairId);
    this.refreshPairing();
  }

  private askRevoke(device: PairedDeviceInfo): void {
    this.revokeClientId = device.clientId;
    this.revokeName = device.name;
  }

  private confirmRevoke(): void {
    if (this.revokeClientId.length > 0) {
      this.ctrl.revokePaired(this.revokeClientId);
      this.toast('已解除配对：' + this.revokeName);
    }
    this.revokeClientId = '';
    this.revokeName = '';
    this.refreshPairing();
  }

  private cancelRevoke(): void {
    this.revokeClientId = '';
    this.revokeName = '';
  }

  private rebuildModel(): void {
    this.model = buildHomeModel(this.status, this.rootBadges, this.p2pEnabled, this.endpoints);
  }

  private toast(message: string): void {
    try {
      this.getUIContext().getPromptAction().showToast({ message: message, duration: 2000 });
    } catch (e) {
      // ignore
    }
  }

  private onMainClick(): void {
    if (this.busy) {
      return;
    }
    if (this.status.running) {
      this.busy = true;
      this.ctrl.stopService().then(() => {
        this.busy = false;
        this.refresh();
      }).catch((e: Error) => {
        this.busy = false;
        this.refresh();
      });
      return;
    }
    this.busy = true;
    this.requestPermissionsAndStart();
  }

  private async requestPermissionsAndStart(): Promise<void> {
    try {
      const ctx = this.ctrl.getContext();
      if (ctx !== null) {
        await this.ctrl.ensureNotificationEnabled();
        try {
          const at = abilityAccessCtrl.createAtManager();
          const perms: Permissions[] = ['ohos.permission.ACCESS_BLUETOOTH'];
          await at.requestPermissionsFromUser(ctx, perms);
        } catch (e) {
          // 拒绝蓝牙权限只会让 BLE 降级，UDP / HTTP 不受影响
        }
      }
      await this.ctrl.startService();
    } catch (e) {
      const be = e as BusinessError;
      this.toast('启动失败：' + (be.message ?? String(e)));
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  private async addFolder(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      const message = await this.ctrl.pickAndAddFolder();
      if (message.length > 0) {
        this.toast(message);
      }
    } catch (e) {
      const be = e as BusinessError;
      this.toast('选择文件夹失败：' + (be.message ?? String(e)));
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  private removeFolder(alias: string): void {
    this.ctrl.removeAccessibleFolder(alias).then((message: string) => {
      if (message.length > 0) {
        this.toast(message);
      }
      this.refresh();
    }).catch((e: Error) => {
      this.toast('移除失败：' + e.message);
    });
  }

  private setFolderPermission(alias: string, kind: string, mode: PermissionMode): void {
    this.ctrl.setFolderPermission(alias, kind, mode);
    const what = kind === 'read' ? '读取' : '写入';
    this.toast('已把「/' + alias + '」的' + what + '权限设为「' + permissionLabel(mode) + '」');
    this.refresh();
  }

  private toggleP2p(isOn: boolean): void {
    this.p2pEnabled = isOn;
    this.ctrl.setP2pEnabled(isOn);
    if (this.status.running) {
      this.toast('重启服务后生效');
    }
    this.rebuildModel();
  }

  private copyToken(): void {
    if (this.token.length === 0) {
      return;
    }
    try {
      const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, this.token);
      pasteboard.getSystemPasteboard().setData(data).then(() => {
        this.toast('令牌已复制');
      }).catch((e: Error) => {
        this.toast('复制失败：' + e.message);
      });
    } catch (e) {
      this.toast('复制失败');
    }
  }

  // ---------------------------------------------------------------------
  // 界面片段
  // ---------------------------------------------------------------------

  private chipBg(phase: number): string {
    if (phase === 0) {
      return Pb.RunBg;
    }
    if (phase === 1) {
      return Pb.DangerBg;
    }
    return Pb.StopBg;
  }

  private chipColor(phase: number): string {
    if (phase === 0) {
      return Pb.RunText;
    }
    if (phase === 1) {
      return Pb.DangerText;
    }
    return Pb.StopText;
  }

  private stateColor(phase: number): string {
    if (phase === 0) {
      return Pb.Teal;
    }
    if (phase === 1) {
      return Pb.DangerText;
    }
    return Pb.Ink;
  }

  @Builder
  Header() {
    Row() {
      Column() {
        Text('PhoneBridge')
          .fontSize(26)
          .fontWeight(FontWeight.Bold)
          .fontColor(Pb.Ink)
        Text('把手机文件安全地交给电脑上的 Agent')
          .fontSize(13)
          .fontColor(Pb.Muted)
          .margin({ top: 2 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      Text(this.model.chipText)
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.chipColor(this.model.phase))
        .backgroundColor(this.chipBg(this.model.phase))
        .padding({ left: 12, right: 12, top: 6, bottom: 6 })
        .borderRadius(100)
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
  }

  @Builder
  StatusCard() {
    Column() {
      Row() {
        Text('服务状态')
          .fontSize(12)
          .letterSpacing(0.96)
          .fontColor(Pb.Faint)
          .layoutWeight(1)
        if (this.model.showKeepAliveChip) {
          Text('长时任务运行中')
            .fontSize(11)
            .fontColor(Pb.Teal)
            .backgroundColor(Pb.TealSoft)
            .padding({ left: 10, right: 10, top: 4, bottom: 4 })
            .borderRadius(100)
        }
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Text(this.model.stateText)
        .fontSize(24)
        .fontWeight(FontWeight.Bold)
        .fontColor(this.stateColor(this.model.phase))
        .margin({ top: 6 })

      Text(this.model.detail)
        .fontSize(13)
        .lineHeight(19)
        .fontColor(Pb.Muted)
        .margin({ top: 4 })

      Button(this.model.mainText, { type: ButtonType.Capsule })
        .width('100%')
        .height(52)
        .fontSize(16)
        .fontWeight(FontWeight.Bold)
        .fontColor(this.status.running ? Pb.DangerText : Color.White)
        .backgroundColor(this.status.running ? Pb.DangerBg : Pb.Teal)
        .border({
          width: this.status.running ? 1 : 0,
          color: Pb.DangerBorder
        })
        .opacity(this.model.mainEnabled ? 1 : 0.4)
        .enabled(this.model.mainEnabled && !this.busy)
        .margin({ top: 16 })
        .onClick(() => {
          this.onMainClick();
        })

      Text('服务由后台长时任务保活并显示常驻通知；连接期间锁屏后继续提供文件访问')
        .fontSize(11)
        .fontColor(Pb.Faint)
        .textAlign(TextAlign.Center)
        .width('100%')
        .margin({ top: 10 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(18)
    .margin({ top: 18 })
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  PairedDevicesCard() {
    Column() {
      if (this.pairedDevices.length === 0) {
        Text('还没有配对电脑\n电脑上的 Agent 调用 phonebridge_pair 时，这里会弹出确认框，点「允许」即可，无需复制令牌')
          .fontSize(13)
          .lineHeight(20)
          .fontColor(Pb.Muted)
          .textAlign(TextAlign.Center)
          .width('100%')
          .padding({ left: 12, right: 12, top: 14, bottom: 14 })
      } else {
        ForEach(this.pairedDevices, (item: PairedDeviceInfo) => {
          Row() {
            Column() {
              Text(item.name)
                .fontSize(14)
                .fontWeight(FontWeight.Medium)
                .fontColor(Pb.Ink)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              Text(platformLabel(item.platform) + ' · 配对于 ' + formatPairedDate(item.pairedAtMs))
                .fontSize(12)
                .fontColor(Pb.Muted)
                .margin({ top: 2 })
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)

            Text('解除')
              .fontSize(12)
              .fontColor(Pb.DangerText)
              .padding(10)
              .onClick(() => {
                this.askRevoke(item);
              })
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)
          .padding({ left: 6, right: 6, top: 6, bottom: 6 })
        }, (item: PairedDeviceInfo) => item.clientId)
      }
    }
    .width('100%')
    .padding(12)
    .margin({ top: 16 })
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  AccessCard() {
    Row() {
      Text('索引与临时共享')
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(Pb.Muted)
        .layoutWeight(1)
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ left: 2, right: 2, top: 20, bottom: 8 })

    Column() {
      Row() {
        Column() {
          Text('搜索索引')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(Pb.Ink)
          Text('加速搜索/最近文件；关闭后每次限时遍历并如实标记截断')
            .fontSize(12)
            .lineHeight(17)
            .fontColor(Pb.Faint)
            .margin({ top: 2 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Toggle({ type: ToggleType.Switch, isOn: this.indexEnabled })
          .onChange((isOn: boolean) => {
            if (isOn !== this.indexEnabled) {
              this.onIndexToggle(isOn);
            }
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Row() {
        Column() {
          Text('临时共享')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(Pb.Ink)
          Text(this.tempShareActive ? '已开启：1 小时后自动停止服务' : '开启后 1 小时自动停止服务，适合临时传文件')
            .fontSize(12)
            .lineHeight(17)
            .fontColor(this.tempShareActive ? Pb.Teal : Pb.Faint)
            .margin({ top: 2 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Text(this.tempShareActive ? '关闭' : '开启 1 小时')
          .fontSize(12)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.tempShareActive ? Pb.StopText : Pb.Teal)
          .backgroundColor(this.tempShareActive ? Pb.StopBg : Pb.TealSoft)
          .padding({ left: 14, right: 14, top: 6, bottom: 6 })
          .borderRadius(100)
          .onClick(() => {
            this.onTempShareClick();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .margin({ top: 12 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(16)
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  WriteOverlay() {
    Column() {
      Column() {
        Text(this.pendingWriteTitle)
          .fontSize(18)
          .fontWeight(FontWeight.Bold)
          .fontColor(Pb.Ink)

        Text('来自电脑：' + this.pendingWriteClient)
          .fontSize(13)
          .fontColor(Pb.Muted)
          .margin({ top: 12 })

        Text(this.pendingWriteSummary)
          .fontSize(14)
          .lineHeight(20)
          .fontFamily('monospace')
          .fontColor(Pb.Ink)
          .margin({ top: 10 })

        Text(this.pendingWriteIsRead
          ? '点「允许」后电脑可读取该文件夹（2 分钟内有效）；拒绝或 60 秒不处理将无法访问。'
          : '点「允许」后才会执行；拒绝或 60 秒不处理不会改动任何文件。')
          .fontSize(12)
          .lineHeight(18)
          .fontColor(Pb.Body)
          .margin({ top: 14 })

        Row({ space: 10 }) {
          Button('拒绝')
            .layoutWeight(1)
            .height(44)
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(Pb.Body)
            .backgroundColor(Pb.StopBg)
            .onClick(() => {
              this.denyWritePending();
            })
          Button('允许')
            .layoutWeight(1)
            .height(44)
            .fontSize(15)
            .fontWeight(FontWeight.Bold)
            .fontColor(Color.White)
            .backgroundColor(Pb.Teal)
            .onClick(() => {
              this.approveWritePending();
            })
        }
        .width('100%')
        .margin({ top: 18 })
      }
      .width('86%')
      .padding(20)
      .backgroundColor(Pb.Card)
      .borderRadius(20)
      .alignItems(HorizontalAlign.Start)
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .backgroundColor('rgba(15,23,42,0.45)')
  }

  @Builder
  AdvancedCard() {
    Row() {
      Text('高级（手动连接）')
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(Pb.Muted)
        .layoutWeight(1)
      Text(this.advancedExpanded ? '收起' : '展开')
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(Pb.StopText)
        .backgroundColor(Pb.StopBg)
        .padding({ left: 14, right: 14, top: 6, bottom: 6 })
        .borderRadius(100)
        .onClick(() => {
          this.advancedExpanded = !this.advancedExpanded;
        })
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ left: 2, right: 2, top: 20, bottom: 8 })

    Column() {
      Text('一般不需要手动配置：电脑端调用 phonebridge_pair，手机弹出确认框点「允许」即可。以下仅用于旧版、mock 或排障。')
        .fontSize(12)
        .lineHeight(18)
        .fontColor(Pb.Muted)

      if (this.advancedExpanded) {
        Row() {
          Text('访问令牌（旧版 PHONEBRIDGE_TOKEN）')
            .fontSize(12)
            .fontColor(Pb.Muted)
            .layoutWeight(1)
          Text('复制')
            .fontSize(12)
            .fontWeight(FontWeight.Medium)
            .fontColor(Pb.Teal)
            .backgroundColor(Pb.TealSoft)
            .padding({ left: 14, right: 14, top: 6, bottom: 6 })
            .borderRadius(100)
            .onClick(() => {
              this.copyToken();
            })
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)
        .margin({ top: 16 })

        Column() {
          Text(this.token)
            .fontSize(14)
            .letterSpacing(0.56)
            .fontFamily('monospace')
            .fontColor(Pb.CodeText)
            .copyOption(CopyOptions.LocalDevice)
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding(14)
        .margin({ top: 8 })
        .backgroundColor(Pb.CodeBg)
        .borderRadius(12)

        Text('设备：' + this.ctrl.getDeviceName() + ' · ' + this.ctrl.getDeviceId())
          .fontSize(11)
          .fontColor(Pb.Faint)
          .margin({ top: 10 })

        Text('最近审计事件（配对 / 写入）')
          .fontSize(12)
          .fontColor(Pb.Muted)
          .margin({ top: 16 })

        Column() {
          Text(this.auditText)
            .fontSize(11)
            .lineHeight(17)
            .fontFamily('monospace')
            .fontColor(Pb.Body)
            .copyOption(CopyOptions.LocalDevice)
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding(14)
        .margin({ top: 8 })
        .backgroundColor(Pb.CodeBg)
        .borderRadius(12)
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(16)
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  PairingOverlay() {
    Column() {
      Column() {
        Text('允许这台电脑访问？')
          .fontSize(18)
          .fontWeight(FontWeight.Bold)
          .fontColor(Pb.Ink)

        Text(this.pendingPairName)
          .fontSize(16)
          .fontWeight(FontWeight.Medium)
          .fontColor(Pb.Ink)
          .margin({ top: 14 })
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })

        Text(this.pendingPairMeta)
          .fontSize(12)
          .fontColor(Pb.Muted)
          .margin({ top: 2 })

        Text('核对码')
          .fontSize(12)
          .fontColor(Pb.Muted)
          .width('100%')
          .textAlign(TextAlign.Center)
          .margin({ top: 18 })

        Text(this.pendingPairCode)
          .fontSize(36)
          .fontWeight(FontWeight.Bold)
          .fontFamily('monospace')
          .letterSpacing(4)
          .fontColor(Pb.Teal)
          .width('100%')
          .textAlign(TextAlign.Center)
          .margin({ top: 4 })

        Text('请与电脑上显示的数字核对一致')
          .fontSize(12)
          .fontColor(Pb.Muted)
          .width('100%')
          .textAlign(TextAlign.Center)
          .margin({ top: 4 })

        Text('允许后，对方可按各文件夹的读写权限访问你添加的可访问文件夹；可随时在「电脑」标签里解除。')
          .fontSize(12)
          .lineHeight(18)
          .fontColor(Pb.Body)
          .margin({ top: 16 })

        Row({ space: 10 }) {
          Button('拒绝')
            .layoutWeight(1)
            .height(44)
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(Pb.Body)
            .backgroundColor(Pb.StopBg)
            .onClick(() => {
              this.denyPending();
            })
          Button('允许并记住')
            .layoutWeight(1)
            .height(44)
            .fontSize(15)
            .fontWeight(FontWeight.Bold)
            .fontColor(Color.White)
            .backgroundColor(Pb.Teal)
            .onClick(() => {
              this.approvePending();
            })
        }
        .width('100%')
        .margin({ top: 18 })
      }
      .width('86%')
      .padding(20)
      .backgroundColor(Pb.Card)
      .borderRadius(20)
      .alignItems(HorizontalAlign.Start)
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .backgroundColor('rgba(15,23,42,0.45)')
  }

  @Builder
  RevokeOverlay() {
    Column() {
      Column() {
        Text('解除配对？')
          .fontSize(18)
          .fontWeight(FontWeight.Bold)
          .fontColor(Pb.Ink)
        Text('「' + this.revokeName + '」之后将无法访问这台手机，需要重新配对确认。')
          .fontSize(14)
          .lineHeight(21)
          .fontColor(Pb.Body)
          .margin({ top: 12 })
        Row({ space: 10 }) {
          Button('取消')
            .layoutWeight(1)
            .height(44)
            .fontSize(15)
            .fontColor(Pb.Body)
            .backgroundColor(Pb.StopBg)
            .onClick(() => {
              this.cancelRevoke();
            })
          Button('解除配对')
            .layoutWeight(1)
            .height(44)
            .fontSize(15)
            .fontWeight(FontWeight.Bold)
            .fontColor(Pb.DangerText)
            .backgroundColor(Pb.DangerBg)
            .onClick(() => {
              this.confirmRevoke();
            })
        }
        .width('100%')
        .margin({ top: 18 })
      }
      .width('86%')
      .padding(20)
      .backgroundColor(Pb.Card)
      .borderRadius(20)
      .alignItems(HorizontalAlign.Start)
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .backgroundColor('rgba(15,23,42,0.45)')
  }

  private segTextColor(mode: string, selected: boolean): string {
    if (!selected) {
      return Pb.Muted;
    }
    if (mode === 'allow') {
      return Pb.Teal;
    }
    if (mode === 'ask') {
      return Pb.Amber;
    }
    return Pb.DangerText;
  }

  private segBgColor(mode: string, selected: boolean): string {
    if (!selected) {
      return Pb.Bg;
    }
    if (mode === 'allow') {
      return Pb.TealSoft;
    }
    if (mode === 'ask') {
      return Pb.AmberSoft;
    }
    return Pb.DangerBg;
  }

  @Builder
  PermSegment(alias: string, kind: string, value: string, text: string, selected: boolean) {
    Text(text)
      .fontSize(12)
      .fontWeight(selected ? FontWeight.Bold : FontWeight.Medium)
      .fontColor(this.segTextColor(value, selected))
      .backgroundColor(this.segBgColor(value, selected))
      .textAlign(TextAlign.Center)
      .height(32)
      .layoutWeight(1)
      .borderRadius(9)
      .onClick(() => {
        this.setFolderPermission(alias, kind, value as PermissionMode);
      })
  }

  @Builder
  PermRow(alias: string, kind: string, label: string, current: string) {
    Row() {
      Text(label)
        .fontSize(13)
        .fontColor(Pb.Body)
        .width(40)
      Row({ space: 6 }) {
        this.PermSegment(alias, kind, 'allow', '允许', current === 'allow')
        this.PermSegment(alias, kind, 'ask', '询问', current === 'ask')
        this.PermSegment(alias, kind, 'deny', '禁止', current === 'deny')
      }
      .layoutWeight(1)
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .margin({ top: 8 })
  }

  @Builder
  FolderCard(item: SharedRootEntry) {
    Column() {
      Row() {
        Column() {
          Text(item.name)
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(Pb.Ink)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          Row() {
            Text('/' + item.alias)
              .fontSize(12)
              .fontFamily('monospace')
              .fontColor(Pb.Teal)
            Text(item.itemCount >= 0 ? ' · ' + item.itemCount + ' 项' : ' · 无法访问（授权失效或文件夹已移走）')
              .fontSize(12)
              .fontColor(item.itemCount >= 0 ? Pb.Muted : Pb.DangerText)
          }
          .margin({ top: 2 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Text('移除')
          .fontSize(12)
          .fontWeight(FontWeight.Medium)
          .fontColor(Pb.DangerText)
          .padding({ left: 10, right: 10, top: 8, bottom: 8 })
          .onClick(() => {
            this.removeFolder(item.alias);
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      this.PermRow(item.alias, 'read', '读取', item.readMode)
      this.PermRow(item.alias, 'write', '写入', item.writeMode)
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 14, right: 10, top: 12, bottom: 14 })
    .margin({ top: 12 })
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  FoldersCard() {
    if (this.folders.length === 0) {
      Column() {
        Text('还没有可访问的文件夹\n点右上角「＋ 添加文件夹」选择手机里的文件夹\n电脑只能访问你添加的文件夹，不会复制或改动里面的文件')
          .fontSize(13)
          .lineHeight(20)
          .fontColor(Pb.Muted)
          .textAlign(TextAlign.Center)
          .width('100%')
          .padding({ left: 12, right: 12, top: 24, bottom: 24 })
      }
      .width('100%')
      .margin({ top: 16 })
      .backgroundColor(Pb.Card)
      .borderRadius(18)
      .border({ width: 1, color: Pb.CardBorder })
    } else {
      ForEach(this.folders, (item: SharedRootEntry) => {
        this.FolderCard(item)
      }, (item: SharedRootEntry) => item.alias + '|' + item.readMode + '|' + item.writeMode + '|' + item.itemCount)
    }

    Text('读取「询问」：电脑访问前需你在手机上点允许，允许后 2 分钟内可读取该文件夹；写入「询问」：每次写入、移动、删除都要点允许；「禁止」直接拒绝。全局搜索与最近文件只覆盖读取为「允许」的文件夹。')
      .fontSize(12)
      .lineHeight(18)
      .fontColor(Pb.Faint)
      .margin({ top: 12, left: 2, right: 2 })
  }

  @Builder
  TransportCard() {
    Text('传输设置')
      .fontSize(12)
      .fontWeight(FontWeight.Medium)
      .fontColor(Pb.Muted)
      .margin({ left: 2, top: 20, bottom: 8 })

    Column() {
      Row() {
        Column() {
          Text('Wi-Fi P2P 直连')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(Pb.Ink)
          Text('电脑无需连同一 Wi-Fi（重启服务后生效）')
            .fontSize(12)
            .fontColor(Pb.Faint)
            .margin({ top: 2 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Toggle({ type: ToggleType.Switch, isOn: this.p2pEnabled })
          .selectedColor(Pb.Teal)
          .onChange((isOn: boolean) => {
            this.toggleP2p(isOn);
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Text(this.model.p2pText)
        .fontSize(12)
        .fontColor(Pb.Muted)
        .margin({ top: 6 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 18, right: 12, top: 12, bottom: 14 })
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  LogCard() {
    Row() {
      Text('运行日志')
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(Pb.Muted)
        .layoutWeight(1)
      Text(this.logExpanded ? '收起' : '展开')
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(Pb.StopText)
        .backgroundColor(Pb.StopBg)
        .padding({ left: 14, right: 14, top: 6, bottom: 6 })
        .borderRadius(100)
        .onClick(() => {
          this.logExpanded = !this.logExpanded;
        })
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ left: 2, right: 2, top: 20, bottom: 8 })

    if (this.logExpanded) {
      Column() {
        Text(this.logText.length > 0 ? this.logText : '（暂无日志）')
          .fontSize(11)
          .lineHeight(17)
          .fontFamily('monospace')
          .fontColor(Pb.Body)
          .copyOption(CopyOptions.LocalDevice)
      }
      .width('100%')
      .constraintSize({ minHeight: 120 })
      .alignItems(HorizontalAlign.Start)
      .padding(14)
      .backgroundColor(Pb.Card)
      .borderRadius(18)
      .border({ width: 1, color: Pb.CardBorder })
    }
  }

  @Builder
  TabTitle(title: string, subtitle: string) {
    Column() {
      Text(title)
        .fontSize(24)
        .fontWeight(FontWeight.Bold)
        .fontColor(Pb.Ink)
      Text(subtitle)
        .fontSize(13)
        .lineHeight(19)
        .fontColor(Pb.Muted)
        .margin({ top: 4 })
    }
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  QuickTile(title: string, value: string, hint: string, tab: number) {
    Column() {
      Text(title)
        .fontSize(12)
        .fontColor(Pb.Muted)
      Text(value)
        .fontSize(24)
        .fontWeight(FontWeight.Bold)
        .fontColor(Pb.Ink)
        .margin({ top: 4 })
      Text(hint)
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(Pb.Teal)
        .margin({ top: 4 })
    }
    .alignItems(HorizontalAlign.Start)
    .layoutWeight(1)
    .padding(14)
    .backgroundColor(Pb.Card)
    .borderRadius(16)
    .border({ width: 1, color: Pb.CardBorder })
    .onClick(() => {
      this.activeTab = tab;
    })
  }

  @Builder
  ConnectionCard() {
    Text('电脑连接地址')
      .fontSize(12)
      .fontWeight(FontWeight.Medium)
      .fontColor(Pb.Muted)
      .margin({ left: 2, top: 20, bottom: 8 })

    Column() {
      Column() {
        Text(this.model.endpointsText)
          .fontSize(14)
          .lineHeight(20)
          .fontFamily('monospace')
          .fontColor(this.model.endpointsActive ? Pb.CodeText : Pb.CodeFaint)
          .copyOption(CopyOptions.LocalDevice)
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding(14)
      .backgroundColor(Pb.CodeBg)
      .borderRadius(12)

      Text('电脑端自动发现失败时，把上面的地址填入 PHONEBRIDGE_URL 或电脑配置的 url')
        .fontSize(11)
        .lineHeight(17)
        .fontColor(Pb.Faint)
        .margin({ top: 10 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(16)
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  OverviewTab() {
    Scroll() {
      Column() {
        this.Header()
        this.StatusCard()
        if (this.status.running) {
          this.ConnectionCard()
        }
        Row({ space: 10 }) {
          this.QuickTile('可访问文件夹', this.rootBadges.length + '', '管理 ›', 1)
          this.QuickTile('已配对电脑', this.pairedDevices.length + '', '查看 ›', 2)
        }
        .width('100%')
        .margin({ top: 14 })
        .alignItems(VerticalAlign.Top)
      }
      .width('100%')
      .constraintSize({ minHeight: '100%' })
      .alignItems(HorizontalAlign.Start)
      .padding({ left: 20, right: 20, top: 14, bottom: 24 })
    }
    .width('100%')
    .layoutWeight(1)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  @Builder
  ShareTab() {
    Scroll() {
      Column() {
        Row() {
          Column() {
            this.TabTitle('可访问的文件夹', '电脑只能访问这里列出的文件夹；读取与写入权限可分别设为允许、询问或禁止')
          }
          .alignItems(HorizontalAlign.Start)
          .layoutWeight(1)

          Text('＋ 添加文件夹')
            .fontSize(12)
            .fontWeight(FontWeight.Medium)
            .fontColor(Pb.Teal)
            .backgroundColor(Pb.TealSoft)
            .padding({ left: 14, right: 14, top: 6, bottom: 6 })
            .borderRadius(100)
            .opacity(this.busy ? 0.5 : 1)
            .onClick(() => {
              this.addFolder();
            })
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

        this.FoldersCard()
      }
      .width('100%')
      .constraintSize({ minHeight: '100%' })
      .alignItems(HorizontalAlign.Start)
      .padding({ left: 20, right: 20, top: 14, bottom: 24 })
    }
    .width('100%')
    .layoutWeight(1)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  @Builder
  DevicesTab() {
    Scroll() {
      Column() {
        Row() {
          Column() {
            this.TabTitle('已配对电脑', '已验证身份、可按文件夹权限访问手机的电脑')
          }
          .alignItems(HorizontalAlign.Start)
          .layoutWeight(1)

          Text(this.pairedDevices.length + ' 台')
            .fontSize(11)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.pairedDevices.length > 0 ? Pb.Teal : Pb.StopText)
            .backgroundColor(this.pairedDevices.length > 0 ? Pb.TealSoft : Pb.StopBg)
            .padding({ left: 10, right: 10, top: 4, bottom: 4 })
            .borderRadius(100)
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

        this.PairedDevicesCard()
      }
      .width('100%')
      .constraintSize({ minHeight: '100%' })
      .alignItems(HorizontalAlign.Start)
      .padding({ left: 20, right: 20, top: 14, bottom: 24 })
    }
    .width('100%')
    .layoutWeight(1)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  @Builder
  SettingsTab() {
    Scroll() {
      Column() {
        this.TabTitle('设置', '搜索索引、临时共享、传输方式与排障')
        this.AccessCard()
        this.TransportCard()
        this.AdvancedCard()
        this.LogCard()
      }
      .width('100%')
      .constraintSize({ minHeight: '100%' })
      .alignItems(HorizontalAlign.Start)
      .padding({ left: 20, right: 20, top: 14, bottom: 24 })
    }
    .width('100%')
    .layoutWeight(1)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  @Builder
  NavItem(label: string, index: number) {
    Text(label)
      .fontSize(14)
      .fontWeight(this.activeTab === index ? FontWeight.Bold : FontWeight.Medium)
      .fontColor(this.activeTab === index ? Pb.Teal : Pb.Muted)
      .backgroundColor(this.activeTab === index ? Pb.TealSoft : 'rgba(0,0,0,0)')
      .textAlign(TextAlign.Center)
      .height(44)
      .layoutWeight(1)
      .borderRadius(100)
      .onClick(() => {
        this.activeTab = index;
      })
  }

  @Builder
  BottomNav() {
    Column() {
      Divider()
        .color(Pb.CardBorder)
        .strokeWidth(1)
      Row({ space: 6 }) {
        this.NavItem('概览', 0)
        this.NavItem('共享', 1)
        this.NavItem('电脑', 2)
        this.NavItem('设置', 3)
      }
      .width('100%')
      .padding({ left: 14, right: 14, top: 8, bottom: 8 })
    }
    .width('100%')
    .backgroundColor(Pb.Card)
  }

  build() {
    Stack() {
      Column() {
        if (this.activeTab === 0) {
          this.OverviewTab()
        } else if (this.activeTab === 1) {
          this.ShareTab()
        } else if (this.activeTab === 2) {
          this.DevicesTab()
        } else {
          this.SettingsTab()
        }
        this.BottomNav()
      }
      .width('100%')
      .height('100%')
      .backgroundColor(Pb.Bg)

      if (this.pendingPairId.length > 0) {
        this.PairingOverlay()
      }
      if (this.pendingWriteId.length > 0 && this.pendingPairId.length === 0) {
        this.WriteOverlay()
      }
      if (this.revokeClientId.length > 0) {
        this.RevokeOverlay()
      }
    }
    .width('100%')
    .height('100%')
  }
}
