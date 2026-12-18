# PhoneBridge 鸿蒙端（HarmonyOS / ArkTS）

把手机文件只读地交给电脑上的 Agent —— HarmonyOS 手机端伴侣 App。
实现 `docs/protocol.md` v0.3（含弹窗配对、搜索索引、`read_text` 编码/行、zip 打包、`/inbox` 收件箱、写入审批与回收站、审计日志、临时共享），与 `packages/phonebridge-mcp`（电脑端 MCP 服务器）**直接互通，电脑端无需任何修改**。

> 与 Android 端（`android/`）是同一份协议的两个实现：同样的 `/v1` 接口、同样的 Bearer 凭据（全局令牌或配对设备令牌）、
> 同样的 UDP 发现（8788）与 BLE 广播/GATT 会合报文（字节级兼容）、同样的 Wi-Fi P2P Group Owner 角色。
> 配对：`PairingKdf`（纯逻辑 HMAC/HKDF/SAS/Base64）+ `PairingCrypto`（cryptoFramework ECC256/AES256-GCM）+ `PairingManager`；
> 前台应用内弹窗、后台高优先级通知（允许/拒绝动作），首页含「已配对电脑」；设置中的「开发者选项」集中提供手动连接、链路状态、日志与脱敏诊断复制。
> 尚未实现：扫码配对（已有电脑本地配对页）；界面快照只有截图、无 UI 树，也不支持电脑手势操控。实时投屏已实现 Native AVScreenCapture + H.264 VideoEncoder 与 `/v1/cast/stream`，但不使用界面快照接口。

## 能访问什么（先看这段）

首页「共享」标签管理**可访问的文件夹**：点「＋ 添加文件夹」调系统文件夹选择器（`DocumentViewPicker` + `DocumentSelectMode.FOLDER`，
单次选 1 个目录）授权一个文件夹，应用用 `fileShare.persistPermission` 申请持久授权（读/写/新建/删除/重命名权限位），
之后电脑访问的是该文件夹的**实时内容**——不复制、不改动、不占用额外空间。原「导入文件复制副本」的旧共享文件夹若还有副本，
首次启动会保留为一个普通的可访问文件夹 `/files`（读取允许、写入禁止），可随时移除。

每个文件夹独立设置两个权限档位（协议 §6.14）：

| 档位 | 读取（列表/读取/下载/搜索） | 写入（上传/新建/移动/删除） |
|---|---|---|
| 允许 | 直接放行 | 直接执行，不弹窗 |
| 询问 | 首次访问手机弹窗确认，允许后同一电脑 2 分钟内免重复询问 | 新建文件/目录免审批；覆盖、移动/重命名、删除在手机弹窗/通知确认（60 秒过期） |
| 禁止 | `403 read_denied`（也不出现在根列表与全局搜索里） | `403 write_denied` |

- 新添加的文件夹默认 **读取：允许 / 写入：禁止**；在文件夹卡片上点分段控件即可随时修改，服务运行中立即生效。
- 全局「搜索索引」「最近文件」只覆盖读取为「允许」的文件夹；「询问」的文件夹需电脑显式指定该文件夹并获批后走现场遍历。
- 未知/授权失效的文件夹会在卡片上显示「无法访问（授权失效或文件夹已移走）」，启动服务时跳过并记日志。
- `/inbox`（应用私有收件箱）：系统分享面板「分享到 PhoneBridge」的文件落入此根（只读暴露给电脑），可在 App 开发者选项/审批里清空（入回收站）。
- 电脑端实际看到哪些根，以 `/v1/info`（含每个根的 `readMode`/`writeMode`）与首页日志为准。

> 系统要求：`DocumentSelectMode.FOLDER` 在 Phone 上从 API 26（HarmonyOS 6.1）起支持；旧设备/旧模拟器（如 API 24 的 Pura 90 模拟器）
> 会提示「当前系统不支持选择文件夹」或退化为文件浏览界面。App 声明了 `ohos.permission.FILE_ACCESS_PERSIST`（normal 级别、system_grant，无需 ACL 提权）。

## 目录

