import SwiftUI

// ============================================================================
// CollapsedPillView — 折叠态极简微耳：只保留「状态灯（左）+ 跳跃 Logo（右）」
//
// 不再加宽刘海塞项目名与大段文字，最大限度保持 MacBook 顶部干净克制：
//   - 有刘海屏：左耳 = 15pt 外留白 + 状态灯 + 跳跃 Logo；右耳保持物理对称，
//     常态纯黑融进刘海，仅在多 worker 并发或红/黄异常时露极简微标。
//   - 无刘海屏：紧凑小药丸，同样只放「状态灯 + 跳跃 Logo」+ 可选微标。
// ============================================================================

struct CollapsedPillView: View {
    let store: PulseStore
    let metrics: NotchMetrics
    let isHovered: Bool
    let onTap: () -> Void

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

    private var pulseColor: Color {
        guard store.isConnected else { return PulsePalette.tertiaryText }
        if let notch = store.notchState {
            switch notch.dotTone {
            case .alert: return PulsePalette.coral
            case .watch: return PulsePalette.amber
            case .active: return PulsePalette.emerald
            case .idle, .unknown: return PulsePalette.tertiaryText
            }
        }
        if isAlerting { return PulsePalette.coral }
        // 运行中琥珀护栏或已结束未验证交付：保持克制的琥珀色状态灯，不跳动也不弹横幅。
        if isWatching { return PulsePalette.amber }
        return logoIsProcessing ? PulsePalette.emerald : PulsePalette.tertiaryText
    }

    private var isAlerting: Bool {
        guard store.isConnected else { return false }
        if let notch = store.notchState {
            return notch.dotTone == .alert
        }
        if !store.workspaces.isEmpty, let workspace = activeWorkspace {
            if workspace.health == .alert { return true }
            if workspace.waves.contains(where: { $0.isRunning && $0.activeGuardrail?.isRed == true }) {
                return true
            }
            if !workspace.isBusy, workspace.waves.first?.deliveryReceipt?.isFailingExit == true {
                return true
            }
            return false
        }
        if let focus { return focus.projection.health == .alert }
        return store.overallHealth == .alert
    }

    private var isWatching: Bool {
        guard store.isConnected else { return false }
        if let notch = store.notchState {
            return notch.dotTone == .watch
        }
        if !store.workspaces.isEmpty, let workspace = activeWorkspace {
            if workspace.health == .watch { return true }
            if workspace.waves.contains(where: { $0.isRunning && $0.activeGuardrail?.isAmber == true }) {
                return true
            }
            if !workspace.isBusy, workspace.waves.first?.deliveryReceipt?.isUnverifiedMutation == true {
                return true
            }
            return false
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

    private var logoAgentType: String {
        if let notch = store.notchState {
            return notch.brandAgentType.isEmpty ? "pi" : notch.brandAgentType
        }
        if !store.workspaces.isEmpty {
            // 1) 主控 Agent（Antigravity / Gemini 派发 Pi 子任务）优先级最高：
            //    不论主控在跑，还是它的 Pi 子任务在跑，左耳都跳 Gemini 极光 Logo。
            if let orchestrator = activeWorkspace?.waves.first(where: \.isRunning)?.orchestratorAgentType,
               !orchestrator.isEmpty {
                return orchestrator
            }
            // 2) 波次已结束但仍是主控发起的工作区：保持同一个 Gemini 品牌，不来回切 Logo。
            if let orchestrated = activeWorkspace?.waves.first(where: \.isOrchestrated)?.orchestratorAgentType,
               !orchestrated.isEmpty {
                return orchestrated
            }
            // 3) 活跃工作区的品牌顺序（daemon 已把主控排在前）。
            if let brand = activeWorkspace?.agentTypes.first, !brand.isEmpty { return brand }
            if let brand = focusWorkspace?.agentTypes.first, !brand.isEmpty { return brand }
            return "pi"
        }
        // 仅在旧版 daemon 无 workspaces 时回落到会话级 Agent。
        if let focus { return focus.agentType }
        return store.sessions.first(where: { $0.liveState.isBusy })?.agentType ?? "pi"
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

    // MARK: - Body

    var body: some View {
        // 内建屏与外接屏共用同一套左右耳翼布局和完全一致的折叠尺寸，
        // 跨屏跟随鼠标时观感连贯统一，不再出现「一屏长、一屏短」。
        notchEarsLayout
            .frame(width: metrics.collapsedSize.width, height: metrics.collapsedSize.height)
            .opacity(isHovered ? 1 : 0.94)
            .contentShape(Rectangle())
            .onTapGesture { onTap() }
            .help("悬停或点击展开 AgentPulse 任务看板")
    }

    // MARK: - 有刘海：紧贴物理刘海的极简对称微耳

    private var notchEarsLayout: some View {
        let gap = min(metrics.notchWidth, metrics.collapsedSize.width)
        let ear = max(0, (metrics.collapsedSize.width - gap) / 2)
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
        HStack(spacing: 6) {
            BreathingDot(
                color: pulseColor,
                diameter: 6,
                animated: store.isConnected && (logoIsProcessing || isAlerting)
            )
            AgentLogoView(agentType: logoAgentType, isProcessing: logoIsProcessing, size: 15)
            Spacer(minLength: 0)
        }
        .padding(.leading, 15)
        .padding(.trailing, 4)
    }

    private var rightEar: some View {
        HStack(spacing: 4) {
            Spacer(minLength: 0)
            rightStatusBadge
        }
        .padding(.trailing, 15)
        .padding(.leading, 4)
    }

    // MARK: - 无刘海：极简居中胶囊

    private var compactLayout: some View {
        HStack(spacing: 7) {
            BreathingDot(
                color: pulseColor,
                diameter: 6,
                animated: store.isConnected && (logoIsProcessing || isAlerting)
            )
            AgentLogoView(agentType: logoAgentType, isProcessing: logoIsProcessing, size: 15)
            rightStatusBadge
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - 右侧极简徽标（仅并发 > 1 或告警时显现，常态完全留空）

    @ViewBuilder
    private var rightStatusBadge: some View {
        if workerCount > 1 {
            let badgeColor = isAlerting ? PulsePalette.coral : PulsePalette.sky
            Text("×\(workerCount)")
                .font(.system(size: 9, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(badgeColor)
                .padding(.horizontal, 5)
                .padding(.vertical, 1.5)
                .background(
                    Capsule(style: .continuous)
                        .fill(badgeColor.opacity(isAlerting ? 0.22 : 0.16))
                )
                .fixedSize()
        } else if isAlerting {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(PulsePalette.coral)
        } else if logoIsProcessing && isWatching {
            Image(systemName: "eye.fill")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(PulsePalette.amber.opacity(0.9))
        }
    }
}
