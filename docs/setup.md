# 安装与接入

本文覆盖：电脑端 MCP 配置、配对、手机定位与发现、配置文件与环境变量、WorkBuddy 接入，以及 Android / HarmonyOS 手机端的构建与使用。项目总览与架构见 [`../README.md`](../README.md)，协议见 [`protocol.md`](protocol.md)。

## 模拟手机（mock-phone）

没有真机时，`mock-phone` 把本地目录当作手机存储，并实现同一份协议（配对、索引、zip、收件箱、写入审批、审计、快照、操控、H.264 投屏）。

```bash
cd packages/phonebridge-mcp
npm run build
npm run mock:dev                 # 等价 --root ./mock-root --port 8787 --token phonebridge-dev-token
# 或手动指定：
npm run mock-phone -- --root ./mock-root --port 8787 --token devtoken
```

- 根映射：`/camera` → `<root>/DCIM/Camera`，`/downloads` → `<root>/Download`，`/docs` → `<root>/Documents`；仓库自带演示数据在 `mock-root/`。
- 配对行为：`--pair-mode approve|deny|manual`（`manual` 时手机端一直 pending，不会自动批准）。
- M2/M3：`--writable`（全部普通根可写，默认免审批）、`--security-rules '<JSON数组>'`（路径规则，如 `[{"path":"/docs/private","read":"allow","write":"ask","delete":"deny"}]`）、`--write-mode approve|deny|manual`（模拟询问审批结果）、`--index on|off`、`--ttl-minutes N`（到时自动停止服务）。
- 界面与操控：`--screen on|off`（默认 on；off 时 `capabilities.screen=false`，`/v1/screen` 返回 403 `screen_disabled`）；`--control on|off`（默认 on；off 时 `capabilities.control=false`，`/v1/control` 返回 403 `control_disabled`）；`--cast on|off`（默认 on；off 时 `capabilities.cast=false`，`/v1/cast/stream` 返回 403 `cast_disabled`）。

## 电脑端配置到 MCP 宿主

把 `phonebridge-mcp` 配进 Agent 宿主（WorkBuddy、Claude Desktop 等）的 MCP 配置。**不需要填写令牌**：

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

## 手机定位顺序

未填 `PHONEBRIDGE_URL` 时，`phonebridge-mcp` 自动发现。配对时保存的 URL 只作为地址提示，电脑会先快速检查；旧地址不可达时自动进入以下发现流程，不会把后续连接固定在旧局域网 IP。显式填写的 `PHONEBRIDGE_URL` 仍是手动覆盖。

1. **UDP 广播**（约 1.2 s）：向 `255.255.255.255:8788` 和各网卡定向广播地址发探测，手机单播回 `{phonebridge:1, deviceId, deviceName, platform, port}`；适合同一 Wi-Fi 或手机热点，拿到 IP 直接连。
2. **BLE 会合**：UDP 没有应答且电脑有蓝牙时，用 `tools/ble-scan.ps1` 扫描手机广播（Manufacturer Data `0xFFFF`，含端口 + IPv4 + idHash + P2P 就绪标志，格式见协议 §7.1）。
   - 广播带 **P2P 就绪** 标志：用 `tools/ble-gatt.ps1` 连上手机 BLE GATT，读回连接信息（`goIp`、`p2pDeviceName`、端口等）；再用 `tools/wifidirect.ps1` 按这个设备名加入手机的 Wi-Fi Direct 组，走组内 HTTP，`link.via = ble-p2p`。
   - 没有 P2P 标志：退回直接用广播里的 IP 发 HTTP，`link.via = ble`。
3. **直连 Wi-Fi P2P 兜底**：电脑没有蓝牙（或没扫到广播）时，直接调用 `tools/wifidirect.ps1` 扫描并加入名字含 `PhoneBridge` 的 P2P 组，`link.via = p2p`。手机端不要求同一 Wi-Fi / 同子网。

填了 `http://<手机IP>:8787` 则跳过上述发现直连。

## 配置文件与环境变量

配置文件 `~/.phonebridge/config.json`：配对成功后 `phonebridge-mcp` 自动写入 `clientId` 与 `credentials[]`（每台手机一条设备令牌）。可选字段：`url`（等价 `PHONEBRIDGE_URL`）、`workspace`、`discoveryPort`、`p2p`、`bleScanner`、`p2pHelper`、`gattHelper`。

