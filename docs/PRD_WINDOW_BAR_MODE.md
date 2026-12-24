# Vigil 多形态扩展：「自由浮窗 + 双击顶部折叠静默长条（WindowShade Bar Mode）」PRD

> **对应需求**：探索灵动岛之外的桌面常驻形态（自由窗口、双击顶部收起、静默态收成纤细长条）  
> **状态**：已确认（第 五 章 5 项决策全部定稿，进入并行开发）  
> **核心定位**：在不改动 `ExpandedDrawerView` 核心业务卡片与现有灵动岛零回归的前提下，为 Vigil 引入第二桌面形态 —— **自由浮窗 ↔ 静默长条（WindowShade Bar）**，直接复用 `580pt` 卡片体系与全部 `/btw` / 纠偏 / 审批 / 拓扑 / 回滚能力。

---

## 一、背景与形态动机

### 1.1 为什么仅靠「顶边居中刘海灵动岛」还不够

Vigil 现有的顶边刘海灵动岛在 MacBook 内建刘海屏上极其克制，但在真实多场景编码工作流里暴露出 3 个明显短板：

1. **外接显示器 / 超宽屏 / 多屏往返距离过长且观感突兀**：在 27"–38" 带鱼屏或双屏办公时，把视线和鼠标从右下角编辑器拉到屏幕顶边正中，操作弧长动辄上千像素；同时外接屏没有物理摄像头刘海，顶部正中凭空悬着一块纯黑「外耳岛」，容易打断菜单栏视觉连续性。
2. **缺少「就近常驻、余光瞄一眼」的工作台体验**：灵动岛天生是「用完即走」的临时抽屉（hover 展开 → 点回 IDE 自动收起）。在多 Agent 并行跑长任务时，不少用户希望把监控卡片就近摆在 IDE 或终端旁边的副屏/留白区，**不用反复移动鼠标触顶**就能一眼盯住任务脉搏。
3. **经典 macOS WindowShade（窗帘折叠）直觉更顺手**：展开是一块完整干活窗口；暂时不想被信息占满屏幕时，**双击顶部标题栏原地卷收成一根纤细的静默长条（Silent Bar）**，零视线跳转、不遮挡代码、随时双击原地展开；一旦出现必答审批或红灯告警，按策略自动向下（贴底时向屏内）展开。

### 1.2 候选形态横向对比

| 候选形态 | 空间占用与视觉融洽度 | 与 Vigil `580pt` 卡片体系匹配度 | 鼠标/视线可达性 | 改造成本 | 结论 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| ① **顶边刘海灵动岛（现状）** | 内建刘海屏极佳；无刘海超宽屏略突兀 | 原生底座（100%） | 内建屏近；超宽/外接屏远 | 已有 | **保留为默认形态** |
| ② **自由浮窗 ↔ 静默长条（本方案主推）** | 任意屏幕留白区常驻；收起仅 `34pt` 细条，零视觉负担 | **极高**：展开态保持 `580pt` 宽，直接 0 改写复用全部卡片与 `/btw` | **最优**：想放哪就放哪，双击原地收起/展开 | **最低**：独立轻控制器 + `4` 处极窄参数解耦 | **主推第二形态** |
| ③ **侧边停靠抽屉（Docked Rail）** | 长期吞掉屏幕一侧整列高度，挤压编辑器分栏宽度 | 中低：竖向窄条需重排 `WaveCardView`、`BtwSideAskStrip`（固定 `548pt` 内容宽） | 中：固定贴边，多屏仍需跨屏 | 高：需重写一套窄版卡片 UI | 暂缓，性价比低 |
| ④ **标准菜单栏 Popover** | 常态完全不占屏；但**无法常驻**（一点外部就关） | 中：可复用卡片，但失去了「实时心电监护」余光价值 | 取决于图标位置，通常拥挤在右上角 | 低 | 仅作辅助唤起入口，不作主形态 |

**结论**：「自由浮窗 + 双击顶部折叠静默长条」以最低工程成本解锁了外接屏友好度、常驻余光监控与经典 WindowShade 手感，且 **95% 业务 UI 与核心交互零改写复用**。

---

## 二、核心交互与双态视觉设计

### 2.1 展开态（悬浮工作窗 · Floating Window）

