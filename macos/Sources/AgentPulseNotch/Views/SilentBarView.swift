import SwiftUI

// ============================================================================
// SilentBarView — 自由浮窗模式折叠态静默长条（184 × 34pt OLED 胶囊）
//
// 职责：
//   - 与 CollapsedPillView 共享 CollapsedStatusSnapshot，保持状态灯/动效语义零漂移
//   - 左侧展示对应 Agent 的光学眼眸（OpticalEyesView）+ 状态灯 + 项目名
//   - 右侧仅保留极简分数进度（如 1/3）或高优先级状态徽标，不展示冗长动作文案
//   - 整个空白区承载 WindowShadeDragRegionView（拖动 > 2.5pt 移窗，双击或单击展开）
//   - 侧壁磁条（SideDockedMagneticStripView）严禁渲染 OpticalEyesView
//   - 零 height 变更、零外溢横幅、严禁使用被禁用的模糊与合成修饰符
// ============================================================================

struct SilentBarTickerItem: Identifiable, Equatable {
    let id: String
    let workspaceId: String?
    let badgeLabel: String
    let detailText: String
    let agentType: String
    let emotion: OpticalEyeEmotion
    let dotColor: Color
    let dotMotionStyle: BreathingDot.MotionStyle
    let isAlerting: Bool
    let isWaitingUser: Bool
    let priority: Int
}

enum SilentBarTickerBuilder {
    static let rotationInterval: Duration = .seconds(5.5)

    private static let priorityConflict = 500
    private static let priorityRedAlert = 400
    private static let priorityWaitingUser = 300
    private static let priorityAmberWatch = 200
    private static let priorityBusy = 100

    static func clampedIndex(_ index: Int, count: Int) -> Int {
        guard count > 0 else { return 0 }
        return min(max(0, index), count - 1)
    }

    static func nextIndex(after index: Int, count: Int) -> Int {
        guard count > 0 else { return 0 }
        return (clampedIndex(index, count: count) + 1) % count
    }

    static func shouldRotate(
        dockedEdge: FloatingDockEdge,
        itemCount: Int,
        showsApprovalPill: Bool,
        hasCompletionPeek: Bool,
        isHovered: Bool,
        reduceMotion: Bool,
        isDndRetracted: Bool,
        isPanelVisible: Bool,
        isTransitioning: Bool
    ) -> Bool {
        !dockedEdge.isSideEdge
            && itemCount >= 2
            && !showsApprovalPill
            && !hasCompletionPeek
            && !isHovered
            && !reduceMotion
            && !isDndRetracted
            && isPanelVisible
            && !isTransitioning
    }

    @MainActor
    static func items(for store: PulseStore) -> [SilentBarTickerItem] {
        guard store.isConnected else { return [] }

        // 严格遵守 SSOT：只要 store.workspaces 非空，仅从 store.displayWorkspaces 推导，绝不回落 raw sessions。
        if !store.workspaces.isEmpty {
            let activeWorkspaces = store.displayWorkspaces.filter { ws in
                ws.isBusy
                    || ws.waves.contains(where: \.isRunning)
                    || ws.hasWaitingUser
                    || ws.hasActiveFileConflict
            }
            guard !activeWorkspaces.isEmpty else { return [] }

            let rawItems: [SilentBarTickerItem]
            if activeWorkspaces.count >= 2 {
                rawItems = activeWorkspaces.map(workspaceItem(for:))
            } else {
                rawItems = singleWorkspaceItems(for: activeWorkspaces[0])
            }
            return sortItems(rawItems)
        }

        // Case C：旧版 daemon（store.workspaces 为空）才回落 store.sessions 筛选活跃会话。
        let activeSessions = store.sessions.filter { session in
            session.liveState.isBusy
                || session.liveState == .waitingUser
                || session.liveState == .stalled
                || (session.isActive && session.projection.health == .alert)
        }
        guard !activeSessions.isEmpty else { return [] }
        return sortItems(activeSessions.map(sessionItem(for:)))
    }

    private static func sortItems(_ items: [SilentBarTickerItem]) -> [SilentBarTickerItem] {
        items.sorted { lhs, rhs in
            if lhs.priority != rhs.priority {
                return lhs.priority > rhs.priority
            }
            return lhs.id < rhs.id
        }
    }

