# PhoneBridge（协议 v0.3）

把手机变成电脑上 Agent 的「文件外设」：手机装一个伴侣 App，电脑上的 MCP 服务器 `phonebridge-mcp` 通过同一 Wi-Fi 连到手机，把手机文件夹包装成 `phonebridge_*` 工具。协议见 [`docs/protocol.md`](docs/protocol.md)。

> **当前范围（协议 v0.3 + screen/control 扩展，M1+M2+M3 已实现）**：同 LAN + HTTP + Bearer 凭据；**弹窗配对**（电脑发起、手机弹窗/通知确认 6 位核对码，自动下发设备令牌，无需复制令牌）+ 最近文件 / 目录树概览 / 图片缩略图 / 搜索过滤 / 批量与增量下载 + **M2**（手机端搜索索引、`read_text` 编码/行范围、`fetch_many` 与 zip、`/inbox` 系统分享、临时共享 1 小时自动停、电脑本地配对页）+ **M3**（写入工具 `push/mkdir/move/delete` 默认关闭、按根授权、手机弹窗审批、回收站；审计日志；多设备凭据切换）。**Android MCP 手机操控**（`phonebridge_control` → `/v1/control`：点击/长按/滑动/系统按键/输入框填字）+ **界面快照**（`phonebridge_screen`：截图 + UI 树；Android 提供无障碍 UI 树 + 截图，鸿蒙仅截图——三方应用已拿不到无障碍节点树，两端均在各自模拟器实测）；TLS 证书固定、mDNS、扫码配对（HarmonyOS）、Wi-Fi Direct 等见文末路线图；代码按「传输层可替换、守护进程边界独立」组织。

## 目录

```
phonebridge/
├─ docs/protocol.md              # 协议 v0.3 规范 + MCP 工具表
├─ docs/architecture.md          # App 代码模块架构（7 个 Gradle 模块 / 分层 / 依赖规则 / 迁移顺序）
├─ docs/product-plan.html        # 产品体验规划（可访问范围 / 默认目录取舍 / 选择器改版 / MCP 能力路线）
├─ docs/ui-redesign.html         # 手机端 UI 交互改版原型（四标签：概览 / 共享 / 电脑 / 设置，可点击演示）
├─ docs/plan-v2.md               # 功能规划 v2（弹窗配对 / MCP 工具 / 手机端体验，含实现状态）
├─ packages/phonebridge-mcp/           # 电脑端：MCP 服务器（TypeScript）+ 模拟手机
│  ├─ src/index.ts               # stdio 入口（MCP 宿主拉起）
│  ├─ src/server.ts              # 22 个 phonebridge_* 工具（读/写/索引/收件箱/审计/配对/界面快照/手机操控）
│  ├─ src/agent-flow.ts          # MCP 内闭环 UI 流程：语义目标/条件等待/断言/紧凑结果
│  ├─ src/agent-session.ts       # 常驻感知、采样帧/语义状态、设备串行锁与取消
│  ├─ src/link/link.ts           # 链路层（P1 拆成 phonebridged 的部分）
│  ├─ src/link/pairing.ts        # 配对客户端（P-256 ECDH + HKDF + AES-GCM）
│  ├─ src/config.ts              # ~/.phonebridge/config.json（clientId + 设备令牌[含各手机 url]）
│  ├─ src/pair-page.ts           # 本地配对页（127.0.0.1 随机端口，大号核对码）
│  ├─ src/zip.ts                 # 解压手机端打包的 zip（store/deflate）
│  ├─ src/workspace.ts           # 落盘、sha256、工作区边界、ifChanged 清单、zip 解包落盘
│  ├─ src/mock-phone.ts          # 模拟手机（同协议：配对/索引/zip/inbox/写入审批/审计；--writes、--writable 等）
│  └─ test/smoke.mjs             # 端到端 smoke 测试（87 项断言）
└─ android/                      # 手机端伴侣 App（Kotlin + Jetpack Compose，7 个 Gradle 模块）
   ├─ app/                       # :app          Application/AppGraph 手工装配 · 权限/主题/图标 · Manifest 合并
   ├─ feature/link/              # :feature:link Compose UI：Home(MainActivity + HomeRoute + HomeScreen 四标签页[概览/共享/电脑/设置] + HomeModel + 配对/写入审批弹窗) + Picker(DirectoryPickerActivity + Route/Screen + DirectoryPickerState) + kit(Theme/EdgeToEdge)
   ├─ service/                   # :service      LinkService(薄壳) · LinkOrchestrator · PairingController · PairingActionReceiver · LinkNotification · WakeLockHolder · DeviceIdentity · LinkHost · ScreenAccessibilityService(界面快照) + AndroidControlProvider(无障碍点击/滑动/输入) + res/xml/accessibility_service_config.xml
   ├─ transport/                 # :transport    lan/(PhoneHttpServer 含配对路由/recent/thumbnail) · nearby/(BLE 广播/GATT + P2P GO)
   ├─ core/runtime/              # :core:runtime LinkStatus/StatusStore · LinkLog · LinkCommand/LinkActions · 传输接口(LanNode/BleNode/P2pNode) · Net · PermissionGate
   ├─ core/storage/              # :core:storage SafFs(实现 RootFs) · ShareStore · AppSettings · PairedDevicesStore · DirectoryBrowser · ServedRoots
│  └─ core/protocol/             # :core:protocol 纯 Kotlin/JVM：VirtualPath · DTO/JsonWriter/JsonParser · HttpRange · RootFs SPI · DiscoveryProtocol · BleRendezvous · PairingCrypto/PairingServer（17 项 JUnit 单测）
└─ harmony/                      # 手机端伴侣 App（HarmonyOS 6.0+ / ArkTS，详见 harmony/README.md）
   ├─ entry/src/main/ets/phonebridge/protocol/   # 纯逻辑协议内核 + PairingKdf + TextCodec/FileIndex/StoreZip/AuditLog（31 项 Node 单测）+ PairingCrypto（cryptoFramework）
   ├─ entry/src/main/ets/phonebridge/{lan,nearby,service,storage,model,ui}/
   │                                             # TCPSocketServer HTTP/1.1 服务、UDP 发现、BLE 广播+GATT、P2P GO、长时任务+通知、PairingManager、ArkUI 四标签首页（概览/共享/电脑/设置，配对弹窗/已配对电脑）
   └─ tests/                     # 24 项 Node 协议/模型单测（run-tests.mjs）
```

