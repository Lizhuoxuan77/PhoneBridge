# PhoneBridge 协议 v0.1（P0）

状态：P0 实现约定。手机端是服务端，电脑端 `phonebridge-mcp` 主动连接。
P0 只支持**同一局域网 + HTTP + Bearer 令牌**，只读文件。TLS / 配对 / 写操作见文末「保留与演进」。

## 1. 角色

| 角色 | 位置 | 说明 |
|---|---|---|
| Agent 宿主 | 电脑 | MCP Client，经 stdio 启动并调用 `phonebridge-mcp` |
| phonebridge-mcp | 电脑 | MCP Server；持配置、把工具调用翻译成对手机的 HTTP 请求，大文件落盘到本地工作区 |
| 手机端 LinkService | 手机 | 前台服务里的 HTTP 服务端；暴露被机主授权的根目录 |

`phonebridged` 守护进程在 P0 合并进 `phonebridge-mcp` 进程，代码边界留在 `src/link/`；P1 拆分。

## 2. 传输与认证（P0）

- 基址：`http://<手机局域网 IP>:<port>`，默认端口 `8787`。
- 所有 `/v1/*` 请求必须带 `Authorization: Bearer <token>`，令牌由手机端生成并在 App 界面显示。缺失或错误返回 `401 unauthorized`。
- 请求/响应均为 UTF-8 JSON（文件内容接口 `fs/content` 除外，返回原始字节）。连接短连接即可（`Connection: close`），P1 升级为 WSS 长连接。
- 服务端对不支持的方法返回 `405`。

## 3. 虚拟路径模型

