import { DeveloperComponent, DeveloperModel, DeveloperTone } from '../model/DeveloperModel';
import { Pb } from './Theme';

@Component
export struct DeveloperEntry {
  onOpen: () => void = () => {};

  build() {
    Column() {
      Text('更多')
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(Pb.Muted)
        .margin({ left: 2, top: 20, bottom: 8 })

      Row() {
        Column() {
          Text('开发者选项')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(Pb.Ink)
          Text('连接状态、手动配置与诊断日志')
            .fontSize(12)
            .fontColor(Pb.Faint)
            .margin({ top: 2 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Text('›')
          .fontSize(24)
          .fontColor(Pb.Muted)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .padding(16)
      .backgroundColor(Pb.Card)
      .borderRadius(18)
      .border({ width: 1, color: Pb.CardBorder })
      .onClick(() => {
        this.onOpen();
      })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }
}

@Component
export struct DeveloperView {
  @Prop model: DeveloperModel = new DeveloperModel();
  @Prop token: string = '';
  @Prop deviceName: string = '';
  @Prop deviceId: string = '';
  @Prop protoVersion: string = '';
  @Prop logText: string = '';
  @Prop auditText: string = '';
  @State showToken: boolean = false;
  @State logTab: number = 0;
  onBack: () => void = () => {};
  onCopyToken: () => void = () => {};
  onCopyEndpoints: () => void = () => {};
  onCopyLog: (text: string) => void = (text: string) => {};
  onCopyDiagnostics: () => void = () => {};

  private toneColor(tone: DeveloperTone): string {
    if (tone === DeveloperTone.Normal) {
      return Pb.RunText;
    }
    if (tone === DeveloperTone.Problem) {
      return Pb.DangerText;
    }
    if (tone === DeveloperTone.Busy) {
      return Pb.Teal;
    }
    return Pb.StopText;
  }

  private toneBg(tone: DeveloperTone): string {
    if (tone === DeveloperTone.Normal) {
      return Pb.RunBg;
    }
    if (tone === DeveloperTone.Problem) {
      return Pb.DangerBg;
    }
    if (tone === DeveloperTone.Busy) {
      return Pb.TealSoft;
    }
    return Pb.StopBg;
  }

  private visibleLog(): string {
    return this.logTab === 0 ? this.logText : this.auditText;
  }

  @Builder
  SectionTitle(text: string) {
    Text(text)
      .fontSize(12)
      .fontWeight(FontWeight.Medium)
      .fontColor(Pb.Muted)
      .margin({ left: 2, top: 20, bottom: 8 })
  }

  @Builder
  StatusCard() {
    Column() {
      Row() {
        Column() {
          Text(this.model.serviceText)
            .fontSize(18)
            .fontWeight(FontWeight.Bold)
            .fontColor(Pb.Ink)
          Text(this.model.serviceDetail)
            .fontSize(12)
            .fontColor(Pb.Muted)
            .margin({ top: 3 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Text(this.model.keepAliveText)
          .fontSize(11)
          .fontColor(Pb.Faint)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(16)
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  ComponentsCard() {
    Column() {
      ForEach(this.model.components, (item: DeveloperComponent) => {
        Row() {
          Column() {
            Text(item.name)
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(Pb.Ink)
            Text(item.role)
              .fontSize(12)
              .fontColor(Pb.Faint)
              .margin({ top: 2 })
          }
          .alignItems(HorizontalAlign.Start)
          .layoutWeight(1)

          Text(item.state)
            .fontSize(11)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.toneColor(item.tone))
            .backgroundColor(this.toneBg(item.tone))
            .padding({ left: 10, right: 10, top: 4, bottom: 4 })
            .borderRadius(100)
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)
        .margin({ top: 12 })
      }, (item: DeveloperComponent) => item.name)
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(16)
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  EndpointsCard() {
    Column() {
      Row() {
        Text('电脑会自动选择可用链路')
          .fontSize(12)
          .fontColor(Pb.Faint)
          .layoutWeight(1)
        Text('复制地址')
          .fontSize(12)
          .fontWeight(FontWeight.Medium)
          .fontColor(Pb.Teal)
          .backgroundColor(Pb.TealSoft)
          .padding({ left: 14, right: 14, top: 6, bottom: 6 })
          .borderRadius(100)
          .onClick(() => {
            this.onCopyEndpoints();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Column() {
        Text(this.model.endpointsText)
          .fontSize(12)
          .lineHeight(19)
          .fontFamily('monospace')
          .fontColor(Pb.CodeText)
          .copyOption(CopyOptions.LocalDevice)
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding(14)
      .margin({ top: 10 })
      .backgroundColor(Pb.CodeBg)
      .borderRadius(12)
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(16)
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  ManualCard() {
    Column() {
      Row() {
        Text('访问令牌')
          .fontSize(12)
          .fontColor(Pb.Muted)
          .layoutWeight(1)
        Text(this.showToken ? '隐藏' : '显示')
          .fontSize(12)
          .fontColor(Pb.StopText)
          .backgroundColor(Pb.StopBg)
          .padding({ left: 14, right: 14, top: 6, bottom: 6 })
          .borderRadius(100)
          .onClick(() => {
            this.showToken = !this.showToken;
          })
        Text('复制')
          .fontSize(12)
          .fontColor(Pb.Teal)
          .backgroundColor(Pb.TealSoft)
          .padding({ left: 14, right: 14, top: 6, bottom: 6 })
          .borderRadius(100)
          .margin({ left: 8 })
          .onClick(() => {
            this.onCopyToken();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Column() {
        Text(this.showToken ? this.token : '••••••••••••••••')
          .fontSize(14)
          .fontFamily('monospace')
          .fontColor(Pb.CodeText)
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding(14)
      .margin({ top: 8 })
      .backgroundColor(Pb.CodeBg)
      .borderRadius(12)

      Text('设备：' + this.deviceName)
        .fontSize(12)
        .fontColor(Pb.Muted)
        .margin({ top: 12 })
      Text('设备 ID：' + this.deviceId)
        .fontSize(11)
        .fontColor(Pb.Faint)
        .margin({ top: 4 })
      Text('协议版本：' + this.protoVersion)
        .fontSize(11)
        .fontColor(Pb.Faint)
        .margin({ top: 4 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(16)
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  LogTab(label: string, index: number) {
    Text(label)
      .fontSize(12)
      .fontWeight(FontWeight.Medium)
      .fontColor(this.logTab === index ? Pb.Teal : Pb.StopText)
      .backgroundColor(this.logTab === index ? Pb.TealSoft : Pb.StopBg)
      .padding({ left: 14, right: 14, top: 6, bottom: 6 })
      .borderRadius(100)
      .onClick(() => {
        this.logTab = index;
      })
  }

  @Builder
  LogsCard() {
    Column() {
      Row({ space: 8 }) {
        this.LogTab('运行日志', 0)
        this.LogTab('审计事件', 1)
      }
      .width('100%')

      Row({ space: 8 }) {
        Text('复制当前日志')
          .fontSize(12)
          .fontColor(Pb.StopText)
          .backgroundColor(Pb.StopBg)
          .padding({ left: 14, right: 14, top: 6, bottom: 6 })
          .borderRadius(100)
          .onClick(() => {
            this.onCopyLog(this.visibleLog());
          })
        Text('复制诊断信息')
          .fontSize(12)
          .fontColor(Pb.Teal)
          .backgroundColor(Pb.TealSoft)
          .padding({ left: 14, right: 14, top: 6, bottom: 6 })
          .borderRadius(100)
          .onClick(() => {
            this.onCopyDiagnostics();
          })
      }
      .width('100%')
      .margin({ top: 12 })

      Column() {
        Text(this.visibleLog().length > 0 ? this.visibleLog() : (this.logTab === 0 ? '（暂无日志）' : '（暂无事件）'))
          .fontSize(11)
          .lineHeight(17)
          .fontFamily('monospace')
          .fontColor(Pb.CodeText)
          .copyOption(CopyOptions.LocalDevice)
      }
      .width('100%')
      .constraintSize({ minHeight: 130 })
      .alignItems(HorizontalAlign.Start)
      .padding(14)
      .margin({ top: 10 })
      .backgroundColor(Pb.CodeBg)
      .borderRadius(12)
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(14)
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  build() {
    Column() {
      Row() {
        Text('‹')
          .fontSize(30)
          .fontColor(Pb.Teal)
          .padding({ left: 14, right: 14, top: 2, bottom: 2 })
          .onClick(() => {
            this.onBack();
          })
        Text('开发者选项')
          .fontSize(24)
          .fontWeight(FontWeight.Bold)
          .fontColor(Pb.Ink)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .padding({ left: 12, right: 20, top: 10, bottom: 8 })

      Scroll() {
        Column() {
          this.SectionTitle('运行状态')
          this.StatusCard()
          this.SectionTitle('链路状态')
          this.ComponentsCard()
          this.SectionTitle('可用连接地址')
          this.EndpointsCard()
          this.SectionTitle('手动连接与设备')
          this.ManualCard()
          this.SectionTitle('日志与审计')
          this.LogsCard()
          Text('复制诊断信息时会隐藏访问令牌和 Bearer 凭据')
            .fontSize(11)
            .fontColor(Pb.Faint)
            .margin({ left: 2, top: 8 })
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding({ left: 20, right: 20, bottom: 24 })
      }
      .width('100%')
      .layoutWeight(1)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Pb.Bg)
  }
}
