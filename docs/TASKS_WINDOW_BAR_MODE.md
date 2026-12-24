# 任务书：自由浮窗 + 双击折叠静默长条（WindowShade Bar Mode）

> **对应 PRD**：[PRD_WINDOW_BAR_MODE.md](./PRD_WINDOW_BAR_MODE.md)（全部 5 项产品决策已确认定稿）  
> **架构原则**：策略切换 + 独立控制器（`FloatingWindowPanelController`），**零修改 `NotchPanelController` 业务行为**、**95% 复用 `ExpandedDrawerView` / `WaveCardView` / `/btw` / 审批 / 拓扑**；严格遵守 macOS 26 渲染红线（禁用 `.blur(`、`.compositingGroup()`、`matchedGeometryEffect`、`.popover(`、`Menu(`、`LazyVStack`、`@available(macOS 26`）。

---

## 一、统一接口契约（跨任务零漂移基线）

### 1.1 偏好枚举与 UserDefaults Keys（`VigilPreferences.swift`）
- `WindowFormFactor: String, CaseIterable, Equatable, Sendable`
  - `.notch = "notch"`（`灵动岛`）
  - `.floatingWindow = "floating_window"`（`悬浮窗条`）
- `FloatingBarExpandGesture: String, CaseIterable, Equatable, Sendable`
  - `.doubleClick = "double_click"`（`双击展开` · 默认推荐）
  - `.singleClick = "single_click"`（`单击展开`）
- `VigilPreferenceKeys` 新增：
  - `windowFormFactor = "vigil.windowFormFactor"`
  - `floatingWindowAlwaysOnTop = "vigil.floatingWindow.alwaysOnTop"`
  - `floatingBarExpandGesture = "vigil.floatingWindow.barExpandGesture"`
  - `floatingWindowAutoShadeOnClickOutside = "vigil.floatingWindow.autoShadeOnClickOutside"`
  - `floatingWindowFrameByDisplay = "vigil.floatingWindow.frameByDisplay"`

### 1.2 `PulseStore` 状态与回调（`PulseStore.swift`）
- 持久化属性：
  - `public var windowFormFactor: WindowFormFactor`（默认 `.notch`）
  - `public var floatingWindowAlwaysOnTop: Bool`（默认 `true`）
  - `public var floatingBarExpandGesture: FloatingBarExpandGesture`（默认 `.doubleClick`）
  - `public var floatingWindowAutoShadeOnClickOutside: Bool`（默认 `false`）
- 运行态与回调：
  - `public var isFloatingWindowShaded: Bool = false`
  - `@ObservationIgnored public var onWindowFormFactorChanged: ((WindowFormFactor) -> Void)?`
  - `@ObservationIgnored public var onResetFloatingWindowPositionRequested: (() -> Void)?`
- Setter 方法：
  - `setWindowFormFactor(_:)` / `setFloatingWindowAlwaysOnTop(_:)` / `setFloatingBarExpandGesture(_:)` / `setFloatingWindowAutoShadeOnClickOutside(_:)` / `requestResetFloatingWindowPosition()`

### 1.3 纯几何与多屏记忆引擎（`FloatingWindowGeometry.swift`）
- 常量：`expandedWidth = 580`, `minExpandedHeight = 110`, `maxExpandedHeight = 540`, `silentBarWidth = 352`, `silentBarHeight = 34`, `cornerRadiusExpanded = 16`, `cornerRadiusBar = 17`, `safeEdgeMargin = 8`, `magneticSnapThreshold = 16`
- 核心纯函数：
  - `displayFingerprint(for: NSScreen)` & `displayFingerprint(displayID:localizedName:frameSize:)`
  - `defaultFrame(size:in:)` / `clampedFrame(_:in:)` / `snappedFrame(_:in:threshold:)`
  - `computeTransitionFrame(current:targetSize:visibleFrame:isShadingToBar:savedPrePushTopY:) -> FloatingWindowTransitionResult`（严格锁顶边 `maxY`，宽度变化按左右半屏锁对应侧边，贴底临时上推并记录 `pushedUpFromTopY`，收起自动复原）
  - `loadSavedFrames(from:)` / `saveFrame(_:forDisplayKey:to:)` / `clearSavedFrames(in:)`

### 1.4 控制器抽象与视图解耦契约
- `DesktopOverlayController` 协议（`show()` / `hide()` / `reposition()` / `refreshWindowPreferences()`），`NotchPanelController` 与 `FloatingWindowPanelController` 共同遵循。
- `DrawerHeaderView` 新增 3 个带默认值的可选参数：`horizontalEarInset: CGFloat = NotchShape.expandedEarWidth`, `titleBarDragEnabled: Bool = false`, `onTitleBarDoubleClick: (() -> Void)? = nil`。
- `ExpandedDrawerView` 新增 4 个带默认值的可选参数：`topInsetOverride: CGFloat? = nil`, `horizontalEarInset: CGFloat = NotchShape.expandedEarWidth`, `titleBarDragEnabled: Bool = false`, `onTitleBarDoubleClick: (() -> Void)? = nil`。
- `FloatingWindowShellView` 初始化签名：
  ```swift
  init(
      store: PulseStore,
      metrics: NotchMetrics,
      onToggleShade: @escaping () -> Void,
      onExpandFromBar: @escaping () -> Void,
      onCollapseToBar: @escaping () -> Void,
      onDragEnded: @escaping () -> Void
  )
  ```

