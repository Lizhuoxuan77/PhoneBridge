# MCP 工具参考

`phonebridge-mcp` 向 Agent 暴露 22 个 `phonebridge_*` 工具。所有工具都支持可选 `device` 参数（`deviceId`、设备名子串或 1 起始序号）在多台已配对手机间切换。设备信息与能力永远先调 `phonebridge_status`。

## 配对与状态

| 工具 | 说明 |
|---|---|
| `phonebridge_pair` | 发起配对并等待手机弹窗确认；返回 `paired/status/code`，批准后自动保存设备令牌；`openPage:true` 时开电脑本地配对页显示大号核对码 |
| `phonebridge_status` | 连通性、设备、能力（`index/zip/inbox/audit/writes/screen/control`）、共享根（含 `status`/`writable`，`details=true` 时含文件数/大小）、配对状态、多设备列表、临时共享到期时间、工作区路径（不返回令牌） |

## 浏览与搜索

| 工具 | 说明 |
|---|---|
| `phonebridge_list_dir` | 列目录，支持 `offset/limit` 分页 |
| `phonebridge_stat` | 单个条目元数据 |
| `phonebridge_search` | 按名称子串搜索（优先走手机端索引，返回 `source: index\|walk`）；可限 `root`/`kind`/`limit`/`ext`/`since`/`until`/`minSize`/`maxSize`，可 `sort=name\|mtime\|size` |
| `phonebridge_recent` | 按修改时间倒序列文件：`root`/`kind`/`ext`/`since`/`limit`；优先走索引 |
| `phonebridge_tree` | 递归目录概览：`path`/`depth`/`limitPerDir`/`maxDirs`，替代多次 `list_dir` |
| `phonebridge_thumbnail` | 返回图片缩略图（MCP image 内容块，JPEG ≤300KB）；非图片报 `not_image` |

## 读取与传输

| 工具 | 说明 |
|---|---|
| `phonebridge_read_text` | 小文本内联返回（≤1 MiB，可分段）；`encoding: auto\|utf-8\|gbk\|utf-16\|utf-16le\|utf-16be`、`lines`（1 起始行范围，如 `"1-40"`、`"10-"`）；二进制/更大文件报错并提示用 `phonebridge_fetch` |
| `phonebridge_fetch` | 单文件或 `paths[]`（≤20）流式下载到电脑工作区；默认 `ifChanged` 跳过未变文件；返回 `localPath/size/sha256/source/mime/mtimeMs` |
| `phonebridge_fetch_many` | 批量下载（≤20）到本地目录；`zip:true` 时手机端打包成 zip 再在电脑解包；返回逐项结果与失败清单 |
| `phonebridge_inbox` | `/inbox` 收件箱（手机分享到 PhoneBridge 的文件）：列出/取走/清空（清空走审批入回收站） |

设计要点：`phonebridge_fetch` 把大文件/二进制落到本地工作区，Agent 之后用自己熟悉的本地文件工具处理返回的 `localPath`，而不是把字节塞进上下文。

## 写入与审计

| 工具 | 说明 |
|---|---|
| `phonebridge_push` / `phonebridge_mkdir` / `phonebridge_move` / `phonebridge_delete` | 写入工具：默认关闭，仅根 `writable=true` 可写；提交后手机弹窗/通知审批（60 s），允许才执行；删除/清空移入 `.phonebridge-trash/<ts>/`。拒绝/超时返回 `{ok:false,status:"denied"\|"expired",message}` |
| `phonebridge_audit` | 手机端审计日志（配对、写入、删除、收件箱清空、拒绝等；内存环形 500 条，倒序，支持 `action` 前缀/`limit`） |

写工具若被手机拒绝/超时返回非错误结果 `{ok:false,status,message}`，不改变手机文件。

## 界面快照与操控

| 工具 | 说明 |
|---|---|
| `phonebridge_screen` | 当前界面快照：截图 + 无障碍 UI 树；`includeImage/maxEdge/maxNodes` 控制采集，`clickableOnly/includeWindows/nodes=changed` 控制 PC 端精简输出；只读，不点击不输入。Android 可用；HarmonyOS 仅截图（`nodes` 为空） |
| `phonebridge_screen_session` | 常驻感知：`frameId/stateId/contextHash`、最新快照与 20 份 diff；默认自适应轮询，稳定降频/变化加速/错误退避；`status` 只读缓存；取消会中断关联等待 |
| `phonebridge_control` | 通过 MCP 操控 Android：`tap`/`long_press`/`swipe`/`key`/`set_text`；默认不截图，`returnScreen:true` 合并结果截图；可带 `sessionId/planRevision/basedOnFrame/basedOnState/expiresAtMs`；HarmonyOS 报 `control_unsupported` |
| `phonebridge_control_batch` | 一次调用串行执行 1..50 个已知 Android 动作；`returnScreen: never\|final\|each`，支持 `stopOnError`、逐动作 `settleMs`/有效期、revision、帧与语义状态检查；取消跳过未执行动作 |
| `phonebridge_automate` | MCP 内闭环执行 1..50 步 UI 流程；语义目标、存在/消失条件、稳定帧、断言、自动聚焦、可取消等待及 `basedOnState/contextHash/maxFrameAgeMs`；默认不取图，失败给紧凑树 |