## 电脑端快速开始

需要 Node.js ≥ 20。

```bash
cd packages/phonebridge-mcp
npm install
npm run build

# 1) 没有手机时：起一个模拟手机（把本地目录当作手机存储；默认自动批准配对）
npm run mock-phone -- --root ./mock-root --port 8787 --token devtoken
#   根映射：/camera → <root>/DCIM/Camera，/downloads → <root>/Download，/docs → <root>/Documents
#   仓库里已带一份演示数据：npm run mock:dev  （等价于 --root ./mock-root --port 8787 --token phonebridge-dev-token）
#   配对行为可用 --pair-mode approve|deny|manual 控制（manual 时手机端一直 pending，不会自动批准）
#   M2/M3 选项：--writes on|off（默认 off） --writable camera,downloads（根级可写） --write-mode approve|deny|manual
#             --index on|off --ttl-minutes N（到时自动停止服务）
#   界面快照：--screen on|off（默认 on；off 时 capabilities.screen=false，/v1/screen 返回 403 screen_disabled）
#   电脑操控：--control on|off（默认 on；off 时 capabilities.control=false，/v1/control 返回 403 control_disabled）

# 2) 自动化验收：会自己起 mock 手机 + 真实 MCP stdio 客户端，跑 87 项断言
npm run smoke
```

### 通过 MCP 操控 Android

1. 手机上打开「设置 → 界面快照（无障碍）→ 去开启」，启用 **PhoneBridge 界面与操控**。
2. 返回 PhoneBridge，打开「设置 → 电脑访问权限 → **允许电脑操控**」（默认关闭），并启动连接服务。若尚未授予无障碍权限，点击开关会弹出提示并跳转系统无障碍设置；授权返回后再次点击即可。
3. 按下一节配置 MCP 宿主并完成配对，然后让 Agent 按需获取快照；确定性操作不再强制逐步截图，连续操作优先合并成批次：

```json
// 1. phonebridge_screen：读取 nodes[].bounds，计算目标中心坐标
{"includeImage":true,"maxNodes":300}

// 2. phonebridge_control：点击
{"action":"tap","x":540,"y":1200}

// 滑动 / 返回
{"action":"swipe","x":540,"y":1800,"x2":540,"y2":600,"durationMs":300}
{"action":"key","key":"back"}

// 先 tap 输入框，再替换其文字
{"action":"set_text","text":"你好，来自电脑"}
```

`phonebridge_control` 由 MCP 服务器内部调用手机 `/v1/control`，不需要也不应绕过 MCP 直连。协议细节见 `docs/protocol.md` §6.17。此功能仅 Android 可用；HarmonyOS 返回 `control_unsupported`。

低延迟操作与常驻感知（电脑端编排，**未增加手机协议路由**）。Agent 操控手机时建议加载配套 skill：[`.agents/skills/phonebridge-control/SKILL.md`](.agents/skills/phonebridge-control/SKILL.md)，它会按确定性/动态场景选择短批次、减少逐步截图，并用帧号、revision 和动作有效期约束预测：

```json
// phonebridge_automate：一次调用完成多步 UI 流程，中间无需模型逐步截图/算坐标
{
  "steps":[
    {"action":"tap","target":{"desc":"Phone"}},
    {"action":"tap","target":{"desc":"Keypad"},"waitFor":{"target":{"viewId":"com.google.android.dialer:id/digits","editable":true}}},
    {"action":"set_text","target":{"viewId":"com.google.android.dialer:id/digits"},"text":"1111112299"},
    {"action":"assert","target":{"viewId":"com.google.android.dialer:id/digits","text":"1111112299"}},
    {"action":"tap","target":{"viewId":"com.google.android.dialer:id/dialpad_voice_call_button"},"commit":true,"waitFor":{"activitySuffix":".InCallActivity"}}
  ],
  "returnScreen":"never",
  "returnSnapshot":"none"
}

// 单次操作并在同一 MCP 调用里返回结果截图；returnScreen 默认 false
{"action":"tap","x":540,"y":1200,"returnScreen":true}

// phonebridge_control_batch：三次操作只取最后一张截图
{
  "actions":[
    {"action":"tap","x":540,"y":1200},
    {"action":"set_text","text":"你好","settleMs":80},
    {"action":"key","key":"back"}
  ],
  "returnScreen":"final",
  "stopOnError":true
}

// phonebridge_screen_session：启动常驻感知（默认不保留图片，降低开销）
{"action":"start","intervalMs":500,"includeImage":false,"maxNodes":300}
// → 返回 sessionId、revision、latestFrame.frameId、stateId、contextHash 与首帧节点 diff
// adaptive 默认 true；可用 minIntervalMs/maxIntervalMs 限制自适应采样范围

// 只读取电脑缓存，不向手机发起新截图请求
{"action":"status","sessionId":"screen-...","includeSnapshot":false,"historyLimit":3}

// 带语义状态/版本/有效期保护的批次；无变化轮询不会使 basedOnState 失效
{
  "sessionId":"screen-...",
  "planRevision":1,
  "basedOnState":1,
  "contextHash":"01ab...",
  "maxFrameAgeMs":1000,
  "actions":[{
    "action":"tap","x":540,"y":1200,
    "expiresAtMs":1797495900000,
    "waitFor":{"target":{"viewId":"com.example:id/ready"},"stableFrames":2,"timeoutMs":1500}
  }],
  "screenOptions":{"maxEdge":720,"maxNodes":40,"clickableOnly":true,"includeWindows":false,"nodes":"changed"},
  "returnScreen":"final"
}

// 取消后续动作（revision +1）或停止感知
{"action":"cancel","sessionId":"screen-..."}
{"action":"stop","sessionId":"screen-..."}
```

