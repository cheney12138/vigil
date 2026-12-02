import AppKit
import Foundation
import Observation

// ============================================================================
// PulseStore — single source of truth for the notch UI.
// ----------------------------------------------------------------------------
// Consumes the daemon's NDJSON stream via `PulseSocketClient` and exposes a
// display-ready, main-actor-isolated state surface: sessions (sorted by recency),
// selection with automatic fallback, connection status, expanded/collapsed flag
// and transient toasts.
//
// Everything the SwiftUI layer needs is observable through `Observation`
// (`@Observable`), so views can read properties directly inside `body` without
// `@ObservedObject` plumbing.
// ============================================================================

public enum DrawerMode: String, Sendable, Equatable {
    case runtime
    case assets
}

@MainActor
@Observable
public final class PulseStore {

    // MARK: - 主动告警冒泡横幅

    /// 收起态从刘海下方「滴」出来的一条告警胶囊（卡住 / 报错循环 / 等待确认）。
    /// 只在用户没收起时捕捉一次，6 秒后自动收回；点击直达对应项目。
    public struct AlertBannerState: Equatable, Sendable {
        public let id: String
        public let workspaceId: String
        public let projectName: String
        public let message: String
        public let isCritical: Bool
        /// v0.9：这条冒泡是不是「交互请求」（权限确认 / 等待选择）。
        /// 交互冒泡常驻到用户处理或请求过期，不参与 6 秒自动收回。
        public let isInteraction: Bool
        /// 交互冒泡对应的请求 id（普通告警为 nil）。
        public let requestId: String?

        public init(
            id: String,
            workspaceId: String,
            projectName: String,
            message: String,
            isCritical: Bool,
            isInteraction: Bool = false,
            requestId: String? = nil
        ) {
            self.id = id
            self.workspaceId = workspaceId
            self.projectName = projectName
            self.message = message
            self.isCritical = isCritical
            self.isInteraction = isInteraction
            self.requestId = requestId
        }
    }

    /// 当前正在冒泡的告警（nil = 不冒泡）。
    public var transientAlertBanner: AlertBannerState?

    // MARK: - Observable state

    /// All live sessions, most recently active first.
    public var sessions: [LiveSessionSnapshot] = []
    /// 项目级工作区（v0.5）：同一目录的多个会话折叠成一个干净 Tab。
    /// 旧版 daemon 不发该字段，此时保持空数组，UI 优雅回落原来的会话切换条。
    public var workspaces: [WorkspaceSummary] = []
    public var selectedWorkspaceId: String?
    public var selectedSessionId: String?
    public var isConnected: Bool = false
    public var isExpanded: Bool = false
    /// 视觉展开态：由 `NotchPanelController` 在窗口尺寸切换到位后的下一帧驱动，
    /// 用于把「NSPanel 几何」与「SwiftUI 水滴形变」解耦成两阶段编排。
    /// `isExpanded` 是逻辑意图（谁该展开），`visualExpanded` 是绘制指令（此刻长多大）。
    public var visualExpanded: Bool = false
    /// 开发调试常驻开关：开启后点击窗口外部不会自动收起。
    public var isPinned: Bool = UserDefaults.standard.bool(forKey: "AgentPulse.isPinned")
    /// 展开态内容自适应高度：由 `ExpandedDrawerView` 实测内容自然高度后回调，
    /// 面板与岛体据此伸缩底边（顶边永远贴死屏幕顶部）。
    public var desiredExpandedHeight: CGFloat = NotchGeometry.expandedSize.height
    public var toastMessage: String?
    public var socketPath: String
    /// 守护进程侧的 LLM 用量与缓存审计（旧版 daemon 不发送时为 nil）。
    public var llmUsage: LlmUsageSummary?
    /// 守护进程统一下发的刘海折叠态 SSOT（旧版 daemon 不发送时为 nil）。
    public var notchState: NotchPillState?

    /// v0.9：排队等待用户处理的交互请求（权限确认 / 单选多选问答）。
    /// 卡片的展示顺序会在视图层再按「当前选中项目优先」排一次。
    public var pendingInteractions: [InteractionRequest] = []
    /// 用户点收起态交互冒泡直达时，交互卡默认翻到这一条（用户可以再手动切）。
    public var focusedInteractionRequestId: String?

    /// SmartFlow 经验沉淀工坊状态。
    public var drawerMode: DrawerMode = .runtime
    public var assetCandidates: [AssetCandidate] = []
    public var selectedAssetScope: String = "all"
    public var inFlightAssetIds: Set<String> = []

    // MARK: - Private wiring