- 绝对路径，`/` 分隔，必须 `GET` 参数里的 `path` 已 URL 解码（查询串用 `encodeURIComponent`）。
- `/` 代表「根列表」：`list` 返回全部根（每个根是一个 `kind=dir` 条目，`name`/`path` 为 `/<alias>`）。
- 第一段必须是已授权的根别名（如 `camera`、`downloads`、`docs`），之后是根目录内的相对路径（按显示名逐级匹配）。
- 机主可同时授权多个目录（Android 端上限 20 个），每个目录是一个独立根：`/` 的 `list` 与 `/v1/info.roots` 返回全部根，`search` 的 `root` 省略或为 `/` 时遍历所有根。Android 端旧版单目录升级后保留别名 `files`；新目录别名由目录名生成（小写 ASCII `[a-z0-9-]`，空则 `dir`，冲突追加 `-2`、`-3`…），实际别名以 `/v1/info` 为准。
- 任何段不得为空、不得是 `.` / `..`，不得含 `\`、NUL。违规返回 `400 invalid_path`；不存在返回 `404 not_found`。
- 机主只通过 SAF（Android）或启动参数（mock）授权根，**范围外一律不可达**，不存在任意文件系统浏览接口。

## 4. 条目对象（Entry）

```json
{
  "path": "/camera/DCIM/Camera/IMG_0001.jpg",
  "name": "IMG_0001.jpg",
  "kind": "file",
  "size": 48213,
  "mtimeMs": 1765780000000,
  "mime": "image/jpeg"
}
```

- `kind`：`file` | `dir`
- `size`：字节；目录为 `0`；未知为 `0`
- `mtimeMs`：Unix 毫秒（未知可省略）
- `mime`：可选，文件才带

## 5. 错误格式

非 2xx 响应体统一为：

```json
{ "error": { "code": "not_found", "message": "path not found: /camera/nope" } }
```

| HTTP | code | 含义 |
|---|---|---|
| 400 | `bad_request` | 参数缺失/格式错（如 limit 非法） |
| 400 | `invalid_path` | 路径含 `..`、空段等非法形式 |
| 400 | `not_a_directory` / `not_a_file` | 类型不符 |
| 401 | `unauthorized` | 令牌缺失或错误 |
| 404 | `not_found` | 路径/路由不存在 |
| 405 | `method_not_allowed` | 方法不支持 |
| 413 | `too_large` | 超出该接口大小上限（例如文本文件 > 1 MiB） |
| 415 | `not_text` | 内容含 NUL 字节，非文本，应改用 `fs/content` |
| 416 | `range_not_satisfiable` | Range 越界 |
| 400 | `read_only` | 写操作在 P0 被禁用 |
| 500 | `internal` | 服务端内部错误 |

## 6. 接口

### 6.1 `GET /v1/info`

```json
{
  "protoVersion": "0.1",
  "deviceId": "a1b2c3d4e5f6",
  "deviceName": "Mock Phone",
  "platform": "mock",
  "roots": [
    { "alias": "camera", "name": "Camera", "path": "/camera" },
    { "alias": "downloads", "name": "Downloads", "path": "/downloads" },
    { "alias": "docs", "name": "Documents", "path": "/docs" }
  ],
  "limits": {
    "maxTextReadBytes": 262144,
    "maxTextFileBytes": 1048576,
    "maxListLimit": 1000,
    "maxSearchLimit": 500
  },
  "timeMs": 1765780000000
}
```

`platform`：`mock` | `android`。`roots[].name` 为人类可读名，`path` 恒为 `/<alias>`。

### 6.2 `GET /v1/fs/list`

查询参数：`path`（必填）、`offset`（默认 0）、`limit`（默认 200，最大 1000）。

排序：目录在前，其余按名称不区分大小写升序。

```json
{
  "path": "/camera/DCIM/Camera",
  "entries": [ /* Entry[] */ ],
  "nextOffset": 200
}
```

`nextOffset` 为 `null` 表示没有更多；否则为下一页应传的 `offset`。

### 6.3 `GET /v1/fs/stat`

查询参数：`path`（必填，可为 `/` 或 `/camera`）。返回单个 Entry。

### 6.4 `GET /v1/fs/search`

查询参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `q` | 必填 | 名称子串，不区分大小写（最小 1 字符） |
| `root` | `/` | 起始虚拟路径，必须存在且为目录 |
| `kind` | `any` | `any` \| `file` \| `dir` |
| `limit` | `50` | 1..500，命中数上限 |

```json
{ "matches": [ /* Entry[] */ ], "truncated": false, "visited": 128 }
```

服务端保证有限：最多访问 20000 个节点、3000 ms 超时，超限时 `truncated: true` 并返回已找到的结果。

### 6.5 `GET /v1/fs/read_text`

查询参数：`path`（必填）、`offset`（字节偏移，默认 0）、`limit`（字节数，默认 65536，最大 262144）。

- 文件总大小 > 1 MiB → `413 too_large`。
- 读取区间含 NUL 字节 → `415 not_text`。
- 其余按 UTF-8 解码，非法序列替换为 U+FFFD。

```json
{
  "path": "/docs/todo.md",
  "encoding": "utf-8",
  "offset": 0,
  "bytesRead": 42,
  "totalSize": 42,
  "truncated": false,
  "text": "..."
}
```

### 6.6 `GET /v1/fs/content`

原始字节下载，支持 `Range: bytes=start-end` / `bytes=start-`。

- 200：`Content-Length: total`、`Accept-Ranges: bytes`、`Content-Type: application/octet-stream`（或更具体类型）。
- 206：`Content-Range: bytes start-end/total`、`Content-Length: end-start+1`。
- 416：`Content-Range: bytes */total`，错误码 `range_not_satisfiable`。
- 仅支持单区间；无法解析或多区间时按 200 全量返回。
- 目录 → `400 not_a_file`。

## 7. 设备自动发现（UDP 广播，v0.1 已实现）

PC 端在未配置 `PHONEBRIDGE_URL` 时自动找手机，适用同一 LAN 与手机热点两种 P0 场景。

- 端口：UDP `8788`（可用 `PHONEBRIDGE_DISCOVERY_PORT` 覆盖，主要用于测试）。
- 探测：PC 向 `255.255.255.255:8788`、本机各 IPv4 网卡的定向广播地址以及 `127.0.0.1:8788` 发送 UTF-8 文本 `PHONEBRIDGE_DISCOVER 1`。
- 应答：手机向探测包的源地址/源端口回单播 JSON：

```json
{ "phonebridge": 1, "deviceId": "android-c4564091dfcc", "deviceName": "LMR-AL00", "platform": "android", "port": 8787 }
```

- PC 以应答包源地址 + `port` 得到 `http://<ip>:<port>`，之后照常带 Bearer 令牌访问；发现不改变认证，**令牌仍需配置一次**（P1 扫码配对后才省掉）。
- phonebridge-mcp 缓存发现结果 60 秒；请求报 `unreachable` 时清缓存，下次调用重新发现。
- 手机端 UDP 8788 绑定失败不影响 HTTP 服务，只记日志（可改回手动填 `PHONEBRIDGE_URL`）。
- 限制：广播只能穿过同一二层网段；跨网段或被客户端隔离的 Wi-Fi 发现不到，需要手动地址或手机热点。