    private static func nonEmptyTrimmed(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func workspaceBadge(for ws: WorkspaceSummary) -> String {
        nonEmptyTrimmed(ws.projectName)
            ?? nonEmptyTrimmed(ws.externalTaskRequirement?.identifier)
            ?? "项目"
    }

    private static func statusAppearance(
        hasFileConflict: Bool,
        isAlerting: Bool,
        isWaitingUser: Bool,
        isWatching: Bool,
        isBusy: Bool
    ) -> (color: Color, motionStyle: BreathingDot.MotionStyle, priority: Int) {
        let dotMotionStyle = CollapsedPillView.resolvedDotMotionStyle(
            isConnected: true,
            isAlerting: isAlerting,
            isWaitingUser: isWaitingUser,
            isWatching: isWatching,
            isBusy: isBusy,
            hasActiveFileConflict: hasFileConflict
        )
        if hasFileConflict || isAlerting {
            return (PulsePalette.coral, dotMotionStyle, hasFileConflict ? priorityConflict : priorityRedAlert)
        }
        if isWaitingUser {
            return (PulsePalette.amber, dotMotionStyle, priorityWaitingUser)
        }
        if isWatching {
            return (PulsePalette.warn, dotMotionStyle, priorityAmberWatch)
        }
        return (PulsePalette.emerald, dotMotionStyle, priorityBusy)
    }

    private static func fallbackStatusText(
        hasFileConflict: Bool,
        isAlerting: Bool,
        isWaitingUser: Bool,
        isRunning: Bool
    ) -> String {
        if hasFileConflict { return "存在文件冲突" }
        if isAlerting { return "存在异常告警" }
        if isWaitingUser { return "等待确认" }
        return isRunning ? "执行中" : "运行中"
    }

    private static func eyeEmotion(
        isAlerting: Bool,
        isWaitingUser: Bool,
        isBusy: Bool
    ) -> OpticalEyeEmotion {
        if isAlerting { return .alert }
        if isWaitingUser { return .waiting }
        if isBusy { return .working }
        return .idle
    }

    private static func waveDetailText(
        for wave: WorkWave,
        hasFileConflict: Bool,
        isAlerting: Bool,
        isWaitingUser: Bool
    ) -> String {
        readableWaveText(wave.currentStepLabel ?? "")
            ?? readableWaveText(wave.liveProgressNote ?? "")
            ?? wave.liveWorkerNarrative.flatMap { readableWaveText($0) }
            ?? readableWaveText(wave.summary)
            ?? fallbackStatusText(
                hasFileConflict: hasFileConflict,
                isAlerting: isAlerting,
                isWaitingUser: isWaitingUser,
                isRunning: wave.isRunning
            )
    }

    private static func workspaceItem(for ws: WorkspaceSummary) -> SilentBarTickerItem {
        let runningWaves = ws.waves.filter(\.isRunning)
        let primaryWave = runningWaves.first ?? ws.waves.first
        let hasFileConflict = ws.hasActiveFileConflict
        let isAlerting = hasFileConflict || ws.hasVisibleRedAlert
        let isWaitingUser = !isAlerting && ws.hasWaitingUser
        let isWatching = !isAlerting && !isWaitingUser && ws.hasVisibleAmberAlert
        let isBusy = ws.isBusy || !runningWaves.isEmpty
        let appearance = statusAppearance(
            hasFileConflict: hasFileConflict,
            isAlerting: isAlerting,
            isWaitingUser: isWaitingUser,
            isWatching: isWatching,
            isBusy: isBusy
        )

        var detail: String
        if let primaryWave {
            detail = waveDetailText(
                for: primaryWave,
                hasFileConflict: hasFileConflict,
                isAlerting: isAlerting,
                isWaitingUser: isWaitingUser
            )
        } else {
            detail = readableWaveText(ws.headline)
                ?? fallbackStatusText(
                    hasFileConflict: hasFileConflict,
                    isAlerting: isAlerting,
                    isWaitingUser: isWaitingUser,
                    isRunning: isBusy
                )
        }

        let concurrentCount = max(runningWaves.count, ws.liveWorkerCount)
        if concurrentCount >= 2 {
            let suffix = "\(concurrentCount) 任务"
            if !detail.contains(suffix) {
                detail = "\(detail) · \(suffix)"
            }
        }

        let agentType = nonEmptyTrimmed(primaryWave?.orchestratorAgentType)
            ?? nonEmptyTrimmed(primaryWave?.agentTypes.first)
            ?? nonEmptyTrimmed(ws.agentTypes.first)
            ?? ""

        return SilentBarTickerItem(
            id: "ws:\(ws.id)",
            workspaceId: ws.id,
            badgeLabel: workspaceBadge(for: ws),
            detailText: detail,
            agentType: agentType,
            emotion: eyeEmotion(isAlerting: isAlerting, isWaitingUser: isWaitingUser, isBusy: isBusy),
            dotColor: appearance.color,
            dotMotionStyle: appearance.motionStyle,
            isAlerting: isAlerting,
            isWaitingUser: isWaitingUser,
            priority: appearance.priority
        )
    }

    private static func singleWorkspaceItems(for ws: WorkspaceSummary) -> [SilentBarTickerItem] {
        let wsBadge = workspaceBadge(for: ws)
        let runningWaves = ws.waves.filter(\.isRunning)

        if runningWaves.count >= 2 {
            return runningWaves.map { wave in
                let hasFileConflict = !(wave.fileConflicts ?? []).isEmpty || ws.hasActiveFileConflict
                let isAlerting = hasFileConflict || wave.hasVisibleRedAlert(workspaceHasConflicts: ws.hasActiveFileConflict)
                let isWaitingUser = !isAlerting && wave.hasWaitingUser
                let isWatching = !isAlerting && !isWaitingUser && wave.hasVisibleAmberAlert
                let appearance = statusAppearance(
                    hasFileConflict: hasFileConflict,
                    isAlerting: isAlerting,
                    isWaitingUser: isWaitingUser,
                    isWatching: isWatching,
                    isBusy: true
                )
                let badge = nonEmptyTrimmed(wave.externalTask?.identifier) ?? wsBadge
                let action = waveDetailText(
                    for: wave,
                    hasFileConflict: hasFileConflict,
                    isAlerting: isAlerting,
                    isWaitingUser: isWaitingUser
                )
                let agentType = nonEmptyTrimmed(wave.orchestratorAgentType)
                    ?? nonEmptyTrimmed(wave.agentTypes.first)
                    ?? nonEmptyTrimmed(ws.agentTypes.first)
                    ?? ""
                let agentShort = nonEmptyTrimmed(wave.orchestratorAgentType ?? wave.agentTypes.first)
                    .map { AgentBrand.displayName(for: $0) }
                let detail = agentShort.map { "\($0) · \(action)" } ?? action

                return SilentBarTickerItem(
                    id: "wave:\(ws.id):\(wave.id)",
                    workspaceId: ws.id,
                    badgeLabel: badge,
                    detailText: detail,
                    agentType: agentType,
                    emotion: eyeEmotion(isAlerting: isAlerting, isWaitingUser: isWaitingUser, isBusy: true),
                    dotColor: appearance.color,
                    dotMotionStyle: appearance.motionStyle,
                    isAlerting: isAlerting,
                    isWaitingUser: isWaitingUser,
                    priority: appearance.priority
                )
            }
        }

        if let onlyWave = runningWaves.first {
            let runningWorkers = onlyWave.workers.filter(\.isRunning)
            if runningWorkers.count >= 2 {
                return runningWorkers.map { worker in
                    let hasFileConflict = ws.hasActiveFileConflict || !(onlyWave.fileConflicts ?? []).isEmpty
                    let isAlerting = hasFileConflict || worker.health == .alert || worker.isHardStalled
                    let isWaitingUser = !isAlerting && worker.liveState == .waitingUser
                    let isWatching = !isAlerting && !isWaitingUser && worker.health == .watch
                    let isBusy = worker.isRunning && worker.liveState != .waitingUser
                    let appearance = statusAppearance(
                        hasFileConflict: hasFileConflict,
                        isAlerting: isAlerting,
                        isWaitingUser: isWaitingUser,
                        isWatching: isWatching,
                        isBusy: isBusy
                    )
                    let roleOrAgent = nonEmptyTrimmed(worker.roleTitle)
                        ?? AgentBrand.displayName(for: worker.agentType)
                    let step = nonEmptyTrimmed(worker.stageTitle).flatMap { readableWaveText($0) }
                        ?? worker.statusLabel

                    return SilentBarTickerItem(
                        id: "worker:\(ws.id):\(onlyWave.id):\(worker.sessionId)",
                        workspaceId: ws.id,
                        badgeLabel: wsBadge,
                        detailText: "\(roleOrAgent) · \(step)",
                        agentType: worker.agentType,
                        emotion: eyeEmotion(isAlerting: isAlerting, isWaitingUser: isWaitingUser, isBusy: isBusy),
                        dotColor: appearance.color,
                        dotMotionStyle: appearance.motionStyle,
                        isAlerting: isAlerting,
                        isWaitingUser: isWaitingUser,
                        priority: appearance.priority
                    )
                }
            }
        }

        return [workspaceItem(for: ws)]
    }

    private static func sessionItem(for session: LiveSessionSnapshot) -> SilentBarTickerItem {
        let isAlerting = session.projection.health == .alert || session.liveState == .stalled
        let isWaitingUser = !isAlerting && session.liveState == .waitingUser
        let isWatching = !isAlerting && !isWaitingUser && session.projection.health == .watch
        let isBusy = session.liveState.isBusy
        let appearance = statusAppearance(
            hasFileConflict: false,
            isAlerting: isAlerting,
            isWaitingUser: isWaitingUser,
            isWatching: isWatching,
            isBusy: isBusy
        )
        let badge = nonEmptyTrimmed(session.projectName)
            ?? AgentBrand.displayName(for: session.agentType)
        let detail = nonEmptyTrimmed(session.activeTool?.toolSummary).flatMap { readableWaveText($0) }
            ?? nonEmptyTrimmed(session.activeTool?.detail).flatMap { readableWaveText($0) }
            ?? nonEmptyTrimmed(session.activeTool?.toolName)
            ?? nonEmptyTrimmed(session.waitingPrompt).flatMap { readableWaveText($0) }
            ?? nonEmptyTrimmed(session.headline).flatMap { readableWaveText($0) }
            ?? session.liveState.label

        return SilentBarTickerItem(
            id: "session:\(session.sessionId)",
            workspaceId: nil,
            badgeLabel: badge,
            detailText: detail,
            agentType: session.agentType,
            emotion: eyeEmotion(isAlerting: isAlerting, isWaitingUser: isWaitingUser, isBusy: isBusy),
            dotColor: appearance.color,
            dotMotionStyle: appearance.motionStyle,
            isAlerting: isAlerting,
            isWaitingUser: isWaitingUser,
            priority: appearance.priority
        )
    }
}

struct SilentBarView: View {
    let store: PulseStore
    let onExpand: () -> Void
    var dockedEdge: FloatingDockEdge = .none
    var onPressStarted: (() -> Void)? = nil
    var onDragStarted: (() -> Void)? = nil
    var onDragMoved: ((NSPoint, NSPoint, CGSize) -> NSPoint?)? = nil
    let onDragEnded: () -> Void
    var drawsChrome: Bool = true
    var isActiveSurface: Bool = true
    var isDragging: Bool = false
    var onExpandWithWorkspace: ((String?) -> Void)? = nil

