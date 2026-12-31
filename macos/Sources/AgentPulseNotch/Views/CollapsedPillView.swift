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
    /// 微展态下方通知条已自带眼眸，顶部胶囊左侧不再重复渲染眼眸。
    var hideLeadingEyes: Bool = false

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
        let pillVisible = !hideLeadingEyes && !store.visualExpanded && !store.visualDndRetracted && !store.isAnimatingExpansion
        return HStack(spacing: 0) {
            if !hideLeadingEyes {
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
            }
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
        let pillVisible = !hideLeadingEyes && !store.visualExpanded && !store.visualDndRetracted && !store.isAnimatingExpansion
        return HStack(spacing: 6) {
            if !hideLeadingEyes {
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
            }
            rightStatusBadge
        }
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - 右侧极简音浪（仅在运行态呈现 5 根精致随机轨迹立柱，直观传达 processing 活性）

    private var pillIsVisible: Bool {
        !store.visualExpanded && !store.visualDndRetracted && !store.isAnimatingExpansion
    }

    private var soundwaveColor: Color {
        if isAlerting { return PulsePalette.coral }
        if isWatching { return PulsePalette.warn }
        return PulsePalette.emerald
    }

    @ViewBuilder
    private var rightStatusBadge: some View {
        if logoIsProcessing {
            OrganicSoundwaveView(
                color: soundwaveColor,
                isAnimating: true,
                isVisible: pillIsVisible,
                energetic: workerCount > 1
            )
            .help(
                isAlerting
                    ? "有文件修改冲突或异常告警 · 点击查看"
                    : (workerCount > 1
                        ? "\(workerCount) 个 AI 任务并行运行中 · 点击展开"
                        : "AI 任务运行中 · 点击展开")
            )
        }
    }
}

// MARK: - 有机不规则精致立柱音浪（零 TimelineView / 零 blur / 非机械循环）

struct OrganicSoundwaveStep: Equatable, Sendable {
    let levels: [CGFloat]
    let intervalMs: Int
    let springResponse: Double
    let springDamping: Double
}

/// 纯随机轨迹采样器：通过游走波峰 + 乐句能量起伏 + 局部异步更新 + 近期形态去重，
/// 避免所有柱子同步起落或出现可感知的机械循环周期。
struct OrganicSoundwaveSampler: Sendable {
    static let barCount = 5
    static let minLevel: CGFloat = 0.20
    static let maxLevel: CGFloat = 1.00
    static let calmStaticLevels: [CGFloat] = [0.30, 0.62, 0.90, 0.50, 0.28]

    private(set) var levels: [CGFloat]
    private var crest: Double
    private var energy: Double
    private var recentSignatures: [Int] = []

    init(initialLevels: [CGFloat] = OrganicSoundwaveSampler.calmStaticLevels) {
        if initialLevels.count == Self.barCount {
            self.levels = initialLevels
        } else {
            self.levels = Self.calmStaticLevels
        }
        self.crest = 2.0
        self.energy = 0.72
    }

