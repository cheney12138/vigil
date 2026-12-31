import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class HygieneArchitectureGuardTests: XCTestCase {
    private static func macosPackageRoot() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AgentPulseProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
    }

    private static func repoRoot() -> URL {
        macosPackageRoot().deletingLastPathComponent()
    }

    private final class GuardIpcRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var messages: [IpcClientMessage] = []

        func append(_ message: IpcClientMessage) {
            lock.lock()
            messages.append(message)
            lock.unlock()
        }

        func snapshot() -> [IpcClientMessage] {
            lock.lock()
            defer { lock.unlock() }
            return messages
        }
    }

    @MainActor
    private func makeIsolatedStore(
        recorder: GuardIpcRecorder? = nil
    ) -> (store: PulseStore, defaults: UserDefaults, suiteName: String) {
        let suiteName = "HygieneArchitectureGuardTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let socketPath = "/tmp/vigil-hygiene-guard-\(UUID().uuidString).sock"
        let client = PulseSocketClient(socketPath: socketPath)
        if let recorder {
            client.onSendForTesting = { message in
                recorder.append(message)
            }
        }
        let store = PulseStore(
            socketPath: socketPath,
            client: client,
            userDefaults: defaults
        )
        return (store, defaults, suiteName)
    }

    private func makeWorkWave(
        id: String = "wave-guard",
        isRunning: Bool = false,
        sessionId: String = "sess-guard-1",
        executionSurface: ExecutionSurface? = nil,
        deliveryReceipt: DeliveryReceipt? = nil,
        liveTelemetry: WaveLiveTelemetry? = nil,
        sessionHygiene: SessionHygieneReport? = nil
    ) -> WorkWave {
        WorkWave(
            id: id,
            mode: .singleTurn,
            title: "守护测试任务",
            summary: "完成测试校验",
            decisionNote: nil,
            userPrompt: "校验上下文体检与克制交互边界",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: isRunning ? nil : 1_759_260_020_000,
            isRunning: isRunning,
            runningWorkerCount: isRunning ? 1 : 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: isRunning ? .unverifiedMutation : .verifiedPass,
            actionCount: 8,
            mutationCount: 1,
            verifyPassCount: isRunning ? 0 : 1,
            verifyFailCount: 0,
            touchedFiles: ["macos/Sources/AgentPulseNotch/Views/WaveCardView.swift"],
            inspectedFiles: [],
            primarySessionId: sessionId,
            primaryTurnId: id,
            turnNumber: 38,
            dominantPhase: isRunning ? .mutating : .verifying,
            microSteps: [],
            cacheHit: nil,
            workers: [],
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: nil,
            subagents: nil,
            currentStepStartedAt: nil,
            currentStepLabel: nil,
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: deliveryReceipt,
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: nil,
            hasAiNarrative: false,
            liveTelemetry: liveTelemetry,
            sessionHygiene: sessionHygiene,
            executionSurface: executionSurface
        )
    }

    // MARK: - 1. Swift 静态架构禁令扫描（严禁在非隔离代码写二次裁决阈值或 macOS 26 禁用 API）

    func testSwiftArchitectureExcludesHygieneThresholdDecisionsAndForbiddenSwiftUIModifiers() throws {
        let sourcesRoot = Self.macosPackageRoot()
            .appendingPathComponent("Sources/AgentPulseNotch", isDirectory: true)
        let fm = FileManager.default
        let enumerator = try XCTUnwrap(
            fm.enumerator(
                at: sourcesRoot,
                includingPropertiesForKeys: [.isRegularFileKey],
                options: [.skipsHiddenFiles]
            )
        )

        let allowedBusinessRuleRelativePaths: Set<String> = [
            "State/LegacyHygieneAdapter.swift",
            "Models/ProtocolModels.swift",
        ]

        let bannedDecisionSnippets: [String] = [
            "compactionCount <",
            "compactionCount >=",
            "compactionCount <=",
            "postCompactionFloorRatio >=",
            "postCompactionFloorRatio <",
            "recentCacheHitRatio <",
            "activeWindowImageCount >=",
            "compactBannerMinFillRatio",
            "hasUnrecoverableRolloverSignal",
            "WaveBudgetAlertGuidance",
            "WaveBudgetAlertActionMode",
            "activeRolloverTier",
            "sessionHygieneLiveCapsule",
            "sessionHygieneLivePillText",
            "sessionHygieneWatchInlineLabel",
            "sessionHygieneWatchInlineText",
            "sessionHygieneRolloverStrip",
            "compactHygieneMetricPairs",
            "resolveHygieneSessionOutcome",
            "fillRatio >= 0.85",
            "buildStopLossHandoff",
            "rolloverSpeechCalloutBody",
        ]

        let hygieneTouchedViewRelativePaths: Set<String> = [
            "Views/CollapsedPillView.swift",
            "Views/WaveCardView.swift",
            "Views/NotchRootView.swift",
            "Views/Settings/SessionHygieneAuditView.swift",
        ]

        let bannedMacOS26UiModifiers: [String] = [
            ".blur(",
            ".compositingGroup()",
            ".transition(.move(edge: .top))",
            "matchedGeometryEffect",
        ]

        var swiftFileCount = 0
        for case let fileURL as URL in enumerator {
            guard fileURL.pathExtension == "swift" else { continue }
            swiftFileCount += 1

            let relativePath = fileURL.path.replacingOccurrences(of: sourcesRoot.path + "/", with: "")
            let source = try String(contentsOf: fileURL, encoding: .utf8)
            let codeLines = source.components(separatedBy: .newlines).enumerated().filter { _, line in
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                return !trimmed.hasPrefix("//")
            }

            if !allowedBusinessRuleRelativePaths.contains(relativePath) {
                for (lineIndex, line) in codeLines {
                    for banned in bannedDecisionSnippets where line.contains(banned) {
                        XCTFail("\(relativePath):\(lineIndex + 1) 违背 SSOT 架构红线，不得保留业务阈值/分流代码 `\(banned)`: \(line)")
                    }
                }
            }

            if hygieneTouchedViewRelativePaths.contains(relativePath) {
                for (lineIndex, line) in codeLines {
                    for modifier in bannedMacOS26UiModifiers where line.contains(modifier) {
                        XCTFail("\(relativePath):\(lineIndex + 1) 违背 macOS 26 UI 红线，禁止使用 `\(modifier)`: \(line)")
                    }
                }
            }
        }

        XCTAssertGreaterThan(swiftFileCount, 10, "应扫描到 AgentPulseNotch 全部 Swift 源码")
    }

    // MARK: - 2. 跨语言 Golden 契约测试（直连 tests/contracts/hygiene-decision-golden.json）

    private struct GoldenContractFile: Decodable {
        let contractVersion: Int
        let cases: [GoldenContractCase]
    }

    private struct GoldenContractInput: Decodable {
        let sessionId: String
        let isRunning: Bool
        let isHeadlessSurface: Bool
        let coldCacheAlertEnabled: Bool
    }

    private struct GoldenContractCase: Decodable {
        let id: String
        let description: String
        let input: GoldenContractInput
        let expectedReport: SessionHygieneReport
    }

    @MainActor
    func testGoldenContractHygieneDecisionsAndSurfaceBindings() throws {
        let goldenURL = Self.repoRoot()
            .appendingPathComponent("tests/contracts/hygiene-decision-golden.json")
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: goldenURL.path),
            "Missing cross-language contract file at \(goldenURL.path)"
        )

        let data = try Data(contentsOf: goldenURL)
        let contract = try JSONDecoder().decode(GoldenContractFile.self, from: data)
        XCTAssertEqual(contract.contractVersion, 1)
        XCTAssertGreaterThanOrEqual(contract.cases.count, 8)

        let (store, defaults, suiteName) = makeIsolatedStore()
        defer { defaults.removePersistentDomain(forName: suiteName) }

        for item in contract.cases {
            let report = item.expectedReport
            let decision = try XCTUnwrap(
                report.decision,
                "Golden case \(item.id) must decode SessionHygieneDecision cleanly"
            )
            XCTAssertGreaterThanOrEqual(decision.decisionVersion, 1, "case=\(item.id)")

            // Redline: collapsed pill & running card strip MUST always stay false.
            XCTAssertFalse(
                decision.surfaces.collapsedPill,
                "Golden case \(item.id) violated collapsedPill == false"
            )
            XCTAssertFalse(
                decision.surfaces.runningCardStrip,
                "Golden case \(item.id) violated runningCardStrip == false"
            )

            // Redline: running waves suppress every UI surface while retaining continuity metadata.
            if item.input.isRunning {
                XCTAssertFalse(decision.surfaces.completionPeek, "running case \(item.id)")
                XCTAssertFalse(decision.surfaces.settledCardCallout, "running case \(item.id)")
            }

            // Redline: zero-image sessions never fabricate "图片" copy.
            if (report.activeWindowImageCount ?? 0) == 0 {
                let copyTexts = [
                    decision.copy.badgeTitle,
                    decision.copy.cardTitle,
                    decision.copy.compactTitle,
                    decision.copy.explanation,
                ]
                for text in copyTexts {
                    XCTAssertFalse(
                        text.contains("图片"),
                        "Zero-image golden case \(item.id) leaked 图片 in `\(text)`"
                    )
                }
            }

            // Swift copy/decision resolution strictly mirrors TS SSOT without override.
            let resolvedCopy = SessionHygieneRolloverCopy.resolve(
                for: report,
                isRunning: item.input.isRunning,
                isHeadlessOrchestrated: item.input.isHeadlessSurface,
                coldCacheAlertEnabled: item.input.coldCacheAlertEnabled
            )
            XCTAssertEqual(resolvedCopy.recommendedAction, decision.recommendedAction, "case=\(item.id)")
            XCTAssertEqual(resolvedCopy.severity, decision.severity, "case=\(item.id)")
            XCTAssertEqual(resolvedCopy.surfaces, decision.surfaces, "case=\(item.id)")
            if !decision.copy.primaryActionTitle.isEmpty {
                XCTAssertEqual(resolvedCopy.primaryActionTitle, decision.copy.primaryActionTitle, "case=\(item.id)")
            }
            if let expectedSecondary = decision.copy.secondaryActionTitle {
                XCTAssertEqual(resolvedCopy.secondaryHandoffTitle, expectedSecondary, "case=\(item.id)")
            }

            // WaveCard settled visibility honors decision.surfaces.settledCardCallout 1:1.
            let wave = makeWorkWave(
                id: "wave-\(item.id)",
                isRunning: item.input.isRunning,
                sessionId: item.input.sessionId,
                executionSurface: item.input.isHeadlessSurface ? .headlessOrchestrated : nil,
                sessionHygiene: report
            )
            let expectedCallout = !item.input.isRunning
                && !item.input.isHeadlessSurface
                && decision.surfaces.settledCardCallout
            XCTAssertEqual(
                WaveCard.shouldShowSettledHygieneCallout(
                    wave: wave,
                    isFocusCard: true,
                    coldCacheAlertEnabled: item.input.coldCacheAlertEnabled,
                    isSnoozed: false
                ),
                expectedCallout,
                "WaveCard.shouldShowSettledHygieneCallout drifted for golden case \(item.id)"
            )

            // Verify WaveCard renders offscreen cleanly for every golden case.
            let renderer = ImageRenderer(
                content: WaveCard(store: store, wave: wave, isFocusCard: true)
                    .frame(width: 460)
                    .background(Color.black)
                    .environment(\.colorScheme, .dark)
            )
            renderer.scale = 2.0
            XCTAssertNotNil(renderer.cgImage, "Offscreen WaveCard failed for golden case \(item.id)")
        }
    }

    // MARK: - 3. 用户拍板红线守护（运行态静默、折叠态零染黄/零清图、微展保留交付摘要、完整冷却闭环）

    @MainActor
    func testUserRedlineRunningWaveSilencesCardAndCollapsedPillExcludesHygieneWarnings() {
        let (store, defaults, suiteName) = makeIsolatedStore()
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let telemetry = WaveLiveTelemetry(
            inputTokens: 379_926,
            outputTokens: 6_400,
            totalTokens: 386_326,
            llmCalls: 11,
            latestContextTokens: 379_926,
            contextWindowTokens: 512_000,
            contextFillRatio: 0.742,
            model: "gemini-4-neon-high",
            budgetAlert: WaveBudgetAlert(
                severity: "red",
                reason: "上下文已达 74%",
                suggestion: "即使 daemon 携带旧 budgetAlert，运行中也必须彻底闭嘴"
            )
        )
        let runningHygiene = SessionHygieneReport(
            sessionId: "sess-redline-running",
            level: "rollover_recommended",
            headline: "建议切换新会话",
            summary: "运行中应静默",
            reasons: [
                SessionHygieneReason(
                    code: .compactionFloorHigh,
                    severity: "alert",
                    label: "压缩底噪过高",
                    detail: "290K (57%)"
                ),
            ],
            compactionCount: 4,
            sessionAgeHours: 3.0,
            turnCount: 30,
            latestContextTokens: 379_926,
            contextWindowTokens: 512_000,
            recentCacheHitRatio: 0.994,
            activeWindowImageCount: 9,
            decision: SessionHygieneDecision(
                decisionVersion: 1,
                recommendedAction: .newSession,
                severity: .urgent,
                guidanceTier: .urgentRollover,
                primaryReasonCode: .compactionFloorHigh,
                suppressedReason: .runningSilent,
                surfaces: SessionHygieneSurfaceFlags(
                    collapsedPill: false,
                    completionPeek: false,
                    runningCardStrip: false,
                    settledCardCallout: false
                ),
                copy: SessionHygieneCopy(
                    badgeTitle: "建议开新窗",
                    cardTitle: "运行态静默",
                    compactTitle: "运行态静默",
                    explanation: "运行态不展示",
                    primaryActionTitle: "复制交接包",
                    evidenceLines: []
                ),
                evidence: SessionHygieneDecisionEvidence()
            )
        )

        let runningWave = makeWorkWave(
            id: "wave-redline-running",
            isRunning: true,
            sessionId: "sess-redline-running",
            liveTelemetry: telemetry,
            sessionHygiene: runningHygiene
        )
        let ws = WorkspaceSummary(
            id: "ws-redline",
            projectName: "agentBuild",
            cwd: "/Users/dev/work/agentBuild",
            agentTypes: ["codex"],
            primarySessionId: "sess-redline-running",
            isBusy: true,
            activeWorkerCount: 1,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: 1_759_260_020_000,
            headline: "执行中",
            waves: [runningWave]
        )
        store.applySnapshot(sessions: [], workspaces: [ws])

        // 1. Running wave NEVER exposes hygiene callout and formats quiet context gauge `380K/512K (74%)`.
        XCTAssertFalse(WaveCard.shouldShowSettledHygieneCallout(
            wave: runningWave,
            isFocusCard: true,
            coldCacheAlertEnabled: true,
            isSnoozed: false
        ))
        XCTAssertEqual(
            WaveCard.liveTelemetryDisplayText(for: runningWave, showSessionTokenUsage: false),
            "380K/512K (74%)"
        )

        // 2. Collapsed pill NEVER turns amber/red or shows clear-image badges for hygiene/watermark.
        XCTAssertFalse(runningWave.hasVisibleAmberAlert)
        XCTAssertFalse(runningWave.hasVisibleRedAlert())
        XCTAssertFalse(ws.hasVisibleAmberAlert)
        XCTAssertFalse(ws.hasVisibleRedAlert)

        let metrics = NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1512, height: 982),
            hasNotch: true,
            notchWidth: 200,
            notchHeight: 34,
            collapsedSize: CGSize(width: 272, height: 34),
            expandedSize: NotchGeometry.expandedSize
        )
        let pillRenderer = ImageRenderer(
            content: CollapsedPillView(store: store, metrics: metrics, isHovered: false, onTap: {})
                .frame(width: 272, height: 34)
                .background(Color.black)
                .environment(\.colorScheme, .dark)
        )
        pillRenderer.scale = 2.0
        XCTAssertNotNil(pillRenderer.cgImage)

        let peekPill = CollapsedPillView(
            store: store,
            metrics: metrics,
            isHovered: false,
            onTap: {},
            containerWidth: 360,
            topEarInset: 8,
            hideLeadingEyes: true
        )
        XCTAssertTrue(peekPill.hideLeadingEyes)
        let peekPillRenderer = ImageRenderer(
            content: peekPill
                .frame(width: 360, height: 34)
                .background(Color.black)
                .environment(\.colorScheme, .dark)
        )
        peekPillRenderer.scale = 2.0
        XCTAssertNotNil(peekPillRenderer.cgImage)
    }

    @MainActor
    func testUserRedlineCompletionPeekPreservesDeliveryReceiptAndIndependentToggle() throws {
        let (store, defaults, suiteName) = makeIsolatedStore()
        defer {
            store.dismissCompletionPeek()
            defaults.removePersistentDomain(forName: suiteName)
        }

        func makeRolloverReport(sessionId: String) -> SessionHygieneReport {
            SessionHygieneReport(
                sessionId: sessionId,
                level: "rollover_recommended",
                headline: "压缩底噪过高，建议换新窗",
                summary: "底噪 290K (57%)",
                compactionCount: 3,
                contextFillRatio: 0.85,
                postCompactionFloorRatio: 0.566,
                sessionAgeHours: 2.5,
                turnCount: 28,
                latestContextTokens: 435_000,
                contextWindowTokens: 512_000,
                decision: SessionHygieneDecision(
                    decisionVersion: 1,
                    recommendedAction: .newSession,
                    severity: .advisory,
                    guidanceTier: .rolloverRecommended,
                    primaryReasonCode: .compactionFloorHigh,
                    surfaces: SessionHygieneSurfaceFlags(
                        collapsedPill: false,
                        completionPeek: true,
                        runningCardStrip: false,
                        settledCardCallout: true
                    ),
                    copy: SessionHygieneCopy(
                        badgeTitle: "建议开新窗",
                        cardTitle: "压缩底噪过高",
                        compactTitle: "压缩残留过高 · 建议开新窗",
                        explanation: "底噪 290K (57%)，建议开新窗继续",
                        primaryActionTitle: "复制交接包",
                        secondaryActionTitle: "仍试 /compact",
                        evidenceLines: []
                    ),
                    evidence: SessionHygieneDecisionEvidence()
                )
            )
        }

        func applyRunThenSettle(waveId: String, sessionId: String, hygiene: SessionHygieneReport) {
            let runningWave = makeWorkWave(id: waveId, isRunning: true, sessionId: sessionId, sessionHygiene: hygiene)
            let settledWave = makeWorkWave(
                id: waveId,
                isRunning: false,
                sessionId: sessionId,
                deliveryReceipt: DeliveryReceipt(verdict: "verified_pass", summary: "全部单测已通过", mutatedSourceFiles: 2),
                sessionHygiene: hygiene
            )
            let wsRun = WorkspaceSummary(
                id: "ws-\(sessionId)",
                projectName: "agentBuild",
                cwd: "/Users/dev/work/agentBuild",
                agentTypes: ["codex"],
                primarySessionId: sessionId,
                isBusy: true,
                activeWorkerCount: 1,
                totalSessionCount: 1,
                health: .healthy,
                lastActivityAt: 1_759_260_020_000,
                headline: "执行中",
                waves: [runningWave]
            )
            let wsDone = WorkspaceSummary(
                id: "ws-\(sessionId)",
                projectName: "agentBuild",
                cwd: "/Users/dev/work/agentBuild",
                agentTypes: ["codex"],
                primarySessionId: sessionId,
                isBusy: false,
                activeWorkerCount: 0,
                totalSessionCount: 1,
                health: .healthy,
                lastActivityAt: 1_759_260_040_000,
                headline: "已完成",
                waves: [settledWave]
            )
            store.applySnapshot(sessions: [], workspaces: [wsRun])
            store.applySnapshot(sessions: [], workspaces: [wsDone])
        }

        // 1. Disabling hygieneOverloadPeekEnabled disables rollover attachment WITHOUT suppressing completionPeek itself!
        store.setCompletionPeekEnabled(true)
        store.setHygieneOverloadPeekEnabled(false)
        applyRunThenSettle(waveId: "w-toggle-off", sessionId: "sess-toggle-off", hygiene: makeRolloverReport(sessionId: "sess-toggle-off"))
        let normalOnlyPeek = try XCTUnwrap(store.completionPeek)
        XCTAssertEqual(normalOnlyPeek.tone, .success)
        XCTAssertEqual(normalOnlyPeek.subtitle, "改 2 文件 · 校验通过")
        XCTAssertFalse(normalOnlyPeek.isPersistentRollover)
        store.dismissCompletionPeek()

        // 2. Enabling hygieneOverloadPeekEnabled preserves .success tone and receipt subtitle alongside bottom hygiene bar.
        store.setHygieneOverloadPeekEnabled(true)
        applyRunThenSettle(waveId: "w-toggle-on", sessionId: "sess-toggle-on", hygiene: makeRolloverReport(sessionId: "sess-toggle-on"))
        let combinedPeek = try XCTUnwrap(store.completionPeek)
        XCTAssertEqual(combinedPeek.tone, .success, "严禁将 .success 绿灯覆盖成 .warn")
        XCTAssertEqual(combinedPeek.subtitle, "改 2 文件 · 校验通过", "严禁吞掉交付回执")
        XCTAssertTrue(combinedPeek.isPersistentRollover)
        XCTAssertEqual(combinedPeek.rolloverActionTitle, "复制交接包")

        let renderer = ImageRenderer(
            content: CompletionPeekBarView(peek: combinedPeek, onTap: {})
                .frame(width: NotchGeometry.rolloverPeekMinWidth, height: NotchGeometry.rolloverPeekShelfHeight)
                .background(Color.black)
                .environment(\.colorScheme, .dark)
        )
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage)

        // 3. Dismissing bottom hygiene strip preserves delivery receipt cleanly.
        store.dismissCompletionPeekRolloverForSession()
        let remainingPeek = try XCTUnwrap(store.completionPeek)
        XCTAssertFalse(remainingPeek.isPersistentRollover)
        XCTAssertEqual(remainingPeek.subtitle, "改 2 文件 · 校验通过")
    }

    @MainActor
    func testClosedLoopHygieneSnoozeSendsIpcPersistsAcrossReloadAndResetsOnCompaction() throws {
        let recorder = GuardIpcRecorder()
        let (store, defaults, suiteName) = makeIsolatedStore(recorder: recorder)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let reportK2 = SessionHygieneReport(
            sessionId: "sess-ipc-1",
            level: "rollover_recommended",
            headline: "建议开新窗",
            summary: "底噪 290K",
            compactionCount: 2,
            contextFillRatio: 0.85,
            turnCount: 20,
            traceId: "trace-ipc-1"
        )

        // 1. Session snooze emits hygiene_snooze(mode: "session") and persists across store reload.
        store.snoozeSessionHygiene(
            sessionId: reportK2.sessionId,
            currentTurnCount: reportK2.turnCount,
            compactionCount: reportK2.compactionCount,
            mode: "session",
            contextFillRatio: reportK2.contextFillRatio,
            traceId: reportK2.traceId,
            severity: .advisory
        )
        XCTAssertTrue(store.isSessionHygieneSnoozed(for: reportK2))

        let sentSessionSnooze = recorder.snapshot().last { msg in
            if case .hygieneSnooze = msg { return true }
            return false
        }
        guard case let .hygieneSnooze(_, sessId, mode, _, _, fill, traceId)? = sentSessionSnooze else {
            return XCTFail("Expected IpcClientMessage.hygieneSnooze")
        }
        XCTAssertEqual(sessId, "sess-ipc-1")
        XCTAssertEqual(mode, "session")
        XCTAssertEqual(fill ?? -1, 0.85, accuracy: 0.001)
        XCTAssertEqual(traceId, "trace-ipc-1")

        let reloaded = PulseStore(
            socketPath: "/tmp/vigil-hygiene-reload-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
        XCTAssertTrue(reloaded.isSessionHygieneSnoozed(for: reportK2))

        // New compaction resets session snooze automatically.
        let reportK3 = SessionHygieneReport(
            sessionId: "sess-ipc-1",
            level: "rollover_recommended",
            headline: "建议开新窗",
            summary: "压缩后再次偏高",
            compactionCount: 3,
            contextFillRatio: 0.88,
            turnCount: 25
        )
        XCTAssertFalse(reloaded.isSessionHygieneSnoozed(for: reportK3))

        // 2. False positive permanently mutes session AND emits hygiene_snooze(mode: "false_positive").
        store.markSessionHygieneFalsePositive(
            sessionId: "sess-ipc-fp",
            traceId: "trace-fp-9",
            compactionCount: 4,
            contextFillRatio: 0.74
        )
        let sentFalsePositive = recorder.snapshot().last { msg in
            if case .hygieneSnooze(_, let s, let m, _, _, _, _) = msg {
                return s == "sess-ipc-fp" && m == "false_positive"
            }
            return false
        }
        XCTAssertNotNil(sentFalsePositive, "误报按钮必须真实发送 mode=false_positive 的 hygiene_snooze IPC")
        XCTAssertTrue(store.isSessionHygieneSnoozed(for: SessionHygieneReport(
            sessionId: "sess-ipc-fp",
            level: "rollover_recommended",
            headline: "即使再次压缩",
            summary: "误报会话永久静默",
            compactionCount: 9,
            turnCount: 60
        )))

        // 3. hygieneSnoozeResult error rolls back optimistic snooze gracefully.
        store.handle(.hygieneSnoozeResult(
            requestId: "req-fail",
            ok: false,
            sessionId: "sess-ipc-1",
            mode: "session",
            error: "session not found"
        ))
        XCTAssertFalse(store.isSessionHygieneSnoozed(for: reportK2))
    }
}
