import {
  FileSecurityAction,
  FileSecurityRule,
  SecurityBrowserEntry,
  normalizeSecurityPath
} from '../protocol/FileSecurityRule';
import { PermissionMode } from '../protocol/Types';
import { SharedRootEntry } from '../storage/SharedRoots';
import { Pb } from './Theme';

@Component
export struct SecurityView {
  @Prop rules: FileSecurityRule[] = [];
  @Prop folders: SharedRootEntry[] = [];
  @State path: string = '';
  @State error: string = '';
  @State pickerVisible: boolean = false;
  @State pickerRoot: string = '';
  @State pickerPath: string = '';
  @State pickerEntries: SecurityBrowserEntry[] = [];
  onAdd: (path: string) => void = (path: string) => {};
  onSetMode: (id: string, action: FileSecurityAction, mode: PermissionMode) => void =
    (id: string, action: FileSecurityAction, mode: PermissionMode) => {};
  onRemove: (id: string) => void = (id: string) => {};
  onMove: (id: string, delta: number) => void = (id: string, delta: number) => {};
  onBrowse: (alias: string, path: string) => SecurityBrowserEntry[] =
    (alias: string, path: string) => [];

  private modeIndex(mode: PermissionMode): number {
    return mode === 'allow' ? 0 : (mode === 'ask' ? 1 : 2);
  }

  private addRule(): void {
    try {
      this.onAdd(normalizeSecurityPath(this.path));
      this.path = '';
      this.error = '';
    } catch (e) {
      this.error = '请输入合法的共享虚拟路径';
    }
  }

  private openPicker(): void {
    this.pickerRoot = '';
    this.pickerPath = '';
    this.pickerEntries = [];
    this.pickerVisible = true;
  }

  private openRoot(root: SharedRootEntry): void {
    this.pickerRoot = root.alias;
    this.pickerPath = '/' + root.alias;
    this.pickerEntries = this.onBrowse(root.alias, this.pickerPath);
  }

  private openEntry(entry: SecurityBrowserEntry): void {
    if (!entry.isDir) {
      this.path = entry.path;
      this.error = '';
      this.pickerVisible = false;
      return;
    }
    this.pickerPath = entry.path;
    this.pickerEntries = this.onBrowse(this.pickerRoot, this.pickerPath);
  }

  private pickerBack(): void {
    if (this.pickerRoot.length === 0) {
      return;
    }
    if (this.pickerPath === '/' + this.pickerRoot) {
      this.pickerRoot = '';
      this.pickerPath = '';
      this.pickerEntries = [];
      return;
    }
    const slash = this.pickerPath.lastIndexOf('/');
    const parent = slash > 0 ? this.pickerPath.substring(0, slash) : '/' + this.pickerRoot;
    this.pickerPath = parent;
    this.pickerEntries = this.onBrowse(this.pickerRoot, parent);
  }

  private selectCurrentDirectory(): void {
    if (this.pickerRoot.length === 0) {
      return;
    }
    this.path = this.pickerPath;
    this.error = '';
    this.pickerVisible = false;
  }

