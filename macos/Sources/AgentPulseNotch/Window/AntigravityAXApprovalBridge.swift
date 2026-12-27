import AppKit
import ApplicationServices
import Foundation

/// 用户在灵动岛原生 AX 授权确认卡上选择的动作。
public enum NativeAxApprovalChoice: String, Sendable {
    case allowOnce
    case allowAlways
    case deny
    case openPanel
}

public enum NativeAxDirectClickOutcome: Equatable, Sendable {
    case succeeded
    case cardAlreadyGone
    case fellBackToHostWindow
}

/// 显式追踪 Antigravity AX 探测健康度（权限丢失立即告警，连续 10 次活跃扫描空载降级，恢复即重置）。
struct AntigravityAXHealthTracker: Sendable, Equatable {
    static let domMismatchThreshold = 10
    static let permissionDeniedCode = "AX_PERMISSION_DENIED"
    static let domMismatchCode = "AX_DOM_MISMATCH"
    static let permissionDeniedMessage = "辅助功能权限未生效，灵动岛无法读取 Antigravity 窗口审批卡片，请重新授权"
    static let domMismatchMessage = "连续 10 次扫描未识别到 Antigravity 对话卡片，可能是客户端更新导致界面结构变化；仍可使用一键切回原窗口"

    private(set) var status: AdapterHealthStatus?
    private(set) var consecutiveEmptyActiveScans: Int = 0
    private(set) var consecutivePermissionFailures: Int = 0
    private(set) var lastHealthyAt: Double?
    private(set) var degradedSince: Double?

    @discardableResult
    mutating func recordScan(
        windowsError: AXError,
        isAccessibilityTrusted: Bool = true,
        hasRunningAntigravityApp: Bool = true,
        hasActiveAntigravitySession: Bool,
        windowCount: Int,
        mountedConversationCount: Int,
        matchedCardCount: Int,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> AdapterHealthStatus? {
        if windowsError == .apiDisabled || !isAccessibilityTrusted {
            consecutivePermissionFailures += 1
            consecutiveEmptyActiveScans = 0
            if degradedSince == nil {
                degradedSince = nowMs
            }
            let next = AdapterHealthStatus(
                state: .permissionDenied,
                code: Self.permissionDeniedCode,
                message: Self.permissionDeniedMessage,
                consecutiveFailures: consecutivePermissionFailures,
                lastHealthyAt: lastHealthyAt,
                degradedSince: degradedSince
            )
            status = next
            return next
        }

        // 卡片随用户点击或宿主自动完成卸载时常见的 `.invalidUIElement` / `.cannotComplete` 属正常退场，不计入 AX 降级。
        if windowsError == .invalidUIElement || windowsError == .cannotComplete {
            return status
        }

        let hasValidDomSignal = mountedConversationCount > 0 || matchedCardCount > 0
        if hasValidDomSignal {
            consecutiveEmptyActiveScans = 0
            consecutivePermissionFailures = 0
            degradedSince = nil
            lastHealthyAt = nowMs
            let next = AdapterHealthStatus(
                state: .healthy,
                code: nil,
                message: nil,
                consecutiveFailures: 0,
                lastHealthyAt: lastHealthyAt,
                degradedSince: nil
            )
            status = next
            return next
        }

        if hasActiveAntigravitySession && hasRunningAntigravityApp && (windowCount == 0 || mountedConversationCount == 0) {
            consecutivePermissionFailures = 0
            consecutiveEmptyActiveScans += 1
            if consecutiveEmptyActiveScans >= Self.domMismatchThreshold {
                if degradedSince == nil {
                    degradedSince = nowMs
                }
                let next = AdapterHealthStatus(
                    state: .degraded,
                    code: Self.domMismatchCode,
                    message: Self.domMismatchMessage,
                    consecutiveFailures: consecutiveEmptyActiveScans,
                    lastHealthyAt: lastHealthyAt,
                    degradedSince: degradedSince
                )
                status = next
                return next
            }
            if status?.state != .degraded {
                let next = AdapterHealthStatus(
                    state: .healthy,
                    code: nil,
                    message: nil,
                    consecutiveFailures: 0,
                    lastHealthyAt: lastHealthyAt,
                    degradedSince: nil
                )
                status = next
                return next
            }
            return status
        }

        consecutiveEmptyActiveScans = 0
        consecutivePermissionFailures = 0
        if status?.state == .permissionDenied {
            degradedSince = nil
            let next = AdapterHealthStatus(
                state: .healthy,
                code: nil,
                message: nil,
                consecutiveFailures: 0,
                lastHealthyAt: lastHealthyAt,
                degradedSince: nil
            )
            status = next
            return next
        }
        return status
    }
}

/// 通过 macOS Accessibility (`AXUIElement`) 实时镜像 Antigravity 原生授权确认框，
/// 并在用户点击灵动岛按钮时驱动对应的 `AXRadioButton` 与 `Submit` / `Skip` 按钮。
@MainActor
final class AntigravityAXApprovalBridge {

    private struct AXElementBox: @unchecked Sendable {
        let element: AXUIElement
    }

    private struct ExtractedApprovalCard: @unchecked Sendable {
        let headline: String
        let codePreview: String?
        let radioTitles: [String]
        let radioButtons: [AXUIElement]
        let submitButton: AXUIElement?
        let skipButton: AXUIElement?
        let webAreaURLs: [String]
    }

    private struct ExtractedRetryCard: @unchecked Sendable {
        let headline: String
        let buttonTitle: String
        let retryButton: AXUIElement
        let webAreaURLs: [String]
        let windowIndex: Int
    }

    private struct ScannedAntigravityCards: @unchecked Sendable {
        let approvalCards: [ExtractedApprovalCard]
        let retryCards: [ExtractedRetryCard]
        let mountedConversationIds: Set<String>
        let isTurboModeDetected: Bool
        let windowsError: AXError
        let windowCount: Int

        static let empty = ScannedAntigravityCards(
            approvalCards: [],
            retryCards: [],
            mountedConversationIds: [],
            isTurboModeDetected: false,
            windowsError: .success,
            windowCount: 0
        )
    }

    private struct RetryStreakState {
        var attemptCount: Int = 0
        var lastAttemptAt: Date?
        var firstDetectedAt: Date
        var exhaustedNotified: Bool = false
        var healthySince: Date?
        var baselineActivityAt: Double = 0
    }

    private struct LiveApprovalHandle: Sendable {
        let sessionIds: [String]
        let projectName: String
        let cwd: String
        let agentType: String
        let headline: String
        let radioTitles: [String]
        let hasMountedAxCard: Bool
        let radioButtons: [AXElementBox]
        let submitButton: AXElementBox?
        let skipButton: AXElementBox?
    }

    nonisolated static let fastPollIntervalNs: UInt64 = 1_200_000_000
    nonisolated static let moderatePollIntervalNs: UInt64 = 3_000_000_000
    nonisolated static let idlePollIntervalNs: UInt64 = 15_000_000_000
    nonisolated static let minActivationScanIntervalSeconds: TimeInterval = 1.5
    private nonisolated static let antigravityAppNegativeLookupCooldownSeconds: TimeInterval = 4.0
    private nonisolated static let maxSearchDepth = 56
    private nonisolated static let maxTurboCheckDepth = 18
    private nonisolated static let maxVisitedNodes = 36_000
    private nonisolated static let maxAncestorLookupDepth = 10
    private nonisolated static let maxCardInspectDepth = 12
    private nonisolated static let maxCardInspectNodes = 450
    private nonisolated static let maxRetryAncestorLookupDepth = 8
    private nonisolated static let maxRetryCardInspectNodes = 120
    private var maxAutoRetryAttempts: Int {
        max(1, store?.autoRetryLimitPreset.rawValue ?? 3)
    }
    private nonisolated static let retryBackoffSeconds: [TimeInterval] = [2.5, 8.0, 18.0]
    private static let healthyResetSeconds: TimeInterval = 20.0
    private static let inFlightCooldownSeconds: TimeInterval = 10.0

    private weak var store: PulseStore?
    private var pollTask: Task<Void, Never>?
    private(set) var pollGeneration: UInt64 = 0
    private var activeSleepIntervalNs: UInt64 = 0
    private var lastActivationScanAt: Date = .distantPast
    var isRunning: Bool { pollTask != nil }
    private var liveHandles: [String: LiveApprovalHandle] = [:]
    private var firstSeenAtMs: [String: Double] = [:]
    private var inFlightCooldowns: [String: Date] = [:]
    private var backgroundCandidateFirstSeen: [String: Date] = [:]
    private var retryStreaks: [String: RetryStreakState] = [:]
    private var retryClickCooldowns: [String: Date] = [:]
    private var backgroundSwitchCooldowns: [String: Date] = [:]
    private var configuredManualAXPids = Set<pid_t>()
    private var isScanning = false
    private var needsRescan = false
    struct MockApprovalCardForTesting: @unchecked Sendable {
        let headline: String
        let codePreview: String?
        let radioTitles: [String]
        let webAreaURLs: [String]
    }

    private struct DirectClickResult: Sendable {
        let outcome: NativeAxDirectClickOutcome
        let reason: String
        let diagnostics: [String: String]
    }

    private struct VerifiedPhysicalApprovalSnapshot {
        let requestId: String
        let sessionId: String
        let callId: String?
        let headline: String
        let displayCommand: String?
        let projectName: String
        let cwd: String
        let sessionIds: [String]
        let createdAt: Double
    }

    private var hasMountedPhysicalApprovalCard = false
    private var verifiedPhysicalCardsBySessionId: [String: VerifiedPhysicalApprovalSnapshot] = [:]
    private var axHealthTracker = AntigravityAXHealthTracker()
    private var lastPublishedAXHealth: AdapterHealthStatus?
    internal var backgroundSynthesisDwellSeconds: TimeInterval = 2.5
    var skipLiveAXTreeScanForTesting = false
    var mockAccessibilityTrustedForTesting: Bool?
    var mockAntigravityFrontmostForTesting: Bool?
    var mockScanObservationForTesting: (mountedConversationIds: Set<String>, isTurboModeDetected: Bool)?
    var mockApprovalCardsForTesting: [MockApprovalCardForTesting]?
    var onAsyncScanSuspensionForTesting: (@MainActor () async -> Void)?
    var retryFirstBackoffOverrideForTesting: TimeInterval?
    var backgroundRetrySwitchHandlerForTesting: (@MainActor (String) -> Bool)?
    var mockDirectClickExecutorForTesting: (@MainActor (NativeAxApprovalChoice, String, Int?) async -> NativeAxDirectClickOutcome)?
    var mockFallbackPanelActivatedRequestIdsForTesting: [String] = []
    var directClickVerifyDelayNsForTesting: UInt64?
    private var cachedAntigravityApp: NSRunningApplication?
    private var lastAntigravityAppLookupAt: Date = .distantPast
    nonisolated(unsafe) private var workspaceActivationObserver: NSObjectProtocol?
    nonisolated(unsafe) private var workspaceLaunchObserver: NSObjectProtocol?

    init(store: PulseStore) {
        self.store = store
        ensureWorkspaceActivationObserver()
    }

