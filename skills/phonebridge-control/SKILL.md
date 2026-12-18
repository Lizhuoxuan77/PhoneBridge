---
name: phonebridge-control
description: Use PhoneBridge MCP for low-latency Android phone control and real-time H.264 casting to a host web preview. For casting, start the stream and immediately present its viewerUrl; never substitute screenshot polling. For control, batch deterministic flows and make short guarded predictions. Not for file-only tasks or HarmonyOS gesture injection.
---

# PhoneBridge 低延迟操控

唯一目标：从用户指令到执行完成最短时间。安全靠提交前 `assert` 和用户授权，不靠多想、多看、多轮。

## 延迟经济学（先看这个）

每多一轮工具调用 = 多一次完整模型推理（通常 3–7 秒）；设备端单动作只有几十毫秒。
延迟 ≈ 轮次 × 推理耗时 + 每轮消化返回体的开销 + 设备等待。优化顺序固定：**① 压轮次 → ② 瘦返回体 → ③ 压设备等待**。一个"每步都截图确认"的谨慎流程，比一次到位的批处理慢一个数量级。

## 硬规则（违反即错）

1. **先调用，后说话**：收到指令后的第一条输出必须是工具调用，禁止先写分析、计划或确认语。
2. **0 分析段落**：工具间不输出推理文字；只在全部结束时用 ≤2 行报告结果。
3. **一次成型**：确定性任务只允许 1 次 `phonebridge_automate` 调用完成；禁止"先点一下看看"。只有失败或动态画面才允许第二轮。
4. **命中剧本直接抄**：下方速查表命中时，只替换参数，不重新设计流程。
5. **不重复确认**：已连接就不调 `status`；已明确就不查能力；成功就不复查截图；**失败响应或上一次快照里已给出的树，不再单独 screen 重拉**。
6. **失败只修一次**：先按「故障判别表」定类型再改对应参数；同一原因不反复试，修一次仍失败就停下报告，不做全盘重新规划。
7. **默认返回** `returnScreen:"never"`、`returnSnapshot:"none"`；需要判据时用 `screenOptions:{clickableOnly:true}` 或一张 `maxEdge:720` 截图，不拉全量树（返回体越大，之后每一轮推理都越慢）。
8. **waitFor 等翻转，不等存在**：只等会变化的字段（`desc/text/checked/selected/enabled` 变化、新元素出现、Activity 切换）；`absent:true` 仅用于确认会离开树的节点（弹窗、整屏、列表项）。同一容器在状态切换后会复用 viewId（如发送键→麦克风键），等它消失必然吃满超时。
9. **waitFor 设短上限**：`waitFor.timeoutMs` 默认 ≤ 1500ms；冷启动/跨 App 转场（等 `packageName/activity` 切换）可放宽到 ≤ 5000ms，仍不够就说明条件选错了。仅等目标时默认连续 1000ms 无树变化且无无障碍事件会提前失败，不用耗尽长超时；`idleTimeoutMs` 可调、0 关闭。step 的 `timeoutMs` 会一并传给 waitFor，别随手写 6000。超时只代表"没观察到"，不代表动作失败。
10. **commit 超时不重放**：`commit:true` 的 tap（发送/支付/删除/提交）遇 waitFor 超时，**禁止再点一次**；先取一次轻量快照或截图看效果（动作大概率已生效）。没有可靠锚点的 commit 动作干脆不写 waitFor，交给 `finalSettleMs`（末尾请求截图/快照时自带，默认 800ms）+ 末尾截图。
11. **maxNodes 只升不降**：取值不得低于已见过的 `nodeCount`，没把握就默认 300；报错提示 truncated 时，唯一正解是把 `maxNodes` 调大重试同一调用，不是换 selector。
12. **禁止**：`stable:true` 当默认值（只在确实无具体条件可等时用）；长 `timeoutMs` 赌加载；`status/includeSnapshot` 反复探测。
13. **输入结果分级，不把不可见当失败**：`set_text` 默认在 `actions[].verification` 返回 `verified/unverified`；`unverified` 仅表示无障碍树未暴露文字，不等于写入失败，已知字段可用 `verify:"none"` 跳过额外采样。`assert` 只验“提交前身份”，不主动对刚写入内容做精确断言；若这样做且文字始终不可见，会返回 `confirmation_required` 并自动附一张截图——直接看该图，确认前不得 commit，也不要重输或另调 screen。拦误操作优先断言收件人/会话标题/开关状态等稳定节点。`settleMs` 只属于 `control_batch` 的每条动作，写进 `automate` 的 step 会直接 `bad_request`。

## 故障判别表（先判类型，再改一个参数）