`phonebridge_automate` 支持 `tap/long_press/swipe/key/set_text/wait_for/assert`。语义目标可按 `viewId/text/desc/hint/pkg/cls` 与可点击、可编辑、启用、可见、聚焦、选中状态组合匹配；动作目标必须唯一，执行时基于最新 UI 树计算坐标。`wait_for` 和动作后的 `waitFor` 默认每 120ms 轮询纯 UI 树，`stable:true` 要求连续两次匹配且语义树一致，`stableFrames` 可指定 1..20 个连续稳定样本；`target + absent:true` 用于等待节点消失；`set_text` 会自动点击目标并等待输入焦点。成功默认只返回完成数和最终页面摘要；执行失败返回 `ok:false`、`failedStep`、错误和紧凑 UI 树，`returnScreen:on_error` 可附一张失败截图。`commit` 用于标记用户明确要求的外部副作用动作，流程不会自动重试失败动作。最后一个控制步骤没有 `waitFor` 且请求了最终截图/快照时，执行器在最终采样前等待 UI 树安静（连续两次语义一致，默认最多 800ms，`finalSettleMs:0` 关闭）并在结果里给出 `finalSettle`；树被截断时 `target_not_found`/`assertion_failed` 的错误信息会提示提高 `maxNodes`，`final` 摘要带 `nodesTruncated`。

批次/单动作可带 `settleMs`（0..10000）与通用 `waitFor`：后者支持 package/activity/activitySuffix、目标存在或消失、连续稳定帧及独立 timeout/poll。两者均在电脑端执行且可被会话 `cancel/stop` 即时中断；如果控制已发出而后条件失败或被取消，结果会明确 `controlExecuted:true`，不会误报为未执行。`settleMs` 不改变手势本身的 `durationMs`，这些字段均不进入手机协议。

预测保护包括 `basedOnFrame`（严格同一采样）、`basedOnState`（允许无变化采样）、`contextHash`（包名/Activity/方向/窗口上下文）和 `maxFrameAgeMs`。`action_expired` 默认停止后续预测链，即使 `stopOnError:false`；只有显式 `continueOnExpired:true` 才继续。`stale_frame/stale_state/context_changed/plan_stale` 始终停止。

`phonebridge_screen`、`control/control_batch` 的 `screenOptions`、`screen_session` 和 `automate` 返回快照支持 PC 端精简投影：`clickableOnly` 只返回可动作节点，`includeWindows:false` 省略窗口，`nodes:"changed"` 只返回相对该设备上一次**返回给模型**的快照所新增/变化的节点及 `removedNodes`。会话内部仍保存完整原始树，条件匹配和状态判断不受投影影响。

`phonebridge_screen_session` 在电脑端串行轮询既有 `/v1/screen`，与同一设备的批次/流程执行共用串行锁；缓存最新帧和最近 20 份节点/窗口 diff，`status` 不访问手机。`frameId` 每次采样递增，`stateId` 仅语义 UI 变化时递增，因此坐标保护可使用 `basedOnState`，不再被无变化轮询误伤。操作后的结果截图会立即推进会话帧，较旧的轮询结果不会覆盖新帧。`cancel` 无法撤回已经发出的 HTTP 手势，但会立即中断电脑端 settle/条件等待并取消关联批次/流程中尚未执行的步骤。自适应轮询默认开启：画面稳定时逐步降频，语义变化时加速，截图失败时指数退避；`intervalMs/minIntervalMs/maxIntervalMs` 与状态中的 `stableSamples/consecutiveErrors` 可观测该过程。它是低轮询开销的感知会话，**不是视频流，也尚不能检测用户真实触摸抢控**。Android 与 HarmonyOS 都可按各自既有截屏能力使用；批量手势与 UI 流程的控制步骤仍仅 Android 支持。

### 配置到 MCP 宿主

把 `phonebridge-mcp` 配进 Agent 宿主（WorkBuddy、Claude Desktop 等）的 MCP 配置。**不再需要填写令牌**：

```json
{
  "mcpServers": {
    "phone": {
      "command": "node",
      "args": ["C:/Users/你/phonebridge/packages/phonebridge-mcp/dist/index.js"]
    }
  }
}
```

