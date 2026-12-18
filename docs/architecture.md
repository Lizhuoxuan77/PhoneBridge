# PhoneBridge App 代码模块架构

状态：已落地（2026-12-15 19:10）。范围：**仅 `android/` 手机 App 的 Kotlin 代码与资源**；电脑端 `packages/` 不在本文。协议细节见 [`protocol.md`](protocol.md)。

> **实现状态**：7 个 Gradle 模块已按本文拆完并可构建（`./gradlew assembleDebug` 通过，APK 989,993 字节）。`./gradlew :core:protocol:test` 13 项 JVM 单测通过。与原提案的差异：① 页面渲染逻辑暂留 `MainActivity`/`DirectoryPickerActivity`（`HomePresenter`/`PickerSelection` 纯化留作下一步）；② 传输对象由 `LinkOrchestrator` 直接创建，`AppGraph` 只持有 `AppSettings`/`ShareStore`/`LinkLog`/`StatusStore`，`PhoneBridgeApp` 实现 `LinkHost` 接口供 `:feature:link` 与 `:service` 访问；③ 协议测试是内置 `ProtocolTest`，`contract/fixtures` 目录尚未建。第 0 节"现状"描述的是拆分前的原状。
>
> **UI 已迁移到 Jetpack Compose（2026-12-15 晚）**：`:feature:link` 两个页面全部改为 Compose（Material3，`compose-bom:2025.12.01` + `activity-compose:1.11.0`），`res/layout/*` 与 `bg_*/card_bg` XML drawable 已删除；`gradle.properties` 打开 `android.useAndroidX=true`，根构建加 `org.jetbrains.kotlin.plugin.compose`。ADR-5/6/7、3.6 节与第 7 节已同步更新。

## 0. 拆分前的现状与要解决的问题

原先是一个 Gradle 模块 `:app`，14 个 Kotlin 文件、约 2,650 行，全部平铺在 `dev.phonebridge.app` 一个包里。功能没问题，但变化已经开始互相牵连：

| 现象 | 具体位置 | 后果 |
|---|---|---|
| HTTP 服务与协议、SAF 混在一起 | `PhoneHttpServer.kt` 544 行：解析请求 / 鉴权 / 路由 / 虚拟路径 / Range / JSON 输出 / 搜索 / 读 SAF | 最大的文件，最难单测，改协议要动传输层 |
| 服务是上帝类 | `LinkService.kt` 363 行：编排 LAN/BLE/P2P + 通知 + WakeLock + 设备身份 + prefs 常量 | 改通知文案要读传输启动代码 |
| 全局可变单例 | `LinkState` 被 Service、3 个传输、2 个 Activity 直接读写（11 个文件引用） | 谁是写者不明确，测试无法替换 |
| UI 直接碰持久化和服务细节 | `MainActivity` 直接读写 prefs、拼 action 字符串；`DirectoryPickerActivity` 411 行 = 列表 UI + 线程切换 + 多选状态 + 持久化 + 别名分配 | 页面逻辑无法脱离设备测试 |
| 协议负载散落 | BLE 14 字节负载在 `BleAdvertiser`，GATT JSON 在 `BleGattServer`，UDP 应答在 `DiscoveryResponder` | 协议改动要翻 4 个文件 |

切分原则：**按"依赖方向 + 变化原因"切，不按文件类型切**。目标是 7 个 Gradle 模块，每个模块有唯一的职责和明确的公开 API。

## 1. 模块总览（7 个 Gradle 模块）

```
:app                装配壳（Application / AppGraph / Manifest 合并 / 主题、图标）
  │
  ▼
:feature:link       表现层（home + picker + kit 资源）  ← 当前唯一 feature，两个页面合一个模块
  │
  ▼
:service            应用层（LinkService / LinkOrchestrator / LinkNotification / WakeLockHolder）
  │
  ▼
:transport          传输层（lan: HTTP + UDP 发现；nearby: BLE 广告/GATT + P2P GO）
  │
  ▼
:core:runtime       运行时契约（StatusStore / 命令 / 传输接口 / LinkLog / Net / PermissionGate）
:core:storage       存储（SafFs / ShareStore / AppSettings / DirectoryBrowser）  ──▶ :core:protocol
:core:protocol      协议内核（纯 Kotlin/JVM，零依赖：vpath / DTO / Range / BLE 负载 / RootFs SPI）
```

| 模块 | 层 | 类型 | 规模（估） | 一句话职责 | 允许依赖 |
|---|---|---|---|---|---|
| `:app` | 壳 | application | ~80 行 + 资源 | 唯一装配点：创建 `AppGraph`，合并 Manifest，放主题/图标/文案 | 全部模块 |
| `:feature:link` | 表现 | Android library | ~850 行 + 全部 UI 资源 | 两个 Activity + 纯逻辑 Presenter/Selection + `UiUtils` | `:service` `:core:runtime` `:core:storage` |
| `:service` | 应用 | Android library | ~420 行 | 前台服务生命周期、组件编排与降级、通知、WakeLock | `:transport` `:core:runtime` `:core:storage` |
| `:transport` | 传输 | Android library | ~860 行 | `lan` 与 `nearby` 两个包，实现 runtime 定义的能力接口 | `:core:runtime` `:core:protocol` |
| `:core:runtime` | 内核 | Android library | ~260 行 | 状态快照与订阅、命令常量、传输接口、日志、网络/权限工具 | `:core:protocol` |
| `:core:storage` | 内核 | Android library | ~420 行 | SAF 只读视图（实现 `RootFs`）、共享目录与设置持久化、目录浏览 | `:core:protocol` |
| `:core:protocol` | 内核 | **Kotlin/JVM 库** | ~500 行 + 测试 | 协议纯逻辑：虚拟路径、DTO/JSON 输出、Range、发现/BLE/GATT 负载、`RootFs`/`FsNode` SPI | 无 |

