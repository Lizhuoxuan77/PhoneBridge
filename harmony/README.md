# PhoneBridge 鸿蒙端（HarmonyOS / ArkTS）

把手机文件只读地交给电脑上的 Agent —— HarmonyOS 手机端伴侣 App。
实现 `docs/protocol.md` v0.3（含弹窗配对、搜索索引、`read_text` 编码/行、zip 打包、`/inbox` 收件箱、写入审批与回收站、审计日志、临时共享），与 `packages/phonebridge-mcp`（电脑端 MCP 服务器）**直接互通，电脑端无需任何修改**。

> 与 Android 端（`android/`）是同一份协议的两个实现：同样的 `/v1` 接口、同样的 Bearer 凭据（全局令牌或配对设备令牌）、
> 同样的 UDP 发现（8788）与 BLE 广播/GATT 会合报文（字节级兼容）、同样的 Wi-Fi P2P Group Owner 角色。
> 配对：`PairingKdf`（纯逻辑 HMAC/HKDF/SAS/Base64）+ `PairingCrypto`（cryptoFramework ECC256/AES256-GCM）+ `PairingManager`；
> 前台应用内弹窗、后台高优先级通知（允许/拒绝动作），首页含「已配对电脑」与「高级（手动连接）」折叠。
> 尚未实现：`/v1/fs/thumbnail`（返回 404，电脑端会提示改用 `phonebridge_fetch`）、扫码配对（已有电脑本地配对页）。

## 能访问什么（先看这段）

HarmonyOS 手机上的第三方应用拿不到「任意目录的长期授权」：手机形态下 `DocumentSelectMode.FOLDER`
只在 2in1/PC/TV 生效（华为官方 FAQ；实测 6.1.1 模拟器上目录选择器只呈现普通文件选择的界面），
`fileShare.persistPermission` 又依赖 ACL 受限权限 `ohos.permission.FILE_ACCESS_PERSIST`。
所以鸿蒙端用**不需要任何受限权限**的方案：

| 虚拟根 | 来源 | 说明 |
|---|---|---|
| `/files`（必有） | 应用沙箱 `<filesDir>/shared` | 首页「＋ 导入文件」调用系统选择器**多选**文件 → 应用把副本复制进共享文件夹。原文件不移动、不修改；副本永久可读（重启/锁屏都有效）；首页可删除副本。 |
| `/download`（设备支持时自动出现） | 公共下载目录（`Environment.getUserDownloadDir()`，syscap `...File.Environment.FolderObtain`） | 实测 HarmonyOS 6.1.1 模拟器上可用；不支持该 syscap 的手机上不会出现。 |
| `/documents`（设备支持时自动出现） | 公共文档目录（`Environment.getUserDocumentDir()`） | 同上。 |

- 读写由机主控制：默认只读；首页打开「允许电脑写入」并逐根允许可写后，电脑写操作仍需手机弹窗/通知审批（60 s 过期）；删除/清空进 `.phonebridge-trash/` 不直接擦除，读路径隐藏。
- `/inbox`（应用私有收件箱）：系统分享面板「分享到 PhoneBridge」的文件落入此根（只读暴露给电脑），App 高级区/审批可清空（入回收站）。
- 同名文件重复导入自动改名为 `name-2.ext`。
- 电脑端实际看到哪些根，以 `/v1/info` 与首页日志「共享目录 N 个：…」为准。

## 目录