首次使用时，Agent 调 `phonebridge_status` 会得到 `pairing_required`，接着调 `phonebridge_pair`：

1. 电脑自动发现手机并发起配对请求；
2. 手机前台弹出「允许这台电脑访问？」（后台/锁屏时为高优先级通知，带允许/拒绝按钮），显示电脑名和 6 位核对码；
3. Agent 把相同的核对码（如 `482 913`）告诉你，核对一致后在手机点「允许并记住」；
4. 电脑自动解密设备令牌并写入 `~/.phonebridge/config.json` 的 `credentials[]`，无需手工复制。

手机「已配对电脑」可单独解除某台电脑（不影响其他电脑）。同样配置也适用于模拟手机：首次 `phonebridge_pair` 会等到 mock 自动批准。仍支持手动方式（旧版/CI）：在 App「设置 → 开发者选项 → 手动连接与设备」复制全局令牌，写入环境变量 `PHONEBRIDGE_TOKEN` 或 `~/.phonebridge/config.json` 的 `"token"`。

**手机定位顺序**（未填 `PHONEBRIDGE_URL` 时，phonebridge-mcp 自动发现）：配对时保存的 URL 只作为地址提示，电脑会先快速检查；旧地址不可达时自动进入以下发现流程，不会把后续连接固定在旧局域网 IP。显式填写的 `PHONEBRIDGE_URL` 仍是手动覆盖。

1. **UDP 广播**（约 1.2 s）：向 `255.255.255.255:8788` 和各网卡定向广播地址发探测，手机单播回 `{phonebridge:1, deviceId, deviceName, platform, port}`；适合同一 Wi-Fi 或手机热点，拿到 IP 直接连。
2. **BLE 会合**：UDP 没有应答且电脑有蓝牙时，用 `tools/ble-scan.ps1` 扫描手机广播（Manufacturer Data `0xFFFF`，含端口 + IPv4 + idHash + P2P 就绪标志，格式见协议 §7.1）。
   - 广播带 **P2P 就绪** 标志：用 `tools/ble-gatt.ps1` 连上手机 BLE GATT，读回连接信息（`goIp`、`p2pDeviceName`、端口等）；再用 `tools/wifidirect.ps1` 按这个设备名加入手机的 Wi-Fi Direct 组，走组内 HTTP，`link.via = ble-p2p`。
   - 没有 P2P 标志：退回直接用广播里的 IP 发 HTTP，`link.via = ble`。
3. **直连 Wi-Fi P2P 兜底**：电脑没有蓝牙（或没扫到广播）时，直接调用 `tools/wifidirect.ps1` 扫描并加入名字含 `PhoneBridge` 的 P2P 组，`link.via = p2p`。手机端不要求同一 Wi-Fi / 同子网。

填了 `http://<手机IP>:8787` 则跳过上述发现直连。

**配置文件**（`~/.phonebridge/config.json`）：配对成功后 phonebridge-mcp 自动写入 `clientId` 与 `credentials[]`（每台手机一条设备令牌）。可选字段：`url`（等价 `PHONEBRIDGE_URL`）、`workspace`、`discoveryPort`、`p2p`、`bleScanner`、`p2pHelper`、`gattHelper`。环境变量 `PHONEBRIDGE_URL`、`PHONEBRIDGE_DISCOVERY_PORT`（默认 8788）、`PHONEBRIDGE_P2P`（`off` 关闭 Wi-Fi Direct 尝试）、`PHONEBRIDGE_P2P_DEVICE`（要加入的 P2P 设备名子串，默认 `PhoneBridge`）、`PHONEBRIDGE_P2P_HELPER`、`PHONEBRIDGE_GATT_HELPER`、`PHONEBRIDGE_BLE_SCANNER`（自定义 BLE 扫描命令，输出每行一个 advert JSON；默认用内置 Windows 辅助脚本）、`PHONEBRIDGE_WORKSPACE`（默认 `~/.phonebridge/workspace`）、`PHONEBRIDGE_MAX_FETCH_BYTES`（默认 512 MiB）可覆盖；`PHONEBRIDGE_TOKEN` 仍可作手动令牌使用。

### 在 WorkBuddy 里接入

1. 把上面的 JSON 写进 `~/.workbuddy/mcp.json`（Windows：`C:\Users\<你>\.workbuddy\mcp.json`；顶层字段是 `mcpServers`，不要用带点的 `.mcp.json`）。若 `command: "node"` 在 GUI 里报找不到命令，改成 node.exe 的绝对路径。
2. 打开 WorkBuddy 左侧「连接器管理」→ 右上角「自定义连接器」入口 → 找到 `phone` → 点「信任」启用（列表里看不到就重启 WorkBuddy 再看）。
3. 新开一个对话，让 Agent 调 `phonebridge_status`；若返回 `pairing_required`，再调 `phonebridge_pair` 并在手机弹窗核对 6 位码后点「允许」。之后 `phonebridge_status` 返回设备信息和根列表即接入成功。
4. 注意：**MCP 服务器不用手动启动**——WorkBuddy 在需要时自己用 stdio 拉起 `node dist/index.js` 并在会话结束时关掉；你真正要在后台跑的是「手机端服务」（真机 App，或上面的 mock 手机）。

### 暴露给 Agent 的工具

