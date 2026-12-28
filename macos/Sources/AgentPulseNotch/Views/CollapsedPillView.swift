import SwiftUI

// ============================================================================
// CollapsedPillView — 折叠态极简微耳：只保留「状态灯 + 可选微标」
//
// 不再加宽刘海塞项目名与大段文字，最大限度保持 MacBook 顶部干净克制：
//   - 有刘海屏：左耳 = 状态灯；右耳保持物理对称，
//     常态纯黑融进刘海，仅在多 worker 并发或红/黄异常时露极简微标。
//   - 无刘海屏：紧凑小药丸，同样只放「状态灯」+ 可选微标。
// ============================================================================

// MARK: - 共享状态快照（CollapsedPillView 与 SilentBarView 复用）

struct CollapsedStatusSnapshot {
    let pulseColor: Color
    let dotMotionStyle: BreathingDot.MotionStyle
    let activeWorkspace: WorkspaceSummary?
    let workerCount: Int
    let isAlerting: Bool
    let isWaitingUser: Bool
    let isWatching: Bool
    let isBusy: Bool
    let hasActiveFileConflict: Bool
    let statusSummaryText: String

    @MainActor
    static func resolve(for store: PulseStore) -> CollapsedStatusSnapshot {
        let visibleWorkspaces = CollapsedPillView.visibleWorkspaces(for: store)
        let focus = store.selectedSession
        let focusWorkspace = store.selectedWorkspace

        let activeWorkspace: WorkspaceSummary? = {
            if let busy = visibleWorkspaces.first(where: { $0.isBusy || $0.waves.contains(where: \.isRunning) }) {
                return busy
            }
            if let focusWorkspace, visibleWorkspaces.contains(where: { $0.id == focusWorkspace.id }) {
                return focusWorkspace
            }
            return visibleWorkspaces.first
        }()

        let isConnected = store.isConnected
        let hasActiveFileConflict = isConnected && visibleWorkspaces.contains(where: \.hasActiveFileConflict)

        let isAlerting: Bool = {
            guard isConnected else { return false }
            if hasActiveFileConflict { return true }
            if !visibleWorkspaces.isEmpty {
                return visibleWorkspaces.contains(where: \.hasVisibleRedAlert)
            }
            if !store.workspaces.isEmpty {
                return false
            }
            if let notch = store.notchState {
                return notch.dotTone == .alert
            }
            if let focus { return focus.projection.health == .alert }
            return store.overallHealth == .alert
        }()

        let isWaitingUser: Bool = {
            guard isConnected, !isAlerting else { return false }
            if !store.pendingInteractions.isEmpty { return true }
            if !visibleWorkspaces.isEmpty {
                return visibleWorkspaces.contains(where: \.hasWaitingUser)
            }
            if !store.workspaces.isEmpty {
                return false
            }
            if let focus { return focus.liveState == .waitingUser }
            return store.sessions.contains(where: { $0.liveState == .waitingUser })
        }()

        let isWatching: Bool = {
            guard isConnected, !isAlerting, !isWaitingUser else { return false }
            if !visibleWorkspaces.isEmpty {
                let busyWorkspaces = visibleWorkspaces.filter { $0.isBusy && $0.waves.contains(where: \.isRunning) }
                if !busyWorkspaces.isEmpty {
                    return busyWorkspaces.contains(where: \.hasVisibleAmberAlert)
                }
                return activeWorkspace?.hasVisibleAmberAlert == true
            }
            if !store.workspaces.isEmpty {
                return false
            }
            if let notch = store.notchState {
                return notch.dotTone == .watch
            }
            if let focus { return focus.projection.health == .watch }
            return store.overallHealth == .watch
        }()

        let workerCount: Int = {
            guard isConnected else { return 0 }
            if let notch = store.notchState {
                return notch.activeTaskCount
            }
            return store.activeWorkerCount
        }()

        let isBusy: Bool = {
            guard isConnected else { return false }
            if let notch = store.notchState {
                return notch.isBouncing
            }
            if !visibleWorkspaces.isEmpty {
                return visibleWorkspaces.contains(where: { $0.isBusy || $0.waves.contains(where: \.isRunning) })
            }
            if !store.workspaces.isEmpty {
                return false
            }
            return store.sessions.contains(where: { $0.liveState.isBusy })
        }()

        let pulseColor: Color = {
            guard isConnected else { return PulsePalette.tertiaryText }
            if isAlerting { return PulsePalette.coral }
            if isWaitingUser { return PulsePalette.amber }
            // 运行中轻度关注或已结束未跑编译/测试：保持温润克制的柔沙金色，不与危险告警混淆。
            if isWatching { return PulsePalette.warn }
            return isBusy ? PulsePalette.emerald : PulsePalette.tertiaryText
        }()

        let dotMotionStyle = CollapsedPillView.resolvedDotMotionStyle(
            isConnected: isConnected,
            isAlerting: isAlerting,
            isWaitingUser: isWaitingUser,
            isWatching: isWatching,
            isBusy: isBusy,
            hasActiveFileConflict: hasActiveFileConflict
        )

        let alivePendingCount = store.pendingInteractions.filter { !$0.isExpired() }.count
        let focusWave = activeWorkspace?.waves.first
        let hasIncompletePlanWatchOnly: Bool = {
            guard isWatching, !isBusy, let focusWave else { return false }
            guard let audit = focusWave.checklistAudit,
                  audit.isGateViolated,
                  audit.failedCount == 0 else {
                return false
            }
            return focusWave.deliveryReceipt?.isUnverifiedMutation != true
        }()
        let statusSummaryText = Self.resolvedStatusSummaryText(
            isConnected: isConnected,
            hasActiveFileConflict: hasActiveFileConflict,
            isAlerting: isAlerting,
            isWaitingUser: isWaitingUser,
            alivePendingCount: alivePendingCount,
            isWatching: isWatching,
            isBusy: isBusy,
            workerCount: workerCount,
            hasIncompletePlanWatchOnly: hasIncompletePlanWatchOnly
        )

        return CollapsedStatusSnapshot(
            pulseColor: pulseColor,
            dotMotionStyle: dotMotionStyle,
            activeWorkspace: activeWorkspace,
            workerCount: workerCount,
            isAlerting: isAlerting,
            isWaitingUser: isWaitingUser,
            isWatching: isWatching,
            isBusy: isBusy,
            hasActiveFileConflict: hasActiveFileConflict,
            statusSummaryText: statusSummaryText
        )
    }

