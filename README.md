# PhoneBridge（P0）

把手机变成电脑上 Agent 的「文件外设」：手机装一个伴侣 App，电脑上的 MCP 服务器 `phonebridge-mcp` 通过同一 Wi-Fi 连到手机，把手机文件夹包装成 `phonebridge_*` 工具（只读）。协议见 [`docs/protocol.md`](docs/protocol.md)。

> **P0 范围**：同 LAN + HTTP + Bearer 令牌 + 只读。TLS/配对、写操作、mDNS、Wi-Fi Direct、热点/USB 都在后续阶段（见文末路线图），当前代码已按「传输层可替换、守护进程边界独立」组织。

## 目录

```
phonebridge/
├─ docs/protocol.md              # 协议 v0.1 规范 + MCP 工具表
├─ docs/architecture.md          # App 代码模块架构（7 个 Gradle 模块 / 分层 / 依赖规则 / 迁移顺序）
├─ packages/phonebridge-mcp/           # 电脑端：MCP 服务器（TypeScript）+ 模拟手机
│  ├─ src/index.ts               # stdio 入口（MCP 宿主拉起）
│  ├─ src/server.ts              # 6 个 phonebridge_* 工具
│  ├─ src/link/link.ts           # 链路层（P1 拆成 phonebridged 的部分）
│  ├─ src/workspace.ts           # 落盘、sha256、工作区边界
│  ├─ src/mock-phone.ts          # 模拟手机（同协议的本地目录实现）
│  └─ test/smoke.mjs             # 端到端 smoke 测试（23 项断言）
└─ android/                      # 手机端伴侣 App（Kotlin + Jetpack Compose，7 个 Gradle 模块）
   ├─ app/                       # :app          Application/AppGraph 手工装配 · 权限/主题/图标 · Manifest 合并
   ├─ feature/link/              # :feature:link Compose UI：Home(MainActivity + HomeRoute/HomeScreen + HomeModel) + Picker(DirectoryPickerActivity + Route/Screen + DirectoryPickerState) + kit(Theme/EdgeToEdge)
   ├─ service/                   # :service      LinkService(薄壳) · LinkOrchestrator · LinkNotification · WakeLockHolder · DeviceIdentity · LinkHost
   ├─ transport/                 # :transport    lan/(PhoneHttpServer + UDP DiscoveryResponder) · nearby/(BLE 广播/GATT + P2P GO)
   ├─ core/runtime/              # :core:runtime LinkStatus/StatusStore · LinkLog · LinkCommand/LinkActions · 传输接口(LanNode/BleNode/P2pNode) · Net · PermissionGate
   ├─ core/storage/              # :core:storage SafFs(实现 RootFs) · ShareStore · AppSettings · DirectoryBrowser · ServedRoots
   └─ core/protocol/             # :core:protocol 纯 Kotlin/JVM：VirtualPath · DTO/JsonWriter · HttpRange · RootFs SPI · DiscoveryProtocol · BleRendezvous（+ 13 项 JUnit 单测）
```

## 电脑端快速开始

需要 Node.js ≥ 20。

```bash
cd packages/phonebridge-mcp
npm install
npm run build

# 1) 没有手机时：起一个模拟手机（把本地目录当作手机存储）
npm run mock-phone -- --root ./mock-root --port 8787 --token devtoken
#   根映射：/camera → <root>/DCIM/Camera，/downloads → <root>/Download，/docs → <root>/Documents
#   仓库里已带一份演示数据：npm run mock:dev  （等价于 --root ./mock-root --port 8787 --token phonebridge-dev-token）

# 2) 自动化验收：会自己起 mock 手机 + 真实 MCP stdio 客户端，跑 23 项断言
npm run smoke
```

### 配置到 MCP 宿主

把 `phonebridge-mcp` 配进 Agent 宿主（WorkBuddy、Claude Desktop 等）的 MCP 配置。两种配置方式任选：

**A. 环境变量**

```json
{
  "mcpServers": {
    "phone": {
      "command": "node",
      "args": ["C:/Users/你/phonebridge/packages/phonebridge-mcp/dist/index.js"],
      "env": {
        "PHONEBRIDGE_TOKEN": "手机 App 上显示的 32 位令牌"
      }
    }
  }
}
```

`PHONEBRIDGE_URL` 是**可选的**。不填时 phonebridge-mcp 按下面的顺序找到手机：