- **几何与材质**：去掉刘海反向外耳与物理刘海避让黑带，采用统一 `RoundedRectangle(cornerRadius: 16, style: .continuous)` 连续圆角 + 原生 AppKit 均布阴影；宽保持 **`580pt`**（与 `ExpandedDrawerView`、`BtwSideAskStrip` 的 `548pt` 内容区像素级对齐，零卡片重排），高度随内容在 **`110–540pt`** 之间自适应。
- **生长锚点**：默认锚定顶边 **`frame.maxY` 不动**，内容增减时向下方平滑生长；若窗口贴近屏幕底边导致展开后越界，则临时向上推高以保证整窗落入 `screen.visibleFrame` 内。
- **顶部标题栏（复用 `DrawerHeaderView`）**：
  - 左侧：项目工作区 Tab 切换器 +「清已结束」按钮；
  - 右侧：高置信沉淀角标（有未读时）、**折叠按钮**（`chevron.up` / 双击同效）、可选「置顶 / 切回灵动岛」快捷入口（详见菜单栏与设置页分工）；
  - **空白拖拽/折叠热区**：品牌留白与 Tab 右侧空隙支持 **按住拖拽移动整窗** + **双击原地收起为静默长条**（底层采用精确 `NSView` 事件桥接，绝不吞掉 Tab 单击、横向滚动或按钮点击）。

```text
╭────────────────────────────────────────────────────────────────────╮
│  [● agentBuild]  [● TRA-2125]  [扫除已结束]     (拖拽/双击空白收起)  ▲ │  ← 顶栏 32pt（DrawerHeaderView）
├────────────────────────────────────────────────────────────────────┤
│                                                                    │
│  ┌─ WaveCardView（0 改写复用 · 内容区 548pt）─────────────────────┐  │
│  │  • 实时任务进度 / 异常告警 / 计划清单 / 交付回执                 │  │
│  │  • 审批卡 / 插话纠偏 / /btw 旁路问答浮条 / 拓扑与回滚下钻        │  │
│  └────────────────────────────────────────────────────────────────┘  │
│                                                                    │
│  （自适应高度 110–540pt · 固定宽 580pt · maxY 锚定 · 原生均布阴影）   │
╰────────────────────────────────────────────────────────────────────╯
```

### 2.2 灵动岛 vs 悬浮窗条 关键行为差异

| 维度 | 灵动岛模式（Notch · 保留现状） | 悬浮窗条模式（Floating Window · 新增） |
| :--- | :--- | :--- |
| **外轮廓与阴影** | `NotchShape` + 左右 `10pt` 外耳 + `18pt` SwiftUI 阴影画布（`hasShadow = false`） | 连续圆角 `16pt` 无外耳 + 原生 AppKit `hasShadow = true` |
| **屏幕位置** | 强制吸附屏幕顶边居中（可跟随鼠标切屏 / 避让菜单栏图标） | 自由拖动到任意屏幕 `visibleFrame` 内，按显示器指纹记住 `(x, topY)` |
| **窗口层级** | `.statusBar + 3`（覆盖系统菜单栏与刘海） | 默认 **`.floating`**（不遮挡系统菜单栏，支持跨桌面 `.canJoinAllSpaces`） |
| **展开 / 收起手势** | 悬停展开 / 鼠标移出自动收起 / 点击展开 | **双击顶部标题栏收起 ↔ 双击长条展开**（右侧附 `1` 键展开/折叠小箭头） |
| **点击外部编辑器** | 自动收起（除非钉住 / 输入中 / 阅读浮条 / 必答审批） | **永不自动收起**（推荐默认值，真正发挥窗口常驻优势） |
| **键盘焦点策略** | `KeyablePanel` + `syncKeyWindowEligibility`（常态不抢 IDE 焦点） | **完全复用**（仅审批 / `/btw` / 纠偏输入时临时成为 key window） |
| **完成轻提示（Peek）** | 在刘海下沿向下滑出 `48pt` / `86pt` 外挂 shelf | **长条态直接内联滚动/替换中段文本**，零高度跳变；展开态复用底部 Toast |
| **全屏应用策略** | `hideInFullscreen`（默认开）定时探测隐藏；必答审批仍强制可见 | 同策略复用，避免挡住全屏视频/演示 |

### 2.3 静默态（折叠长条 · Silent Bar，高度 `34pt`）