    mutating func nextStep<R: RandomNumberGenerator>(
        energetic: Bool,
        using rng: inout R
    ) -> OrganicSoundwaveStep {
        // 1. 游走波峰：大概率平滑漂移，小概率随机跃迁到新的主峰，彻底打破周期感
        if Double.random(in: 0...1, using: &rng) < 0.28 {
            crest = Double.random(in: 0.0...Double(Self.barCount - 1), using: &rng)
        } else {
            let drift = Double.random(in: -1.45...1.45, using: &rng)
            crest = min(Double(Self.barCount - 1), max(0.0, crest + drift))
        }

        // 2. 乐句能量呼吸：高低潮自然错落，多任务并发时底噪略更饱满
        let energyFloor = energetic ? 0.58 : 0.44
        let targetEnergy = Double.random(in: energyFloor...1.0, using: &rng)
        energy = energy * 0.35 + targetEnergy * 0.65

        // 3. 局部错峰更新：每拍只主动驱动 2~4 根立柱，其余立柱自然回落/漂移
        var indices = Array(0..<Self.barCount)
        indices.shuffle(using: &rng)
        let activeCount = Int.random(in: 2...4, using: &rng)
        let activeSet = Set(indices.prefix(activeCount))

        var candidate = levels
        for idx in 0..<Self.barCount {
            if activeSet.contains(idx) {
                let distance = abs(Double(idx) - crest)
                let gaussian = exp(-(distance * distance) / 2.2)
                let jitter = Double.random(in: -0.22...0.26, using: &rng)
                let raw = 0.20 + energy * (0.24 + 0.62 * gaussian) + jitter
                candidate[idx] = Self.clampedLevel(CGFloat(raw))
            } else {
                let decay = Double.random(in: 0.52...0.82, using: &rng)
                let whisper = Double.random(in: 0.02...0.14, using: &rng)
                let raw = Double(levels[idx]) * decay + whisper
                candidate[idx] = Self.clampedLevel(CGFloat(raw))
            }
        }

        // 4. 反重复与最小位移护栏：杜绝连续多拍冻结或撞回近期轮廓
        let maxDelta = zip(levels, candidate).map { abs($0 - $1) }.max() ?? 0
        var sig = Self.quantizedSignature(candidate)
        if recentSignatures.contains(sig) || maxDelta < 0.16 {
            let pick = Int.random(in: 0..<Self.barCount, using: &rng)
            let flipped: CGFloat = candidate[pick] > 0.58
                ? CGFloat(Double.random(in: 0.20...0.36, using: &rng))
                : CGFloat(Double.random(in: 0.74...0.98, using: &rng))
            candidate[pick] = Self.clampedLevel(flipped)
            sig = Self.quantizedSignature(candidate)
        }

        levels = candidate
        recentSignatures.append(sig)
        if recentSignatures.count > 5 {
            recentSignatures.removeFirst(recentSignatures.count - 5)
        }

        // 5. 非节拍器抖动间隔与柔和弹簧参数，从容舒缓且无机械周期感
        let intervalMs = Int.random(in: (energetic ? 230 : 270)...(energetic ? 380 : 440), using: &rng)
        let response = Double.random(in: 0.48...0.72, using: &rng)
        let damping = Double.random(in: 0.82...0.94, using: &rng)

        return OrganicSoundwaveStep(
            levels: candidate,
            intervalMs: intervalMs,
            springResponse: response,
            springDamping: damping
        )
    }

    private static func clampedLevel(_ value: CGFloat) -> CGFloat {
        min(maxLevel, max(minLevel, value))
    }

    static func quantizedSignature(_ levels: [CGFloat]) -> Int {
        levels.reduce(0) { acc, level in
            let bucket = min(5, max(0, Int((level * 5.0).rounded())))
            return acc * 6 + bucket
        }
    }
}

/// 独立叶节点声波视图：底层由 CoreAnimation `CAGradientLayer` + `CASpringAnimation` 驱动，
/// 完全在 WindowServer 渲染服务插值，零 SwiftUI `FluidSpringAnimation` / `ResolvedGradientVector` / 逐帧 layout。
struct OrganicSoundwaveView: View {
    let color: Color
    let isAnimating: Bool
    let isVisible: Bool
    var energetic: Bool = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static let barWidth: CGFloat = 2.0
    static let barSpacing: CGFloat = 2.4
    static let maxBarHeight: CGFloat = 15.0
    static let totalWidth: CGFloat = CGFloat(OrganicSoundwaveSampler.barCount) * barWidth
        + CGFloat(OrganicSoundwaveSampler.barCount - 1) * barSpacing

    private var shouldRunDriver: Bool {
        isAnimating && isVisible && !reduceMotion
    }

    var body: some View {
        OrganicSoundwaveRepresentable(
            color: color,
            shouldAnimate: shouldRunDriver,
            energetic: energetic
        )
        .frame(width: Self.totalWidth, height: Self.maxBarHeight, alignment: .center)
        .allowsHitTesting(false)
    }
}

/// 纯 CoreAnimation 5 柱音浪宿主视图（每拍 230–440ms 仅下发一次离主线程 `CASpringAnimation`）。
final class OrganicSoundwaveNSView: NSView {
    private let barCount = OrganicSoundwaveSampler.barCount
    private let barWidth = OrganicSoundwaveView.barWidth
    private let barSpacing = OrganicSoundwaveView.barSpacing
    private let maxBarHeight = OrganicSoundwaveView.maxBarHeight

