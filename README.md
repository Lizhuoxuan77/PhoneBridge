# PhoneBridge

**把手机变成电脑上 AI Agent 的文件外设与操作终端。**

手机装一个伴侣 App，电脑上的 MCP 服务器 `phonebridge-mcp` 通过局域网连到它，把手机里**你选定的文件夹**和**手机界面**包装成 22 个 `phonebridge_*` 工具。Agent 可以列目录、搜文件、读文本、下载图片、取收件箱，也能在 Android 上读屏、点击、填输入框。

不经过云，不走第三方服务器，全部在局域网直连。

| | |
|---|---|
| 协议 | v0.3（[`docs/protocol.md`](docs/protocol.md)） |
| 电脑端 | TypeScript · Node ≥ 20 · MCP stdio server |
| Android 端 | Kotlin · Jetpack Compose · 7 个 Gradle 模块 |
| HarmonyOS 端 | ArkTS · ArkUI · 单 HAP 模块 |
| 许可证 | MIT |

## 它解决什么问题

AI Agent 能读电脑上的文件，但手机里的照片、下载的文档、刚截的图、别人发来的 PDF 都在另一块屏幕后面——通常只能靠聊天软件传来传去，或者插数据线。

PhoneBridge 把手机接进 Agent 的工具箱：

- **取文件**：让 Agent 找手机里最近下载的 PDF、把几十张照片批量拉到电脑工作区再处理。
- **收文件**：手机上任意 App「分享到 PhoneBridge」→ 文件落进 `/inbox`，Agent 直接取走。
- **写回手机**：把结果推回指定目录。默认关闭，开启后每个目录独立授权，每次写入都要手机弹窗审批，删除进回收站，全程有审计日志。
- **操控手机（仅 Android）**：读取无障碍 UI 树 + 截图，按语义目标点击、滑动、输入，甚至一次调用跑完多步 UI 流程；常驻感知会话负责等界面稳定。

## 架构

四层，协议是唯一契约。同一套 HTTP `/v1` 协议有三个实现（电脑端、Android、HarmonyOS），任意手机端都能和同一个电脑端互通。

```
[Agent 宿主]  WorkBuddy / Claude Desktop / 任意 MCP 客户端
      │  MCP over stdio
      ▼
[电脑 · packages/phonebridge-mcp]
  工具层  server.ts · agent-flow.ts · agent-session.ts
          22 个 phonebridge_* 工具：文件 / 写入 / 界面快照 / 编排
  链路层  src/link/  link.ts · pairing.ts · discovery.ts · ble.ts · p2p.ts
          发现：UDP 广播 → BLE 会合(GATT) → Wi-Fi P2P
          配对：P-256 ECDH → HKDF → AES-GCM 下发设备令牌
  工作区  workspace.ts  落盘 · sha256 · 边界检查 · zip 解包
      │  局域网 HTTP /v1 · Bearer 令牌 · Range 流式
      ▼
[手机 · android/ (Kotlin+Compose) 或 harmony/ (ArkTS)，同一协议两套实现]
  传输  LAN HTTP 服务器 · UDP 发现应答 · BLE 广播/GATT · P2P Group Owner
  协议  /v1 路由 · 鉴权 · 虚拟路径 · Range · DTO · 配对/审批/索引
  服务  前台服务/长时任务 · 常驻通知 · 保活锁 · 弹窗与通知审批
  存储  SAF/fileIo → 可访问文件夹 · 读/写权限档位 · 回收站
  Android 额外：无障碍服务 → UI 树 + 手势注入
```

设计取舍：

- **传输可替换，协议不动**。LAN HTTP 是数据主线；UDP、BLE GATT、Wi-Fi P2P 只负责「在哪个地址找到手机并连上」。换一种发现方式，不改任何工具。
- **协议内核是纯逻辑**。Android 的 `:core:protocol` 是不依赖 Android API 的 Kotlin/JVM 库；HarmonyOS 的 `protocol/` 不 import 系统 `@kit.*`。虚拟路径、Range、DTO、BLE 14 字节负载、配对 KDF 都能在 JVM / Node 里毫秒级单测。传输层面向 `RootFs` 接口编程，HTTP 服务器可以塞内存文件系统直接测。
- **状态只有一个写者**。手机上 `LinkOrchestrator` 是唯一发布 `LinkStatus` 的地方，UI 订阅 `StatusStore`；传输失败按组件降级（`Degraded`），只有 HTTP 绑定失败才是致命错误。
- **默认安全**。只暴露用户在 App 里明确选中的目录，目录外一律不可达；写工具默认关闭，需根级 `writable` 授权 + 手机逐次审批 + 回收站 + 审计日志；电脑端从不返回令牌。
- **大文件不塞上下文**。`phonebridge_fetch` 把字节流式落到电脑工作区，Agent 拿到的是本地路径，再用自己熟悉的文件工具处理。