### 7.1 BLE 广播发现（可选，与 UDP 并存）

用于 UDP 广播到不了、甚至不在同一网段的场合：BLE 负责“会合”（找到手机），可经 GATT 读取手机的 P2P 连接信息后再加入 Wi-Fi Direct 组；文件数据仍走 Wi-Fi HTTP。

- **手机端（Android）**：服务运行时用 `BluetoothLeAdvertiser` 发 **可连接（connectable）** legacy 广播，不带设备名；需要蓝牙开启并授予「附近设备」权限（Android 12+：`BLUETOOTH_ADVERTISE` + `BLUETOOTH_CONNECT`；Android 11 及以下为安装时 `BLUETOOTH`/`BLUETOOTH_ADMIN`）；不支持多广播的机型跳过并在日志说明；停止服务即停止广播。广播成功时同时启动 `BleGattServer`（见 §7.1.1）。
- **广播负载**：Manufacturer Specific Data，Company ID `0xFFFF`，14 字节：

| 偏移 | 长度 | 字段 |
|---|---|---|
| 0 | 2 | magic `0x50 0x4C`（"PL"） |
| 2 | 1 | version = 1 |
| 3 | 1 | flags：bit0 = 含 IPv4；**bit1 = P2P 已就绪（GATT 已写入连接信息）** |
| 4 | 2 | HTTP 端口，uint16 小端（当前 8787） |
| 6 | 4 | IPv4，网络字节序（无可用地址时为 0.0.0.0 且 flags bit0=0） |
| 10 | 4 | idHash = SHA-256(deviceId) 前 4 字节 |

- **PC 端（phonebridge-mcp，未配置 `PHONEBRIDGE_URL` 时）**：先 UDP 发现（约 1.2 s），无应答则调用 BLE 扫描辅助程序 `PHONEBRIDGE_BLE_SCANNER`；默认 Windows 用 `tools/ble-scan.ps1`（Windows PowerShell 5.1 + WinRT `BluetoothLEAdvertisementWatcher`，主动扫描；无可用蓝牙时约 1 s 内以退出码 3 失败）。辅助程序每行输出一个 JSON：

```json
{"address":"123456789012345","rssi":-60,"port":8787,"ip":"192.168.43.1","idHash":"1a2b3c4d","p2p":true}
```

  `address` 为蓝牙地址（十进制，也有假测试用 `aa:bb:...`），供 GATT 读取；`p2p` 对应 flags bit1。退出码 0 正常、2 初始化/启动失败、3 watcher 中止（没有可用蓝牙）。任何平台都可自定义该命令，只要遵守同样的输出格式。
- **选择与后续**：丢弃 `ip` 为空 / `0.0.0.0` 的条目，按 RSSI 从强到弱取第一个：
  - `p2p=true` 且电脑有 GATT 读取能力 → 读 GATT（§7.1.1）拿手机 P2P 连接信息 → 用其中的 `p2pDeviceName` 加入 Wi-Fi Direct 组 → 用组内地址访问，`phonebridge_status.link.via = ble-p2p`；
  - 否则直接用广播里的 IPv4 + `port` 访问，`via = ble`（旧行为，只给地址）；
  - 发现结果缓存 60 s，`unreachable` 时清缓存并释放 P2P。
- **安全**：BLE 广播明文且可伪造、GATT 读取不鉴权，只当发现与会合线索；P0 的 Bearer 令牌走明文 HTTP，P1 TLS + 配对后根治。
- **限制**：iOS 不支持后台 BLE 广播；PC 需要蓝牙适配器（本仓库开发机无蓝牙硬件；PC 侧只验证了假扫描器/假 GATT 链路与无蓝牙错误路径）；广播里的 IPv4 是发起广播时的地址，手机切网后需重启服务刷新。

#### 7.1.1 GATT 会合（已实现）

手机当 Wi-Fi Direct 组所有者后，PC 通过 BLE GATT 读取“连哪个 P2P 设备”的信息，再交给 Windows Wi-Fi Direct 加入组（WPS 完成鉴权，**不交换密码**）：

- **Service UUID**：`6e2f8a10-7b3c-4d5e-9f01-50484f4e454c`
- **Characteristic UUID**：`6e2f8a11-7b3c-4d5e-9f01-50484f4e454c`（只读，READ）
- **值**：UTF-8 JSON，例如