```
harmony/
├─ AppScope/                         # 应用级配置与图标
├─ build-profile.json5               # compatibleSdkVersion 6.0.0(20) / targetSdkVersion 6.1.1(24)
├─ entry/src/main/
│  ├─ module.json5                   # 权限 + backgroundModes: ["dataTransfer"]
│  ├─ cpp/                           # libphonebridge_cast.so：AVScreenCapture → Surface H.264 VideoEncoder
│  │  ├─ phonebridge_cast.cpp        # Native 采集/编码、SPS/PPS 与线程安全 N-API 回调
│  │  └─ CMakeLists.txt              # Native 构建与媒体库链接
│  ├─ ets/
│  │  ├─ entryability/EntryAbility.ets        # 启动初始化、处理通知「断开连接」Want
│  │  ├─ pages/Index.ets                      # 四标签首页 + 设置 → 开发者选项：权限、审批与诊断导航
│  │  │  ├─ model/DeveloperModel.ets           # 纯状态模型、地址分类与诊断脱敏（Node 可测）
│  │  │  ├─ ui/DeveloperView.ets               # 开发者入口、链路状态、手动配置、日志/审计
│  │  └─ phonebridge/
│  │     ├─ protocol/                # 纯逻辑协议内核（不依赖平台 API，可在 Node 单测）
│  │     │  ├─ ProtocolError.ets  VirtualPath.ets  HttpRange.ets  Dtos.ets
│  │     │  ├─ Utf8.ets  Sha256.ets  BleRendezvous.ets  DiscoveryProtocol.ets
│  │     │  ├─ TextCodec.ets         # GBK/UTF-16 解码、行范围
│  │     │  ├─ FileIndex.ets  StoreZip.ets  AuditLog.ets  # 索引快照 / store zip / 审计环形日志
│  │     │  ├─ HttpParse.ets         # HTTP/1.1 请求头解析
│  │     │  └─ ProtocolRouter.ets    # 认证、路由与全部 v0.3 端点（读/索引/zip/inbox/写入审批/审计）
│  │     ├─ model/HomeModel.ets      # 首页展示模型（纯函数）
│  │     ├─ storage/
│  │     │  ├─ AppSettings.ets       # preferences：令牌、访问设置、设备 ID
│  │     │  ├─ FileNaming.ets        # 文件名清洗与去重（纯逻辑）
│  │     │  ├─ SharedRoots.ets       # 可访问文件夹模型：权限档位、别名分配、JSON 存取（纯逻辑）
│  │     │  ├─ SharedFolder.ets      # 收件箱/迁移：导入副本、列表、删除
│  │     │  └─ HarmonyFs.ets         # RootFs SPI 的 HarmonyOS 实现（fileIo，读写/回收站/按扩展名推断 MIME）
│  │     ├─ lan/
│  │     │  ├─ PhoneHttpServer.ets   # TCPSocketServer 上的 HTTP/1.1 服务与分块流式输出
│  │     │  └─ DiscoveryResponder.ets# UDP 8788 发现应答，出错后重建套接字
│  │     ├─ nearby/
│  │     │  ├─ BleAdvertiser.ets     # 可连接 BLE 广播（Manufacturer Data 0xFFFF，14 字节）
│  │     │  ├─ BleGattServer.ets     # GATT 会合特征值（只读，不含密码/令牌）
│  │     │  ├─ BleRendezvousNode.ets # 广播 + GATT 组合
│  │     │  └─ P2pGroupOwner.ets     # wifiManager.createGroup 成为 P2P 组所有者
│  │     └─ service/
│  │        ├─ LinkController.ets    # 单例：初始化、后台长时任务、常驻通知、文件导入/删除、写入审批弹窗/通知、临时共享、收件箱
│  │        ├─ WriteApprovalManager.ets # 写入审批队列（弹窗/通知允许拒绝，60 s 过期）
│  │        ├─ LinkOrchestrator.ets  # 传输生命周期状态机 + 共享根组装（唯一发布 LinkStatus 的地方）
│  │        ├─ LinkStatus.ets  StatusStore.ets  LinkLog.ets  Net.ets
│  │        └─ ui/Theme.ets
└─ tests/
   ├─ protocol.test.ts               # 40 项 Node 单测（配对/过滤/recent/编码/索引/zip/inbox/写入审批/审计/文件安全）
   └─ run-tests.mjs                  # 复制纯逻辑 .ets → .ts，用 DevEco 自带 tsc 编译后 node --test
```