`settings.gradle.kts`：

```kotlin
include(":app", ":feature:link", ":service", ":transport", ":core:runtime", ":core:storage", ":core:protocol")
```

## 2. 依赖规则

**允许的边**（有向，无环）：

```
:app            ─▶ :feature:link, :service
:feature:link   ─▶ :service, :core:runtime, :core:storage
:service        ─▶ :transport, :core:runtime, :core:storage
:transport      ─▶ :core:runtime, :core:protocol
:core:runtime   ─▶ :core:protocol
:core:storage   ─▶ :core:protocol
```

**红线**（评审/静态检查卡住）：

- `:core:protocol` / `:core:runtime` / `:core:storage` 不得 import 任何上层模块；`protocol` 内不得出现 `android.*`、`org.json`。
- `:transport` 不得 import `:core:storage`、`:service`、`:feature:link`；不得直接写 `StatusStore`（只能通过 `emit(LinkEvent)` 上报）；`lan` 与 `nearby` 两个包互不引用。
- `:feature:link` 不得 import `:transport`；不直接 `new` 任何传输/存储实现（只经 `AppGraph` 拿 `StatusStore`、`ShareStore`、`AppSettings`，用 Intent 命令服务）。
- `:app` 不写业务逻辑，只做 `AppGraph` 装配与资源/Manifest 合并。
- 库模块只暴露 `api/` 包；实现放 `internal/` 并使用 Kotlin `internal` 可见性（Gradle 模块边界让 `internal` 真正跨模块生效）。

## 3. 各模块明细

### 3.1 `:core:protocol`（namespace `dev.phonebridge.protocol`）

纯 JVM，无 Android 依赖，服务端"只写不读"故自带 ~100 行 `JsonWriter`（无需解析器），不引 JSON 库。

```
dev.phonebridge.protocol
├─ Protocol.kt          PROTO_VERSION, DEFAULT_PORT, DISCOVERY_PORT, 各限额常量
├─ VirtualPath.kt       parsePath(raw): List<String> / join / validateSegment
├─ ProtocolError.kt     data class ProtocolError(status, code, message, headers)
├─ FileSecurityRule.kt  安全中心有序路径规则、动作匹配与源/目标权限合并
├─ Json.kt              Json.obj/arr/str/num/bool → String（UTF-8 安全转义）
├─ dto/                 EntryDto, InfoDto, ListDto, StatDto, SearchDto, ReadTextDto, ErrorDto
├─ HttpRange.kt         sealed RangeResult { Full, Partial(start,end), Unsatisfiable } + parseRange(header, size)
├─ fs/RootFs.kt         interface FsNode { docId,name,mime,size,lastModifiedMs,isDir }
│                       interface RootFs { rootNode(); children(docId); resolve(rel); openStream(node,offset); readRange(node,offset,max) }
│                       data class ServedRoot(alias, name, fs: RootFs)
├─ DiscoveryProtocol.kt PROBE 文本 + replyJson(deviceId, deviceName, port)
├─ ble/BleRendezvous.kt encodeAdvert(deviceId, port, ipv4, p2pReady): ByteArray(14)，UUID 常量，gattInfoJson(...)
└─ CastProtocol.kt       PBV1 大端视频帧、参数校验与 flags（纯 JVM）
```

关键点：`PhoneHttpServer` 里的 `parsePathParam`、`jsonInfo/jsonList/jsonStat/jsonSearch` 的 DTO 构造、`RANGE_RE` 逻辑、`entryJson` 全部下沉到这里；`BleAdvertiser` 的 14 字节拼装、`BleGattServer` 的 JSON、`DiscoveryResponder` 的应答体也在这里。JUnit 只做 `testImplementation`（运行期仍零第三方）。

### 3.2 `:core:storage`（namespace `dev.phonebridge.storage`）

```
dev.phonebridge.storage
├─ SafFs.kt             实现 RootFs（SafFs.Node 即 FsNode 实现），构造 (resolver, treeUri, rootDocIdOverride)
├─ ShareStore.kt        共享目录 + 已授权存储位置持久化、旧配置迁移、allocateAlias
├─ FileSecurityStore.kt 文件安全规则持久化、排序与三动作权限编辑
├─ AppSettings.kt       token（首次自动生成）/ port / 访问与索引设置 —— 唯一读写 "phonebridge" prefs 的地方
├─ DirectoryBrowser.kt  loadTreeRoot(tree, cb) / loadChildren(tree, docId, cb)：内部 IO 执行器 + 主线程回调 + close()
└─ ServedRoots.kt       open(specs): ServedRootsResult(roots: List<ServedRoot>, skipped: List<SkippedRoot>) —— 校验目录存在/是目录/权限有效
```

