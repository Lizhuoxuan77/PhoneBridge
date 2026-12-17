---
name: phonebridge-control
description: Use PhoneBridge MCP for low-latency Android phone control, especially games, camera, and multi-step UI. Decide once, batch deterministic flows, make short guarded predictions for dynamic scenes, and avoid per-tap analysis or unnecessary screenshots. Not for file-only tasks or HarmonyOS gesture injection.
---

# PhoneBridge 低延迟操控

唯一目标：从用户指令到执行完成最短时间。安全靠提交前 `assert` 和用户授权，不靠多想、多看、多轮。

## 硬规则（违反即错）

1. **先调用，后说话**：收到指令后的第一条输出必须是工具调用，禁止先写分析、计划或确认语。
2. **0 分析段落**：工具间不输出推理文字；只在全部结束时用 ≤2 行报告结果。
3. **一次成型**：确定性任务只允许 1 次 `phonebridge_automate` 调用完成；禁止"先点一下看看"。只有失败或动态画面才允许第二轮。
4. **命中剧本直接抄**：下方速查表命中时，只替换参数，不重新设计流程。
5. **不重复确认**：已连接就不调 `status`；已明确就不查能力；成功就不复查截图。
6. **失败只修一次**：按返回的紧凑树改一个选择器重试；再失败就停下报告，不做全盘重新规划。
7. **默认返回** `returnScreen:"never"`、`returnSnapshot:"none"`；只有必须看图时才 `includeImage:true` + `maxEdge:720`。
8. **禁止**：`stable:true` 除非确实在等动画结束；长 `timeoutMs` 赌加载；`status/includeSnapshot` 反复探测。

## 通用失败模式（跨 App 原则，不写单 App 剧本）

1. **动作 ok ≠ 界面已更新**：`tap/key/control` 成功只代表指令送达，返回快照可能仍是旧屏。会引发转场的动作必须同 step 带 `waitFor`（目标特征、旧元素 `absent:true`，未知就用 `stable:true`）；`automate` 末尾请求截图/快照时自带安静等待（`finalSettleMs`，默认 800ms，`finalSettle.quiet=false` 说明预算内未稳定），中间步骤不受此保护。不要把旧屏当结果、也不要靠补截图确认——这类空转是时延最大来源。
2. **树不完整是常态**：`nodesTruncated:true` 时"找不到/不存在"不成立，先提高 `maxNodes`（不低于默认 300，软键盘会挤掉应用节点）再看结论；`target_not_found`/`assertion_failed` 错误信息会提示树是否被截断。semantic `target_not_found` 最多换一次选择器，仍失败就按最近截图坐标操作 + `phonebridge_control set_text`，不要继续猜选择器。
3. **写入动作是异步的**：`set_text` 返回成功不代表已渲染；下一步依赖其内容时先等 300–500ms 并截图确认一次，不要连续重发；软键盘逐键点只作 `set_text` 不可用时的最后兜底，不盲点键盘坐标。
4. **信任分级**：语义断言 > 树字段 > 截图肉眼。负向结论（`absent`/没找到）只在 `nodesTruncated:false` 时可信。提交前 `assert` 目标身份，提交后 `waitFor` 或一次截图确认结果；中间步骤不必逐步截图。
5. **信息按需取**：路径事先确定就串成一个 `automate` 一次跑完；只有下一步依赖当前画面时才单独 `screen/control`。每多一次往返都是净时延。

## 剧本速查表

**拨号**（先看当前是否已在拨号盘：已在则跳过第 1 步）：

```json
{"steps":[
 {"action":"key","key":"home","timeoutMs":5000,"waitFor":{"packageName":"com.google.android.apps.nexuslauncher"}},
 {"action":"tap","target":{"pkg":"com.google.android.apps.nexuslauncher","text":"Phone","clickable":true},"timeoutMs":8000,"waitFor":{"packageName":"com.google.android.dialer","stable":true}},
 {"action":"set_text","target":{"viewId":"com.google.android.dialer:id/digits","editable":true},"text":"<号码>"},
 {"action":"assert","target":{"viewId":"com.google.android.dialer:id/digits","text":"<号码>"}},
 {"action":"tap","commit":true,"target":{"viewId":"com.google.android.dialer:id/dialpad_voice_call_button"},"timeoutMs":8000,"waitFor":{"activitySuffix":".InCallActivity"}}
],"returnScreen":"never","returnSnapshot":"none"}
```

注意：`set_text` 在 automate 里可能不生效（实测拨号盘未写入）；失败后改用 `phonebridge_control {"action":"set_text","text":"<号码>"}` 一次即可，它作用于已聚焦输入框。

**打开 App**：`key:home` → `waitFor nexuslauncher` → `tap {pkg:nexuslauncher,text:"<App名>",clickable:true}` → `waitFor {packageName:"<包名>"}`。不要点设置里的应用名（会进 App info）。

**桌面/返回/最近任务**：`phonebridge_control` 单次 `key`，不要 automate。

**截图看一眼**：`phonebridge_screen {includeImage:true,maxEdge:720,maxNodes:300}`，一次即可，不要连续截图。

**设置开关**：先 `assert` `checked` 状态 → `tap` → `waitFor` `checked` 翻转；不确定控件状态就不点。

**写操作/删除/支付/发送**：提交前 `assert` 目标身份，动作标 `commit:true`，提交后 `waitFor` 成功锚点（Activity 切换或弹窗消失）。

**通用坐标兜底**：控件未暴露给无障碍树时（`target_not_found`），按最近截图坐标 `tap` 聚焦，再用 `phonebridge_control set_text` 写入。

## 参数形状速查

- `target` 仅限：`viewId/text/desc/hint/pkg/cls/clickable/editable/enabled/visible/focused/selected`，必须唯一匹配。
- `timeoutMs` 是 step 顶层；`waitFor` 内只有 `packageName/activity/activitySuffix/target/stable/absent/stableFrames`。
- `returnScreen/maxEdge/maxNodes` 只在顶层或 `screenOptions`。
- 失败返回会强制附带全量树（含大量节点），只读其中 `viewId/text/bounds/pkg/activity`，忽略其余。

## 动态场景（游戏/拖动/相机）

1. 一张快照只预测 0.3–1.5 秒，执行 1–5 个短动作；短动作序列用 `phonebridge_control_batch`。
2. 坐标按快照物理 `width/height` 换算；小图 `maxEdge:720`、`maxNodes:20`。
3. 有会话时带 `sessionId/planRevision` + `basedOnState`；出现 `stale_* / context_changed / plan_stale` 立即停手重新观察，不重放。
4. 连续两次偏离目标就缩短动作幅度；出现弹窗、Activity 变化、目标丢失即停批。
5. 结束或被打断后清理不再需要的 screen session。