双击窗口顶部后，保持顶边 **`maxY`** 不动平滑卷收成一根纤细深色毛玻璃 / 墨黑圆角长条（高度建议 **`34pt`**，落在 `32–36pt` 黄金手感区；宽度策略见第五章决策 #1）。

```text
方案 A（推荐）：紧凑胶囊条（约 300–380pt × 34pt，省空间、像独立状态条）
╭───────────────────────────────────────────────────╮
│ ● [agentBuild]  2 任务运行中 · 执行工具          ▾ │
╰───────────────────────────────────────────────────╯

方案 B（备选）：与窗口同宽窗帘条（固定 580pt × 34pt，纯经典 WindowShade 卷帘感）
╭────────────────────────────────────────────────────────────────────╮
│ ● [agentBuild] · [TRA-2125]    1 项待审批 · 刚刚完成编译       ⋮ ▾ │
╰────────────────────────────────────────────────────────────────────╯
```

**静默态信息密度与状态复用**（直接复用 `CollapsedPillView.swift` 已有状态推导，无需新接 Store 字段）：
- **左侧**：状态呼吸点 / 玉守微图标（复用 `pulseColor` + `dotMotionStyle`：绿=运行、琥珀=待确认、柔沙金=轻度关注、珊瑚红=冲突/告警、灰=空闲/未连接）+ **当前活跃项目胶囊**（`activeWorkspace`，在刘海模式因物理摄像头被舍弃的宝贵信号，在长条态正好完整释放！）；
- **中间**：1 行克制实时脉搏：
  - 常态复用 `collapsedHelpText` 与 `workerCount`（如 `2 任务运行中 · 执行工具` / `1 项待审批` / `全部空闲`）；
  - 当出现 `store.completionPeek`（任务完成 / 失败 / 滚动切换）时，直接**原地内联替换中段文案 2–4 秒**，不再向下撑开外挂 shelf，避免画面跳动；
- **右侧**：展开小箭头 `chevron.down`（单击即可 1 键展开），悬停时轻显 `⋮` 拖拽提示微标（保持静默时低噪干净）；
- **长条手势契约**：
  - **按住拖拽**整条空白区：自由移动位置，靠近屏幕 `visibleFrame` 四边 **`12–16pt`** 时触发轻磁吸（Phase 1 可先做安全夹紧，Phase 2 补轻磁吸或一并落地）；
  - **双击整条空白区**：原地保持 `maxY` 平滑向下展开回 `580pt` 悬浮工作窗；
  - **单击展开小箭头**：立即展开（保障新用户零学习成本的可发现性）。

### 2.4 特殊事件联动、DND 与位置记忆

```mermaid
stateDiagram-v2
  [*] --> SilentBar
  SilentBar --> FloatingWindow: "双击长条 / 点展开箭头"
  FloatingWindow --> SilentBar: "双击顶栏空白区 / 点折叠箭头"
  SilentBar --> ApprovalExpanded: "必答审批或红灯告警且开启自动展开"
  ApprovalExpanded --> SilentBar: "审批完成且原处于静默态"
  ApprovalExpanded --> FloatingWindow: "用户主动交互/拖拽/取消临时态"
  SilentBar --> DndDimmed: "开启免打扰模式"
  DndDimmed --> SilentBar: "退出免打扰"
```

- **审批 / 红灯告警联动**：
  - `autoExpandOnApproval == true` 时：静默长条自动原地向下平滑展开（若靠近屏幕底边，记录原 `topY` 并临时上推至完整落入 `visibleFrame`；审批处理完后自动收起并恢复原 `topY`）。
  - `autoExpandOnApproval == false` 时：长条不擅自展开，边缘泛琥珀（待确认）或珊瑚红（告警）柔和呼吸微光，并在中段浮出紧凑「待审批」胶囊，点击直达审批卡。
- **免打扰模式（DND）**：长条一键降透明度淡隐（如 `opacity: 0.35`，悬停恢复 `1.0`）或完全收进系统菜单栏图标，不打断演示/录屏。
- **多屏位置记忆与拔插自愈**：
  - 以显示器指纹（`NSScreen.deviceDescription[.init("NSScreenNumber")]` 结合 `localizedName` 与 `frame.size` 兜底）为键，将 `(x, topY)` 与折叠态 `isShaded` 持久化至 `UserDefaults`（如 `vigil.floatingWindow.frameByDisplay`）；
  - 外接显示器拔掉、缩放比例或分辨率变更、Dock 换边时，启动与 `didChangeScreenParametersNotification` 自动把窗口**安全夹回目标屏幕的 `visibleFrame`**（严禁使用含菜单栏/Dock 的 `screen.frame`），确保永远找得到、点得到。

