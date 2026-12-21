import SwiftUI

// ============================================================================
// NotchRootView — 刘海灵动岛根视图（由 Track B 的 NotchPanelController 挂载）
//
// 职责：
//   1. 画出深黑磨砂的物理刘海外壳（NotchShape 填充 + 1px 描边 + 顶部微光渐变）；
//   2. 跟随 `store.visualExpanded` 做「水滴从刘海滴落 / 回弹收起」的物理形变；
//   3. 收起态绝不在岛外弹出任何长条/横幅/悬浮提示，告警只收敛在岛体本身标红；
//   4. 承载悬停微亮与点击展开的命中区域，并把展开动作回抛给宿主窗口控制器。
//
// 两阶段编排（见 NotchPanelController.handleExpansionChange）：
//   NSPanel 先把画布撑到「岛体 + 展开态 18pt 阴影呼吸区」，下一帧才把 visualExpanded
//   置 true —— 所以这里永远从 collapsedSize 起手，岛体在屏幕上不会先跳一下。
//
// 几何约定：窗口画布可能比岛体大（展开态左 / 右 / 下各留阴影余量），
//   所以外层用 clear 画布承接，岛体严格「水平居中 + 顶部贴 y = 0」。
//
// macOS 26 避坑：不使用任何 `.blur(...)` / `.compositingGroup()`；
// 动效只用 Shape 几何插值 + clipShape + opacity + offset + scaleEffect + spring。
// ============================================================================

public struct NotchRootView: View {
    private let store: PulseStore
    private let metrics: NotchMetrics
    private let onToggleExpanded: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false
    /// 缓存最近一次微展内容，确保 1.85s 到期收回的弹簧过程中底栏平滑上滑淡出而非首帧瞬时卸载。
    @State private var displayedPeek: PulseStore.CompletionPeekState?
    @State private var horizonSweepProgress: CGFloat = 0
    @State private var isHorizonSweeping = false
    @State private var horizonSweepTask: Task<Void, Never>?

    private enum IslandVisualState: Equatable {
        case collapsed
        case peeking
        case expanded
    }

    private enum HorizonRimTone: Equatable {
        case clear
        case peekSuccess
        case peekWarn
        case peekFailed
        case peekDefault
        case expandedAlert
        case expandedWaiting
        case expandedWarn
        case expandedRunning
        case expandedSettled

        var color: Color {
            switch self {
            case .clear: return Color.clear
            case .peekSuccess: return PulsePalette.emerald
            case .peekWarn: return PulsePalette.warn
            case .peekFailed: return PulsePalette.coral
            case .peekDefault: return PulsePalette.sky
            case .expandedAlert: return PulsePalette.coral
            case .expandedWaiting: return PulsePalette.amber
            case .expandedWarn: return PulsePalette.warn
            case .expandedRunning: return PulsePalette.sky
            case .expandedSettled: return Color(agentPulseHex: 0xE2EAF8)
            }
        }

        var restingOpacity: Double {
            switch self {
            case .clear, .expandedSettled:
                return 0.0
            case .expandedRunning:
                return 0.18
            case .expandedWaiting, .expandedAlert, .peekFailed:
                return 0.32
            case .expandedWarn, .peekWarn:
                return 0.24
            case .peekSuccess:
                return 0.28
            case .peekDefault:
                return 0.22
            }
        }

        var isExpandedTone: Bool {
            switch self {
            case .expandedAlert, .expandedWaiting, .expandedWarn, .expandedRunning, .expandedSettled:
                return true
            case .clear, .peekSuccess, .peekWarn, .peekFailed, .peekDefault:
                return false
            }
        }
    }

    public init(store: PulseStore, metrics: NotchMetrics, onToggleExpanded: @escaping () -> Void) {
        self.store = store
        self.metrics = metrics
        self.onToggleExpanded = onToggleExpanded
    }

    // MARK: - Body

