import SwiftUI

// ============================================================================
// CollapsedPillView — 折叠态极简微耳：只保留「状态灯 + 微型心电波纹」
//
// 不再加宽刘海塞项目名与大段文字，最大限度保持 MacBook 顶部干净克制：
//   - 有刘海屏：左耳 = 状态灯 + 微型单色心电波纹；右耳保持物理对称，
//     常态纯黑融进刘海，仅在多 worker 并发或红/黄异常时露极简微标。
//   - 无刘海屏：紧凑小药丸，同样只放「状态灯 + 微型单色心电波纹」+ 可选微标。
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

    /// 收起态要代言的工作区（仅用于兼容没有下发 `notchState` 的旧版 daemon）。
    private var activeWorkspace: WorkspaceSummary? {
        if let busy = store.workspaces.first(where: { $0.isBusy || $0.waves.contains(where: \.isRunning) }) {
            return busy
        }
        return focusWorkspace ?? store.workspaces.first
    }

    /// 当前焦点已结束会话的换窗/减负分级（仅用于静态克制提示，绝不闪烁）。
    private var activeRolloverTier: SessionHygieneGuidanceTier? {
        guard store.isConnected, !isAlerting, !isWaitingUser, !isWatching, !logoIsProcessing else {
            return nil
        }
        guard let wave = activeWorkspace?.waves.first,
              !wave.isRunning,
              let hygiene = wave.sessionHygiene,
              hygiene.isRolloverRecommended else {
            return nil
        }
        guard !store.isSessionHygieneSnoozed(
            sessionId: hygiene.sessionId,
            currentTurnCount: hygiene.turnCount
        ) else {
            return nil
        }
        return SessionHygieneRolloverCopy.resolve(for: hygiene).tier
    }

    private var pulseColor: Color {
        guard store.isConnected else { return PulsePalette.tertiaryText }
        if isAlerting { return PulsePalette.coral }
        if isWaitingUser { return PulsePalette.amber }
        // 运行中轻度关注或已结束未跑编译/测试：保持温润克制的柔沙金色，不与危险告警混淆。
        if isWatching { return PulsePalette.warn }
        if let tier = activeRolloverTier {
            switch tier {
            case .compactRecoverable: return PulsePalette.sky.opacity(0.9)
            case .rolloverRecommended: return PulsePalette.warn
            case .urgentRollover: return PulsePalette.coral
            }
        }
        return logoIsProcessing ? PulsePalette.emerald : PulsePalette.tertiaryText
    }

    private var hasActiveFileConflict: Bool {
        guard store.isConnected else { return false }
        return store.workspaces.contains(where: \.hasActiveFileConflict)
    }

    private var isAlerting: Bool {
        guard store.isConnected else { return false }
        if hasActiveFileConflict { return true }
        if !store.workspaces.isEmpty {
            let busyWorkspaces = store.workspaces.filter { $0.isBusy && $0.waves.contains(where: \.isRunning) }
            if !busyWorkspaces.isEmpty {
                return busyWorkspaces.contains(where: \.hasVisibleRedAlert)
            }
            return activeWorkspace?.hasVisibleRedAlert == true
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
        if !store.workspaces.isEmpty {
            let busyWorkspaces = store.workspaces.filter { $0.isBusy && $0.waves.contains(where: \.isRunning) }
            if !busyWorkspaces.isEmpty {
                return busyWorkspaces.contains(where: \.hasWaitingUser)
            }
            return activeWorkspace?.hasWaitingUser == true
        }
        if let focus { return focus.liveState == .waitingUser }
        return store.sessions.contains(where: { $0.liveState == .waitingUser })
    }

    private var isWatching: Bool {
        guard store.isConnected else { return false }
        guard !isAlerting && !isWaitingUser else { return false }
        if !store.workspaces.isEmpty {
            let busyWorkspaces = store.workspaces.filter { $0.isBusy && $0.waves.contains(where: \.isRunning) }
            if !busyWorkspaces.isEmpty {
                return busyWorkspaces.contains(where: \.hasVisibleAmberAlert)
            }
            return activeWorkspace?.hasVisibleAmberAlert == true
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
        if !store.workspaces.isEmpty {
            return store.workspaces.contains(where: { $0.isBusy || $0.waves.contains(where: \.isRunning) })
        }
        return store.sessions.contains(where: { $0.liveState.isBusy })
    }

    private var dotMotionStyle: BreathingDot.MotionStyle {
        guard store.isConnected else { return .still }
        if isAlerting { return .bounce }
        if isWaitingUser || isWatching { return .urgentBreath }
        if logoIsProcessing { return .calmBreath }
        return .still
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
        if let tier = activeRolloverTier {
            return tier == .compactRecoverable
                ? "活跃图片较多已拖慢响应 · 点击展开可先 /compact 清图"
                : "会话已达换窗水位，影响运行效率 · 点击展开复制摘要并开新窗"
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
                animated: pillVisible && dotMotionStyle != .still,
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
                animated: pillVisible && dotMotionStyle != .still,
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
            let badgeColor = isAlerting ? PulsePalette.coral : PulsePalette.sky
            Text("×\(workerCount)")
                .font(NotchTypography.microBadgeRounded)
                .monospacedDigit()
                .foregroundStyle(badgeColor)
                .padding(.horizontal, 4)
                .padding(.vertical, 2)
                .background(
                    Capsule(style: .continuous)
                        .fill(badgeColor.opacity(isAlerting ? 0.22 : 0.16))
                )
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
        } else if logoIsProcessing && isWaitingUser {
            Image(systemName: "hand.raised.fill")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(PulsePalette.amber.opacity(0.95))
                .help("有待你确认的操作 · 点击审批")
        } else if logoIsProcessing && isWatching {
            Image(systemName: "exclamationmark.circle.fill")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(PulsePalette.warn.opacity(0.9))
                .help("有代码改动尚未验证 · 点击查看")
        } else if let tier = activeRolloverTier {
            let iconName = tier == .compactRecoverable ? "photo.stack" : "arrow.triangle.2.circlepath"
            let iconColor: Color = {
                switch tier {
                case .compactRecoverable: return PulsePalette.sky.opacity(0.9)
                case .rolloverRecommended: return PulsePalette.warn
                case .urgentRollover: return PulsePalette.coral
                }
            }()
            Image(systemName: iconName)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(iconColor)
                .help(
                    tier == .compactRecoverable
                        ? "活跃图片较多已拖慢响应 · 点击展开可先 /compact 清图"
                        : "会话已达换窗水位，影响运行效率 · 点击展开复制摘要并开新窗"
                )
        }
    }
}