  @Builder
  ModePicker(id: string, action: FileSecurityAction, label: string, current: PermissionMode) {
    Column() {
      Text(label)
        .fontSize(11)
        .fontColor(Pb.Muted)
        .margin({ bottom: 3 })
      Select([{ value: '允许' }, { value: '询问' }, { value: '禁止' }])
        .selected(this.modeIndex(current))
        .value(current === 'allow' ? '允许' : (current === 'ask' ? '询问' : '禁止'))
        .font({ size: 12, weight: FontWeight.Medium })
        .fontColor(current === 'allow' ? Pb.Teal : (current === 'ask' ? Pb.Amber : Pb.DangerText))
        .backgroundColor(Pb.Bg)
        .borderRadius(10)
        .width(100)
        .onSelect((index: number) => {
          const mode: PermissionMode = index === 0 ? 'allow' : (index === 1 ? 'ask' : 'deny');
          this.onSetMode(id, action, mode);
        })
    }
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  RuleCard(rule: FileSecurityRule, index: number) {
    Column() {
      Row() {
        Text((index + 1).toString().padStart(2, '0'))
          .fontSize(11)
          .fontFamily('monospace')
          .fontColor(Pb.Muted)
          .backgroundColor(Pb.Bg)
          .borderRadius(8)
          .padding({ left: 8, right: 8, top: 5, bottom: 5 })
        Text(rule.path)
          .fontSize(14)
          .lineHeight(19)
          .fontWeight(FontWeight.Medium)
          .fontFamily('monospace')
          .fontColor(Pb.Ink)
          .maxLines(3)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
          .margin({ left: 10 })
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)

      Row({ space: 8 }) {
        this.ModePicker(rule.id, 'read', '读取', rule.read)
        this.ModePicker(rule.id, 'write', '写入', rule.write)
        this.ModePicker(rule.id, 'delete', '删除', rule.delete)
      }
      .width('100%')
      .margin({ top: 14 })

      Row({ space: 8 }) {
        Blank()
          .layoutWeight(1)
        Text('上移')
          .fontSize(12)
          .fontColor(index > 0 ? Pb.Teal : Pb.Faint)
          .enabled(index > 0)
          .padding(8)
          .onClick(() => {
            this.onMove(rule.id, -1);
          })
        Text('下移')
          .fontSize(12)
          .fontColor(index < this.rules.length - 1 ? Pb.Teal : Pb.Faint)
          .enabled(index < this.rules.length - 1)
          .padding(8)
          .onClick(() => {
            this.onMove(rule.id, 1);
          })
        Text('删除规则')
          .fontSize(12)
          .fontColor(Pb.DangerText)
          .padding(8)
          .onClick(() => {
            this.onRemove(rule.id);
          })
      }
      .width('100%')
      .margin({ top: 4 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding(16)
    .margin({ top: 12 })
    .backgroundColor(Pb.Card)
    .borderRadius(18)
    .border({ width: 1, color: Pb.CardBorder })
  }

  @Builder
  PathPicker() {
    Column() {
      Column() {
        Text(this.pickerRoot.length === 0 ? '选择共享目录' : '选择目录或文件')
          .fontSize(19)
          .fontWeight(FontWeight.Bold)
          .fontColor(Pb.Ink)
        Row() {
          if (this.pickerRoot.length > 0) {
            Text('返回')
              .fontSize(12)
              .fontColor(Pb.Teal)
              .padding({ right: 12, top: 8, bottom: 8 })
              .onClick(() => {
                this.pickerBack();
              })
          }
          Text(this.pickerRoot.length === 0 ? '仅显示已授权共享目录' : this.pickerPath)
            .fontSize(12)
            .fontFamily('monospace')
            .fontColor(Pb.Muted)
            .maxLines(2)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)
        .margin({ top: 10, bottom: 8 })

        Divider()
          .color(Pb.CardBorder)

        if (this.pickerRoot.length === 0) {
          if (this.folders.length === 0) {
            Text('请先在「共享」页添加目录')
              .fontSize(13)
              .fontColor(Pb.Muted)
              .padding(24)
          } else {
            List() {
              ForEach(this.folders, (root: SharedRootEntry) => {
                ListItem() {
                  Row() {
                    Column() {
                      Text(root.name)
                        .fontSize(14)
                        .fontColor(Pb.Ink)
                        .maxLines(1)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                      Text('/' + root.alias)
                        .fontSize(11)
                        .fontColor(Pb.Faint)
                        .margin({ top: 2 })
                    }
                    .alignItems(HorizontalAlign.Start)
                    .layoutWeight(1)
                    Text('进入')
                      .fontSize(12)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(Pb.Teal)
                  }
                  .width('100%')
                  .padding({ top: 13, bottom: 13, left: 4, right: 4 })
                  .onClick(() => {
                    this.openRoot(root);
                  })
                }
              }, (root: SharedRootEntry) => root.alias)
            }
            .layoutWeight(1)
          }
        } else {
          List() {
            if (this.pickerEntries.length === 0) {
              ListItem() {
                Text('空目录或目录不可读，可直接选择当前目录')
                  .fontSize(13)
                  .fontColor(Pb.Muted)
                  .padding(24)
              }
            }
            ForEach(this.pickerEntries, (entry: SecurityBrowserEntry) => {
              ListItem() {
                Row() {
                  Column() {
                    Text(entry.name)
                      .fontSize(14)
                      .fontColor(Pb.Ink)
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                    Text(entry.isDir ? '文件夹' : '文件')
                      .fontSize(11)
                      .fontColor(Pb.Faint)
                      .margin({ top: 2 })
                  }
                  .alignItems(HorizontalAlign.Start)
                  .layoutWeight(1)
                  Text(entry.isDir ? '进入' : '选择')
                    .fontSize(12)
                    .fontWeight(FontWeight.Medium)
                    .fontColor(Pb.Teal)
                }
                .width('100%')
                .padding({ top: 13, bottom: 13, left: 4, right: 4 })
                .onClick(() => {
                  this.openEntry(entry);
                })
              }
            }, (entry: SecurityBrowserEntry) => entry.path)
          }
          .layoutWeight(1)
        }

        Row({ space: 10 }) {
          Button('取消')
            .layoutWeight(1)
            .height(42)
            .fontColor(Pb.Body)
            .backgroundColor(Pb.StopBg)
            .onClick(() => {
              this.pickerVisible = false;
            })
          Button('选择当前目录')
            .layoutWeight(1)
            .height(42)
            .backgroundColor(Pb.Teal)
            .enabled(this.pickerRoot.length > 0)
            .onClick(() => {
              this.selectCurrentDirectory();
            })
        }
        .width('100%')
        .margin({ top: 12 })
      }
      .width('90%')
      .height(520)
      .padding(18)
      .backgroundColor(Pb.Card)
      .borderRadius(20)
      .alignItems(HorizontalAlign.Start)
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .backgroundColor('rgba(15,23,42,0.45)')
  }

  build() {
    Stack() {
      Scroll() {
        Column() {
          Text('安全中心')
            .fontSize(26)
            .fontWeight(FontWeight.Bold)
            .fontColor(Pb.Ink)
          Text('按路径管理电脑对手机文件的访问')
            .fontSize(13)
            .fontColor(Pb.Muted)
            .margin({ top: 4 })

          Column() {
            Text('新建文件规则')
              .fontSize(16)
              .fontWeight(FontWeight.Bold)
              .fontColor(Pb.Ink)
            Text('选择共享目录中的文件或文件夹，也可以直接输入虚拟路径。')
              .fontSize(12)
              .lineHeight(17)
              .fontColor(Pb.Faint)
              .margin({ top: 4 })
            TextInput({ placeholder: '例如：/downloads/private', text: this.path })
              .fontSize(13)
              .height(44)
              .margin({ top: 14 })
              .onChange((value: string) => {
                this.path = value;
                this.error = '';
              })
            if (this.error.length > 0) {
              Text(this.error)
                .fontSize(12)
                .fontColor(Pb.DangerText)
                .margin({ top: 4 })
            }
            Row({ space: 10 }) {
              Button('选择目录 / 文件')
                .layoutWeight(1)
                .height(44)
                .fontSize(13)
                .fontColor(Pb.Teal)
                .backgroundColor(Pb.TealSoft)
                .enabled(this.folders.length > 0)
                .onClick(() => {
                  this.openPicker();
                })
              Button('添加规则')
                .layoutWeight(1)
                .height(44)
                .fontSize(13)
                .backgroundColor(Pb.Teal)
                .enabled(this.path.trim().length > 0 && this.rules.length < 100)
                .onClick(() => {
                  this.addRule();
                })
            }
            .width('100%')
            .margin({ top: 12 })
            if (this.folders.length === 0) {
              Text('请先在「共享」页添加目录，之后即可浏览选择。')
                .fontSize(11)
                .fontColor(Pb.Faint)
                .margin({ top: 8 })
            }
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
          .padding(16)
          .margin({ top: 18 })
          .backgroundColor(Pb.Card)
          .borderRadius(18)
          .border({ width: 1, color: Pb.CardBorder })

          Column() {
            Text('默认策略')
              .fontSize(12)
              .fontWeight(FontWeight.Bold)
              .fontColor(Pb.Teal)
            Text('可写目录免审批，只读目录不可写。新规则三项均为「询问」，未命中时沿用目录权限。')
              .fontSize(12)
              .lineHeight(18)
              .fontColor(Pb.Body)
              .margin({ top: 4 })
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
          .padding(14)
          .margin({ top: 12 })
          .backgroundColor(Pb.TealSoft)
          .borderRadius(14)

          Row() {
            Column() {
              Text('规则优先级')
                .fontSize(16)
                .fontWeight(FontWeight.Bold)
                .fontColor(Pb.Ink)
              Text('从上到下，首条命中后停止')
                .fontSize(11)
                .fontColor(Pb.Faint)
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
            Text(this.rules.length + ' / 100')
              .fontSize(12)
              .fontColor(Pb.Muted)
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)
          .margin({ top: 22, bottom: 4 })

          if (this.rules.length === 0) {
            Column() {
              Text('还没有文件规则')
                .fontSize(15)
                .fontWeight(FontWeight.Medium)
                .fontColor(Pb.Ink)
              Text('从上方选择需要保护的目录或文件，\n为它单独设置读取、写入和删除权限。')
                .fontSize(12)
                .lineHeight(19)
                .textAlign(TextAlign.Center)
                .fontColor(Pb.Faint)
                .margin({ top: 8 })
            }
            .width('100%')
            .padding(24)
            .margin({ top: 12 })
            .backgroundColor(Pb.Card)
            .borderRadius(18)
          } else {
            ForEach(this.rules, (rule: FileSecurityRule, index: number) => {
              this.RuleCard(rule, index)
            }, (rule: FileSecurityRule) => rule.id + '|' + rule.read + '|' + rule.write + '|' + rule.delete)
          }
        }
        .width('100%')
        .constraintSize({ minHeight: '100%' })
        .alignItems(HorizontalAlign.Start)
        .padding({ left: 20, right: 20, top: 14, bottom: 28 })
      }
      .width('100%')
      .layoutWeight(1)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)

      if (this.pickerVisible) {
        this.PathPicker()
      }
    }
    .width('100%')
    .layoutWeight(1)
  }
}