    public var body: some View {
        let expanded = store.visualExpanded
        let activePeek = store.completionPeek ?? displayedPeek
        let peeking = !expanded && store.visualPeek && store.completionPeek != nil
        let isRolloverPeek = activePeek?.isPersistentRollover == true
        let peekSize = NotchGeometry.peekSize(for: metrics, isRollover: isRolloverPeek)
        // 展开态高度随内容自适应（见 ExpandedDrawerView 的 PreferenceKey 回调）：
        // 顶边永远贴死屏幕顶部，只伸缩底边。
        let expandedHeight = min(
            max(store.desiredExpandedHeight, NotchGeometry.minExpandedHeight),
            NotchGeometry.maxExpandedHeight
        )
        let islandSize = expanded
            ? CGSize(width: metrics.expandedSize.width, height: expandedHeight)
            : (peeking ? peekSize : metrics.collapsedSize)
        let shape = NotchShape(
            topEarWidth: expanded ? NotchShape.expandedEarWidth : (peeking ? 8 : NotchShape.collapsedEarWidth),
            bottomRadius: expanded ? NotchShape.expandedCornerRadius : (peeking ? 16 : NotchShape.collapsedCornerRadius)
        )
        let visualState: IslandVisualState = expanded ? .expanded : (peeking ? .peeking : .collapsed)
        let rimTone = horizonRimTone(expanded: expanded, peeking: peeking)
        let islandAnimation: Animation? = {
            guard !reduceMotion else { return nil }
            switch visualState {
            case .expanded:
                return NotchMotion.panelExpand
            case .peeking:
                return store.isAnimatingExpansion ? NotchMotion.panelCollapse : NotchMotion.panelExpand
            case .collapsed:
                return NotchMotion.panelCollapse
            }
        }()

        ZStack(alignment: .top) {
            // 窗口画布：展开态与微展态左 / 右 / 下各有 18pt 透明呼吸区，纯承接不拦截点击。
            Color.clear
                .allowsHitTesting(false)

            island(shape: shape, size: islandSize, expanded: expanded, peeking: peeking, peekSize: peekSize, rimTone: rimTone)
                .animation(islandAnimation, value: visualState)
                .animation(
                    (!reduceMotion && expanded && store.isExpanded && !store.isAnimatingExpansion)
                        ? NotchMotion.contentResize
                        : nil,
                    value: expandedHeight
                )
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .environment(store)
        .accessibilityElement(children: .contain)
        .onAppear {
            if let current = store.completionPeek {
                displayedPeek = current
            }
        }
        .onChange(of: store.completionPeek) { _, next in
            if let next {
                displayedPeek = next
            }
        }
        .onChange(of: expanded) { oldValue, newValue in
            if !oldValue && newValue {
                triggerHorizonSweep()
            } else if !newValue && !peeking {
                cancelHorizonSweep()
            }
        }
        .onChange(of: peeking) { oldValue, newValue in
            if !oldValue && newValue && !expanded {
                triggerHorizonSweep()
            } else if !newValue && !expanded {
                cancelHorizonSweep()
            }
        }
        .onChange(of: rimTone) { oldTone, newTone in
            if expanded && oldTone.isExpandedTone && oldTone != newTone
                && (newTone == .expandedWaiting || newTone == .expandedAlert) {
                triggerHorizonSweep()
            }
        }
        .onDisappear {
            cancelHorizonSweep()
        }
    }

    // MARK: - 物理岛体

    /// 岛体载体：几何随 `visualExpanded` 插值（宽高 / 底圆角 / 外耳都由 NotchShape 的
    /// `animatableData` 平滑过渡），阴影只加在底层纯黑形状上，收起态恒为 0 —— 零矩形灰边。
    private func horizonRimTone(expanded: Bool, peeking: Bool) -> HorizonRimTone {
        if expanded {
            guard store.isConnected else { return .clear }
            if store.workspaces.contains(where: { $0.hasActiveFileConflict || $0.hasVisibleRedAlert }) {
                return .expandedAlert
            }
            if !store.pendingInteractions.isEmpty || store.selectedWorkspace?.hasWaitingUser == true {
                return .expandedWaiting
            }
            if store.selectedWorkspace?.hasVisibleAmberAlert == true {
                return .expandedWarn
            }
            if store.selectedWorkspace?.isBusy == true
                || store.workspaces.contains(where: { $0.isBusy && $0.waves.contains(where: \.isRunning) }) {
                return .expandedRunning
            }
            return .expandedSettled
        }
        if peeking {
            switch store.completionPeek?.tone {
            case .failed: return .peekFailed
            case .warn: return .peekWarn
            case .success: return .peekSuccess
            case nil: return .peekDefault
            }
        }
        return .clear
    }

    private func triggerHorizonSweep() {
        horizonSweepTask?.cancel()
        horizonSweepTask = nil
        guard !reduceMotion else {
            isHorizonSweeping = false
            horizonSweepProgress = 0
            return
        }
        var resetTx = Transaction()
        resetTx.disablesAnimations = true
        withTransaction(resetTx) {
            isHorizonSweeping = true
            horizonSweepProgress = 0
        }
        horizonSweepTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 100_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.52)) {
                horizonSweepProgress = 1
            }
            try? await Task.sleep(nanoseconds: 550_000_000)
            guard !Task.isCancelled else { return }
            var settleTx = Transaction()
            settleTx.disablesAnimations = true
            withTransaction(settleTx) {
                isHorizonSweeping = false
                horizonSweepProgress = 0
            }
            horizonSweepTask = nil
        }
    }

    private func cancelHorizonSweep() {
        horizonSweepTask?.cancel()
        horizonSweepTask = nil
        var resetTx = Transaction()
        resetTx.disablesAnimations = true
        withTransaction(resetTx) {
            isHorizonSweeping = false
            horizonSweepProgress = 0
        }
    }

    private func island(
        shape: NotchShape,
        size: CGSize,
        expanded: Bool,
        peeking: Bool,
        peekSize: CGSize,
        rimTone: HorizonRimTone
    ) -> some View {
        let showRim = expanded || peeking
        let isSweepingRim = showRim && isHorizonSweeping
        let activeSweep = isSweepingRim ? horizonSweepProgress : 0
        let shouldRenderRimStroke = showRim && (rimTone.restingOpacity > 0.001 || isSweepingRim)

        return ZStack(alignment: .top) {
            // 物理刘海底色（贴身柔影仅挂在纯黑形状上，与内部 ScrollView 裁切解耦）
            shape.fill(PulsePalette.island)
                .shadow(
                    color: Color.black.opacity(expanded ? 0.22 : (peeking ? 0.16 : 0)),
                    radius: expanded ? 6 : (peeking ? 5 : 0),
                    x: 0,
                    y: expanded ? 3 : (peeking ? 2 : 0)
                )

            // 极淡的顶部微光，保持纯黑底座深邃通透（不用 blur）
            shape.fill(
                LinearGradient(
                    colors: [Color(agentPulseHex: 0xEBF2FF).opacity(0.026), Color.clear],
                    startPoint: .top,
                    endPoint: .init(x: 0.5, y: 0.35)
                )
            )

            // 悬停微亮（仅折叠态/微展态，只局部作用在此高光层）
            shape.fill(Color(agentPulseHex: 0xEBF2FF).opacity(isHovered && !expanded ? 0.04 : 0))
                .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)

            // 内容被水滴形状严密裁切，超出的部分（展开抽屉在折叠尺寸下）绝不外溢
            drawerContent(expanded: expanded, peeking: peeking, peekSize: peekSize)
                .frame(width: size.width, height: size.height, alignment: .top)
                .clipShape(shape)

            // 紧贴底边内侧极薄 2.0pt 纵向渐变反射（仅瞬态扫光期间挂载，常态零层零额外矢量裁切）
            if isSweepingRim {
                HorizonRimInnerReflectionLayer(
                    rimColor: rimTone.color,
                    horizontalPadding: expanded ? 18 : 12,
                    sweepProgress: activeSweep
                )
                .frame(width: size.width, height: size.height, alignment: .bottom)
                .clipShape(shape)
            }

            // 0.75px 细腻冷调外框描边（收起态绝不画红线）
            shape.stroke(
                PulsePalette.silkShellBorder.opacity(expanded ? 1.0 : (peeking ? 0.92 : 0.72)),
                lineWidth: 0.75
            )

            // Silk Horizon 签名底缘 1.0pt 镜面扫光与静态留韵（静置归零时完全卸载，避免高度伸缩每帧重算贝塞尔）
            if shouldRenderRimStroke {
                HorizonRimStrokeLayer(
                    topEarWidth: shape.topEarWidth,
                    bottomRadius: shape.bottomRadius,
                    rimColor: rimTone.color,
                    restingOpacity: rimTone.restingOpacity,
                    sweepProgress: activeSweep
                )
                .frame(width: size.width, height: size.height, alignment: .top)
                .animation(reduceMotion ? nil : NotchMotion.stateChange, value: rimTone)
            }
        }
        .frame(width: size.width, height: size.height, alignment: .top)
        .contentShape(shape)
        .onHover { hovering in
            isHovered = hovering
        }
    }

    // MARK: - 折叠 / 微展 / 展开内容（同一 ZStack，靠 opacity + 位移交叉过渡）

    private func drawerContent(expanded: Bool, peeking: Bool, peekSize: CGSize) -> some View {
        // 抽屉内部高度跟随内容自适应高度，不再硬编码死在 540。
        let drawerHeight = min(
            max(store.desiredExpandedHeight, NotchGeometry.minExpandedHeight),
            NotchGeometry.maxExpandedHeight
        )
        let collapsedOrPeekWidth = peeking ? peekSize.width : metrics.collapsedSize.width
        let collapsedOrPeekHeight = peeking ? peekSize.height : metrics.collapsedSize.height

        return ZStack(alignment: .top) {
            // 展开抽屉：固定 610 宽排版，内部视口一步到位（不随外框高度逐帧重排 NSScrollView），
            // 由外层 NotchShape + clipShape 在 GPU 侧丝滑伸缩揭露/收回。
            ExpandedDrawerView(
                store: store,
                metrics: metrics,
                onCollapse: toggleExpanded
            )
            .frame(width: metrics.expandedSize.width, height: drawerHeight, alignment: .top)
            .animation(nil, value: drawerHeight)
            .offset(y: (expanded || reduceMotion) ? 0 : -6)
            .scaleEffect((expanded || reduceMotion) ? 1 : 0.988, anchor: .top)
            .animation(
                reduceMotion ? nil : (expanded ? NotchMotion.panelExpand : NotchMotion.panelCollapse),
                value: expanded
            )
            .opacity(expanded ? 1 : 0)
            .animation(
                reduceMotion ? nil : (expanded ? NotchMotion.panelExpand : NotchMotion.drawerCollapseFade),
                value: expanded
            )
            .allowsHitTesting(expanded && store.isExpanded)

            // 折叠 / 微展态：只在未视觉展开时可见，随展开快速淡出，不与抽屉重叠
            VStack(spacing: 0) {
                CollapsedPillView(
                    store: store,
                    metrics: metrics,
                    isHovered: isHovered,
                    onTap: handleCollapsedOrPeekTap,
                    containerWidth: collapsedOrPeekWidth,
                    topEarInset: peeking ? 8 : NotchShape.collapsedEarWidth
                )
                .frame(width: collapsedOrPeekWidth, height: metrics.collapsedSize.height)

                if let peek = store.completionPeek ?? displayedPeek {
                    let shelfHeight = peek.isPersistentRollover
                        ? NotchGeometry.rolloverPeekShelfHeight
                        : NotchGeometry.completionPeekShelfHeight
                    CompletionPeekBarView(
                        peek: peek,
                        onTap: handleCollapsedOrPeekTap,
                        onCopyFollowUp: { store.copyCompletionPeekFollowUp() },
                        onJumpToHost: { store.jumpFromCompletionPeek() },
                        onCopyRolloverHandoff: {
                            store.copyCompletionPeekRolloverHandoff(dismissImmediately: true)
                        },
                        onDismissRolloverAfterCopy: {
                            store.dismissCompletionPeek()
                        },
                        onDismissRollover: {
                            store.dismissCompletionPeekRolloverForSession()
                        }
                    )
                    .frame(width: peekSize.width, height: shelfHeight, alignment: .top)
                    .opacity(peeking ? 1 : 0)
                    .offset(y: (peeking || reduceMotion) ? 0 : -4)
                    .allowsHitTesting(peeking)
                }
            }
            .frame(width: collapsedOrPeekWidth, height: collapsedOrPeekHeight, alignment: .top)
            .opacity(expanded ? 0 : 1)
            .allowsHitTesting(!expanded)
        }
    }

    // MARK: - 交互

    private func handleCollapsedOrPeekTap() {
        if store.completionPeek != nil {
            store.activateCompletionPeek()
        } else {
            toggleExpanded()
        }
    }

    /// 展开动作优先交给宿主（它要同步编排 NSPanel 的 frame 与 visualExpanded）。
    /// 若宿主的回调只做窗口尺寸、没有翻转 store，则在这里兜底翻转，
    /// 保证「点了没反应」永远不会发生。
    private func toggleExpanded() {
        let wasExpanded = store.isExpanded
        onToggleExpanded()
        if store.isExpanded == wasExpanded {
            store.toggleExpanded()
        }
    }
}