    nonisolated static func resolvedStatusSummaryText(
        isConnected: Bool,
        hasActiveFileConflict: Bool,
        isAlerting: Bool,
        isWaitingUser: Bool,
        alivePendingCount: Int,
        isWatching: Bool,
        isBusy: Bool,
        workerCount: Int,
        hasIncompletePlanWatchOnly: Bool = false
    ) -> String {
        guard isConnected else { return "后台服务未连接" }
        if hasActiveFileConflict || isAlerting {
            return hasActiveFileConflict ? "存在文件冲突/告警" : "存在异常告警"
        }
        if isWaitingUser {
            return alivePendingCount > 0 ? "\(alivePendingCount) 项待审批" : "等待你的确认"
        }
        if isBusy {
            if workerCount > 1 {
                return "\(workerCount) 任务运行中 · 执行中"
            }
            return isWatching ? "运行中 · 待验证" : "运行中 · 执行中"
        }
        if isWatching {
            return hasIncompletePlanWatchOnly ? "有计划未完成" : "改动待验证"
        }
        return "全部空闲"
    }
}

struct CollapsedPillView: View {
    let store: PulseStore
    let metrics: NotchMetrics
    let isHovered: Bool
    let onTap: () -> Void
    var containerWidth: CGFloat? = nil
    /// `NotchShape` 左右顶角反向外耳的横向内缩宽度，保证状态灯与警示图标始终落在安全区内。
    var topEarInset: CGFloat = NotchShape.collapsedEarWidth

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    // MARK: - Derived

    /// 统一健康色调评估：CollapsedPillView、SilentBarView 与 NotchRootView.horizonRimTone 共用同一可见工作区集合，
    /// 避免出现“收起绿灯 → 展开红边”的颜色跳变。
    @MainActor
    static func visibleWorkspaces(for store: PulseStore) -> [WorkspaceSummary] {
        store.displayWorkspaces
    }

    private var status: CollapsedStatusSnapshot {
        CollapsedStatusSnapshot.resolve(for: store)
    }

    private var pulseColor: Color { status.pulseColor }
    private var hasActiveFileConflict: Bool { status.hasActiveFileConflict }
    private var isAlerting: Bool { status.isAlerting }
    private var isWaitingUser: Bool { status.isWaitingUser }
    private var isWatching: Bool { status.isWatching }
    private var workerCount: Int { status.workerCount }
    private var logoIsProcessing: Bool { status.isBusy }
    private var dotMotionStyle: BreathingDot.MotionStyle { status.dotMotionStyle }

    @MainActor
    static func resolvedAgentType(for store: PulseStore, status: CollapsedStatusSnapshot) -> String {
        SilentBarView.resolvedAgentType(for: store, status: status)
    }

    static func resolvedEyeEmotion(
        status: CollapsedStatusSnapshot,
        isHovered: Bool
    ) -> OpticalEyeEmotion {
        if status.hasActiveFileConflict || status.isAlerting { return .alert }
        if status.isWaitingUser { return .waiting }
        if status.isBusy { return .working }
        if status.isWatching { return .waiting }
        if isHovered { return .happy }
        return .idle
    }

    private var resolvedAgentType: String {
        Self.resolvedAgentType(for: store, status: status)
    }

