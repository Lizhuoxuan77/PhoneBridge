import { abilityAccessCtrl, Permissions } from '@kit.AbilityKit';
import { picker } from '@kit.CoreFileKit';
import { pasteboard, BusinessError } from '@kit.BasicServicesKit';
import { LinkController } from '../phonebridge/service/LinkController';
import { LinkStatus, P2pPhase, RootBadge } from '../phonebridge/service/LinkStatus';
import { HomeModel, LocalEndpoint, buildHomeModel } from '../phonebridge/model/HomeModel';
import { SharedFile } from '../phonebridge/storage/SharedFolder';
import { listLocalIPv4 } from '../phonebridge/service/Net';
import { Pb } from '../phonebridge/ui/Theme';

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return bytes + ' B';
  }
  if (bytes < 1024 * 1024) {
    return (bytes / 1024).toFixed(1) + ' KB';
  }
  if (bytes < 1024 * 1024 * 1024) {
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

@Entry
@Component
struct Index {
  @State status: LinkStatus = new LinkStatus();
  @State rootBadges: RootBadge[] = [];
  @State files: SharedFile[] = [];
  @State p2pEnabled: boolean = true;
  @State logText: string = '';
  @State endpoints: LocalEndpoint[] = [];
  @State model: HomeModel = new HomeModel();
  @State token: string = '';
  @State busy: boolean = false;
  @State ready: boolean = false;

  private ctrl: LinkController = LinkController.get();
  private timer: number = -1;

  aboutToAppear(): void {
    this.ctrl.setUiListener(() => {
      this.refresh();
    });
    this.timer = setInterval(() => {
      this.logText = this.ctrl.getLogText();
    }, 1000);
    this.bootstrap();
  }

  aboutToDisappear(): void {
    if (this.timer >= 0) {
      clearInterval(this.timer);
      this.timer = -1;
    }
    this.ctrl.setUiListener(null);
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
    this.files = this.ctrl.getSharedFiles();
    this.p2pEnabled = this.ctrl.getP2pEnabled();
    this.token = this.ctrl.getToken();
    this.logText = this.ctrl.getLogText();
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

  private async addFiles(): Promise<void> {
    const ctx = this.ctrl.getContext();
    if (ctx === null) {
      this.toast('应用尚未就绪');
      return;
    }
    try {
      const options = new picker.DocumentSelectOptions();
      options.maxSelectNumber = 100;
      const documentPicker = new picker.DocumentViewPicker(ctx);
      const uris = await documentPicker.select(options);
      if (uris === undefined || uris === null || uris.length === 0) {
        return;
      }
      const message = this.ctrl.importFiles(uris);
      this.toast(message);
      this.refresh();
    } catch (e) {
      const be = e as BusinessError;
      this.toast('选择文件失败：' + (be.message ?? String(e)));
    }
  }

  private removeFile(name: string): void {
    this.ctrl.removeSharedFile(name);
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
  ConnectionCard() {
    Text('连接信息')
      .fontSize(12)
      .fontWeight(FontWeight.Medium)
      .fontColor(Pb.Muted)
      .margin({ left: 2, top: 20, bottom: 8 })

    Column() {
      Text('电脑端地址（phonebridge-mcp 的 PHONEBRIDGE_URL，自动发现不到时手动填写）')
        .fontSize(12)
        .fontColor(Pb.Muted)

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
      .margin({ top: 8 })
      .backgroundColor(Pb.CodeBg)
      .borderRadius(12)

      Row() {
        Text('访问令牌（phonebridge-mcp 的 PHONEBRIDGE_TOKEN）')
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
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(18)
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  FilesSection() {
    Row() {
      Text('共享文件')
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(Pb.Muted)
        .layoutWeight(1)
      Text('＋ 导入文件')
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(Pb.Teal)
        .backgroundColor(Pb.TealSoft)
        .padding({ left: 14, right: 14, top: 6, bottom: 6 })
        .borderRadius(100)
        .onClick(() => {
          this.addFiles();
        })
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ left: 2, right: 2, top: 20, bottom: 8 })

    Column() {
      Row() {
        Text('/files')
          .fontSize(12)
          .fontFamily('monospace')
          .fontColor(Pb.Teal)
        Text(' → 应用共享文件夹（电脑端路径 /files/<文件名>）')
          .fontSize(12)
          .fontColor(Pb.Muted)
          .layoutWeight(1)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .padding({ left: 6, right: 6, bottom: 6 })

      Divider()
        .color(Pb.CardBorder)
        .margin({ top: 4, bottom: 4 })

      if (this.files.length === 0) {
        Text('还没有共享文件\n点右上角「＋ 导入文件」从手机里选择文件（可多选）\n应用会复制一份副本到共享文件夹，原文件不会被改动')
          .fontSize(13)
          .lineHeight(20)
          .fontColor(Pb.Muted)
          .textAlign(TextAlign.Center)
          .width('100%')
          .padding({ left: 12, right: 12, top: 14, bottom: 14 })
      } else {
        ForEach(this.files, (item: SharedFile) => {
          Row() {
            Text('📄')
              .fontSize(18)
            Column() {
              Text(item.name)
                .fontSize(14)
                .fontWeight(FontWeight.Medium)
                .fontColor(Pb.Ink)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              Text(formatSize(item.size))
                .fontSize(12)
                .fontColor(Pb.Muted)
                .margin({ top: 1 })
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            .margin({ left: 12 })

            Text('删除')
              .fontSize(12)
              .fontColor(Pb.Faint)
              .padding(10)
              .onClick(() => {
                this.removeFile(item.name);
              })
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)
          .padding({ left: 6, right: 6, top: 6, bottom: 6 })
        }, (item: SharedFile) => item.name)
      }
    }
    .width('100%')
    .padding(12)
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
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
    Text('运行日志')
      .fontSize(12)
      .fontWeight(FontWeight.Medium)
      .fontColor(Pb.Muted)
      .margin({ left: 2, top: 20, bottom: 8 })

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

  build() {
    Scroll() {
      Column() {
        this.Header()
        this.StatusCard()
        this.ConnectionCard()
        this.FilesSection()
        this.TransportCard()
        this.LogCard()
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding({ left: 20, right: 20, top: 16, bottom: 32 })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Pb.Bg)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }
}
