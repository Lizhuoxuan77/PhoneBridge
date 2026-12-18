# PhoneBridge

**让电脑上的 AI Agent 直接读取手机文件、接收手机分享的内容，并在授权后投屏和操控手机。**

PhoneBridge 由手机伴侣 App 和电脑端 MCP 服务组成。两者通过局域网直连，不经过云端或第三方服务器。电脑上的 WorkBuddy、Claude Desktop 等 MCP 宿主可以把你选定的手机文件夹、收件箱和屏幕画面变成可调用的工具。

支持 **Android** 与 **HarmonyOS NEXT**；电脑端需要 **Node.js 20 或更高版本**。

## 可以做什么

- **查找手机文件**：按名称、类型、时间查找照片、文档和下载内容。
- **把文件取到电脑**：下载单个或一批文件到本地工作区，再交给 Agent 处理。
- **接收手机分享**：在其他 App 中选择「分享到 PhoneBridge」，文件会进入 `/inbox` 收件箱。
- **把结果写回手机**：可写共享根下的所有子目录都可访问，上传、覆盖、移动和删除默认免审批；可在「安全中心 → 文件安全」按路径设置读取、写入、删除的允许 / 询问 / 禁止规则。
- **实时投屏**：在电脑网页预览中查看连续 H.264 画面，不是截图轮询。
- **读取和操作界面**：Android 支持 UI 树、截图、点击、滑动、输入和多步操作；HarmonyOS 仅支持截屏，不支持手势操控。

## 第一次使用：从安装到连接

以下步骤只需完整配置一次。以后通常只需在手机上启动服务，然后在 Agent 中直接提出需求。

### 1. 准备电脑端

在仓库根目录执行：

```bash
cd packages/phonebridge-mcp
npm install
npm run build
```

构建产物为 `packages/phonebridge-mcp/dist/index.js`。MCP 宿主会自动启动它，**不需要手动运行 `npm start`**。

### 2. 安装并设置手机 App

#### Android

需要 JDK 17+ 和 Android SDK：

```bash
cd android
./gradlew assembleDebug
```

安装 `android/app/build/outputs/apk/debug/app-debug.apk`，也可以在已连接 ADB 时执行：

```bash
adb install android/app/build/outputs/apk/debug/app-debug.apk
```

打开 PhoneBridge：

1. 点「＋ 添加目录」，通过系统文件选择器授权要共享的文件夹。
2. 按需开启「实时投屏」「界面快照（无障碍）」「允许电脑操控」。只传文件时无需开启这些权限。
3. 点「启动服务」。看到常驻通知即表示服务正在运行。

#### HarmonyOS NEXT