// MARK: - 完成微展底栏（5 秒交付速览条）

struct CompletionPeekBarView: View {
    let peek: PulseStore.CompletionPeekState
    let onTap: () -> Void
    var onCopyFollowUp: (() -> Void)? = nil
    var onJumpToHost: (() -> Void)? = nil
    var onCopyRolloverHandoff: (() -> Void)? = nil
    var onDismissRolloverAfterCopy: (() -> Void)? = nil
    var onDismissRollover: (() -> Void)? = nil

    private var statusColor: Color {
        switch peek.tone {
        case .success: return PulsePalette.emerald
        case .warn: return PulsePalette.warn
        case .failed: return PulsePalette.coral
        }
    }

    private var trimmedFollowUpPrompt: String? {
        guard let raw = peek.followUpPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    private var hasExternalUrl: Bool {
        guard let raw = peek.externalUrl?.trimmingCharacters(in: .whitespacesAndNewlines) else {
            return false
        }
        return !raw.isEmpty
    }

    private var jumpActionTitle: String {
        hasExternalUrl ? "去网页" : "去窗口"
    }

    private var jumpActionHelp: String {
        hasExternalUrl ? "在浏览器中打开对应任务页面" : "跳转到对应工具窗口"
    }

    private var canJumpToHost: Bool {
        hasExternalUrl
            || !peek.cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !peek.sessionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var resolvedRolloverCopy: SessionHygieneRolloverCopy? {
        peek.rolloverHygiene.map { SessionHygieneRolloverCopy.resolve(for: $0) }
    }

    private var resolvedRolloverTitle: String {
        if let explicit = peek.rolloverTitle?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicit.isEmpty {
            return explicit
        }
        if let copy = resolvedRolloverCopy {
            return copy.peekTitle
        }
        return "建议开新窗继续"
    }

    private var resolvedRolloverMetrics: String {
        if let explicit = peek.rolloverMetrics?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicit.isEmpty {
            return explicit
        }
        if let copy = resolvedRolloverCopy {
            return copy.metricsLine
        }
        return peek.subtitle
    }

    private var resolvedRolloverActionTitle: String {
        if let explicit = peek.rolloverActionTitle?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicit.isEmpty {
            return explicit
        }
        if let copy = resolvedRolloverCopy {
            return copy.primaryActionTitle
        }
        return "复制交接包"
    }

    private var resolvedRolloverAction: HygieneRecommendedAction {
        if let explicit = peek.rolloverRecommendedAction {
            return explicit
        }
        return resolvedRolloverCopy?.recommendedAction ?? .newSession
    }

    private var resolvedRolloverSeverity: HygieneDecisionSeverity {
        if let explicit = peek.rolloverSeverity {
            return explicit
        }
        return resolvedRolloverCopy?.severity ?? .advisory
    }

    static func autoCompactSubtitleSuffix(for receipt: AutoCompactReceipt) -> String? {
        guard receipt.tokensBefore > 0 else { return nil }
        let before = WaveTelemetryFormatter.compactWindowTokenCount(receipt.tokensBefore)
        let after = WaveTelemetryFormatter.compactWindowTokenCount(receipt.tokensAfter)
        return "已自动整理 \(before)→\(after)"
    }

    static func formattedSubtitle(for peek: PulseStore.CompletionPeekState) -> String {
        let base = peek.subtitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard peek.kind != .actionReceipt,
              peek.completedCount <= 1,
              let receipt = peek.autoCompactReceipt,
              let suffix = autoCompactSubtitleSuffix(for: receipt) else {
            return peek.subtitle
        }
        if base.isEmpty {
            return suffix
        }
        return "\(base) · \(suffix)"
    }

    var body: some View {
        VStack(spacing: 0) {
            Hairline()
                .padding(.horizontal, 20)

            if peek.kind == .actionReceipt {
                actionReceiptBody
            } else if peek.isPersistentRollover {
                VStack(spacing: 0) {
                    standardCompletionBody
                        .frame(height: NotchGeometry.completionPeekShelfHeight)

                    Hairline()
                        .padding(.horizontal, 20)

                    hygieneSuggestionAttachmentBar
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                standardCompletionBody
            }
        }
        .contentShape(Rectangle())
        .onTapGesture {
            onTap()
        }
    }

    /// 附带在完工回执底部的轻量换窗建议条：绝不替换 `standardCompletionBody`、不篡改绿灯。
    private var hygieneSuggestionAttachmentBar: some View {
        let isUrgent = resolvedRolloverSeverity == .urgent
        let isCompact = resolvedRolloverAction == .compact
        let accentColor: Color = isUrgent
            ? PulsePalette.coral
            : (isCompact ? PulsePalette.sky : PulsePalette.warn)
        let actionIcon = isCompact ? "text.badge.minus" : "doc.on.doc"

        return HStack(alignment: .center, spacing: 8) {
            Circle()
                .fill(accentColor)
                .frame(width: 5, height: 5)
                .fixedSize()

            HStack(alignment: .center, spacing: 4) {
                Text(resolvedRolloverTitle)
                    .font(NotchTypography.rowSecondaryStrong)
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .layoutPriority(1)

                if !resolvedRolloverMetrics.isEmpty && resolvedRolloverMetrics != resolvedRolloverTitle {
                    Text("· \(resolvedRolloverMetrics)")
                        .font(NotchTypography.rowSecondary)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            .help(resolvedRolloverMetrics)

            HStack(alignment: .center, spacing: 5) {
                Button {
                    onCopyRolloverHandoff?()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: actionIcon)
                            .font(.system(size: 9, weight: .semibold))
                        Text(resolvedRolloverActionTitle)
                            .font(NotchTypography.microBadgeMedium)
                            .lineLimit(1)
                    }
                    .foregroundStyle(accentColor)
                    .padding(.horizontal, 8)
                    .frame(height: 22)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(accentColor.opacity(0.12))
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .fixedSize()
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .help(resolvedRolloverMetrics)

                Button {
                    onDismissRollover?()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(PulsePalette.metaText)
                        .frame(width: 22, height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(Color(agentPulseHex: 0xEBF2FF).opacity(0.075))
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .help("本会话不再主动提示")
            }
            .fixedSize()
            .layoutPriority(1)
        }
        .padding(.horizontal, 18)
    }

    private var actionReceiptDisplayTitle: String {
        let trimmedTitle = peek.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if let badge = peek.receiptBadgeText?.trimmingCharacters(in: .whitespacesAndNewlines),
           !badge.isEmpty {
            let prefix = "\(badge) · "
            if trimmedTitle.hasPrefix(prefix) {
                let rest = String(trimmedTitle.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !rest.isEmpty {
                    return rest
                }
            }
        }
        return trimmedTitle
    }

    private var actionReceiptBody: some View {
        HStack(alignment: .center, spacing: 8) {
            Color.clear
                .frame(width: 32, height: 32)
                .overlay(alignment: .center) {
                    AgentLogoView(agentType: peek.agentType, isProcessing: false, size: 40)
                        .offset(x: -2, y: -2)
                }
                .fixedSize()

            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .center, spacing: 6) {
                    if let badge = peek.receiptBadgeText?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !badge.isEmpty {
                        Text(badge)
                            .font(NotchTypography.microBadge)
                            .foregroundStyle(statusColor)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(statusColor.opacity(0.16)))
                            .fixedSize()
                    }

                    Text(actionReceiptDisplayTitle)
                        .font(NotchTypography.compactTitle)
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Text(peek.subtitle)
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            Spacer(minLength: 6)

            if peek.tone == .failed && canJumpToHost {
                compactPeekButton(
                    title: jumpActionTitle,
                    systemImage: "arrow.up.forward",
                    foreground: PulsePalette.coral,
                    fill: PulsePalette.coral.opacity(0.12),
                    stroke: .clear,
                    horizontalPadding: 11,
                    height: 26,
                    cornerRadius: 7,
                    font: NotchTypography.rowPrimaryStrong,
                    action: { onJumpToHost?() }
                )
                .help(jumpActionHelp)
            } else {
                HStack(spacing: 3) {
                    Text("查看")
                        .font(NotchTypography.rowSecondary)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .semibold))
                }
                .foregroundStyle(PulsePalette.metaText)
                .fixedSize()
            }
        }
        .padding(.horizontal, 16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
    }

    private var standardCompletionBody: some View {
        HStack(alignment: .center, spacing: 8) {
            Color.clear
                .frame(width: 32, height: 36)
                .overlay(alignment: .center) {
                    AgentLogoView(agentType: peek.agentType, isProcessing: false, size: 44)
                        .offset(x: -2, y: -2)
                }
                .fixedSize()

            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .center, spacing: 5) {
                    Circle()
                        .fill(statusColor)
                        .frame(width: 6, height: 6)

                    Text(peek.title)
                        .font(NotchTypography.compactTitle)
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if peek.remainingBusyCount > 0 {
                        Text("· 余 \(peek.remainingBusyCount) 运行中")
                            .font(NotchTypography.rowSecondary)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.secondaryText)
                            .lineLimit(1)
                            .fixedSize()
                    }
                }

                Text(Self.formattedSubtitle(for: peek))
                    .font(NotchTypography.rowSecondary)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            if trimmedFollowUpPrompt != nil || canJumpToHost {
                Spacer(minLength: 6)

                HStack(alignment: .center, spacing: 6) {
                    if trimmedFollowUpPrompt != nil {
                        let followUpTint = peek.tone == .failed ? PulsePalette.coral : PulsePalette.warn
                        compactPeekButton(
                            title: "复制追问",
                            foreground: followUpTint,
                            fill: followUpTint.opacity(0.12),
                            stroke: .clear,
                            horizontalPadding: 11,
                            height: 26,
                            cornerRadius: 7,
                            font: NotchTypography.rowPrimaryStrong,
                            action: { onCopyFollowUp?() }
                        )
                        compactPeekButton(
                            title: jumpActionTitle,
                            systemImage: "arrow.up.forward",
                            foreground: PulsePalette.primaryText.opacity(0.92),
                            fill: Color(agentPulseHex: 0xEBF2FF).opacity(0.075),
                            stroke: .clear,
                            horizontalPadding: 12,
                            height: 26,
                            cornerRadius: 7,
                            font: NotchTypography.rowPrimaryStrong,
                            action: { onJumpToHost?() }
                        )
                        .help(jumpActionHelp)
                    } else if canJumpToHost {
                        compactPeekButton(
                            title: jumpActionTitle,
                            systemImage: "arrow.up.forward",
                            foreground: PulsePalette.primaryText.opacity(0.95),
                            fill: Color(agentPulseHex: 0xEBF2FF).opacity(0.075),
                            stroke: .clear,
                            horizontalPadding: 14,
                            height: 26,
                            cornerRadius: 7,
                            font: NotchTypography.compactTitle,
                            minWidth: 76,
                            action: { onJumpToHost?() }
                        )
                        .help(jumpActionHelp)
                    }
                }
                .fixedSize()
                .layoutPriority(1)
            }
        }
        .padding(.horizontal, 18)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
    }

    private func compactPeekButton(
        title: String,
        systemImage: String? = nil,
        foreground: Color,
        fill: Color,
        stroke: Color = .clear,
        horizontalPadding: CGFloat = 10,
        height: CGFloat = 26,
        cornerRadius: CGFloat = 7,
        font: Font = NotchTypography.rowSecondaryStrong,
        minWidth: CGFloat? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Text(title)
                    .font(font)
                    .lineLimit(1)
                if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 10, weight: .semibold))
                }
            }
            .foregroundStyle(foreground)
            .padding(.horizontal, horizontalPadding)
            .frame(minWidth: minWidth, minHeight: height, maxHeight: height)
            .background(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(fill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .stroke(stroke, lineWidth: 0.5)
            )
            .contentShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }
}