1. **UDP 广播**（约 1.2 s）：向 `255.255.255.255:8788` 和各网卡定向广播地址发探测，手机单播回 `{phonebridge:1, deviceId, deviceName, platform, port}`；适合同一 Wi-Fi 或手机热点，拿到 IP 直接连。
2. **BLE 会合**：UDP 没有应答且电脑有蓝牙时，用 `tools/ble-scan.ps1` 扫描手机广播（Manufacturer Data `0xFFFF`，含端口 + IPv4 + idHash + P2P 就绪标志，格式见协议 §7.1）。
   - 广播带 **P2P 就绪** 标志：用 `tools/ble-gatt.ps1` 连上手机 BLE GATT，读回连接信息（`goIp`、`p2pDeviceName`、端口等）；再用 `tools/wifidirect.ps1` 按这个设备名加入手机的 Wi-Fi Direct 组，走组内 HTTP，`link.via = ble-p2p`。
   - 没有 P2P 标志：退回直接用广播里的 IP 发 HTTP，`link.via = ble`。
3. **直连 Wi-Fi P2P 兜底**：电脑没有蓝牙（或没扫到广播）时，直接调用 `tools/wifidirect.ps1` 扫描并加入名字含 `PhoneBridge` 的 P2P 组，`link.via = p2p`。手机端不要求同一 Wi-Fi / 同子网。

填了 `http://<手机IP>:8787` 则跳过上述发现直连。令牌在所有模式下都要填一次。`phonebridge_status` 的 `link.via` 显示实际用的方式：`configured` / `udp` / `ble-p2p` / `ble` / `p2p`。

**B. 配置文件**（`~/.phonebridge/config.json`，GUI 宿主里更方便；环境变量优先于文件）

```json
{ "token": "..." }
```

可选：`PHONEBRIDGE_URL`、`PHONEBRIDGE_DISCOVERY_PORT`（默认 8788）、`PHONEBRIDGE_P2P`（`off` 关闭 Wi-Fi Direct 尝试）、`PHONEBRIDGE_P2P_DEVICE`（要加入的 P2P 设备名子串，默认 `PhoneBridge`）、`PHONEBRIDGE_P2P_HELPER`（替换 P2P 辅助命令）、`PHONEBRIDGE_GATT_HELPER`（替换 BLE GATT 读取命令）、`PHONEBRIDGE_BLE_SCANNER`（自定义 BLE 扫描命令，输出每行一个 advert JSON；默认用内置 Windows 辅助脚本）、`PHONEBRIDGE_WORKSPACE`（默认 `~/.phonebridge/workspace`）、`PHONEBRIDGE_MAX_FETCH_BYTES`（默认 512 MiB）。

### 在 WorkBuddy 里接入

1. 把上面的 JSON 写进 `~/.workbuddy/mcp.json`（Windows：`C:\Users\<你>\.workbuddy\mcp.json`；顶层字段是 `mcpServers`，不要用带点的 `.mcp.json`）。若 `command: "node"` 在 GUI 里报找不到命令，改成 node.exe 的绝对路径。
2. 打开 WorkBuddy 左侧「连接器管理」→ 右上角「自定义连接器」入口 → 找到 `phone` → 点「信任」启用（列表里看不到就重启 WorkBuddy 再看）。
3. 新开一个对话，让 Agent 调 `phonebridge_status` / `phonebridge_list_dir`；返回设备信息和根列表即接入成功。
4. 注意：**MCP 服务器不用手动启动**——WorkBuddy 在需要时自己用 stdio 拉起 `node dist/index.js` 并在会话结束时关掉；你真正要在后台跑的是「手机端服务」（真机 App，或上面的 mock 手机）。

切到真机时，只需填 `PHONEBRIDGE_TOKEN`（App 界面上的令牌）；`PHONEBRIDGE_URL` 留空走自动发现，或填 `http://<手机IP>:8787` 直连。

### 暴露给 Agent 的工具

| 工具 | 说明 |
|---|---|
| `phonebridge_status` | 连通性、设备、共享根、工作区路径（永远先调它；不返回令牌） |
| `phonebridge_list_dir` | 列目录，支持 `offset/limit` 分页 |
| `phonebridge_stat` | 单个条目元数据 |
| `phonebridge_search` | 按名称子串搜索（可限 `root`/`kind`/`limit`，手机端有超时与节点上限） |
| `phonebridge_read_text` | 小文本内联返回（≤1 MiB，可分段）；二进制或更大文件报错并提示用 `phonebridge_fetch` |
| `phonebridge_fetch` | 流式下载到电脑工作区，返回 `{localPath,size,sha256,source}`；`dest` 限于工作区内 |

设计要点：`phonebridge_fetch` 把大文件/二进制落到本地工作区，Agent 之后用自己熟悉的本地文件工具处理返回的 `localPath`，而不是把字节塞进上下文。