使用 DevEco Studio 构建并签名安装 HAP，命令行构建方式见 [`docs/setup.md`](docs/setup.md#手机端harmonyos-next)。打开 App 后添加可访问文件夹、设置读写权限并启动服务。

> 手机和电脑先连接同一个可信 Wi-Fi，或让电脑连接手机热点。不要在公共 Wi-Fi 下使用。

### 3. 把 MCP 服务添加到 Agent 宿主

将下面配置加入宿主的 MCP 配置，并把路径改为本机 `dist/index.js` 的**绝对路径**：

```json
{
  "mcpServers": {
    "phone": {
      "command": "node",
      "args": ["C:/path/to/phonebridge/packages/phonebridge-mcp/dist/index.js"]
    }
  }
}
```

**WorkBuddy 用户：**

1. 配置写入 `C:\Users\<你的用户名>\.workbuddy\mcp.json`；已有其他 MCP 服务时，只合并 `mcpServers.phone`，不要覆盖整个文件。
2. 打开「连接器管理 → 自定义连接器」，找到 `phone` 并点「信任」。看不到时重启 WorkBuddy。
3. 如果提示找不到 `node`，把 `command` 改为 `node.exe` 的绝对路径。

其他 MCP 宿主按各自的配置入口添加上述服务。

### 4. 配对手机与电脑

在 Agent 中依次输入：

```text
检查手机连接状态
配对手机
```

也可以直接调用 `phonebridge_status` 和 `phonebridge_pair`。首次配对时：

1. 电脑自动发现手机并发起请求。
2. 手机弹窗显示电脑名称和 6 位核对码。
3. 确认手机与电脑显示的核对码一致，在手机上点「允许并记住」。
4. 再次检查状态，能看到设备信息和共享目录即连接成功。

配对凭据自动保存在 `~/.phonebridge/config.json`，无需手动复制令牌。手机 App 的「电脑」页面可以解除某台电脑的配对。

## 日常使用：直接对 Agent 说

连接成功后，不需要记工具名。下面是常用说法：

| 需求 | 可以直接这样说 |
|---|---|
| 查看共享内容 | 「看看手机共享了哪些目录。」 |
| 找文件 | 「找找手机里最近下载的 PDF。」 |
| 查看目录 | 「列出手机 Download 目录里的文件。」 |
| 读取文本 | 「读取手机上的 notes.txt，总结重点。」 |
| 下载到电脑 | 「把手机里这 10 张照片下载到当前项目，再整理成图集。」 |
| 批量取文件 | 「把昨天收到的文档批量取到电脑，保留原文件名。」 |
| 取分享内容 | 「看看手机收件箱，把新分享的文件取到电脑。」 |
| 写回手机 | 「把生成好的报告推送到手机 Documents 目录。」 |
| 投屏 | 「打开手机实时投屏。」 |
| Android 操控 | 「打开手机设置，帮我找到蓝牙页面。」 |

文件下载后，Agent 会获得电脑上的本地路径，再继续读取、转换或分析，不会把大文件内容直接塞进对话上下文。

## 常用功能教程

### 从手机任意 App 收文件

1. 在手机其他 App 中选择「分享 → PhoneBridge」。
2. 文件进入 PhoneBridge 的 `/inbox` 收件箱，无需提前共享整个目录。
3. 对 Agent 说：「检查手机收件箱，把新文件取到电脑。」

### 把电脑生成的文件写回手机

1. 在 PhoneBridge 的共享目录设置中，允许目标目录写入。
2. 对 Agent 说：「把这个 PDF 推送到手机 Documents 目录。」写入默认直接执行，可写入该共享根的任意子目录。
3. 如需限制敏感路径，在「安全 → 文件安全」通过「选择目录 / 文件」从已共享目录中逐级浏览选择，或直接输入路径添加规则；只有命中「询问」时才需在手机弹窗或通知中批准。

只读目录不能写入。被拒绝或超时不会改变手机文件；删除内容会进入 `.phonebridge-trash/`，不会直接擦除。

### 实时投屏

1. 在手机 App 设置中允许「实时投屏」。
2. 对 Agent 说：「打开投屏。」
3. 首次启动时按系统提示授予屏幕采集权限。
4. Agent 返回预览地址后，在右侧网页预览中查看画面；需要结束时说「关闭投屏」。

预览需要支持 WebCodecs 的新版 Chromium 内核。当前无音频、不录像。Android 可在额外授权后从预览画面操控手机；HarmonyOS 只能观看。

### 让 Agent 操作 Android 手机

1. 在 App 中打开「界面快照（无障碍）」，跳转系统设置并启用「PhoneBridge 界面与操控」。
2. 返回 App，单独打开「允许电脑操控」并启动服务。
3. 对 Agent 描述目标，例如：「打开系统设置，进入已连接设备页面。」

建议安装配套 skill，让 Agent 优先使用短批次操作、减少不必要的截图：

```bash
node skills/install-skill.mjs
```

## 连不上时这样排查

1. **先查手机服务**：确认 App 显示已启动，通知栏仍有常驻通知。
2. **再查网络**：确认手机和电脑在同一可信网络，路由器未启用客户端隔离。
3. **检查共享范围**：看不到文件时，确认对应文件夹已在 App 中添加；范围外路径不可访问。
4. **重新检查状态**：让 Agent 调用 `phonebridge_status`；若提示 `pairing_required`，重新配对。
5. **写入被拒绝**：检查目录是否可写，以及「安全 → 文件安全」是否命中禁止或询问规则；询问需在 60 秒内完成审批。
6. **自动发现失败**：可设置 `PHONEBRIDGE_URL=http://<手机IP>:8787` 跳过发现，直接连接。
7. **投屏或操控不可用**：分别检查 App 功能开关、系统屏幕采集授权、无障碍权限和「允许电脑操控」。

完整的环境变量、发现顺序和手机端设置见 [`docs/setup.md`](docs/setup.md)。

## 平台差异与当前限制

| 功能 | Android | HarmonyOS NEXT |
|---|---|---|
| 文件浏览、搜索、下载、收件箱 | 支持 | 支持 |
| 授权写入、回收站、审计 | 支持 | 支持 |
| 截屏与缩略图 | 支持 | 支持 |
| 实时 H.264 投屏 | 支持 | 已实现，真实视频流待设备验证 |
| 无障碍 UI 树 | 支持 | 不支持，系统 API 限制 |
| 点击、滑动、输入等操控 | 支持，真实手势仍待更多真机验证 | 不支持，系统 API 限制 |

- 链路使用局域网明文 HTTP + Bearer 令牌，**仅适合可信局域网**。
- 只暴露 App 中明确授权的目录；只读目录不能写入，安全中心可按路径进一步限制，删除进入回收站。
- BLE 会合与 Wi-Fi P2P 尚未完成真机联通验证；日常优先使用同一 Wi-Fi 或手机热点。
- 完整验证状态和限制见 [`docs/limitations.md`](docs/limitations.md)。

## 开发与文档

没有真机时，可以启动模拟手机体验协议和工具：

```bash
cd packages/phonebridge-mcp
npm install
npm run build
npm run mock:dev
```

另开终端执行 `npm run smoke` 可运行端到端验收。模拟手机使用 `127.0.0.1:8787` 和仓库内置演示数据。

| 文档 | 用途 |
|---|---|
| [`docs/setup.md`](docs/setup.md) | 详细安装、MCP 配置、配对、权限与排错 |
| [`docs/tools.md`](docs/tools.md) | 25 个 MCP 工具的参数和调用示例 |
| [`docs/limitations.md`](docs/limitations.md) | 平台限制、验证状态与路线图 |
| [`docs/architecture.md`](docs/architecture.md) | 面向贡献者的模块划分与设计说明 |
| [`docs/protocol.md`](docs/protocol.md) | HTTP `/v1` 协议规范 |
| [`AGENTS.md`](AGENTS.md) | 仓库开发约定、测试命令与同步要求 |

许可证：MIT。