`LinkService` 不再自己解析 `SharedRootSpec` 或查 SAF；`ShareStore` 的 prefs 键名、旧版 `tree_uri` 迁移细节全部封在模块内。`LinkSettings` 概念落到 `AppSettings`。

### 3.3 `:core:runtime`（namespace `dev.phonebridge.runtime`）

```
dev.phonebridge.runtime
├─ LinkStatus.kt        data class LinkStatus(running, port, roots, error, wakeLockHeld,
│                         lan/discovery/ble: ComponentState, p2p: P2pStatus, revision)
│                       enum ComponentState { Off, Starting, On, Degraded }
│                       sealed P2pStatus { Off, Starting, On(ip, network, ownerName), Failed(reason) }
├─ StatusStore.kt       class StatusStore { snapshot(); publish(status); addListener/removeListener（主线程回调）; }
├─ LinkLog.kt           class LinkLog { log(msg); text(); clear() }  环形 80 条
├─ LinkActions.kt       enum LinkCommand { START, STOP, RELOAD_ROOTS } + Intent action 字符串
├─ LinkTransport.kt     interface LanNode / BleNode / P2pNode、sealed LinkEvent、data class DeviceIdentity
├─ LinkFailure.kt       sealed LinkFailure { Fatal(reason) / Degraded(reason) / Io(cause) }
├─ Net.kt               localIPv4Entries / p2pIPv4 / preferredLanIPv4
└─ PermissionGate.kt    能力 → 所需权限（BLE / P2P / 通知）的声明与 missing(context, capability)
```

**替代原 `LinkState`**：`StatusStore`、`LinkLog` 是普通类（不是 `object`），由 `AppGraph` 各创建一个实例，`LinkService` 与 Activity 从 `(application as PhoneBridgeApp).graph` 取同一个引用。服务是唯一 `publish` 者；revision 自增，监听器替代当前 1 Hz 轮询（日志刷新单独按需）。

**传输能力接口**（只定义在 runtime，实现放 transport，依赖倒置）：

```kotlin
interface LanNode {
    /** 绑定失败抛 LinkFailure.Fatal；成功返回实际端口。 */
    fun start(port: Int, roots: List<ServedRoot>, token: String, device: DeviceIdentity, emit: (LinkEvent) -> Unit): Int
    fun stop()
}
interface BleNode {
    fun start(port: Int, device: DeviceIdentity, lanIp: String?, emit: (LinkEvent) -> Unit): String?  // null=成功
    fun updateP2pInfo(info: P2pInfo); fun setP2pReady(ready: Boolean); fun stop()
}
interface P2pNode { fun start(emit: (LinkEvent) -> Unit); fun stop() }

sealed interface LinkEvent {
    data class LanBound(val port: Int) : LinkEvent
    data class UdpFailed(val reason: String) : LinkEvent
    data class BleState(val ok: Boolean, val reason: String?) : LinkEvent
    data class P2pReady(val ip: String, val network: String?, val ownerName: String?) : LinkEvent
    data class P2pFailed(val reason: String) : LinkEvent
}
```

### 3.4 `:transport`（namespace `dev.phonebridge.transport`）

```
dev.phonebridge.transport.lan
├─ PhoneHttpServer.kt     实现 LanNode：Socket 生命周期、读请求行/头、Bearer 校验、路由、
│                         流式响应（64 KiB 缓冲）。路径/Range/DTO 全部调 protocol；只认 RootFs；
│                         `/v1/cast/stream` 通过 CastProvider/CastSession 输出 PBV1 长连接
└─ DiscoveryResponder.kt  实现 UDP 应答（文本与 JSON 来自 DiscoveryProtocol）
dev.phonebridge.transport.nearby
├─ BleAdvertiser.kt       实现 BleNode 的广播部分（负载来自 BleRendezvous.encodeAdvert）
├─ BleGattServer.kt       GATT 特征与 JSON（来自 BleRendezvous.gattInfoJson）
└─ P2pGroupOwner.kt       WifiP2pManager createGroup / removeGroup，回调转 P2pReady/P2pFailed
```

`transport` 完全不认识 `SafFs`：`PhoneHttpServer` 只面向 `ServedRoot(alias, name, fs: RootFs)`，因此在 JVM 单测里可以塞内存 `RootFs` 跑完整 HTTP 请求。日志改为通过构造参数传入的 `log: (String) -> Unit`（service 传 `LinkLog::log`），不再直接引用全局状态。

### 3.5 `:service`（namespace `dev.phonebridge.service`）

`LinkService` 瘦身成薄壳，其余拆开：

