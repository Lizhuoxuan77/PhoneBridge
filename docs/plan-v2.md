# PhoneBridge 功能规划 v2：弹窗配对 · MCP 能力 · 手机端体验

日期：2026-12-16
基线：协议 v0.1（同 LAN + HTTP + 全局 Bearer 令牌，6 个只读 MCP 工具）
配套文档：[`protocol.md`](protocol.md)（协议细节 v0.3，M1/M2/M3 已实现）、[`product-plan.html`](product-plan.html)（可访问范围 / 选择器改版）

> **实现状态（2026-12-16）**：**M1 / M2 / M3 均已实现并验证**（协议 v0.3）——
> - **M2**：手机端搜索索引（每根快照、60 s 失效、写操作 dirty 重建、`search/recent/tree` 优先走索引并返回 `source: index|walk`）；`read_text` 编码 `auto|utf-8|gbk|utf-16|utf-16le|utf-16be` 与 1 起始 `lines` 行范围；`fetch_many`（≤20 文件，可选 `zip:true` 手机端 store zip 打包、电脑解包落盘）；`/inbox` 根（系统分享写入、只读暴露、清空走审批入回收站）；临时共享（1 小时 `sessionExpiresAtMs`，到期自动停服）；电脑本地配对页（`phonebridge_pair {openPage:true}`，127.0.0.1 随机端口大号核对码）。
> - **M3**：写工具 `push/mkdir/move/delete`（默认关闭 `403 write_disabled`；根级 `writable` 授权 `403 not_writable`；提交后 `202 {status:"pending", approvalId}`，手机弹窗/高优先级通知批准才执行，`GET /v1/fs/approval` 长轮询 60 s 过期；删除/清空移入 `.phonebridge-trash/<ts>/`，读路径隐藏）；审计日志 `GET /v1/audit`（内存环形 500 条，倒序，`action` 过滤）；多设备（凭据含每手机 `url`，全部工具支持 `device` 参数按 deviceId/名称子串/1 起始序号切换）。
> - **验证**：mock-phone 参考实现 + MCP `npm run smoke` **56 项通过**；HarmonyOS Node 单测 **31 项通过**、HAP 构建通过、模拟器 **M1+M2+M3 端到端全链路实测通过**（含 GBK/UTF-16 写入与读取、zip 解包 sha256、审批拒绝、审计、临时共享到期）；Android `core:protocol` 单测（ProtocolTest 17 + M2M3Test 7）+ HomeModel 6 项通过、`assembleDebug` 成功（无真机/AVD，仅编译与单测）。
> - **仍未做**：HarmonyOS `thumbnail` 端点仍 404；扫码配对（QR）未实现（电脑本地配对页已替代）；Android 真机运行未验证。
>
> M1（协议 v0.2）已落地并验证——
> - 密码学由 X25519 调整为 **P-256 ECDH**（`ecdh-p256-sas-v1`）：Android minSdk 26 的 JCA 与 HarmonyOS cryptoFramework `ECC256` 都可原生实现，PC/mock/Android/Harmony 互通；协议与字段名相应更新。
> - MCP：`phonebridge_pair`、`recent`、`tree`、`thumbnail`、`search` 过滤、`fetch` 批量/`ifChanged`、`status` 增强均已实现（M2 后 smoke 总数 56 项）。
> - Android：配对状态机 + 弹窗 + 高优先级通知（允许/拒绝动作）+ 已配对电脑管理 + 首页改版；17 项 protocol 单测 + 6 项 HomeModel 单测通过，APK 构建通过。
> - HarmonyOS：协议配对端点（同步短轮询）+ ECDH/HKDF/AES-GCM 适配 + 应用内弹窗/通知 + 已配对电脑卡片 + 首页改版；模拟器实测 `phonebridge_pair → 弹窗核对码一致 → 点允许 → PC 解密设备令牌 → status/list_dir 成功`。24 项 Node 单测通过。
> - 未完成/差异：HarmonyOS 端 `thumbnail` 端点暂未实现（返回 404）；配对弹窗只提供「拒绝 / 允许并记住」（未做「仅本次」）；扫码配对与本地配对页仍为后续项；Android 端沿用原选择器 UI 未做 product-plan 里的选择器改版。

---

## 0. 结论先行

1. **配对可以不要复制令牌**：电脑发起配对请求 → 手机弹出确认框（显示电脑名 + 6 位核对码）→ 机主点「允许」→ 电脑自动拿到「按设备发放的凭据」并写入 `~/.phonebridge/config.json`。全程不复制、不手改配置。
2. **MCP 先补三件事**：配对（`phonebridge_pair`）、找得到（`recent` / `search` 过滤 / `tree`）、拿得顺手（`thumbnail` / 增量与批量 `fetch`）。
3. **手机端从「展示令牌」改为「确认 + 管理」**：首页突出服务状态与已配对电脑，令牌折叠进「高级」；配对弹窗是唯一新增的核心交互。