## 构建

环境：DevEco Studio 6.1.x（本机 `D:\deveco\DevEco Studio`，SDK API 24 / HarmonyOS 6.1.1）。

用 DevEco Studio 打开 `harmony/` 直接 Sync & Build 即可；命令行等价于：

```bash
cd harmony
export DEVECO_SDK_HOME="D:/deveco/DevEco Studio/sdk"
node "D:/deveco/DevEco Studio/tools/hvigor/bin/hvigorw.js" assembleHap \
  --mode module -p product=default -p module=entry@default -p buildMode=debug --no-daemon
# 产物：entry/build/default/outputs/default/entry-default-unsigned.hap（约 454 KB）
```

- 投屏 Native 库使用 `OH_AVScreenCapture_StartScreenCaptureWithSurface` 与 `OH_VideoEncoder`，输出 Annex B H.264 给 ArkTS PBV1 长连接；`onCodecFormatChanged` 与 codec-data buffer 两条路径都提取 SPS/PPS。构建需要 DevEco SDK 的 Native 与 CMake 组件，真流尚待设备验证。
- `compatibleSdkVersion = 6.0.0(20)`、`targetSdkVersion = 6.1.1(24)`：`TCPSocketServer.close()` 从 API 20 才提供，
  而停止/重建 HTTP 监听必须关闭监听套接字，所以最低要求 HarmonyOS 6.0（API 20）。
- 申请 `INTERNET`、`GET_NETWORK_INFO`、`KEEP_BACKGROUND_RUNNING`、`GET_WIFI_INFO`、`FILE_ACCESS_PERSIST`（均为系统授权，normal 级别，
  后者用于文件夹持久授权）与 `ACCESS_BLUETOOTH`（用户授权，仅 BLE 会合用到，拒绝只让 BLE 降级）。**没有 ACL 受限权限**，安装不需要提权。
- 工程不带签名配置，命令行产物是 unsigned HAP：**模拟器可直接 `hdc install`**；
  真机需要签名（DevEco Studio `Signing Configs` 勾选 Automatically generate signature 即可，或配置自己的调试证书）。

## 测试

```bash
cd harmony
node tests/run-tests.mjs      # 40 项协议/模型/权限/配对/编码/索引/写入/审计/文件安全单测，全通过

# PC MCP ↔ 运行中的手机/模拟器 端到端（先启动 App 服务，并把手机 8787 映射到本机）
#   hdc fport tcp:18787 tcp:8787
cd ../packages/phonebridge-mcp
PHONEBRIDGE_URL=http://127.0.0.1:18787 PHONEBRIDGE_TOKEN=<App 显示的令牌> node test/e2e-device.mjs
```

`tests/protocol.test.ts` 覆盖：虚拟路径与非法段、Range 解析（200/206/416 各形态）、UTF-8 解码替换、
SHA-256 对照 `node:crypto`、DTO 字段形状、UDP 发现应答、BLE 广播 14 字节与 GATT JSON、HTTP 请求头解析、
`ProtocolRouter` 的认证/方法限制/列目录排序分页/stat/search/read_text/content Range/401/404/405/413/415/416、
首页模型四态、文件名清洗与去重；M2/M3 的 TextCodec（GBK/UTF-16/行范围）、FileIndex、StoreZip、WriteApprovalManager、AuditLog 与路由（索引/zip/inbox/写入审批/回收站/审计）。

`test/e2e-device.mjs` 通过真实 MCP stdio 客户端调用 `phonebridge_status / list_dir / stat / search /
read_text / fetch` 并核对 sha256 与只读错误。

## 使用步骤

1. 打开 PhoneBridge →「共享」标签 → 点「＋ 添加文件夹」→ 系统文件夹选择器选中一个文件夹 → 添加后按需调整「读取 / 写入」档位（允许 / 询问 / 禁止）。
   可反复添加（最多 20 个，每个文件夹一个虚拟根 /<别名>）；默认 读取：允许、写入：禁止。