| 环境变量 | 作用 / 默认值 |
|---|---|
| `PHONEBRIDGE_URL` | 显式指定手机地址，跳过发现 |
| `PHONEBRIDGE_DISCOVERY_PORT` | UDP 发现端口，默认 8788 |
| `PHONEBRIDGE_P2P` | `off` 关闭 Wi-Fi Direct 尝试 |
| `PHONEBRIDGE_P2P_DEVICE` | 要加入的 P2P 设备名子串，默认 `PhoneBridge` |
| `PHONEBRIDGE_P2P_HELPER` / `PHONEBRIDGE_GATT_HELPER` | 自定义 PowerShell 辅助脚本路径 |
| `PHONEBRIDGE_BLE_SCANNER` | 自定义 BLE 扫描命令，输出每行一个 advert JSON；默认用内置 Windows 辅助脚本 |
| `PHONEBRIDGE_WORKSPACE` | 电脑本地落盘目录，默认 `~/.phonebridge/workspace` |
| `PHONEBRIDGE_MAX_FETCH_BYTES` | 单文件下载上限，默认 512 MiB |
| `PHONEBRIDGE_TOKEN` | 手动令牌（旧版 / CI 兜底） |

## 在 WorkBuddy 里接入

1. 把上面的 JSON 写进 `~/.workbuddy/mcp.json`（Windows：`C:\Users\<你>\.workbuddy\mcp.json`；顶层字段是 `mcpServers`，不要用带点的 `.mcp.json`）。若 `command: "node"` 在 GUI 里报找不到命令，改成 node.exe 的绝对路径。
2. 打开 WorkBuddy 左侧「连接器管理」→ 右上角「自定义连接器」入口 → 找到 `phone` → 点「信任」启用（列表里看不到就重启 WorkBuddy 再看）。
3. 新开一个对话，让 Agent 调 `phonebridge_status`；若返回 `pairing_required`，再调 `phonebridge_pair` 并在手机弹窗核对 6 位码后点「允许」。之后 `phonebridge_status` 返回设备信息和根列表即接入成功。
4. 注意：**MCP 服务器不用手动启动**——WorkBuddy 在需要时自己用 stdio 拉起 `node dist/index.js` 并在会话结束时关掉；你真正要在后台跑的是「手机端服务」（真机 App，或 mock 手机）。
5. 投屏时只需在手机 App 打开「实时投屏」功能开关，再让 Agent「打开投屏」。`phonebridge_cast_start` 会触发系统授权并等待同意，然后返回本机 Viewer 地址；配套 skill 会指示 Agent 立即将其作为网页预览打开到右侧结果区。Viewer 需要支持 WebCodecs 的新版 Chromium 内核。MCP stdio 进程退出时 Viewer 也会结束。

## 安装配套 skill 到 Agent

`skills/phonebridge-control` 是 `phonebridge-mcp` 的配套 Agent skill（操控手机时优先走短批次、少截图）。它的**源头**在仓库里，但**安装目标**是用户级 skill 目录——这样才与项目解耦、在任何项目和会话里都生效。推荐在配置完 MCP 之后装：

```bash
node skills/install-skill.mjs                      # 复制到 ~/.workbuddy/skills/phonebridge-control
node skills/install-skill.mjs --link               # 开发期用：建目录链接指向仓库源，改源即时生效（Windows 为 junction，无需管理员权限）
cd packages/phonebridge-mcp && npm run install:skill  # 等价入口
```

其他宿主：加 `--claude` 同时装到 `~/.claude/skills/`；加 `--target <skills根目录>` 装到任意位置（可重复）。改完 skill 后复制方式需重跑一次脚本，`--link` 方式不用。

校验：

```bash
ls -l ~/.workbuddy/skills/phonebridge-control/SKILL.md   # 用户级目录里有这份文件
```

## 手机端（Android）

产物：`android/app/build/outputs/apk/debug/app-debug.apk`（minSdk 26 / targetSdk 36）。

```bash
cd android
./gradlew assembleDebug          # 需要 JDK 17+ 与 Android SDK（ANDROID_HOME 或 local.properties）
./gradlew :core:protocol:test    # 协议内核 JVM 单测（ProtocolTest 17 + M2M3Test 7 + ControlCommandTest 3 + CastProtocolTest 2 + FileSecurityRuleTest 2，共 31 项）
./gradlew :feature:link:testDebugUnitTest   # HomeModel 单测（6 项）
```