---

## 二、分波并行任务拆解（文件所有权严格互斥）

### Wave 1 — 底座层（单任务先行，锁定编译基线）

| 任务 ID | 负责人 | 独占文件清单 | 核心交付 |
| :--- | :--- | :--- | :--- |
| **T1** | `winbar-state-geo` | `State/VigilPreferences.swift`<br>`State/PulseStore.swift`<br>`Window/FloatingWindowGeometry.swift` *(新增)*<br>`Tests/.../FloatingWindowGeometryTests.swift` *(新增)* | 形态/手势枚举与持久化 Key、`PulseStore` 偏好与回调、`FloatingWindowGeometry` 纯几何引擎（`maxY` 锚定 / 左右半屏锚边 / 贴底上推恢复 / 四边 16pt 磁吸 / 显示器指纹持久化）及完整单元测试 |

### Wave 2 — 视图层与入口层（双路完全并行，文件严格互斥）

| 任务 ID | 负责人 | 独占文件清单 | 核心交付 |
| :--- | :--- | :--- | :--- |
| **T2** | `winbar-views` | `Views/CollapsedPillView.swift`<br>`Views/DrawerHeaderView.swift`<br>`Views/ExpandedDrawerView.swift`<br>`Views/WindowShadeDragRegionView.swift` *(新增)*<br>`Views/SilentBarView.swift` *(新增)*<br>`Views/FloatingWindowShellView.swift` *(新增)* | 复用 `CollapsedPillView` 状态推导；极窄解耦 `DrawerHeaderView` & `ExpandedDrawerView`（灵动岛 0 视觉回归）；实现 AppKit 拖拽/双击/单击防冲突桥接 `WindowShadeDragRegionView`（位移 `> 4pt` 走 `window?.performDrag`）；实现 `352×34pt` OLED `SilentBarView`（含内联 `completionPeek` 与审批微光胶囊）与 `16pt` 圆角 `FloatingWindowShellView`（含 DND 淡隐） |
| **T3** | `winbar-settings-ui` | `Views/Settings/SettingsView.swift`<br>`Views/Settings/SettingsSchematics.swift`<br>`Views/StatusBarPopoverView.swift`<br>`Tests/.../FloatingWindowSettingsUITests.swift` *(新增)* | 设置页「屏幕停靠与形态」分段切换（`灵动岛 \| 悬浮窗条`）与诚实渐进披露（悬浮窗态隐藏刘海专属项，展示「始终置顶」「长条展开手势：双击/单击」「点击外部自动收起为长条」「重置窗口位置」）；更新 `IslandScreenSchematicBanner` 支持悬浮窗条示意图；菜单栏面板增加「显示形态」快捷切换与动态文案；补齐设置页与菜单栏 UI 单测 |

### Wave 3 — 独立控制器、热切换与验收（收口集成）

| 任务 ID | 负责人 | 独占文件清单 | 核心交付 |
| :--- | :--- | :--- | :--- |
| **T4** | `winbar-controller` | `Window/FloatingWindowPanelController.swift` *(新增)*<br>`Window/NotchPanelController.swift` *(仅开放 `ExpandedTabHotKeyBridge` 与 `DesktopOverlayController` 遵循)*<br>`App/AppDelegate.swift`<br>`Tests/.../FloatingWindowControllerTests.swift` *(新增)* | 实现 `FloatingWindowPanelController`（原生 `hasShadow = true`、`.floating`/`.normal` 层级与审批强制置顶、严格 `maxY` 锚定与贴底自动上推复原、四边 16pt 磁吸、多屏拔插自愈、`autoExpandOnApproval` 展开后自动回卷、可选点击外部自动折叠、零抢焦点 `syncKeyWindowEligibility`、全屏自动隐藏、`ExpandedTabHotKeyBridge`）；在 `AppDelegate` 接入不重启热切换与 `StatusBarPopoverActions` 接线；补齐控制器与 UI 离屏渲染测试 |
| **T5** | `winbar-verifier` | 全仓只读验证 + `mcak dev` 验证 | 跑 `swift test`（含 `AnimationRegressionGuardTests` 全部红线）、核对灵动岛 0 回归、跑 `cd macos && mcak dev` 验证编译/签名/优雅重启生效 |

---

## 三、验收门禁

1. **红线与零回归**：`swift test` 100% 全绿（含 `AnimationRegressionGuardTests` 与全部既有灵动岛测试），`NotchPanelController` 现有行为零修改。
2. **手势与焦点**：顶栏 Tab 单击/横向滚动/卡片内划选文本零冲突；空白区拖动 `> 4pt` 顺畅移窗并贴边磁吸；双击/单击配置实时生效；IDE 焦点全程不被抢占。
3. **贴底与多屏**：贴近底边展开时自动上推落入 `visibleFrame`，收起后准确回到原 `topY`；分辨率/显示器变化自动夹回可见区。
4. **热切换与打包**：在设置页或菜单栏切换 `灵动岛 ↔ 悬浮窗条` 即时生效无残留监听；`cd macos && mcak dev` 固定证书签名（无 `cdhash`）并成功重启运行。