## 仓库结构

```
PhoneBridge/
├─ packages/phonebridge-mcp/   电脑端：MCP 服务器（TypeScript）
│  ├─ src/server.ts            22 个工具注册与参数校验
│  ├─ src/agent-flow.ts        多步 UI 流程编排（automate）
│  ├─ src/agent-session.ts     常驻感知、帧/状态/串行锁
│  ├─ src/link/                发现、配对、HTTP 链路
│  ├─ src/workspace.ts         本地落盘、sha256、边界检查
│  ├─ src/mock-phone.ts        模拟手机（同协议的参考实现）
│  ├─ test/smoke.mjs           端到端 95 项断言
│  └─ tools/*.ps1              Windows BLE / Wi-Fi Direct 辅助脚本
├─ android/                    手机端：Android（Kotlin / Compose）
│  ├─ app/                     装配壳：Application、AppGraph、资源与 Manifest
│  ├─ feature/link/            表现层：首页四标签（概览/共享/电脑/设置）+ 目录选择器
│  ├─ service/                 应用层：LinkService 薄壳、LinkOrchestrator、通知、WakeLock
│  ├─ transport/               传输层：lan（HTTP + UDP 发现）、nearby（BLE 广播/GATT + P2P GO）
│  ├─ core/runtime/            运行时契约：LinkStatus、StatusStore、LinkLog、传输接口
│  ├─ core/storage/            存储：SafFs、ShareStore、AppSettings、DirectoryBrowser
│  └─ core/protocol/           协议内核：纯 Kotlin/JVM，零 Android 依赖（含 JVM 单测）
├─ harmony/                    手机端：HarmonyOS NEXT（ArkTS）
│  ├─ entry/src/main/ets/phonebridge/protocol/   纯逻辑协议内核 + Node 单测
│  └─ entry/src/main/ets/phonebridge/{lan,nearby,service,storage,model,ui}/
├─ skills/                    配套 Agent skill 源（phonebridge-control）与安装脚本
└─ docs/                      协议规范、架构、安装接入、工具参考、限制
```

Android 依赖方向（只允许自上而下，无环）：

```
:app → :feature:link → :service → :transport → :core:runtime / :core:storage → :core:protocol
```

详细模块职责、依赖红线与设计决策见 [`docs/architecture.md`](docs/architecture.md)。

## 快速开始

### 不接手机，30 秒跑通

```bash
cd packages/phonebridge-mcp
npm install
npm run build
npm run mock:dev    # 起模拟手机：127.0.0.1:8787，演示数据 mock-root
npm run smoke       # 端到端验收（自起 mock 手机 + 真实 MCP stdio 客户端，95 项断言）
```

模拟手机实现了同一份协议（配对、索引、zip、收件箱、写入审批、审计、快照、操控），`--pair-mode approve|deny|manual`、`--writes on|off` 等参数可切换行为。

### 接真机

1. **装手机 App**
   - Android：`cd android && ./gradlew assembleDebug`，产物 `android/app/build/outputs/apk/debug/app-debug.apk`。
   - HarmonyOS：`cd harmony`，用 DevEco 的 hvigor 构建 HAP（命令见 [`docs/setup.md`](docs/setup.md)）。
2. **手机启动服务**：App 里「＋ 添加目录」选定要共享的文件夹 →「启动服务」。通知栏出现常驻通知，可随时「断开连接」。
3. **电脑配置 MCP 宿主**：在 MCP 配置里加上：

   ```json
   {
     "mcpServers": {
       "phone": {
         "command": "node",
         "args": ["/path/to/PhoneBridge/packages/phonebridge-mcp/dist/index.js"]
       }
     }
   }
   ```

4. **配对**：让 Agent 调 `phonebridge_status`（返回 `pairing_required`）→ `phonebridge_pair` → 手机弹窗显示 6 位核对码 → 核对一致点「允许并记住」。令牌自动保存到 `~/.phonebridge/config.json`，无需手工复制。