模块化结构见 [`architecture.md`](architecture.md)：`:app`（装配壳）→ `:feature:link`（页面 + kit 资源）→ `:service`（编排/通知/WakeLock）→ `:transport`（lan + nearby）→ `:core:runtime` / `:core:storage` → `:core:protocol`（纯 JVM）。依赖方向与禁止跨层引用规则都在该文档。

使用步骤：

1. 把 APK 传到手机安装（或 `adb install app/build/outputs/apk/debug/app-debug.apk`）。
   - **实时投屏（可选）**：App「设置 → 电脑访问权限 → 实时投屏」是持久功能允许开关，打开时不会弹权限或开始采集。Agent 调 `phonebridge_cast_start` 后才触发 MediaProjection 授权并等待用户同意，随后通过 `MediaProjection → MediaCodec H.264` 出流；关闭功能开关会停止当前投屏并令 `capabilities.cast=false`。
   - **界面快照与电脑操控（可选）**：App「设置 → 电脑访问权限 → 界面快照（无障碍）→ 去开启」跳到系统无障碍设置，启用「PhoneBridge 界面与操控」；返回后 `capabilities.screen=true` 即可用 `phonebridge_screen`。快照只读；若需电脑直接点击/滑动/输入，再单独打开「允许电脑操控」（默认关闭），通过 MCP 调用 `phonebridge_control`（内部走 `/v1/control`）。关闭任一项后 `capabilities.control=false`。
2. 打开 PhoneBridge → 点「＋ 添加目录」：首次会让你授权一个存储位置（系统文件选择器，如内部存储或 SD 卡），之后在应用内的目录选择页里**勾选一个或多个目录**（点目录进入下一级，点右侧圆圈多选；「当前目录」也可直接勾选），右上角「完成」保存。可反复「＋ 添加目录」增减或换位置，已共享的目录在列表里可直接「移除」→ **启动服务**。也可以不添加任何目录直接启动，此时仅开放应用私有 `/inbox` 收件箱；运行中移除最后一个目录不会停止服务。
3. 手机与电脑连同一个 Wi-Fi（或电脑连手机热点）时可直接用。App 底部五个标签：
   - **概览**：服务状态、主按钮与两个汇总入口；
   - **共享**：管理共享目录与按根切换可写，可写目录默认免审批；
   - **电脑**：已配对电脑与解除配对；
   - **安全**：按共享虚拟路径配置读取 / 写入 / 删除规则，首条命中，支持允许 / 询问 / 禁止；可通过「选择目录 / 文件」在已共享目录内逐级浏览并选择当前目录或具体文件；
   - **设置**：常用访问权限、文件搜索加速、临时共享 1 小时，以及开发者选项入口。
   系统分享面板可「分享到 PhoneBridge」→ 落 `/inbox` 根。连接地址、LAN/UDP/BLE/P2P 状态、设备信息、运行日志与审计集中在「设置 → 开发者选项」；可复制地址、当前日志或脱敏诊断信息。旧全局令牌收在「设置 → 开发者选项 → 手动连接与设备」，默认遮罩，仅用于旧版/mock/排障。
   - **不想连同一 Wi-Fi**：无需打开任何应用内开关。服务启动时自动准备 P2P（旧版保存的关闭状态不再生效）。电脑优先走同一局域网的 UDP/HTTP；UDP 发现不到时自动尝试 P2P：电脑有蓝牙 → 手机 BLE 广播 + GATT 提供连接信息（`link.via = ble-p2p`）；电脑没蓝牙 → 直接扫 P2P 加入（`link.via = p2p`）。系统 Wi-Fi/蓝牙与附近设备权限仍是平台必需条件，失败会在运行日志记录原因，不影响局域网连接。
4. 启动后通知栏有**常驻通知**，带「**断开连接**」按钮（通知里点一下或 App 内点「断开连接」都会停止服务、释放 WakeLock 并移除通知）；切到后台或从多任务划掉界面，服务仍继续运行。每个共享目录各是一个虚拟根：旧版单目录升级后别名仍是 `/files`，新添加的目录按文件夹名生成小写 ASCII 别名（如 `Download` → `/download`，冲突加 `-2`），App 的共享目录列表和 `phonebridge_status` 的 `roots` 会列出实际别名；范围外目录一律不可达。
5. 服务运行期间持有 `PARTIAL_WAKE_LOCK`（`PhoneBridge:link`），锁屏后 CPU 不休眠、HTTP 服务可持续响应；停止服务 / 断开连接 / 服务销毁时释放。