| 工具 | 说明 |
|---|---|
| `phonebridge_pair` | 发起配对并等待手机弹窗确认；返回 `paired/status/code`，批准后自动保存设备令牌；`openPage:true` 时开电脑本地配对页显示大号核对码 |
| `phonebridge_status` | 连通性、设备、能力（`index/zip/inbox/audit/writes/screen/control`）、共享根（含 `status`/`writable`，`details=true` 时含文件数/大小）、配对状态、多设备列表、临时共享到期时间、工作区路径（永远先调它；不返回令牌） |
| `phonebridge_list_dir` | 列目录，支持 `offset/limit` 分页 |
| `phonebridge_stat` | 单个条目元数据 |
| `phonebridge_search` | 按名称子串搜索（优先走手机端索引，返回 `source: index\|walk`）；可限 `root`/`kind`/`limit`/`ext`/`since`/`until`/`minSize`/`maxSize`，可 `sort=name\|mtime\|size` |
| `phonebridge_recent` | 按修改时间倒序列文件：`root`/`kind`/`ext`/`since`/`limit`；优先走索引 |
| `phonebridge_tree` | 递归目录概览：`path`/`depth`/`limitPerDir`/`maxDirs`，替代多次 `list_dir` |
| `phonebridge_thumbnail` | 返回图片缩略图（MCP image 内容块，JPEG ≤300KB）；非图片报 `not_image` |
| `phonebridge_screen` | 当前界面快照：截图 + 无障碍 UI 树；`includeImage/maxEdge/maxNodes` 控制采集，`clickableOnly/includeWindows/nodes=changed` 控制 PC 端精简输出；只读，不点击不输入 |
| `phonebridge_screen_session` | 常驻感知：`frameId/stateId/contextHash`、最新快照与 20 份 diff；默认自适应轮询，稳定降频/变化加速/错误退避；`status` 只读缓存；取消会中断关联等待 |
| `phonebridge_automate` | MCP 内闭环执行 1..50 步 UI 流程；语义目标、存在/消失条件、稳定帧、断言、自动聚焦、可取消等待及 `basedOnState/contextHash/maxFrameAgeMs`；默认不取图，失败给紧凑树 |
| `phonebridge_control` | 通过 MCP 操控 Android：`tap`/`long_press`/`swipe`/`key`/`set_text`；默认不截图，`returnScreen:true` 合并结果截图；可带 `sessionId/planRevision/basedOnFrame/basedOnState/expiresAtMs`；HarmonyOS 报 `control_unsupported` |
| `phonebridge_control_batch` | 一次调用串行执行 1..50 个已知 Android 动作；`returnScreen: never|final|each`，支持 `stopOnError`、逐动作 `settleMs`/有效期、revision、帧与语义状态检查；取消跳过未执行动作 |
| `phonebridge_read_text` | 小文本内联返回（≤1 MiB，可分段）；`encoding: auto\|utf-8\|gbk\|utf-16\|utf-16le\|utf-16be`、`lines`（1 起始行范围，如 `"1-40"`、`"10-"`）；二进制/更大文件报错并提示用 `phonebridge_fetch` |
| `phonebridge_fetch` | 单文件或 `paths[]`（≤20）流式下载到电脑工作区；默认 `ifChanged` 跳过未变文件；返回 `localPath/size/sha256/source/mime/mtimeMs` |
| `phonebridge_fetch_many` | 批量下载（≤20）到本地目录；`zip:true` 时手机端打包成 zip 再在电脑解包；返回逐项结果与失败清单 |
| `phonebridge_inbox` | `/inbox` 收件箱（手机分享到 PhoneBridge 的文件）：列出/取走/清空（清空走审批入回收站） |
| `phonebridge_push` / `phonebridge_mkdir` / `phonebridge_move` / `phonebridge_delete` | M3 写工具：默认关闭，仅根 `writable=true` 可写；提交后手机弹窗/通知审批（60 s），允许才执行；删除/清空移入 `.phonebridge-trash/<ts>/`。拒绝/超时返回 `{ok:false,status:"denied"\|"expired",message}` |
| `phonebridge_audit` | 手机端审计日志（配对、写入、删除、收件箱清空、拒绝等；内存环形 500 条，倒序，支持 `action` 前缀/`limit`） |

设计要点：`phonebridge_fetch` 把大文件/二进制落到本地工作区，Agent 之后用自己熟悉的本地文件工具处理返回的 `localPath`，而不是把字节塞进上下文。全部工具支持可选 `device` 参数（`deviceId`、设备名子串或 1 起始序号）在多台已配对手机间切换。写工具若被手机拒绝/超时返回非错误结果 `{ok:false,status,message}`，不改变手机文件。

## 手机端（Android）

产物：`android/app/build/outputs/apk/debug/app-debug.apk`（约 0.97 MB，minSdk 26 / targetSdk 36）。

重新构建：

```bash
cd android
./gradlew assembleDebug          # 需要 JDK 17+ 与 Android SDK（ANDROID_HOME 或 local.properties）
./gradlew :core:protocol:test    # 协议内核 JVM 单测（ProtocolTest 17 项 + M2M3Test 7 项）
./gradlew :feature:link:testDebugUnitTest   # HomeModel 单测（6 项）
```

模块化结构见 [`docs/architecture.md`](docs/architecture.md)：`:app`（装配壳）→ `:feature:link`（两个页面 + kit 资源）→ `:service`（编排/通知/WakeLock）→ `:transport`（lan + nearby）→ `:core:runtime` / `:core:storage` → `:core:protocol`（纯 JVM）。协议逻辑、依赖方向与禁止跨层引用规则都在该文档。