2. 点「启动服务」：按系统弹窗允许通知与蓝牙权限（拒绝蓝牙只会让 BLE 降级）。
3. 电脑端 `phonebridge-mcp` 配置：`PHONEBRIDGE_TOKEN` = App 界面的 32 位令牌；地址可不填（UDP 8788 自动发现），
   或填 `PHONEBRIDGE_URL=http://<手机IP>:8787`（同一 Wi-Fi / 热点）。
4. 通知栏「PhoneBridge 运行中」卡片展开后有「断开连接」按钮；系统另有一条长时任务提示（「正在运行数据传输任务」），属正常现象。
   点「断开连接」或 App 内按钮都会停止监听、结束长时任务并撤下通知。

## 与 Android 端的差异（平台适配，协议不变）

| 事项 | Android 端 | HarmonyOS 端 |
|---|---|---|
| 共享来源 | SAF 目录树，App 内浏览并多选子目录 | 系统文件夹选择器（`DocumentSelectMode.FOLDER`，API 26 起 Phone 支持）选 1 个文件夹 → 持久授权后暴露实时内容；旧版导入副本迁移为 `/files` |
| 文件夹权限 | 每根可写开关，可写默认全部免审批 | 每根独立的读取/写入三档：允许 / 询问 / 禁止（§6.14）；两端均有「安全中心 → 文件安全」有序路径规则，可写默认免审批，命中「询问」才审批 |
| 目录授权持久化 | `takePersistableUriPermission` | `fileShare.persistPermission`（读/写/新建/删除/重命名），移除文件夹时 `revokePermission` |
| 文件读取 | `ContentResolver` 流（SAF MIME） | `fileIo` 同步 API（`listFileSync/lstatSync/openSync/readSync`），MIME 按扩展名推断 |
| 后台保活 | 前台服务 + `PARTIAL_WAKE_LOCK` + `WifiLock` | 长时任务 `backgroundTaskManager.startBackgroundRunning(DATA_TRANSFER)` |
| 常驻通知 | NotificationChannel + 断开按钮 | `notificationManager.publish`（SERVICE_INFORMATION）+ WantAgent「断开连接」按钮 |
| HTTP 服务 | `ServerSocket` + 线程池 | `TCPSocketServer`（`on('connect')` + `on('message')`），HTTP/1.1 解析与封帧自实现；普通路由短连接，投屏长连接 |
| 实时投屏 | MediaProjection + MediaCodec，功能开关与采集分离，cast_start 触发系统授权 | Native AVScreenCapture + Surface VideoEncoder，功能开关与采集分离，cast_start 触发系统授权；不支持 Viewer 手势操控 |
| 发现 | `DatagramSocket` 循环 | `UDPSocket` + `on('message')`，出错后重建套接字 |
| BLE | `BluetoothLeAdvertiser` + `BluetoothGattServer` | `ble.startAdvertising(setting, advData)` + `ble.createGattServer()`，Manufacturer Data 字节与 Android 完全一致 |
| Wi-Fi P2P | `WifiP2pManager.createGroup` | `wifiManager.createGroup(config)` + 轮询 `getCurrentGroup()` 取 `goIpAddress/groupName/ownerInfo.deviceName` |
| 设备 ID / 名称 | `android-` + ANDROID_ID 后 12 位；`DEVICE_NAME` | 首次启动生成 `harmony-` + 12 位随机 hex（preferences）；名称取 `deviceInfo.marketName` |
| `platform` 字段 | `android` | `harmony`（`/v1/info` 与 UDP 发现应答） |

## 运行时验证记录（2026-12-16，HarmonyOS 6.1.1(24) 模拟器 Pura 90）

已实测通过（模拟器 `emulator`，`hdc` + `uitest` 驱动 UI + `hdc fport` + 真 MCP 客户端）：

- `hvigorw assembleHap` **BUILD SUCCESSFUL**；unsigned HAP `hdc install` 成功、`aa start` 正常拉起。
- 首页渲染正常（状态卡、连接信息、共享文件、传输设置、日志），令牌首次生成 32 位 hex，设备 `emulator · harmony-…`。
- 「＋ 导入文件」→ 系统选择器选中 `欢迎使用华为文件管理.pdf` → 复制进沙箱 → 首页列表显示 `244.2 KB`、日志「已导入文件」；
  `/files` 列出该 PDF（250037 B，`application/pdf`）。