手机和电脑在同一 Wi-Fi/热点下可直接连；跨网段时电脑端会自动尝试 BLE 会合与 Wi-Fi P2P。完整配置、发现顺序、环境变量与 WorkBuddy 接入步骤见 [`docs/setup.md`](docs/setup.md)。

## 能力一览

| 分组 | 工具 | 要点 |
|---|---|---|
| 状态与配对 | `status` `pair` | 能力探测、多设备切换、弹窗配对 |
| 浏览与搜索 | `list_dir` `stat` `search` `recent` `tree` `thumbnail` | 手机端索引优先，支持类型/时间/大小过滤与排序 |
| 读取与传输 | `read_text` `fetch` `fetch_many` | 编码自动识别与行范围；流式落盘、`ifChanged` 增量、zip 批量、sha256 |
| 收件箱 | `inbox` | 手机任意 App「分享到 PhoneBridge」→ `/inbox` |
| 写入与审计 | `push` `mkdir` `move` `delete` `audit` | 默认关闭、按根授权、逐次手机审批、回收站、审计日志 |
| 界面快照与操控 | `screen` `screen_session` `control` `control_batch` `automate` | UI 树 + 截图；语义目标、条件等待、常驻感知；操控仅 Android |

完整参数说明、编排语义与示例见 [`docs/tools.md`](docs/tools.md)，协议端点见 [`docs/protocol.md`](docs/protocol.md)。

## 安全模型

- **只暴露选定目录**：App 里通过系统文件选择器授权的文件夹，每个是一个虚拟根（最多 20 个）；范围外路径一律不可达。
- **配对**：P-256 ECDH → HKDF → AES-GCM 下发设备令牌，手机弹窗核对 6 位码；支持多设备凭据，可单独解除某台电脑。
- **传输**：局域网明文 HTTP + Bearer 令牌，**仅适合可信局域网，不要在公共 Wi-Fi 使用**；TLS 在路线图 P1。
- **写入**：默认关闭；Android 按根 `writable` 开关 + 逐次审批，HarmonyOS 每个文件夹独立的 读/写 权限档位（允许 / 询问 / 禁止）；删除移入 `.phonebridge-trash/`，不直接擦除。

## 当前限制摘要

- 链路是明文 HTTP + Bearer，仅可信局域网；TLS / mDNS / 扫码配对未实现（P1）。
- HarmonyOS 不提供 UI 树与手势注入（三方应用无对应系统 API）：`/v1/screen` 仅截图，`capabilities.control=false`。
- BLE 会合与 Wi-Fi P2P 的**真机联通尚未实测**（开发机无蓝牙；P2P 仅单机辅助脚本验证）；PC 侧 P2P 仅 Windows。
- Android 端手势注入、M2/M3 写入等功能只在模拟器 / mock 上验证过，真实手势待真机确认。
- 常驻感知是电脑端轮询 + diff，不是视频流，也无法检测手机本地真实触摸。

完整清单与验证状态（哪些跑过、哪些只是编译通过）见 [`docs/limitations.md`](docs/limitations.md)，路线图也在其中。

## 文档

| 文档 | 内容 |
|---|---|
| [`docs/protocol.md`](docs/protocol.md) | 协议 v0.3 规范：`/v1` 路由、鉴权、错误码、配对、审批、BLE/P2P |
| [`docs/architecture.md`](docs/architecture.md) | Android 7 模块拆分、依赖规则、线程模型、设计决策与验证记录 |
| [`docs/setup.md`](docs/setup.md) | 安装与接入：MCP 配置、配对、发现顺序、环境变量、手机端构建与使用 |
| [`docs/tools.md`](docs/tools.md) | 22 个 MCP 工具参考、操控与编排语义、JSON 示例 |
| [`docs/limitations.md`](docs/limitations.md) | 当前限制、验证状态、路线图 |
| [`harmony/README.md`](harmony/README.md) | HarmonyOS 端实现细节与差异 |
| [`AGENTS.md`](AGENTS.md) | 面向在本仓库工作的 Agent / 开发者的约定与命令 |
| [`docs/product-plan.html`](docs/product-plan.html) / [`docs/ui-redesign.html`](docs/ui-redesign.html) | 产品体验规划 / 手机端 UI 交互原型 |