    private var barLayers: [CAGradientLayer] = []
    private var sampler = OrganicSoundwaveSampler(initialLevels: OrganicSoundwaveSampler.calmStaticLevels)
    private var rng = SystemRandomNumberGenerator()

    private var currentColor: NSColor?
    private var shouldAnimate = false
    private var energetic = false
    private var pendingStepWorkItem: DispatchWorkItem?
    private var isDriverRunning = false

    var isSchedulerActive: Bool { pendingStepWorkItem != nil }

    override var isFlipped: Bool { true }

    override var intrinsicContentSize: NSSize {
        NSSize(width: OrganicSoundwaveView.totalWidth, height: maxBarHeight)
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.masksToBounds = false
        buildBarLayers()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        pendingStepWorkItem?.cancel()
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        nil
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        super.viewWillMove(toWindow: newWindow)
        if newWindow == nil {
            stopDriver(resetToCalm: false)
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let scale = window?.backingScaleFactor {
            for bar in barLayers {
                bar.contentsScale = max(scale, 1.0)
            }
        }
        syncDriverState()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        guard let scale = window?.backingScaleFactor else { return }
        for bar in barLayers {
            bar.contentsScale = max(scale, 1.0)
        }
    }

    func apply(color: Color, shouldAnimate: Bool, energetic: Bool) {
        let resolved = NSColor(color).usingColorSpace(.sRGB) ?? NSColor(color)
        if currentColor != resolved {
            currentColor = resolved
            updateGradientColors(resolved)
        }
        self.shouldAnimate = shouldAnimate
        self.energetic = energetic
        syncDriverState()
    }

    private func buildBarLayers() {
        guard let root = layer else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for idx in 0..<barCount {
            let bar = CAGradientLayer()
            bar.anchorPoint = CGPoint(x: 0.5, y: 0.5)
            bar.startPoint = CGPoint(x: 0.5, y: 0.0)
            bar.endPoint = CGPoint(x: 0.5, y: 1.0)
            bar.locations = [0.0, 0.5, 1.0]
            bar.cornerRadius = barWidth / 2.0
            bar.masksToBounds = true
            let xCenter = barWidth / 2.0 + CGFloat(idx) * (barWidth + barSpacing)
            bar.position = CGPoint(x: xCenter, y: maxBarHeight / 2.0)
            let calm = OrganicSoundwaveSampler.calmStaticLevels[idx]
            bar.bounds = CGRect(x: 0, y: 0, width: barWidth, height: maxBarHeight * calm)
            bar.opacity = Float(0.56 + 0.44 * Double(calm))
            root.addSublayer(bar)
            barLayers.append(bar)
        }
        CATransaction.commit()
    }

    private func updateGradientColors(_ baseColor: NSColor) {
        let cgBase = baseColor.cgColor
        let baseAlpha = cgBase.alpha
        let core = cgBase.copy(alpha: baseAlpha) ?? cgBase
        let tip = cgBase.copy(alpha: baseAlpha * 0.72) ?? cgBase
        let stops: [CGColor] = [tip, core, tip]

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for bar in barLayers {
            bar.colors = stops
        }
        CATransaction.commit()
    }

    private func syncDriverState() {
        let active = shouldAnimate && window != nil
        if active {
            guard !isDriverRunning else { return }
            isDriverRunning = true
            scheduleNextStep(delayMs: 0)
        } else {
            stopDriver(resetToCalm: true)
        }
    }

    private func stopDriver(resetToCalm: Bool) {
        pendingStepWorkItem?.cancel()
        pendingStepWorkItem = nil
        isDriverRunning = false
        guard resetToCalm else {
            for bar in barLayers {
                bar.removeAllAnimations()
            }
            return
        }
        applyStaticLevels(OrganicSoundwaveSampler.calmStaticLevels)
        sampler = OrganicSoundwaveSampler(initialLevels: OrganicSoundwaveSampler.calmStaticLevels)
    }

    private func applyStaticLevels(_ levels: [CGFloat]) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for (idx, bar) in barLayers.enumerated() {
            bar.removeAllAnimations()
            let raw = idx < levels.count ? levels[idx] : OrganicSoundwaveSampler.minLevel
            let clamped = min(OrganicSoundwaveSampler.maxLevel, max(OrganicSoundwaveSampler.minLevel, raw))
            bar.bounds = CGRect(x: 0, y: 0, width: barWidth, height: maxBarHeight * clamped)
            bar.opacity = Float(0.56 + 0.44 * Double(clamped))
        }
        CATransaction.commit()
    }

