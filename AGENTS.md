# AGENTS.md

面向在本仓库工作的 AI Agent / 开发者的操作指南。项目介绍与架构见 [`README.md`](README.md)，协议见 [`docs/protocol.md`](docs/protocol.md)，Android 分层规则见 [`docs/architecture.md`](docs/architecture.md)，完整限制与验证状态见 [`docs/limitations.md`](docs/limitations.md)，接入/工具细节见 [`docs/setup.md`](docs/setup.md) 与 [`docs/tools.md`](docs/tools.md)。

## 仓库构成

| 目录 | 内容 | 语言 / 技术 |
|---|---|---|
| `packages/phonebridge-mcp/` | 电脑端 MCP 服务器（`src/`）+ 模拟手机（`src/mock-phone.ts`）+ 端到端测试（`test/smoke.mjs`）+ Windows P2P/BLE 辅助脚本（`tools/*.ps1`） | TypeScript / Node ≥ 20 |
| `android/` | Android 伴侣 App，7 个 Gradle 模块：`:app` → `:feature:link` → `:service` → `:transport` → `:core:runtime` / `:core:storage` → `:core:protocol` | Kotlin / Compose / JUnit |
| `harmony/` | HarmonyOS NEXT 伴侣 App（单模块 `entry`），协议逻辑为纯 ArkTS | ArkTS / hvigor |
| `docs/` | 协议规范、架构、规划、HTML 原型 | Markdown / HTML |
| `skills/` | 配套 Agent skill 源（`phonebridge-control`）+ 用户级安装脚本 `install-skill.mjs` | Node |

三端实现同一套 HTTP `/v1` 协议：**改协议时必须同步** `docs/protocol.md`、`packages/phonebridge-mcp/src/`（含 `mock-phone.ts`）、`android/`、`harmony/`，并补对应测试。

**功能同步硬约束**：任何 App 需求（新功能、交互、设置项、权限模型、协议路由等）**Android 与 HarmonyOS 两端必须同步实现**，不得只做一端。仅当某一端存在技术上确实无法实现的限制时（如系统 API 缺失、权限模型不支持），才允许该端缺席，且必须：① 在另一端实现的同时于 [`docs/limitations.md`](docs/limitations.md) 和本文件「已知边界」中写明原因；② 在代码中做明确的降级或拒绝路径（如返回对应错误码/`capabilities.*=false`），不能静默失败；③ 在 `.workbuddy/memory` 日志中记录。不能以「工作量大 / 留待后续」为由单端交付。

## 常用命令

### 电脑端（`packages/phonebridge-mcp`）

```bash
cd packages/phonebridge-mcp
npm install
npm run build                 # tsc -> dist/
npm run mock:dev              # 起模拟手机（端口 8787，令牌 phonebridge-dev-token，演示数据 mock-root）
npm run smoke                 # 端到端验收（自起 mock 手机 + MCP stdio 客户端；当前 100 项断言）
node test/e2e-device.mjs      # 对真实/模拟器设备做端到端（需手动配置地址）
```

mock 常用参数：`--pair-mode approve|deny|manual`、`--writable`、`--security-rules '<JSON数组>'`、`--write-mode approve|deny|manual`、`--index on|off`、`--ttl-minutes N`、`--screen on|off`、`--control on|off`、`--cast on|off`。

### Android（`android/`）

```bash
cd android
./gradlew assembleDebug                    # 产物 app/build/outputs/apk/debug/app-debug.apk
./gradlew :core:protocol:test              # ProtocolTest + M2M3Test + ControlCommandTest
./gradlew :feature:link:testDebugUnitTest  # HomeModel 单测
```

需要 JDK 17+ 与 Android SDK（`ANDROID_HOME` 或 `local.properties`）。

### HarmonyOS（`harmony/`）

```bash
cd harmony
node tests/run-tests.mjs                   # Node 协议/模型/权限/文件安全单测（40 项）
# 构建 HAP（DevEco 实际安装路径通常为 C:/Program Files/Huawei/DevEco Studio）
node "C:/Program Files/Huawei/DevEco Studio/tools/hvigor/bin/hvigorw.js" assembleHap \
  --mode module -p product=default -p module=entry@default -p buildMode=debug --no-daemon
```

