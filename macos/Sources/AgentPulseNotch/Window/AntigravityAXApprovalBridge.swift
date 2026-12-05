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
        let radioButtons: [(title: String, element: AXUIElement)]
        let submitButton: AXUIElement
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

        static let empty = ScannedAntigravityCards(
            approvalCards: [],
            retryCards: [],
            mountedConversationIds: [],
            isTurboModeDetected: false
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

    private struct LiveApprovalHandle: @unchecked Sendable {
        let headline: String
        let codePreview: String?
        let radioButtons: [(title: String, element: AXUIElement)]
        let submitButton: AXUIElement?
        let skipButton: AXUIElement?
        let sessionIds: [String]
        let projectName: String
        let cwd: String
        let agentType: String
    }

    private nonisolated static let pollIntervalNs: UInt64 = 1_200_000_000
    private nonisolated static let maxSearchDepth = 56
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
    private static let physicalCardCooldownSeconds: TimeInterval = 2.5
    private static let backgroundSynthesizedCooldownSeconds: TimeInterval = 8.0

    private weak var store: PulseStore?
    private var pollTask: Task<Void, Never>?
    private var liveHandles: [String: LiveApprovalHandle] = [:]
    private var firstSeenAtMs: [String: Double] = [:]
    private var inFlightCooldowns: [String: Date] = [:]
    private var physicalCardCooldowns: [String: Date] = [:]
    private var recentlyResolvedUntil: [String: Date] = [:]
    private var retryStreaks: [String: RetryStreakState] = [:]
    private var retryClickCooldowns: [String: Date] = [:]
    private var backgroundSwitchCooldowns: [String: Date] = [:]
    private var configuredManualAXPids = Set<pid_t>()
    private var isScanning = false
    private var needsRescan = false
    private var activeUserChoiceCount = 0
    var skipLiveAXTreeScanForTesting = false
    var mockScanObservationForTesting: (mountedConversationIds: Set<String>, isTurboModeDetected: Bool)?
    nonisolated(unsafe) private var workspaceActivationObserver: NSObjectProtocol?

    init(store: PulseStore) {
        self.store = store
        workspaceActivationObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, let store = self.store else { return }
                self.syncPollingState(isStoreRunning: store.isRunning)
                if store.isRunning, self.shouldPoll() {
                    self.triggerImmediateScan()
                }
            }
        }
    }

    deinit {
        if let workspaceActivationObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceActivationObserver)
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
        guard isStoreRunning, shouldPoll() else {
            stopPolling()
            return
        }
        guard pollTask == nil else { return }

        pollTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.scanAndSync()
                try? await Task.sleep(nanoseconds: Self.pollIntervalNs)
            }
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
        liveHandles.removeAll()
        store?.syncNativeAxInteractions([])
    }

    func triggerImmediateScan() {
        guard let store, store.isRunning, shouldPoll() else { return }
        syncPollingState(isStoreRunning: true)
        Task { @MainActor [weak self] in
            await self?.scanAndSync()
        }
    }

    private func shouldPoll() -> Bool {
        guard let store, store.isConnected else { return false }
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
                    && (nowMs - session.lastActivityAt) < 300_000
            }) {
                return true
            }
        }
        return false
    }

    private func isAntigravityFrontmost() -> Bool {
        guard let frontmost = NSWorkspace.shared.frontmostApplication else { return false }
        let bundleId = frontmost.bundleIdentifier?.lowercased() ?? ""
        let name = frontmost.localizedName?.lowercased() ?? ""
        return bundleId.contains("antigravity") || name.contains("antigravity")
    }

    // MARK: - 扫描与交互同步

    private func scanAndSync() async {
        if activeUserChoiceCount > 0 {
            needsRescan = true
            return
        }
        if isScanning {
            needsRescan = true
            return
        }
        isScanning = true
        defer { isScanning = false }

        repeat {
            if activeUserChoiceCount > 0 {
                needsRescan = true
                break
            }
            needsRescan = false
            await performSingleScan()
        } while needsRescan && !Task.isCancelled
    }

    private func performSingleScan() async {
        guard let store else { return }

        let scanned: ScannedAntigravityCards
        if !skipLiveAXTreeScanForTesting, AXIsProcessTrusted(), let antigravityApp = resolveRunningAntigravityApp() {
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
            if let mock = mockScanObservationForTesting {
                scanned = ScannedAntigravityCards(
                    approvalCards: [],
                    retryCards: [],
                    mountedConversationIds: mock.mountedConversationIds,
                    isTurboModeDetected: mock.isTurboModeDetected
                )
            } else {
                scanned = .empty
            }
        }
        let cards = scanned.approvalCards
        let retryCards = scanned.retryCards

        let now = Date()
        let nowMs = now.timeIntervalSince1970 * 1000
        pruneExpiredCooldowns(now: now)

        let latestSessions = store.rawSessionsForAxBridge
        var nextHandles: [String: LiveApprovalHandle] = [:]
        var activeRequests: [InteractionRequest] = []
        var activeIds = Set<String>()
        var coveredSessionIds = Set<String>()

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
            let rawPreview = displayCommand ?? card.codePreview ?? card.radioButtons.map(\.title).joined(separator: "|")
            let requestId = Self.makeStableRequestId(
                matchedSession: matchedSession,
                headline: card.headline,
                rawPreview: rawPreview
            )

            // 防止重名卡在同一帧重复写入；超过 2.5s 后物理卡一律放行展示。
            guard activeIds.insert(requestId).inserted else { continue }
            if let inFlightUntil = inFlightCooldowns[requestId], inFlightUntil > now {
                if let existing = liveHandles[requestId] {
                    nextHandles[requestId] = existing
                }
                continue
            }
            if let physicalGateUntil = physicalCardCooldowns[requestId], physicalGateUntil > now {
                continue
            }

            let createdAt = firstSeenAtMs[requestId] ?? nowMs
            firstSeenAtMs[requestId] = createdAt

            let radioTitles = card.radioButtons.map(\.title)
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

            nextHandles[requestId] = LiveApprovalHandle(
                headline: card.headline,
                codePreview: card.codePreview,
                radioButtons: card.radioButtons,
                submitButton: card.submitButton,
                skipButton: card.skipButton,
                sessionIds: sessionIds,
                projectName: resolvedProjectName,
                cwd: resolvedCwd,
                agentType: "antigravity"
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
                    )
                )
            )
        }

        // 后台面板（未在 AXWebArea 挂载 DOM）的 Antigravity waitingUser 会话兜底合成确认卡。
        for session in latestSessions {
            guard session.isActive,
                  session.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "antigravity",
                  session.liveState == .waitingUser,
                  !coveredSessionIds.contains(session.sessionId) else {
                continue
            }

            // Rule 1 (Foreground Mounted Ground-Truth):
            // 会话已在某个 Antigravity 窗口挂载 DOM 且 AX 扫描未见任何授权弹窗 → 100% 为假阳性，立即跳过。
            if scanned.mountedConversationIds.contains(session.sessionId) {
                continue
            }

            // Rule 2 (No Subagent Synthesis):
            // Subagent 永远不拥有独立侧栏会话 Tab，禁止后台合成或尝试切面板。
            if let parent = session.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !parent.isEmpty {
                continue
            }

            let toolName = session.activeTool?.toolName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let lowerTool = toolName.lowercased()
            let trimmedPrompt = session.waitingPrompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if lowerTool.contains("ask_question") || lowerTool.contains("ask_user") || trimmedPrompt == "等待你回答问题" {
                continue
            }

            // Rule 3 (Turbo Mode Filter):
            // Turbo / Always Proceed 模式下，普通沙箱命令不会弹窗；仅在明确需要审批（如工作区外文件访问）时才合成。
            if scanned.isTurboModeDetected {
                let requiresApproval = session.activeTool?.requiresApprovalHint == true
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
            if let cooldownUntil = recentlyResolvedUntil[requestId], cooldownUntil > now {
                continue
            }

            let createdAt = firstSeenAtMs[requestId] ?? nowMs
            firstSeenAtMs[requestId] = createdAt

            var sessionIds = [session.sessionId]
            if let parent = session.parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !parent.isEmpty,
               !sessionIds.contains(parent) {
                sessionIds.append(parent)
            }

            let projectName = session.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedProjectName = projectName.isEmpty ? "Antigravity" : projectName
            let resolvedCwd = session.cwd

            nextHandles[requestId] = LiveApprovalHandle(
                headline: headline,
                codePreview: displayCommand,
                radioButtons: [],
                submitButton: nil,
                skipButton: nil,
                sessionIds: sessionIds,
                projectName: resolvedProjectName,
                cwd: resolvedCwd,
                agentType: "antigravity"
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
                    reason: nil,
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
                        reason: nil,
                        cwd: resolvedCwd
                    )
                )
            )
        }

        // 清理已消失且不在冷却期内的时间戳缓存。
        firstSeenAtMs = firstSeenAtMs.filter { key, _ in
            activeIds.contains(key)
                || (inFlightCooldowns[key].map { $0 > now } ?? false)
                || (physicalCardCooldowns[key].map { $0 > now } ?? false)
                || (recentlyResolvedUntil[key].map { $0 > now } ?? false)
        }
        liveHandles = nextHandles
        let mountedCleanSessionIds = scanned.mountedConversationIds.subtracting(coveredSessionIds)
        store.updateAntigravityMountObservation(
            mountedCleanSessionIds: mountedCleanSessionIds,
            allMountedSessionIds: scanned.mountedConversationIds,
            isTurboMode: scanned.isTurboModeDetected
        )
        store.syncNativeAxInteractions(activeRequests)

        await processAutoRetries(
            retryCards: retryCards,
            latestSessions: latestSessions,
            workspaces: store.workspaces,
            now: now,
            nowMs: nowMs
        )
    }

    private func pruneExpiredCooldowns(now: Date) {
        inFlightCooldowns = inFlightCooldowns.filter { $0.value > now }
        physicalCardCooldowns = physicalCardCooldowns.filter { $0.value > now }
        recentlyResolvedUntil = recentlyResolvedUntil.filter { $0.value > now }
        retryClickCooldowns = retryClickCooldowns.filter { $0.value > now }
        backgroundSwitchCooldowns = backgroundSwitchCooldowns.filter { $0.value > now }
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

    private func processAutoRetries(
        retryCards: [ExtractedRetryCard],
        latestSessions: [LiveSessionSnapshot],
        workspaces: [WorkspaceSummary],
        now: Date,
        nowMs: Double
    ) async {
        guard let store else { return }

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

        let backgroundCandidates = store.autoRetryEnabled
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
                    store.showToast("网络连续中断，自动重试 \(maxAttempts) 次未果，请检查网络")
                    AppTraceRecorder.shared.record(
                        "auto_retry_exhausted",
                        data: [
                            "sessionId": candidate.resolvedSessionId ?? streakKey,
                            "attempts": "\(maxAttempts)",
                            "path": "foreground",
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
                AppTraceRecorder.shared.record(
                    "auto_retry_triggered",
                    data: [
                        "attempt": "\(latestState.attemptCount)",
                        "sessionId": candidate.resolvedSessionId ?? streakKey,
                        "path": "foreground",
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
        for candidate in backgroundCandidates {
            let streakKey = candidate.sessionId
            guard var state = retryStreaks[streakKey] else { continue }

            let maxAttempts = maxAutoRetryAttempts
            if state.attemptCount >= maxAttempts {
                let elapsedSinceLast = state.lastAttemptAt.map { now.timeIntervalSince($0) } ?? .infinity
                if !state.exhaustedNotified && elapsedSinceLast >= 2.5 {
                    state.exhaustedNotified = true
                    retryStreaks[streakKey] = state
                    store.showToast("网络连续中断，自动重试 \(maxAttempts) 次未果，请检查网络")
                    AppTraceRecorder.shared.record(
                        "auto_retry_exhausted",
                        data: [
                            "sessionId": candidate.sessionId,
                            "attempts": "\(maxAttempts)",
                            "path": "background",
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
            guard Self.isBackoffElapsed(state: state, now: now) else {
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
            AppTraceRecorder.shared.record(
                "auto_retry_triggered",
                data: [
                    "attempt": "\(latestState.attemptCount)",
                    "sessionId": candidate.sessionId,
                    "path": "background",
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

    private struct PerformChoiceResult {
        let switchReceipt: HostWindowNavigator.AntigravityRouteSwitchReceipt?
        let shouldRescan: Bool
    }

    func performChoice(_ choice: NativeAxApprovalChoice, for requestId: String) async {
        guard let handle = liveHandles[requestId] else {
            return
        }

        // 只有用户主动点击「去原窗口」才执行窗口激活跳转；
        // 点击「允许本次 / 始终允许 / 拒绝」全程纯后台静默 AXPress，绝不切走用户当前窗口。
        if choice == .openPanel {
            inFlightCooldowns[requestId] = Date().addingTimeInterval(Self.inFlightCooldownSeconds)
            activateFallbackPanel(for: handle)
            return
        }

        guard AXIsProcessTrusted() else {
            clearCooldowns(for: requestId)
            store?.rearmInteraction(requestId)
            store?.showToast("请先在系统设置中开启 Vigil 辅助功能权限")
            return
        }

        guard let antigravityApp = resolveRunningAntigravityApp() else {
            clearCooldowns(for: requestId)
            store?.rearmInteraction(requestId)
            return
        }

        activeUserChoiceCount += 1
        inFlightCooldowns[requestId] = Date().addingTimeInterval(Self.inFlightCooldownSeconds)

        let result = await executeChoiceWithTemporarySwitch(
            choice,
            for: requestId,
            handle: handle,
            pid: antigravityApp.processIdentifier
        )

        if let receipt = result.switchReceipt,
           receipt.didSwitchConversation,
           store?.restorePanelAfterBackgroundApproval != false {
            let currentSessions = store?.sessions ?? []
            let prevProject = receipt.previousConversationId.flatMap { prevId in
                currentSessions.first(where: { $0.sessionId == prevId || $0.parentSessionId == prevId })?.projectName
            } ?? ""
            await HostWindowNavigator.restoreAntigravityConversationSilently(
                receipt,
                previousProjectName: prevProject,
                shouldRestoreComposerFocus: isAntigravityFrontmost()
            )
        }

        activeUserChoiceCount = max(0, activeUserChoiceCount - 1)
        if activeUserChoiceCount == 0 && (result.shouldRescan || needsRescan) {
            needsRescan = false
            await scanAndSync()
        }
    }

    private func executeChoiceWithTemporarySwitch(
        _ choice: NativeAxApprovalChoice,
        for requestId: String,
        handle: LiveApprovalHandle,
        pid: pid_t
    ) async -> PerformChoiceResult {
        let shouldEnableManualAX = configuredManualAXPids.insert(pid).inserted
        if configuredManualAXPids.count > 1 {
            configuredManualAXPids = [pid]
        }

        let wasBackgroundSynthesized = handle.submitButton == nil || handle.radioButtons.isEmpty
        let initialSessions = store?.sessions ?? []

        // 无论是前台卡还是后台静默挂载卡，点击时一律先在 sharedAXQueue 实时重扫一次拿到 0ms 新鲜卡片。
        var freshCard = await rescanMatchingCard(
            pid: pid,
            enableManualAX: shouldEnableManualAX,
            handle: handle,
            sessionsSnapshot: initialSessions
        )

        var switchReceipt: HostWindowNavigator.AntigravityRouteSwitchReceipt?
        var resolvedExternally = false

        if freshCard == nil && wasBackgroundSynthesized {
            switchReceipt = await HostWindowNavigator.switchAntigravityConversationTemporarily(
                sessionIds: handle.sessionIds,
                projectName: handle.projectName
            )

            try? await Task.sleep(nanoseconds: 60_000_000)

            for attempt in 0..<24 {
                if attempt > 0 {
                    try? await Task.sleep(nanoseconds: 95_000_000)
                }
                let currentSessions = store?.sessions ?? initialSessions
                if let mounted = await rescanMatchingCard(
                    pid: pid,
                    enableManualAX: false,
                    handle: handle,
                    sessionsSnapshot: currentSessions
                ) {
                    freshCard = mounted
                    break
                }
                if attempt >= 6,
                   let primarySessionId = handle.sessionIds.first,
                   let currentSession = currentSessions.first(where: { $0.sessionId == primarySessionId }),
                   currentSession.liveState != .waitingUser {
                    resolvedExternally = true
                    break
                }
            }
        }

        guard let targetCard = freshCard else {
            inFlightCooldowns.removeValue(forKey: requestId)
            if resolvedExternally {
                recentlyResolvedUntil[requestId] = Date().addingTimeInterval(Self.backgroundSynthesizedCooldownSeconds)
                return PerformChoiceResult(switchReceipt: switchReceipt, shouldRescan: true)
            }
            if wasBackgroundSynthesized {
                store?.rearmInteraction(requestId)
                store?.showToast("确认框尚未就绪，请再点一次或点「去原窗口」")
                return PerformChoiceResult(switchReceipt: switchReceipt, shouldRescan: true)
            } else {
                let cooldown = Date().addingTimeInterval(Self.physicalCardCooldownSeconds)
                physicalCardCooldowns[requestId] = cooldown
                recentlyResolvedUntil[requestId] = cooldown
                return PerformChoiceResult(switchReceipt: switchReceipt, shouldRescan: false)
            }
        }

        let didTrigger = await executeFreshClick(
            choice,
            card: targetCard,
            pid: pid,
            handle: handle,
            forceSelectRadio: false,
            radioWaitNs: 75_000_000
        )
        guard didTrigger else {
            clearCooldowns(for: requestId)
            store?.rearmInteraction(requestId)
            store?.showToast("未能触发宿主确认按钮，请再试一次")
            return PerformChoiceResult(switchReceipt: switchReceipt, shouldRescan: true)
        }

        // 提交后等待 140ms 做 DOM 消失核验
        try? await Task.sleep(nanoseconds: 140_000_000)
        var stillPresentCard = await findSameCardOnAXQueue(
            headline: targetCard.headline,
            codePreview: targetCard.codePreview,
            pid: pid
        )

        if let retryTarget = stillPresentCard {
            // 确认卡仍在前台 DOM 中：执行一次兜底重试（显式 AXPress radio -> 等 110ms -> 重扫 submitButton -> AXPress -> 等 160ms）
            _ = await executeFreshClick(
                choice,
                card: retryTarget,
                pid: pid,
                handle: handle,
                forceSelectRadio: true,
                radioWaitNs: 110_000_000
            )
            try? await Task.sleep(nanoseconds: 160_000_000)
            stillPresentCard = await findSameCardOnAXQueue(
                headline: targetCard.headline,
                codePreview: targetCard.codePreview,
                pid: pid
            )
        }

        inFlightCooldowns.removeValue(forKey: requestId)

        if stillPresentCard == nil {
            let physicalUntil = Date().addingTimeInterval(Self.physicalCardCooldownSeconds)
            let backgroundUntil = Date().addingTimeInterval(
                wasBackgroundSynthesized
                    ? Self.backgroundSynthesizedCooldownSeconds
                    : Self.physicalCardCooldownSeconds
            )
            physicalCardCooldowns[requestId] = physicalUntil
            recentlyResolvedUntil[requestId] = backgroundUntil
            return PerformChoiceResult(switchReceipt: switchReceipt, shouldRescan: false)
        } else {
            // 两次尝试后卡片依然挂在前台 DOM 上未消失：立刻清除冷却并恢复弹卡提示用户
            clearCooldowns(for: requestId)
            store?.rearmInteraction(requestId)
            store?.showToast("宿主未响应提交，请再点一次或点「去原窗口」")
            return PerformChoiceResult(switchReceipt: switchReceipt, shouldRescan: true)
        }
    }

    private func clearCooldowns(for requestId: String) {
        inFlightCooldowns.removeValue(forKey: requestId)
        physicalCardCooldowns.removeValue(forKey: requestId)
        recentlyResolvedUntil.removeValue(forKey: requestId)
    }

    private func rescanMatchingCard(
        pid: pid_t,
        enableManualAX: Bool,
        handle: LiveApprovalHandle,
        sessionsSnapshot: [LiveSessionSnapshot]
    ) async -> ExtractedApprovalCard? {
        let cards = await runOnAXQueue {
            let appElem = AXUIElementCreateApplication(pid)
            if enableManualAX {
                _ = AXUIElementSetAttributeValue(appElem, "AXManualAccessibility" as CFString, kCFBooleanTrue)
            }
            return Self.scanAntigravityApprovalCards(appElem: appElem)
        }
        return Self.selectMatchingCard(from: cards, for: handle, sessions: sessionsSnapshot)
    }

    private func findSameCardOnAXQueue(
        headline: String,
        codePreview: String?,
        pid: pid_t
    ) async -> ExtractedApprovalCard? {
        await runOnAXQueue {
            let appElem = AXUIElementCreateApplication(pid)
            let cards = Self.scanAntigravityApprovalCards(appElem: appElem)
            return cards.first { $0.headline == headline && $0.codePreview == codePreview }
        }
    }

    private func executeFreshClick(
        _ choice: NativeAxApprovalChoice,
        card: ExtractedApprovalCard,
        pid: pid_t,
        handle: LiveApprovalHandle,
        forceSelectRadio: Bool,
        radioWaitNs: UInt64
    ) async -> Bool {
        if choice == .openPanel {
            activateFallbackPanel(for: handle)
            return true
        }

        if choice == .deny, !forceSelectRadio, let skipButton = card.skipButton {
            let skipBox = AXElementBox(element: skipButton)
            await runOnAXQueue {
                _ = AXUIElementPerformAction(skipBox.element, kAXPressAction as CFString)
            }
            return true
        }

        let targetRadio: (title: String, element: AXUIElement)?
        switch choice {
        case .openPanel:
            return true
        case .allowOnce:
            targetRadio = Self.selectAllowOnceRadio(in: card.radioButtons)
        case .allowAlways:
            targetRadio = Self.selectAllowAlwaysRadio(in: card.radioButtons)
        case .deny:
            targetRadio = Self.selectDenyRadio(in: card.radioButtons)
        }

        guard let targetRadio else {
            if choice == .deny, let skipButton = card.skipButton {
                let skipBox = AXElementBox(element: skipButton)
                await runOnAXQueue {
                    _ = AXUIElementPerformAction(skipBox.element, kAXPressAction as CFString)
                }
                return true
            }
            return false
        }

        enum RadioClickStep: Sendable {
            case submitDirectly
            case pressedRadio
            case radioFailed
        }

        let radioBox = AXElementBox(element: targetRadio.element)
        let submitBox = AXElementBox(element: card.submitButton)
        let step = await runOnAXQueue { () -> RadioClickStep in
            if !forceSelectRadio && Self.isRadioSelected(radioBox.element) {
                _ = AXUIElementPerformAction(submitBox.element, kAXPressAction as CFString)
                return .submitDirectly
            }
            let err = AXUIElementPerformAction(radioBox.element, kAXPressAction as CFString)
            return err == .success ? .pressedRadio : .radioFailed
        }

        switch step {
        case .submitDirectly:
            return true
        case .radioFailed:
            return false
        case .pressedRadio:
            try? await Task.sleep(nanoseconds: radioWaitNs)
            let sessionsSnapshot = store?.sessions ?? []
            let refreshedCard = await rescanMatchingCard(
                pid: pid,
                enableManualAX: false,
                handle: handle,
                sessionsSnapshot: sessionsSnapshot
            )
            let freshSubmitBox = AXElementBox(element: refreshedCard?.submitButton ?? card.submitButton)
            await runOnAXQueue {
                // 注意：点击 Submit ↵ 会在前端同步卸载确认卡片，Electron AX 常返回 .invalidUIElement / .cannotComplete。
                _ = AXUIElementPerformAction(freshSubmitBox.element, kAXPressAction as CFString)
            }
            return true
        }
    }

    private nonisolated static func selectMatchingCard(
        from cards: [ExtractedApprovalCard],
        for handle: LiveApprovalHandle,
        sessions: [LiveSessionSnapshot]
    ) -> ExtractedApprovalCard? {
        guard !cards.isEmpty else { return nil }
        if handle.submitButton != nil,
           let exact = cards.first(where: { $0.headline == handle.headline && $0.codePreview == handle.codePreview }) {
            return exact
        }
        let isBackgroundSynthesized = handle.submitButton == nil || handle.radioButtons.isEmpty
        if !handle.sessionIds.isEmpty {
            if let urlMatched = cards.first(where: { card in
                handle.sessionIds.contains { sessionId in
                    !sessionId.isEmpty && card.webAreaURLs.contains { $0.contains("/c/\(sessionId)") }
                }
            }) {
                return urlMatched
            }
            if let sessionMatched = cards.first(where: { card in
                guard let matched = matchBestSession(for: card, in: sessions) else {
                    return false
                }
                return handle.sessionIds.contains(matched.sessionId)
            }) {
                return sessionMatched
            }
            if !isBackgroundSynthesized,
               let unowned = cards.first(where: { card in
                   matchBestSession(for: card, in: sessions) == nil
                       && !card.webAreaURLs.contains(where: { $0.contains("/c/") })
               }) {
                return unowned
            }
            return nil
        }
        return isBackgroundSynthesized ? nil : cards.first
    }

    private func activateFallbackPanel(for handle: LiveApprovalHandle) {
        store?.activateSessionPanel(
            sessionIds: handle.sessionIds,
            projectName: handle.projectName,
            cwd: handle.cwd,
            agentType: handle.agentType
        )
    }

    private nonisolated static func selectAllowOnceRadio(
        in radios: [(title: String, element: AXUIElement)]
    ) -> (title: String, element: AXUIElement)? {
        if let exact = radios.first(where: {
            $0.title.hasPrefix("1 ") || $0.title.localizedCaseInsensitiveContains("allow this time")
        }) {
            return exact
        }
        return radios.first
    }

    private nonisolated static func selectAllowAlwaysRadio(
        in radios: [(title: String, element: AXUIElement)]
    ) -> (title: String, element: AXUIElement)? {
        let alwaysOptions = radios.filter {
            $0.title.localizedCaseInsensitiveContains("always allow")
        }
        if let globalOption = alwaysOptions.first(where: { $0.title.hasPrefix("3 ") }) {
            return globalOption
        }
        return alwaysOptions.last
    }

    private nonisolated static func selectDenyRadio(
        in radios: [(title: String, element: AXUIElement)]
    ) -> (title: String, element: AXUIElement)? {
        radios.first(where: {
            $0.title.hasPrefix("4 ") || $0.title.localizedCaseInsensitiveContains("no (")
        })
    }

    // MARK: - AX 树遍历与卡片提取

    private nonisolated static func scanAntigravityApprovalCards(appElem: AXUIElement) -> [ExtractedApprovalCard] {
        scanAntigravityCards(appElem: appElem).approvalCards
    }

    private nonisolated static func scanAntigravityCards(appElem: AXUIElement) -> ScannedAntigravityCards {
        var visitedNodes = 0
        var cards: [ExtractedApprovalCard] = []
        var retryCards: [ExtractedRetryCard] = []
        var seenCardKeys = Set<String>()
        var seenRetryKeys = Set<String>()
        var mountedConversationIds = Set<String>()
        var isTurboModeDetected = false

        for (windowIndex, window) in axWindows(of: appElem).enumerated() {
            if visitedNodes >= maxVisitedNodes { break }
            var ancestors: [AXUIElement] = []
            var webAreaURLs: [String] = []
            traverseWindowNode(
                window,
                windowIndex: windowIndex,
                depth: 0,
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
            isTurboModeDetected: isTurboModeDetected
        )
    }

    private nonisolated static func traverseWindowNode(
        _ element: AXUIElement,
        windowIndex: Int,
        depth: Int,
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

        if !isTurboModeDetected, isTurboModeIndicator(element, role: role) {
            isTurboModeDetected = true
        }

        if role == "AXButton" {
            if isSubmitButton(element) {
                if let card = extractApprovalCard(
                    submitButton: element,
                    ancestors: ancestors,
                    webAreaURLs: webAreaURLs
                ) {
                    let dedupKey = "\(card.headline)|\(card.radioButtons.map(\.title).joined(separator: "\n"))"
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

    private nonisolated static func isTurboModeIndicator(_ element: AXUIElement, role: String?) -> Bool {
        guard role == "AXButton" || role == "AXStaticText" else { return false }
        let candidates = [
            axStringAttribute(element, kAXTitleAttribute as CFString),
            axStringAttribute(element, kAXValueAttribute as CFString),
            axStringAttribute(element, kAXDescriptionAttribute as CFString),
        ]
        for raw in candidates {
            guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                continue
            }
            let lower = trimmed.lowercased()
            if lower == "turbo" || lower == "always proceed" {
                return true
            }
        }
        return false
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
        var radioButtons: [(title: String, element: AXUIElement)] = []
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
                    radioButtons.append((title: title, element: element))
                }
                return
            }

            if role == "AXButton" {
                if skipButton == nil,
                   let title = axStringAttribute(element, kAXTitleAttribute as CFString)?
                    .trimmingCharacters(in: .whitespacesAndNewlines),
                   title == "Skip" {
                    skipButton = element
                }
                // 不把按钮内部文字（如 Copy / Skip / Submit）混入命令行预览。
                return
            }

            if role == "AXStaticText", !insideButton {
                let rawValue = axStringAttribute(element, kAXValueAttribute as CFString)
                    ?? axStringAttribute(element, kAXTitleAttribute as CFString)
                if let rawValue {
                    let trimmed = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !hasAllowHeadline, trimmed.lowercased().hasPrefix("allow ") {
                        headline = trimmed
                        hasAllowHeadline = true
                    } else if !foundFirstRadio {
                        if hasAllowHeadline {
                            previewTokens.append(rawValue)
                        } else if fallbackHeadline == nil, !trimmed.isEmpty {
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
        guard radioButtons.count >= 2 else { return nil }

        let resolvedHeadline = headline ?? fallbackHeadline ?? "Allow tool execution?"
        let codePreview = normalizeCodePreview(previewTokens)

        return InspectedContainer(
            card: ExtractedApprovalCard(
                headline: resolvedHeadline,
                codePreview: codePreview,
                radioButtons: radioButtons,
                submitButton: submitButton,
                skipButton: skipButton,
                webAreaURLs: webAreaURLs
            ),
            hasAllowHeadline: hasAllowHeadline
        )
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

    private nonisolated static func isRadioSelected(_ element: AXUIElement) -> Bool {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &value) == .success,
              let value else {
            return false
        }
        if let boolVal = value as? Bool {
            return boolVal
        }
        if let numVal = value as? NSNumber {
            return numVal.intValue == 1 || numVal.boolValue
        }
        if let strVal = value as? String {
            let trimmed = strVal.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return trimmed == "1" || trimmed == "true"
        }
        return false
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

        let radioTitles = card.radioButtons.map(\.title)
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
        let preview = card.codePreview?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmptyPreview = (preview?.isEmpty == false) ? preview : nil

        if let tool = matchedSession?.activeTool,
           tool.toolName == "run_command",
           let detail = tool.detail?.trimmingCharacters(in: .whitespacesAndNewlines),
           !detail.isEmpty {
            let quotedCommands = extractQuotedCommands(from: card.radioButtons.map(\.title))
            let matchesPreview: Bool
            if let nonEmptyPreview {
                matchesPreview = detail.localizedCaseInsensitiveContains(nonEmptyPreview)
                    || nonEmptyPreview.localizedCaseInsensitiveContains(detail)
                    || quotedCommands.contains { detail.localizedCaseInsensitiveContains($0) }
            } else {
                matchesPreview = true
            }
            if matchesPreview {
                return detail
            }
        }

        return nonEmptyPreview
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

    private nonisolated static func extractQuotedCommands(from radioTitles: [String]) -> [String] {
        var results: [String] = []
        let pattern = "'([^'\\n]{2,64})'"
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
                let cmd = String(title[cmdRange]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !cmd.isEmpty, !results.contains(cmd) {
                    results.append(cmd)
                }
            }
        }
        return results
    }

    private nonisolated static func normalizeCodePreview(_ tokens: [String]) -> String? {
        let joined = tokens.joined()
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
            .filter { !$0.isEmpty }
        let normalized = lines.joined(separator: "\n")
        return normalized.isEmpty ? nil : normalized
    }

    // MARK: - 宿主进程与 AX 属性读取

    private func resolveRunningAntigravityApp() -> NSRunningApplication? {
        let selfPid = ProcessInfo.processInfo.processIdentifier
        let running = NSWorkspace.shared.runningApplications.filter {
            $0.processIdentifier != selfPid
        }
        let regular = running.filter { $0.activationPolicy == .regular }
        let pools = regular.isEmpty ? [running] : [regular, running]
        for pool in pools {
            if let match = pool.first(where: { app in
                let bundleId = app.bundleIdentifier?.lowercased() ?? ""
                let name = app.localizedName?.lowercased() ?? ""
                return bundleId.contains("antigravity") || name.contains("antigravity")
            }) {
                return match
            }
        }
        return nil
    }

    private nonisolated static func axWindows(of appElem: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else {
            return []
        }
        var standardWindows: [AXUIElement] = []
        var otherWindows: [AXUIElement] = []
        for window in windows {
            if axStringAttribute(window, kAXSubroleAttribute as CFString) == "AXStandardWindow" {
                standardWindows.append(window)
            } else {
                otherWindows.append(window)
            }
        }
        return standardWindows + otherWindows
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