| 现象 | 判别 | 动作 |
|---|---|---|
| `waitFor` 超时，且刚做的是 commit 动作 | 动作可能已生效，等待条件选错 | 轻量快照/截图确认；已生效就结束，绝不重放 |
| `assertion_failed`，提示 truncated | `maxNodes` 太小 | 同一调用把 `maxNodes` 提到 ≥ `nodeCount` 重试 |
| `confirmation_required` | 刚写入的文字未暴露到无障碍树，动作本身已执行 | 直接看同一响应附带的截图；确认后再继续，不重输、不另调 screen、不在确认前 commit |
| `assertion_failed`，目标含 `editable:true` 或刚做过 `set_text` | 其他输入断言未成立 | 读错误里的 near-miss 节点字段；改断言稳定节点（收件人/标题） |
| `target_not_found` | 控件不在无障碍树（自绘控件、输入框、被软键盘挤出） | 最多换 1 次语义选择器；仍失败走坐标路径 |
| `waitFor absent` 永不成立 | 该 viewId 常驻或被容器复用 | 改等 desc/text 等翻转字段，或删掉 waitFor 改用末尾截图 |
| 点击 ok 但画面没动 | 点在键盘遮挡区 / 控件未使能 / 快照过期 | 用最新快照重算坐标再试一次，不照搬旧坐标 |

## 通用失败模式（跨 App 原则）

1. **动作 ok ≠ 界面已更新**：`tap/key/control` 成功只代表指令送达，返回快照可能仍是旧屏。会引发转场的动作才需要 `waitFor`（具体条件优先，未知过渡才用 `stable:true`）；`automate` 末尾请求截图/快照时自带安静等待（`finalSettleMs` 默认 800ms）：`finalSettle.quiet=false` 说明预算内未稳定；连续两棵树相同且没有新增无障碍事件会提前结束，不必等满预算；`finalSettle.changed=false` 说明观察期间画面与动作前**完全相同**（UI 还没响应或点空了）——别把这一帧当动作后的终态，再观察一次或检查是否点中；手机上报无障碍事件时（Android）`finalSettle.uiEventsSinceAction` 是动作后新增事件数，树没变且为 0 会标 `noUiEventsSinceAction:true`（界面完全没动静，更像点空/点错/合法无操作），`wait_timeout` 诊断里的 `UI events during wait: N` / `no UI events during wait` 同理；事件只作辅助证据，变化判定以树比较为准。中间步骤不受此保护。不要把旧屏当结果，也不要靠补截图确认——这类空转是时延最大来源。
2. **写入/等待以 settleMs 定步**：`set_text` 等写入动作返回成功不代表已渲染，后续依赖它时在批处理里用 `settleMs:300–500` 间隔，而不是另开一轮截图；软键盘逐键点只作 `set_text` 不可用时的最后兜底，不盲点键盘坐标。`settleMs` 只在 `control_batch` 的每条动作上有效；`automate` 步骤里没有这个字段，要等写入生效就在该步挂 `waitFor`（等目标节点/内容出现或翻转）。
3. **信任分级**：语义断言 > 树字段 > 截图肉眼。负向结论（`absent`/没找到）只在 `nodesTruncated:false` 时可信。提交前 `assert` 目标身份，提交后靠可观察结果（新条目/新气泡/弹窗关闭/Activity 切换）确认，中间步骤不必逐步截图。
4. **信息按需取**：路径事先确定就串成一个 `automate` 一次跑完；只有下一步真的依赖当前画面时才单独 `screen/control`。失败响应已带树，直接读它。每多一次往返都是净时延。
5. **坐标路径要成批**：语义定位不到时，用 `phonebridge_control_batch` 把「tap 聚焦 → set_text → 提交 tap」连同各步 `settleMs` 收进一个调用，只留末尾一张 `returnScreen:"final"` 验证；坐标一律取最近一次快照的物理像素（快照 `width/height` 同坐标系）。软键盘弹起会把布局整体上移（提交键坐标必须用键盘可见时的快照算）。坐标依赖布局，批处理失败就回退语义或重取快照，不盲重试。`automate` 的 tap 也可直接用 `x/y`。
6. **工具发现卫生**：`ToolSearch` 查询词带具体产品/工具名（如 `phonebridge`），不用"发短信/发送/打开 App"这类泛动词泛搜——会把无关 Connector 的整套长 schema 拉进上下文，之后每轮推理都变慢。已知工具名就用 `tool_names` 精确查。

## 实时投屏与右侧预览

1. 用户要求「打开投屏 / 实时查看手机画面」时，使用 `phonebridge_cast_start`，**禁止用 `phonebridge_screen` 连续截图代替**。手机「实时投屏」只是功能允许开关；若返回 `cast_disabled`，提示用户打开该开关。`cast_start` 会自动触发系统授权并等待用户同意，不要让用户先去设置里手动授权。
2. `control:true` 仅用于用户同时要求画面内点击/滑动/按键，且仍受手机「允许电脑操控」权限约束；仅观看时省略或传 `false`。
3. 启动成功后立即读取 `structuredContent.viewerUrl`，调用 WorkBuddy `present_files`，把该 URL 作为唯一网页预览结果打开到右侧结果区。不要只输出 Markdown 链接，不要要求用户手动点击，不要把视频帧或 Base64 写入对话。
4. 其他 MCP 宿主没有网页预览 API 时才直接返回 `viewerUrl`，由宿主或用户打开；不要声称标准 MCP 能直接操控侧边栏。
5. 需要检查连接时用 `phonebridge_cast_status`；用户要求关闭时用 `phonebridge_cast_stop`。不要反复轮询状态。Viewer 服务仅监听 `127.0.0.1`，依赖当前 MCP 进程存活。