设备安装：`hdc install -r`（若报 `sign info inconsistent` 先卸载旧包）；调试签名绑定已注册 UDID。

## 代码约定

- **Android 依赖方向**：只允许 `:app` → `:feature:link` → `:service` → `:transport` → `:core:runtime` / `:core:storage` → `:core:protocol`；`:core:protocol` 为纯 Kotlin/JVM，禁止引用 Android API；禁止跨层反向引用（详见 `docs/architecture.md`）。
- **PC 端分层**：`src/index.ts`（stdio 入口）→ `src/server.ts`（工具注册）→ `src/link/link.ts`（链路：发现/配对/HTTP）→ `src/workspace.ts`（落盘/边界）；新逻辑优先放进独立模块，`server.ts` 只做参数校验与转发。
- **Harmony 端**：`ets/phonebridge/protocol/` 放纯逻辑（不依赖系统 API，Node 侧可测），`lan/ nearby/ service/ storage/ model/ ui/` 分层；可直接在 Node 单测里验证的逻辑都放 `protocol/`。
- **协议与安全**：仅根 `writable=true` 可写，共享根全部子目录继承权限，默认免审批；「安全中心 → 文件安全」按虚拟路径首条匹配读取/写入/删除规则，命中 `ask` 才审批，根级 `deny` 不可被路径规则越过；删除进 `.phonebridge-trash/<ts>/`；不暴露 App 选中目录之外的路径；不记录/返回令牌。响应/错误码变更同步 `docs/protocol.md`。
- **测试**：行为改动必须跑对应端测试（PC `npm run smoke`；Android `:core:protocol:test` + `assembleDebug`；Harmony `node tests/run-tests.mjs` + `assembleHap`）。mock-phone 是协议参考实现，新路由先在 mock 实现并补进 smoke。
- **文档**：改动影响使用方式或能力清单时同步更新 `README.md`（只留总览，细节进 `docs/setup.md` / `docs/tools.md` / `docs/limitations.md`）；重要决策/实现记录追加到 `.workbuddy/memory/YYYY-MM-DD.md`。

## 已知边界与易踩坑

- 两台真机上的 BLE / Wi-Fi P2P 链路未真机验证（开发机无蓝牙）；Windows P2P 需网卡存在 `Microsoft Wi-Fi Direct Virtual Adapter`。
- HarmonyOS 不支持电脑手势操控：三方应用没有无障碍手势注入 API，`capabilities.control=false`，`POST /v1/control` 返回 `403 control_unsupported`；Android 端通过独立「允许电脑操控」开关提供。
- HarmonyOS 已实现 `phonebridge_thumbnail` 与 `phonebridge_screen`（`capabilities.screen` 跟随截屏授权）；鸿蒙三方应用拿不到无障碍 UI 树（AccessibilityExtensionAbility API 12+ 已对三方关闭），`/v1/screen` 仅截图、`nodes` 为空，UI 树仅 Android 端提供。
- 实时投屏走独立 `GET /v1/cast/stream` PBV1/H.264 长连接，**禁止用截图轮询替代**。Android「实时投屏」是持久功能允许开关，`phonebridge_cast_start` 才触发 MediaProjection 授权与采集；已在 Android 16 模拟器完成真实码流与 Chromium WebCodecs 解码验证；HarmonyOS 使用 Native AVScreenCapture/VideoEncoder，已编译链接但真流待设备验证。Viewer 仅监听 `127.0.0.1`，视频帧不得进入模型上下文。
- Android 的 M2/M3 运行时行为只在模拟器/mock 验证过；界面快照在 Android 16 模拟器实测通过；`phonebridge_control` + `/v1/control` 已通过编译、JVM 校验和 MCP+mock 端到端，真实手势注入尚待真机确认。
- 链路为 LAN 明文 HTTP + Bearer 令牌，仅用于可信局域网。
- 命令行环境为 Git Bash（Windows），路径含空格需加引号。