    static func resolvedSingleTaskFraction(for workspace: WorkspaceSummary?) -> String? {
        guard let wave = workspace?.waves.first(where: \.isRunning) ?? workspace?.waves.first else {
            return nil
        }
        if let audit = wave.checklistAudit, !audit.items.isEmpty {
            let total = audit.highWaterTotal > 0 ? audit.highWaterTotal : audit.items.count
            let done = max(0, min(total, audit.resolvedCount))
            return total > 0 ? "\(done)/\(total)" : nil
        }
        if let planSteps = wave.planSteps, !planSteps.isEmpty {
            let done = planSteps.filter(\.isDone).count
            return "\(done)/\(planSteps.count)"
        }
        return nil
    }

    @MainActor
    static func resolvedAgentType(for store: PulseStore, status: CollapsedStatusSnapshot) -> String {
        if let ws = status.activeWorkspace {
            let wave = ws.waves.first(where: \.isRunning) ?? ws.waves.first
            if let type = wave?.orchestratorAgentType?.trimmingCharacters(in: .whitespacesAndNewlines), !type.isEmpty {
                return type
            }
            if let type = wave?.agentTypes.first?.trimmingCharacters(in: .whitespacesAndNewlines), !type.isEmpty {
                return type
            }
            if let type = ws.agentTypes.first?.trimmingCharacters(in: .whitespacesAndNewlines), !type.isEmpty {
                return type
            }
        }
        if let type = store.selectedSession?.agentType.trimmingCharacters(in: .whitespacesAndNewlines), !type.isEmpty {
            return type
        }
        if let type = store.sessions.first?.agentType.trimmingCharacters(in: .whitespacesAndNewlines), !type.isEmpty {
            return type
        }
        return ""
    }