    private var resolvedEyeEmotion: OpticalEyeEmotion {
        Self.resolvedEyeEmotion(status: status, isHovered: isHovered)
    }

    nonisolated static func resolvedDotMotionStyle(
        isConnected: Bool,
        isAlerting: Bool,
        isWaitingUser: Bool,
        isWatching: Bool,
        isBusy: Bool,
        hasActiveFileConflict: Bool
    ) -> BreathingDot.MotionStyle {
        guard isConnected else { return .still }
        if hasActiveFileConflict || (isAlerting && isBusy) {
            return .bounce
        }
        if isWaitingUser {
            return .urgentBreath
        }
        if isBusy {
            return isWatching ? .urgentBreath : .calmBreath
        }
        return .still
    }

    private var collapsedHelpText: String {
        guard store.isConnected else {
            return "后台监听服务未启动 · 点击展开"
        }
        if hasActiveFileConflict || isAlerting {
            return "有文件修改冲突或异常告警 · 点击查看"
        }
        if isWaitingUser {
            return "有待你确认的操作 · 点击审批"
        }
        if workerCount > 1 {
            return "\(workerCount) 个 AI 任务并行运行中 · 点击展开"
        }
        if isWatching {
            return "有代码改动尚未验证 · 点击查看"
        }
        if logoIsProcessing {
            return "AI 任务运行中 · 点击展开"
        }
        return "Vigil 监听就绪 · 点击展开"
    }

    // MARK: - Body

    var body: some View {
        // 内建屏与外接屏共用同一套左右耳翼布局和完全一致的折叠尺寸，
        // 跨屏跟随鼠标时观感连贯统一，不再出现「一屏长、一屏短」。
        let totalWidth = containerWidth ?? metrics.collapsedSize.width
        notchEarsLayout
            .frame(width: totalWidth, height: metrics.collapsedSize.height)
            .opacity(isHovered ? 1 : 0.94)
            .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
            .contentShape(Rectangle())
            .onTapGesture { onTap() }
            .help(collapsedHelpText)
    }

    // MARK: - 有刘海：紧贴物理刘海的极简对称微耳

    private var notchEarsLayout: some View {
        let totalWidth = containerWidth ?? metrics.collapsedSize.width
        let gap = min(metrics.notchWidth, totalWidth)
        let ear = max(0, (totalWidth - gap) / 2)
        return HStack(spacing: 0) {
            leftEar
                .frame(width: ear, alignment: .leading)

            Color.clear
                .frame(width: gap)

            rightEar
                .frame(width: ear, alignment: .trailing)
        }
    }

    private var leftEar: some View {
        let pillVisible = !store.visualExpanded && !store.visualDndRetracted && !store.isAnimatingExpansion
        return HStack(spacing: 0) {
            OpticalEyesView(
                specimen: OpticalEyeSpecimen.resolve(
                    agentType: resolvedAgentType,
                    fallback: store.opticalEyeFallbackArchetype
                ),
                emotion: resolvedEyeEmotion,
                width: 36,
                height: 21,
                isVisible: pillVisible,
                gazeEnabled: false
            )
            .frame(width: 36, height: 21)
            Spacer(minLength: 0)
        }
        .padding(.leading, topEarInset + 1)
        .padding(.trailing, 1)
    }

    private var rightEar: some View {
        HStack(spacing: 4) {
            Spacer(minLength: 0)
            rightStatusBadge
        }
        .padding(.trailing, topEarInset + 6)
        .padding(.leading, 3)
    }

    // MARK: - 无刘海：极简居中胶囊

    private var compactLayout: some View {
        let pillVisible = !store.visualExpanded && !store.visualDndRetracted && !store.isAnimatingExpansion
        return HStack(spacing: 6) {
            OpticalEyesView(
                specimen: OpticalEyeSpecimen.resolve(
                    agentType: resolvedAgentType,
                    fallback: store.opticalEyeFallbackArchetype
                ),
                emotion: resolvedEyeEmotion,
                width: 36,
                height: 21,
                isVisible: pillVisible,
                gazeEnabled: false
            )
            .frame(width: 36, height: 21)
            rightStatusBadge
        }
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - 右侧极简徽标（告警/警示均由左侧眼眸直接传达，右侧仅多任务并发时展示 ×N）

    @ViewBuilder
    private var rightStatusBadge: some View {
        if workerCount > 1 {
            Text("×\(workerCount)")
                .font(NotchTypography.rowSecondaryMonoStrong)
                .monospacedDigit()
                .foregroundStyle(isAlerting ? PulsePalette.coral : Color(agentPulseHex: 0xEBF2FF).opacity(0.68))
                .padding(.horizontal, 2)
                .fixedSize()
                .help(
                    isAlerting
                        ? "有文件修改冲突或异常告警 · 点击查看"
                        : "\(workerCount) 个 AI 任务并行运行中 · 点击展开"
                )
        }
    }
}