private struct HorizonRimStrokeLayer: View, Animatable {
    var topEarWidth: CGFloat
    var bottomRadius: CGFloat
    var rimColor: Color
    var restingOpacity: Double
    var sweepProgress: CGFloat

    var animatableData: CGFloat {
        get { sweepProgress }
        set { sweepProgress = newValue }
    }

    var body: some View {
        let rimShape = NotchBottomRimShape(topEarWidth: topEarWidth, bottomRadius: bottomRadius)
        let p = min(max(sweepProgress, 0), 1)
        let isSweeping = p > 0.001 && p < 0.999

        ZStack {
            if restingOpacity > 0.001 {
                rimShape
                    .stroke(
                        LinearGradient(
                            stops: [
                                .init(color: .clear, location: 0.0),
                                .init(color: rimColor.opacity(restingOpacity * 0.72), location: 0.14),
                                .init(color: rimColor.opacity(restingOpacity), location: 0.5),
                                .init(color: rimColor.opacity(restingOpacity * 0.72), location: 0.86),
                                .init(color: .clear, location: 1.0),
                            ],
                            startPoint: .leading,
                            endPoint: .trailing
                        ),
                        style: StrokeStyle(lineWidth: 1.0, lineCap: .round)
                    )
            }

            if isSweeping {
                let wave = sin(.pi * pow(Double(p), 0.72))
                let peakAlpha = 0.55 * wave
                let halfSpan = 0.5 * (1.0 - pow(1.0 - p, 2.0))
                rimShape
                    .trim(from: max(0, 0.5 - halfSpan), to: min(1, 0.5 + halfSpan))
                    .stroke(
                        LinearGradient(
                            stops: [
                                .init(color: rimColor.opacity(peakAlpha * 0.20), location: 0.0),
                                .init(color: rimColor.opacity(peakAlpha), location: 0.5),
                                .init(color: rimColor.opacity(peakAlpha * 0.20), location: 1.0),
                            ],
                            startPoint: .leading,
                            endPoint: .trailing
                        ),
                        style: StrokeStyle(lineWidth: 1.0, lineCap: .round)
                    )
            }
        }
        .allowsHitTesting(false)
    }
}

private struct HorizonRimInnerReflectionLayer: View, Animatable {
    var rimColor: Color
    var horizontalPadding: CGFloat
    var sweepProgress: CGFloat

    var animatableData: CGFloat {
        get { sweepProgress }
        set { sweepProgress = newValue }
    }

    var body: some View {
        let p = min(max(sweepProgress, 0), 1)
        let wave = (p > 0.001 && p < 0.999) ? sin(.pi * pow(Double(p), 0.72)) : 0
        let reflectionAlpha = 0.04 * wave

        VStack(spacing: 0) {
            Spacer(minLength: 0)
            if reflectionAlpha > 0.0005 {
                Rectangle()
                    .fill(
                        LinearGradient(
                            colors: [.clear, rimColor.opacity(reflectionAlpha)],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                    .frame(height: 2)
                    .padding(.horizontal, horizontalPadding)
            }
        }
        .allowsHitTesting(false)
    }
}