    static func resolvedEyeEmotion(
        showsApprovalPill: Bool,
        status: CollapsedStatusSnapshot,
        isHovered: Bool
    ) -> OpticalEyeEmotion {
        if showsApprovalPill || status.isWaitingUser { return .waiting }
        if status.isAlerting { return .alert }
        if status.isBusy { return .working }
        if status.isWatching { return .waiting }
        if isHovered { return .happy }
        return .idle
    }

    private struct TickerTaskKey: Equatable {
        let shouldRotate: Bool
        let itemCount: Int
    }

    private static let tickerTransition: AnyTransition = .asymmetric(
        insertion: .offset(y: 11).combined(with: .opacity),
        removal: .offset(y: -11).combined(with: .opacity)
    )

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false
    @State private var tickerIndex = 0

    private var status: CollapsedStatusSnapshot {
        CollapsedStatusSnapshot.resolve(for: store)
    }

    private var hasAlivePendingApproval: Bool {
        store.pendingInteractions.contains { !$0.isExpired() }
    }

    private var showsApprovalPill: Bool {
        hasAlivePendingApproval && !store.autoExpandOnApproval
    }

    private var activeCompletionPeek: PulseStore.CompletionPeekState? {
        guard store.completionPeekEnabled else { return nil }
        return store.completionPeek
    }

