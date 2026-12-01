# CodeIsland 本地调研笔记（为 M4 macOS 刘海灵动岛壳铺路）

参考本地仓库：`/Users/dev/work/CodeIsland`（SwiftPM `macOS 14+`）

## 值得直接复用的 macOS 工程实践
1. **刘海悬浮窗口 (`PanelWindowController.swift`)**：
   - 使用自定义 `KeyablePanel: NSPanel`（`canBecomeKey = true`）并覆写 `constrainFrameRect` 返回原 `frameRect`，防止显示器重排或休眠唤醒时 AppKit 强制把窗口顶出刘海区域。
   - 使用自定义 `NotchHostingView: NSHostingView` 覆写 `acceptsFirstMouse = true`，确保用户第一下点击即可直接触发「展开卡片 / 一键复制纠偏药方」，不被窗口激活吞掉；并合并延迟 `needsUpdateConstraints` 避免 SwiftUI 动画重入崩溃。
2. **多屏与刘海几何探测 (`ScreenDetector.swift`)**：
   - 兼容内置刘海屏（MacBook Pro）与无刘海外接显示器（退化为屏幕顶部居中悬浮胶囊）。
3. **Socket 通信避坑 (`HookSocket.swift`)**：
   - macOS `NWListener` 会丢失对端发完即关的短连接事件；在 AgentPulse 架构中，由 **Node TS Daemon 担任 POSIX Unix Domain Socket Server**（`0o600` 用户隔离），SwiftUI 灵动岛作为长连接 `subscribe` 客户端连入，彻底规避短连接丢包，同时极易用 Swift `POSIX socket` / `DispatchIO` 或 `NWConnection` 实现稳定行读取（NDJSON）。

## AgentPulse M4 与 CodeIsland 的本质差异
- **形态相似**：常驻屏幕刘海/顶部灵动岛，平时极度克制，悬停/点击丝滑展开。
- **内核升维**：
  - 折叠态：展示 `LiveSessionSnapshot.headline`（优先显示 DeepSeek 产出的 10 字阶段标题，而非干瘪的工具名）+ 绿/黄/红健康灯 + 活跃会话数。
  - 展开态：单会话完整「阶段叙事故事线」（阶段标题 / 实质改动 / 关键取舍 / 证据徽章）+ L1 活跃告警 + 一键复制「纠偏药方」+ 顶部多会话红绿灯切换条 + 点击某阶段触发 `request_diagnose`。