---

## 1. 免复制配对：双端弹窗确认

### 1.1 现状问题

- 令牌在手机 App 首页占主视觉，用户要手动复制 32 位串到电脑的环境变量或 JSON。
- 全局单令牌：一台电脑泄露只能整体轮换；无法看出「哪台电脑连过」。
- 电脑端 `unauthorized` / `not_configured` 只给文字提示，首次接通步骤多、易流失。

### 1.2 目标流程（推荐路径）

```
电脑（phonebridge-mcp）                         手机（PhoneBridge App）
──────────────────────                          ──────────────────────
① 发现手机（UDP → BLE → P2P，沿用现有）
② POST /v1/pair/request  {clientId, 电脑名, X25519 公钥}
                                               ③ 弹窗 / 高优先级通知：
                                                  「允许 DESKTOP-XX 访问？」
                                                  核对码 482 913 · 可访问 3 个目录
                                                  [拒绝] [仅本次] [允许并记住]
③ GET /v1/pair/status?wait=25（长轮询）  ←──   ④ 机主点「允许」→ 生成设备令牌
                                                  X25519 派生密钥加密令牌返回
⑤ 校验核对码一致 → 解密令牌 → 写入 config.json
⑥ 原工具调用继续 / 下次 status 直接 connected
```

- **核对码**：由 X25519 共享密钥 + pairId 派生 6 位数字，两端显示同一值；手机弹窗显示，电脑端由 `phonebridge_pair` 返回值经 Agent 复述（或本地配对页显示）。不一致即拒绝保存。
- **设备级凭据**：每台电脑一个随机 32 字节令牌，手机端只存哈希；可单独撤销，不影响其他电脑。
- **默认选「允许并记住」**：同一 `clientId` 再次配对覆盖旧记录，不重复堆积。

### 1.3 协议增量（v0.2，均免鉴权，必须限流）

| 端点 | 请求 | 响应 |
|---|---|---|
| `POST /v1/pair/request` | `{v:1, clientId, clientName, clientPlatform, pubKey}` | `{pairId, phoneName, phonePlatform, phoneDeviceId, pubKey, expiresInSec:60}` |
| `GET /v1/pair/status` | `pairId`, `wait?`（≤25 s，长轮询） | `{status: pending\|approved\|denied\|expired\|not_found, sealed?:{...}, phone?:{...}}` |

- 密钥：**P-256 ECDH**（最终实现；原计划写 X25519）临时密钥 → HKDF（info=`"sas"` / `"token"`）→ 核对码 + AES-256-GCM（AAD=pairId）加密设备令牌；`sealed` 为 `base64(nonce[12] || ciphertext || tag[16])`。
- `server` 端 `PairingCoordinator` 持有 pending 会话（60 s TTL、单弹窗、队列上限 3、同 `clientId` 复用会话、拒绝后 15 s 冷却）。
- 旧全局令牌保留（`PHONEBRIDGE_TOKEN`、mock/CI、旧版 App 兼容）；App 设置里可关「允许手动令牌」。
- 撤销后该设备请求返回 `401 unauthorized`，MCP 清除本地凭据并回到 `pairing_required`（不自动重弹，需 Agent 调 `phonebridge_pair`）。
- 发现阶段不变；`/v1/info` 增加 `capabilities: {pairing: "x25519-sas-v1"}` 供客户端判断是否走新流程（可用已配对凭据访问）。

### 1.4 电脑端怎么「弹」

MCP 是 stdio 进程，没有自己的窗口。三种呈现，按优先级：

| 方式 | 体验 | 建议 |
|---|---|---|
| A. 手机弹窗 + Agent 复述核对码 | 零额外窗口；Agent 调 `phonebridge_pair` 后把核对码说给用户 | **默认** |
| B. 电脑本地配对页（`http://127.0.0.1:<随机端口>/pair`，自动开浏览器） | 真正的电脑端弹窗：大号核对码、等待状态、批准后自动刷新/关闭；也可 `npx phonebridge-mcp pair` 独立配对 | 可选，`pair` 工具/CLI 带 `openPage:true` 或配置开启 |
| C. 二维码 | 手机 App 内扫码确认（需相机权限 + 扫码页） | M2，作为弹窗的备选，不做主路径 |
| 兜底 | 「高级 → 手动令牌」折叠区保留复制令牌 | 仅排障 / 旧宿主 |

### 1.5 后台与权限现实约束

