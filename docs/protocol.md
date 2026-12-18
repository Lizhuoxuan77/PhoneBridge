# PhoneBridge 协议 v0.3

状态：P0 + M1 + M2 + M3（弹窗配对 / 最近 / 缩略图 / 过滤 / 索引 / 文本编码与行范围 / 批量 zip / 收件箱 / 临时共享 / 审计 / 写入与回收站）+ `screen` 扩展（`GET /v1/screen` 当前界面快照：截图 + UI 树；Android 与 mock 提供无障碍 UI 树，HarmonyOS 仅截图）+ `cast` 扩展（`GET /v1/cast/stream` 连续 H.264 视频流，不使用截图轮询）。手机端是服务端，电脑端 `phonebridge-mcp` 主动连接。
传输仍是同一局域网 + HTTP + Bearer 凭据（全局令牌或配对得到的设备令牌）；TLS / 证书固定见文末「保留与演进」。

## 1. 角色

| 角色 | 位置 | 说明 |
|---|---|---|
| Agent 宿主 | 电脑 | MCP Client，经 stdio 启动并调用 `phonebridge-mcp` |
| phonebridge-mcp | 电脑 | MCP Server；持配置/配对凭据、把工具调用翻译成对手机的 HTTP 请求，大文件落盘到本地工作区 |
| 手机端 LinkService | 手机 | 前台服务里的 HTTP 服务端；暴露被机主授权的根目录，弹窗/通知确认配对与写入，记录审计 |

`phonebridged` 守护进程暂合并进 `phonebridge-mcp` 进程，代码边界留在 `src/link/`。

## 2. 传输与认证

- 基址：`http://<手机局域网 IP>:<port>`，默认端口 `8787`。
- 所有 `/v1/*` 请求必须带 `Authorization: Bearer <token>`，缺失或错误返回 `401 unauthorized`。`/v1/pair/request` 与 `/v1/pair/status` 例外（免鉴权，由配对状态机限流）。
- 令牌有两种，服务端都接受：
  - **设备令牌**：配对时由手机按电脑发放（32 字节随机串），手机只存 SHA-256；可单台撤销（手机「已配对电脑」）。手机端由令牌反查电脑名，用于写入确认弹窗与审计。
  - **旧全局令牌**：App「高级（手动连接）」展示，兼容 mock / 旧版客户端。
- 请求/响应均为 UTF-8 JSON（文件内容 `fs/content`、`fs/thumbnail`、`fs/zip` 返回原始字节；`cast/stream` 返回 PBV1 视频帧流）。普通连接使用短连接（`Connection: close`）；`/v1/cast/stream` 例外，保持长连接直到任一端停止。
- 请求体上限：JSON 请求 ≤ 16 KiB；`PUT /v1/fs/content` ≤ `limits.maxWriteBytes`（64 MiB）。超限返回 `413 too_large`。
- 非 GET 请求：
  - 已实现的写/动作路由按 §6.10–§6.12 处理（成功 = `200` 立即结果，或 `202` + `{status:"pending", approvalId}` 等待手机确认）；读取权限为「询问」时读请求同样可能返回 `202` 待审批（§6.14）。
  - 其它方法/路径返回 `405 method_not_allowed`（除非认证失败先返回 `401`）。

## 3. 虚拟路径模型