使用步骤：

1. 把 APK 传到手机安装（或 `adb install app/build/outputs/apk/debug/app-debug.apk`）。
   - **界面快照与电脑操控（Android，可选）**：App「设置 → 电脑访问权限 → 界面快照（无障碍）→ 去开启」跳到系统无障碍设置，启用「PhoneBridge 界面与操控」；返回后 `capabilities.screen=true` 即可用 `phonebridge_screen`。快照只读；若需电脑直接点击/滑动/输入，再单独打开「允许电脑操控」（默认关闭），通过 MCP 调用 `phonebridge_control`（内部走 `/v1/control`）。关闭任一项后 `capabilities.control=false`。鸿蒙端走「屏幕截图」权限（无 UI 树、无手势注入）。
2. 打开 PhoneBridge → 点「＋ 添加目录」：首次会让你授权一个存储位置（系统文件选择器，如内部存储或 SD 卡），之后在应用内的目录选择页里**勾选一个或多个目录**（点目录进入下一级，点右侧圆圈多选；「当前目录」也可直接勾选），右上角「完成」保存。可反复「＋ 添加目录」增减或换位置，已共享的目录在列表里可直接「移除」→ **启动服务**。也可以不添加任何目录直接启动，此时仅开放应用私有 `/inbox` 收件箱；运行中移除最后一个目录不会停止服务。
3. 手机与电脑连同一个 Wi-Fi（或电脑连手机热点）时可直接用。App 底部为四个标签：**概览**（服务状态、主按钮与两个汇总入口）/ **共享**（Android 管理共享目录与按根切换可写；HarmonyOS 管理「可访问的文件夹」——系统文件夹选择器添加，每个文件夹独立设置读取/写入权限：允许/询问/禁止）/ **电脑**（已配对电脑与解除配对）/ **设置**（常用访问权限、文件搜索加速、临时共享 1 小时，以及开发者选项入口）。电脑写入按文件夹的写入权限决定：允许直接写入、询问每次手机弹窗确认、禁止直接拒绝。系统分享面板可「分享到 PhoneBridge」→ 落 `/inbox` 根。可用连接地址、LAN/UDP/BLE/P2P 状态、设备信息、运行日志与审计集中在「设置 → 开发者选项」；可复制地址、当前日志或脱敏诊断信息；**无需再复制令牌**：电脑端首次调用 `phonebridge_pair` 时手机前台弹出「允许这台电脑访问？」（后台/锁屏为高优先级通知，带允许/拒绝按钮），核对 6 位码后点「允许并记住」即可。旧全局令牌收在「设置 → 开发者选项 → 手动连接与设备」，默认遮罩，仅用于旧版/mock/排障。日志里出现 `UDP 自动发现已开启：端口 8788` 表示发现服务正常。
   - **不想连同一 Wi-Fi**：无需打开任何应用内开关。Android 与 HarmonyOS 都会在服务启动时自动准备 P2P（旧版保存的关闭状态不再生效），设置页不展示传输方式开关或专用卡片。电脑优先走同一局域网的 UDP/HTTP；UDP 发现不到时自动尝试 P2P：电脑有蓝牙 → 手机 BLE 广播 + GATT 提供连接信息（日志 `BLE GATT 会合服务已开启`、`BLE GATT 已写入 P2P 连接信息`），电脑据此加入 P2P，`link.via = ble-p2p`；电脑没蓝牙 → 直接扫 P2P 加入，`link.via = p2p`。系统 Wi-Fi/蓝牙与附近设备权限仍是平台必需条件，失败会在运行日志中记录具体原因，不影响局域网连接。
4. 启动后通知栏有**常驻通知**，带「**断开连接**」按钮（通知里点一下或 App 内点「断开连接」都会停止服务、释放 WakeLock 并移除通知）；切到后台或从多任务划掉界面，服务仍继续运行。每个共享目录各是一个虚拟根：旧版单目录升级后别名仍是 `/files`，新添加的目录按文件夹名生成小写 ASCII 别名（如 `Download` → `/download`，冲突加 `-2`），App 的共享目录列表和 `phonebridge_status` 的 `roots` 会列出实际别名；范围外目录一律不可达。
5. 服务运行期间持有 `PARTIAL_WAKE_LOCK`（`PhoneBridge:link`），锁屏后 CPU 不休眠、HTTP 服务可持续响应；停止服务 / 断开连接 / 服务销毁时释放。

首次使用会请求通知权限（Android 13+）、「附近设备」权限（Android 12+，用于 BLE 广播）、「附近 Wi-Fi 设备」权限（Android 13+）或定位权限（Android 12 及以下，用于 Wi-Fi P2P）；拒绝「附近设备」只影响 BLE 与 P2P，不影响 UDP 发现和手动地址。App 只申请 SAF 读权限，不申请全盘存储权限，也不扫描附近的 BLE 设备。

## 手机端（HarmonyOS NEXT）

源码在 [`harmony/`](harmony/README.md)，是同一协议的 ArkTS 实现，**电脑端 `phonebridge-mcp` 配置不变**（同一 `PHONEBRIDGE_TOKEN`，同一组 `/v1` 接口、UDP 8788、BLE 广播 14 字节与 GATT 会合报文、P2P GO 角色），`/v1/info` 的 `platform` 为 `harmony`。