---

## 三、架构复用与零回归解耦方案（基于 #73 实查）

### 3.1 总体架构：策略切换 + 独立控制器（零污染 `NotchPanelController`）

现有 `NotchPanelController.swift` 约 `2,143` 行，承载了极细致的刘海悬停节流、外耳阴影穿透、贴边回弹保护与全屏探测。为杜绝改坏现有灵动岛体验，采用**「策略切换 + 独立新控制器」**方案：

```mermaid
flowchart LR
  Pref["PulseStore.windowFormFactor\n(notch / floatingWindow)"]
  AppDel["AppDelegate\n形态策略切换器"]
  NotchCtrl["NotchPanelController\n(保留 100% 现有灵动岛 · 零回归)"]
  FloatCtrl["FloatingWindowPanelController\n(新独立控制器 · WindowShade)"]

  subgraph SharedInfra["共享底座（零重复造轮子）"]
    Panel["KeyablePanel\nallowsKeyWindow 默认 false"]
    Focus["syncKeyWindowEligibility\n+ shouldHoldExpanded"]
    HotKey["ExpandedTabHotKeyBridge\n纯 Tab 切换工作区"]
    Status["CollapsedPillView 状态推导\npulseColor / dotMotionStyle / activeWorkspace"]
  end

  subgraph SharedUI["共享业务 UI（95% 零改写）"]
    Drawer["ExpandedDrawerView (580pt)\n全部卡片 / /btw / 纠偏 / 审批 / 拓扑 / 回滚"]
    Header["DrawerHeaderView\n项目 Tab / 沉淀角标 / 折叠按钮"]
  end

  subgraph Shells["极薄外壳层"]
    NotchShell["NotchRootView\n(NotchShape + 外耳 + 天际线)"]
    FloatShell["FloatingWindowShellView\n(16pt 圆角 + NSView 拖拽/双击桥接)\n+ SilentBarView (34pt 长条)"]
  end

  Pref --> AppDel
  AppDel -->|"notch"| NotchCtrl
  AppDel -->|"floatingWindow"| FloatCtrl
  NotchCtrl --> SharedInfra
  FloatCtrl --> SharedInfra
  NotchCtrl --> NotchShell
  FloatCtrl --> FloatShell
  NotchShell --> Drawer
  FloatShell --> Drawer
  Drawer --> Header
```

### 3.2 `ExpandedDrawerView` / `DrawerHeaderView` 的 4 处极窄解耦点

根据源码实查，业务层与刘海几何的耦合高度收敛，**仅需增加 4 个带默认值的极窄参数**，默认值严格等同现状，确保灵动岛模式像素级零改动：

| # | 文件与位置 | 现有硬编码 | 新增参数（默认保持灵动岛原值） | 悬浮窗条取值 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `ExpandedDrawerView.swift:99-101` | `topInset = metrics.hasNotch ? max(10, metrics.notchHeight + 2) : 12` | `topInsetOverride: CGFloat? = nil` | `6–8pt`（无物理摄像头黑带） |
| 2 | `ExpandedDrawerView.swift:293` | `.padding(.horizontal, NotchShape.expandedEarWidth + 6)`（`16pt`） | `horizontalEarInset: CGFloat = NotchShape.expandedEarWidth` | `0pt`（搭配 `10–12pt` 舒适圆角内边距，总内容宽保持 `548–556pt`，零重排） |
| 3 | `DrawerHeaderView.swift:62` | `.padding(.horizontal, NotchShape.expandedEarWidth + 16)`（`26pt`） | `horizontalEarInset: CGFloat = NotchShape.expandedEarWidth` + `onTitleBarDoubleClick: (() -> Void)? = nil` + `titleBarDragEnabled: Bool = false` | `0pt`（外加 `14–16pt` 页边距）+ 开启空白区拖拽与双击折叠 |
| 4 | `NotchRootView.swift:146-148`（及 `398/410/418/435`） | 强耦合 `NotchShape` / `HorizonRimStrokeLayer` / `dndRetractTransform` | **不改动 `NotchRootView`**，新建轻量 `FloatingWindowShellView`（可选参数 `showsNotchChrome: Bool = true` 留给未来复用） | 独立 `FloatingWindowShellView` + `SilentBarView` |