    @ObservationIgnored private let client: PulseSocketClient
    @ObservationIgnored private var isRunning = false
    @ObservationIgnored private var toastGeneration = 0
    @ObservationIgnored private var toastTask: Task<Void, Never>?
    /// 已经冒过泡 / 已经展开展示过的告警指纹，避免同一条报错反复弹。
    @ObservationIgnored private var seenAlertBannerIds: Set<String> = []
    @ObservationIgnored private var alertBannerGeneration = 0
    @ObservationIgnored private var alertBannerTask: Task<Void, Never>?
    /// 告警冒泡横幅的停留时长（6 秒后自动收回）。
    private static let alertBannerLingerSeconds: Double = 6
    /// 待处理交互请求的过期清扫间隔（秒）：避免一张早已超时的卡一直钉在岛上。
    private static let interactionSweepIntervalSeconds: Double = 5
    @ObservationIgnored private var interactionSweepTask: Task<Void, Never>?
    /// 是否由新到达的交互请求自动展开（仅自动展开且未钉住时，全部处理完才自动收起）。
    @ObservationIgnored private var autoExpandedForInteraction = false
    /// 已经触发过自动展开逻辑的交互请求 ID，防止快照重发同一请求时强行抢回展开态。
    @ObservationIgnored private var seenInteractionIds: Set<String> = []

    // MARK: - Init

    public init(
        socketPath: String = PulseSocketClient.defaultSocketPath(),
        client: PulseSocketClient? = nil
    ) {
        self.socketPath = socketPath
        self.client = client ?? PulseSocketClient(socketPath: socketPath)
    }

    // MARK: - Connection lifecycle

    public func start() {
        guard !isRunning else { return }
        isRunning = true
        client.start(
            onMessage: { [weak self] message in
                Task { @MainActor [weak self] in
                    self?.handle(message)
                }
            },
            onStatusChange: { [weak self] connected in
                Task { @MainActor [weak self] in
                    self?.isConnected = connected
                    if !connected {
                        self?.notchState = nil
                        self?.inFlightAssetIds.removeAll()
                    }
                }
            }
        )
        client.send(.getSnapshot)
    }

    public func stop() {
        guard isRunning else { return }
        isRunning = false
        client.stop()
        isConnected = false
        notchState = nil
        inFlightAssetIds.removeAll()
    }

    /// Re-requests a full snapshot from the daemon (cheap reconciliation path).
    public func refreshSnapshot() {
        client.send(.getSnapshot)
    }

    /// Immediately recovers the daemon socket and prunes expired interactions on system/screen wake.
    public func handleSystemWake() {
        AppTraceRecorder.shared.record("system_wake_reconnect")
        client.reconnectOrPing()
        pruneExpiredInteractions()
    }

    // MARK: - UI intents

    public func toggleExpanded() {
        setExpanded(!isExpanded)
    }

    public func setExpanded(_ expanded: Bool) {
        guard isExpanded != expanded else { return }
        isExpanded = expanded
        // 展开后卡片里本来就能看到告警，冒泡胶囊立即收回，不和抽屉重复刷屏。
        if expanded {
            pruneExpiredInteractions()
            dismissTransientAlertBanner()
        } else {
            autoExpandedForInteraction = false
            // 收起回刘海：还有没处理的交互请求，就把那枚常驻冒泡重新滴出来。
            syncInteractionBanner()
        }
    }

    public func togglePinned() {
        setPinned(!isPinned)
    }