    private var tickerItems: [SilentBarTickerItem] {
        SilentBarTickerBuilder.items(for: store)
    }

    private var tickerItemIDs: [String] {
        tickerItems.map(\.id)
    }

    private var showMultiAgentTicker: Bool {
        !dockedEdge.isSideEdge
            && tickerItems.count >= 2
            && !showsApprovalPill
            && activeCompletionPeek == nil
    }

    private var safeTickerIndex: Int {
        SilentBarTickerBuilder.clampedIndex(tickerIndex, count: tickerItems.count)
    }

    private var currentTickerItem: SilentBarTickerItem? {
        let items = tickerItems
        guard !items.isEmpty else { return nil }
        return items[SilentBarTickerBuilder.clampedIndex(tickerIndex, count: items.count)]
    }

    private var tickerTaskKey: TickerTaskKey {
        TickerTaskKey(
            shouldRotate: SilentBarTickerBuilder.shouldRotate(
                dockedEdge: dockedEdge,
                itemCount: tickerItems.count,
                showsApprovalPill: showsApprovalPill,
                hasCompletionPeek: activeCompletionPeek != nil,
                isHovered: isHovered,
                reduceMotion: reduceMotion,
                isDndRetracted: store.visualDndRetracted,
                isPanelVisible: isActiveSurface,
                isTransitioning: isDragging
            ),
            itemCount: tickerItems.count
        )
    }

    private func handlePrimaryExpand() {
        if showMultiAgentTicker,
           let currentItem = currentTickerItem,
           let onExpandWithWorkspace {
            onExpandWithWorkspace(currentItem.workspaceId)
        } else {
            onExpand()
        }
    }

    private var barShape: UnevenRoundedRectangle {
        UnevenRoundedRectangle(
            cornerRadii: FloatingWindowShellView.cornerRadii(
                isShaded: true,
                dockedEdge: dockedEdge,
                isSideStripCollapsed: false
            ),
            style: .continuous
        )
    }

    private var borderColor: Color {
        if showsApprovalPill {
            return PulsePalette.amber.opacity(0.45)
        }
        if status.isAlerting {
            return PulsePalette.coral.opacity(0.38)
        }
        if isHovered {
            return Color(agentPulseHex: 0xE2EAF8).opacity(0.14)
        }
        return PulsePalette.silkShellBorder
    }

    private var expandHelpText: String {
        switch store.floatingBarExpandGesture {
        case .singleClick:
            return "展开浮窗（单击长条亦可展开）"
        case .doubleClick:
            return "展开浮窗（双击长条亦可展开）"
        case .hover:
            return "展开浮窗（鼠标悬停长条自动展开）"
        }
    }

    private var hidesLeftLabelForWideBadge: Bool {
        showsApprovalPill || !store.isConnected || status.isWaitingUser
    }

    private var rightBadgeSummaryText: String? {
        if showsApprovalPill {
            return "待审批"
        }
        if !store.isConnected {
            return "未连接"
        }
        if status.hasActiveFileConflict || status.isAlerting {
            return "告警"
        }
        if status.isWaitingUser {
            return "待确认"
        }
        if let fraction = Self.resolvedSingleTaskFraction(for: status.activeWorkspace) {
            return fraction
        }
        if let peek = activeCompletionPeek {
            return peek.tone == .success ? "已完成" : (peek.tone == .warn ? "有提醒" : "失败")
        }
        return nil
    }

    private var barTooltipText: String {
        if showMultiAgentTicker, let item = currentTickerItem {
            let detail = item.detailText.trimmingCharacters(in: .whitespacesAndNewlines)
            if !detail.isEmpty && detail != item.badgeLabel {
                return "\(item.badgeLabel) · \(detail)"
            }
            return item.badgeLabel
        }
        if let summary = rightBadgeSummaryText {
            return "\(resolvedProjectName) · \(summary)"
        }
        return resolvedProjectName
    }

    private var resolvedProjectName: String {
        if let wsName = status.activeWorkspace?.projectName.trimmingCharacters(in: .whitespacesAndNewlines),
           !wsName.isEmpty {
            return wsName
        }
        if let sessionName = store.selectedSession?.projectName.trimmingCharacters(in: .whitespacesAndNewlines),
           !sessionName.isEmpty {
            return sessionName
        }
        return "Vigil"
    }

    private var resolvedAgentType: String {
        Self.resolvedAgentType(for: store, status: status)
    }