## 手机端（Android）

产物：`android/app/build/outputs/apk/debug/app-debug.apk`（约 0.97 MB，minSdk 26 / targetSdk 36）。

重新构建：

```bash
cd android
./gradlew assembleDebug          # 需要 JDK 17+ 与 Android SDK（ANDROID_HOME 或 local.properties）
./gradlew :core:protocol:test    # 协议内核 JVM 单测（13 项）
```

模块化结构见 [`docs/architecture.md`](docs/architecture.md)：`:app`（装配壳）→ `:feature:link`（两个页面 + kit 资源）→ `:service`（编排/通知/WakeLock）→ `:transport`（lan + nearby）→ `:core:runtime` / `:core:storage` → `:core:protocol`（纯 JVM）。协议逻辑、依赖方向与禁止跨层引用规则都在该文档。

使用步骤：

1. 把 APK 传到手机安装（或 `adb install app/build/outputs/apk/debug/app-debug.apk`）。
2. 打开 PhoneBridge → 点「＋ 添加目录」：首次会让你授权一个存储位置（系统文件选择器，如内部存储或 SD 卡），之后在应用内的目录选择页里**勾选一个或多个目录**（点目录进入下一级，点右侧圆圈多选；「当前目录」也可直接勾选），右上角「完成」保存。可反复「＋ 添加目录」增减或换位置，已共享的目录在列表里可直接「移除」→ **启动服务**。
3. 手机与电脑连同一个 Wi-Fi（或电脑连手机热点）时可直接用。App 界面会显示局域网地址、Wi-Fi P2P 地址（`http://192.168.49.1:8787 ← P2P 直连`）和令牌；MCP 配置里填 `PHONEBRIDGE_TOKEN` 即可自动发现，发现不了再手动填 `PHONEBRIDGE_URL`。日志里出现 `UDP 自动发现已开启：端口 8788` 表示发现服务正常。
   - **不想连同一 Wi-Fi**：保持 App 里「Wi-Fi P2P 直连」开关打开（默认开启），启动后状态行显示 `Wi-Fi P2P：已开启 · … · 192.168.49.1`。UDP 发现不到时：电脑有蓝牙 → 手机 BLE 广播 + GATT 提供连接信息（日志 `BLE GATT 会合服务已开启`、`BLE GATT 已写入 P2P 连接信息`），电脑据此加入 P2P，`link.via = ble-p2p`；电脑没蓝牙 → 直接扫 P2P 加入，`link.via = p2p`。无需改 MCP 配置。
4. 启动后通知栏有**常驻通知**，带「**断开连接**」按钮（通知里点一下或 App 内点「断开连接」都会停止服务、释放 WakeLock 并移除通知）；切到后台或从多任务划掉界面，服务仍继续运行。每个共享目录各是一个虚拟根：旧版单目录升级后别名仍是 `/files`，新添加的目录按文件夹名生成小写 ASCII 别名（如 `Download` → `/download`，冲突加 `-2`），App 的共享目录列表和 `phonebridge_status` 的 `roots` 会列出实际别名；范围外目录一律不可达。
5. 服务运行期间持有 `PARTIAL_WAKE_LOCK`（`PhoneBridge:link`），锁屏后 CPU 不休眠、HTTP 服务可持续响应；停止服务 / 断开连接 / 服务销毁时释放。

首次使用会请求通知权限（Android 13+）、「附近设备」权限（Android 12+，用于 BLE 广播）、「附近 Wi-Fi 设备」权限（Android 13+）或定位权限（Android 12 及以下，用于 Wi-Fi P2P）；拒绝「附近设备」只影响 BLE 与 P2P，不影响 UDP 发现和手动地址。App 只申请 SAF 读权限，不申请全盘存储权限，也不扫描附近的 BLE 设备。

## 当前限制（P0，诚实清单）

- **Android App 已编译通过，但尚未在真机/模拟器上跑过运行时验证**（本机没有可用的真机与 AVD）；电脑侧 + 协议已用 mock 手机端到端验证。
- 链路是明文 HTTP + Bearer 令牌，仅适合同一可信局域网。不要在公共 Wi-Fi 用。
- 只读；没有写/删除/新建接口（会返回 `read_only`）。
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
- **P2**：写工具（`push/mkdir/move/delete`）默认关闭，手机端机主弹窗确认；进度通知；多设备；审计日志。
- **P4**：iOS 伴侣（仅前台 + LAN/热点）、媒体库/剪贴板等扩展权限包。
