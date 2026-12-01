# Milestone 4 开发计划与并行任务书 — macOS 原生 SwiftUI 刘海灵动岛伴生壳

## M4 核心目标
复用 macOS 刘海灵动岛的低打扰常驻形态，通过 POSIX Unix Domain Socket 直连 M3 的 AgentPulse TS Daemon，将黑盒执行过程以**「折叠态 1 行阶段人话 + 展开态完整阶段故事线 / 实质改动 / 关键取舍 / 一键复制纠偏药方」**呈现在用户屏幕顶部。

## 验收哲学（高 ROI、不写形式主义 UI 单测）
- 只保住两条硬验收线：
  1. `swift build` 零错误 + `AgentPulseProtocolTests`（仅验证 TS Daemon 真实 JSON 协议 `Codable` 无损解码）；
  2. 一键打包 `.app`（`macos/scripts/build-app.sh`）并与本地 TS Daemon 真实 Unix Socket 端到端联调通过。

## 共享契约（由主 Agent 锁定，Worker 严禁修改）
- `macos/Package.swift`
- `macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift`
- `macos/scripts/build-app.sh`

## 并行任务拆解（文件所有权严格互斥）

### Track A (`m4-ipc-store`)：POSIX Unix Socket 客户端 + `@MainActor PulseStore`
- **独占文件**：
  - `macos/Sources/AgentPulseNotch/Network/PulseSocketClient.swift`
  - `macos/Sources/AgentPulseNotch/State/PulseStore.swift`
  - `macos/Tests/AgentPulseProtocolTests/ProtocolDecodingTests.swift`

### Track B (`m4-notch-window`)：刘海几何探测 + `NSPanel` 面板控制器 + 菜单栏与 App 入口
- **独占文件**：
  - `macos/Sources/AgentPulseNotch/Window/NotchGeometry.swift`
  - `macos/Sources/AgentPulseNotch/Window/NotchPanelController.swift`
  - `macos/Sources/AgentPulseNotch/App/AppDelegate.swift`
  - `macos/Sources/AgentPulseNotch/App/AgentPulseApp.swift`

### Track C (`m4-notch-views`)：SwiftUI 刘海灵动岛界面（折叠胶囊 + 展开阶段故事线抽屉）
- **独占文件**：
  - `macos/Sources/AgentPulseNotch/Views/NotchShape.swift`
  - `macos/Sources/AgentPulseNotch/Views/CollapsedPillView.swift`
  - `macos/Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift`
  - `macos/Sources/AgentPulseNotch/Views/NotchRootView.swift`