    private var resolvedEyeEmotion: OpticalEyeEmotion {
        Self.resolvedEyeEmotion(
            showsApprovalPill: showsApprovalPill,
            status: status,
            isHovered: isHovered
        )
    }

    var body: some View {
        HStack(spacing: 6) {
            if showMultiAgentTicker, let item = currentTickerItem {
                ZStack(alignment: .leading) {
                    tickerRow(for: item)
                        .id(item.id)
                        .transition(Self.tickerTransition)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .clipped()
                .allowsHitTesting(false)

                Text("\(safeTickerIndex + 1)/\(tickerItems.count)")
                    .font(NotchTypography.microBadgeMonoStrong)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.secondaryText)
                    .fixedSize()
                    .allowsHitTesting(false)
            } else {
                leftStatusCluster
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .allowsHitTesting(false)

                rightStatusSlot
                    .fixedSize()
            }

            rightControlCluster
        }
        .padding(.leading, 10)
        .padding(.trailing, 6)
        .frame(
            idealWidth: FloatingWindowGeometry.silentBarWidth,
            maxWidth: .infinity,
            minHeight: FloatingWindowGeometry.silentBarHeight,
            maxHeight: FloatingWindowGeometry.silentBarHeight,
            alignment: .center
        )
        .background {
            ZStack {
                if drawsChrome {
                    barShape.fill(PulsePalette.island)
                }
                WindowShadeDragRegionView(
                    triggerOnSingleClick: store.floatingBarExpandGesture == .singleClick,
                    triggerGesture: store.floatingBarExpandGesture,
                    onTrigger: handlePrimaryExpand,
                    onPressStarted: onPressStarted,
                    onDragStarted: onDragStarted,
                    onDragMoved: onDragMoved,
                    onDragEnded: onDragEnded
                )
                .help(barTooltipText)
            }
        }
        .overlay {
            if dockedEdge == .top || dockedEdge == .bottom {
                VStack(spacing: 0) {
                    if dockedEdge == .bottom {
                        Spacer(minLength: 0)
                    }
                    Capsule(style: .continuous)
                        .fill(Color(agentPulseHex: 0xE2EAF8).opacity(isHovered ? 0.36 : 0.16))
                        .frame(width: 28, height: 1.5)
                        .padding(.top, dockedEdge == .top ? 2 : 0)
                        .padding(.bottom, dockedEdge == .bottom ? 2 : 0)
                    if dockedEdge == .top {
                        Spacer(minLength: 0)
                    }
                }
                .allowsHitTesting(false)
            }
        }
        .overlay {
            if drawsChrome {
                barShape
                    .strokeBorder(borderColor, lineWidth: 1)
                    .allowsHitTesting(false)
            }
        }
        .onHover { hovering in
            isHovered = hovering
        }
        .onChange(of: tickerItemIDs) { _, newIDs in
            let clamped = SilentBarTickerBuilder.clampedIndex(tickerIndex, count: newIDs.count)
            if clamped != tickerIndex {
                tickerIndex = clamped
            }
        }
        .task(id: tickerTaskKey) {
            guard tickerTaskKey.shouldRotate else { return }
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: SilentBarTickerBuilder.rotationInterval)
                } catch {
                    return
                }
                guard !Task.isCancelled else { return }
                let count = tickerItems.count
                guard count >= 2 else { return }
                withAnimation(.easeInOut(duration: 0.38)) {
                    tickerIndex = SilentBarTickerBuilder.nextIndex(after: tickerIndex, count: count)
                }
            }
        }
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
    }

    // MARK: - Multi-Agent Ticker

    private func tickerRow(for item: SilentBarTickerItem) -> some View {
        HStack(spacing: 7) {
            OpticalEyesView(
                specimen: OpticalEyeSpecimen.resolve(
                    agentType: item.agentType,
                    fallback: store.opticalEyeFallbackArchetype
                ),
                emotion: item.emotion,
                width: 36,
                height: 23,
                isVisible: isActiveSurface && !isDragging,
                gazeEnabled: false
            )
            .frame(width: 36, height: 23)

            Text(item.badgeLabel)
                .font(NotchTypography.rowPrimaryStrong)
                .foregroundStyle(PulsePalette.primaryText)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - Left

    private var leftStatusCluster: some View {
        HStack(spacing: 7) {
            OpticalEyesView(
                specimen: OpticalEyeSpecimen.resolve(
                    agentType: resolvedAgentType,
                    fallback: store.opticalEyeFallbackArchetype
                ),
                emotion: resolvedEyeEmotion,
                width: 36,
                height: 23,
                isVisible: isActiveSurface && !isDragging,
                gazeEnabled: false
            )
            .frame(width: 36, height: 23)

            if !hidesLeftLabelForWideBadge {
                Text(resolvedProjectName)
                    .font(NotchTypography.rowPrimaryStrong)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - Right Status Slot

    @ViewBuilder
    private var rightStatusSlot: some View {
        if showsApprovalPill {
            Button(action: onExpand) {
                HStack(spacing: 4) {
                    Circle()
                        .fill(PulsePalette.amber)
                        .frame(width: 5, height: 5)
                    Text("待审批")
                        .font(NotchTypography.rowSecondaryStrong)
                        .lineLimit(1)
                }
                .foregroundStyle(PulsePalette.amber)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(
                    Capsule(style: .continuous)
                        .fill(PulsePalette.amber.opacity(0.14))
                )
                .overlay(
                    Capsule(style: .continuous)
                        .stroke(PulsePalette.amber.opacity(0.36), lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .help("有待处理的审批请求，点击展开浮窗")
        } else if !store.isConnected {
            Text("未连接")
                .font(NotchTypography.rowSecondary)
                .foregroundStyle(PulsePalette.tertiaryText)
                .lineLimit(1)
                .allowsHitTesting(false)
        } else if status.hasActiveFileConflict || status.isAlerting {
            Text("告警")
                .font(NotchTypography.rowSecondaryStrong)
                .foregroundStyle(PulsePalette.coral)
                .lineLimit(1)
                .allowsHitTesting(false)
        } else if status.isWaitingUser {
            Text("待确认")
                .font(NotchTypography.rowSecondaryStrong)
                .foregroundStyle(PulsePalette.amber)
                .lineLimit(1)
                .allowsHitTesting(false)
        } else if let fraction = Self.resolvedSingleTaskFraction(for: status.activeWorkspace) {
            Text(fraction)
                .font(NotchTypography.microBadgeMonoStrong)
                .monospacedDigit()
                .foregroundStyle(PulsePalette.secondaryText)
                .lineLimit(1)
                .allowsHitTesting(false)
        } else if let peek = activeCompletionPeek {
            Text(peek.tone == .success ? "已完成" : (peek.tone == .warn ? "有提醒" : "失败"))
                .font(NotchTypography.rowSecondaryStrong)
                .foregroundStyle(inlinePeekColor(for: peek.tone))
                .lineLimit(1)
                .allowsHitTesting(false)
        }
    }

    private func inlinePeekColor(for tone: PulseStore.CompletionPeekTone) -> Color {
        switch tone {
        case .success:
            return PulsePalette.emerald
        case .warn:
            return PulsePalette.warn
        case .failed:
            return PulsePalette.coral
        }
    }

    // MARK: - Right

    private var rightControlCluster: some View {
        SilentBarExpandButton(helpText: expandHelpText, action: handlePrimaryExpand)
            .fixedSize(horizontal: true, vertical: false)
    }
}

private struct SilentBarExpandButton: View {
    let helpText: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: "chevron.down")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(isHovered ? PulsePalette.primaryText : PulsePalette.metaText)
                .frame(width: 22, height: 22)
                .background(
                    Circle()
                        .fill(isHovered ? Color.white.opacity(0.08) : Color.clear)
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
        .help(helpText)
        .accessibilityLabel(helpText)
    }
}

// ============================================================================
// SideDockedMagneticStripView — 12 × 88pt 左/右侧壁半收极细磁条
//
// 硬性约束：严禁在 SideDockedMagneticStripView 侧壁磁条中展示眼眸组件
// （OpticalEyesView 仅允许出现在横向静默长条 SilentBarView 与展开态）。
//   - 纯黑 OLED 背景 + 贴壁侧无边框 / 外弧侧极细语义边框
//   - 中央 3 × 28pt 垂直光学状态柱（运行/待确认/告警平滑呼吸；空闲静态 0.28）
//   - 多并发（workerCount > 1）时在状态柱上下极克制地点缀最多 2 颗 2pt 光点
//   - 背景承载 WindowShadeDragRegionView，支持直接拖离侧壁或点击滑出
// ============================================================================

struct SideDockedMagneticStripView: View {
    let store: PulseStore
    let dockedEdge: FloatingDockEdge
    let onExpand: () -> Void
    var onSlideOut: (() -> Void)? = nil
    var onPressStarted: (() -> Void)? = nil
    var onDragStarted: (() -> Void)? = nil
    var onDragMoved: ((NSPoint, NSPoint, CGSize) -> NSPoint?)? = nil
    let onDragEnded: () -> Void
    var drawsChrome: Bool = true

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false
    @State private var isBreathingHigh = false

    private var status: CollapsedStatusSnapshot {
        CollapsedStatusSnapshot.resolve(for: store)
    }

    private var hasAlivePendingApproval: Bool {
        store.pendingInteractions.contains { !$0.isExpired() }
    }

    private var showsApprovalAccent: Bool {
        hasAlivePendingApproval && !store.autoExpandOnApproval
    }

    private var shouldAnimatePillar: Bool {
        !store.visualDndRetracted && status.dotMotionStyle != .still && !reduceMotion
    }

    private var pillarColor: Color {
        if status.dotMotionStyle == .still && !showsApprovalAccent && !status.isAlerting {
            return PulsePalette.secondaryText
        }
        return status.pulseColor
    }

    private var pillarOpacity: Double {
        if status.dotMotionStyle == .still && !showsApprovalAccent && !status.isAlerting {
            return isHovered ? 0.44 : 0.28
        }
        if !shouldAnimatePillar {
            return isHovered ? 0.96 : 0.80
        }
        switch status.dotMotionStyle {
        case .still:
            return isHovered ? 0.44 : 0.28
        case .calmBreath:
            return isBreathingHigh ? 0.95 : 0.45
        case .urgentBreath:
            return isBreathingHigh ? 1.0 : 0.36
        case .bounce:
            return isBreathingHigh ? 1.0 : 0.28
        }
    }

    private var breathingDuration: Double {
        switch status.dotMotionStyle {
        case .bounce:
            return 0.45
        case .urgentBreath:
            return 0.65
        case .calmBreath, .still:
            return 1.15
        }
    }

    private var borderColor: Color {
        if showsApprovalAccent {
            return PulsePalette.amber.opacity(0.45)
        }
        if status.isAlerting {
            return PulsePalette.coral.opacity(0.38)
        }
        if isHovered {
            return Color(agentPulseHex: 0xE2EAF8).opacity(0.22)
        }
        return PulsePalette.silkShellBorder
    }

    private var stripShape: UnevenRoundedRectangle {
        UnevenRoundedRectangle(
            cornerRadii: FloatingWindowShellView.cornerRadii(
                isShaded: true,
                dockedEdge: dockedEdge,
                isSideStripCollapsed: true
            ),
            style: .continuous
        )
    }

    private var extraWorkerDots: Int {
        min(2, max(0, status.workerCount - 1))
    }

    private var borderClipXOffset: CGFloat {
        switch dockedEdge {
        case .left:
            return -1.0
        case .right:
            return 1.0
        default:
            return 0
        }
    }

    var body: some View {
        ZStack {
            if drawsChrome {
                stripShape.fill(PulsePalette.island)
            }

            WindowShadeDragRegionView(
                triggerOnSingleClick: store.floatingBarExpandGesture != .hover,
                triggerGesture: store.floatingBarExpandGesture == .hover ? .hover : .singleClick,
                onTrigger: {
                    if let onSlideOut {
                        onSlideOut()
                    } else {
                        onExpand()
                    }
                },
                onPressStarted: onPressStarted,
                onDragStarted: onDragStarted,
                onDragMoved: onDragMoved,
                onDragEnded: onDragEnded
            )

            VStack(spacing: 5) {
                if extraWorkerDots >= 1 {
                    Circle()
                        .fill(pillarColor.opacity(max(0.35, pillarOpacity * 0.85)))
                        .frame(width: 2, height: 2)
                }

                Capsule(style: .continuous)
                    .fill(pillarColor.opacity(pillarOpacity))
                    .frame(width: 3, height: 28)

                if extraWorkerDots >= 2 {
                    Circle()
                        .fill(pillarColor.opacity(max(0.35, pillarOpacity * 0.85)))
                        .frame(width: 2, height: 2)
                }
            }
            .allowsHitTesting(false)
        }
        .frame(
            width: FloatingWindowGeometry.sideEdgeStripWidth,
            height: FloatingWindowGeometry.sideEdgeStripHeight
        )
        .overlay {
            if drawsChrome {
                // 严格向内描边（strokeBorder）并向贴壁侧偏移 1pt 裁切，保证贴壁无边、外弧零溢出毛边
                stripShape
                    .strokeBorder(borderColor, lineWidth: 1)
                    .offset(x: borderClipXOffset)
                    .clipShape(stripShape)
                    .allowsHitTesting(false)
            }
        }
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
        .task(id: "\(shouldAnimatePillar)-\(status.dotMotionStyle)") {
            var resetTx = Transaction()
            resetTx.disablesAnimations = true
            withTransaction(resetTx) {
                isBreathingHigh = false
            }
            guard shouldAnimatePillar else { return }
            await Task.yield()
            guard !Task.isCancelled else { return }
            withAnimation(.easeInOut(duration: breathingDuration).repeatForever(autoreverses: true)) {
                isBreathingHigh = true
            }
        }
    }
}