```
dev.phonebridge.service
├─ LinkHost.kt             接口：statusStore / linkLog / appSettings / shareStore（由 PhoneBridgeApp 实现）
├─ LinkService.kt          onStartCommand 分派（START / STOP / RELOAD_ROOTS / null→粘性重建）、startForeground、onDestroy；
│                          静态 LinkService.command(context, LinkCommand): Intent（供 feature 与通知用）
├─ LinkOrchestrator.kt     核心状态机（主线程）：start()/stop() 顺序、失败策略、BLE↔P2P 接线、publish(LinkStatus)；
│                          直接创建 PhoneHttpServer / BleRendezvousNode / P2pGroupOwner
├─ LinkNotification.kt     通道创建 + build(text): Notification（标题/正文/「断开连接」动作；打开 App 用 launcher intent）
├─ WakeLockHolder.kt       acquire()/release()，幂等，带日志
├─ AndroidCastProvider.kt  MediaProjection 单次授权、VirtualDisplay、MediaCodec H.264 与释放；不用截图
├─ DeviceIdentity.kt       deviceId（ANDROID_ID 派生）/ deviceName
```

编排器职责与失败策略（从原 `LinkService.startLink` 抽出）：

| 步骤 | 失败时 |
|---|---|
| `WakeLockHolder.acquire()` | 仅记日志，继续 |
| `ServedRoots.open(ShareStore.loadRoots())` | 部分失效目录跳过并记日志；全部为空 → `Fatal` |
| `LanNode.start(...)` | **Fatal**：teardown + 释放 WakeLock + `publish(running=false, error=…)` |
| UDP 发现 | 降级：`discovery=Degraded`，记日志 |
| `BleNode.start(...)` | 降级：`ble=Degraded`，记日志 |
| `P2pNode.start(...)` | 异步回调：`P2pReady` → 调 `BleNode.updateP2pInfo + setP2pReady(true)` + 刷新通知；`P2pFailed` → `p2p=Failed` |

`stop()`：`P2P → BLE(GATT→广告) → UDP → LAN → WakeLock.release()`，放在 `try/finally`，幂等（`sessionActive` 守卫）；`onDestroy` 再兜底调用。`LinkNotification` 只做渲染（`build(text)`）；通知文案由 `LinkService` 从 `LinkStatus` 拼出（`状态运行` 监听器触发更新）。

### 3.6 `:feature:link`（namespace `dev.phonebridge.feature.link`）

一个功能域模块，内含两个页面与共用 kit，UI 全部是 Jetpack Compose（无 XML 布局）；`AndroidManifest.xml` 声明两个 Activity（`MainActivity` 带 LAUNCHER intent-filter）。

```
dev.phonebridge.feature.link   （Compose 实现，2026-12-15）
├─ home/MainActivity.kt      ComponentActivity 薄壳：applyPhoneBridgeEdgeToEdge + setContent { PhoneBridgeTheme { HomeRoute(...) } }
├─ home/HomeScreen.kt        HomeRoute（状态宿主：ON_START/ON_STOP 订阅 host.statusStore、权限请求、picker 结果、LinkCommand）；
│                            四标签与设置 → 开发者选项二级页导航，日志仅在开发者页可见时以 1 Hz 刷新
├─ home/HomeModel.kt         纯 Kotlin：buildHomeModel(status, roots, endpoints) → HomeModel（首页文案/阶段/按钮可用性），JVM 可测
├─ home/DeveloperModel.kt    纯 Kotlin：链路组件状态、分类连接地址、脱敏诊断文本；不访问 Android API
├─ home/DeveloperScreen.kt   开发者入口与二级页：运行/链路状态、地址复制、令牌遮罩、设备信息、日志/审计与诊断复制
├─ picker/DirectoryPickerActivity.kt  ComponentActivity 薄壳：持有 DirectoryBrowser 生命周期 + DirectoryPickerState，setContent
├─ picker/DirectoryPickerState.kt     @Stable 状态模型（Compose snapshot state）：勾选表(LinkedHashMap 语义)、locations、stack、rows；
│                                     浏览/IO 走 DirectoryBrowser，持久化走 ShareStore，别名走 ShareStore.allocateAlias
├─ picker/DirectoryPickerScreen.kt    DirectoryPickerRoute（SAF 启动器 ACTION_OPEN_DOCUMENT_TREE、BackHandler=上一级、
│                                     首次自动拉起授权）+ DirectoryPickerScreen（Toolbar/LocationBar/PathBar/DirectoryCard/Summary）
├─ kit/Theme.kt              Pb 色板（照搬原 XML 颜色）、PbCard/PbPill/PbSectionTitle/PbCodeSurface/FolderIcon、PhoneBridgeTheme
└─ kit/EdgeToEdge.kt         ComponentActivity.applyPhoneBridgeEdgeToEdge() = enableEdgeToEdge(透明系统栏 + 深色图标)；
                             Compose 侧用 WindowInsets.safeDrawing 自行避让系统栏/刘海
res/drawable：仅 ic_folder.xml（Compose painterResource 引用；ic_stat_* 通知图标在 :service）
```