    deinit {
        if let workspaceActivationObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceActivationObserver)
        }
        if let workspaceLaunchObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceLaunchObserver)
        }
    }

    private func ensureWorkspaceActivationObserver() {
        if workspaceActivationObserver == nil {
            workspaceActivationObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didActivateApplicationNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.handleWorkspaceApplicationActivation()
                }
            }
        }
        if workspaceLaunchObserver == nil {
            workspaceLaunchObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didLaunchApplicationNotification,
                object: nil,
                queue: .main
            ) { [weak self] notification in
                let launchedApp = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                let isAntigravity = launchedApp.map { Self.isAntigravityApplication($0) } ?? false
                Task { @MainActor [weak self] in
                    self?.handleWorkspaceApplicationLaunch(isAntigravity: isAntigravity)
                }
            }
        }
    }

    private func removeWorkspaceActivationObserver() {
        if let workspaceActivationObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceActivationObserver)
            self.workspaceActivationObserver = nil
        }
        if let workspaceLaunchObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceLaunchObserver)
            self.workspaceLaunchObserver = nil
        }
    }

    func handleWorkspaceApplicationActivation() {
        lastAntigravityAppLookupAt = .distantPast
        guard let store else { return }
        let wasPolling = (pollTask != nil)
        syncPollingState(isStoreRunning: store.isRunning)
        guard wasPolling, store.isRunning, shouldPoll() else { return }

        let now = Date()
        let isUrgent = hasMountedPhysicalApprovalCard
            || !verifiedPhysicalCardsBySessionId.isEmpty
            || !backgroundCandidateFirstSeen.isEmpty
            || hasUrgentActiveAntigravitySession(store: store)
        if !isUrgent, now.timeIntervalSince(lastActivationScanAt) < Self.minActivationScanIntervalSeconds {
            return
        }
        lastActivationScanAt = now
        triggerImmediateScan()
    }

    private func handleWorkspaceApplicationLaunch(isAntigravity: Bool) {
        guard isAntigravity else { return }
        if let cached = cachedAntigravityApp, cached.isTerminated || cached.activationPolicy != .regular {
            cachedAntigravityApp = nil
        }
        lastAntigravityAppLookupAt = .distantPast
        guard let store, store.isRunning else { return }
        let wasPolling = (pollTask != nil)
        syncPollingState(isStoreRunning: true)
        if wasPolling, shouldPoll() {
            triggerImmediateScan()
        }
    }

    nonisolated private func runOnAXQueue<T: Sendable>(
        _ work: @escaping @Sendable () -> T
    ) async -> T {
        await withCheckedContinuation { continuation in
            HostWindowNavigator.sharedAXQueue.async {
                continuation.resume(returning: work())
            }
        }
    }

    // MARK: - 按需低耗轮询控制

    func syncPollingState(isStoreRunning: Bool) {
        guard isStoreRunning else {
            removeWorkspaceActivationObserver()
            stopPolling()
            return
        }
        ensureWorkspaceActivationObserver()
        guard shouldPoll() else {
            stopPolling()
            return
        }
        guard pollTask == nil else { return }
        startPollingLoop()
    }

    private func startPollingLoop() {
        pollTask?.cancel()
        pollGeneration &+= 1
        let startedGeneration = pollGeneration
        pollTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self, self.pollGeneration == startedGeneration else { return }
                await self.scanAndSync(requireActivePolling: true)
                guard !Task.isCancelled, self.pollGeneration == startedGeneration else { return }
                let intervalNs = self.currentPollIntervalNs()
                self.activeSleepIntervalNs = intervalNs
                try? await Task.sleep(nanoseconds: intervalNs)
            }
        }
    }

    func stopPolling() {
        pollGeneration &+= 1
        pollTask?.cancel()
        pollTask = nil
        activeSleepIntervalNs = 0
        lastActivationScanAt = .distantPast
        needsRescan = false
        hasMountedPhysicalApprovalCard = false
        lastAntigravityAppLookupAt = .distantPast
        liveHandles.removeAll()
        backgroundCandidateFirstSeen.removeAll()
        verifiedPhysicalCardsBySessionId.removeAll()
        store?.updateAntigravityMountObservation(
            mountedCleanSessionIds: [],
            allMountedSessionIds: [],
            mountedApprovalSessionIds: [],
            isTurboMode: false
        )
        store?.syncNativeAxInteractions([])
    }

    func triggerImmediateScan() {
        guard let store, store.isRunning, shouldPoll() else { return }
        if pollTask == nil {
            syncPollingState(isStoreRunning: true)
            return
        }
        // 若此前处于长间隔空闲退避（如 15s）而当前已切到紧急态（如 waitingUser / 1.2s），立即重启轮询循环避免空等。
        let desiredIntervalNs = currentPollIntervalNs()
        if activeSleepIntervalNs > desiredIntervalNs {
            startPollingLoop()
            return
        }
        let capturedGeneration = pollGeneration
        Task { @MainActor [weak self] in
            guard let self, self.isRunning, self.pollGeneration == capturedGeneration else { return }
            await self.scanAndSync(requireActivePolling: true)
        }
    }

    func performSingleScanForTesting() async {
        await performSingleScan(requireActivePolling: false)
    }

    nonisolated static func recommendedPollIntervalNs(
        hasMountedPhysicalApprovalCard: Bool,
        hasVerifiedPhysicalCards: Bool,
        hasBackgroundCandidates: Bool,
        isAntigravityFrontmost: Bool,
        hasUrgentActiveAntigravitySession: Bool
    ) -> UInt64 {
        if hasMountedPhysicalApprovalCard
            || hasVerifiedPhysicalCards
            || hasBackgroundCandidates
            || hasUrgentActiveAntigravitySession {
            return fastPollIntervalNs
        }
        _ = isAntigravityFrontmost
        return idlePollIntervalNs
    }

    private func hasUrgentActiveAntigravitySession(store: PulseStore) -> Bool {
        let hasWaitingSession = store.rawSessionsForAxBridge.contains { session in
            guard session.isActive,
                  session.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity" else {
                return false
            }
            return session.liveState == .waitingUser
        }
        if hasWaitingSession {
            return true
        }
        return store.autoRetryEnabled && store.hasRecentRetryableAntigravitySession(withinMs: 90_000)
    }

    private func currentPollIntervalNs() -> UInt64 {
        let hasUrgent = store.map { hasUrgentActiveAntigravitySession(store: $0) } ?? false
        return Self.recommendedPollIntervalNs(
            hasMountedPhysicalApprovalCard: hasMountedPhysicalApprovalCard,
            hasVerifiedPhysicalCards: !verifiedPhysicalCardsBySessionId.isEmpty,
            hasBackgroundCandidates: !backgroundCandidateFirstSeen.isEmpty,
            isAntigravityFrontmost: isAntigravityFrontmost(),
            hasUrgentActiveAntigravitySession: hasUrgent
        )
    }

    private func shouldPoll() -> Bool {
        guard let store, store.isConnected else { return false }
        if hasMountedPhysicalApprovalCard || !verifiedPhysicalCardsBySessionId.isEmpty {
            return true
        }
        if !backgroundCandidateFirstSeen.isEmpty {
            return true
        }
        if isAntigravityFrontmost() {
            return true
        }
        if store.rawSessionsForAxBridge.contains(where: { session in
            session.isActive
                && session.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity"
        }) {
            return true
        }
        if store.autoRetryEnabled {
            if store.hasRecentRetryableAntigravitySession(withinMs: 90_000) {
                return true
            }
            let nowMs = Date().timeIntervalSince1970 * 1000
            if store.rawSessionsForAxBridge.contains(where: { session in
                session.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity"
                    && (nowMs - session.lastActivityAt) < 60_000
            }) {
                return true
            }
        }
        return false
    }

    private func isAntigravityFrontmost() -> Bool {
        if let mockAntigravityFrontmostForTesting {
            return mockAntigravityFrontmostForTesting
        }
        guard let frontmost = NSWorkspace.shared.frontmostApplication else { return false }
        return Self.isAntigravityApplication(frontmost)
    }

    /// 彻底关闭普通命令的启发式「AGY 后台待确认」瞎猜合成（避免 `mcak dev` 等普通沙箱命令误报假警报）。
    nonisolated static let enableHeuristicBackgroundSynthesis = false

    /// 严格禁止未扫到物理 AX 审批卡时的后台瞎猜合成（哪怕带 `BypassSandbox` 标记）：
    /// 实测 Antigravity 对 `cd macos && mcak dev` 等白名单（Always Allow）命令在真正启动进程前会经历
    /// 5~25s 的云端安全审核/排队，此时 `ps` 返回 `not_found` 且后台标签页 DOM 已卸载，无法区分「真待确认」
    /// 与「审核后自动放行」，强行合成必然产生「点回去什么都没有」的假卡。
    /// 仅保留 `verifiedPhysicalCardsBySessionId` 对**曾物理扫到过真卡**的跨全屏/跨桌面保活，保证 0 假阳。
    nonisolated static let enableExplicitApprovalUnmountedReminder = false

    /// 遵循用户「前台宿主交互退让」策略：
    /// - `.all` / `.guiOnly` 且 Antigravity 在前台时，原生审批卡已在用户眼前可见 DOM 中，0ms 退让不推灵动岛卡、不自动展开；
    /// - `.off`（始终灵动岛）或用户切去其他 App 时，由灵动岛接管镜像展示并支持静默放行/拒绝。
    nonisolated static func shouldPresentMountedHostCard(
        isAntigravityFrontmost: Bool,
        deferralMode: ForegroundDeferralMode = .guiOnly
    ) -> Bool {
        guard isAntigravityFrontmost else { return true }
        return deferralMode == .off
    }

    /// 双模式呈现策略：已挂载物理 AX 卡使用 `.hostPermission`（支持后台静默 AXPress + 200ms 校验 + 失败自动回退），
    /// 未挂载的后台 Tab 提醒保持 `.openHostOnly`（因 Electron 会卸载非激活 Tab 的 DOM）。
    nonisolated static func resolvedNativePresentationMode(hasMountedAxCard: Bool = true) -> InteractionPresentationMode {
        hasMountedAxCard ? .hostPermission : .openHostOnly
    }

    // MARK: - 扫描与交互同步

    private func scanAndSync(requireActivePolling: Bool = false) async {
        if isScanning {
            needsRescan = true
            return
        }
        let startedGeneration = pollGeneration
        isScanning = true
        defer { isScanning = false }

        repeat {
            if Task.isCancelled || pollGeneration != startedGeneration {
                break
            }
            if requireActivePolling && !isRunning {
                break
            }
            needsRescan = false
            await performSingleScan(requireActivePolling: requireActivePolling)
        } while needsRescan && !Task.isCancelled && pollGeneration == startedGeneration && (!requireActivePolling || isRunning)
    }

    private func performSingleScan(requireActivePolling: Bool = false) async {
        guard let store else { return }
        let generation = pollGeneration
        if requireActivePolling && (!isRunning || !store.isRunning) {
            return
        }

        let isAccessibilityTrusted: Bool = skipLiveAXTreeScanForTesting
            ? (mockAccessibilityTrustedForTesting ?? true)
            : AXIsProcessTrusted()

        let resolvedApp = skipLiveAXTreeScanForTesting ? nil : resolveRunningAntigravityApp()
        let hasRunningAntigravityApp = skipLiveAXTreeScanForTesting
            ? (mockScanObservationForTesting != nil || !(mockApprovalCardsForTesting ?? []).isEmpty || mockAccessibilityTrustedForTesting != nil)
            : (resolvedApp != nil)

        let scanned: ScannedAntigravityCards
        if !skipLiveAXTreeScanForTesting, isAccessibilityTrusted, let antigravityApp = resolvedApp {
            let pid = antigravityApp.processIdentifier
            let shouldEnableManualAX = configuredManualAXPids.insert(pid).inserted
            if configuredManualAXPids.count > 1 {
                configuredManualAXPids = [pid]
            }
            scanned = await runOnAXQueue {
                let appElem = AXUIElementCreateApplication(pid)
                if shouldEnableManualAX {
                    _ = AXUIElementSetAttributeValue(appElem, "AXManualAccessibility" as CFString, kCFBooleanTrue)
                }
                return Self.scanAntigravityCards(appElem: appElem)
            }
        } else {
            configuredManualAXPids.removeAll()
            let mockCards: [ExtractedApprovalCard] = (mockApprovalCardsForTesting ?? []).map { card in
                ExtractedApprovalCard(
                    headline: card.headline,
                    codePreview: card.codePreview,
                    radioTitles: card.radioTitles,
                    radioButtons: [],
                    submitButton: nil,
                    skipButton: nil,
                    webAreaURLs: card.webAreaURLs
                )
            }
            if let mock = mockScanObservationForTesting {
                scanned = ScannedAntigravityCards(
                    approvalCards: mockCards,
                    retryCards: [],
                    mountedConversationIds: mock.mountedConversationIds,
                    isTurboModeDetected: mock.isTurboModeDetected,
                    windowsError: .success,
                    windowCount: mock.mountedConversationIds.isEmpty && mockCards.isEmpty ? 0 : 1
                )
            } else if !mockCards.isEmpty {
                scanned = ScannedAntigravityCards(
                    approvalCards: mockCards,
                    retryCards: [],
                    mountedConversationIds: [],
                    isTurboModeDetected: false,
                    windowsError: .success,
                    windowCount: 1
                )
            } else {
                scanned = .empty
            }
            if let suspension = onAsyncScanSuspensionForTesting {
                await suspension()
            }
        }
        guard !Task.isCancelled,
              self.pollGeneration == generation,
              (!requireActivePolling || (self.isRunning && store.isRunning)) else {
            return
        }
        let cards = scanned.approvalCards
        let retryCards = scanned.retryCards
        let antigravityFrontmost = isAntigravityFrontmost()
        hasMountedPhysicalApprovalCard = !cards.isEmpty

        let now = Date()
        let nowMs = now.timeIntervalSince1970 * 1000
        pruneExpiredCooldowns(now: now)

        let latestSessions = store.rawSessionsForAxBridge
        var nextHandles: [String: LiveApprovalHandle] = [:]
        var activeRequests: [InteractionRequest] = []
        var activeIds = Set<String>()
        var coveredSessionIds = Set<String>()
        let sessionsById: [String: LiveSessionSnapshot] = Dictionary(
            uniqueKeysWithValues: latestSessions.map { ($0.sessionId, $0) }
        )

        // 清理已离开 waitingUser 或切换了工具调用、或已回到可见 DOM 且物理卡消失的历史缓存。
        verifiedPhysicalCardsBySessionId = verifiedPhysicalCardsBySessionId.filter { sessionId, snapshot in
            guard let session = sessionsById[sessionId],
                  session.isActive,
                  session.liveState == .waitingUser else {
                return false
            }
            if let expectedCallId = snapshot.callId,
               let currentCallId = session.activeTool?.callId,
               expectedCallId != currentCallId {
                return false
            }
            return true
        }

        for card in cards {
            let matchedSession = Self.matchBestSession(for: card, in: latestSessions)
            if let matchedSession {
                coveredSessionIds.insert(matchedSession.sessionId)
            }
            if let convId = Self.extractConversationId(from: card.webAreaURLs) {
                coveredSessionIds.insert(convId)
            }
            let matchedSessionId = matchedSession?.sessionId ?? ""
            let displayCommand = Self.resolveDisplayCommand(for: card, matchedSession: matchedSession)
            let rawPreview = displayCommand ?? card.codePreview ?? card.radioTitles.joined(separator: "|")
            let requestId = Self.makeStableRequestId(
                matchedSession: matchedSession,
                headline: card.headline,
                rawPreview: rawPreview
            )

            // 防止重名卡在同一帧重复写入；冷却期内保留 handle 但不重复弹窗。
            guard activeIds.insert(requestId).inserted else { continue }
            if let inFlightUntil = inFlightCooldowns[requestId], inFlightUntil > now {
                if let existing = liveHandles[requestId] {
                    nextHandles[requestId] = existing
                }
                continue
            }

            let createdAt = firstSeenAtMs[requestId] ?? nowMs
            firstSeenAtMs[requestId] = createdAt

            var sessionIds: [String] = []
            if let matchedSession {
                sessionIds.append(matchedSession.sessionId)
                if let parent = matchedSession.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !parent.isEmpty,
                   !sessionIds.contains(parent) {
                    sessionIds.append(parent)
                }
            }
            let projectName = matchedSession?.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedProjectName = (projectName?.isEmpty == false) ? projectName! : "Antigravity"
            let resolvedCwd = matchedSession?.cwd ?? ""

            if !matchedSessionId.isEmpty {
                verifiedPhysicalCardsBySessionId[matchedSessionId] = VerifiedPhysicalApprovalSnapshot(
                    requestId: requestId,
                    sessionId: matchedSessionId,
                    callId: matchedSession?.activeTool?.callId,
                    headline: card.headline,
                    displayCommand: displayCommand,
                    projectName: resolvedProjectName,
                    cwd: resolvedCwd,
                    sessionIds: sessionIds,
                    createdAt: createdAt
                )
            }

            // 方式 A（前台免打扰）：Antigravity 在前台且审批卡已挂载于当前可见窗口 DOM 中时，
            // 用户就在眼前直接点击，灵动岛不再弹出冗余审批大卡；
            // 上方 coveredSessionIds 已标记该会话，避免回落成后台合成假卡。
            guard Self.shouldPresentMountedHostCard(
                isAntigravityFrontmost: antigravityFrontmost,
                deferralMode: store.foregroundDeferralMode
            ) else {
                continue
            }

            let radioTitles = card.radioTitles

            nextHandles[requestId] = LiveApprovalHandle(
                sessionIds: sessionIds,
                projectName: resolvedProjectName,
                cwd: resolvedCwd,
                agentType: "antigravity",
                headline: card.headline,
                radioTitles: radioTitles,
                hasMountedAxCard: true,
                radioButtons: card.radioButtons.map(AXElementBox.init),
                submitButton: card.submitButton.map(AXElementBox.init),
                skipButton: card.skipButton.map(AXElementBox.init)
            )

            activeRequests.append(
                InteractionRequest(
                    requestId: requestId,
                    kind: .permission,
                    agentType: "antigravity",
                    sessionId: matchedSessionId,
                    cwd: resolvedCwd,
                    projectName: resolvedProjectName,
                    toolName: card.headline,
                    createdAt: createdAt,
                    expiresAt: 0,
                    command: displayCommand,
                    reason: nil,
                    questions: [
                        InteractionQuestionItem(
                            question: card.headline,
                            options: radioTitles,
                            isMultiSelect: false
                        )
                    ],
                    brief: LocalApprovalBriefAnalyzer.analyze(
                        command: displayCommand,
                        toolName: card.headline,
                        reason: nil,
                        cwd: resolvedCwd
                    ),
                    origin: .hostNativePrompt,
                    transport: .axMirror,
                    presentationMode: Self.resolvedNativePresentationMode(hasMountedAxCard: true)
                )
            )
        }

        // 若面板仍在当前可见 DOM 中且本轮物理 AX 扫描已无该会话审批卡，说明宿主内已处理完毕，立即清缓存。
        if !scanned.mountedConversationIds.isEmpty {
            for mountedId in scanned.mountedConversationIds where !coveredSessionIds.contains(mountedId) {
                verifiedPhysicalCardsBySessionId.removeValue(forKey: mountedId)
            }
        }

        // 跨桌面 Space / 全屏 App 场景保活：
        // 当 Antigravity 不在前台且 AX 因跨桌面/隐藏返回 0 个可见面板（`mountedConversationIds.isEmpty`）时，
        // 对先前已物理验真过且仍在 `.waitingUser` 的审批卡 0 延迟保活为 `.openHostOnly` 提醒卡，
        // 并明确告知原因；用户切回原桌面空间后 AX 扫到按钮会自动升回 `.hostPermission`。
        let isAntigravityOffSpaceOrHidden = isAccessibilityTrusted
            && !antigravityFrontmost
            && scanned.mountedConversationIds.isEmpty
            && cards.isEmpty
        if isAntigravityOffSpaceOrHidden {
            let offSpaceReason = "Antigravity 位于其他桌面空间或已隐藏，无法后台静默点击"
            for (sessionId, snapshot) in verifiedPhysicalCardsBySessionId {
                guard !coveredSessionIds.contains(sessionId),
                      activeIds.insert(snapshot.requestId).inserted else {
                    continue
                }
                if let inFlightUntil = inFlightCooldowns[snapshot.requestId], inFlightUntil > now {
                    if let existing = liveHandles[snapshot.requestId] {
                        nextHandles[snapshot.requestId] = existing
                    }
                    continue
                }
                coveredSessionIds.insert(sessionId)
                firstSeenAtMs[snapshot.requestId] = snapshot.createdAt
                nextHandles[snapshot.requestId] = LiveApprovalHandle(
                    sessionIds: snapshot.sessionIds,
                    projectName: snapshot.projectName,
                    cwd: snapshot.cwd,
                    agentType: "antigravity",
                    headline: snapshot.headline,
                    radioTitles: [],
                    hasMountedAxCard: false,
                    radioButtons: [],
                    submitButton: nil,
                    skipButton: nil
                )
                activeRequests.append(
                    InteractionRequest(
                        requestId: snapshot.requestId,
                        kind: .permission,
                        agentType: "antigravity",
                        sessionId: sessionId,
                        cwd: snapshot.cwd,
                        projectName: snapshot.projectName,
                        toolName: snapshot.headline,
                        createdAt: snapshot.createdAt,
                        expiresAt: 0,
                        command: snapshot.displayCommand,
                        reason: offSpaceReason,
                        questions: [
                            InteractionQuestionItem(
                                question: snapshot.headline,
                                options: ["1 Yes, allow this time", "3 Yes, and always allow", "4 No"],
                                isMultiSelect: false
                            )
                        ],
                        brief: LocalApprovalBriefAnalyzer.analyze(
                            command: snapshot.displayCommand,
                            toolName: snapshot.headline,
                            reason: offSpaceReason,
                            cwd: snapshot.cwd
                        ),
                        origin: .hostNativePrompt,
                        transport: .backgroundHint,
                        presentationMode: Self.resolvedNativePresentationMode(hasMountedAxCard: false)
                    )
                )
            }
        }

        var activeBackgroundCandidateIds = Set<String>()
        if Self.enableHeuristicBackgroundSynthesis || Self.enableExplicitApprovalUnmountedReminder {
            // 后台面板 / 子代理（未在当前 AXWebArea 挂载 DOM）或切去全屏/其他桌面 Space 时的显式提权确认提醒。
            // 严格限定为 `requiresApprovalHint == true`（`BypassSandbox: true` / 工作区外文件授权）
            // 且持续停在 `.waitingUser` 超过 `backgroundSynthesisDwellSeconds`，绝不误报普通沙箱命令或已挂载白名单自动放行。
            let explicitOnlyMode = !Self.enableHeuristicBackgroundSynthesis

            for session in latestSessions {
                guard session.isActive,
                      session.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity",
                      session.liveState == .waitingUser else {
                    continue
                }

                let parentSessionId = session.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
                let isSubagent = (parentSessionId?.isEmpty == false)
                let panelConversationId = isSubagent ? parentSessionId! : session.sessionId
                let requiresApproval = session.activeTool?.requiresApprovalHint == true

                var openHostReason: String? = nil
                if explicitOnlyMode {
                    guard requiresApproval else {
                        continue
                    }
                    guard !scanned.isTurboModeDetected else {
                        continue
                    }
                    if coveredSessionIds.contains(session.sessionId) {
                        continue
                    }
                    guard isAccessibilityTrusted else {
                        continue
                    }
                    // 若该会话本身就在当前可见 DOM 中挂载却没扫到审批卡，说明已被 AGY 白名单自动放行，绝不合成假卡。
                    if scanned.mountedConversationIds.contains(session.sessionId) {
                        continue
                    }
                    if !isSubagent, coveredSessionIds.contains(panelConversationId) {
                        continue
                    }
                    let hasKnownMountedTabs = !scanned.mountedConversationIds.isEmpty
                    if hasKnownMountedTabs {
                        openHostReason = isSubagent
                            ? "子代理权限卡未挂载在当前面板，无法后台静默点击"
                            : "该对话位于 Antigravity 后台标签页，无法后台静默点击"
                    } else if !antigravityFrontmost {
                        openHostReason = "Antigravity 位于其他桌面空间或已隐藏，无法后台静默点击"
                    } else {
                        // AGY 正在前台且未能读出任何已挂载面板时保持克制不瞎猜。
                        continue
                    }
                } else {
                    if coveredSessionIds.contains(panelConversationId) || coveredSessionIds.contains(session.sessionId) {
                        continue
                    }
                    if scanned.mountedConversationIds.contains(panelConversationId)
                        || scanned.mountedConversationIds.contains(session.sessionId) {
                        continue
                    }
                }

                let toolName = session.activeTool?.toolName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let lowerTool = toolName.lowercased()
                let trimmedPrompt = session.waitingPrompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if lowerTool.contains("ask_question") || lowerTool.contains("ask_user") || trimmedPrompt == "等待你回答问题" {
                    continue
                }

                if !explicitOnlyMode && isSubagent {
                    let isExplicitApprovalPrompt = trimmedPrompt.contains("文件") || trimmedPrompt.contains("命令授权")
                    guard requiresApproval || isExplicitApprovalPrompt else {
                        continue
                    }
                }

                if !explicitOnlyMode && scanned.isTurboModeDetected {
                    let isFilePrompt = trimmedPrompt.contains("文件")
                    guard requiresApproval || isFilePrompt else {
                        continue
                    }
                }

                let headline = Self.formatSynthesizedHeadline(for: session)
                let displayCommand = Self.resolveBackgroundDisplayCommand(for: session)
                let requestId = Self.makeStableRequestId(
                    matchedSession: session,
                    headline: headline,
                    rawPreview: displayCommand ?? headline
                )

                guard activeIds.insert(requestId).inserted else { continue }
                if let inFlightUntil = inFlightCooldowns[requestId], inFlightUntil > now {
                    if let existing = liveHandles[requestId] {
                        nextHandles[requestId] = existing
                    }
                    continue
                }

                activeBackgroundCandidateIds.insert(requestId)
                let firstCandidateSeen = backgroundCandidateFirstSeen[requestId] ?? now
                backgroundCandidateFirstSeen[requestId] = firstCandidateSeen
                if backgroundSynthesisDwellSeconds > 0,
                   now.timeIntervalSince(firstCandidateSeen) < backgroundSynthesisDwellSeconds {
                    continue
                }

                let createdAt = firstSeenAtMs[requestId] ?? nowMs
                firstSeenAtMs[requestId] = createdAt

                var sessionIds: [String] = []
                if isSubagent {
                    sessionIds.append(panelConversationId)
                    if !sessionIds.contains(session.sessionId) {
                        sessionIds.append(session.sessionId)
                    }
                } else {
                    sessionIds.append(session.sessionId)
                    if let parent = parentSessionId, !parent.isEmpty, !sessionIds.contains(parent) {
                        sessionIds.append(parent)
                    }
                }

                let projectName = session.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
                let resolvedProjectName = projectName.isEmpty ? "Antigravity" : projectName
                let resolvedCwd = session.cwd

                nextHandles[requestId] = LiveApprovalHandle(
                    sessionIds: sessionIds,
                    projectName: resolvedProjectName,
                    cwd: resolvedCwd,
                    agentType: "antigravity",
                    headline: headline,
                    radioTitles: [],
                    hasMountedAxCard: false,
                    radioButtons: [],
                    submitButton: nil,
                    skipButton: nil
                )

                activeRequests.append(
                    InteractionRequest(
                        requestId: requestId,
                        kind: .permission,
                        agentType: "antigravity",
                        sessionId: session.sessionId,
                        cwd: resolvedCwd,
                        projectName: resolvedProjectName,
                        toolName: headline,
                        createdAt: createdAt,
                        expiresAt: 0,
                        command: displayCommand,
                        reason: openHostReason,
                        questions: [
                            InteractionQuestionItem(
                                question: headline,
                                options: ["1 Yes, allow this time", "3 Yes, and always allow", "4 No"],
                                isMultiSelect: false
                            )
                        ],
                        brief: LocalApprovalBriefAnalyzer.analyze(
                            command: displayCommand,
                            toolName: headline,
                            reason: openHostReason,
                            cwd: resolvedCwd
                        ),
                        origin: .hostNativePrompt,
                        transport: .backgroundHint,
                        presentationMode: Self.resolvedNativePresentationMode(hasMountedAxCard: false)
                    )
                )
            }
        }

        backgroundCandidateFirstSeen = backgroundCandidateFirstSeen.filter {
            activeBackgroundCandidateIds.contains($0.key)
        }

        // 清理已消失且不在冷却期内的时间戳缓存。
        firstSeenAtMs = firstSeenAtMs.filter { key, _ in
            activeIds.contains(key)
                || (inFlightCooldowns[key].map { $0 > now } ?? false)
        }
        liveHandles = nextHandles
        let hasActiveAntigravitySession = latestSessions.contains { session in
            session.isActive
                && session.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity"
                && (session.liveState.isBusy || session.liveState == .waitingUser)
        }
        let nextAxHealth = axHealthTracker.recordScan(
            windowsError: scanned.windowsError,
            isAccessibilityTrusted: isAccessibilityTrusted,
            hasRunningAntigravityApp: hasRunningAntigravityApp,
            hasActiveAntigravitySession: hasActiveAntigravitySession,
            windowCount: scanned.windowCount,
            mountedConversationCount: scanned.mountedConversationIds.count,
            matchedCardCount: cards.count + retryCards.count,
            nowMs: nowMs
        )
        if nextAxHealth != lastPublishedAXHealth {
            lastPublishedAXHealth = nextAxHealth
            store.updateAntigravityAXHealth(nextAxHealth)
        }
        let mountedCleanSessionIds = scanned.mountedConversationIds.subtracting(coveredSessionIds)
        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: mountedCleanSessionIds,
            allMountedSessionIds: scanned.mountedConversationIds,
            mountedApprovalSessionIds: coveredSessionIds,
            isTurboMode: scanned.isTurboModeDetected
        )
        store.syncNativeAxInteractions(
            activeRequests,
            suppressedByForeground: !Self.shouldPresentMountedHostCard(
                isAntigravityFrontmost: antigravityFrontmost,
                deferralMode: store.foregroundDeferralMode
            ) && activeRequests.isEmpty
        )

        await processAutoRetries(
            retryCards: retryCards,
            latestSessions: latestSessions,
            workspaces: store.workspaces,
            now: now,
            nowMs: nowMs,
            expectedGeneration: generation,
            requireActivePolling: requireActivePolling
        )
    }

    private func pruneExpiredCooldowns(now: Date) {
        inFlightCooldowns = inFlightCooldowns.filter { $0.value > now }
        retryClickCooldowns = retryClickCooldowns.filter { $0.value > now }
        backgroundSwitchCooldowns = backgroundSwitchCooldowns.filter { $0.value > now }
        retryStreaks = retryStreaks.filter { _, state in
            let ageBase = state.lastAttemptAt ?? state.firstDetectedAt
            return now.timeIntervalSince(ageBase) <= 3600
        }
    }

    // MARK: - 网络中断静默指数退避自动重试与 3 次熔断

    private struct ForegroundRetryCandidate {
        let card: ExtractedRetryCard
        let matchedSession: LiveSessionSnapshot?
        let resolvedSessionId: String?
        let streakKey: String
    }

    private struct BackgroundRetryCandidate {
        let sessionId: String
        let projectName: String
        let activityMs: Double
    }

    nonisolated static func shouldExecuteBackgroundRetryTabSwitch(
        autoRetryEnabled: Bool,
        allowBackgroundTabSwitchApproval: Bool
    ) -> Bool {
        autoRetryEnabled && allowBackgroundTabSwitchApproval
    }

    private func processAutoRetries(
        retryCards: [ExtractedRetryCard],
        latestSessions: [LiveSessionSnapshot],
        workspaces: [WorkspaceSummary],
        now: Date,
        nowMs: Double,
        expectedGeneration: UInt64,
        requireActivePolling: Bool
    ) async {
        guard let store else { return }
        let isScanStillValid: () -> Bool = { [weak self] in
            guard let self else { return false }
            if Task.isCancelled || self.pollGeneration != expectedGeneration {
                return false
            }
            if requireActivePolling && (!self.isRunning || !(self.store?.isRunning ?? false)) {
                return false
            }
            return true
        }
        guard isScanStillValid() else { return }

        var activeErrorKeys = Set<String>()
        var coveredRetrySessionIds = Set<String>()
        var foregroundCandidates: [ForegroundRetryCandidate] = []

        for card in retryCards {
            let matchedSession = Self.matchRetrySession(for: card, in: latestSessions)
            if let matchedSession, matchedSession.lastActivityAt < store.appStartedAtMs - 180_000 {
                continue
            }
            let extractedConvId = Self.extractConversationId(from: card.webAreaURLs)
            let resolvedSessionId: String? = {
                if let sid = matchedSession?.sessionId, !sid.isEmpty { return sid }
                if let convId = extractedConvId, !convId.isEmpty { return convId }
                return nil
            }()
            let streakKey = resolvedSessionId ?? "window:\(card.windowIndex):\(card.headline)"
            if let resolvedSessionId {
                coveredRetrySessionIds.insert(resolvedSessionId)
            }

            activeErrorKeys.insert(streakKey)
            if var state = retryStreaks[streakKey] {
                state.healthySince = nil
                retryStreaks[streakKey] = state
            } else {
                retryStreaks[streakKey] = RetryStreakState(
                    attemptCount: 0,
                    lastAttemptAt: nil,
                    firstDetectedAt: now,
                    exhaustedNotified: false,
                    healthySince: nil,
                    baselineActivityAt: matchedSession?.lastActivityAt ?? 0
                )
            }

            foregroundCandidates.append(
                ForegroundRetryCandidate(
                    card: card,
                    matchedSession: matchedSession,
                    resolvedSessionId: resolvedSessionId,
                    streakKey: streakKey
                )
            )
        }

        let backgroundCandidates = Self.shouldExecuteBackgroundRetryTabSwitch(
            autoRetryEnabled: store.autoRetryEnabled,
            allowBackgroundTabSwitchApproval: store.allowBackgroundTabSwitchApproval
        )
            ? Self.collectBackgroundRetryCandidates(
                latestSessions: latestSessions,
                workspaces: workspaces,
                coveredSessionIds: coveredRetrySessionIds,
                appStartedAtMs: store.appStartedAtMs,
                nowMs: nowMs
            )
            : []

        for candidate in backgroundCandidates {
            let streakKey = candidate.sessionId
            activeErrorKeys.insert(streakKey)
            if var state = retryStreaks[streakKey] {
                state.healthySince = nil
                retryStreaks[streakKey] = state
            } else {
                retryStreaks[streakKey] = RetryStreakState(
                    attemptCount: 0,
                    lastAttemptAt: nil,
                    firstDetectedAt: now,
                    exhaustedNotified: false,
                    healthySince: nil,
                    baselineActivityAt: candidate.activityMs
                )
            }
        }

        reconcileHealthyRetryStreaks(
            activeErrorKeys: activeErrorKeys,
            latestSessions: latestSessions,
            workspaces: workspaces,
            now: now
        )

        guard store.autoRetryEnabled else { return }

        // 路径 A：前台 AXWebArea 已挂载 Retry 卡片，纯后台静默 AXPress
        for candidate in foregroundCandidates {
            let streakKey = candidate.streakKey
            guard var state = retryStreaks[streakKey] else { continue }

            let maxAttempts = maxAutoRetryAttempts
            if state.attemptCount >= maxAttempts {
                let elapsedSinceLast = state.lastAttemptAt.map { now.timeIntervalSince($0) } ?? .infinity
                if !state.exhaustedNotified && elapsedSinceLast >= 1.0 {
                    state.exhaustedNotified = true
                    retryStreaks[streakKey] = state
                    let projectLabel = Self.resolveProjectLabel(
                        session: candidate.matchedSession,
                        sessionId: candidate.resolvedSessionId,
                        workspaces: workspaces
                    )
                    store.recordAutoRetryExhausted(
                        sessionId: candidate.resolvedSessionId ?? streakKey,
                        projectName: projectLabel,
                        attempts: maxAttempts,
                        maxAttempts: maxAttempts,
                        path: .foreground
                    )
                    store.showToast("网络连续中断，自动重试 \(maxAttempts) 次未果，请检查网络")
                    AppTraceRecorder.shared.record(
                        "auto_retry_exhausted",
                        data: [
                            "sessionId": candidate.resolvedSessionId ?? streakKey,
                            "attempts": "\(maxAttempts)",
                            "path": "foreground",
                            "projectName": projectLabel,
                        ]
                    )
                }
                continue
            }

            if let cooldownUntil = retryClickCooldowns[streakKey], cooldownUntil > now {
                continue
            }
            guard Self.isBackoffElapsed(state: state, now: now) else {
                continue
            }
            guard AXIsProcessTrusted(), let antigravityApp = resolveRunningAntigravityApp() else {
                return
            }

            let pid = antigravityApp.processIdentifier
            let outcome = await performForegroundRetryClick(
                pid: pid,
                candidate: candidate
            )
            switch outcome {
            case .succeeded:
                guard var latestState = retryStreaks[streakKey] else { return }
                latestState.attemptCount += 1
                latestState.lastAttemptAt = Date()
                latestState.healthySince = nil
                if let activity = candidate.matchedSession?.lastActivityAt {
                    latestState.baselineActivityAt = activity
                }
                retryStreaks[streakKey] = latestState

                let projectLabel = Self.resolveProjectLabel(
                    session: candidate.matchedSession,
                    sessionId: candidate.resolvedSessionId,
                    workspaces: workspaces
                )
                store.recordAutoRetryTriggered(
                    sessionId: candidate.resolvedSessionId ?? streakKey,
                    projectName: projectLabel,
                    attempt: latestState.attemptCount,
                    maxAttempts: maxAutoRetryAttempts,
                    path: .foreground
                )
                AppTraceRecorder.shared.record(
                    "auto_retry_triggered",
                    data: [
                        "attempt": "\(latestState.attemptCount)",
                        "sessionId": candidate.resolvedSessionId ?? streakKey,
                        "path": "foreground",
                        "projectName": projectLabel,
                    ]
                )
                store.showToast("\(projectLabel) 网络波动，已自动重试 (\(latestState.attemptCount)/\(maxAutoRetryAttempts))")
                return
            case .stillPresent:
                retryClickCooldowns[streakKey] = Date().addingTimeInterval(4.0)
            case .cardGone:
                break
            }
        }

        // 路径 B：后台会话未挂载 DOM，静默切过去挂载后立即 AXPress（绝不抢焦点）
        // 必须显式允许后台切 Tab（allowBackgroundTabSwitchApproval），禁止绕过用户开关在后台乱切会话。
        guard Self.shouldExecuteBackgroundRetryTabSwitch(
            autoRetryEnabled: store.autoRetryEnabled,
            allowBackgroundTabSwitchApproval: store.allowBackgroundTabSwitchApproval
        ) else {
            return
        }
        for candidate in backgroundCandidates {
            guard isScanStillValid(),
                  Self.shouldExecuteBackgroundRetryTabSwitch(
                    autoRetryEnabled: store.autoRetryEnabled,
                    allowBackgroundTabSwitchApproval: store.allowBackgroundTabSwitchApproval
                  ) else {
                return
            }
            let streakKey = candidate.sessionId
            guard var state = retryStreaks[streakKey] else { continue }

            let maxAttempts = maxAutoRetryAttempts
            if state.attemptCount >= maxAttempts {
                let elapsedSinceLast = state.lastAttemptAt.map { now.timeIntervalSince($0) } ?? .infinity
                if !state.exhaustedNotified && elapsedSinceLast >= 2.5 {
                    state.exhaustedNotified = true
                    retryStreaks[streakKey] = state
                    let trimmedProject = candidate.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
                    let projectLabel = trimmedProject.isEmpty ? "Antigravity" : trimmedProject
                    store.recordAutoRetryExhausted(
                        sessionId: candidate.sessionId,
                        projectName: projectLabel,
                        attempts: maxAttempts,
                        maxAttempts: maxAttempts,
                        path: .background
                    )
                    store.showToast("网络连续中断，自动重试 \(maxAttempts) 次未果，请检查网络")
                    AppTraceRecorder.shared.record(
                        "auto_retry_exhausted",
                        data: [
                            "sessionId": candidate.sessionId,
                            "attempts": "\(maxAttempts)",
                            "path": "background",
                            "projectName": projectLabel,
                        ]
                    )
                }
                continue
            }

            if let switchCooldown = backgroundSwitchCooldowns[streakKey], switchCooldown > now {
                continue
            }
            if let clickCooldown = retryClickCooldowns[streakKey], clickCooldown > now {
                continue
            }
            guard isRetryBackoffElapsed(state: state, now: now) else {
                continue
            }
            if let testSwitchHandler = backgroundRetrySwitchHandlerForTesting {
                _ = testSwitchHandler(candidate.sessionId)
                continue
            }
            guard AXIsProcessTrusted(), let antigravityApp = resolveRunningAntigravityApp() else {
                return
            }

            guard let switchReceipt = await HostWindowNavigator.switchAntigravityConversationTemporarily(
                sessionIds: [candidate.sessionId],
                projectName: candidate.projectName
            ) else {
                backgroundSwitchCooldowns[streakKey] = Date().addingTimeInterval(10.0)
                continue
            }
            guard isScanStillValid() else { return }

            let pid = antigravityApp.processIdentifier
            let shouldReturn = await performBackgroundRetryAfterSwitch(
                pid: pid,
                candidate: candidate,
                streakKey: streakKey
            )
            if switchReceipt.didSwitchConversation, store.restorePanelAfterBackgroundApproval {
                let prevProject = switchReceipt.previousConversationId.flatMap { prevId in
                    latestSessions.first(where: { $0.sessionId == prevId || $0.parentSessionId == prevId })?.projectName
                } ?? ""
                await HostWindowNavigator.restoreAntigravityConversationSilently(
                    switchReceipt,
                    previousProjectName: prevProject,
                    shouldRestoreComposerFocus: isAntigravityFrontmost()
                )
            }
            if shouldReturn || !store.autoRetryEnabled {
                return
            }
        }
    }

    private func performBackgroundRetryAfterSwitch(
        pid: pid_t,
        candidate: BackgroundRetryCandidate,
        streakKey: String
    ) async -> Bool {
        guard let store else { return true }

        var mountedCard: ExtractedRetryCard?
        for attempt in 0..<10 {
            if attempt > 0 {
                try? await Task.sleep(nanoseconds: 80_000_000)
            }
            guard store.autoRetryEnabled else { return true }
            let scannedRetryCards = await runOnAXQueue {
                let appElem = AXUIElementCreateApplication(pid)
                return Self.scanAntigravityCards(appElem: appElem).retryCards
            }
            if let match = Self.selectMountedRetryCard(from: scannedRetryCards, sessionId: candidate.sessionId) {
                mountedCard = match
                break
            }
        }

        guard let targetCard = mountedCard else {
            backgroundSwitchCooldowns[streakKey] = Date().addingTimeInterval(10.0)
            return false
        }

        guard store.autoRetryEnabled else { return true }
        let buttonBox = AXElementBox(element: targetCard.retryButton)
        await runOnAXQueue {
            _ = AXUIElementPerformAction(buttonBox.element, kAXPressAction as CFString)
        }

        try? await Task.sleep(nanoseconds: 180_000_000)
        let stillPresent = await runOnAXQueue {
            let appElem = AXUIElementCreateApplication(pid)
            let cards = Self.scanAntigravityCards(appElem: appElem).retryCards
            return Self.selectMountedRetryCard(from: cards, sessionId: candidate.sessionId) != nil
        }

        if !stillPresent {
            guard var latestState = retryStreaks[streakKey] else { return true }
            latestState.attemptCount += 1
            latestState.lastAttemptAt = Date()
            latestState.healthySince = nil
            latestState.baselineActivityAt = candidate.activityMs
            retryStreaks[streakKey] = latestState

            let trimmedProject = candidate.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
            let projectLabel = trimmedProject.isEmpty ? "Antigravity" : trimmedProject
            store.recordAutoRetryTriggered(
                sessionId: candidate.sessionId,
                projectName: projectLabel,
                attempt: latestState.attemptCount,
                maxAttempts: maxAutoRetryAttempts,
                path: .background
            )
            AppTraceRecorder.shared.record(
                "auto_retry_triggered",
                data: [
                    "attempt": "\(latestState.attemptCount)",
                    "sessionId": candidate.sessionId,
                    "path": "background",
                    "projectName": projectLabel,
                ]
            )
            store.showToast("\(projectLabel) 网络波动，已自动重试 (\(latestState.attemptCount)/\(maxAutoRetryAttempts))")
            return true
        } else {
            retryClickCooldowns[streakKey] = Date().addingTimeInterval(4.0)
            return false
        }
    }

    private func reconcileHealthyRetryStreaks(
        activeErrorKeys: Set<String>,
        latestSessions: [LiveSessionSnapshot],
        workspaces: [WorkspaceSummary],
        now: Date
    ) {
        let inactiveKeys = retryStreaks.keys.filter { !activeErrorKeys.contains($0) }
        for key in inactiveKeys {
            guard var state = retryStreaks[key] else { continue }
            if let session = latestSessions.first(where: { $0.sessionId == key }) {
                let isBusyHealthy = session.isActive
                    && (session.liveState == .thinking || session.liveState == .executingTool || session.liveState == .compacting)
                let hasAdvancedWithoutError = session.lastActivityAt > state.baselineActivityAt
                    && !Self.isSessionInRetryableError(session, workspaces: workspaces)
                    && session.liveState != .aborted
                    && session.liveState != .stalled

                if isBusyHealthy || hasAdvancedWithoutError {
                    let since = state.healthySince ?? now
                    state.healthySince = since
                    if now.timeIntervalSince(since) >= Self.healthyResetSeconds {
                        if state.attemptCount > 0 && !state.exhaustedNotified {
                            let projectLabel = Self.resolveProjectLabel(
                                session: session,
                                sessionId: key,
                                workspaces: workspaces
                            )
                            store?.recordAutoRetryRecovered(
                                sessionId: key,
                                projectName: projectLabel,
                                attempts: state.attemptCount
                            )
                            AppTraceRecorder.shared.record(
                                "auto_retry_recovered",
                                data: [
                                    "sessionId": key,
                                    "attempts": "\(state.attemptCount)",
                                    "projectName": projectLabel,
                                ]
                            )
                        }
                        retryStreaks.removeValue(forKey: key)
                    } else {
                        retryStreaks[key] = state
                    }
                    continue
                }
            }

            state.healthySince = nil
            let ageBase = state.lastAttemptAt ?? state.firstDetectedAt
            if now.timeIntervalSince(ageBase) > 3600 {
                retryStreaks.removeValue(forKey: key)
            } else {
                retryStreaks[key] = state
            }
        }
    }

    private enum ForegroundRetryClickOutcome {
        case succeeded
        case stillPresent
        case cardGone
    }

    private func performForegroundRetryClick(
        pid: pid_t,
        candidate: ForegroundRetryCandidate
    ) async -> ForegroundRetryClickOutcome {
        let freshCard = await runOnAXQueue {
            let appElem = AXUIElementCreateApplication(pid)
            let cards = Self.scanAntigravityCards(appElem: appElem).retryCards
            return Self.findMatchingForegroundRetryCard(
                in: cards,
                sessionId: candidate.resolvedSessionId,
                windowIndex: candidate.card.windowIndex,
                headline: candidate.card.headline
            )
        }
        guard let freshCard else {
            return .cardGone
        }

        let buttonBox = AXElementBox(element: freshCard.retryButton)
        await runOnAXQueue {
            _ = AXUIElementPerformAction(buttonBox.element, kAXPressAction as CFString)
        }

        try? await Task.sleep(nanoseconds: 180_000_000)
        let stillPresent = await runOnAXQueue {
            let appElem = AXUIElementCreateApplication(pid)
            let cards = Self.scanAntigravityCards(appElem: appElem).retryCards
            return Self.findMatchingForegroundRetryCard(
                in: cards,
                sessionId: candidate.resolvedSessionId,
                windowIndex: candidate.card.windowIndex,
                headline: candidate.card.headline
            ) != nil
        }
        return stillPresent ? .stillPresent : .succeeded
    }

    private func isRetryBackoffElapsed(state: RetryStreakState, now: Date) -> Bool {
        if state.attemptCount == 0, let firstOverride = retryFirstBackoffOverrideForTesting {
            return now.timeIntervalSince(state.firstDetectedAt) >= firstOverride
        }
        return Self.isBackoffElapsed(state: state, now: now)
    }

    private nonisolated static func backoffInterval(forAttemptIndex attemptCount: Int) -> TimeInterval {
        guard attemptCount >= 0 else { return retryBackoffSeconds[0] }
        if attemptCount < retryBackoffSeconds.count {
            return retryBackoffSeconds[attemptCount]
        }
        return retryBackoffSeconds.last ?? 18.0
    }

    private nonisolated static func isBackoffElapsed(state: RetryStreakState, now: Date) -> Bool {
        let required = backoffInterval(forAttemptIndex: state.attemptCount)
        if state.attemptCount == 0 {
            return now.timeIntervalSince(state.firstDetectedAt) >= required
        }
        guard let lastAttemptAt = state.lastAttemptAt else {
            return now.timeIntervalSince(state.firstDetectedAt) >= required
        }
        return now.timeIntervalSince(lastAttemptAt) >= required
    }

    private nonisolated static func findMatchingForegroundRetryCard(
        in cards: [ExtractedRetryCard],
        sessionId: String?,
        windowIndex: Int,
        headline: String
    ) -> ExtractedRetryCard? {
        if let sessionId, !sessionId.isEmpty {
            let needle = "/c/\(sessionId)"
            if let byUrl = cards.first(where: { $0.webAreaURLs.contains(where: { $0.contains(needle) }) }) {
                return byUrl
            }
        }
        return cards.first(where: { $0.windowIndex == windowIndex && $0.headline == headline })
    }

    private nonisolated static func selectMountedRetryCard(
        from cards: [ExtractedRetryCard],
        sessionId: String
    ) -> ExtractedRetryCard? {
        let needle = "/c/\(sessionId)"
        if let exact = cards.first(where: { $0.webAreaURLs.contains(where: { $0.contains(needle) }) }) {
            return exact
        }
        return cards.first
    }

    private nonisolated static func collectBackgroundRetryCandidates(
        latestSessions: [LiveSessionSnapshot],
        workspaces: [WorkspaceSummary],
        coveredSessionIds: Set<String>,
        appStartedAtMs: Double,
        nowMs: Double
    ) -> [BackgroundRetryCandidate] {
        var candidates: [BackgroundRetryCandidate] = []
        var seenIds = coveredSessionIds
        let minActivityMs = appStartedAtMs - 15_000

        for workspace in workspaces {
            for wave in workspace.waves where !wave.isRunning {
                guard let attr = wave.stopAttribution,
                      attr.retryable == true,
                      attr.kind == "llm_api_error" || attr.isLlmFault else {
                    continue
                }
                let matchedSession = latestSessions.first(where: { $0.sessionId == wave.primarySessionId })
                let isAntigravity = (wave.orchestratorAgentType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity")
                    || wave.agentTypes.contains(where: { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity" })
                    || wave.workers.contains(where: { $0.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity" })
                    || (matchedSession?.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity")
                guard isAntigravity else { continue }

                let sessionId = !wave.primarySessionId.isEmpty ? wave.primarySessionId : (matchedSession?.sessionId ?? "")
                guard !sessionId.isEmpty, seenIds.insert(sessionId).inserted else { continue }

                let activityMs = matchedSession?.lastActivityAt ?? (wave.endedAt ?? wave.startedAt)
                guard activityMs >= minActivityMs, (nowMs - activityMs) < 60_000 else { continue }

                let rawProject = matchedSession?.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
                let projectName = (rawProject?.isEmpty == false) ? rawProject! : workspace.projectName
                candidates.append(
                    BackgroundRetryCandidate(
                        sessionId: sessionId,
                        projectName: projectName,
                        activityMs: activityMs
                    )
                )
            }
        }

        for session in latestSessions {
            guard session.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity",
                  !session.sessionId.isEmpty,
                  !seenIds.contains(session.sessionId),
                  session.lastActivityAt >= minActivityMs,
                  (nowMs - session.lastActivityAt) < 60_000,
                  let lastTurn = session.projection.turns.last,
                  !lastTurn.isRunning,
                  let attr = lastTurn.stopAttribution,
                  attr.retryable == true,
                  attr.kind == "llm_api_error" || attr.isLlmFault else {
                continue
            }
            seenIds.insert(session.sessionId)
            candidates.append(
                BackgroundRetryCandidate(
                    sessionId: session.sessionId,
                    projectName: session.projectName,
                    activityMs: session.lastActivityAt
                )
            )
        }

        return candidates.sorted { $0.activityMs > $1.activityMs }
    }

    private nonisolated static func isSessionInRetryableError(
        _ session: LiveSessionSnapshot,
        workspaces: [WorkspaceSummary]
    ) -> Bool {
        if let lastTurn = session.projection.turns.last,
           !lastTurn.isRunning,
           lastTurn.stopAttribution?.retryable == true {
            return true
        }
        return workspaces.contains { workspace in
            workspace.waves.contains { wave in
                !wave.isRunning
                    && wave.primarySessionId == session.sessionId
                    && wave.stopAttribution?.retryable == true
            }
        }
    }

    private nonisolated static func resolveProjectLabel(
        session: LiveSessionSnapshot?,
        sessionId: String?,
        workspaces: [WorkspaceSummary]
    ) -> String {
        if let name = session?.projectName.trimmingCharacters(in: .whitespacesAndNewlines),
           !name.isEmpty {
            return name
        }
        if let sessionId, !sessionId.isEmpty,
           let ws = workspaces.first(where: { ws in
               ws.primarySessionId == sessionId || ws.waves.contains { $0.primarySessionId == sessionId }
           }) {
            let name = ws.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !name.isEmpty {
                return name
            }
        }
        return "Antigravity"
    }

    private nonisolated static func extractConversationId(from webAreaURLs: [String]) -> String? {
        for url in webAreaURLs {
            guard let range = url.range(of: "/c/") else { continue }
            let rest = url[range.upperBound...]
            let endIdx = rest.firstIndex(where: { $0 == "?" || $0 == "#" || $0 == "/" || $0.isWhitespace }) ?? rest.endIndex
            let candidate = String(rest[..<endIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !candidate.isEmpty {
                return candidate
            }
        }
        return nil
    }

    private nonisolated static func matchRetrySession(
        for card: ExtractedRetryCard,
        in sessions: [LiveSessionSnapshot]
    ) -> LiveSessionSnapshot? {
        let agySessions = sessions.filter {
            $0.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity"
        }
        guard !agySessions.isEmpty else { return nil }

        let directMatches = agySessions.filter { session in
            !session.sessionId.isEmpty
                && card.webAreaURLs.contains(where: { $0.contains("/c/\(session.sessionId)") })
        }
        if let bestDirect = directMatches.max(by: { $0.lastActivityAt < $1.lastActivityAt }) {
            return bestDirect
        }

        let parentMatches = agySessions.filter { session in
            guard let parentId = session.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !parentId.isEmpty else {
                return false
            }
            return card.webAreaURLs.contains(where: { $0.contains("/c/\(parentId)") })
        }
        return parentMatches.max(by: { $0.lastActivityAt < $1.lastActivityAt })
    }

    // MARK: - 执行用户点击驱动

    func recordOpenHostCooldown(
        for requestId: String,
        ttl: TimeInterval? = nil
    ) {
        guard !requestId.isEmpty else { return }
        let until = Date().addingTimeInterval(max(0, ttl ?? Self.inFlightCooldownSeconds))
        if let existing = inFlightCooldowns[requestId], existing > until {
            return
        }
        inFlightCooldowns[requestId] = until
    }

    func performChoice(_ choice: NativeAxApprovalChoice, for requestId: String) async {
        guard let handle = liveHandles[requestId] else {
            return
        }
        if choice == .openPanel || !handle.hasMountedAxCard {
            recordOpenHostCooldown(for: requestId)
            store?.showToast("已交回原窗口处理")
            activateFallbackPanel(for: handle, requestId: requestId)
            return
        }

        let targetRadioIndex = Self.selectRadioIndex(for: choice, in: handle.radioTitles)
        recordOpenHostCooldown(for: requestId, ttl: 4.0)

        let result: DirectClickResult
        if let mockExecutor = mockDirectClickExecutorForTesting {
            let mockOutcome = await mockExecutor(choice, requestId, targetRadioIndex)
            result = DirectClickResult(outcome: mockOutcome, reason: "mock", diagnostics: [:])
        } else {
            result = await performSilentBackgroundApprovalClick(
                handle: handle,
                choice: choice,
                targetRadioIndex: targetRadioIndex
            )
        }

        var traceData: [String: String] = result.diagnostics
        traceData["choice"] = choice.rawValue
        traceData["reason"] = result.reason

        switch result.outcome {
        case .succeeded:
            traceData["outcome"] = "succeeded"
            AppTraceRecorder.shared.record("native_ax_direct_click", data: traceData)
            store?.handleNativeAxApprovalOutcome(requestId: requestId, choice: choice, outcome: .succeeded)
            triggerImmediateScan()

        case .cardAlreadyGone:
            traceData["outcome"] = "already_gone"
            AppTraceRecorder.shared.record("native_ax_direct_click", data: traceData)
            store?.handleNativeAxApprovalOutcome(requestId: requestId, choice: choice, outcome: .cardAlreadyGone)
            triggerImmediateScan()

        case .fellBackToHostWindow:
            traceData["outcome"] = "fallback_open_host"
            AppTraceRecorder.shared.record("native_ax_direct_click", data: traceData)
            recordOpenHostCooldown(for: requestId)
            store?.handleNativeAxApprovalOutcome(requestId: requestId, choice: choice, outcome: .fellBackToHostWindow)
            activateFallbackPanel(for: handle, requestId: requestId)
        }
    }

    private func performSilentBackgroundApprovalClick(
        handle: LiveApprovalHandle,
        choice: NativeAxApprovalChoice,
        targetRadioIndex: Int?
    ) async -> DirectClickResult {
        let startNs = DispatchTime.now().uptimeNanoseconds
        let isFrontmost = mockAntigravityFrontmostForTesting ?? isAntigravityFrontmost()
        let isAccessibilityTrusted = skipLiveAXTreeScanForTesting
            ? (mockAccessibilityTrustedForTesting ?? true)
            : AXIsProcessTrusted()

        func makeResult(
            _ outcome: NativeAxDirectClickOutcome,
            reason: String,
            extra: [String: String] = [:]
        ) -> DirectClickResult {
            let elapsedMs = Int((DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000)
            var diag = extra
            diag["frontmost"] = isFrontmost ? "true" : "false"
            diag["targetRadioIdx"] = targetRadioIndex.map(String.init) ?? "nil"
            diag["cachedRadioCount"] = String(handle.radioTitles.count)
            diag["elapsedMs"] = String(elapsedMs)
            return DirectClickResult(outcome: outcome, reason: reason, diagnostics: diag)
        }

        guard isAccessibilityTrusted else {
            return makeResult(.fellBackToHostWindow, reason: "ax_untrusted")
        }
        guard let pid = resolveRunningAntigravityApp()?.processIdentifier else {
            return makeResult(.fellBackToHostWindow, reason: "no_app_pid")
        }

        let expectedHeadline = handle.headline
        let expectedRadioTitles = handle.radioTitles
        let verifyDelayNs = directClickVerifyDelayNsForTesting ?? 450_000_000
        let retryVerifyUs: useconds_t = directClickVerifyDelayNsForTesting != nil
            ? useconds_t(min(verifyDelayNs / 1_000, UInt64(UInt32.max)))
            : 450_000

        let rawOutcome: (NativeAxDirectClickOutcome, String, [String: String]) = await runOnAXQueue {
            let appElem = AXUIElementCreateApplication(pid)
            let initialScan = Self.scanAntigravityCards(appElem: appElem)
            var diag: [String: String] = [
                "mountedTabsCount": String(initialScan.mountedConversationIds.count),
                "scannedCardCount": String(initialScan.approvalCards.count)
            ]
            guard let freshCard = Self.findMatchingApprovalCard(
                in: initialScan.approvalCards,
                headline: expectedHeadline,
                radioTitles: expectedRadioTitles
            ) else {
                return (.cardAlreadyGone, "already_gone", diag)
            }

            var activeCard = freshCard
            let freshRadioIdx = Self.selectRadioIndex(for: choice, in: activeCard.radioTitles) ?? targetRadioIndex
            diag["freshRadioCount"] = String(activeCard.radioButtons.count)
            diag["freshRadioIdx"] = freshRadioIdx.map(String.init) ?? "nil"
            diag["hasSkipBtn"] = activeCard.skipButton != nil ? "true" : "false"
            diag["hasSubmitBtn"] = activeCard.submitButton != nil ? "true" : "false"

            if let idx = freshRadioIdx, activeCard.radioButtons.indices.contains(idx) {
                var currentRadio = activeCard.radioButtons[idx]
                let valBefore = Self.axIntAttribute(currentRadio, kAXValueAttribute as CFString)
                let selectedBefore = Self.isRadioButtonSelected(currentRadio)
                diag["radioValBefore"] = valBefore.map(String.init) ?? "nil"
                diag["radioSelBefore"] = selectedBefore ? "true" : "false"

                func rescanTargetCard() -> ExtractedApprovalCard? {
                    let latestCards = Self.scanAntigravityCards(appElem: appElem).approvalCards
                    return Self.findMatchingApprovalCard(
                        in: latestCards,
                        headline: expectedHeadline,
                        radioTitles: expectedRadioTitles
                    )
                }

                func checkSelectedAfterRescan() -> Bool {
                    if Self.isRadioButtonSelected(currentRadio) {
                        return true
                    }
                    if let rescanned = rescanTargetCard(),
                       rescanned.radioButtons.indices.contains(idx) {
                        activeCard = rescanned
                        currentRadio = rescanned.radioButtons[idx]
                        return Self.isRadioButtonSelected(currentRadio)
                    }
                    return false
                }

                var isSelected = selectedBefore
                if !isSelected {
                    // Stage 1: 直接对 AXRadioButton 发 AXPress，并用重扫句柄核验（兼容 React 重渲染换节点）
                    let pressErr1 = AXUIElementPerformAction(currentRadio, kAXPressAction as CFString)
                    diag["radioPressErr1"] = String(pressErr1.rawValue)
                    usleep(150_000)
                    isSelected = checkSelectedAfterRescan()
                    if isSelected {
                        diag["radioStage"] = "stage1_press"
                    }
                }

                if !isSelected {
                    // Stage 2: 子元素 AXFocused（不切窗）+ AXValue(1)/AXSelected(true) + AXPress
                    _ = AXUIElementSetAttributeValue(currentRadio, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                    _ = AXUIElementSetAttributeValue(currentRadio, kAXValueAttribute as CFString, NSNumber(value: 1))
                    _ = AXUIElementSetAttributeValue(currentRadio, kAXSelectedAttribute as CFString, kCFBooleanTrue)
                    let pressErr2 = AXUIElementPerformAction(currentRadio, kAXPressAction as CFString)
                    diag["radioPressErr2"] = String(pressErr2.rawValue)
                    usleep(160_000)
                    isSelected = checkSelectedAfterRescan()
                    if isSelected {
                        diag["radioStage"] = "stage2_focus_val_press"
                    }
                }

                if !isSelected {
                    // Stage 3: React 自定义单选行常把 onClick 绑在子文本或包裹单行 AXGroup 上
                    // 安全约束：父容器必须是仅含 1 个 AXRadioButton 且不含 AXButton 的单选项行
                    if let childTarget = Self.firstStaticTextDescendant(of: currentRadio) {
                        let childErr = AXUIElementPerformAction(childTarget, kAXPressAction as CFString)
                        diag["radioChildPressErr"] = String(childErr.rawValue)
                        usleep(150_000)
                        isSelected = checkSelectedAfterRescan()
                        if isSelected {
                            diag["radioStage"] = "stage3_child_press"
                        }
                    }
                    if !isSelected, let rowGroup = Self.safeSingleRadioParentGroup(of: currentRadio) {
                        let parentErr = AXUIElementPerformAction(rowGroup, kAXPressAction as CFString)
                        diag["radioParentPressErr"] = String(parentErr.rawValue)
                        usleep(180_000)
                        isSelected = checkSelectedAfterRescan()
                        if isSelected {
                            diag["radioStage"] = "stage3_parent_press"
                        }
                    }
                }

                let valAfter = Self.axIntAttribute(currentRadio, kAXValueAttribute as CFString)
                diag["radioValAfter"] = valAfter.map(String.init) ?? "nil"
                diag["radioSelAfter"] = isSelected ? "true" : "false"
                if activeCard.radioButtons.indices.contains(0) {
                    diag["radio0SelAfter"] = Self.isRadioButtonSelected(activeCard.radioButtons[0]) ? "true" : "false"
                }

                if !isSelected {
                    diag["radioActions"] = Self.axActionNames(currentRadio).joined(separator: ",")
                    diag["radioRawVal"] = Self.axRawAttributeSummary(currentRadio, kAXValueAttribute as CFString)
                    // 安全防线：
                    // - 拒绝时绝不在未确认选中 No 的情况下盲按 Submit（防止把默认选中的 Allow 误放行）
                    // - 始终允许时若未能选中目标单选框，也不应退回提交默认项
                    // - 允许本次时若明确读到未选中，同样回退到原窗口避免错点
                    if choice == .deny {
                        if let skipButton = activeCard.skipButton {
                            let skipErr = AXUIElementPerformAction(skipButton, kAXPressAction as CFString)
                            diag["skipPressErr"] = String(skipErr.rawValue)
                            let verifyUs = useconds_t(min(verifyDelayNs / 1_000, UInt64(UInt32.max)))
                            if verifyUs > 0 { usleep(verifyUs) }
                            let cardsAfterSkip = Self.scanAntigravityCards(appElem: appElem).approvalCards
                            if Self.findMatchingApprovalCard(
                                in: cardsAfterSkip,
                                headline: expectedHeadline,
                                radioTitles: expectedRadioTitles
                            ) == nil {
                                return (.succeeded, "ok_via_skip", diag)
                            }
                        }
                        return (.fellBackToHostWindow, "radio_not_selected", diag)
                    }
                    if choice == .allowAlways || valAfter == 0 {
                        return (.fellBackToHostWindow, "radio_not_selected", diag)
                    }
                }
            } else if choice == .allowAlways {
                return (.fellBackToHostWindow, "radio_not_found_allow_always", diag)
            } else if choice == .deny, activeCard.skipButton == nil {
                // 拒绝操作既没匹配到拒绝单选项也没有 Skip 按钮，绝不盲按 Submit！
                return (.fellBackToHostWindow, "radio_not_found_deny", diag)
            }

            let actionButton: AXUIElement?
            if choice == .deny && freshRadioIdx == nil, let skipButton = activeCard.skipButton {
                actionButton = skipButton
            } else {
                actionButton = activeCard.submitButton
            }
            guard let actionBtn = actionButton else {
                return (.fellBackToHostWindow, "no_action_button", diag)
            }

            let submitErr1 = AXUIElementPerformAction(actionBtn, kAXPressAction as CFString)
            diag["submitPressErr1"] = String(submitErr1.rawValue)

            let verifyUs = useconds_t(min(verifyDelayNs / 1_000, UInt64(UInt32.max)))
            if verifyUs > 0 {
                usleep(verifyUs)
            }
            let cardsAfterFirstPress = Self.scanAntigravityCards(appElem: appElem).approvalCards
            if Self.findMatchingApprovalCard(
                in: cardsAfterFirstPress,
                headline: expectedHeadline,
                radioTitles: expectedRadioTitles
            ) == nil {
                return (.succeeded, "ok_first_press", diag)
            }

            _ = AXUIElementSetAttributeValue(actionBtn, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            let submitErr2 = AXUIElementPerformAction(actionBtn, kAXPressAction as CFString)
            diag["submitPressErr2"] = String(submitErr2.rawValue)
            if retryVerifyUs > 0 {
                usleep(retryVerifyUs)
            }
            let cardsAfterSecondPress = Self.scanAntigravityCards(appElem: appElem).approvalCards
            if Self.findMatchingApprovalCard(
                in: cardsAfterSecondPress,
                headline: expectedHeadline,
                radioTitles: expectedRadioTitles
            ) == nil {
                return (.succeeded, "ok_second_press", diag)
            }
            return (.fellBackToHostWindow, "still_present_after_retry", diag)
        }

        return makeResult(rawOutcome.0, reason: rawOutcome.1, extra: rawOutcome.2)
    }

    private nonisolated static func findMatchingApprovalCard(
        in cards: [ExtractedApprovalCard],
        headline: String,
        radioTitles: [String]
    ) -> ExtractedApprovalCard? {
        if let exact = cards.first(where: { $0.headline == headline && $0.radioTitles == radioTitles }) {
            return exact
        }
        if cards.count == 1, cards[0].headline == headline {
            return cards[0]
        }
        return nil
    }

    nonisolated static func shouldDismissStaleSynthesizedCard(
        wasBackgroundSynthesized: Bool,
        resolvedExternally: Bool,
        targetConversationMounted: Bool
    ) -> Bool {
        resolvedExternally || (wasBackgroundSynthesized && targetConversationMounted)
    }

    private func activateFallbackPanel(for handle: LiveApprovalHandle, requestId: String) {
        mockFallbackPanelActivatedRequestIdsForTesting.append(requestId)
        store?.activateSessionPanel(
            sessionIds: handle.sessionIds,
            projectName: handle.projectName,
            cwd: handle.cwd,
            agentType: handle.agentType
        )
    }

    internal nonisolated static func selectRadioIndex(
        for choice: NativeAxApprovalChoice,
        in titles: [String]
    ) -> Int? {
        switch choice {
        case .openPanel:
            return nil
        case .allowOnce:
            if let exact = titles.firstIndex(where: {
                $0.hasPrefix("1 ")
                    || $0.localizedCaseInsensitiveContains("allow this time")
                    || $0.localizedCaseInsensitiveContains("allow once")
            }) {
                return exact
            }
            return titles.indices.first
        case .allowAlways:
            let alwaysIndices = titles.indices.filter {
                titles[$0].localizedCaseInsensitiveContains("always allow")
            }
            if let globalIndex = alwaysIndices.first(where: { titles[$0].hasPrefix("3 ") }) {
                return globalIndex
            }
            return alwaysIndices.last
        case .deny:
            return titles.firstIndex(where: { rawTitle in
                let trimmed = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                // 剥离任意前导数字序号（如 "2 No", "3 No, ...", "4 No (Esc)", "3. Deny"）
                var stripped = trimmed
                if let first = stripped.first, first.isNumber {
                    stripped = String(stripped.drop(while: { $0.isNumber || $0 == "." || $0 == ")" || $0 == " " }))
                }
                return stripped == "no"
                    || stripped.hasPrefix("no ")
                    || stripped.hasPrefix("no,")
                    || stripped.hasPrefix("no(")
                    || stripped.hasPrefix("no（")
                    || stripped.hasPrefix("don't")
                    || stripped.hasPrefix("do not")
                    || stripped == "deny"
                    || stripped.hasPrefix("deny ")
                    || stripped == "reject"
                    || stripped.hasPrefix("reject ")
                    || stripped == "cancel"
                    || stripped.hasPrefix("拒绝")
                    || stripped.hasPrefix("不允许")
            })
        }
    }

    // MARK: - AX 树遍历与卡片提取

    private nonisolated static func scanAntigravityCards(appElem: AXUIElement) -> ScannedAntigravityCards {
        var visitedNodes = 0
        var cards: [ExtractedApprovalCard] = []
        var retryCards: [ExtractedRetryCard] = []
        var seenCardKeys = Set<String>()
        var seenRetryKeys = Set<String>()
        var mountedConversationIds = Set<String>()
        var isTurboModeDetected = false

        let windowsResult = axWindowsWithError(of: appElem)
        for (windowIndex, window) in windowsResult.windows.enumerated() {
            if visitedNodes >= maxVisitedNodes { break }
            var ancestors: [AXUIElement] = []
            var webAreaURLs: [String] = []
            traverseWindowNode(
                window,
                windowIndex: windowIndex,
                depth: 0,
                insideToolbar: false,
                visitedNodes: &visitedNodes,
                ancestors: &ancestors,
                webAreaURLs: &webAreaURLs,
                cards: &cards,
                retryCards: &retryCards,
                seenCardKeys: &seenCardKeys,
                seenRetryKeys: &seenRetryKeys,
                mountedConversationIds: &mountedConversationIds,
                isTurboModeDetected: &isTurboModeDetected
            )
        }

        return ScannedAntigravityCards(
            approvalCards: cards,
            retryCards: retryCards,
            mountedConversationIds: mountedConversationIds,
            isTurboModeDetected: isTurboModeDetected,
            windowsError: windowsResult.error,
            windowCount: windowsResult.windows.count
        )
    }

    private nonisolated static func traverseWindowNode(
        _ element: AXUIElement,
        windowIndex: Int,
        depth: Int,
        insideToolbar: Bool,
        visitedNodes: inout Int,
        ancestors: inout [AXUIElement],
        webAreaURLs: inout [String],
        cards: inout [ExtractedApprovalCard],
        retryCards: inout [ExtractedRetryCard],
        seenCardKeys: inout Set<String>,
        seenRetryKeys: inout Set<String>,
        mountedConversationIds: inout Set<String>,
        isTurboModeDetected: inout Bool
    ) {
        guard depth <= maxSearchDepth, visitedNodes < maxVisitedNodes else { return }
        visitedNodes += 1

        let role = axStringAttribute(element, kAXRoleAttribute as CFString)
        let childInsideToolbar = insideToolbar || role == "AXToolbar"
        var pushedWebAreaURL = false
        if role == "AXWebArea",
           let url = axURLString(element)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !url.isEmpty {
            let lower = url.lowercased()
            let isRelevant = url.contains("/c/")
                || lower.hasPrefix("vscode-file://")
                || lower.hasPrefix("file://")
            if !isRelevant {
                return
            }
            if url.contains("/c/"), let convId = extractConversationId(from: [url]) {
                mountedConversationIds.insert(convId)
            }
            webAreaURLs.append(url)
            pushedWebAreaURL = true
        }
        defer {
            if pushedWebAreaURL {
                webAreaURLs.removeLast()
            }
        }

        if !isTurboModeDetected, isTurboModeIndicator(element, role: role, depth: depth, insideToolbar: childInsideToolbar) {
            isTurboModeDetected = true
        }

        if role == "AXButton" {
            if isSubmitButton(element) {
                if let card = extractApprovalCard(
                    submitButton: element,
                    ancestors: ancestors,
                    webAreaURLs: webAreaURLs
                ) {
                    let dedupKey = "\(card.headline)|\(card.radioTitles.joined(separator: "\n"))"
                    if seenCardKeys.insert(dedupKey).inserted {
                        cards.append(card)
                    }
                }
            } else if let buttonTitle = retryButtonTitle(element),
                      let retryCard = extractRetryCard(
                        retryButton: element,
                        retryButtonTitle: buttonTitle,
                        ancestors: ancestors,
                        webAreaURLs: webAreaURLs,
                        windowIndex: windowIndex
                      ) {
                let dedupKey = "\(retryCard.webAreaURLs.last ?? "win-\(windowIndex)")|\(retryCard.headline)|\(retryCard.buttonTitle)"
                if seenRetryKeys.insert(dedupKey).inserted {
                    retryCards.append(retryCard)
                }
            }
        }

        let children = axChildren(element)
        guard !children.isEmpty else { return }

        ancestors.append(element)
        defer { ancestors.removeLast() }

        let initialCardCount = cards.count
        let initialRetryCount = retryCards.count

        // 授权确认卡与网络中断 Retry 卡永远挂在聊天流最底部：倒序（自底向上）遍历子节点，
        // 哪怕会话已累积上百轮、数万个代码块 AX 节点，也能在前几百个节点内秒级命中，绝不因节点上限漏扫！
        for child in children.reversed() {
            if visitedNodes >= maxVisitedNodes { break }
            traverseWindowNode(
                child,
                windowIndex: windowIndex,
                depth: depth + 1,
                insideToolbar: childInsideToolbar,
                visitedNodes: &visitedNodes,
                ancestors: &ancestors,
                webAreaURLs: &webAreaURLs,
                cards: &cards,
                retryCards: &retryCards,
                seenCardKeys: &seenCardKeys,
                seenRetryKeys: &seenRetryKeys,
                mountedConversationIds: &mountedConversationIds,
                isTurboModeDetected: &isTurboModeDetected
            )
            // 单个 Antigravity 窗口同一时刻只挂载一个会话面板，命中确认卡或 Retry 卡后即可停止深挖上文历史消息
            if pushedWebAreaURL, (cards.count > initialCardCount || retryCards.count > initialRetryCount) {
                break
            }
        }
    }

    nonisolated static func shouldCheckTurboModeIndicator(
        role: String?,
        depth: Int,
        insideToolbar: Bool
    ) -> Bool {
        guard role == "AXButton" || role == "AXStaticText" else { return false }
        return insideToolbar || depth <= maxTurboCheckDepth
    }

    private nonisolated static func isTurboModeIndicator(
        _ element: AXUIElement,
        role: String?,
        depth: Int,
        insideToolbar: Bool
    ) -> Bool {
        guard shouldCheckTurboModeIndicator(role: role, depth: depth, insideToolbar: insideToolbar) else {
            return false
        }

        func matchesTurboKeyword(_ raw: String?) -> Bool {
            guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                return false
            }
            let lower = trimmed.lowercased()
            return lower == "turbo" || lower == "always proceed"
        }

        let primaryAttr = (role == "AXStaticText" ? kAXValueAttribute : kAXTitleAttribute) as CFString
        if let primary = axStringAttribute(element, primaryAttr)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !primary.isEmpty {
            return matchesTurboKeyword(primary)
        }

        let secondaryAttr = (role == "AXStaticText" ? kAXTitleAttribute : kAXValueAttribute) as CFString
        if let secondary = axStringAttribute(element, secondaryAttr)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !secondary.isEmpty {
            return matchesTurboKeyword(secondary)
        }

        return matchesTurboKeyword(axStringAttribute(element, kAXDescriptionAttribute as CFString))
    }

    private nonisolated static func extractApprovalCard(
        submitButton: AXUIElement,
        ancestors: [AXUIElement],
        webAreaURLs: [String]
    ) -> ExtractedApprovalCard? {
        let candidateAncestors = ancestors.suffix(maxAncestorLookupDepth).reversed()
        var fallbackCard: ExtractedApprovalCard?

        for ancestor in candidateAncestors {
            guard axStringAttribute(ancestor, kAXRoleAttribute as CFString) == "AXGroup" else {
                continue
            }
            guard let inspected = inspectCardContainer(
                ancestor,
                submitButton: submitButton,
                webAreaURLs: webAreaURLs
            ) else {
                continue
            }
            if inspected.hasAllowHeadline {
                return inspected.card
            }
            if fallbackCard == nil {
                fallbackCard = inspected.card
            }
        }

        return fallbackCard
    }

    private struct InspectedContainer {
        let card: ExtractedApprovalCard
        let hasAllowHeadline: Bool
    }

    private nonisolated static func inspectCardContainer(
        _ container: AXUIElement,
        submitButton: AXUIElement,
        webAreaURLs: [String]
    ) -> InspectedContainer? {
        var inspectedNodes = 0
        var radioTitles: [String] = []
        var radioButtons: [AXUIElement] = []
        var skipButton: AXUIElement?
        var headline: String?
        var hasAllowHeadline = false
        var fallbackHeadline: String?
        var previewTokens: [String] = []
        var foundFirstRadio = false

        func walkContainer(_ element: AXUIElement, depth: Int, insideButton: Bool) {
            guard depth <= maxCardInspectDepth, inspectedNodes < maxCardInspectNodes else {
                return
            }
            inspectedNodes += 1

            let role = axStringAttribute(element, kAXRoleAttribute as CFString)

            if role == "AXRadioButton" {
                foundFirstRadio = true
                if let title = radioButtonTitle(element), !title.isEmpty {
                    radioTitles.append(title)
                    radioButtons.append(element)
                }
                return
            }

            if role == "AXButton" {
                if skipButton == nil, isSkipOrDenyButton(element) {
                    skipButton = element
                }
                // 不把按钮内部文字（如 Copy / Skip / Submit）混入命令行预览。
                return
            }

            if (role == "AXStaticText" || role == "AXTextArea" || role == "AXTextField"), !insideButton {
                let rawValue = axStringAttribute(element, kAXValueAttribute as CFString)
                    ?? axStringAttribute(element, kAXTitleAttribute as CFString)
                if let rawValue {
                    let trimmed = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !hasAllowHeadline, role == "AXStaticText", trimmed.lowercased().hasPrefix("allow ") {
                        headline = trimmed
                        hasAllowHeadline = true
                    } else if !foundFirstRadio {
                        if hasAllowHeadline {
                            if !isAdvisoryNoticeLine(trimmed) {
                                previewTokens.append(rawValue)
                            }
                        } else if fallbackHeadline == nil, !trimmed.isEmpty, !isAdvisoryNoticeLine(trimmed) {
                            fallbackHeadline = trimmed
                        }
                    }
                }
            }

            for child in axChildren(element) {
                if inspectedNodes >= maxCardInspectNodes { break }
                walkContainer(child, depth: depth + 1, insideButton: insideButton || role == "AXButton")
            }
        }

        walkContainer(container, depth: 0, insideButton: false)

        // 防误报铁律：同一容器内必须同时包含 Submit 按钮（调用方已确认其为祖先）与 >= 2 个 AXRadioButton。
        guard radioTitles.count >= 2 else { return nil }

        let resolvedHeadline = headline ?? fallbackHeadline ?? "Allow tool execution?"
        let codePreview = normalizeCodePreview(previewTokens)

        return InspectedContainer(
            card: ExtractedApprovalCard(
                headline: resolvedHeadline,
                codePreview: codePreview,
                radioTitles: radioTitles,
                radioButtons: radioButtons,
                submitButton: submitButton,
                skipButton: skipButton,
                webAreaURLs: webAreaURLs
            ),
            hasAllowHeadline: hasAllowHeadline
        )
    }

    private nonisolated static func isSkipOrDenyButton(_ button: AXUIElement) -> Bool {
        guard let text = axButtonDisplayText(button)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased(),
              !text.isEmpty else {
            return false
        }
        let keywords = ["skip", "cancel", "reject", "deny", "跳过", "取消", "拒绝"]
        return keywords.contains { kw in
            text == kw || text.hasPrefix("\(kw) ") || text.hasPrefix("\(kw)(") || text.hasPrefix("\(kw)（")
        }
    }

    private nonisolated static func isSubmitButton(_ button: AXUIElement) -> Bool {
        if let title = axStringAttribute(button, kAXTitleAttribute as CFString)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !title.isEmpty {
            return title.hasPrefix("Submit")
        }
        for child in axChildren(button) {
            guard axStringAttribute(child, kAXRoleAttribute as CFString) == "AXStaticText" else {
                continue
            }
            if let value = axStringAttribute(child, kAXValueAttribute as CFString)?
                .trimmingCharacters(in: .whitespacesAndNewlines),
               value == "Submit" || value.hasPrefix("Submit") {
                return true
            }
        }
        return false
    }

    private nonisolated static func axButtonDisplayText(_ button: AXUIElement) -> String? {
        if let title = axStringAttribute(button, kAXTitleAttribute as CFString)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !title.isEmpty {
            return title
        }
        var texts: [String] = []
        func collectStaticText(_ elem: AXUIElement, depth: Int) {
            guard depth <= 2 else { return }
            for child in axChildren(elem) {
                let role = axStringAttribute(child, kAXRoleAttribute as CFString)
                if role == "AXStaticText" {
                    let text = (axStringAttribute(child, kAXValueAttribute as CFString)
                        ?? axStringAttribute(child, kAXTitleAttribute as CFString))?
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if let text, !text.isEmpty {
                        texts.append(text)
                    }
                } else {
                    collectStaticText(child, depth: depth + 1)
                }
            }
        }
        collectStaticText(button, depth: 0)
        let joined = texts.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        return joined.isEmpty ? nil : joined
    }

    internal nonisolated static func isRetryButtonText(_ text: String) -> Bool {
        let normalized = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return normalized == "retry"
            || normalized == "try again"
            || normalized == "重试"
            || normalized == "重新尝试"
    }

    internal nonisolated static func isNonRetryableAuthOrBillingText(_ text: String) -> Bool {
        let lower = text.lowercased()
        return lower.contains("authentication expired")
            || lower.contains("log back in")
            || lower.contains("sign in again")
            || lower.contains("unauthorized")
            || lower.contains("quota exceeded")
            || lower.contains("billing")
    }

    internal nonisolated static func isRetryableErrorHeadline(_ text: String) -> Bool {
        let lower = text.lowercased()
        let patterns = [
            "agent terminated due to error",
            "remote agents are busy",
            "network error",
            "connection failed",
            "connection lost",
            "connection closed",
            "connection reset",
            "unable to connect",
            "failed to connect",
            "timed out",
            "timeout",
            "something went wrong",
            "an error occurred",
            "internal error",
            "service unavailable",
            "temporarily unavailable",
            "overloaded",
            "rate limit",
            "too many requests",
            "fetch failed",
            "econnreset",
            "etimedout",
            "502",
            "503",
            "504",
            "429",
            "网络",
            "连接失败",
            "连接中断",
            "服务繁忙",
            "请求失败",
            "发生错误",
        ]
        return patterns.contains(where: { lower.contains($0) })
    }

    private nonisolated static func retryButtonTitle(_ button: AXUIElement) -> String? {
        guard let text = axButtonDisplayText(button), isRetryButtonText(text) else { return nil }
        return text
    }

    private nonisolated static func extractRetryCard(
        retryButton: AXUIElement,
        retryButtonTitle: String,
        ancestors: [AXUIElement],
        webAreaURLs: [String],
        windowIndex: Int
    ) -> ExtractedRetryCard? {
        var checkedGroups = 0
        for ancestor in ancestors.reversed() {
            guard axStringAttribute(ancestor, kAXRoleAttribute as CFString) == "AXGroup" else {
                continue
            }
            checkedGroups += 1
            if checkedGroups > maxRetryAncestorLookupDepth {
                break
            }
            if let card = inspectRetryCardContainer(
                ancestor,
                retryButton: retryButton,
                retryButtonTitle: retryButtonTitle,
                webAreaURLs: webAreaURLs,
                windowIndex: windowIndex
            ) {
                return card
            }
        }
        return nil
    }

    private nonisolated static func inspectRetryCardContainer(
        _ container: AXUIElement,
        retryButton: AXUIElement,
        retryButtonTitle: String,
        webAreaURLs: [String],
        windowIndex: Int
    ) -> ExtractedRetryCard? {
        var inspectedNodes = 0
        var matchedHeadline: String?
        var hasAuthExpiredText = false
        var hasCompanionButton = false

        func walk(_ element: AXUIElement, depth: Int) {
            guard depth <= maxCardInspectDepth,
                  inspectedNodes < maxRetryCardInspectNodes,
                  !hasAuthExpiredText else {
                return
            }
            inspectedNodes += 1

            let role = axStringAttribute(element, kAXRoleAttribute as CFString)

            if role == "AXButton" {
                let desc = axStringAttribute(element, kAXDescriptionAttribute as CFString)?
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let title = axStringAttribute(element, kAXTitleAttribute as CFString)?
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let label = axButtonDisplayText(element)

                if let desc, isNonRetryableAuthOrBillingText(desc) {
                    hasAuthExpiredText = true
                    return
                }
                if let label, isNonRetryableAuthOrBillingText(label) {
                    hasAuthExpiredText = true
                    return
                }

                if label == "Copy debug info"
                    || label == "Copied!"
                    || desc == "Dismiss"
                    || title == "Dismiss"
                    || label == "Dismiss" {
                    hasCompanionButton = true
                }
                return
            }

            if role == "AXStaticText" {
                let rawText = (axStringAttribute(element, kAXValueAttribute as CFString)
                    ?? axStringAttribute(element, kAXTitleAttribute as CFString)
                    ?? axStringAttribute(element, kAXDescriptionAttribute as CFString))?
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if let rawText, !rawText.isEmpty {
                    if isNonRetryableAuthOrBillingText(rawText) {
                        hasAuthExpiredText = true
                        return
                    }
                    if matchedHeadline == nil, isRetryableErrorHeadline(rawText) {
                        matchedHeadline = rawText
                    }
                }
            }

            for child in axChildren(element) {
                if inspectedNodes >= maxRetryCardInspectNodes || hasAuthExpiredText { break }
                walk(child, depth: depth + 1)
            }
        }

        walk(container, depth: 0)

        guard !hasAuthExpiredText,
              let matchedHeadline else {
            return nil
        }
        _ = hasCompanionButton

        return ExtractedRetryCard(
            headline: matchedHeadline,
            buttonTitle: retryButtonTitle,
            retryButton: retryButton,
            webAreaURLs: webAreaURLs,
            windowIndex: windowIndex
        )
    }

    private nonisolated static func radioButtonTitle(_ element: AXUIElement) -> String? {
        if let title = axStringAttribute(element, kAXTitleAttribute as CFString)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !title.isEmpty {
            return title
        }
        var childTexts: [String] = []
        for child in axChildren(element) {
            if axStringAttribute(child, kAXRoleAttribute as CFString) == "AXStaticText",
               let val = axStringAttribute(child, kAXValueAttribute as CFString)?
                .trimmingCharacters(in: .whitespacesAndNewlines),
               !val.isEmpty {
                childTexts.append(val)
            }
        }
        let joined = childTexts.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        if !joined.isEmpty {
            return joined
        }
        return axStringAttribute(element, kAXDescriptionAttribute as CFString)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    internal nonisolated static func interpretAXBool(_ value: Any?) -> Bool? {
        guard let value else { return nil }
        if let boolVal = value as? Bool {
            return boolVal
        }
        if let numVal = value as? NSNumber {
            return numVal.intValue == 1 || numVal.boolValue
        }
        if let strVal = value as? String {
            let trimmed = strVal.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if trimmed == "1" || trimmed == "true" {
                return true
            }
            if trimmed == "0" || trimmed == "false" {
                return false
            }
            return nil
        }
        return nil
    }

    internal nonisolated static func isPressLikelyUnmounted(_ error: AXError) -> Bool {
        error == .success || error == .invalidUIElement || error == .cannotComplete
    }

    // MARK: - 会话归属匹配与命令展示

    private nonisolated static func matchBestSession(
        for card: ExtractedApprovalCard,
        in sessions: [LiveSessionSnapshot]
    ) -> LiveSessionSnapshot? {
        let candidates = sessions.filter {
            $0.isActive && $0.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity"
        }
        guard !candidates.isEmpty else { return nil }

        let radioTitles = card.radioTitles
        let quotedCommands = extractQuotedCommands(from: radioTitles)
        let normalizedPreview = card.codePreview.map(normalizeToolIdentifier)

        var bestSession: LiveSessionSnapshot?
        var bestScore = 0

        for session in candidates {
            var score = 0
            let toolDetail = session.activeTool?.detail?.trimmingCharacters(in: .whitespacesAndNewlines)
            let toolName = session.activeTool?.toolName.trimmingCharacters(in: .whitespacesAndNewlines)

            // 1) activeTool.detail 与 codePreview 互相包含，或单选项单引号内命令名出现在 detail 中 → +100
            if let toolDetail, !toolDetail.isEmpty {
                let previewMatched: Bool
                if let preview = card.codePreview, !preview.isEmpty {
                    previewMatched = toolDetail.localizedCaseInsensitiveContains(preview)
                        || preview.localizedCaseInsensitiveContains(toolDetail)
                } else {
                    previewMatched = false
                }
                let quotedMatched = quotedCommands.contains { cmd in
                    toolDetail.localizedCaseInsensitiveContains(cmd)
                }
                if previewMatched || quotedMatched {
                    score += 100
                }
            }

            // 2) activeTool.toolName（去 mcp_ 并将 _ / - / / 归一）与 codePreview 归一匹配 → +100
            if let toolName, !toolName.isEmpty,
               let normalizedPreview, !normalizedPreview.isEmpty {
                let normalizedTool = normalizeToolIdentifier(toolName)
                if normalizedTool.count >= 3,
                   normalizedPreview == normalizedTool
                    || normalizedPreview.contains(normalizedTool)
                    || normalizedTool.contains(normalizedPreview) {
                    score += 100
                }
            }

            // 3) 卡片标题包含 session.projectName（不区分大小写）→ +50
            let project = session.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !project.isEmpty, card.headline.localizedCaseInsensitiveContains(project) {
                score += 50
            }

            // 4) 外层 AXWebArea 的 AXURL 包含 /c/<sessionId> (+160) 或 /c/<parentId> (+120)
            if !session.sessionId.isEmpty,
               card.webAreaURLs.contains(where: { $0.contains("/c/\(session.sessionId)") }) {
                score += 160
            } else if let parentId = session.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !parentId.isEmpty,
                      card.webAreaURLs.contains(where: { $0.contains("/c/\(parentId)") }) {
                score += 120
            }

            // 5) 处于 executingTool / waitingUser / stalled 的活跃 Antigravity 会话基础分 +10
            switch session.liveState {
            case .executingTool, .waitingUser, .stalled:
                score += 10
            case .idle, .thinking, .compacting, .aborted:
                break
            }

            guard score > 0 else { continue }

            if bestSession == nil || isBetterMatch(
                lhsScore: score,
                lhs: session,
                rhsScore: bestScore,
                rhs: bestSession!
            ) {
                bestScore = score
                bestSession = session
            }
        }

        return bestSession
    }

    private nonisolated static func isBetterMatch(
        lhsScore: Int,
        lhs: LiveSessionSnapshot,
        rhsScore: Int,
        rhs: LiveSessionSnapshot
    ) -> Bool {
        if lhsScore != rhsScore {
            return lhsScore > rhsScore
        }
        if lhs.lastActivityAt != rhs.lastActivityAt {
            return lhs.lastActivityAt > rhs.lastActivityAt
        }
        return lhs.sessionId < rhs.sessionId
    }

    private nonisolated static func resolveDisplayCommand(
        for card: ExtractedApprovalCard,
        matchedSession: LiveSessionSnapshot?
    ) -> String? {
        let preview = card.codePreview.flatMap { normalizeCodePreview([$0]) }
        let nonEmptyPreview = (preview?.isEmpty == false) ? preview : nil
        let quotedCommands = extractQuotedCommands(from: card.radioTitles)

        if let tool = matchedSession?.activeTool,
           tool.toolName == "run_command",
           let detail = tool.detail?.trimmingCharacters(in: .whitespacesAndNewlines),
           !detail.isEmpty {
            let matchesPreview: Bool
            if let nonEmptyPreview {
                matchesPreview = detail.localizedCaseInsensitiveContains(nonEmptyPreview)
                    || nonEmptyPreview.localizedCaseInsensitiveContains(detail)
                    || quotedCommands.contains { detail.localizedCaseInsensitiveContains($0) || $0.localizedCaseInsensitiveContains(detail) }
            } else {
                matchesPreview = true
            }
            if matchesPreview {
                return detail
            }
        }

        if let nonEmptyPreview {
            return nonEmptyPreview
        }

        if let detail = matchedSession?.activeTool?.detail?.trimmingCharacters(in: .whitespacesAndNewlines),
           !detail.isEmpty {
            return detail
        }

        return quotedCommands.first
    }

    // MARK: - 文本规整与稳定 ID

    nonisolated static func formatSynthesizedHeadline(for session: LiveSessionSnapshot) -> String {
        let toolName = session.activeTool?.toolName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let lowerTool = toolName.lowercased().replacingOccurrences(of: "-", with: "_")
        if lowerTool.hasPrefix("mcp_") || lowerTool == "call_mcp_tool" {
            return "Allow using this MCP tool?"
        }
        if ["read_file", "view_file", "list_dir"].contains(lowerTool) {
            return "Allow read access to this path?"
        }
        if ["edit_file", "write_file", "create_file", "delete_file"].contains(lowerTool) {
            return "Allow write access to this path?"
        }
        if let rawSummary = session.activeTool?.toolSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawSummary.isEmpty {
            var stripped = rawSummary
            while let last = stripped.last, last == "." || last == "?" {
                stripped.removeLast()
            }
            stripped = stripped.trimmingCharacters(in: .whitespacesAndNewlines)
            if !stripped.isEmpty {
                let scalars = Array(stripped.unicodeScalars)
                let adjusted: String
                if scalars.count >= 2,
                   scalars[0].value >= 0x41 && scalars[0].value <= 0x5A,
                   scalars[1].value >= 0x61 && scalars[1].value <= 0x7A {
                    adjusted = String(scalars[0]).lowercased() + String(stripped.dropFirst())
                } else {
                    adjusted = stripped
                }
                return "Allow \(adjusted)?"
            }
        }
        if let waitingPrompt = session.waitingPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
           !waitingPrompt.isEmpty {
            if waitingPrompt.contains("文件读取") {
                return "Allow read access to this path?"
            }
            if waitingPrompt.contains("文件写入") {
                return "Allow write access to this path?"
            }
        }
        return "Allow command execution?"
    }

    private nonisolated static func resolveBackgroundDisplayCommand(for session: LiveSessionSnapshot) -> String? {
        if let detail = session.activeTool?.detail?.trimmingCharacters(in: .whitespacesAndNewlines),
           !detail.isEmpty {
            return detail
        }
        let toolName = session.activeTool?.toolName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if toolName.lowercased().hasPrefix("mcp_") {
            let dropped = String(toolName.dropFirst(4)).trimmingCharacters(in: .whitespacesAndNewlines)
            return dropped.isEmpty ? nil : dropped
        }
        return toolName.isEmpty ? nil : toolName
    }

    private nonisolated static func makeStableRequestId(
        matchedSession: LiveSessionSnapshot?,
        headline: String,
        rawPreview: String
    ) -> String {
        if let callId = matchedSession?.activeTool?.callId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !callId.isEmpty {
            return "\(PulseStore.nativeAxRequestPrefix)call:\(stableSlug(callId))"
        }
        if let sid = matchedSession?.sessionId.trimmingCharacters(in: .whitespacesAndNewlines),
           !sid.isEmpty {
            return "\(PulseStore.nativeAxRequestPrefix)session:\(stableSlug(sid)):\(stableSlug(rawPreview))"
        }
        return makeRequestId(headline: headline, rawPreview: rawPreview)
    }

    private nonisolated static func makeRequestId(
        headline: String,
        rawPreview: String
    ) -> String {
        let headlineSlug = stableSlug(headline)
        let previewSlug = stableSlug(rawPreview)
        return "\(PulseStore.nativeAxRequestPrefix)\(headlineSlug):\(previewSlug)"
    }

    private nonisolated static func stableSlug(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in trimmed.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1_099_511_628_211
        }
        let hashSuffix = String(format: "%08llx", hash & 0xffff_ffff)
        let asciiPrefix = trimmed
            .lowercased()
            .unicodeScalars
            .map { scalar -> Character in
                if CharacterSet.alphanumerics.contains(scalar) && scalar.isASCII {
                    return Character(scalar)
                }
                return "-"
            }
        let collapsed = String(asciiPrefix)
            .replacingOccurrences(of: "-+", with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        let prefix = String(collapsed.prefix(20))
        return prefix.isEmpty ? hashSuffix : "\(prefix)-\(hashSuffix)"
    }

    private nonisolated static func normalizeToolIdentifier(_ raw: String) -> String {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if value.hasPrefix("mcp_") {
            value = String(value.dropFirst(4))
        }
        return value
            .replacingOccurrences(of: "_", with: "/")
            .replacingOccurrences(of: "-", with: "/")
            .replacingOccurrences(of: " ", with: "/")
            .replacingOccurrences(of: "/+", with: "/", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    internal nonisolated static func extractQuotedCommands(from radioTitles: [String]) -> [String] {
        var results: [String] = []
        let pattern = "'([^']{2,320})'"
        guard let regex = try? NSRegularExpression(pattern: pattern) else {
            return results
        }
        for title in radioTitles where title.localizedCaseInsensitiveContains("allow") {
            let range = NSRange(title.startIndex..<title.endIndex, in: title)
            for match in regex.matches(in: title, range: range) {
                guard match.numberOfRanges > 1,
                      let cmdRange = Range(match.range(at: 1), in: title) else {
                    continue
                }
                let cmd = String(title[cmdRange])
                    .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !cmd.isEmpty, !isAdvisoryNoticeLine(cmd), !results.contains(cmd) {
                    results.append(cmd)
                }
            }
        }
        return results
    }

    /// 判断一段文本是否为 Antigravity 原生审批卡片的风险警示/说明副标题，
    /// 避免把诸如 `"This action has been flagged as potentially unsafe."` 误抓成命令行文本。
    internal nonisolated static func isAdvisoryNoticeLine(_ raw: String) -> Bool {
        let trimmed = raw
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let lower = trimmed.lowercased()
        let noticeSubstrings = [
            "flagged as potentially unsafe",
            "has been flagged as potentially unsafe",
            "this action has been flagged",
            "this command has been flagged",
            "this action requires your approval",
            "this command requires your approval",
            "outside of the workspace",
            "outside the workspace",
        ]
        if noticeSubstrings.contains(where: { lower.contains($0) }) {
            // 仅拦截自然语言警示语，不误伤含典型 shell 管道/引号/重定向或以真实命令开头的文本
            let startsLikeSentence = lower.hasPrefix("this ")
                || lower.hasPrefix("warning:")
                || lower.hasPrefix("caution:")
                || lower.hasPrefix("note:")
                || lower.hasPrefix("potentially unsafe")
            if startsLikeSentence && !trimmed.contains("|") && !trimmed.contains("&&") && !trimmed.contains(";") {
                return true
            }
        }
        return false
    }

    internal nonisolated static func normalizeCodePreview(_ tokens: [String]) -> String? {
        let filteredTokens = tokens.filter { token in
            let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
            return !isAdvisoryNoticeLine(trimmed)
        }
        let joined = filteredTokens.joined()
        guard !joined.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        let lines = joined
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")
            .map { line in
                line.replacingOccurrences(of: "[ \\t]+", with: " ", options: .regularExpression)
                    .trimmingCharacters(in: .whitespaces)
            }
            .filter { !$0.isEmpty && !isAdvisoryNoticeLine($0) }
        let normalized = lines.joined(separator: "\n")
        return normalized.isEmpty ? nil : normalized
    }

    // MARK: - 宿主进程与 AX 属性读取

    private nonisolated static func isAntigravityApplication(_ app: NSRunningApplication) -> Bool {
        let bundleId = app.bundleIdentifier?.lowercased() ?? ""
        let name = app.localizedName?.lowercased() ?? ""
        return bundleId.contains("antigravity") || name.contains("antigravity")
    }

    private func resolveRunningAntigravityApp() -> NSRunningApplication? {
        if let cached = cachedAntigravityApp, !cached.isTerminated {
            return cached
        }
        cachedAntigravityApp = nil

        let selfPid = ProcessInfo.processInfo.processIdentifier
        if let frontmost = NSWorkspace.shared.frontmostApplication,
           frontmost.processIdentifier != selfPid,
           frontmost.activationPolicy == .regular,
           Self.isAntigravityApplication(frontmost) {
            cachedAntigravityApp = frontmost
            return frontmost
        }

        let now = Date()
        if now.timeIntervalSince(lastAntigravityAppLookupAt) < Self.antigravityAppNegativeLookupCooldownSeconds {
            return nil
        }
        lastAntigravityAppLookupAt = now

        let running = NSWorkspace.shared.runningApplications.filter {
            $0.processIdentifier != selfPid
        }
        let regular = running.filter { $0.activationPolicy == .regular }
        let pools = regular.isEmpty ? [running] : [regular, running]
        for pool in pools {
            if let match = pool.first(where: { Self.isAntigravityApplication($0) }) {
                cachedAntigravityApp = match
                return match
            }
        }
        return nil
    }

    private nonisolated static func axWindowsWithError(of appElem: AXUIElement) -> (windows: [AXUIElement], error: AXError) {
        var value: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &value)
        guard error == .success,
              let windows = value as? [AXUIElement] else {
            return ([], error)
        }
        var standardWindows: [AXUIElement] = []
        var otherWindows: [AXUIElement] = []
        for window in windows {
            guard axStringAttribute(window, kAXRoleAttribute as CFString) == "AXWindow" else {
                continue
            }
            if axStringAttribute(window, kAXSubroleAttribute as CFString) == "AXStandardWindow" {
                standardWindows.append(window)
            } else {
                otherWindows.append(window)
            }
        }
        return (standardWindows + otherWindows, .success)
    }

    private nonisolated static func axWindows(of appElem: AXUIElement) -> [AXUIElement] {
        axWindowsWithError(of: appElem).windows
    }

    private nonisolated static func axChildren(_ elem: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, kAXChildrenAttribute as CFString, &value) == .success,
              let children = value as? [AXUIElement] else {
            return []
        }
        return children
    }

    private nonisolated static func axStringAttribute(_ elem: AXUIElement, _ attribute: CFString) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, attribute, &value) == .success,
              let str = value as? String else {
            return nil
        }
        return str
    }

    private nonisolated static func axIntAttribute(_ elem: AXUIElement, _ attribute: CFString) -> Int? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, attribute, &value) == .success,
              let value else {
            return nil
        }
        if let num = value as? NSNumber {
            return num.intValue
        }
        if let intVal = value as? Int {
            return intVal
        }
        return nil
    }

    private nonisolated static func axBoolAttribute(_ elem: AXUIElement, _ attribute: CFString) -> Bool? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, attribute, &value) == .success,
              let value else {
            return nil
        }
        if let boolVal = value as? Bool {
            return boolVal
        }
        if let num = value as? NSNumber {
            return num.boolValue
        }
        return nil
    }

    private nonisolated static func isRadioButtonSelected(_ radio: AXUIElement) -> Bool {
        if axIntAttribute(radio, kAXValueAttribute as CFString) == 1 {
            return true
        }
        if axBoolAttribute(radio, kAXSelectedAttribute as CFString) == true {
            return true
        }
        if let rawStr = axStringAttribute(radio, kAXValueAttribute as CFString)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased(),
           rawStr == "1" || rawStr == "true" {
            return true
        }
        return false
    }

    private nonisolated static func firstStaticTextDescendant(
        of elem: AXUIElement,
        maxDepth: Int = 3
    ) -> AXUIElement? {
        guard maxDepth > 0 else { return nil }
        for child in axChildren(elem) {
            if axStringAttribute(child, kAXRoleAttribute as CFString) == "AXStaticText" {
                return child
            }
            if let nested = firstStaticTextDescendant(of: child, maxDepth: maxDepth - 1) {
                return nested
            }
        }
        return nil
    }

    /// 仅当直接父节点是 AXGroup 且该容器内只包含最多 1 个 AXRadioButton、0 个 AXButton 时，
    /// 才允许作为 React 单选项行容器的兜底点击目标（防止误点整个卡片或其他按钮）。
    private nonisolated static func safeSingleRadioParentGroup(of radio: AXUIElement) -> AXUIElement? {
        var parentRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(radio, kAXParentAttribute as CFString, &parentRef) == .success,
              let parentRef,
              CFGetTypeID(parentRef) == AXUIElementGetTypeID() else {
            return nil
        }
        let parent = unsafeBitCast(parentRef, to: AXUIElement.self)
        guard axStringAttribute(parent, kAXRoleAttribute as CFString) == "AXGroup" else {
            return nil
        }
        var radioCount = 0
        var buttonCount = 0
        var inspected = 0
        func countControls(_ node: AXUIElement, depth: Int) {
            guard depth <= 3, inspected < 40 else { return }
            inspected += 1
            let role = axStringAttribute(node, kAXRoleAttribute as CFString)
            if role == "AXRadioButton" { radioCount += 1 }
            if role == "AXButton" { buttonCount += 1 }
            if radioCount > 1 || buttonCount > 0 { return }
            for child in axChildren(node) {
                countControls(child, depth: depth + 1)
                if radioCount > 1 || buttonCount > 0 { return }
            }
        }
        countControls(parent, depth: 0)
        return (radioCount <= 1 && buttonCount == 0) ? parent : nil
    }

    private nonisolated static func axActionNames(_ elem: AXUIElement) -> [String] {
        var namesRef: CFArray?
        guard AXUIElementCopyActionNames(elem, &namesRef) == .success,
              let names = namesRef as? [String] else {
            return []
        }
        return names
    }

    private nonisolated static func axRawAttributeSummary(_ elem: AXUIElement, _ attribute: CFString) -> String {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(elem, attribute, &value)
        guard err == .success else {
            return "err(\(err.rawValue))"
        }
        guard let value else { return "nil" }
        let typeName = String(describing: type(of: value))
        if let num = value as? NSNumber {
            return "\(typeName):\(num.stringValue)"
        }
        if let str = value as? String {
            return "\(typeName):len=\(str.count)"
        }
        return typeName
    }

    private nonisolated static func axURLString(_ elem: AXUIElement) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, "AXURL" as CFString, &value) == .success,
              let value else {
            return nil
        }
        if let url = value as? URL {
            return url.absoluteString
        }
        if let str = value as? String {
            return str
        }
        return nil
    }
}