首次使用会请求通知权限（Android 13+）、「附近设备」权限（Android 12+，用于 BLE 广播）、「附近 Wi-Fi 设备」权限（Android 13+）或定位权限（Android 12 及以下，用于 Wi-Fi P2P）；拒绝「附近设备」只影响 BLE 与 P2P，不影响 UDP 发现和手动地址。

权限说明：App 只申请 SAF 读权限，不申请全盘存储权限，也不扫描附近的 BLE 设备。

## 手机端（HarmonyOS NEXT）

源码在 [`harmony/`](../harmony/README.md)，是同一协议的 ArkTS 实现，**电脑端 `phonebridge-mcp` 配置不变**（同一 `PHONEBRIDGE_TOKEN`，同一组 `/v1` 接口、UDP 8788、BLE 广播 14 字节与 GATT 会合报文、P2P GO 角色），`/v1/info` 的 `platform` 为 `harmony`。

```bash
cd harmony
node tests/run-tests.mjs                    # 40 项协议/模型/权限/文件安全单测
# 构建 HAP（DevEco 实际安装路径通常为 C:/Program Files/Huawei/DevEco Studio）
node "C:/Program Files/Huawei/DevEco Studio/tools/hvigor/bin/hvigorw.js" assembleHap \
  --mode module -p product=default -p module=entry@default -p buildMode=debug --no-daemon
```

要点（细节、差异表与验证记录见 [`harmony/README.md`](../harmony/README.md)）：

- **可访问范围**：共享标签 =「可访问的文件夹」——系统文件夹选择器（`DocumentSelectMode.FOLDER`，API 26 起 Phone 支持）添加文件夹并 `fileShare.persistPermission` 持久授权，电脑访问实时内容（不复制副本）。每个文件夹独立设置 **读取 / 写入** 权限：`允许 / 询问 / 禁止`（`allow / ask / deny`，协议 §6.14）。旧版「导入文件」留下的沙箱副本首次启动自动迁移为普通可访问文件夹 `/files`（读取允许、写入禁止），收件箱 `/inbox` 保留。
- **权限语义**：共享根下所有层级的子目录继承同一权限。读「询问」= 首次访问手机弹窗确认，允许后同一电脑 2 分钟内免重复询问；写「允许」默认全部免审批，写「询问」保留新建免审批、覆盖/移动/删除询问的兼容行为。「安全 → 文件安全」的路径规则优先于目录默认档位，命中后按读取/写入/删除各自决策；根级禁止不可被路径规则越过。电脑端 `phonebridge-mcp` 对读请求的 `202` 待审批做透明轮询与重试，上层工具无感。
- **构建/安装**：API 24 SDK 编译通过，`compatibleSdkVersion 6.0.0(20)`（`TCPSocketServer.close` 需 API 20）；投屏包含 C++ Native 库 `libphonebridge_cast.so`，构建需 SDK Native/CMake 组件。命令行产物为 unsigned HAP，模拟器可直接安装，真机用 DevEco 自动签名或自备证书。安装：`hdc install -r`（若报 `sign info inconsistent` 先卸载旧包）。
- **实时投屏**：Native `AVScreenCapture + Surface VideoEncoder` 连续输出 H.264，启动采集时由系统请求授权；不调用截图接口。电脑 Viewer 与 Android 相同，但 HarmonyOS 不提供画面内手势操控。当前仅完成编译与协议单测，真实视频流需在设备上验证。
- **后台保活**：长时任务 `DATA_TRANSFER` + 常驻通知（`SERVICE_INFORMATION`，展开后有「断开连接」按钮，WantAgent 带 `pbAction=stop` 拉起 EntryAbility 处理）。
- **差异**：HarmonyOS 端不提供 UI 树与手势注入（三方应用无对应系统 API），`/v1/screen` 仅截图、`capabilities.control=false`；详见 [`limitations.md`](limitations.md)。

已在 HarmonyOS 6.1.1(24) 模拟器实测：M1 弹窗配对、M2/M3 全链路（读写编码、索引搜索、zip、收件箱、回收站、审计）、截屏与缩略图、`hdc fport tcp:18787 tcp:8787` 后的 401/200/206/415/400；PC 侧 `test/e2e-device.mjs` 9 项检查通过。BLE 广播/GATT 与 Wi-Fi P2P 未在真机验证。