- 页面不读写 `SharedPreferences`：`AppSettings` 拿 token/访问设置，`ShareStore` 拿共享目录。
- 页面不直接拼 Intent：统一 `startForegroundService(LinkService.command(this, LinkCommand.START))`、`startService(LinkService.command(this, STOP/RELOAD_ROOTS))`。
- `ShareStore.saveRoots` 等写操作由 picker 完成并 `RESULT_OK`；home 收到结果后按是否运行发 `RELOAD_ROOTS` 或 `STOP`，空列表不传 Intent 额外数据。
- 线程模型不变：`DirectoryBrowser`（单 IO 执行器 + 主线程回调）→ 回调里写 snapshot state → 重组；`StatusStore` 监听仍在主线程。
- 已抽出的纯逻辑：`HomeModel`（文案/阶段决策，`HomeModelTest` 6 项 JVM 单测）；picker 的状态机是 `DirectoryPickerState`（依赖 Android `ContentResolver`/`DirectoryBrowser`，暂为真机/仪器测试覆盖，未拆纯 JVM 单测）。
- 后续可选：把 picker 的勾选/别名映射（`save()` 的合并规则）再抽成不依赖 Android 的 `PickerSelection` 做 JVM 单测；抽 `:ui:kit` 时 `kit/Theme.kt` 是现成起点。

### 3.7 `:app`（namespace / applicationId `dev.phonebridge.app`）

```
dev.phonebridge.app
├─ PhoneBridgeApp.kt   Application，实现 LinkHost：onCreate 建 AppGraph；四个属性委托给 graph
└─ AppGraph.kt       手工装配：AppSettings（token/port/访问设置）、ShareStore（同一 "phonebridge" prefs）、LinkLog、StatusStore
（数据访问方式：feature / service 用 (application as LinkHost).statusStore / shareStore / appSettings / linkLog；
 传输对象由 LinkOrchestrator 直接创建，AppGraph 不持有传输）
```

`AndroidManifest.xml`（app 级）：`<uses-permission>` / `<uses-feature>` / `<application android:name="dev.phonebridge.app.PhoneBridgeApp">`；Activity 与 Service 的 `<activity>/<service>` 声明随各自模块 manifest 合并进来，权限只在一处声明。

## 4. 关键设计决策

- **ADR-1 7 个模块而不是 10 个**：`lan` + `nearby` 合并为 `:transport`（共享 `LinkNode` 生命周期与权限，包内仍分两个子包）；home + picker + kit 合并为 `:feature:link`（同一功能域、picker 只被 home 启动、共用资源，拆开反而要提前造 `:ui:kit` 模块）。当出现第二个功能域时再拆出 `:ui:kit`。
- **ADR-2 `:core:protocol` 独立为纯 JVM**：协议规则是双端最容易漂移的部分，纯 JVM 可毫秒级单测（`VirtualPath`、`Range`、`advert` 14 字节、DTO 输出）；服务端只写 JSON，自带 `JsonWriter` 不引第三方。
- **ADR-3 用实例化的 `StatusStore` + `LinkLog` 取代 `object LinkState`**：写者唯一（orchestrator），读者只订阅；`ComponentState` 能表达"HTTP 正常、BLE 降级、P2P 失败"。测试里可 new 一个 store 注入。
- **ADR-4 依赖倒置**：`RootFs` SPI 放 protocol、`LanNode/BleNode/P2pNode` 接口放 runtime，`transport` 只实现接口；`storage` 提供 `RootFs` 实现与 `ServedRoot` 组装。结果是 `transport` 不依赖 `storage`，`PhoneHttpServer` 可脱离 Android 单测。
- **ADR-5 页面逻辑纯化**：`buildHomeModel` / `HomeModel` 不依赖 Android 组件（JVM 单测 6 项）；Activity 只做绑定，Compose 无状态 UI 只读模型。picker 的勾选/导航状态机在 `DirectoryPickerState`（依赖 `DirectoryBrowser`/`ShareStore`）；线程切换统一放 `DirectoryBrowser`（IO 执行器 + 主线程回调）。
- **ADR-6 资源归属**：UI 全部 Compose，`:feature:link` 只剩 `ic_folder.xml` 一个 vector（`painterResource` 引用）；主题、颜色、文案、启动图标在 `:app`。`ic_stat_link`/`ic_stat_disconnect` 通知图标放 `:service` 的 res（通知由 service 构建）。
- **ADR-7 UI 用 Jetpack Compose，业务层不引框架**：`gradle.properties` 开 `android.useAndroidX=true`；`:feature:link` 接入 `org.jetbrains.kotlin.plugin.compose`（随 Kotlin 2.2.10）、`compose-bom:2025.12.01`（ui/foundation/material3 1.10.0/1.4.0）、`activity-compose:1.11.0`。仍不引入 DI / Hilt、Lifecycle ViewModel、Navigation；服务/存储/传输层保持平台 API + `Handler` + 线程池，协程只出现在 Compose 的 `LaunchedEffect`（日志 1 Hz ticker、权限请求）里。

## 5. 线程与生命周期规则