- Android 10+ 不能从后台直接拉起 Activity；因此后台配对用**高优先级通知**（`IMPORTANCE_HIGH`，锁屏可见，正文含电脑名 + 核对码，带「允许 / 拒绝」动作按钮）；点通知主体进入确认页。
- App 在前台时用 Compose `AlertDialog`，点击外部不消失，带 60 s 倒计时。
- 通知权限被拒时：允许配对请求仍挂起，但需用户打开 App 才会看到（首页顶部横幅「有电脑请求配对」）；引导页强调开启通知。
- HarmonyOS 端同交互，用通知 + 应用内弹窗实现，协议与端点完全一致。
- 安全边界要诚实：配对解决「不用抄令牌 + 可撤销」，但 P0 仍是明文 HTTP，同一局域网内文件流量可被嗅探；TLS + 证书固定仍是 P1。免鉴权配对端点必须限流，防止弹窗骚扰。

---

## 2. MCP 能力规划

原则：**一个意图一次调用；能落盘的字节不进上下文；手机端能算好的不传回电脑算。**

### 2.1 工具矩阵

| 工具 | 状态 | 能力要点 | 阶段 |
|---|---|---|---|
| `phonebridge_pair` | 新增 | 发起/等待配对：`{waitMs?}`；返回 `{status, code, expiresInSec, phone}`；成功后自动写凭据；重复调用复用同一 pending 会话 | M1 |
| `phonebridge_status` | 升级 | 未配对返回 `pairing_required` + 下一步提示；返回 `paired`、各根 `status: ok\|missing\|denied`、`details=1` 时附 `entryCount/totalBytes`、最近活动时间；仍不泄露令牌 | M1 |
| `phonebridge_list_dir` | 保持 | 可加 `sort`（name/mtime/size） | M1 |
| `phonebridge_stat` | 保持 | — | — |
| `phonebridge_search` | 升级 | 加 `ext`（`jpg,mp4,pdf` 或 `image/video/doc` 类别）、`since/until`、`minSize/maxSize`、`sort`；返回 `total` 与命中根 | M1 |
| `phonebridge_recent` | 新增 | 按 mtime 倒序文件：`root? kind? ext? since? limit?`；覆盖「最近拍的照片 / 刚下载的文件」 | M1 |
| `phonebridge_tree` | 新增 | 递归概览：`path depth(≤4) limitPerDir`，返回树 + 每层计数/大小，替代多次 `list_dir` | M1 |
| `phonebridge_thumbnail` | 新增 | 返回 MCP `image` 内容块（JPEG，`maxEdge` 默认 1024，≤300 KB）；手机端 `BitmapFactory` 缩放；非图片报 `not_image` | M1 |
| `phonebridge_fetch` | 升级 | `ifChanged`（本地 size+mtime 未变则 `unchanged:true`）；返回 `mime/mtimeMs`；`paths[]` 批量（≤20）；断点续传走 Range | M1 |
| `phonebridge_read_text` | 升级 | `encoding: auto\|utf-8\|gbk\|utf-16`；`lines` 行范围；二进制仍引导 `fetch` | M2 |
| `phonebridge_fetch_many` | 新增 | 批量下载 + 可选 `zip:true` 手机端打包；返回逐项结果与失败清单 | M2 |
| 手机端索引 | 新增 | 每根轻量索引（path/name/size/mtime/mime），服务运行时限速增量刷新，可关闭；`search/recent/tree` 走索引；无索引时退回限时遍历并标 `truncated` | M2 |
| `phonebridge_inbox` | 新增 | 系统分享「分享到 PhoneBridge」落入 `/inbox` 根；MCP 列/取/清空。用户主动发起的反向链路，无需写权限 | M2 |
| `phonebridge_push/mkdir/move/delete` | 新增 | 默认关闭，按根 `writable`；写入/删除手机端弹窗确认；删除进 `.phonebridge-trash/<ts>/` | M3 |

### 2.2 优先做哪几个

- **配对**是激活率瓶颈：没有它，所有工具都卡在配置令牌。
- **`recent` + `thumbnail`** 是体感最强的两项：Agent 能直接看截图/照片，不用先下载原图；「最近」覆盖最高频隐含意图。
- **`tree` + `search` 过滤** 减少往返轮次与 token；索引放到 M2，是因为复杂度与耗电要单独评估，先保证有界返回 + `truncated` 诚实。

---

## 3. 手机端 App 交互体验

### 3.1 信息架构（单页 + 弹窗 + 设备管理）

首页从上到下：