```
harmony/
├─ AppScope/                         # 应用级配置与图标
├─ build-profile.json5               # compatibleSdkVersion 6.0.0(20) / targetSdkVersion 6.1.1(24)
├─ entry/src/main/
│  ├─ module.json5                   # 权限 + backgroundModes: ["dataTransfer"]
│  ├─ ets/
│  │  ├─ entryability/EntryAbility.ets        # 启动初始化、处理通知「断开连接」Want
│  │  ├─ pages/Index.ets                      # 首页（ArkUI，移植自 Android Compose HomeScreen）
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
│  │     │  ├─ AppSettings.ets       # preferences：令牌、P2P 开关、设备 ID
│  │     │  ├─ FileNaming.ets        # 文件名清洗与去重（纯逻辑）
│  │     │  ├─ SharedFolder.ets      # 沙箱共享文件夹：导入（复制）、列表、删除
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
   ├─ protocol.test.ts               # 31 项 Node 单测（配对/过滤/recent/编码/索引/zip/inbox/写入审批/审计）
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

- `compatibleSdkVersion = 6.0.0(20)`、`targetSdkVersion = 6.1.1(24)`：`TCPSocketServer.close()` 从 API 20 才提供，
  而停止/重建 HTTP 监听必须关闭监听套接字，所以最低要求 HarmonyOS 6.0（API 20）。
- 只申请 `INTERNET`、`GET_NETWORK_INFO`、`KEEP_BACKGROUND_RUNNING`、`GET_WIFI_INFO`（系统授权）与
  `ACCESS_BLUETOOTH`（用户授权，仅 BLE 会合用到，拒绝只让 BLE 降级）。**没有受限权限**，安装不需要 ACL 提权。
- 工程不带签名配置，命令行产物是 unsigned HAP：**模拟器可直接 `hdc install`**；
  真机需要签名（DevEco Studio `Signing Configs` 勾选 Automatically generate signature 即可，或配置自己的调试证书）。

## 测试

```bash
cd harmony
node tests/run-tests.mjs      # 31 项协议/模型/配对/编码/索引/写入/审计单测，全通过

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

1. 打开 PhoneBridge；点「＋ 导入文件」→ 系统文件选择器（可多选，最多 100 个）→ 返回即复制进共享文件夹。
   （设备支持公共目录时会自动多出 `/download`、`/documents` 两个根，无需导入。）
2. 点「启动服务」：按系统弹窗允许通知与蓝牙权限（拒绝蓝牙只会让 BLE 降级）。
3. 电脑端 `phonebridge-mcp` 配置：`PHONEBRIDGE_TOKEN` = App 界面的 32 位令牌；地址可不填（UDP 8788 自动发现），
   或填 `PHONEBRIDGE_URL=http://<手机IP>:8787`（同一 Wi-Fi / 热点）。
4. 通知栏「PhoneBridge 运行中」卡片展开后有「断开连接」按钮；系统另有一条长时任务提示（「正在运行数据传输任务」），属正常现象。
   点「断开连接」或 App 内按钮都会停止监听、结束长时任务并撤下通知。

## 与 Android 端的差异（平台适配，协议不变）

| 事项 | Android 端 | HarmonyOS 端 |
|---|---|---|
| 共享来源 | SAF 目录树，App 内浏览并多选子目录 | `/files` 沙箱共享文件夹（系统选择器多选文件 → 复制副本导入）；设备支持时追加公共 `/download`、`/documents` |
| 目录授权持久化 | `takePersistableUriPermission` | 日常内容在沙箱内永久可读，无需持久授权；系统目录用 `DocumentViewPicker(FILE)` 临时授权，当次复制完成即落盘 |
| 文件读取 | `ContentResolver` 流（SAF MIME） | `fileIo` 同步 API（`listFileSync/lstatSync/openSync/readSync`），MIME 按扩展名推断 |
| 后台保活 | 前台服务 + `PARTIAL_WAKE_LOCK` + `WifiLock` | 长时任务 `backgroundTaskManager.startBackgroundRunning(DATA_TRANSFER)` |
| 常驻通知 | NotificationChannel + 断开按钮 | `notificationManager.publish`（SERVICE_INFORMATION）+ WantAgent「断开连接」按钮 |
| HTTP 服务 | `ServerSocket` + 线程池 | `TCPSocketServer`（`on('connect')` + `on('message')`），HTTP/1.1 解析与封帧自实现，`Connection: close` 短连接 |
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

- 同 Android 端 P0：明文 HTTP + Bearer 令牌，仅限同一可信局域网；写入默认关闭、逐次审批；未做 TLS/mDNS/扫码配对。
- `/v1/fs/thumbnail` 未实现（返回 404）。
- 手机上通常只有 `/files` 一个根（沙箱共享文件夹），想共享手机里已有文件需要先「导入」一份副本；
  是否出现 `/download`、`/documents` 取决于设备是否支持 `FolderObtain`。
- 从多任务界面划掉应用可能触发系统取消长时任务（平台行为），请在后台保留应用；把 PhoneBridge 设为电池「无限制」更稳。
- BLE 广播里的 IPv4 是启动/重启广播时的地址，手机切网（Wi-Fi ↔ 热点）后需重启服务刷新（与 Android 端相同）。
- 「Wi-Fi P2P 直连」开关改动后需重启服务才生效（与 Android 端相同）。
- 仅手机/平板设备形态；未做 2in1 专属的文件夹选择交互。