## 剧本速查表

**拨号**（先看当前是否已在拨号盘：已在则跳过第 1 步）：

```json
{"steps":[
 {"action":"key","key":"home","timeoutMs":5000,"waitFor":{"packageName":"com.google.android.apps.nexuslauncher"}},
 {"action":"tap","target":{"pkg":"com.google.android.apps.nexuslauncher","text":"Phone","clickable":true},"timeoutMs":8000,"waitFor":{"packageName":"com.google.android.dialer","stable":true}},
 {"action":"set_text","target":{"viewId":"com.google.android.dialer:id/digits","editable":true},"text":"<号码>","waitFor":{"target":{"viewId":"com.google.android.dialer:id/digits","text":"<号码>"},"timeoutMs":1500}},
 {"action":"tap","commit":true,"target":{"viewId":"com.google.android.dialer:id/dialpad_voice_call_button"},"timeoutMs":8000,"waitFor":{"activitySuffix":".InCallActivity"}}
],"returnScreen":"never","returnSnapshot":"none"}
```

注意：`set_text` 在 automate 里可能不生效（实测拨号盘未写入）；失败后改用 `phonebridge_control {"action":"set_text","text":"<号码>"}` 一次即可，它作用于已聚焦输入框。

**打开 App**：`key:home` → `waitFor nexuslauncher` → `tap {pkg:nexuslauncher,text:"<App名>",clickable:true}` → `waitFor {packageName:"<包名>"}`。不要点设置里的应用名（会进 App info）。首次打开可能落在登录/引导/欢迎页：过完一次并记住该路径，下次直接把它编进同一流程。

**桌面/返回/最近任务**：`phonebridge_control` 单次 `key`，不要 automate。

**截图看一眼**：`phonebridge_screen {includeImage:true,maxEdge:720,maxNodes:300}`，一次即可，不要连续截图。

**设置开关**：先 `assert` `checked` 状态 → `tap` → `waitFor` 目标属性翻转（checked/desc 等，`timeoutMs` ≤1500）；不确定控件状态就不点。

**写操作/删除/支付/发送**（模板：`assert 收件人/会话标题等稳定节点 → set_text → tap commit:true → returnScreen:"final"`）：提交前 `assert` 目标身份 → 需要输入时 `set_text` → `tap commit:true` → 不写或只写 ≤1500ms 的 waitFor → 末尾 `returnScreen:"final"` 看可观察结果（新条目/新气泡出现、弹窗关闭）。**不要对刚写入的输入框 `text` 做 `assert`**（见硬规则 13），内容校验看发送后的气泡节点或末尾截图。**不要等常驻 viewId 消失**；超时先看再决定，绝不重放 tap。

**输入框（控件不在无障碍树时）**：按最新快照坐标 `tap` 聚焦 → `phonebridge_control set_text`（或用 `control_batch` 连同前后 tap 收成一次）→ 末尾截图确认文字已写入 → 再点提交。

## 参数形状速查

- `target` 仅限：`viewId/text/desc/hint/pkg/cls/clickable/editable/enabled/visible/focused/selected`，必须唯一匹配。
- `timeoutMs` 是 step 顶层（并作用于其 waitFor；对 `assert` 是允许条件成立的等待窗口，默认 300ms）；`waitFor` 内字段：`packageName/activity/activitySuffix/target/stable/absent/stableFrames/idleTimeoutMs/timeoutMs/pollMs`；`set_text` 另有 `verify:"auto"|"none"`。
- `returnScreen/maxEdge/maxNodes/returnSnapshot` 只在顶层或 `screenOptions`；`screenOptions` 另有 `clickableOnly:true`、`nodes:"changed"` 可压返回体。
- `automate` 的 `tap/long_press/swipe` 支持坐标 `x/y/x2/y2/durationMs`；`control_batch` 支持 `tap/swipe/long_press/key/set_text`，每条可带 `settleMs` 与 `waitFor`。
- 失败返回会强制附带 compact 树（最多 30 节点）+ 截图；`assert`/`wait_for` 的报错文案还带 near-miss 节点字段（同 viewId/text/desc 但状态不符的节点及其 `text/hint/editable/focused`），先读它再决定改参数还是换选择器；`nodesTruncated:true` 时否定结论不成立。

## 动态场景（游戏/拖动/相机）

1. 一张快照只预测 0.3–1.5 秒，执行 1–5 个短动作；短动作序列用 `phonebridge_control_batch`。
2. 坐标按快照物理 `width/height` 换算；小图 `maxEdge:720`、`maxNodes:20`。
3. 有会话时带 `sessionId/planRevision` + `basedOnState`；出现 `stale_* / context_changed / plan_stale` 立即停手重新观察，不重放。
4. 连续两次偏离目标就缩短动作幅度；出现弹窗、Activity 变化、目标丢失即停批。
5. 结束或被打断后清理不再需要的 screen session。