| 线程 | 负责 |
|---|---|
| 主线程 | Activity、`LinkService` 回调、`LinkOrchestrator` 状态迁移、`StatusStore.publish`、通知刷新、BLE↔P2P 接线 |
| `LinkIo`（`DirectoryBrowser` 内单线程） | 目录浏览查询；`ServedRoots.open` 在各 root 初始查询时可放这里 |
| `lan-accept` 线程 + 缓存线程池 | 连接接受与每连接处理（`soTimeout=20s`，64 KiB 缓冲，阻塞写背压） |
| Binder 回调线程（BLE/P2P） | 传输实现内部切主线程或入队后再 `emit` |

生命周期：Activity 只发命令、读 `StatusStore.snapshot()`，不持有 `Service` 引用；`ShareStore`/`AppSettings` 通过 `graph` 单例访问；`Orchestrator.stop()` 幂等，WakeLock 释放放 `finally`；`LinkService` 仍 `START_STICKY` + `stopWithTask=false`。

## 6. 现有文件 → 目标位置

| 现文件 | 去向 | 变化 |
|---|---|---|
| `PhoneHttpServer.kt` | `:transport` `lan/PhoneHttpServer.kt` + `:core:protocol` 多个文件 | 只保留 HTTP 机制；DTO/路径/Range 下沉；构造入参改 `ServedRoot` + `log` |
| `DiscoveryResponder.kt` | `:transport` `lan/DiscoveryResponder.kt` | 应答文本/JSON 调 `DiscoveryProtocol`；日志走注入 |
| `BleAdvertiser.kt` | `:transport` `nearby/BleAdvertiser.kt` | 实现 `BleNode` 广播部分；负载编码调 `BleRendezvous` |
| `BleGattServer.kt` | `:transport` `nearby/BleGattServer.kt` | JSON 构造调 `BleRendezvous` |
| `P2pGroupOwner.kt` | `:transport` `nearby/P2pGroupOwner.kt` | 回调改为发 `LinkEvent` |
| `SafFs.kt` | `:core:storage` `SafFs.kt` | 实现 `RootFs`/`FsNode`；`SafFs.Node` 用 protocol 的 `FsNode` |
| `ShareStore.kt` | `:core:storage` `ShareStore.kt` | 去掉 `LinkState.log` 直接调用（改返回迁移信息或注入 log） |
| （新） | `:core:storage` `AppSettings.kt` / `DirectoryBrowser.kt` / `ServedRoots.kt` | 从 `LinkService`、两个 Activity 抽 |
| `LinkState.kt` | `:core:runtime` `LinkStatus.kt` + `StatusStore.kt` + `LinkLog.kt` | `object` → `graph` 持有的实例 |
| `Net.kt` | `:core:runtime` `Net.kt` | 不变 |
| `LinkService.kt` | `:service` `LinkService.kt` + `LinkOrchestrator.kt` + `LinkNotification.kt` + `WakeLockHolder.kt` + `DeviceIdentity.kt` | 拆分；常量迁移到 `LinkActions`/`AppSettings` |
| `MainActivity.kt` | `:feature:link` `home/MainActivity.kt` + `HomePresenter.kt` | 渲染逻辑纯化；prefs/Intent 细节移出 |
| `DirectoryPickerActivity.kt` | `:feature:link` `picker/DirectoryPickerActivity.kt` + `PickerSelection.kt` | 选择模型与持久化映射纯化；浏览走 `DirectoryBrowser` |
| `UiUtils.kt` | `:feature:link` `kit/EdgeToEdge.kt` | 不变 |
| `res/layout/*`、多数 `res/drawable/*` | `:feature:link/res` | 通知图标与启动图标留 `:service` / `:app` |
| `themes/colors/strings`、`mipmap-anydpi-v26` | `:app/res` | 不变 |

## 7. 落地记录（2026-12-15 已完成）

一次完成 7 个模块的拆分：`settings.gradle.kts` 建 7 个模块 → `:core:protocol`（含 `ProtocolTest` 13 项）→ `:core:runtime` → `:core:storage` → `:transport` → `:service` → `:feature:link` → `:app`；旧 `dev.phonebridge.app` 平铺文件与 `app/src/main/res` 中 UI 资源已搬迁删除。

验证结果：

- `./gradlew assembleDebug`：**BUILD SUCCESSFUL**；APK `app/build/outputs/apk/debug/app-debug.apk` 989,993 字节（拆分前 960,540，差值来自多模块/资源表）。
- `./gradlew :core:protocol:test`：13 tests, 0 failures, 0 errors（VirtualPath、HttpRange、Json/DTO、Discovery、BLE 14 字节负载、GATT JSON）。
- APK 合并清单检查：`PhoneBridgeApp`、`MainActivity`（LAUNCHER）、`DirectoryPickerActivity`、`LinkService`（`connectedDevice`、`stopWithTask=false`）、`WAKE_LOCK` 在内的 15 条权限均在。
- `lintDebug`：`:transport` 仍报既有的 BLE `MissingPermission` 类错误（拆分前就存在；权限声明在 `:app`，库模块单独 lint 看不到合并清单）；无新增业务逻辑类 error。
- **未做**：真机/模拟器运行时回归（本机无 AVD 镜像），行为回归清单同上一轮（多目录、通知断开、锁屏保活）。
- **待办（可选）**：抽 `PickerSelection`（picker 保存/别名合并规则的纯 JVM 版）、`contract/fixtures` 双端回放、给 `:transport` 的 `PhoneHttpServer` 加内存 `RootFs` 的 JVM 集成测试。