    public func setPinned(_ pinned: Bool) {
        guard isPinned != pinned else { return }
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "toggle_pinned", "pinned": pinned ? "true" : "false"]
        )
        isPinned = pinned
        UserDefaults.standard.set(pinned, forKey: "AgentPulse.isPinned")
        if pinned {
            autoExpandedForInteraction = false
            if !isExpanded {
                setExpanded(true)
            }
        }
        showToast(pinned ? "已钉住常驻（移开鼠标不收起）" : "已取消钉住")
    }

    public func selectSession(_ sessionId: String) {
        guard sessions.contains(where: { $0.sessionId == sessionId }) else { return }
        selectedSessionId = sessionId
        // 点击会话时让工作区 Tab 跟着走，避免「Tab 指着 A、内容却是 B」。
        if let owner = workspaces.first(where: { workspaceContains($0, sessionId: sessionId) }) {
            selectedWorkspaceId = owner.id
        }
    }

    /// 切换项目工作区：同时把细粒度选择对齐到该项目的主会话。
    public func selectWorkspace(_ workspaceId: String) {
        guard let workspace = workspaces.first(where: { $0.id == workspaceId }) else { return }
        selectedWorkspaceId = workspace.id
        let primary = workspace.primarySessionId
        if !primary.isEmpty, sessions.contains(where: { $0.sessionId == primary }) {
            selectedSessionId = primary
        }
    }

    /// 内容高度回调入口：钳制到合法区间，且只在变化 ≥ 4pt 时写入，
    /// 防止亚像素抖动把「测量 → 改窗口高度 → 再测量」变成死循环。
    public func updateDesiredExpandedHeight(_ rawHeight: CGFloat) {
        guard rawHeight.isFinite else { return }
        let clamped = min(
            max(rawHeight, NotchGeometry.minExpandedHeight),
            NotchGeometry.maxExpandedHeight
        )
        guard abs(clamped - desiredExpandedHeight) >= 4 else { return }
        desiredExpandedHeight = clamped
    }

    public func requestDiagnose(sessionId: String, episodeId: String? = nil, turnId: String? = nil) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: ["action": "request_diagnose", "sessionId": sessionId]
        )
        client.send(.requestDiagnose(sessionId: sessionId, episodeId: episodeId, turnId: turnId))
        showToast(turnId == nil ? "已请求 DeepSeek 生成叙事…" : "已请求 DeepSeek 生成轮次叙事…")
    }

    public func copyToClipboard(_ text: String, toast: String = "已复制到剪贴板") {
        guard !text.isEmpty else { return }
        AppTraceRecorder.shared.record("user_action", data: ["action": "copy_to_clipboard"])
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
        showToast(toast)
    }

    // MARK: - SmartFlow 经验沉淀工坊

    public struct AssetScopeTab: Identifiable, Equatable {
        public let id: String
        public let label: String
        public let count: Int
    }

    public var pendingAssetCount: Int { assetCandidates.count }

    public var filteredAssetCandidates: [AssetCandidate] {
        switch selectedAssetScope {
        case "all":
            guard let activeProject = selectedWorkspace?.projectName, !activeProject.isEmpty else {
                return assetCandidates
            }
            let prioritized = assetCandidates.filter { $0.scope != "global" && $0.projectName == activeProject }
            guard !prioritized.isEmpty else { return assetCandidates }
            let rest = assetCandidates.filter { !($0.scope != "global" && $0.projectName == activeProject) }
            return prioritized + rest
        case "global":
            return assetCandidates.filter { $0.scope == "global" }
        default:
            return assetCandidates.filter { $0.projectName == selectedAssetScope && $0.scope != "global" }
        }
    }

    public var assetScopeTabs: [AssetScopeTab] {
        var tabs: [AssetScopeTab] = [
            AssetScopeTab(id: "all", label: "全部", count: assetCandidates.count)
        ]

        var globalCount = 0
        var projectCounts: [String: Int] = [:]
        for candidate in assetCandidates {
            if candidate.scope == "global" {
                globalCount += 1
            } else if !candidate.projectName.isEmpty {
                projectCounts[candidate.projectName, default: 0] += 1
            }
        }

        let activeProject = selectedWorkspace?.projectName
        if let activeProject, let count = projectCounts[activeProject], count > 0 {
            tabs.append(AssetScopeTab(id: activeProject, label: activeProject, count: count))
        }

        if globalCount > 0 {
            tabs.append(AssetScopeTab(id: "global", label: "全局通用", count: globalCount))
        }

        let remainingProjects = projectCounts
            .filter { $0.key != activeProject && $0.value > 0 }
            .sorted { lhs, rhs in
                if lhs.value == rhs.value { return lhs.key < rhs.key }
                return lhs.value > rhs.value
            }

        for (project, count) in remainingProjects {
            tabs.append(AssetScopeTab(id: project, label: project, count: count))
        }

        return tabs
    }

    public func setDrawerMode(_ mode: DrawerMode) {
        guard drawerMode != mode else { return }
        drawerMode = mode
        if mode == .assets {
            if selectedAssetScope == "all",
               let activeProject = selectedWorkspace?.projectName,
               !activeProject.isEmpty,
               assetCandidates.contains(where: { $0.scope != "global" && $0.projectName == activeProject }) {
                selectedAssetScope = activeProject
            } else if !assetScopeTabs.contains(where: { $0.id == selectedAssetScope }) {
                selectedAssetScope = "all"
            }
        }
    }

    public func toggleDrawerMode() {
        setDrawerMode(drawerMode == .runtime ? .assets : .runtime)
    }

    public func selectAssetScope(_ scopeId: String) {
        if scopeId == "all" || assetScopeTabs.contains(where: { $0.id == scopeId }) {
            selectedAssetScope = scopeId
        } else {
            selectedAssetScope = "all"
        }
    }

    public func submitAssetDecision(
        candidateId: String,
        action: AssetDecisionAction,
        targetOptionId: String? = nil
    ) {
        guard !inFlightAssetIds.contains(candidateId) else { return }
        var traceData: [String: String] = [
            "action": "submit_asset_decision",
            "candidateId": candidateId,
            "decision": action.rawValue,
        ]
        if let targetOptionId {
            traceData["targetOptionId"] = targetOptionId
        }
        AppTraceRecorder.shared.record("user_action", data: traceData)
        inFlightAssetIds.insert(candidateId)
        client.send(
            .assetDecision(
                AssetDecisionRequest(
                    candidateId: candidateId,
                    action: action,
                    targetOptionId: targetOptionId
                )
            )
        )
    }

    public func applyAssetCandidatesUpdate(
        _ candidates: [AssetCandidate],
        lastDecision: AssetDecisionResult? = nil
    ) {
        assetCandidates = candidates
        let validIds = Set(candidates.map(\.id))
        inFlightAssetIds = inFlightAssetIds.intersection(validIds)
        if let decidedId = lastDecision?.candidateId {
            inFlightAssetIds.remove(decidedId)
        }
        if selectedAssetScope != "all", filteredAssetCandidates.isEmpty {
            selectedAssetScope = "all"
        }
        if let decision = lastDecision, !decision.message.isEmpty {
            showToast(decision.message)
        }
    }

    // MARK: - v0.9 交互请求（权限确认 / 单选多选问答）

    /// 把用户在灵动岛上的裁决回给 daemon，并乐观地把卡片从队列里摘掉。
    /// - `fallbackNative`：交回原窗口处理，只给一枚轻量 Toast，不假装「已处理」。
    public func respondToInteraction(_ response: InteractionResponse) {
        AppTraceRecorder.shared.record(
            "user_action",
            data: [
                "action": "respond_to_interaction",
                "interactionAction": response.action.rawValue,
                "requestId": response.requestId,
            ]
        )
        client.send(.interactionResponse(response))
        pendingInteractions.removeAll { $0.requestId == response.requestId }
        if focusedInteractionRequestId == response.requestId { focusedInteractionRequestId = nil }
        if transientAlertBanner?.requestId == response.requestId {
            dismissTransientAlertBanner()
        }
        autoCollapseIfInteractionsCleared()
        syncInteractionBanner()
        if response.action == .fallbackNative {
            showToast("已交回原窗口处理")
        }
    }

    /// 当前选中项目下的待处理交互（没有就回落整队）。卡片 pager 与冒泡共用这个口径。
    public var pendingInteractionsForSelectedWorkspace: [InteractionRequest] {
        guard let workspace = selectedWorkspace else { return pendingInteractions }
        let matched = pendingInteractions.filter { Self.interaction($0, belongsTo: workspace) }
        return matched.isEmpty ? pendingInteractions : matched
    }

    /// 过期请求清扫（显示时 / 每 5 秒各做一次，绝不让僵尸卡片长期占位）。
    public func pruneExpiredInteractions() {
        guard !pendingInteractions.isEmpty else { return }
        let alive = pendingInteractions.filter { !$0.isExpired() }
        guard alive.count != pendingInteractions.count else { return }
        pendingInteractions = alive
        autoCollapseIfInteractionsCleared()
        syncInteractionBanner()
    }

    /// 收到 `interaction_prompt`：按 requestId 去重插入（daemon 重发同一请求不重复弹卡）。
    public func enqueueInteraction(_ request: InteractionRequest) {
        pendingInteractions.removeAll { $0.requestId == request.requestId }
        if !request.isExpired() {
            pendingInteractions.append(request)
            handleNewPendingInteractions([request])
        }
        autoCollapseIfInteractionsCleared()
        syncInteractionBanner()
    }

    /// 收到 `interaction_resolved`：卡片立即消失；最后一张处理完时冒泡一并收回。
    public func removeInteraction(_ requestId: String) {
        guard !requestId.isEmpty else { return }
        pendingInteractions.removeAll { $0.requestId == requestId }
        if focusedInteractionRequestId == requestId { focusedInteractionRequestId = nil }
        if transientAlertBanner?.requestId == requestId {
            dismissTransientAlertBanner()
        }
        autoCollapseIfInteractionsCleared()
        syncInteractionBanner()
    }

    /// 对从未见过且未过期的交互请求，立即聚焦对应工作区并自动展开灵动岛。
    private func handleNewPendingInteractions(_ newRequests: [InteractionRequest]) {
        let fresh = newRequests.filter { !$0.isExpired() && !seenInteractionIds.contains($0.requestId) }
        guard !fresh.isEmpty else { return }

        if seenInteractionIds.count > 200 {
            seenInteractionIds = Set(pendingInteractions.map(\.requestId))
        }
        for request in fresh {
            seenInteractionIds.insert(request.requestId)
        }

        let lead = fresh[0]
        focusedInteractionRequestId = lead.requestId
        if let workspace = workspaces.first(where: { Self.interaction(lead, belongsTo: $0) }) {
            selectWorkspace(workspace.id)
        }

        if !isExpanded {
            autoExpandedForInteraction = true
            setExpanded(true)
        }
    }

    /// 当待处理交互全部清空且当前是由交互自动展开（未钉住）时，自动收起灵动岛。
    private func autoCollapseIfInteractionsCleared() {
        pruneExpiredInteractionsShallow()
        guard pendingInteractions.isEmpty, autoExpandedForInteraction, !isPinned else { return }
        autoExpandedForInteraction = false
        setExpanded(false)
    }

    /// 交互冒泡的唯一入口：»有请求 + 收起态« 时常驻冒泡；其余情况不冒。
    private func syncInteractionBanner() {
        pruneExpiredInteractionsShallow()

        guard !pendingInteractions.isEmpty else {
            if transientAlertBanner?.isInteraction == true { dismissTransientAlertBanner() }
            interactionSweepTask?.cancel()
            interactionSweepTask = nil
            return
        }

        startInteractionSweepIfNeeded()

        // 展开态：置顶交互卡就在眼前，不再用冒泡重复刷屏。
        guard !isExpanded else { return }
        guard let request = preferredInteractionRequest() else { return }
        presentInteractionBanner(for: request)
    }

    /// 与 `pruneExpiredInteractions` 同口径，但不递归回调（供 sync 内部使用）。
    private func pruneExpiredInteractionsShallow() {
        guard !pendingInteractions.isEmpty else { return }
        let alive = pendingInteractions.filter { !$0.isExpired() }
        guard alive.count != pendingInteractions.count else { return }
        pendingInteractions = alive
    }

    /// 冒泡优先选中的项目里的请求，其次队列里的第一条。
    private func preferredInteractionRequest() -> InteractionRequest? {
        guard !pendingInteractions.isEmpty else { return nil }
        if let bannerRequestId = transientAlertBanner?.requestId,
           let existing = pendingInteractions.first(where: { $0.requestId == bannerRequestId }) {
            return existing
        }
        if let workspace = selectedWorkspace,
           let matched = pendingInteractions.first(where: { Self.interaction($0, belongsTo: workspace) }) {
            return matched
        }
        return pendingInteractions.first
    }

    /// 常驻交互冒泡：不设 6 秒自动清除，一直滴到用户处理或请求过期。
    private func presentInteractionBanner(for request: InteractionRequest) {
        let banner = AlertBannerState(
            id: "interaction:\(request.requestId)",
            workspaceId: workspaceId(for: request),
            projectName: request.displayProjectName,
            message: request.kind == .permission ? "✋ 权限确认" : "✋ 等待选择",
            isCritical: false,
            isInteraction: true,
            requestId: request.requestId
        )
        // 已经在冒同一张请求：不重复写 state（避免每次快照都无谓触发重绘）。
        guard transientAlertBanner != banner else { return }
        alertBannerGeneration += 1
        alertBannerTask?.cancel()
        alertBannerTask = nil
        transientAlertBanner = banner
    }

    /// 请求归属的项目：按 cwd / 项目名对齐，对不上就留空（只说事，不乱跳项目）。
    private func workspaceId(for request: InteractionRequest) -> String {
        if let matched = workspaces.first(where: { Self.interaction(request, belongsTo: $0) }) {
            return matched.id
        }
        return ""
    }

    private static func interaction(_ request: InteractionRequest, belongsTo workspace: WorkspaceSummary) -> Bool {
        if !request.cwd.isEmpty, request.cwd == workspace.cwd { return true }
        let project = request.displayProjectName
        return !project.isEmpty && project == workspace.projectName
    }

    /// 每 5 秒扫一次过期请求（只在真有请求时跑，处理完自动停）。
    private func startInteractionSweepIfNeeded() {
        guard interactionSweepTask == nil, !pendingInteractions.isEmpty else { return }
        interactionSweepTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(
                    nanoseconds: UInt64(Self.interactionSweepIntervalSeconds * 1_000_000_000)
                )
                guard let self, !Task.isCancelled else { return }
                guard !self.pendingInteractions.isEmpty else {
                    self.interactionSweepTask = nil
                    return
                }
                self.pruneExpiredInteractions()
            }
        }
    }

    // MARK: - Derived state

    public var topLevelSessions: [LiveSessionSnapshot] {
        sessions.filter { $0.parentSessionId == nil }
    }

    public func childSessions(of parentId: String) -> [LiveSessionSnapshot] {
        sessions.filter { $0.parentSessionId == parentId }
    }

    public var selectedSession: LiveSessionSnapshot? {
        guard let selectedSessionId else { return nil }
        return sessions.first { $0.sessionId == selectedSessionId }
    }

    public var selectedWorkspace: WorkspaceSummary? {
        guard let selectedWorkspaceId else { return nil }
        return workspaces.first { $0.id == selectedWorkspaceId }
    }

    /// 全局面板里真正在跑的 worker 总数：优先使用 daemon 下发的 SSOT `notchState.activeTaskCount`，
    /// 其次严格从 `workspaces` 聚合（绝不越过 workspaces 读 raw sessions），
    /// 仅在旧版 daemon 没有 workspaces 时回落到会话级忙碌计数。
    public var activeWorkerCount: Int {
        if let notch = notchState {
            return notch.activeTaskCount
        }
        if !workspaces.isEmpty {
            return workspaces.reduce(0) { $0 + ($1.isBusy ? max(1, $1.activeWorkerCount) : 0) }
        }
        return sessions.reduce(into: 0) { count, session in
            if session.liveState.isBusy { count += 1 }
        }
    }

    public var overallHealth: HealthLevel {
        var worst = HealthLevel.healthy
        for session in sessions {
            switch session.projection.health {
            case .alert:
                return .alert
            case .watch:
                worst = .watch
            case .healthy:
                continue
            }
        }
        return worst
    }

    public var activeSessionCount: Int {
        sessions.reduce(into: 0) { count, session in
            if session.isActive { count += 1 }
        }
    }

    // MARK: - Message handling

    public func handle(_ message: IpcServerMessage) {
        switch message {
        case let .snapshot(incoming, incomingWorkspaces, usage, incomingInteractions, incomingNotch, _):
            applySnapshot(
                sessions: incoming,
                workspaces: incomingWorkspaces,
                llmUsage: usage,
                pendingInteractions: incomingInteractions,
                notch: incomingNotch
            )

        case let .sessionUpdate(session, incomingWorkspaces, usage, incomingNotch, _):
            if let index = sessions.firstIndex(where: { $0.sessionId == session.sessionId }) {
                sessions[index] = session
            } else {
                sessions.append(session)
            }
            if let incomingWorkspaces { workspaces = incomingWorkspaces }
            if let usage { llmUsage = usage }
            if let incomingNotch { notchState = incomingNotch }
            sessions = Self.sortedByRecency(sessions)
            if selectedSessionId == nil {
                selectedSessionId = session.sessionId
            }
            reconcileWorkspaceSelection()
            reconcileSelection()
            evaluateAlertBanners()

        case let .sessionRemoved(sessionId, incomingWorkspaces, incomingNotch, _):
            sessions.removeAll { $0.sessionId == sessionId }
            if let incomingWorkspaces {
                workspaces = incomingWorkspaces
            } else {
                // 老版 daemon 不随移除消息带工作区：把指向该会话的旧波次清掉，
                // 避免 Tab 里残留一个永远点不开的项目。
                workspaces = workspaces.filter { $0.primarySessionId != sessionId }
            }
            if let incomingNotch { notchState = incomingNotch }
            if selectedSessionId == sessionId {
                selectedSessionId = nil
            }
            reconcileWorkspaceSelection()
            reconcileSelection()

        case let .error(text, _):
            showToast("Daemon 报错：\(text)")

        case let .interactionPrompt(request, _):
            enqueueInteraction(request)

        case let .interactionResolved(requestId, _, _):
            removeInteraction(requestId)

        case let .assetCandidatesUpdate(candidates, lastDecision, _):
            applyAssetCandidatesUpdate(candidates, lastDecision: lastDecision)

        case .ack, .pong:
            break
        }
    }

    public func applySnapshot(
        sessions incoming: [LiveSessionSnapshot],
        workspaces incomingWorkspaces: [WorkspaceSummary]? = nil,
        llmUsage usage: LlmUsageSummary? = nil,
        pendingInteractions incomingInteractions: [InteractionRequest]? = nil,
        notch incomingNotch: NotchPillState? = nil
    ) {
        sessions = Self.sortedByRecency(incoming)
        if let incomingWorkspaces { workspaces = incomingWorkspaces }
        if let usage { llmUsage = usage }
        notchState = incomingNotch
        // v0.9：daemon 主动下发待处理队列时以它为准（重连 / 重放后的唯一真源）；
        // 旧版 daemon 不发该字段 → 保留本地队列，只做一次过期清扫。
        if let incomingInteractions {
            pendingInteractions = incomingInteractions.filter { !$0.isExpired() }
        }
        reconcileWorkspaceSelection()
        reconcileSelection()
        evaluateAlertBanners()
        if let incomingInteractions {
            handleNewPendingInteractions(incomingInteractions)
        }
        autoCollapseIfInteractionsCleared()
        syncInteractionBanner()
    }

    // MARK: - 主动告警冒泡横幅

    /// 每次快照 / 流式更新后重新挑一遍「值得把用户叫回来」的新告警。
    /// - 已经在卡片里看得到的（展开态）只记账不打扰；
    /// - 同一条告警（工作区 + 波次 + 文案指纹）只冒一次；
    /// - 同时出现多条时优先报「关键」的，同级取最新开始的波次。
    private func evaluateAlertBanners() {
        guard !workspaces.isEmpty else { return }

        // 1) 收集当前所有活跃告警（带指纹）。
        var active: [(wave: WorkWave, fingerprint: String, signal: AlertSignal, workspaceId: String, projectName: String)] = []
        for workspace in workspaces {
            for wave in workspace.waves {
                guard let signal = alertBannerSignal(for: wave, in: workspace) else { continue }
                active.append(
                    (
                        wave: wave,
                        fingerprint: "\(workspace.id)|\(wave.id)|\(signal.message)",
                        signal: signal,
                        workspaceId: workspace.id,
                        projectName: workspace.projectName
                    )
                )
            }
        }

        let activeFingerprints = Set(active.map(\.fingerprint))
        let seenBefore = seenAlertBannerIds
        // 告警消失后指纹跟着失效：同一个波次恢复后再次卡住 / 报错，还能重新冒一次泡。
        seenAlertBannerIds = activeFingerprints

        // 2) 只冒「没见过」的那一条；同时出现多条时优先报关键的，同级取最新开始的波次。
        var candidate: AlertBannerState?
        var candidateStartedAt = -Double.greatestFiniteMagnitude

        for item in active {
            guard !seenBefore.contains(item.fingerprint) else { continue }

            // 展开态卡片里本来就能看到，只记账不打扰。
            guard !isExpanded, transientAlertBanner == nil else { continue }

            let state = AlertBannerState(
                id: item.fingerprint,
                workspaceId: item.workspaceId,
                projectName: item.projectName,
                message: item.signal.message,
                isCritical: item.signal.isCritical
            )
            let currentIsCritical = candidate?.isCritical ?? false
            let isBetter = candidate == nil
                || (state.isCritical && !currentIsCritical)
                || (state.isCritical == currentIsCritical && item.wave.startedAt > candidateStartedAt)
            if isBetter {
                candidate = state
                candidateStartedAt = item.wave.startedAt
            }
        }

        if let candidate { presentAlertBanner(candidate) }
    }

    /// 一条波次是否值得冒泡，以及冒什么文案。
    /// 优先用 daemon 下发的 `activeAlertBanner`（带报错首行这种人话），
    /// 没有时仅对运行中波次用实时生命体征（卡住 / 等待确认）兜底；
    /// 琥珀色护栏（`proactiveBanner == false`）与已结束波次（如 `unverified_mutation`）绝不弹窗打扰。
    private func alertBannerSignal(for wave: WorkWave, in workspace: WorkspaceSummary) -> AlertSignal? {
        if let guardrail = wave.activeGuardrail, !guardrail.proactiveBanner {
            return nil
        }

        let banner = wave.activeAlertBanner?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let banner, !banner.isEmpty {
            return AlertSignal(
                message: banner,
                isCritical: isCriticalAlert(for: wave)
            )
        }

        guard wave.isRunning else { return nil }

        guard let live = liveAlertSignal(for: wave, in: workspace) else { return nil }
        return AlertSignal(
            message: live.message,
            isCritical: live.isCritical || isCriticalAlert(for: wave)
        )
    }

    private struct AlertSignal {
        let message: String
        let isCritical: Bool
    }

    private enum LiveAlertSignal {
        case stalled
        case waitingUser

        var message: String {
            switch self {
            case .stalled: return "疑似卡住，长时间没有新动作"
            case .waitingUser: return "等待你确认操作"
            }
        }

        var isCritical: Bool { self == .stalled }
    }

    /// 波次 worker 的生命体征优先；单轮波次没有 worker，就回落到该项目下会话的实时状态。
    private func liveAlertSignal(for wave: WorkWave, in workspace: WorkspaceSummary) -> LiveAlertSignal? {
        let waveStates = wave.workers.map(\.liveState)
        if waveStates.contains(.stalled) { return .stalled }
        if waveStates.contains(.waitingUser) { return .waitingUser }

        let relatedSessions = sessions.filter { session in
            if session.sessionId == wave.primarySessionId || session.sessionId == workspace.primarySessionId {
                return true
            }
            return !workspace.cwd.isEmpty && session.cwd == workspace.cwd
        }
        if relatedSessions.contains(where: { $0.liveState == .stalled }) { return .stalled }
        if relatedSessions.contains(where: { $0.liveState == .waitingUser }) { return .waitingUser }
        return nil
    }

    private func isCriticalAlert(for wave: WorkWave) -> Bool {
        if wave.activeGuardrail?.isRed == true { return true }
        if wave.health == .alert { return true }
        if wave.evidenceLevel == .failingLoop { return true }
        if wave.workers.contains(where: { $0.liveState == .stalled || $0.liveState == .aborted }) { return true }
        return false
    }

    /// 冒泡 6 秒后自动收回（用户点开抽屉或点胶囊会提前结束）。
    private func presentAlertBanner(_ banner: AlertBannerState) {
        alertBannerGeneration += 1
        let generation = alertBannerGeneration
        transientAlertBanner = banner
        alertBannerTask?.cancel()
        alertBannerTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(Self.alertBannerLingerSeconds * 1_000_000_000))
            guard let self, !Task.isCancelled, self.alertBannerGeneration == generation else { return }
            self.transientAlertBanner = nil
            self.alertBannerTask = nil
        }
    }

    /// 立即收回冒泡胶囊（点击外部 / 展开抽屉 / 用户点了胶囊）。
    public func dismissTransientAlertBanner() {
        guard transientAlertBanner != nil || alertBannerTask != nil else { return }
        alertBannerGeneration += 1
        alertBannerTask?.cancel()
        alertBannerTask = nil
        transientAlertBanner = nil
    }

    /// 点击冒泡胶囊：直达对应项目并展开抽屉。
    /// - 交互冒泡（权限确认 / 等待选择）会额外把那张交互卡翻到最前，
    ///   免得用户点了戳子还要在卡片里自己找。
    public func focusTransientAlertBanner() {
        guard let banner = transientAlertBanner else { return }
        if banner.isInteraction { focusedInteractionRequestId = banner.requestId }
        dismissTransientAlertBanner()
        if !banner.workspaceId.isEmpty { selectWorkspace(banner.workspaceId) }
        setExpanded(true)
    }

    /// 工作区选择的合法性维护：用户显式选过就保留（除非该工作区消失），
    /// 否则自动落到「最忙 / 最新」的项目上，并把会话选择同步到该项目主会话。
    private func reconcileWorkspaceSelection() {
        guard !workspaces.isEmpty else {
            selectedWorkspaceId = nil
            return
        }

        if let current = selectedWorkspaceId,
           let workspace = workspaces.first(where: { $0.id == current }) {
            // 用户手动挑过的会话（包括子会话）不被流式快照反复抢回去，
            // 只有当它已经不属于这个项目时才对齐回主会话。
            let keepSession = selectedSessionId.map { existing in
                sessions.contains { $0.sessionId == existing }
                    && workspaceContains(workspace, sessionId: existing)
            } ?? false
            if !keepSession {
                syncSelectedSession(with: workspace)
            }
            return
        }

        let fallback = workspaces.max { lhs, rhs in
            if lhs.isBusy != rhs.isBusy { return !lhs.isBusy }
            if lhs.liveWorkerCount != rhs.liveWorkerCount {
                return lhs.liveWorkerCount < rhs.liveWorkerCount
            }
            if lhs.lastActivityAt != rhs.lastActivityAt {
                return lhs.lastActivityAt < rhs.lastActivityAt
            }
            return lhs.id > rhs.id
        }
        selectedWorkspaceId = fallback?.id
        if let fallback {
            syncSelectedSession(with: fallback)
        }
    }

    private func syncSelectedSession(with workspace: WorkspaceSummary) {
        let primary = workspace.primarySessionId
        guard !primary.isEmpty, sessions.contains(where: { $0.sessionId == primary }) else { return }
        selectedSessionId = primary
    }

    private func workspaceContains(_ workspace: WorkspaceSummary, sessionId: String) -> Bool {
        if workspace.primarySessionId == sessionId { return true }
        return workspace.waves.contains { wave in
            wave.primarySessionId == sessionId || wave.workers.contains { $0.sessionId == sessionId }
        }
    }

    /// Keeps selection valid: an explicit user choice survives until the session
    /// disappears, otherwise fall back to the most demanding alive session.
    private func reconcileSelection() {
        if let current = selectedSessionId,
           sessions.contains(where: { $0.sessionId == current }) {
            return
        }

        let candidates = topLevelSessions.isEmpty ? sessions : topLevelSessions
        let fallback = candidates.first { $0.projection.health == .alert }
            ?? candidates.first { $0.projection.health == .watch }
            ?? candidates.first
        selectedSessionId = fallback?.sessionId
    }

    private static func sortedByRecency(_ input: [LiveSessionSnapshot]) -> [LiveSessionSnapshot] {
        input.sorted { lhs, rhs in
            if lhs.lastActivityAt == rhs.lastActivityAt {
                return lhs.sessionId < rhs.sessionId
            }
            return lhs.lastActivityAt > rhs.lastActivityAt
        }
    }

    // MARK: - Toast

    private func showToast(_ text: String) {
        toastGeneration += 1
        let generation = toastGeneration
        toastMessage = text
        toastTask?.cancel()
        toastTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard let self, !Task.isCancelled, self.toastGeneration == generation else { return }
            self.toastMessage = nil
        }
    }
}