- 「启动服务」：通知权限 + 蓝牙权限弹窗 → 长时任务生效（日志「后台长时任务已生效（dataTransfer）」）→
  UDP 8788 绑定成功 → HTTP 8787 `/v1/info` 返回 3 个根（`/files`、`/download`、`/documents`）。
- 真机侧 HTTP（经 `hdc fport tcp:18787 tcp:8787`）：无令牌 401；`/v1/info`、`/v1/fs/list`（根/子目录/嵌套）、
  `/v1/fs/stat`、`/v1/fs/search`（2 命中，visited=8）、`/v1/fs/read_text`（中文文本正确解码；PDF 返回 415 `not_text`）、
  `/v1/fs/content`（`Range: bytes=0-15` → 206，`Content-Range: bytes 0-15/250037`，前 16 字节 `%PDF-1.7`）、
  `DELETE` → 400 `read_only` 全部符合协议。
- PC MCP 端到端 `test/e2e-device.mjs`：**9 项检查全通过**（status 显示 `platform=harmony`、list/stat/search/read_text/fetch，
  fetch 的 sha256 与源一致，`dest` 嵌套路径生效，令牌不出现在工具输出）。
- 通知栏：系统长时任务通知 + 自定义通知「PhoneBridge 运行中 · 端口 8787 · 3 个目录 · 等待电脑连接」；
  展开后点「断开连接」→ 日志「已断开连接，服务停止」、端口拒绝连接、通知消失。
- 回到桌面（后台）20 秒、熄屏 40 秒后再次请求 `/v1/info` 仍 200，并成功读取 `/download/notes.md/notes.md` 中文文本。
- 模拟器不具备的硬件能力按设计降级并写日志：`BLE 广播未开启：设备不支持低功耗蓝牙`、`Wi-Fi P2P 未开启：设备系统不支持 Wi-Fi Direct`，HTTP/UDP 不受影响。

**尚未在真机验证**：

- BLE 广播 / GATT 会合与 Android/Windows 电脑的真实互通（模拟器无蓝牙无线电）；
- `wifiManager.createGroup` 在真实手机上的第三方可用性（模拟器无 Wi-Fi P2P 能力；代码对 801/2801000/2801001 做了降级与说明）；
- UDP 发现报文的真实跨机收包（模拟器网络由 QEMU 用户态 NAT 隔离，本机无法注入 UDP；仅确认 8788 绑定成功、报文格式有单测）；
- 真机厂商省电策略下的长时间保活（模拟器后台 20 s + 熄屏 40 s 通过）。

## 限制（诚实清单）

- 同 Android 端 P0：明文 HTTP + Bearer 令牌，仅限同一可信局域网；可写目录默认免审批，安全中心路径规则可设置允许/询问/禁止；未做 TLS/mDNS/扫码配对。
- `/v1/fs/thumbnail` 已实现（`@ohos.image` 解码压缩 JPEG ≤300KB，模拟器实测通过）；界面快照仅截图（`nodes` 为空，三方应用无无障碍节点树与手势注入）。
- `/v1/cast/stream` 与 Native H.264 编码库已编译，39 项 Node 单测通过；真实授权弹窗、持续帧率、横竖屏和资源释放仍需在设备上做运行时验证，不能把编译通过视为真流已验证。
- 手机上通常只有你添加的可访问文件夹根（或迁移来的旧 `/files`）；之前导入副本的做法已改为「文件夹选择器 + 持久授权 + 实时访问」。
  是否出现 `/download`、`/documents` 取决于设备是否支持 `FolderObtain`。
- 从多任务界面划掉应用可能触发系统取消长时任务（平台行为），请在后台保留应用；把 PhoneBridge 设为电池「无限制」更稳。
- BLE 广播里的 IPv4 是启动/重启广播时的地址，手机切网（Wi-Fi ↔ 热点）后需重启服务刷新（与 Android 端相同）。
- Wi-Fi P2P 不提供应用内开关：服务启动时自动准备，电脑在同网段优先 LAN、跨网段自动尝试 P2P（与 Android 端相同）。
- 仅手机/平板设备形态；未做 2in1 专属的文件夹选择交互。