> **宽度与 `BtwSideAskStrip` 兼容性**：`BtwSideAskStrip.swift:7` 明确针对 `548pt` 卡片内容区（`580 - 2×16`）精调。悬浮窗展开态保持宽 `580pt`（或外框 `580pt` + 同等 `16pt` 左右水平内边距），即可确保 `/btw` 浮条、纠偏底栏、拓扑下钻视图**零换行、零裁切、零改写**。

### 3.3 五大 AppKit 关键坑点与工程解法

1. **拖拽、双击与子控件单击防冲突**
   - **禁止使用 `isMovableByWindowBackground = true`**：该属性会抢走 `HeaderTabScrollContainer` 横向滚动、卡片内 `NSTextView` 划选与按钮点击。
   - **正确解法**：在 `DrawerHeaderView` 空白区域与 `SilentBarView` 背景层挂载轻量 AppKit `WindowShadeDragRegionView`（`NSView` 桥接，通过 `NSViewRepresentable` 嵌入，**层级置于按钮/Tab 之下**）：
     - `mouseDown` 记录起点；若 `event.clickCount == 2`（复用系统 `NSEvent.doubleClickInterval`），触发 `onToggleShade()` 原地折叠/展开；
     - `mouseDragged` 位移超过阈值 **`> 4pt`** 时，调用 `window?.performDrag(with: event)` 交由系统 WindowServer 原生拖拽（零掉帧、跨屏丝滑、自动处理缩放系数）；
     - 内部 `HeaderTabChip`、`ClearCompletedWorkspacesButton`、`DistillCandidateBadgeButton`、`HeaderCollapseIconButton` 与展开小箭头自然拦截事件，**零误触**。

2. **展开 / 收起锚定 `maxY` 防 AppKit 左下角坐标抖动**
   - AppKit 坐标系原点在屏幕左下角，直接修改 `height` 会导致窗口顶部上下乱跳、鼠标脱离标题栏。
   - **解法**：
     - 悬浮窗控制器**关闭** `NotchPanelController.handlePanelDidMove()` 的刘海回弹 snapping 逻辑，改为通过重写 `constrainFrameRect`（或拖拽结束回调）把窗体约束在目标屏幕 `visibleFrame` 内；
     - 折叠 / 展开与内容高度自适应时，统一调用纯几何辅助函数 `computeShadedFrame(current:targetSize:visibleFrame:)`：**严格锁定 `newFrame.maxY = current.maxY`**，若展开后 `newFrame.minY < visibleFrame.minY` 则临时上移至 `visibleFrame.minY`；水平锚点在「紧凑胶囊条」模式下按窗口中线靠近屏幕哪一侧决定（左半屏锁 `minX`，右半屏锁 `maxX`，避免撞边横跳）。

3. **原生 `hasShadow = true` vs SwiftUI `shadowMargin` 权衡**

   | 维度 | 方案 1：原生 AppKit `hasShadow = true`（**推荐**） | 方案 2：SwiftUI `shadowMargin`（18pt 四周） |
   | :--- | :--- | :--- |
   | **顶边阴影裁切** | **零裁切**，系统合成器在窗外自然投射 | 必须四周全留 `18pt`（顶部不能像灵动岛那样 `0pt`），否则顶边被切平 |
   | **点击穿透复杂度** | **极简**：窗口 frame 即真实可视边界，无需 `interactiveSizeProvider` | 高：必须动态同步 `hitTest` 裁剪矩形 |
   | **质感与性能** | macOS 原生景深（活动/非活动态自动过渡），仅尺寸切换时调用 `invalidateShadow()` | 每帧多占 `(580+36)×(540+36)` 透明纹理合成 |
   | **圆角裁剪** | 配合 `contentView.wantsLayer = true` + `cornerRadius = 16` + `.continuous` 即可完美贴合 | SwiftUI 自绘裁剪 |

   **决策**：悬浮窗控制器采用 **原生 `hasShadow = true` + 精确 `frame`**，并在展开/收起转场完成后调用一次 `panel.invalidateShadow()`，同时将 `interactiveSizeProvider` 置为 `nil`。

