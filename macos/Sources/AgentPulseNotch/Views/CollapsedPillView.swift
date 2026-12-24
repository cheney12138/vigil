import SwiftUI

// ============================================================================
// CollapsedPillView — 折叠态极简微耳：只保留「状态灯 + 可选微标」
//
// 不再加宽刘海塞项目名与大段文字，最大限度保持 MacBook 顶部干净克制：
//   - 有刘海屏：左耳 = 状态灯；右耳保持物理对称，
//     常态纯黑融进刘海，仅在多 worker 并发或红/黄异常时露极简微标。
//   - 无刘海屏：紧凑小药丸，同样只放「状态灯」+ 可选微标。
// ============================================================================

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

    private var focus: LiveSessionSnapshot? { store.selectedSession }

    private var focusWorkspace: WorkspaceSummary? { store.selectedWorkspace }

    /// 统一健康色调评估：CollapsedPillView 与 NotchRootView.horizonRimTone 共用同一可见工作区集合，
    /// 避免出现“收起绿灯 → 展开红边”的颜色跳变。
    @MainActor
    static func visibleWorkspaces(for store: PulseStore) -> [WorkspaceSummary] {
        store.displayWorkspaces
    }

    /// 收起态要代言的工作区（严格限定在可见工作区内）。
    private var visibleWorkspaces: [WorkspaceSummary] {
        Self.visibleWorkspaces(for: store)
    }

    private var activeWorkspace: WorkspaceSummary? {
        let pool = visibleWorkspaces
        if let busy = pool.first(where: { $0.isBusy || $0.waves.contains(where: \.isRunning) }) {
            return busy
        }
        if let focus = focusWorkspace, pool.contains(where: { $0.id == focus.id }) {
            return focus
        }
        return pool.first
    }

    private var pulseColor: Color {
        guard store.isConnected else { return PulsePalette.tertiaryText }
        if isAlerting { return PulsePalette.coral }
        if isWaitingUser { return PulsePalette.amber }
        // 运行中轻度关注或已结束未跑编译/测试：保持温润克制的柔沙金色，不与危险告警混淆。
        if isWatching { return PulsePalette.warn }
        return logoIsProcessing ? PulsePalette.emerald : PulsePalette.tertiaryText
    }

    private var hasActiveFileConflict: Bool {
        guard store.isConnected else { return false }
        return visibleWorkspaces.contains(where: \.hasActiveFileConflict)
    }

    private var isAlerting: Bool {
        guard store.isConnected else { return false }
        if hasActiveFileConflict { return true }
        let pool = visibleWorkspaces
        if !pool.isEmpty {
            return pool.contains(where: \.hasVisibleRedAlert)
        }
        if !store.workspaces.isEmpty {
            return false
        }
        if let notch = store.notchState {
            return notch.dotTone == .alert
        }
        if let focus { return focus.projection.health == .alert }
        return store.overallHealth == .alert
    }

    private var isWaitingUser: Bool {
        guard store.isConnected, !isAlerting else { return false }
        if !store.pendingInteractions.isEmpty { return true }
        let pool = visibleWorkspaces
        if !pool.isEmpty {
            return pool.contains(where: \.hasWaitingUser)
        }
        if !store.workspaces.isEmpty {
            return false
        }
        if let focus { return focus.liveState == .waitingUser }
        return store.sessions.contains(where: { $0.liveState == .waitingUser })
    }

    private var isWatching: Bool {
        guard store.isConnected else { return false }
        guard !isAlerting && !isWaitingUser else { return false }
        let pool = visibleWorkspaces
        if !pool.isEmpty {
            let busyWorkspaces = pool.filter { $0.isBusy && $0.waves.contains(where: \.isRunning) }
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
    }

    /// 并行 worker 总数：> 1 时右耳微标亮起 ×N。
    private var workerCount: Int {
        guard store.isConnected else { return 0 }
        if let notch = store.notchState {
            return notch.activeTaskCount
        }
        return store.activeWorkerCount
    }

    private var logoIsProcessing: Bool {
        guard store.isConnected else { return false }
        if let notch = store.notchState {
            return notch.isBouncing
        }
        let pool = visibleWorkspaces
        if !pool.isEmpty {
            return pool.contains(where: { $0.isBusy || $0.waves.contains(where: \.isRunning) })
        }
        if !store.workspaces.isEmpty {
            return false
        }
        return store.sessions.contains(where: { $0.liveState.isBusy })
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

    private var dotMotionStyle: BreathingDot.MotionStyle {
        Self.resolvedDotMotionStyle(
            isConnected: store.isConnected,
            isAlerting: isAlerting,
            isWaitingUser: isWaitingUser,
            isWatching: isWatching,
            isBusy: logoIsProcessing,
            hasActiveFileConflict: hasActiveFileConflict
        )
    }

    private var collapsedHelpText: String {
        guard store.isConnected else {
            return "后台监听服务未启动 · 点击展开"
        }
        if hasActiveFileConflict || isAlerting {
            return "有文件修改冲突或高危告警 · 点击查看"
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
        let pillVisible = !store.visualExpanded
        return HStack(spacing: 0) {
            BreathingDot(
                color: pulseColor,
                diameter: 7,
                animated: pillVisible && !store.visualDndRetracted && dotMotionStyle != .still,
                motionStyle: dotMotionStyle
            )
            Spacer(minLength: 0)
        }
        .padding(.leading, topEarInset + 10)
        .padding(.trailing, 2)
    }

    private var rightEar: some View {
        HStack(spacing: 4) {
            Spacer(minLength: 0)
            rightStatusBadge
        }
        .padding(.trailing, topEarInset + 4)
        .padding(.leading, 3)
    }

    // MARK: - 无刘海：极简居中胶囊

    private var compactLayout: some View {
        let pillVisible = !store.visualExpanded
        return HStack(spacing: 6) {
            BreathingDot(
                color: pulseColor,
                diameter: 7,
                animated: pillVisible && !store.visualDndRetracted && dotMotionStyle != .still,
                motionStyle: dotMotionStyle
            )
            rightStatusBadge
        }
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - 右侧极简徽标（仅并发 > 1 或告警时显现，常态完全留空）

    @ViewBuilder
    private var rightStatusBadge: some View {
        if hasActiveFileConflict {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(PulsePalette.coral)
                .help("有文件修改冲突或高危告警 · 点击查看")
        } else if workerCount > 1 {
            Text("×\(workerCount)")
                .font(NotchTypography.rowSecondaryMonoStrong)
                .monospacedDigit()
                .foregroundStyle(isAlerting ? PulsePalette.coral : Color(agentPulseHex: 0xEBF2FF).opacity(0.68))
                .padding(.horizontal, 2)
                .fixedSize()
                .help(
                    isAlerting
                        ? "有文件修改冲突或高危告警 · 点击查看"
                        : "\(workerCount) 个 AI 任务并行运行中 · 点击展开"
                )
        } else if isAlerting {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(PulsePalette.coral)
                .help("有文件修改冲突或高危告警 · 点击查看")
        } else if isWaitingUser {
            Circle()
                .fill(PulsePalette.amber.opacity(0.92))
                .frame(width: 5, height: 5)
                .help("有待你确认的操作 · 点击审批")
        }
    }
}
