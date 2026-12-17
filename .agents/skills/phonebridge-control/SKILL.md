---
name: phonebridge-control
description: Use PhoneBridge MCP for low-latency Android phone control, especially games, camera, and multi-step UI. Decide once, batch deterministic flows, make short guarded predictions for dynamic scenes, and avoid per-tap analysis or unnecessary screenshots. Not for file-only tasks or HarmonyOS gesture injection.
---

# PhoneBridge 低延迟操控

目标是缩短“用户指令 → 执行完成”的时间。目标明确时只规划一次，随后立即调用工具；不要为了稳妥重复观察或逐步重新分析。安全来自提交前的有效断言和用户授权，不来自额外的模型往返。

## 先做一次模式判断

| 场景 | 默认动作 |
|---|---|
| 已知按钮、输入框、返回、应用入口等确定性 UI | 直接用一个 `phonebridge_automate` 完成后续步骤；通常 `returnScreen:"never"`、`returnSnapshot:"none"` |
| 当前界面未知，无法形成语义计划 | 最多先取一次快照；UI 树足够时 `includeImage:false`，随后立即执行 |
| 游戏、拖动、列表惯性等动态画面 | 一张快照只预测未来约 0.3–1.5 秒，执行 1–5 个短动作，通常 `returnScreen:"final"` |
| 弹窗、权限、拨号、支付、发送、删除等难撤销操作 | 遵守原始授权；在关键提交前用最新状态或同一流程中的 `assert` 核对目标，再以 `commit:true` 提交 |
| 工具失败、目标不唯一、意外弹窗或画面不符 | 停止当前批次；只针对错误获取一次紧凑快照并重新定位，不原样重试 |

不要为了追求速度移除安全确认，也不要扩大用户给出的操作范围。

## 减少模型往返与固定开销

- 确定性多步任务默认只提交一个自动流程；模型生成计划后，不在动作之间回收控制权。只有失败恢复或动态反馈才开启下一轮。
- 已知 Home、返回、应用入口等导航不先截图。使用 `wait_for` 等待目标包名、Activity 或控件，避免立即截图读到旧界面后重复操作。
- 当前会话已连接并知道设备时，不重复调用 `phonebridge_status`。
- 默认不返回中间截图或完整 UI 树。`wait_for`、`assert` 和最终 Activity 已足够时，不再用截图重复确认。
- 只有定位必须依赖图片时才请求截图；只有逐步调试时才用 `returnScreen:"each"`。结果快照用 `screenOptions` 限制 `maxEdge/maxNodes`，按需设置 `clickableOnly:true/includeWindows:false/nodes:"changed"`。
- 连续感知超过约三轮时才启动 `phonebridge_screen_session`。读缓存用 `status + includeSnapshot:false`，画面快速变化且缓存过旧时直接取新快照。
- 游戏没有可用 UI 树时用较小截图（常见 `maxEdge:720`）和 `maxNodes:20`。坐标按快照的物理 `width/height` 计算，不能直接使用缩放图片坐标。
- 会话结束或用户中断后停止不再需要的 screen session。

## 确定性流程与提交安全

动作目标必须唯一。把导航、输入、断言、提交和结果等待放进同一流程，不在每一步后交回模型思考：

```json
{
  "steps": [
    {"action":"tap","target":{"desc":"Keypad"},"waitFor":{"target":{"viewId":"com.google.android.dialer:id/digits","editable":true}}},
    {"action":"set_text","target":{"viewId":"com.google.android.dialer:id/digits"},"text":"1111112299"},
    {"action":"assert","target":{"viewId":"com.google.android.dialer:id/digits","text":"1111112299"}},
    {"action":"tap","target":{"viewId":"com.google.android.dialer:id/dialpad_voice_call_button"},"commit":true,"waitFor":{"activitySuffix":".InCallActivity"}}
  ],
  "returnScreen":"never",
  "returnSnapshot":"none"
}
```

`target_not_found` 或 `ambiguous_target` 时，根据失败返回的紧凑树补充选择器，不盲点。失败动作不自动重试；提交前保留必要断言和用户原始授权。

## 批次节奏与动态预测

已知坐标的短动作序列用 `phonebridge_control_batch` 一次执行。`settleMs` 是动作后的电脑端等待，在下一动作或截图之前生效，不会发给手机；已知动画和操作间隔直接写进批次；需要页面就绪时优先用通用 `waitFor`（包名、Activity、目标存在/消失、stableFrames），不要立即取旧图：

```json
{
  "actions": [
    {"action":"tap","x":640,"y":1360},
    {"action":"set_text","text":"1111112299","settleMs":80}
  ],
  "returnScreen":"never"
}
```

动态场景遵守以下规则：

1. **短预测，不长脚本。** 根据当前位置、移动方向和上一批结果推演下一小批，不把数秒后的画面当成确定事实。
2. **给预测设通用保护。** 有会话时携带 `sessionId/planRevision`，优先 `basedOnState` 容忍无变化采样，按需添加 `contextHash/maxFrameAgeMs`；只有能给出合理绝对截止时间时才使用 `expiresAtMs`。过期默认停止整条预测链，不用 `continueOnExpired` 强行继续。出现 `stale_frame/stale_state/context_changed/plan_stale/action_expired` 时重新观察，不原样重放。
3. **按反馈校正。** 先小幅度校准；连续两次偏离目标就缩短动作幅度，不继续盲目扫动或开火。
4. **动作串行。** 当前 MCP 不提供真正的多点触控；动态游戏用短移动、短瞄准、短射击交替，避免长 `long_press` 阻塞下一动作。
5. **失败即停。** 工具错误、前台包名/Activity 改变、意外弹窗、目标丢失、角色死亡或用户打断时停止预测链，不用更长批次碰运气。`cancel/stop` 会中断等待，但已发出的控制以 `controlExecuted:true` 为准，不能当作未执行。
6. **省略无关可选字段。** 不为 action 填虚构默认坐标、key、文本、frame 或时间；短工具参数也是低延迟的一部分。自适应轮询默认开启，稳定画面无需手动高频 status。

## 每轮思考预算

- 已明确：只判断一次“风险、完整批次、停止条件”，随后立即调用 MCP，不复述计划。
- 工具成功：直接继续既定流程或简短报告结果，不重新分析整个任务。
- 不确定或失败：只补充能改变下一动作的信息；不要重复读取已确认状态，不做无新信息的长推理。
- 完成后简短报告实际结果，不把预测说成已经发生的事实。