```bash
cd harmony
export DEVECO_SDK_HOME="D:/deveco/DevEco Studio/sdk"
node "D:/deveco/DevEco Studio/tools/hvigor/bin/hvigorw.js" assembleHap \
  --mode module -p product=default -p module=entry@default -p buildMode=debug --no-daemon
node tests/run-tests.mjs                    # 36 项协议/模型/权限单测
```

要点（细节、差异表与验证记录见 `harmony/README.md`）：

- **可访问范围**：共享标签 =「可访问的文件夹」——系统文件夹选择器（`DocumentSelectMode.FOLDER`，API 26 起 Phone 支持）添加文件夹并 `fileShare.persistPermission` 持久授权，
  电脑访问实时内容（不复制副本）；每个文件夹独立设置 **读取 / 写入** 权限：`允许 / 询问 / 禁止`（`allow / ask / deny`，协议 §6.14）。
  旧版「导入文件」留下的沙箱副本首次启动自动迁移为普通可访问文件夹 `/files`（读取允许、写入禁止），收件箱 `/inbox` 保留。
- **权限语义**：读「询问」= 首次访问手机弹窗确认，允许后同一电脑 2 分钟内免重复询问；写「询问」= 每次写入弹窗确认（60 秒过期）；
  「禁止」直接 403（`read_denied` / `write_denied`）。电脑端 `phonebridge-mcp` 对读请求的 `202` 待审批做透明轮询与重试，上层工具无感。
- **构建/安装**：API 24 SDK 编译通过，`compatibleSdkVersion 6.0.0(20)`（`TCPSocketServer.close` 需 API 20）；命令行产物为 unsigned HAP，
  模拟器可直接安装，真机用 DevEco 自动签名或自备证书即可。
- **后台**：长时任务 `DATA_TRANSFER` + 常驻通知（`SERVICE_INFORMATION`，展开后有「断开连接」按钮，WantAgent 带 `pbAction=stop` 拉起 EntryAbility 处理）。
- **已在 HarmonyOS 6.1.1(24) 模拟器实测**：导入 PDF → 启动服务 → `hdc fport tcp:18787 tcp:8787` 后 `curl` 逐项核对 401/200/206/415/400 `read_only`；
  PC MCP 端到端脚本 `packages/phonebridge-mcp/test/e2e-device.mjs` 9 项检查通过（status/list/stat/search/read_text/fetch+sha256）；
  通知「断开连接」停止监听；回桌面 20 s、熄屏 40 s 后仍可读文件。BLE 广播/GATT、Wi-Fi P2P 与真实跨机 UDP 发现因模拟器无对应能力/网络隔离尚未真机验证（代码已做降级并记日志）。

## 当前限制（P0，诚实清单）

- 常驻感知目前是 MCP 电脑端轮询与 diff，不是手机推送/WebRTC 视频；取消以 `sessionId + planRevision` 关联为前提，且不能中止已经发出的手势或检测手机本地真实触摸。

- **Android 端**已编译通过并跑通 33 项单测（ProtocolTest 17 + M2M3Test 7 + ControlCommandTest 3 + HomeModel 6）。**界面快照已在 Android 16（API 36）模拟器实测**：无障碍启用后 `capabilities.screen=true`、`/v1/screen` 返回 UI 树 + JPEG 截图（`maxEdge` 缩放、`includeImage=0` 仅树、`maxNodes` 截断），关闭无障碍后 `screen=false` 且返回 `403 screen_disabled`，经 MCP `phonebridge_screen` 拿到 image+text 内容块；其余 M2/M3 功能在 Android 上的运行时行为仍未经真机验证；`phonebridge_control`/`/v1/control` 已通过 JVM 参数校验测试、Android 编译与 MCP+mock 端到端测试，真实手势仍需在设备上确认，电脑侧 + 协议已用 mock 手机端到端验证。
  **HarmonyOS 端**已在 6.1.1 模拟器完成运行时验证：M1 弹窗配对全链路；**M2/M3 全链路实测**（配对 → 首页开启「允许电脑写入」→ 写入 UTF-8/GBK/UTF-16 文件并 `read_text` 校验编码/行范围 → 索引 `search/recent` source=index → `fetch_many zip` 解包 sha256 匹配 → `mkdir/move/delete` 与回收站隐藏 → 拒绝写入不落盘 → 收件箱清空 → 审计事件齐全 → 临时共享返回 `sessionExpiresAtMs`）；BLE 广播/GATT 与 Wi-Fi P2P 只经过编译与降级路径验证，未在真机跑通。**界面快照与缩略图已在模拟器实测**：截屏授权弹窗 → `capabilities.screen=true` → `/v1/screen` 返回 JPEG（前台/后台均成功）、`/v1/fs/thumbnail` 返回 JPEG（非图片 415 `not_image`、缺参 400、缺失文件 404），经 MCP `phonebridge_screen`/`phonebridge_thumbnail` 拿到 image 内容块。
