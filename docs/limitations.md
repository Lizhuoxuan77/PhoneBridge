# 当前限制与路线图

诚实清单。哪些是真机验证过的、哪些只是模拟器 / mock 验证、哪些还没做，都写在这里。

## 还没做 / 已知边界

### 功能边界

- 常驻感知是 MCP 电脑端轮询与 diff，**不是视频流**；实时投屏由独立的 `/v1/cast/stream` H.264 长连接提供。常驻感知取消以 `sessionId + planRevision` 关联为前提，且不能中止已经发出的手势或检测手机本地真实触摸。
- **实时投屏当前边界**：无音频、不录像；Viewer 依赖新版 Chromium 的 WebCodecs H.264 解码能力，旧浏览器不能使用。每部手机同时一路视频，画面变化帧率受编码器与设备负载影响。Android 功能开关只负责允许 MCP 请求，每次新会话都会走 MediaProjection 授权流程，具体确认界面由系统决定；HarmonyOS Native 采集/编码已通过编译，真流仍待设备验证。手机到电脑仍是可信局域网明文 HTTP，Viewer 仅监听 `127.0.0.1` 并使用随机会话凭证。
- **HarmonyOS 不提供 UI 树与手势注入**：鸿蒙商用版已对三方应用关闭无障碍节点树查询（`AccessibilityExtensionAbility` 自 API 12 起废弃，新接口为系统接口，需 `system_basic` 级权限），也没有对三方开放无障碍手势注入。故鸿蒙端 `/v1/screen` 仅返回截图，`accessibility.enabled` 恒为 `false`、`nodes` 为空；`capabilities.control=false`、`POST /v1/control` 返回 `403 control_unsupported`。UI 树与电脑操控仅 Android 可用。鸿蒙端也没有无障碍事件通道，`/v1/screen` 不带 `uiEvents`、`/v1/control` 不带 `uiEventCount`；电脑端把缺失该字段视为不支持，`finalSettle` 省略 `uiEventsSinceAction/noUiEventsSinceAction`，`wait_timeout` 诊断省略事件信息。
- **配对**：两端弹窗均提供「拒绝 / 允许并记住」，暂未提供「仅本次」；二维码/扫码配对未实现。配对端点免鉴权，依赖单弹窗/队列上限/冷却/60 秒过期限流。
- **只暴露 App 里选中的目录及其全部子目录**（最多 20 个根，每个一个虚拟根），不读相册库、短信、通讯录等；选父目录和子目录会各自成为一个根。两端可写根默认免审批；「安全中心 → 文件安全」支持有序路径规则（读取/写入/删除 × 允许/询问/禁止），根级禁止仍是硬边界。删除进 `.phonebridge-trash/` 不直接擦除。
- **缩略图**：HarmonyOS 端已实现 `/v1/fs/thumbnail`；更早版本曾缺失，现已补齐。

### 网络与传输

- **链路是明文 HTTP + Bearer 令牌，仅适合同一可信局域网。不要在公共 Wi-Fi 用。** TLS / WSS 尚未实现（路线图 P1）。
- **发现**：UDP 广播（8788）只能穿过同一二层网段（同 Wi-Fi / 手机热点 / 同网段有线）；跨网段或被客户端隔离的 Wi-Fi（校园网/企业网常见）靠 BLE 会合 + P2P 或直连 P2P，或手动地址。mDNS 未做（P1）。
- **BLE**：需要手机开蓝牙并授予「附近设备」权限、电脑有蓝牙适配器。**本开发机无蓝牙**，PC 侧 BLE 扫描/GATT 只用假辅助程序验证过链路；真实 Windows 脚本只验证了语法、类型加载与"无蓝牙"失败路径。BLE GATT 会合特征无需配对即可读，附近任何 BLE 设备都能读到 `goIp`、`ssid`、`p2pDeviceName`、`deviceName`，其中不放 P2P 密码、不放 HTTP 令牌。手机端 BLE 广播/GATT 与电脑端真实 BLE 加入的全链路**尚未在真机上实测**。
- **BLE 广播里的 IP** 是发起广播时的 IPv4，手机切网（Wi-Fi ↔ 热点）后要重启服务刷新。
- **Wi-Fi P2P**：PC 侧目前只支持 Windows，且网卡驱动要暴露 `Microsoft Wi-Fi Direct Virtual Adapter`（本机 TP-LINK USB 网卡已确认存在，`wifidirect.ps1 -Action check` 通过；**真机加入 Android 组尚未实测**）。**电脑只有一块无线网卡时，加入 P2P 组期间可能断开原 Wi-Fi/热点**（P2P 组不提供外网，需要联网请插网线或用手机 USB 共享网络）。Android 端 `createGroup` 的权限/并发行为各厂商 ROM 可能有差异（Android 13+ 需「附近 Wi-Fi 设备」权限，Android 12 及以下需定位权限并打开定位），失败只记日志，不影响同一 Wi-Fi / 热点使用。
- **后台保活**：手机锁屏/切后台后，部分 ROM 会冻结 App 进程（表现为端口可握手但 HTTP 不响应），需在系统设置里允许后台运行、电池设为无限制；个别国产 ROM 需要把 PhoneBridge 加入电池优化白名单。
- 手机端权限被系统回收、App 被强行停止后需手动重启服务。