4. **全屏应用行为、多屏 `visibleFrame` 与 `Tab` 热键边界**
   - `collectionBehavior` 选用 `[.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]`，保证跨桌面写代码时监控常驻可见且不污染 `⌘~` 窗口切换列表；
   - 全屏应用检测复用既有 `hideInFullscreen` 机制；必答审批到达时仍按 `ensureMandatoryApprovalVisibleOnTop` 临时升至顶层保证不漏单；
   - `ExpandedTabHotKeyBridge` 的 `isPointerInsideExpandedPanel` 直接以窗口真实 `panel.frame` 判断（无阴影留白误差），当悬浮窗处于展开态但鼠标停留在后台 IDE 内时，**纯 `Tab` 键绝不劫持编辑器缩进**。

5. **设置页与菜单栏入口接入（零膨胀）**
   - 在 `VigilPreferences.swift` 新增枚举与键：
     - `WindowFormFactor`：`.notch`（`灵动岛`）| `.floatingWindow`（`悬浮窗条`）；
     - `VigilPreferenceKeys.windowFormFactor = "vigil.windowFormFactor"`；
     - `VigilPreferenceKeys.floatingWindowAlwaysOnTop = "vigil.floatingWindow.alwaysOnTop"`（默认 `true`）；
     - `VigilPreferenceKeys.floatingWindowFrameByDisplay = "vigil.floatingWindow.frameByDisplay"`。
   - 在 `SettingsView.swift` 的 `IslandScreenSettingsTab` →「屏幕停靠与全屏」区块顶部，合并为一行紧凑分段器：**`显示形态：灵动岛 | 悬浮窗条`**（并将「屏幕停靠与全屏」区块标题微调为「屏幕停靠与形态」）。
   - **诚实渐进式披露**：选中 `悬浮窗条` 时，**自动隐藏**刘海专属配置（`ScreenPlacementMode` 跟随鼠标/固定内建刘海屏、`menuBarIconAvoidance`、`hoverToExpandEnabled` 与悬停延迟预设），原地展示悬浮窗条专属项（`始终置顶` 开关、`重置窗口位置` 按钮），并让 `IslandScreenSchematicBanner` 切换为对应形态缩略示意图。
   - **菜单栏右键快捷切换**：在状态栏菜单中增加「形态：灵动岛 / 悬浮窗条」（与设置页实时双向同步）以及「展开 / 收起静默长条」快捷项，不重启 App 即时热切换。

> **并行开发隔离说明**：本 PRD 不依赖 `advancedDisplaySummary` 中示波器开关（`showInlinePulseMonitor`），实现时与并行的示波器清理任务完全正交、无文件冲突。

---

## 四、分期实施路线与验收标准

### Phase 1（核心双形态 MVP）

1. **偏好与状态**：`VigilPreferences.swift` 新增 `WindowFormFactor` 及持久化键；`PulseStore` 暴露 `windowFormFactor`、`isFloatingWindowShaded`、`floatingWindowAlwaysOnTop`。
2. **极窄参数解耦**：`ExpandedDrawerView` 与 `DrawerHeaderView` 增加第 3.2 节的 3 个带默认值可选参数（默认行为 100% 保持灵动岛原样）。
3. **新独立视图与控制器**：
   - `WindowShadeDragRegionView`（AppKit `NSView` 桥接：位移 `> 4pt` 拖拽、`clickCount == 2` 折叠/展开）；
   - `SilentBarView`（高度 `34pt`，复用 `CollapsedPillView` 状态推导与 `completionPeek` 内联显示）；
   - `FloatingWindowShellView`（`16pt` 连续圆角包裹 `ExpandedDrawerView` / `SilentBarView`）；
   - `FloatingWindowPanelController`（原生 `hasShadow = true`、`.floating` 层级、`maxY` 锚定几何、`visibleFrame` 安全夹紧、按显示器指纹持久化位置、审批自动展开与恢复、复用 `KeyablePanel` / `syncKeyWindowEligibility` / `ExpandedTabHotKeyBridge`）。
4. **入口与热切换**：`AppDelegate` 监听 `windowFormFactor` 切换控制器（销毁旧面板前优雅释放热键与全局监听）；接入 `SettingsView`（「屏幕停靠与形态」+ 形态缩略图）与菜单栏右键菜单。
5. **单元测试与构建验证**：覆盖纯几何锚定、屏外安全夹紧、显示器指纹序列化与 `WindowFormFactor` 默认值回归。