- 绝对路径，`/` 分隔，必须 `GET` 参数里的 `path` 已 URL 解码（查询串用 `encodeURIComponent`）。
- `/` 代表「根列表」：`list` 返回全部根（每个根是一个 `kind=dir` 条目，`name`/`path` 为 `/<alias>`）。
- 第一段必须是已授权的根别名（如 `camera`、`downloads`、`docs`、`files`、`inbox`），之后是根目录内的相对路径（按显示名逐级匹配）。
- 机主可同时授权多个目录（上限 20 个），每个目录是一个独立根；**根下所有层级的子目录与文件都继承该根权限并可访问**，不是只开放第一层。每个文件夹的**读取 / 写入权限**各自为 `allow`（允许）/ `ask`（询问）/ `deny`（禁止），语义见 §6.14。`/v1/info.roots` 返回全部根（含权限档位）。`inbox` 是应用私有收件箱根（始终存在，`readMode=allow`、`writeMode=deny`）；`inbox` 之上允许的写入仅限 §6.12 的清空收件箱。
- 保留目录 `.phonebridge-trash`：每个可写根内的隐藏回收站（`<root>/.phonebridge-trash/<tsMillis>/...`）。**任何读路径**（list/stat/search/recent/tree/read_text/content/thumbnail/zip/写入目标）遇到该段都按不存在处理（读 404，写 400 `invalid_path`）；列表/搜索/索引自动隐藏它。
- 任何段不得为空、不得是 `.` / `..`，不得含 `\`、NUL。违规返回 `400 invalid_path`；不存在返回 `404 not_found`。
- 机主只通过 SAF（Android）、应用沙箱（HarmonyOS/mock）或启动参数授权根，**范围外一律不可达**，不存在任意文件系统浏览接口。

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
| 400 | `bad_request` | 参数缺失/格式错（如 limit 非法、lines 语法错、编码不支持） |
| 400 | `invalid_path` | 路径含 `..`、空段、保留目录等非法形式 |
| 400 | `not_a_directory` / `not_a_file` | 类型不符 |
| 400 | `cross_root` | move 的源与目标不在同一个根 |
| 400 | `cannot_delete_root` | 试图删除/移动共享根本身 |
| 401 | `unauthorized` | 令牌缺失或错误（或设备已被撤销） |
| 403 | `write_disabled` | 未配置审批队列（无法执行需要手机确认的写入） |
| 403 | `write_denied` | 该根写入权限为「禁止」（`writeMode=deny`） |
| 403 | `read_denied` | 该根读取权限为「禁止」（`readMode=deny`） |
| 403 | `screen_disabled` | 手机无法提供界面快照：Android 无障碍服务未启用/未连接；鸿蒙端未授予截屏权限 |
| 403 | `cast_disabled` / `cast_unsupported` | 实时投屏功能开关关闭或当前平台不支持；不得静默降级为截图轮询 |
| 403 | `cast_denied` | 用户拒绝本次系统屏幕采集授权 |
| 409 | `cast_busy` | 同一手机已有活动投屏会话或待确认授权请求 |
| 504 | `cast_timeout` | 等待用户完成系统投屏授权超时 |
| 403 | `read_needs_approval` | 该根读取权限为「询问」但审批通道不可用（正常不会出现） |
| 404 | `not_found` | 路径/路由不存在 |
| 405 | `method_not_allowed` | 方法不支持 |
| 409 | `already_exists` | 目标已存在（写入/创建/移动且未传 overwrite） |
| 409 | `not_empty` | 目录非空且未传 recursive |
| 413 | `too_large` | 超出接口大小上限（文本 >1 MiB、请求体 >64 MiB、zip 过大） |
| 415 | `not_text` | 内容含 NUL 字节，非文本（指定 UTF-16 编码时除外） |
| 415 | `not_image` | 缩略图目标不是图片或无法解码 |
| 416 | `range_not_satisfiable` | Range 越界 |
| 429 | `pairing_busy` | 手机端待确认配对请求已达上限（3 个） |
| 500 | `internal` | 服务端内部错误 |

## 6. 接口

### 6.1 `GET /v1/info`

查询参数：`details=1`（可选，布尔）时每根附带 `entryCount`、`totalBytes`、`truncated`（手机端限时/限量遍历，可能截断）。

```json
{
  "protoVersion": "0.3",
  "deviceId": "a1b2c3d4e5f6",
  "deviceName": "Mock Phone",
  "platform": "mock",
  "capabilities": {
    "pairing": "ecdh-p256-sas-v1",
    "recent": true,
    "thumbnail": true,
    "searchFilters": true,
    "index": true,
    "zip": true,
    "inbox": true,
    "audit": true,
    "writes": true,
    "screen": true,
    "control": true,
    "cast": true,
    "textEncodings": ["utf-8", "gbk", "utf-16le", "utf-16be"]
  },
  "roots": [
    { "alias": "camera", "name": "Camera", "path": "/camera", "status": "ok", "writable": false, "readMode": "allow", "writeMode": "deny" },
    { "alias": "inbox", "name": "收件箱", "path": "/inbox", "status": "ok", "writable": false, "readMode": "allow", "writeMode": "deny" }
  ],
  "limits": {
    "maxTextReadBytes": 262144,
    "maxTextFileBytes": 1048576,
    "maxListLimit": 1000,
    "maxSearchLimit": 500,
    "maxRecentLimit": 200,
    "maxWriteBytes": 67108864,
    "maxZipFiles": 20,
    "maxZipBytes": 268435456
  },
  "timeMs": 1765780000000,
  "sessionExpiresAtMs": 1765783600000
}
```

- `platform`：`mock` | `android` | `harmony`。
- `roots[].status`：`ok` | `missing` | `denied`（授权失效的根不再被静默吞掉）。
- `roots[].writable`：兼容字段，等价于 `writeMode != "deny"`。可写根默认所有写入直接执行；只有根档位或安全中心路径规则为 `ask` 时才进入审批。
- `roots[].readMode` / `roots[].writeMode`：文件夹权限档位 `allow` | `ask` | `deny`（§6.14）。inbox 恒为 `allow` / `deny`。
- `capabilities.index` 反映搜索索引是否开启。
- `capabilities.screen`：当前能否提供 `/v1/screen` 界面快照（Android 端无障碍服务已启用且已连接时为 `true`；mock 由 `--screen on|off` 控制；HarmonyOS 端已授予截屏权限时为 `true`）。
- `capabilities.control`：当前能否执行 `/v1/control`。Android 需同时开启系统无障碍服务与 App「允许电脑操控」（默认关闭）；HarmonyOS 恒为 `false`；mock 由 `--control on|off` 控制。
- `capabilities.cast`：当前是否允许 MCP 请求 `/v1/cast/stream`。Android/HarmonyOS 由 App「实时投屏」功能开关决定；开关本身不启动采集，实际视频流由 `cast_start` 触发系统授权后创建。mock 由 `--cast on|off` 控制。该能力与 `screen` 截图授权相互独立。
- `sessionExpiresAtMs`：仅在临时共享（1 小时后自动停）启用时出现，Unix 毫秒。

### 6.2 `GET /v1/fs/list`

查询参数：`path`（必填）、`offset`（默认 0）、`limit`（默认 200，最大 1000）。
排序：目录在前，其余按名称不区分大小写升序。隐藏 `.phonebridge-trash`。

```json
{ "path": "/camera/DCIM/Camera", "entries": [ /* Entry[] */ ], "nextOffset": 200 }
```

### 6.3 `GET /v1/fs/stat`

查询参数：`path`（必填，可为 `/` 或 `/camera`）。返回单个 Entry；保留目录/回收站路径返回 404。

### 6.4 `GET /v1/fs/search`

| 参数 | 默认 | 说明 |
|---|---|---|
| `q` | 必填 | 名称子串，不区分大小写（最小 1 字符） |
| `root` | `/` | 起始虚拟路径，必须存在且为目录 |
| `kind` | `any` | `any` \| `file` \| `dir` |
| `limit` | `50` | 1..500，命中数上限 |
| `ext` | 无 | 逗号分隔扩展名（`jpg,mp4,pdf`）或类别（`image,video,audio,doc`）；设置后只匹配文件 |
| `since` / `until` | 无 | 修改时间范围（Unix 毫秒，闭区间；需要 `mtimeMs`） |
| `minSize` / `maxSize` | 无 | 文件字节数范围（只匹配文件） |
| `sort` | 无 | `name`（升序）\| `mtime`（降序）\| `size`（降序）；省略保持遍历/索引顺序 |

```json
{ "matches": [ /* Entry[] */ ], "truncated": false, "visited": 128, "total": 3, "source": "index" }
```

- 手机端开启搜索索引（`capabilities.index=true`）且索引就绪时使用索引（`source:"index"`，结果完整、受索引构建上限约束）；否则退回限时遍历（`source:"walk"`，最多访问 20000 节点 / 3000 ms / 2000 候选，超限 `truncated:true`）。
- `total` 为截断前匹配数；`truncated` 为 `true` 表示还有更多或数据被截断。

### 6.5 `GET /v1/fs/read_text`

查询参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `path` | 必填 | 文件虚拟路径 |
| `offset` | 0 | 字节偏移（未指定 `lines` 时生效） |
| `limit` | 65536 | 字节数（最大 262144） |
| `encoding` | `auto` | `auto` \| `utf-8` \| `gbk` \| `utf-16` \| `utf-16le` \| `utf-16be`；`auto` 按 BOM 判断，无 BOM 按 UTF-8；`utf-16` 无 BOM 按 LE |
| `lines` | 无 | 行范围：`10-20`、`10-`（到末尾）或 `7`（单行），**1 起始、闭区间** |

- 文件总大小 > 1 MiB → `413 too_large`。
- 字节模式：读取区间含 NUL 字节 → `415 not_text`（除非 `encoding` 为 UTF-16 系列或 auto 识别到 UTF-16 BOM）。
- 行模式：整文件按编码解码后按 `\r\n`/`\n`/`\r` 分行（末尾换行不产生额外空行），返回所请求行，单次最多 262144 字符（超出截断并 `truncated:true`）。

```json
{
  "path": "/docs/lines.txt",
  "encoding": "utf-8",
  "offset": 0,
  "bytesRead": 20,
  "totalSize": 42,
  "truncated": false,
  "text": "line two\nline three",
  "lineStart": 2,
  "lineEnd": 3,
  "totalLines": 5
}
```

- `lineStart`/`lineEnd`/`totalLines` 仅在 `lines` 模式出现；`encoding` 为实际使用的编码。

### 6.6 `GET /v1/fs/content`

原始字节下载，支持 `Range: bytes=start-end` / `bytes=start-`（单区间）。
200 / 206 / 416 同 v0.2（`Accept-Ranges: bytes`、`Content-Range`）。目录 → `400 not_a_file`。

### 6.7 `GET /v1/fs/recent`

查询参数：`root`（默认全部根）、`kind`（默认 `file`）、`ext`（同 search）、`since`（Unix 毫秒）、`limit`（默认 50，最大 200）。
按 `mtimeMs` 倒序，结果结构同 search（含 `source`）。手机端索引就绪时走索引，否则限时遍历。

### 6.8 `GET /v1/fs/thumbnail`

查询参数：`path`（必填）、`maxEdge`（默认 1024，64..2048）。
成功返回 200，`Content-Type: image/jpeg`（mock 手机不转码；手机端把长边缩到 `maxEdge` 并把 JPEG 压到约 ≤300 KB）。非图片/无法解码 → `415 not_image`；目录 → `400 not_a_file`。
> HarmonyOS 端当前未实现该端点（返回 `404 not_found`），电脑端提示改用 `phonebridge_fetch`。

### 6.9 弹窗配对（免复制令牌）

电脑端无需预置令牌：`phonebridge_status` 返回 `pairing_required` 后调用 MCP 工具 `phonebridge_pair`。密码学：**P-256 ECDH → HKDF-SHA256 → 6 位 SAS 核对码 + AES-256-GCM 密封设备令牌**（`ecdh-p256-sas-v1`）。可选：`phonebridge_pair {openPage:true}` 在本机 `127.0.0.1` 启动配对页面显示核对码与实时状态（或由 Agent 复述核对码）。

#### 6.9.1 `POST /v1/pair/request`（免鉴权）

请求体：`{v:1, clientId, clientName, clientPlatform, pubKey(base64 SPKI DER)}`
响应：`{v:1, pairId, phoneDeviceId, phoneName, phonePlatform, pubKey, expiresInSec:60}`
- 同一 `clientId` 在 pending 期间幂等返回同一 `pairId`；待确认上限 3 条，超出 `429 pairing_busy`；60 秒过期。
- 手机端弹窗/通知展示电脑名与核对码 `sas = HKDF-SHA256(shared, salt=UTF8(pairId), info="phonebridge-sas", 4) mod 1,000,000` 补零 6 位（显示 `xxx xxx`）。

#### 6.9.2 `GET /v1/pair/status`（免鉴权）

参数：`pairId`（必填）、`wait`（0..25000 ms）。HarmonyOS 端不阻塞，立即返回当前状态（电脑端节流轮询）。

| 状态 | 响应 |
|---|---|
| `pending` | `{"status":"pending"}` |
| `approved` | `{"status":"approved","sealed":"<base64>","phone":{"deviceId","name","platform"}}` |
| `denied` / `expired` | `{"status":"denied"}` / `{"status":"expired"}` |
| 不存在/已清理 | `404 not_found`（电脑端视作 `expired`） |

`sealed = base64(nonce[12] || ciphertext || tag[16])`；密钥 `HKDF(shared, salt=pairId, info="phonebridge-token", 32)`，AES-256-GCM，AAD=`UTF8(pairId)`，明文为设备令牌。
电脑端解密后写入 `~/.phonebridge/config.json` 的 `credentials[]`（含 `url`，支持多台手机）；手机只存令牌哈希，可单台撤销。

### 6.10 搜索索引（M2）

- `GET /v1/index/status`（鉴权）：
  ```json
  {
    "enabled": true, "ready": true, "building": false,
    "entries": 128, "truncated": false, "updatedAtMs": 1765780000000, "source": "index",
    "roots": [ { "alias": "camera", "entries": 12, "truncated": false, "updatedAtMs": 1765780000000 } ]
  }
  ```
  手机端索引是每根轻量条目快照（path/name/kind/size/mtimeMs/mime），服务运行时限速构建/刷新（超过 60 秒或写入后失效重建，受 20000 节点 / 3000 ms 上限约束，超限 `truncated:true`），可在 App 关闭（关闭后 `enabled:false`、search/recent 退回 `walk`）。
- `POST /v1/index/rebuild`（鉴权，空 body 或 `{}`）：立即重建；返回状态对象并附 `"ok": true|false`（索引关闭时 `ok:false` 且不构建）。

### 6.11 批量打包 `POST /v1/fs/zip`（M2）

请求体 JSON：`{ "paths": ["/camera/a.jpg", "/docs/b.txt"] }`（1..20 个**文件**虚拟路径）。
成功：`200`，`Content-Type: application/zip`，body 为 zip 字节（store 或 deflate 均可；电脑端解包支持两者）。
- 条目名：`<alias>/<根内相对路径>`（无前导 `/`），UTF-8 文件名；重名追加 `~2`。
- 任一目标不存在 → `404 not_found`；目录 → `400 not_a_file`；总大小超过上限 → `413 too_large`。
- 手机端在内存中组装（上限 `limits.maxZipBytes`，HarmonyOS/mock 为 store 无压缩；Android 用 `ZipOutputStream` 流式压缩）。

### 6.12 收件箱（M2）

`/inbox` 是始终存在的根（应用私有目录，收件箱内容可由系统分享面板「分享到 PhoneBridge」写入，或由 App 已实现入口导入）。MCP `phonebridge_inbox` 通过普通 `fs/*` 端点列/取 `/inbox` 下文件；清空通过：

`POST /v1/inbox/clear`（鉴权，body `{}` 或空）→ 走 §6.13 审批流程；批准后把 `/inbox` 顶层条目移入 `/inbox/.phonebridge-trash/<ts>/`。结果：`{ "removed": n, "trashedTo": "/inbox/.phonebridge-trash/<ts>" | null }`。

### 6.13 写入与审批（M3）

**由共享根权限与安全中心路径规则共同决定**（§6.14）。`allow` 直接执行并返回 `200` + 结果对象；`ask` 进入手机审批并返回 `202`；`deny` 返回 `403 write_denied`。可写根（含旧版 `writable=true`）默认映射为 `writeMode=allow`，**上传、覆盖、新建、移动和删除均不再默认审批**。根档位为 `ask` 时保留兼容行为：新建直接执行，覆盖/移动/删除询问。安全中心命中规则后按该规则的 `read/write/delete` 动作独立决策，不再区分新建或覆盖。

```json
HTTP/1.1 202 Accepted
{ "status": "pending", "approvalId": "…", "action": "write.put", "path": "/docs/a.txt", "bytes": 1234, "expiresInSec": 60 }
```

（若手机端策略直接执行，也可返回 200 + 结果对象；电脑端两种都接受。）

#### 6.13.1 端点

| 端点 | 请求 | 说明 |
|---|---|---|
| `PUT /v1/fs/content?path=&overwrite=1` | 原始字节 body（≤ `limits.maxWriteBytes`） | 创建/覆盖文件（原子替换）；最终写入模式为 `allow` 直接 `200`，`ask` 审批；已存在且未 `overwrite` → `409 already_exists`；目标是目录 → `400 not_a_file`；父目录必须存在 |
| `POST /v1/fs/mkdir` | `{path, parents?: true}` | 创建目录；最终写入模式为 `allow` 直接 `200`，`ask` 审批；`parents=false` 且父目录不存在 → `404 not_found`；已存在 → `409 already_exists` |
| `POST /v1/fs/move` | `{from, to, overwrite?: false}` | 同根移动/重命名，源和目标分别匹配写入规则，任一 `deny` 则拒绝、任一 `ask` 则审批；跨根 → `400 cross_root`；目标是共享根 → `400 bad_request`；目录移入自身 → `400 bad_request`；目标存在且未 overwrite → `409 already_exists` |
| `POST /v1/fs/delete` | `{path, recursive?: false}` | 移入回收站；根路径 → `400 cannot_delete_root`；非空目录且未 recursive → `409 not_empty`；结果 `{path, trashedTo}` |
| `POST /v1/inbox/clear` | `{}` 或空 | 清空 `/inbox`（见 §6.12）；结果 `{removed, trashedTo}` |

常见失败：根写权限为「禁止」→ `403 write_denied`；根写权限为「询问」且修改/删除所需的审批队列不可用 → `403 write_disabled`（新建不依赖审批队列）；路径含 `.phonebridge-trash` → `400 invalid_path`。

#### 6.13.2 审批状态 `GET /v1/fs/approval`（鉴权）

参数：`approvalId`（必填）、`wait`（0..25000 ms，长轮询；HarmonyOS 端立即返回当前状态）。

| 状态 | 响应 |
|---|---|
| `pending` | `{"status":"pending","action":"write.put"}` |
| `approved` | `{"status":"approved","action":"…","result":{…}}`（`result` 为对应端点的结果对象，如 Entry + `sha256`/`overwritten`） |
| `failed` | `{"status":"failed","action":"…","error":{"code":"already_exists","message":"…"}}`（批准后执行失败，如并发冲突） |
| `denied` / `expired` | `{"status":"denied","action":"…"}` / `{"status":"expired","action":"…"}` |
| 不存在/已清理 | `404 not_found` |

- 待确认操作 60 秒 TTL；服务停止时待确认操作按 `denied` 处理，PC 轮询仍能读到终态。
- 手机端**前台**用确认弹窗（拒绝 / 允许，点击外部不关闭），**后台**用高优先级通知（正文含电脑名与操作摘要，带允许/拒绝动作按钮）。
- 写入结果对象：
  - put/mkdir/move：Entry 字段 + `sha256`、`overwritten`（put）
  - delete：`{ "path": "/docs/a.txt", "trashedTo": "/docs/.phonebridge-trash/1765780000000/a.txt" }`
- 回收站：删除/清空只是移动到同级根下 `.phonebridge-trash/<tsMillis>/…`，可手动恢复；不在任何读接口中出现。

### 6.14 文件夹权限：读 / 写 × 允许 / 询问 / 禁止

每个根带两个独立档位 `readMode`、`writeMode` ∈ `allow` | `ask` | `deny`。Android / mock 默认 `readMode=allow`，旧 `writable` 映射为 `allow` / `deny`；HarmonyOS 保留每根三档设置。安全中心的路径规则在此基础上进一步细化，根级 `deny` 仍是硬边界，不能被路径规则重新放开。

| 档位 | 读取（list / stat / search / recent / read_text / content / thumbnail / zip） | 新建（PUT 新文件 / mkdir） | 修改与删除（PUT 覆盖 / move / delete / inbox.clear） |
|---|---|---|---|
| `allow` | 直接放行 | 直接执行，`200` + 结果对象 | 直接执行，`200` + 结果对象 |
| `ask` | 首次返回 `202 {status:"pending", approvalId, action:"read.*"}`，机主在手机点「允许」后该电脑在 **120 秒租约**内对该文件夹及全部子目录免再询问；拒绝/60 秒超时保持拒绝，重试会重新弹窗 | 直接执行，`200`，不弹窗 | 每次操作弹窗确认（`202` + 轮询 `/v1/fs/approval`，其余同 §6.13） |
| `deny` | `403 read_denied` | `403 write_denied` | `403 write_denied` |

读取「询问」的完整流程（电脑端 `phonebridge-mcp` 已透明处理，对上层工具无感）：

1. 读请求未带有效租约 → 手机入队审批（`action` 如 `read.list` / `read.stat` / `read.read_text` / `read.content` / `read.search` / `read.recent` / `read.zip`，`path` 为所读路径），返回 `202` + 待审批 JSON（结构与 §6.13 相同）。
2. 电脑轮询 `GET /v1/fs/approval?approvalId=…`；手机弹窗/通知点「允许」后状态变为 `approved`，`result` 为 `{ "root": "<alias>", "expiresAtMs": … }`（同时写入该电脑对此根的读取租约，120 秒）。
3. 电脑**原样重试**该请求（无需额外参数）：租约有效 → 正常 `200`/`206`/zip 字节；拒绝 / 过期 → 请求再次得到 `202`（新审批）或由电脑端直接报错。
4. 租约按 `（clientId, 根别名）` 隔离：不同电脑互不共享；更改权限、移除文件夹或重启服务后失效。

多根操作的规则：
- `GET /v1/fs/list`（`path=/`）、`/v1/info`、`/v1/index/status`、`/v1/audit` 不触发读取审批；`readMode=deny` 的根不出现在 `/` 根列表、全局搜索与最近文件中，`/v1/info` 仍可看到其档位。
- `search` / `recent`：显式带 `root` 时按该根权限审批；不带 `root` 时只覆盖 `readMode=allow` 的根（「询问」的根需显式指定并获批，「禁止」永不参与）。
- `zip` 跨多个根时按路径顺序逐个根过网关，缺租约的根每次返回一条 `202`，全部获批后才会打包返回。
- 搜索索引只为 `readMode=allow` 的根构建（「询问」的根不提前扫描，获批后走现场遍历）。

#### 6.14.1 安全中心：文件安全路径规则

Android 与 HarmonyOS 均提供「安全 → 文件安全」，机主可添加共享虚拟路径（如 `/downloads/private` 或 `/`），分别设置 `read` / `write` / `delete` 为 `allow` / `ask` / `deny`。路径既可直接输入，也可通过「选择目录 / 文件」在**已经授权的共享根内**逐级浏览，选择当前目录或某个文件；选择器不会申请新的存储权限。规则持久化在手机本地，最多 100 条，运行时立即生效，无需重启服务。

- 路径按段匹配：命中该文件/目录本身及其全部后代；`/` 匹配所有共享根。规则从上到下匹配，**首条命中后停止**，新规则默认添加到顶部且三项均为 `ask`；界面支持修改、删除和上下移动。
- 未命中时使用所在根的权限。根级读取/写入 `deny` 不可被路径规则越过；规则只能细化已共享根内的访问。
- `read=ask` 获批后，同一电脑对命中规则获得 120 秒读取租约；`write/delete=ask` 每次操作单独审批。列表、搜索和最近文件会隐藏 `deny` 及尚未获得租约的 `ask` 路径，避免泄露名称和元数据。
- 删除规则独立于写入规则；移动同时检查源和目标的写入规则。回收站行为不变。

### 6.15 审计日志（M3）

`GET /v1/audit?limit=50&since=&action=`（鉴权）：
- `limit` 1..500（默认 50）；`since` Unix 毫秒；`action` 前缀过滤（如 `write`、`write.put`、`pair`）。
- 响应：`{ "entries": [ { "atMs", "action", "clientId", "clientName", "path"?, "targetPath"?, "ok", "detail"? } ], "total": n }`，按时间倒序，`total` 为过滤后总数。
- 事件：`pair.approve` / `pair.deny` / `pair.revoke` / `pair.revoke_all`；`write.put` / `write.mkdir` / `write.move` / `write.delete` / `inbox.clear`（成功 `ok:true`）；对应的 `.denied` / `.expired`（`ok:false`）；批准后失败记录为原 action + `ok:false` + `detail`。
- 手机端内存环形缓冲保留最近 500 条；**永不记录令牌**。Android/HarmonyOS 的 App 界面也可查看最近事件。

### 6.16 当前界面快照 `GET /v1/screen`（screen 扩展）

查询参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `includeImage` | `1` | `1/true` 附带截图 base64；`0/false` 只返回 UI 树（更小更快） |
| `maxEdge` | `1080` | 截图最长边（像素，320..2048）；等比缩放后 JPEG 压到约 ≤300 KB |
| `maxNodes` | `300` | 返回的 UI 节点上限（1..1000）；超出时 `nodesTruncated=true` |

鉴权：Bearer 令牌（设备令牌或旧全局令牌）；不按文件夹权限审批（快照由机主在系统设置/权限弹窗单独授权）。
不可用时：Android 无障碍服务未启用/未连接、鸿蒙端未授予截屏权限 → `403 screen_disabled`。

成功 `200`（`Content-Type: application/json`）：

```json
{
  "capturedAtMs": 1765780000000,
  "platform": "android",
  "width": 1080,
  "height": 2400,
  "orientation": "portrait",
  "density": 2.75,
  "packageName": "com.example.notes",
  "activity": "com.example.notes.MainActivity",
  "title": "备忘录",
  "windows": [
    {
      "id": 194,
      "type": "application",
      "packageName": "com.example.notes",
      "title": "备忘录",
      "bounds": [0, 0, 1080, 2400],
      "focused": true,
      "active": true
    }
  ],
  "nodes": [
    {
      "id": 3,
      "parent": 2,
      "depth": 2,
      "text": "会议纪要",
      "desc": "返回",
      "hint": "搜索备忘录",
      "viewId": "com.example.notes:id/item_title",
      "cls": "android.widget.TextView",
      "pkg": "com.example.notes",
      "bounds": [96, 552, 500, 608],
      "clickable": true,
      "longClickable": true,
      "editable": false,
      "checkable": true,
      "checked": true,
      "selected": true,
      "enabled": true,
      "focused": true,
      "scrollable": true,
      "visible": true
    }
  ],
  "nodeCount": 23,
  "nodesTruncated": false,
  "accessibility": { "enabled": true, "windowsIncluded": true },
  "uiEvents": { "count": 42, "lastAtMs": 1765780000123, "lastType": "TYPE_WINDOW_CONTENT_CHANGED" },
  "screenshot": {
    "mime": "image/jpeg",
    "width": 540,
    "height": 1200,
    "bytes": 48213,
    "data": "<base64>"
  },
  "errors": ["screenshot_requires_android_11"]
}
```

- `nodes`：按遍历顺序扁平列出可见且「有意义」的节点（有 text/desc/hint，或可点击/长按/可编辑/可勾选/可滚动/聚焦/选中）；`id` 为返回数组内的 0 起始序号，`parent` 指向最近的已返回祖先（无则 `null`）；`bounds` 为屏幕像素 `[left, top, right, bottom]`；布尔标记为 true 时出现（`enabled` 为 false 时出现）；`text`/`desc`/`hint` 单条截断到 500 字符。
- `nodeCount`：遍历到的有意义节点总数；`nodes.length` 受 `maxNodes` 限制，`nodesTruncated=true` 表示有节点被截断（或遍历达到保护上限/超时）。
- `windows`：当前交互窗口列表（`type`: `application` | `input_method` | `system` | `accessibility_overlay` | …），`focused`/`active` 为 true 时出现；`bounds` 同节点坐标。
- `activity` / `title`：前台窗口的 Activity 类名（若收到事件）与应用标题/窗口标题，可能省略。
- `uiEvents`（Android 与 mock；HarmonyOS 等没有无障碍事件能力的端省略此字段）：无障碍服务累计收到的 UI 事件计数——`TYPE_WINDOW_STATE_CHANGED`、`TYPE_WINDOWS_CHANGED`、`TYPE_WINDOW_CONTENT_CHANGED` 每次 +1，`count` 单调递增；`lastAtMs` / `lastType` 是最近一次事件的时间与类型（`count=0` 时省略）。计数在本次快照采样开始前读取，不随 `includeImage`/`maxEdge`/`maxNodes` 变化。它只是「界面有没有动静」的**辅助证据**：动画或局部刷新可能只发事件不改语义树，部分应用也会少发事件；**语义是否变化仍以 `nodes` 树比较为准**。PC 端用它区分「界面完全没反应」与「正在反应」：`/v1/control` 返回动作完成时的 `uiEventCount`，之后快照的 `uiEvents.count` 减它即该动作后新增的事件数。
- `screenshot`：`includeImage` 且截图成功时为 `{mime, width, height, bytes, data(base64)}`；否则 `null`。Android 端输出 JPEG（`maxEdge` 限制长边、≤ ~300 KB）；mock 输出 PNG。截图失败（如 Android 11 以下、系统拒绝、超时）仍返回 `200` + UI 树，并把原因放进 `errors[]`（如 `screenshot_requires_android_11`、`screenshot_failed_<code>`、`screenshot_timeout`）；树采集失败同样记入 `errors[]`。
- 快照本身只读；点击/输入/手势注入走独立的 `POST /v1/control`（§6.17），且需另行开启「允许电脑操控」。
- **Android 端**通过 `AccessibilityService` 实现（`canRetrieveWindowContent` + `flagRetrieveInteractiveWindows` + `canTakeScreenshot`），机主在系统无障碍设置启用「PhoneBridge 界面与操控」后才生效，关闭后立即返回 `403 screen_disabled`；UI 树（节点/窗口/前台包名）与截图均来自无障碍服务。
- **HarmonyOS 端**仅提供屏幕截图：主进程 `screenshot.capture()`（`ohos.permission.CUSTOM_SCREEN_CAPTURE`，normal 级用户授权，授权一次长期生效），应用在后台同样可用。说明：鸿蒙商用版已对三方应用关闭无障碍节点树查询（`AccessibilityExtensionAbility` 自 API 12 起废弃，新接口为系统接口，需 system_basic 级 `ohos.permission.ACCESSIBILITY_EXTENSION_ABILITY` 权限），因此鸿蒙端不实现 UI 树 —— `accessibility.enabled` 恒为 `false`、`nodes`/`windows` 为空数组；未授予截屏权限时 `403 screen_disabled`，截图失败原因记入 `errors[]`（如 `screenshot_failed_screenshot_permission_not_granted`）。

### 6.17 电脑直连操控 `POST /v1/control`（control 扩展）

供 `phonebridge_control` MCP 工具操控 Android 手机；该 HTTP 路由是 MCP 服务器与手机之间的内部协议。Bearer 鉴权与 `/v1/screen` 相同，不按文件夹权限审批；机主必须先启用「PhoneBridge 界面与操控」无障碍服务，再在 App「设置 → 电脑访问权限」单独打开「允许电脑操控」（默认关闭）。两个条件任一不满足时 `capabilities.control=false`，请求返回 `403 control_disabled`。

请求体为 JSON，坐标使用手机物理像素（可直接取 `/v1/screen` 的 `nodes[].bounds` 计算中心点）：

| action | 字段 | 行为 |
|---|---|---|
| `tap` | `x`, `y` | 单击坐标 |
| `long_press` | `x`, `y`, `durationMs?` | 长按，默认 700 ms（100..10000） |
| `swipe` | `x`, `y`, `x2`, `y2`, `durationMs?` | 从起点滑到终点，默认 300 ms（50..5000） |
| `key` | `key` | 系统按键：`back` / `home` / `recents` / `notifications` / `quick_settings` |
| `set_text` | `text` | 用 `ACTION_SET_TEXT` **替换**当前焦点可编辑输入框的内容，最长 4096 字符；需先点击输入框获得焦点 |

示例：

```http
POST /v1/control
Authorization: Bearer <device-token>
Content-Type: application/json

{"action":"tap","x":540,"y":1200}
```

成功 `200`：`{"ok":true,"action":"tap","performedAtMs":1765780000000,"uiEventCount":42}`。`uiEventCount` 为动作完成时手机端累计的无障碍 UI 事件计数（Android；无此能力的端省略），客户端可用之后 `/v1/screen` 的 `uiEvents.count` 与之比较判断动作是否带来新的界面动静。参数错误为 `400 bad_request`；手势被系统拒绝/取消或输入框拒绝写入为 `409 control_failed`；无焦点输入框为 `409 no_focused_input`；系统回调超时为 `504 control_timeout`。执行结果按 `control.<action>` 写入审计日志，不记录输入文字或令牌。

- **Android**：通过 `AccessibilityService.dispatchGesture`、`performGlobalAction` 与 `AccessibilityNodeInfo.ACTION_SET_TEXT` 实现；同一时刻只执行一个操控命令。该能力可操作前台任意应用，只应在可信局域网内对可信电脑开启。
- **HarmonyOS**：三方应用没有无障碍手势注入 API，`capabilities.control` 恒为 `false`，路由明确返回 `403 control_unsupported`，不静默忽略。

电脑端通过 `phonebridge_control` MCP 工具使用本路由。典型流程为 `phonebridge_screen` 获取节点坐标 → `phonebridge_control` 执行；确定性动作不再强制逐步截图，`returnScreen:true` 可在同一 MCP 调用中执行并取结果图。`phonebridge_control_batch` 在电脑端串行复用本路由，一次 MCP 调用执行 1..50 个动作并按 `never/final/each` 取图；逐动作 `settleMs`（0..10000）与 `waitFor` 均在电脑端实现，不进入 `/v1/control` 请求。`waitFor` 复用通用 package/activity/activitySuffix/target 条件，支持 `absent`、`stableFrames`、timeout 和 poll。settle/条件等待可被 cancel/stop 即时中断；控制已发出时返回 `controlExecuted:true`。过期动作默认终止后续预测链，只有显式 `continueOnExpired:true` 才继续。

`phonebridge_automate` 是 MCP 进程内的闭环流程执行器：一次接收 1..50 步 `tap/long_press/swipe/key/set_text/wait_for/assert`，在每步需要目标时读取最新 `/v1/screen`，按 `viewId/text/desc/hint/pkg/cls` 和状态标志解析唯一节点并计算坐标，再调用原有 `/v1/control`。`wait_for` 与控制步骤的 `waitFor` 默认每 120ms 轮询纯 UI 树，支持 package/activity/activitySuffix/target 和连续两次一致匹配；`stableFrames` 可指定 1..20 帧，`absent:true` 可等待目标消失；目标输入会先点击并等待聚焦。成功默认仅返回完成数和页面摘要，失败返回 `ok:false`、`failedStep`、`error` 与紧凑树，`returnScreen:on_error` 可附单张截图。`commit` 只标记用户明确要求的外部副作用步骤，执行器不自动重试失败动作。最后一个控制步骤没有 `waitFor` 且请求最终观测时，PC 端先等待 UI 树安静（连续两次语义一致，默认上限 `finalSettleMs=800`，0 关闭）再取最终截图/快照，结果附 `finalSettle`；`nodesTruncated=true` 时 `target_not_found`/`assertion_failed` 的错误信息附带提高 `maxNodes` 的提示。Android 端快照带 `uiEvents` 时，`finalSettle` 另给 `uiEventsSinceAction`（相对动作前基线的累计新增事件数），「树未变且无任何新事件」时标 `noUiEventsSinceAction:true`；`wait_timeout` 诊断追加等待期间的事件信息（`UI events during wait: N (last: TYPE)` 或 `no UI events during wait`）；事件仅作辅助证据，变化判定仍以树比较为准。

`phonebridge_screen_session` 串行复用 `/v1/screen` 维护采样帧、语义状态、节点 diff、revision、取消和过期检查；同设备轮询、批次与流程共用串行锁，不并发读取/操控。`frameId` 每次采样递增，`stateId` 仅语义 UI 变化时递增；`basedOnFrame` 要求同一采样，`basedOnState` 允许无变化轮询但拒绝语义变化。帧还包含包名/Activity/方向/窗口的 `contextHash`，控制可用 `maxFrameAgeMs` 拒绝过旧观察。自适应轮询默认开启，稳定时降频、变化时加速、错误时退避，范围由 min/maxIntervalMs 限制。这些均为电脑端编排，未改变手机请求/响应 schema。

所有模型侧快照入口支持 PC 端投影参数 `clickableOnly/includeWindows/nodes=changed`；changed 相对该设备上一次返回给模型的快照计算，附 `removedNodes` 和 `projection` 统计。会话内部仍保存完整原始树，条件匹配、context/state 与 diff 不使用裁剪树。`control/control_batch` 通过 `screenOptions` 同时设置采集与投影参数。

### 6.18 连续实时投屏 `GET /v1/cast/stream`（cast 扩展）

Bearer 鉴权与 `/v1/screen` 相同，不使用文件夹权限。该端点输出**连续硬件编码 H.264**，不调用 `/v1/screen`、不轮询截图、不保存 MP4，也不把视频帧送入模型上下文。

查询参数：`maxWidth`（默认 720，320..1920）、`fps`（默认 15，1..30）、`bitrate`（默认 2000000 bit/s，250000..12000000）。每部手机同时只允许一个会话；功能关闭返回 `403 cast_disabled`，用户拒绝返回 `403 cast_denied`，授权超时返回 `504 cast_timeout`，已有会话或待确认请求返回 `409 cast_busy`，参数错误返回 `400 bad_request`。

成功立即返回 `200` 并保持长连接：

```http
Content-Type: application/x-phonebridge-h264
X-PhoneBridge-Screen-Width: 1280
X-PhoneBridge-Screen-Height: 2856
Cache-Control: no-store
```

响应体为 PBV1 帧序列。每帧包含 32 字节大端头和 Annex B H.264 负载：

| 偏移 | 类型 | 字段 |
|---|---|---|
| 0 | 4 字节 | magic `PBV1` |
| 4 | uint16 | 头长度，固定 32 |
| 6 | uint16 | flags：bit0 `CODEC_CONFIG`，bit1 `KEY_FRAME` |
| 8 / 12 | uint32 | 编码宽度 / 高度 |
| 16 | int64 | presentationTimeUs |
| 24 | uint32 | 从 0 开始的帧序号 |
| 28 | uint32 | 负载字节数，最大 8 MiB |
| 32 | bytes | Annex B NAL 单元；config 帧含 SPS/PPS |

`DELETE /v1/cast/stream` 显式停止当前会话，幂等返回 `200 {"ok":true}`；MCP 停止时优先调用它，客户端断开 HTTP 作为兜底，两者都必须释放采集与编码器。SPS/PPS 可来自独立 config 帧，也可来自关键帧内的 NAL 单元，接收端两种形式都必须处理。

- **Android**：`MediaProjection → VirtualDisplay → MediaCodec Surface H.264`。App「设置 → 实时投屏」只是持久功能允许开关；GET 请求到达后才拉起系统授权（后台同时发高优先级通知），等待用户同意后创建会话。每次新会话都重新走授权流程，是否展示确认弹窗由系统决定；关闭功能开关会停止当前会话。
- **HarmonyOS**：Native `AVScreenCapture → Surface VideoEncoder H.264`，经线程安全 N-API 回调交给 ArkTS HTTP 长连接。系统授权在启动采集时弹出；不提供电脑手势注入。
- **PC / Viewer**：`phonebridge-mcp` 解 PBV1、保留 SPS/PPS，并把视频样本转成 AVCC，通过仅监听 `127.0.0.1` 的 WebSocket 发给本地 Viewer；浏览器使用 WebCodecs 解码。`viewerUrl` 含随机会话凭证，不包含手机长期 Bearer 令牌。Android 的 Viewer 点击/滑动/按键经归一化坐标映射后复用 `/v1/control`；是否允许由 `control` 参数和手机操控权限共同决定。

## 7. 设备自动发现（UDP 广播，已实现）

- 端口 UDP `8788`（`PHONEBRIDGE_DISCOVERY_PORT` 可覆盖）。探测包：`PHONEBRIDGE_DISCOVER 1`。
- 应答 JSON：`{ "phonebridge": 1, "deviceId", "deviceName", "platform", "port": 8787 }`；PC 以源地址 + `port` 访问。
- 电脑端缓存发现结果 60 秒；`unreachable` 时清缓存。发现不改变认证（仍需配对或手动令牌）。
- UDP 绑定失败不影响 HTTP 服务。

### 7.1 BLE 广播发现（可选，与 UDP 并存）

- 广播 Manufacturer Data（Company `0xFFFF`，14 字节）：`magic "PL" | version=1 | flags(bit0 IPv4, bit1 P2P 就绪) | port | IPv4 | idHash`。
- PC 端 BLE 扫描（`tools/ble-scan.ps1` / `PHONEBRIDGE_BLE_SCANNER`）输出每行一个 JSON：`{"address","rssi","port","ip","idHash","p2p"}`；只当发现线索，不承载文件与令牌。

#### 7.1.1 GATT 会合（已实现）

- Service UUID `6e2f8a10-7b3c-4d5e-9f01-50484f4e454c`，Characteristic UUID `6e2f8a11-…`（只读）。
- 值：`{"v":1,"ready":true,"goIp":"192.168.49.1","port":8787,"ssid":"…","p2pDeviceName":"PhoneBridge","deviceName":"LMR-AL00"}`（`ready=false` 时无 `goIp`）。
- PC 端 `tools/ble-gatt.ps1` / `PHONEBRIDGE_GATT_HELPER` 读取后交给 P2P 辅助加入组；失败码 `GATT_*`。

### 7.2 Wi-Fi P2P（Wi-Fi Direct）直连（与 UDP/BLE 并存）

- 手机做 P2P Group Owner（`192.168.49.1` 常见），电脑作为 Client 加入同一 HTTP 服务。发现顺序：UDP → BLE 会合/GATT → P2P；`link.via` = `udp` | `ble-p2p` | `ble` | `p2p` | `configured`。
- 电脑端 `tools/wifidirect.ps1` / `PHONEBRIDGE_P2P_HELPER`：`{"event":"joined","goIp","pcIp","port","deviceName","networkName"}` 后保持进程存活持有连接；断开输出 `{"event":"disconnected"}`。
- 限制：P2P 组无外网，仅用于手机↔电脑直连；单无线网卡电脑加入组期间可能断开原 Wi-Fi/热点。

mDNS（`_phonebridge._tcp`）规划在后续版本。

## 8. 保留接口（未实现）

- `GET /v1/ws`（升级 WebSocket 事件推送）——后续。
- TLS / 证书固定：当前配对核对码与加密令牌可防被动嗅探者在配对时替换密钥，但文件流量仍为明文 HTTP，仅建议可信局域网使用。
- 传输扩展：LocalOnlyHotspot 兜底、USB（adb）——后续。
- HarmonyOS 端 `fs/thumbnail` 与 `fs/content` 的 `Range`（已实现 StreamSpec；缩略图未实现）；HarmonyOS 端扫码/分享接收仅完成协议与入口，待真机验证。

## 9. MCP 工具（phonebridge-mcp 暴露给 Agent）

所有工具都支持可选 `device` 参数（`deviceId`、手机名子串或 1 起始序号）在已配对的多台手机间选择，默认第一台/当前手机。成功结果 `content[0].text` 为格式化 JSON；失败 `isError:true` 且 `content[0].text` 为 `{"error":{"code","message","hint"?}}`。

| 工具 | 参数 | 行为 |
|---|---|---|
| `phonebridge_pair` | `waitMs?`, `openPage?` | 发起/等待配对；批准后保存设备令牌与手机 URL（多设备）；`openPage` 启动本机配对页面 |
| `phonebridge_status` | `details?`, `device?` | 连通性、设备、能力、根（含 `writable`/`status`，`details` 含条目数/大小/索引状态）、配对态、`devices` 列表、`sessionExpiresAtMs`、工作区、链路方式；未配对返回 `pairing_required` |
| `phonebridge_list_dir` | `path`, `offset?`, `limit?`, `device?` | 列出目录 |
| `phonebridge_stat` | `path`, `device?` | 单个条目元数据 |
| `phonebridge_search` | `query`, `root?`, `kind?`, `limit?`, `ext?`, `since?`, `until?`, `minSize?`, `maxSize?`, `sort?`, `device?` | 按名称搜索并过滤/排序（返回 `source`/`total`） |
| `phonebridge_recent` | `root?`, `kind?`, `ext?`, `since?`, `limit?`, `device?` | 按修改时间倒序列文件 |
| `phonebridge_tree` | `path?`, `depth?`, `limitPerDir?`, `maxDirs?`, `device?` | 递归目录概览（电脑端多次 `list_dir` 组装） |
| `phonebridge_thumbnail` | `path`, `maxEdge?`, `device?` | 返回 MCP image 内容块（JPEG ≤300 KB）+ 元数据 |
| `phonebridge_screen` | `includeImage?`, `maxEdge?`, `maxNodes?`, `clickableOnly?`, `includeWindows?`, `nodes?`, `device?` | 当前界面快照：MCP image 内容块（截图，独立 image 块）+ JSON 无障碍快照（前台包名/标题/窗口/节点）；`includeImage:false` 仅文本树；无截图权限或无障碍未开启见 `screen_disabled`/`errors` |
| `phonebridge_screen_session` | `action`, `sessionId?`, `intervalMs?`, `adaptive?`, `min/maxIntervalMs?`, `includeImage?`, 快照投影参数, `includeSnapshot?`, `historyLimit?`, `device?` | 常驻感知：缓存最新帧与最近 20 份 diff；`frameId` 按采样递增，`stateId` 按语义变化递增；`status` 不访问手机；支持取消/停止 |
| `phonebridge_automate` | `steps[]`, `timeoutMs?`, `pollMs?`, `returnScreen?`, `returnSnapshot?`, `finalSettleMs?`, `screenOptions?`, 会话/状态/上下文/帧年龄保护, `device?` | MCP 内闭环执行语义 UI 流程；目标解析、条件等待、断言、输入聚焦、紧凑结果；复用既有 screen/control 路由，控制步骤仅 Android |
| `phonebridge_control` | 原控制参数 + `returnScreen?`, `settleMs?`, `waitFor?`, `screenOptions?`, 会话/状态/上下文/帧年龄/过期保护, `device?` | 执行 Android 控制；默认不取图；支持会话版本、旧采样/语义状态与过期保护 |
| `phonebridge_control_batch` | `actions[]`, `returnScreen?`, `screenOptions?`, `stopOnError?`, `continueOnExpired?`, 会话/状态/上下文/帧年龄保护, `device?` | 一次调用串行执行 1..50 个已知 `/v1/control` 动作；最终/逐步/不取图；取消跳过未执行动作 |
| `phonebridge_cast_start` | `maxWidth?`, `fps?`, `bitrate?`, `control?`, `device?` | 启动连续 H.264 投屏，返回 `sessionId/viewerUrl/state`；Agent 应立即把 `viewerUrl` 作为网页预览打开 |
| `phonebridge_cast_status` | `sessionId` | 只读 PC 缓存中的连接状态、帧数、字节数、尺寸与错误，不访问手机 |
| `phonebridge_cast_stop` | `sessionId` | 中断视频流、关闭 Viewer WebSocket 并释放手机采集/编码资源 |
| `phonebridge_read_text` | `path`, `offset?`, `limit?`, `encoding?`, `lines?`, `device?` | 小文本内联返回，支持 GBK/UTF-16 与行范围；二进制或超大文件报错并提示 `phonebridge_fetch` |
| `phonebridge_fetch` | `path?` 或 `paths[]`, `dest?`, `ifChanged?`, `device?` | 单文件或批量（≤20）流式下载到工作区；`ifChanged` 默认 true |
| `phonebridge_fetch_many` | `paths[]`(1..20), `zip?`, `destDir?`, `ifChanged?`, `device?` | 批量下载；`zip:true` 时手机打包 zip 并解包到 `destDir`，返回逐文件 `{name,localPath,size,sha256}`；`zip:false` 时逐项结果 + 失败清单 |
| `phonebridge_inbox` | `action: list\|fetch\|clear`, `path?`, `limit?`, `device?` | 列/取/清空收件箱；`clear` 需手机确认，返回 `{ok,status,result}`（`denied`/`expired` 表示未改动） |
| `phonebridge_push` | `localPath`, `path`, `overwrite?`, `device?` | 上传本地文件到可写共享根任意子目录（≤64 MiB）；默认直接执行，命中「询问」规则才审批；返回 `{ok,status,result?:{…entry,sha256,overwritten}}` |
| `phonebridge_mkdir` | `path`, `parents?`, `device?` | 在手机可写根创建目录（默认直接执行） |
| `phonebridge_move` | `from`, `to`, `overwrite?`, `device?` | 同根移动/重命名（默认直接执行，命中「询问」规则才审批） |
| `phonebridge_delete` | `path`, `recursive?`, `device?` | 移入回收站（默认直接执行，命中「询问」删除规则才审批；返回 `trashedTo`） |
| `phonebridge_audit` | `limit?`, `since?`, `action?`, `device?` | 读取手机审计日志（倒序） |

约定：
- `dest`/`destDir` 只能是工作区内的相对路径（或工作区内的绝对路径），越界返回 `invalid_dest`；批量下载不允许 `dest`。
- `phonebridge_fetch` 先写 `<target>.part-<rand>`，完成后原子重命名；下载记录存于 `<workspace>/.phonebridge-manifest.json`（仅用于 `ifChanged`）。
- 写工具若被手机拒绝或超时返回**非错误**结果 `{ "ok": false, "status": "denied"|"expired"|"pending", "message": "…" }`（未改动手机）；权限/校验类错误仍为 `isError:true`。
- 令牌/设备凭据永不进入工具输出、审计或日志。