## 验证状态（哪些真跑过）

- **电脑端**：`npm run smoke` 端到端 101 项断言通过（自起 mock 手机 + 真实 MCP stdio 客户端），覆盖 PBV1 分片解帧、Annex B → AVCC、SPS/PPS、投屏 MCP 工具、右侧 Viewer、WebSocket 媒体/操控、忙状态与停止释放。
- **Android 端**：已编译通过并跑通 37 项单测（ProtocolTest 17 + M2M3Test 7 + ControlCommandTest 3 + HomeModel 6 + CastProtocolTest 2 + FileSecurityRuleTest 2）。**界面快照已在 Android 16（API 36）模拟器实测**：无障碍启用后 `capabilities.screen=true`、`/v1/screen` 返回 UI 树 + JPEG 截图，关闭后 `screen=false` 且返回 `403 screen_disabled`。**实时投屏已在同一模拟器完成真流验证**：MediaProjection 授权后持续收到 PBV1/H.264 帧，SPS/PPS 与 AVCC 转换正确，Chromium WebCodecs 实际解码并显示手机画面；显式 `DELETE /v1/cast/stream` 已实测立即停止编码器，HTTP 断开作为兜底。新授权模型也已实测：设置开关只改变 `capabilities.cast` 且不弹权限，MCP 请求触发授权与出流，关闭开关立即停止当前投屏。`phonebridge_control`/`/v1/control` 已通过 JVM 参数校验测试、Android 编译与 MCP+mock 端到端测试，**真实手势注入尚待真机确认**；其余 M2/M3 运行时行为仍未经真机验证。
- **HarmonyOS 端**：40 项 Node 协议/模型/权限/文件安全/投屏帧格式单测通过，含 Native 投屏库的 HAP 编译链接通过。已在 6.1.1(24) 模拟器完成运行时验证：M1 弹窗配对全链路；M2/M3 全链路实测（配对 → 开启写入 → UTF-8/GBK/UTF-16 文件与 `read_text` 校验 → 索引 `search/recent` → `fetch_many zip` 解包 sha256 匹配 → `mkdir/move/delete` 与回收站 → 拒绝写入不落盘 → 收件箱清空 → 审计 → 临时共享 `sessionExpiresAtMs`）；界面快照与缩略图实测通过。**AVScreenCapture + VideoEncoder 的真实投屏流尚未做设备运行时验证**。BLE 广播/GATT 与 Wi-Fi P2P 只经过编译与降级路径验证，未在真机跑通。

## 路线图

**已完成**

- **P0 三通道发现 + 连接**：① UDP 广播（8788）；② BLE 会合：可连接广播（Manufacturer Data `0xFFFF`，14 字节，flags bit1=P2P 就绪）+ 只读 GATT 特征（Service `6e2f8a10-…-50484f4e454c` / Char `6e2f8a11-…-50484f4e454c`，JSON 给出 `goIp/p2pDeviceName/ssid`）→ 用 GATT 的 `p2pDeviceName` 加入 P2P（`via=ble-p2p`）；③ 直连 P2P 兜底（`via=p2p`）。Wi-Fi P2P 由手机 `WifiP2pManager.createGroup` 做组所有者 `192.168.49.1`，PC 端 `tools/wifidirect.ps1` 加 `tools/ble-gatt.ps1`。协议 §7.1.1、§7.2。
- **P2 / M2+M3**：手机端搜索索引、`read_text` 编码/行范围、`fetch_many`/zip、`/inbox` 系统分享、临时共享（1 小时自动停）、电脑本地配对页；写工具（`push/mkdir/move/delete`）按根授权、可写默认免审批、安全中心路径规则、回收站；多设备；审计日志。
- **界面快照与手机操控**：`/v1/screen`、`/v1/control`、MCP 侧 `screen/screen_session/control/control_batch/automate`（PC 端编排）。
- **连续实时投屏**：`/v1/cast/stream`、Android MediaProjection/MediaCodec、HarmonyOS Native AVScreenCapture/VideoEncoder、PC PBV1 → AVCC 网关与本地 WebCodecs Viewer、MCP `cast_start/cast_status/cast_stop`。

**待办**

- **P1**：QR 扫码配对（X25519 + 6 位核对码）、HTTPS/WSS + 证书固定、mDNS（`_phonebridge._tcp`）作为广播的补充、`phonebridged` 守护进程从 MCP 进程拆出（多 Agent 共享连接、宿主重启不掉线）、npm 发布。
- **P3**：LocalOnlyHotspot 兜底、USB（adb）、Linux/macOS 的 P2P 加入辅助程序、iOS（仅前台 + LAN/热点）。
- **P4**：iOS 伴侣（仅前台 + LAN/热点）、媒体库/剪贴板等扩展权限包。