### Phase 2（体验打磨）

1. **边缘轻磁吸**：拖拽松手时距屏幕 `visibleFrame` 上/下/左/右 `12–16pt` 自动柔顺贴边，并保留视觉反馈。
2. **按显示器智能切换**：增加「外接无刘海屏自动切为悬浮窗条，回到 MacBook 内建刘海屏自动切回灵动岛」模式（`NSScreen.safeAreaInsets.top > 0` 判定）。
3. **可选全局快捷键**：支持自定义全局唤起/折叠快捷键（如 `⌥⇧V`），方便全键盘流快速瞄一眼状态后立即收起。

### 验收与回归标准

| 检查项 | 验收断言 |
| :--- | :--- |
| **灵动岛零回归** | 切回「灵动岛」形态后，物理刘海避让、悬停展开、外耳阴影穿透、贴边防抖、菜单栏图标避让与改动前 100% 一致 |
| **双击与拖拽无冲突** | 顶栏单击/切换 Tab、横向滚动、点「清已结束」、卡片内划选文本均正常；空白区拖动 `> 4pt` 顺畅移窗；双击原地收起/展开且 `maxY` 像素不抖动 |
| **零焦点抢占** | 悬浮窗展开/收起/拖拽时 IDE 保持键盘焦点；点击 `/btw` 或纠偏输入框可正常中文输入并按 `Esc` 归还焦点；鼠标在 IDE 时纯 `Tab` 键绝不误切项目 Tab |
| **多屏与贴底安全** | 在贴近屏幕底边时双击展开或触发审批自动展开，窗口自动上推完整落在 `visibleFrame` 内；拔掉外接屏或改分辨率后自动夹回主屏可见区域 |
| **静默态信息清晰** | 静默长条完整显示状态呼吸点、活跃项目名、实时脉搏/完成提示；无外挂向下跳动 shelf；点击外部 IDE 绝不自动收起（按决策 #5） |
| **工程门禁** | `swift test` 与 `mcak dev --no-restart` 全绿通过 |

---

## 五、已确认的 5 项产品决策（定稿）

1. **静默长条的宽度与质感 → 已确认：方案 A（紧凑胶囊条）**
   - 静默态采用 **`352pt × 34pt` 紧凑胶囊条**（连续圆角 `17pt`），展开时保持顶边 `maxY` 锚定平滑扩宽至 `580pt`，并按窗口水平中线所在左右半屏自动锁定左缘或右缘，绝不撞边横跳。
2. **长条展开的手势 → 已确认：做成设置项（双击 / 单击可配）**
   - 新增配置 `FloatingBarExpandGesture`：**`双击展开`（默认推荐，拖拽零误触）| `单击展开`（位移 `> 4pt` 判为拖拽）**；
   - 无论选择哪种手势，静默长条右侧始终常驻 `▾` 1 键展开按钮，展开态顶栏空白处双击或点 `▲` 收起。
3. **窗口层级（置顶策略） → 已确认：方案 A（默认始终置顶 + 设置页开关）**
   - 默认 **始终置顶（`.floating`，不遮挡系统菜单栏）**，设置页提供 `始终置顶` 开关可切为普通层级；必答审批到达时仍自动升至顶层确保不漏单。
4. **形态切换方式 → 已确认：方案 A（v1 设置页 + 菜单栏一键热切换）**
   - v1 在设置页「屏幕停靠与形态」及菜单栏面板提供 **`灵动岛 | 悬浮窗条`** 一键实时热切换（不重启 App）；Phase 2 再扩展外接无刘海屏自动切换。
5. **点击外部应用是否自动收起 → 已确认：做成设置项（默认常驻不收起）**
   - 新增开关 `floatingWindowAutoShadeOnClickOutside`：**默认关闭（永不因点击外部自动收起，适合常驻余光监控）**；开启后点击外部应用自动卷收为静默长条（若存在待处理审批、`/btw` 或纠偏输入中，或正在阅读旁路气泡，则受保护不收起）。
6. **边缘轻磁吸（随 Phase 1 纯几何引擎同步落地）**
   - 拖拽结束时若距屏幕 `visibleFrame` 四边 `≤ 16pt`，自动柔顺磁吸贴边，并按显示器指纹持久化 `(x, topY, isShaded)`。