### 7.1 UI 迁移到 Jetpack Compose（2026-12-15 晚）

一次把 `:feature:link` 两个页面从平台 View + XML 换成 Compose，视觉与交互按原布局 1:1 复刻（色值、圆角、字号、spacing、文案不变）：

- 构建：`gradle.properties` `android.useAndroidX=true`；根 `build.gradle.kts` 加 `org.jetbrains.kotlin.plugin.compose` 2.2.10；`feature/link/build.gradle.kts` 开 `buildFeatures.compose = true`，接入 `compose-bom:2025.12.01`、`activity-compose:1.11.0`、`ui`/`foundation`/`material3`，并加 `testImplementation junit:4.13.2`。
- 代码：`MainActivity`/`DirectoryPickerActivity` 改为 `ComponentActivity` + `setContent`；新增 `HomeModel.kt`、`HomeScreen.kt`、`DirectoryPickerState.kt`、`DirectoryPickerScreen.kt`、`kit/Theme.kt`；`kit/EdgeToEdge.kt` 改为 `enableEdgeToEdge` 封装，Compose 侧用 `WindowInsets.safeDrawing`。
- 删除：`res/layout/*`（4 个）、`res/drawable/bg_*` 与 `card_bg.xml`（9 个）；保留 `ic_folder.xml`。
- 平台 API 对应：`startActivityForResult`/`onActivityResult` → `rememberLauncherForActivityResult`；`ListView`/`BaseAdapter` → `LazyColumn`；`Switch`/`CheckBox` → Material3 `Switch`/`Checkbox`；`OnBackInvokedCallback` + `onBackPressed` → `BackHandler`；`textIsSelectable` → `SelectionContainer`；`Handler` 1 Hz ticker → `LaunchedEffect` + `delay(1000)`；`onStart/onStop` 订阅 → `LifecycleEventObserver` + `DisposableEffect`。
- 验证：`./gradlew assembleDebug` **BUILD SUCCESSFUL**；APK `app/build/outputs/apk/debug/app-debug.apk` **11,061,973 字节**（debug 不混淆，Compose runtime/material3 带来的体积增长；旧 APK 966K/990K）；`./gradlew :feature:link:testDebugUnitTest` **6 tests, 0 failures**（`HomeModelTest`）；`./gradlew :core:protocol:test` 13 tests 通过；合并清单仍含 `MainActivity`(LAUNCHER)、`DirectoryPickerActivity`、`LinkService`。
- **未做**：真机/模拟器运行时回归（本机无连接设备与 AVD 镜像）——首帧、系统栏 insets、圆盘勾选、SAF 授权往返、旋转后状态保持需在真机核对。
- 已知取舍：Compose 没有原 XML 的逐像素保证，行高用近似 `lineHeight`；饼图/波纹用 Material 默认 ripple（比原 `ripple` drawable 略大）；`DirectoryPickerState` 未做进程死亡恢复（`rememberSaveable`/`SavedStateHandle`），与迁移前一致（依赖 `configChanges` 不重建）。

## 8. 边界与暂不做

- 只有 1 个 feature，不提前拆 `:ui:kit`、`:feature:home`、`:feature:picker`；出现第二个功能域（如配对页、设置页）时再从 `:feature:link` 抽 kit。
- 不做多 flavor、动态特性模块、KMP；业务层不引入协程与 DI 框架（协程只用于 Compose UI 内的 `LaunchedEffect`）。
- 传输不按未来可能出现的 USB/热点再预拆模块；新传输进 `:transport` 新子包即可。
- P1 的配对/TLS 属于协议扩展：进 `:core:protocol`（新增命名空间）与 `:transport`（连接层），不新开模块。

## 9. 鸿蒙端实现（harmony/，2026-12-16）

`harmony/` 是协议 v0.1 的 ArkTS 实现（HarmonyOS 6.0+ / API 20+），与 Android 端、电脑端 `phonebridge-mcp` 互通，PC 侧零改动。详细说明见 `harmony/README.md`。

### 9.1 分层（单 HAP 模块 `entry`，按目录分层）