### 通过 MCP 操控 Android（前置设置）

1. 手机上打开「设置 → 界面快照（无障碍）→ 去开启」，启用 **PhoneBridge 界面与操控**。
2. 返回 PhoneBridge，打开「设置 → 电脑访问权限 → **允许电脑操控**」（默认关闭），并启动连接服务。若尚未授予无障碍权限，点击开关会弹出提示并跳转系统无障碍设置；授权返回后再次点击即可。
3. 按 [`setup.md`](setup.md) 配置 MCP 宿主并完成配对，然后让 Agent 按需获取快照；确定性操作不再强制逐步截图，连续操作优先合并成批次：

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

`phonebridge_control` 由 MCP 服务器内部调用手机 `/v1/control`，不需要也不应绕过 MCP 直连。协议细节见 [`protocol.md`](protocol.md) §6.17。此功能仅 Android 可用；HarmonyOS 返回 `control_unsupported`。

Agent 操控手机时建议加载配套 skill：[`.agents/skills/phonebridge-control/SKILL.md`](../.agents/skills/phonebridge-control/SKILL.md)，它会按确定性/动态场景选择短批次、减少逐步截图，并用帧号、revision 和动作有效期约束预测。

### 编排工具示例

低延迟操作与常驻感知由电脑端编排（**未增加手机协议路由**）：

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

### 编排语义细则

- `phonebridge_automate` 支持 `tap/long_press/swipe/key/set_text/wait_for/assert`。语义目标可按 `viewId/text/desc/hint/pkg/cls` 与可点击、可编辑、启用、可见、聚焦、选中状态组合匹配；动作目标必须唯一，执行时基于最新 UI 树计算坐标。
- `wait_for` 和动作后的 `waitFor` 默认每 120ms 轮询纯 UI 树，`stable:true` 要求连续两次匹配且语义树一致，`stableFrames` 可指定 1..20 个连续稳定样本；`target + absent:true` 用于等待节点消失；`set_text` 会自动点击目标并等待输入焦点。
- 成功默认只返回完成数和最终页面摘要；执行失败返回 `ok:false`、`failedStep`、错误和紧凑 UI 树，`returnScreen:on_error` 可附一张失败截图。`commit` 用于标记用户明确要求的外部副作用动作，流程不会自动重试失败动作。最后一个控制步骤没有 `waitFor` 且请求了最终截图/快照时，执行器在最终采样前等待 UI 树安静（连续两次语义一致，默认最多 800ms，`finalSettleMs:0` 关闭）并在结果里给出 `finalSettle`；树被截断时 `target_not_found`/`assertion_failed` 的错误信息会提示提高 `maxNodes`，`final` 摘要带 `nodesTruncated`。
- 批次/单动作可带 `settleMs`（0..10000）与通用 `waitFor`：后者支持 package/activity/activitySuffix、目标存在或消失、连续稳定帧及独立 timeout/poll。两者均在电脑端执行且可被会话 `cancel/stop` 即时中断；如果控制已发出而后条件失败或被取消，结果会明确 `controlExecuted:true`，不会误报为未执行。`settleMs` 不改变手势本身的 `durationMs`，这些字段均不进入手机协议。
- 预测保护包括 `basedOnFrame`（严格同一采样）、`basedOnState`（允许无变化采样）、`contextHash`（包名/Activity/方向/窗口上下文）和 `maxFrameAgeMs`。`action_expired` 默认停止后续预测链，即使 `stopOnError:false`；只有显式 `continueOnExpired:true` 才继续。`stale_frame/stale_state/context_changed/plan_stale` 始终停止。
- PC 端精简投影：`phonebridge_screen`、`control/control_batch` 的 `screenOptions`、`screen_session` 和 `automate` 返回快照支持 `clickableOnly` 只返回可动作节点，`includeWindows:false` 省略窗口，`nodes:"changed"` 只返回相对该设备上一次**返回给模型**的快照所新增/变化的节点及 `removedNodes`。会话内部仍保存完整原始树，条件匹配和状态判断不受投影影响。
- `phonebridge_screen_session` 在电脑端串行轮询既有 `/v1/screen`，与同一设备的批次/流程执行共用串行锁；缓存最新帧和最近 20 份节点/窗口 diff，`status` 不访问手机。`frameId` 每次采样递增，`stateId` 仅语义 UI 变化时递增。操作后的结果截图会立即推进会话帧，较旧的轮询结果不会覆盖新帧。`cancel` 无法撤回已经发出的 HTTP 手势，但会立即中断电脑端 settle/条件等待并取消关联批次/流程中尚未执行的步骤。自适应轮询默认开启：画面稳定时逐步降频，语义变化时加速，截图失败时指数退避；`intervalMs/minIntervalMs/maxIntervalMs` 与状态中的 `stableSamples/consecutiveErrors` 可观测该过程。它是低轮询开销的感知会话，**不是视频流，也尚不能检测用户真实触摸抢控**。Android 与 HarmonyOS 都可按各自既有截屏能力使用；批量手势与 UI 流程的控制步骤仍仅 Android 支持。