```json
{"v":1,"ready":true,"goIp":"192.168.49.1","port":8787,"ssid":"DIRECT-...","p2pDeviceName":"PhoneBridge","deviceName":"LMR-AL00"}
```

  - `ready=false`（P2P 未开启或尚在创建）时只有 `v/ready/port/deviceName`，没有 `goIp`；
  - `p2pDeviceName` 取自 P2P 组所有者设备名，用于电脑在 Wi-Fi Direct 扫描结果里匹配目标设备（也可退回 `PHONEBRIDGE_P2P_DEVICE` 的名字匹配）；
  - `goIp` 为组所有者地址；`ssid` 仅作调试/后续扩展，不参与加入；
  - 广播 flags bit1 仅在 P2P 就绪后置位（`BleAdvertiser.setP2pReady(true)`，约 300 ms 后以新标志重启广播）；停止/失败时复位。
- **电脑端**：`tools/ble-gatt.ps1`（WinRT `BluetoothLEDevice.FromBluetoothAddressAsync` → `GetGattServicesForUuidAsync` → `GetCharacteristicsForUuidAsync` → `ReadValueAsync`），输出一行：

```json
{"event":"gatt","ok":true,"address":"123456789012345","info":{...}}
```

  失败时 stderr 给出 `GATT_*` 原因并退出非零（2 初始化/地址、3 找不到设备、4 服务或特征不存在、5 读取失败、6 值非法）。`PHONEBRIDGE_GATT_HELPER` 可替换该命令（测试用假 helper）。读取超时 8 s。
- **安全说明**：该特征无需配对即可读，附近任何 BLE 设备都能拿到 `goIp`、`ssid`、`p2pDeviceName`、`deviceName`；因此刻意不放 passphrase，也不放任何 HTTP 令牌。P2P 组本身仅用于传数据，无外网。

### 7.2 Wi-Fi P2P（Wi-Fi Direct）直连（与 UDP/BLE 并存）

手机与电脑**不在同一 Wi-Fi、也不开热点**时使用：手机做 P2P Group Owner（GO），电脑作为 P2P Client 加入手机创建的组，再在组内网（`192.168.49.0/24`）访问同一个 HTTP 服务。发现顺序：① UDP 广播（同一二层网段，`via=udp`）→ ② BLE 会合：扫描广播 → 读 GATT 连接信息（§7.1.1）→ 用其中的 `p2pDeviceName` 加入 P2P（`via=ble-p2p`）；广播没有 P2P 标志或 P2P 关闭时退回广播 IP 直连（`via=ble`）→ ③ 直连 P2P 兜底：电脑没有蓝牙或没扫到广播时，直接按名字加入（`via=p2p`）。

- **手机端（Android，`P2pGroupOwner.kt`）**：
  - 服务启动且勾选「启用 Wi-Fi P2P 直连」时调用 `WifiP2pManager.initialize` + `createGroup` 成为 GO；若已有组（上次残留）则复用。停止服务时 `removeGroup`。
  - 组所有者地址由 `Net.p2pIPv4()` 从 `p2p*` 网卡读取（标准为 `192.168.49.1`，读不到时回退到该默认值）。HTTP 服务绑定 `0.0.0.0`，无需改端口。
  - 尽力把 P2P 设备名设为 `PhoneBridge`（`setDeviceName` 非公开 SDK，反射失败则保留系统默认名）。P2P 就绪后 `group.owner.deviceName` 经 GATT 提供给电脑（`p2pDeviceName`），电脑据此匹配目标；GATT 不可用时按 `PHONEBRIDGE_P2P_DEVICE`（默认 `PhoneBridge`）或“唯一附近 P2P 设备”匹配。
  - 权限：Android 13+ 需 `NEARBY_WIFI_DEVICES`（`neverForLocation`）；Android 12 及以下需 `ACCESS_FINE_LOCATION`（部分 ROM 还要求打开定位开关）。页面新增 P2P 复选框与状态行。