- `ets/phonebridge/protocol/`：纯逻辑内核（不 import 任何 `@kit.*`），`ProtocolRouter` 负责认证 + 路由 + 6 个端点，`VirtualPath` / `HttpRange` / `Dtos` / `BleRendezvous` / `DiscoveryProtocol` / `HttpParse` / `Utf8` / `Sha256` 与 Android `:core:protocol` 逐条对应；根存储走 `RootFs` SPI（`protocol/Types.ets`）。
- `ets/phonebridge/storage/`：`AppSettings`（preferences：令牌/访问设置/设备 ID/可访问文件夹 JSON）、`SharedRoots`（可访问文件夹模型：读/写权限 `allow|ask|deny`、别名分配、JSON 编解码，纯逻辑）、`SharedFolder`（收件箱导入与旧版共享文件夹迁移）、`HarmonyFs`（`RootFs` 的 fileIo 实现，MIME 按扩展名推断）、`FileNaming`（纯逻辑文件名清洗/去重）。
- `ets/phonebridge/lan/`：`PhoneHttpServer`（`TCPSocketServer` 上自实现 HTTP/1.1 短连接 + 分块流式输出 + 出错重绑）、`DiscoveryResponder`（`UDPSocket` 8788，出错重建）。
- `ets/phonebridge/nearby/`：`BleAdvertiser`（`ble.startAdvertising`，Manufacturer Data 0xFFFF 14 字节）、`BleGattServer`（`ble.createGattServer` + `characteristicRead` 应答）、`BleRendezvousNode`、`P2pGroupOwner`（`wifiManager.createGroup` + 轮询 `getCurrentGroup`）。
- `ets/phonebridge/service/`：`LinkOrchestrator`（传输状态机与 StatusStore 唯一写入方；`LinkController` 单例负责长时任务、常驻通知、WantAgent 断开、文件导入/删除）。
- `ets/pages/Index.ets` + `ets/phonebridge/ui/Theme.ets`：ArkUI 首页，`HomeModel` 纯函数决定全部展示文案。

依赖方向与 Android 相同：`pages → service → {lan, nearby, storage} → protocol`；`protocol` 不知道平台 API。

### 9.2 与 Android 端的架构取舍

- **共享来源（2026-12-17 起改为可访问的文件夹）**：`LinkController.pickAndAddFolder()` 调系统文件夹选择器（`DocumentSelectMode.FOLDER`，API 26 起 Phone 支持）→ `fileShare.persistPermission` 持久授权（`module.json5` 声明 `ohos.permission.FILE_ACCESS_PERSIST`，normal/system_grant）→ 持久化为 `SharedRootEntry{uri,name,alias,readMode,writeMode}`；`LinkOrchestrator.buildRoots()` 按 `readMode/writeMode` 组装 `ServedRoot`，失效文件夹跳过并记日志。`ProtocolRouter` 执行读/写网关：读 `deny` → 403 `read_denied`，读 `ask` → 202 审批 + 获批后 120 秒租约（按 电脑×根）；写 `allow` → 200 立即执行，写 `ask` → 新建 200 直接执行、覆盖/移动/删除 202 审批，写 `deny` → 403 `write_denied`。旧版 `<filesDir>/shared` 导入副本首次启动迁移为 `/files`。
- **后台保活**：`PARTIAL_WAKE_LOCK` → 长时任务 `backgroundTaskManager.startBackgroundRunning(ctx, BackgroundMode.DATA_TRANSFER, wantAgent)`（`module.json5` 声明 `backgroundModes: ["dataTransfer"]`、`KEEP_BACKGROUND_RUNNING`）。
- **通知**：`notificationManager.publish`（`SERVICE_INFORMATION`，`isOngoing`）+ `actionButtons: [{ title: '断开连接', wantAgent }]`；WantAgent 以 `want.parameters.pbAction='stop'` 拉起 `EntryAbility`，`EntryAbility.onCreate/onNewWant` + `LinkController.handleWant` 执行停止。系统另显示一条长时任务自身通知。
- **HTTP 栈**：HarmonyOS 无内置 HTTP 服务端，`TCPSocketServer` 仅给 TCP 连接；`PhoneHttpServer` 负责请求头累积/解析（≤16 KiB，对应 Android 16 KiB 行上限）、`Connection: close` 响应封帧、`Content-Length` UTF-8 字节长度、文件按 64 KiB 分块 `RootFs.readRange` 写出。`TCPSocketServer.close()` 自 API 20 起提供，故 `compatibleSdkVersion=6.0.0(20)`。
- **自动 P2P 备用**：两端服务启动时始终准备 P2P，不提供应用内开关；电脑优先 UDP/LAN，跨网段或旧配对地址不可达时自动重新发现并尝试 P2P。
- **非致命降级**：UDP / BLE / P2P 失败只改各自 `ComponentState`/`P2pPhase` 并写日志；HTTP 绑定失败仍为致命错误（`failStart` 发布 `error`）。

### 9.3 验证

- `hvigorw assembleHap` 通过（API 24 SDK，`compatibleSdkVersion 6.0.0(20)`），unsigned HAP 约 454 KB。
- `harmony/tests/run-tests.mjs`：DevEco 自带 TypeScript 4.9.5 编译纯逻辑 `.ets` → CommonJS，`node --test` 跑 22 项全部通过。
- 模拟器（HarmonyOS 6.1.1(24)，Pura 90 x86_64）运行时实测：安装/启动/导入 PDF/启动服务/长时任务与通知/通知栏「断开连接」/后台 20 s/熄屏 40 s；`hdc fport` 后逐项核对 401、200、206 Range、415、400 `read_only`；`packages/phonebridge-mcp/test/e2e-device.mjs`（新增，可复用于真机）9 项检查通过。
- 未验证：真机 BLE 广播/GATT、Wi-Fi P2P（模拟器无对应能力，日志已确认降级路径生效）、真实跨机 UDP 发现应答（模拟器 NAT 无法注入；只确认 8788 绑定与报文单测）。