1. **状态主卡**：未启动 / 运行中 / 出错 + 一句下一步；主按钮「启动服务 / 停止服务」；运行中显示连接方式（局域网 / P2P）与地址。
2. **已配对电脑**：`已验证电脑 · 2 台`（头像/电脑名/最后连接时间）→ 点进设备列表，可单台「解除配对」或「全部撤销」。
3. **共享目录**：行内显示名称、`/alias`、文件数·大小、状态（正常 / 授权已失效 → 重新授权）、启停开关、更多（改别名 / 移除）；移除需确认；「＋ 添加目录」保持现有选择器改版。
4. **高级（默认折叠）**：手动令牌复制（兼容旧版/mock）、端口、发现开关、日志；P2P 不设用户开关，服务启动时自动准备，由电脑按需回退。
5. **首次引导**：三步卡片（① 开启通知与后台运行 ② 添加目录 ③ 启动服务），最后一句「电脑上让 Agent 连接，手机弹出请求时点允许即可」。

### 3.2 配对弹窗 / 通知（核心新交互）

- **标题**：`允许这台电脑访问？`
- **副标题**：电脑名（平台）+ 请求来源 IP；一行「对方将能看到：3 个共享目录」。
- **核对码**：6 位大号等宽数字（`482 913`），文案「请与电脑上显示的数字核对一致」。
- **按钮**：`拒绝` / `仅本次` / `允许并记住`（主按钮）。
- **倒计时**：60 秒，超时自动关闭并通知电脑 `expired`。
- **后台通知**：正文 `DESKTOP-XX 请求配对 · 核对码 482 913`，动作按钮直接批准/拒绝；同一时间只弹一个请求，其余排队；同一 `clientId` 30 秒内不重复弹。
- **结果反馈**：允许后通知「已连接 DESKTOP-XX」；拒绝后不打扰手机端，电脑端由 Agent 说明「已拒绝，可在手机重新发起」。

### 3.3 设备管理

- 列表项：电脑名、平台、配对时间、最后活跃时间、当前 IP。
- 操作：解除配对（立即失效该设备令牌）、重命名电脑（仅本机显示用）。
- 首页与 `phonebridge_status` 数据一致：根状态、失效根、已配对数。

---

## 4. 排期与验收

### M1（3–5 天，配对闭环 + Agent 好用）

- 协议：`/v1/pair/request`、`/v1/pair/status`，X25519 + HKDF + AES-GCM + 6 位核对码；手机端 `PairingCoordinator` + 设备凭据存储（哈希）；mock-phone 支持配对。
- MCP：`phonebridge_pair`、`status` 升级、`recent`、`tree`、`thumbnail`、`search` 过滤、`fetch` 增量/批量。
- Android / HarmonyOS：配对弹窗 + 高优先级通知 + 已配对电脑页 + 首页信息架构调整。
- 修复项（来自 product-plan）：中文目录别名、父子目录重叠、失效根透出、0 选保护、重复条目。

**验收**

1. 全新电脑无任何令牌配置：Agent 调 `phonebridge_pair` → 手机弹窗 → 点「允许并记住」→ 会话内 `status` 返回 `connected:true`；全程 0 次复制粘贴、手机 ≤ 2 次点击，≤ 30 秒。
2. 拒绝 / 超时后电脑得到明确状态，手机不重复弹窗。
3. 手机撤销某电脑后，该电脑下次调用得到 `unauthorized` 且不泄露其他设备；另一台电脑不受影响。
4. 核对码不一致时电脑不保存凭据并报 `sas_mismatch`。
5. 「最近 10 张照片」一条链走完：`recent → thumbnail（可选）→ fetch`。
6. 后台/锁屏状态下配对请求能通过高优先级通知批准（Android 13+ 通知权限已给；HarmonyOS 模拟器验证）。

### M2（1–2 周）

手机端索引、`read_text` 编码/行范围、`fetch_many`/zip、分享到 PhoneBridge（`/inbox`）、临时共享（1 小时后自动停）、扫码配对备选、媒体库增强根评估。

### M3

写工具（默认关、按根授权、手机弹窗确认、回收站）、审计日志、多设备。

---

## 5. 风险与取舍

| 风险 | 处理 |
|---|---|
| 免鉴权配对端点被滥用/弹窗骚扰 | 只允许服务运行时；单弹窗 + 队列上限 + 冷却 + 60 s TTL；不支持远程公网暴露 |
| 明文 HTTP 下配对可被 MITM | 核对码双端比对 + 加密传输令牌；TLS/证书固定仍在 P1，文档明确当前仅可信局域网 |
| 后台弹窗被 ROM 限制 | 以前台弹窗为主、高优先级通知为后台路径；引导页处理通知权限与电池白名单 |
| HarmonyOS / Android 行为差异 | 协议一致；UI 各自原生实现，验收双端都跑 |
| 索引耗电/占存储（M2） | 仅服务运行时构建、按根粒度、限速、可关；无索引如实 `truncated` |