- **PC 端（Windows，`tools/wifidirect.ps1` + `src/link/p2p.ts`）**：
  - UDP 无应答且需要走 P2P 时（② GATT 就绪，或 ③ 没有 BLE 广播），启动辅助脚本（PowerShell 5.1 + WinRT `Windows.Devices.WiFiDirect.WiFiDirectDevice`）：`DeviceInformation.FindAllAsync(WiFiDirectDevice.GetDeviceSelector())` 枚举附近 P2P 设备 → 匹配设备名（优先 GATT 的 `p2pDeviceName`，否则 `PHONEBRIDGE_P2P_DEVICE` 含 `PhoneBridge`；没有匹配但只有一个候选时选它）→ `WiFiDirectDevice.FromIdAsync(id)` 加入组 → 等 P2P 网卡拿到 `192.168.49.x` 地址后向 stdout 打印一行并保持进程存活以持有连接：

```json
{"event":"joined","goIp":"192.168.49.1","pcIp":"192.168.49.23","port":8787,"deviceName":"PhoneBridge","networkName":""}
```

    连接断开时输出 `{"event":"disconnected"}` 并退出 1；`-ParentPid` 对应进程消失时自行退出。脚本另有 `-Action check`（只检查虚拟适配器，不扫描）与 `-Action list`（列出附近 P2P 设备）。
  - phonebridge-mcp 收到 `joined` 后以 `http://<goIp>:8787` 访问手机；`phonebridge_status.link.via` 为 `ble-p2p`（BLE 会合 + GATT + P2P）或 `p2p`（直连 P2P 兜底）。之后复用同一活动会话，不重复加入；MCP 进程退出或链路 `unreachable` 时 kill 辅助进程释放连接。`PHONEBRIDGE_P2P_HELPER` 可替换辅助命令（测试 / 其他平台）。
- **限制**：PC 侧目前仅 Windows；需要支持 Wi-Fi Direct 的无线网卡（驱动需创建 `Microsoft Wi-Fi Direct Virtual Adapter`）；电脑若只有一块无线网卡，加入 P2P 组期间可能断开原来的 Wi-Fi/热点（WorkBuddy 还需联网时，电脑应另接网线或用手机 USB 共享网络）；P2P 组不提供外网，只用于电脑↔手机直连；Android 各厂商 ROM 对 `createGroup` 的并发与权限行为仍需真机验证。

mDNS（`_phonebridge._tcp`，TXT：`id`, `name`, `proto=0.1`）—— 规划在 P1 补，作为不依赖广播的补充。

## 8. 保留接口（P0 不实现，返回 `400 read_only` 或 404）

- `PUT /v1/fs/content?path=&overwrite=`、`POST /v1/fs/mkdir`、`POST /v1/fs/move`、`DELETE /v1/fs/content` —— P2，需手机端机主确认。
- `GET /v1/ws`（升级 WebSocket）—— P1/P2 事件与通知。
- 配对：`POST /v1/pair/{begin,finish}`（QR 一次性码 + X25519 + 6 位核对码），之后 HTTPS/WSS + 证书固定 —— P1。
- 传输扩展：LocalOnlyHotspot 兜底、USB（adb）—— 后续；对上层只暴露同一个 `open() -> 已认证会话`。Wi-Fi Direct（手机 GO + Windows 加入）已实现，见 §7.2。

## 9. MCP 工具（phonebridge-mcp 暴露给 Agent）

| 工具 | 参数 | 行为 |
|---|---|---|
| `phonebridge_status` | — | 连通性、设备信息、根列表、工作区路径、链路方式（`link.mode`: `configured` / `discovery`；`link.via`: `configured` / `udp` / `ble-p2p` / `p2p` / `ble`）；不返回令牌 |
| `phonebridge_list_dir` | `path`, `offset?`, `limit?` | 列出目录 |
| `phonebridge_stat` | `path` | 单个条目元数据 |
| `phonebridge_search` | `query`, `root?`, `kind?`, `limit?` | 按名称搜索 |
| `phonebridge_read_text` | `path`, `offset?`, `limit?` | 小文本直接返回；二进制或超大文件报错并提示用 `phonebridge_fetch` |
| `phonebridge_fetch` | `path`, `dest?` | 流式下载到工作区；返回 `localPath`, `size`, `sha256`；默认路径 `<workspace>/<deviceId>/<虚拟路径去前导斜杠>` |

约定：

- 成功结果：`content[0].text` 为格式化 JSON。
- 失败结果：`isError: true`，`content[0].text` 为 `{"error":{"code":"...","message":"..."}}`。
- `dest` 只能是工作区内的相对路径（或工作区内的绝对路径），越界拒绝（`invalid_dest`）。
- `phonebridge_fetch` 先写 `<target>.part-<rand>`，完成后原子重命名；失败清理临时文件。
- 令牌永不进入工具输出或日志。