    private func scheduleNextStep(delayMs: Int) {
        pendingStepWorkItem?.cancel()
        let workItem = DispatchWorkItem { [weak self] in
            self?.performStep()
        }
        pendingStepWorkItem = workItem
        if delayMs <= 0 {
            DispatchQueue.main.async(execute: workItem)
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: workItem)
        }
    }

    private func performStep() {
        pendingStepWorkItem = nil
        guard isDriverRunning, shouldAnimate, window != nil else {
            stopDriver(resetToCalm: true)
            return
        }

        let step = sampler.nextStep(energetic: energetic, using: &rng)
        let omega = (2.0 * Double.pi) / max(0.15, step.springResponse)
        let stiffness = CGFloat(omega * omega)
        let damping = CGFloat(2.0 * step.springDamping * omega)

        var currentHeights: [CGFloat] = []
        var currentOpacities: [Float] = []
        currentHeights.reserveCapacity(barLayers.count)
        currentOpacities.reserveCapacity(barLayers.count)
        for bar in barLayers {
            let live = bar.presentation()
            currentHeights.append((live?.bounds ?? bar.bounds).height)
            currentOpacities.append(live?.opacity ?? bar.opacity)
        }

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for (idx, bar) in barLayers.enumerated() {
            let raw = idx < step.levels.count ? step.levels[idx] : OrganicSoundwaveSampler.minLevel
            let clamped = min(OrganicSoundwaveSampler.maxLevel, max(OrganicSoundwaveSampler.minLevel, raw))
            let targetHeight = maxBarHeight * clamped
            let targetOpacity = Float(0.56 + 0.44 * Double(clamped))

            bar.bounds = CGRect(x: 0, y: 0, width: barWidth, height: targetHeight)
            bar.opacity = targetOpacity

            let heightAnim = CASpringAnimation(keyPath: "bounds.size.height")
            heightAnim.fromValue = currentHeights[idx]
            heightAnim.toValue = targetHeight
            heightAnim.mass = 1.0
            heightAnim.stiffness = stiffness
            heightAnim.damping = damping
            heightAnim.duration = heightAnim.settlingDuration
            heightAnim.isRemovedOnCompletion = true
            bar.add(heightAnim, forKey: "height")

            let opacityAnim = CASpringAnimation(keyPath: "opacity")
            opacityAnim.fromValue = currentOpacities[idx]
            opacityAnim.toValue = targetOpacity
            opacityAnim.mass = 1.0
            opacityAnim.stiffness = stiffness
            opacityAnim.damping = damping
            opacityAnim.duration = opacityAnim.settlingDuration
            opacityAnim.isRemovedOnCompletion = true
            bar.add(opacityAnim, forKey: "opacity")
        }
        CATransaction.commit()

        scheduleNextStep(delayMs: step.intervalMs)
    }
}

private struct OrganicSoundwaveRepresentable: NSViewRepresentable {
    let color: Color
    let shouldAnimate: Bool
    let energetic: Bool

    func makeNSView(context: Context) -> OrganicSoundwaveNSView {
        let view = OrganicSoundwaveNSView(
            frame: NSRect(
                x: 0,
                y: 0,
                width: OrganicSoundwaveView.totalWidth,
                height: OrganicSoundwaveView.maxBarHeight
            )
        )
        view.apply(color: color, shouldAnimate: shouldAnimate, energetic: energetic)
        return view
    }

    func updateNSView(_ nsView: OrganicSoundwaveNSView, context: Context) {
        nsView.apply(color: color, shouldAnimate: shouldAnimate, energetic: energetic)
    }
}