- **HarmonyOS 端已实现 `phonebridge_thumbnail` 与 `phonebridge_screen`**（缩略图走 `@ohos.image` 解码压缩 JPEG ≤300KB；界面快照截图走 `screenshot.capture()` + `CUSTOM_SCREEN_CAPTURE` 用户授权），并在 6.x 模拟器实测通过。**鸿蒙端不提供 UI 树**：鸿蒙商用版已对三方应用关闭无障碍节点树查询（AccessibilityExtensionAbility 自 API 12 起废弃，新接口为系统接口，需 system_basic 级权限），故鸿蒙端 `/v1/screen` 仅返回截图，`accessibility.enabled` 恒为 `false`、`nodes` 为空；UI 树仅在 Android 端可用。**电脑操控同样仅 Android 可用**：HarmonyOS 不向三方应用开放无障碍手势注入，故 `capabilities.control=false`、`POST /v1/control` 明确返回 `403 control_unsupported`。
- **配对界面差异**：两端弹窗均提供「拒绝 / 允许并记住」，暂未提供「仅本次」；电脑本地配对页已实现（`phonebridge_pair` 的 `openPage`）；二维码/扫码配对仍未实现（HarmonyOS 扫码作为备选未做）。配对端点免鉴权，依赖单弹窗/队列上限/冷却/60 秒过期限流。
- 链路是明文 HTTP + Bearer 令牌，仅适合同一可信局域网。不要在公共 Wi-Fi 用。
- **写入按文件夹权限决定**（协议 §6.14）：`允许` 直接执行；`询问` 每次写入都要手机弹窗/通知批准（60 s 过期）；`禁止` 403。Android 端仍为「按根可写开关 + 逐次审批」；只写 App 已暴露的根，删除进 `.phonebridge-trash/` 不直接擦除。
- 只暴露 App 里选中的目录（最多 20 个，每个一个虚拟根），不读相册库、短信、通讯录等；选父目录和子目录会各自成为一个根。
- 发现与连接：UDP 广播（8788）只能穿过同一二层网段（同 Wi-Fi / 手机热点 / 同网段有线）；跨网段或被客户端隔离的 Wi-Fi（校园网/企业网常见）靠 BLE 会合 + P2P 或直连 P2P（见下），或手动地址。BLE/GATT 需要手机开蓝牙并授予「附近设备」权限、电脑有蓝牙适配器（**本开发机无蓝牙**，PC 侧 BLE 扫描/GATT 只用假辅助程序验证过链路；真实 Windows 脚本只验证了语法、类型加载与“无蓝牙”失败路径）；mDNS 还没做（P1）。
- Wi-Fi P2P 的边界：PC 侧目前只支持 Windows，且网卡驱动要暴露 `Microsoft Wi-Fi Direct Virtual Adapter`（本机 TP-LINK USB 网卡已确认存在该虚拟适配器，`wifidirect.ps1 -Action check` 通过；**真机加入 Android 组尚未实测**）；**电脑只有一块无线网卡时，加入 P2P 组期间可能断开原 Wi-Fi/热点**（P2P 组不提供外网，WorkBuddy 需要联网的话请先给电脑插网线，或用手机 USB 共享网络）；Android 端 `createGroup` 的权限/并发行为各厂商 ROM 可能有差异（Android 13+ 需「附近 Wi-Fi 设备」权限，Android 12 及以下需定位权限并打开定位），失败只记日志，不影响同一 Wi-Fi / 热点使用。
- BLE 广播携带的是发起广播时的 IPv4，手机切网（Wi-Fi ↔ 热点）后要重启服务刷新。
- BLE GATT 会合特征无需配对即可读，附近任何 BLE 设备都能读到 `goIp`、`ssid`、`p2pDeviceName`、`deviceName`；其中不放 P2P 密码、不放 HTTP 令牌。手机端 BLE 广播/GATT 与电脑端真实 BLE 加入的全链路**尚未在真机上实测**。
- 手机锁屏/切后台后，部分 ROM 会冻结 App 进程（表现为端口可握手但 HTTP 不响应），需在系统设置里允许后台运行、电池设为无限制。
- 手机端权限被系统回收、App 被强行停止后需手动重启服务；个别国产 ROM 需要把 PhoneBridge 加入电池优化白名单。

## 路线图

- **P0 补充（已完成）**：三通道发现 + 连接——① UDP 广播（8788）；② BLE 会合：可连接广播（Manufacturer Data `0xFFFF`，14 字节，flags bit1=P2P 就绪）+ 只读 GATT 特征（Service `6e2f8a10-…-50484f4e454c` / Char `6e2f8a11-…-50484f4e454c`，JSON 给出 `goIp/p2pDeviceName/ssid`）→ 用 GATT 的 `p2pDeviceName` 加入 P2P（`via=ble-p2p`）；③ 直连 P2P 兜底（`via=p2p`）；Wi-Fi P2P 由手机 `WifiP2pManager.createGroup` 做组所有者 `192.168.49.1`，PC 端 `tools/wifidirect.ps1` 加 `tools/ble-gatt.ps1`。见协议 §7.1.1、§7.2。`PHONEBRIDGE_URL` 可省略。
- **P3**：LocalOnlyHotspot 兜底、USB(adb)、Linux/macOS 的 P2P 加入辅助程序、iOS（仅前台 + LAN/热点）。
- **P1**：QR 扫码配对（X25519 + 6 位核对码）、HTTPS/WSS + 证书固定、mDNS（`_phonebridge._tcp`）作为广播的补充、`phonebridged` 守护进程从 MCP 进程拆出（多 Agent 共享连接、宿主重启不掉线）、npm 发布。
- **P2（M2/M3 已实现）**：手机端搜索索引、`read_text` 编码/行范围、`fetch_many`/zip、`/inbox` 系统分享、临时共享（1 小时自动停）、电脑本地配对页；写工具（`push/mkdir/move/delete`）默认关闭、按根授权、手机弹窗确认、回收站；多设备；审计日志。
- **P4**：iOS 伴侣（仅前台 + LAN/热点）、媒体库/剪贴板等扩展权限包。
