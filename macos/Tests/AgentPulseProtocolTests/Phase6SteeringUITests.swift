import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class Phase6SteeringUITests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "Phase6SteeringUITests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func encodeToJsonObject(_ message: IpcClientMessage) throws -> [String: Any] {
        let data = try JSONEncoder().encode(message)
        let raw = try JSONSerialization.jsonObject(with: data)
        return try XCTUnwrap(raw as? [String: Any])
    }

    private func decodeJsonObject(_ line: String) throws -> [String: Any] {
        let obj = try JSONSerialization.jsonObject(with: Data(line.utf8))
        return try XCTUnwrap(obj as? [String: Any])
    }

    private final class SentRawJsonRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []

        func append(_ line: String) {
            lock.lock()
            lines.append(line)
            lock.unlock()
        }

        func snapshot() -> [String] {
            lock.lock()
            defer { lock.unlock() }
            return lines
        }

        func last() -> String? {
            lock.lock()
            defer { lock.unlock() }
            return lines.last
        }
    }

    private func makeWave(
        id: String = "wave-1",
        agentTypes: [String] = ["claude"],
        isRunning: Bool = true,
        primarySessionId: String = "sess-1",
        workers: [WaveWorkerSummary] = [],
        timeline: [TurnTimelineStep]? = nil,
        subagents: [SubagentActivity]? = nil,
        currentStepLabel: String? = nil,
        executionSurface: ExecutionSurface? = .interactive,
        pendingHeadlessSteering: PendingHeadlessSteeringSummary? = nil,
        steeringCapabilities: WaveSteeringCapabilities? = nil,
        externalTask: ExternalTaskContext? = nil
    ) -> WorkWave {
        WorkWave(
            id: id,
            mode: .singleTurn,
            title: "测试实时微调波次",
            summary: "正在修改核心模块",
            decisionNote: nil,
            userPrompt: "请修复登录态边界问题",
            agentTypes: agentTypes,
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: isRunning ? nil : 1_759_260_020_000,
            isRunning: isRunning,
            runningWorkerCount: isRunning ? 1 : 0,
            totalWorkerCount: max(1, workers.count),
            health: .healthy,
            evidenceLevel: .runtimeProbed,
            actionCount: 3,
            mutationCount: 1,
            verifyPassCount: 0,
            verifyFailCount: 0,
            touchedFiles: ["src/auth.ts"],
            inspectedFiles: [],
            primarySessionId: primarySessionId,
            primaryTurnId: nil,
            turnNumber: 1,
            dominantPhase: .mutating,
            microSteps: [],
            cacheHit: nil,
            workers: workers,
            steeringGuidance: nil,
            timeline: timeline,
            codeChanges: nil,
            subagents: subagents,
            currentStepStartedAt: nil,
            currentStepLabel: currentStepLabel,
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: nil,
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: externalTask,
            hasAiNarrative: nil,
            executionSurface: executionSurface,
            pendingHeadlessSteering: pendingHeadlessSteering,
            steeringCapabilities: steeringCapabilities
        )
    }

    // MARK: - 1. Decoding steeringCapabilities & pendingHeadlessSteering.sessionId

    func testWorkWaveDecodesSteeringCapabilitiesAndPendingSessionId() throws {
        let json = """
        {
          "id": "wave-claude-1",
          "mode": "single_turn",
          "title": "重构鉴权中间件",
          "summary": "正在修改 middleware.ts",
          "userPrompt": "优化 token 刷新逻辑",
          "agentTypes": ["claude-code"],
          "startedAt": 1759260000000,
          "isRunning": true,
          "runningWorkerCount": 1,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "runtime_probed",
          "actionCount": 5,
          "mutationCount": 2,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": ["src/middleware.ts"],
          "inspectedFiles": [],
          "primarySessionId": "sess-claude-99",
          "dominantPhase": "mutating",
          "microSteps": [],
          "workers": [],
          "executionSurface": "interactive",
          "steeringCapabilities": {
            "canSoftInject": true,
            "canHardBrake": true,
            "note": "Claude Code PreToolUse Hook 支持单句微调与急停"
          },
          "pendingHeadlessSteering": {
            "id": "steer-99",
            "mode": "soft_inject",
            "message": "不要修改公开接口字段",
            "createdAt": 1759260008000,
            "sessionId": "sess-claude-99"
          }
        }
        """

        let wave = try JSONDecoder().decode(WorkWave.self, from: Data(json.utf8))
        XCTAssertEqual(wave.executionSurface, .interactive)
        XCTAssertFalse(wave.isHeadlessOrchestrated)

        let caps = try XCTUnwrap(wave.steeringCapabilities)
        XCTAssertTrue(caps.canSoftInject)
        XCTAssertTrue(caps.canHardBrake)
        XCTAssertEqual(caps.note, "Claude Code PreToolUse Hook 支持单句微调与急停")
        XCTAssertTrue(wave.canSoftInjectSteering)
        XCTAssertTrue(wave.canHardBrakeSteering)
        XCTAssertTrue(wave.supportsLiveSteering)

        let pending = try XCTUnwrap(wave.pendingHeadlessSteering)
        XCTAssertEqual(pending.id, "steer-99")
        XCTAssertEqual(pending.mode, .softInject)
        XCTAssertEqual(pending.message, "不要修改公开接口字段")
        XCTAssertEqual(pending.createdAt, 1_759_260_008_000)
        XCTAssertEqual(pending.sessionId, "sess-claude-99")
    }

    // MARK: - 2. Backward-Compatible Decoding (Legacy Daemon JSON)

    func testWorkWaveLegacyDecodingFallsBackByExecutionSurface() throws {
        // Legacy headless wave without steeringCapabilities or pending.sessionId -> both true
        let legacyHeadlessJson = """
        {
          "id": "wave-legacy-headless",
          "mode": "single_turn",
          "title": "无窗旧版波次",
          "summary": "",
          "userPrompt": "修 bug",
          "agentTypes": ["codex"],
          "startedAt": 1759260000000,
          "isRunning": true,
          "runningWorkerCount": 1,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "static_only",
          "actionCount": 1,
          "mutationCount": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": [],
          "inspectedFiles": [],
          "primarySessionId": "sess-headless-legacy",
          "dominantPhase": "exploring",
          "microSteps": [],
          "workers": [],
          "executionSurface": "headless_orchestrated",
          "pendingHeadlessSteering": {
            "id": "steer-legacy-1",
            "mode": "hard_brake",
            "message": "停下汇报",
            "createdAt": 1759260003000
          }
        }
        """
        let headlessWave = try JSONDecoder().decode(WorkWave.self, from: Data(legacyHeadlessJson.utf8))
        XCTAssertNil(headlessWave.steeringCapabilities)
        XCTAssertTrue(headlessWave.isHeadlessOrchestrated)
        XCTAssertTrue(headlessWave.canSoftInjectSteering)
        XCTAssertTrue(headlessWave.canHardBrakeSteering)
        XCTAssertTrue(headlessWave.supportsLiveSteering)
        XCTAssertNil(headlessWave.pendingHeadlessSteering?.sessionId)

        // Legacy interactive wave without steeringCapabilities -> both false
        let legacyInteractiveJson = """
        {
          "id": "wave-legacy-interactive",
          "mode": "single_turn",
          "title": "常规旧版波次",
          "summary": "",
          "userPrompt": "跑测试",
          "agentTypes": ["claude"],
          "startedAt": 1759260000000,
          "isRunning": true,
          "runningWorkerCount": 1,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "static_only",
          "actionCount": 1,
          "mutationCount": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": [],
          "inspectedFiles": [],
          "primarySessionId": "sess-interactive-legacy",
          "dominantPhase": "exploring",
          "microSteps": [],
          "workers": []
        }
        """
        let interactiveWave = try JSONDecoder().decode(WorkWave.self, from: Data(legacyInteractiveJson.utf8))
        XCTAssertNil(interactiveWave.steeringCapabilities)
        XCTAssertFalse(interactiveWave.isHeadlessOrchestrated)
        XCTAssertFalse(interactiveWave.canSoftInjectSteering)
        XCTAssertFalse(interactiveWave.canHardBrakeSteering)
        XCTAssertFalse(interactiveWave.supportsLiveSteering)
    }

    // MARK: - 3. IpcClientMessage.headlessSteerClear Encoding

    func testIpcClientMessageEncodesHeadlessSteerClearWithOptionalSessionId() throws {
        let omittedObj = try encodeToJsonObject(
            .headlessSteerClear(requestId: "req-clear-1", cwd: "/Users/dev/repo")
        )
        XCTAssertEqual(omittedObj["type"] as? String, "headless_steer_clear")
        XCTAssertEqual(omittedObj["requestId"] as? String, "req-clear-1")
        XCTAssertEqual(omittedObj["cwd"] as? String, "/Users/dev/repo")
        XCTAssertNil(omittedObj["sessionId"])

        let blankObj = try encodeToJsonObject(
            .headlessSteerClear(requestId: "req-clear-2", cwd: "/Users/dev/repo", sessionId: "   ")
        )
        XCTAssertNil(blankObj["sessionId"])

        let withSessionObj = try encodeToJsonObject(
            .headlessSteerClear(requestId: "req-clear-3", cwd: "/Users/dev/repo", sessionId: " sess-42 ")
        )
        XCTAssertEqual(withSessionObj["type"] as? String, "headless_steer_clear")
        XCTAssertEqual(withSessionObj["requestId"] as? String, "req-clear-3")
        XCTAssertEqual(withSessionObj["cwd"] as? String, "/Users/dev/repo")
        XCTAssertEqual(withSessionObj["sessionId"] as? String, "sess-42")
    }

    // MARK: - 4. Interactive Capability Matrix & WaveCard Offscreen Hosting

    @MainActor
    func testInteractiveSteeringCapabilitiesAndWaveCardOffscreenHosting() {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)
        store.isExpanded = true
        store.visualExpanded = true

        // 1) Claude interactive: supports both softInject & hardBrake
        let claudeWave = makeWave(
            id: "wave-claude",
            agentTypes: ["claude-code"],
            primarySessionId: "sess-claude",
            executionSurface: .interactive,
            steeringCapabilities: WaveSteeringCapabilities(
                canSoftInject: true,
                canHardBrake: true,
                note: "支持单句微调与急停"
            )
        )
        XCTAssertTrue(claudeWave.canSoftInjectSteering)
        XCTAssertTrue(claudeWave.canHardBrakeSteering)
        XCTAssertTrue(claudeWave.supportsLiveSteering)

        // 2) Antigravity interactive: hardBrake only
        let agyWave = makeWave(
            id: "wave-agy",
            agentTypes: ["antigravity"],
            primarySessionId: "sess-agy",
            executionSurface: .interactive,
            steeringCapabilities: WaveSteeringCapabilities(
                canSoftInject: false,
                canHardBrake: true,
                note: "Antigravity 仅支持在下次工具调用前阻断急停"
            )
        )
        XCTAssertFalse(agyWave.canSoftInjectSteering)
        XCTAssertTrue(agyWave.canHardBrakeSteering)
        XCTAssertTrue(agyWave.supportsLiveSteering)

        // 3) Unknown client interactive: both false
        let unknownWave = makeWave(
            id: "wave-unknown",
            agentTypes: ["unknown-agent"],
            primarySessionId: "sess-unknown",
            executionSurface: .interactive,
            steeringCapabilities: WaveSteeringCapabilities(
                canSoftInject: false,
                canHardBrake: false,
                note: "当前客户端暂不支持运行时介入"
            )
        )
        XCTAssertFalse(unknownWave.canSoftInjectSteering)
        XCTAssertFalse(unknownWave.canHardBrakeSteering)
        XCTAssertFalse(unknownWave.supportsLiveSteering)

        // 4) Interactive wave with queued pending steering
        let queuedInteractiveWave = makeWave(
            id: "wave-queued",
            agentTypes: ["claude-code"],
            primarySessionId: "sess-queued",
            executionSurface: .interactive,
            pendingHeadlessSteering: PendingHeadlessSteeringSummary(
                id: "steer-q1",
                mode: .softInject,
                message: "先跑单元测试再改文档",
                createdAt: 1_759_260_010_000,
                sessionId: "sess-queued"
            ),
            steeringCapabilities: WaveSteeringCapabilities(canSoftInject: true, canHardBrake: true)
        )

        // 5) Headless wave with queued pending steering
        let headlessWave = makeWave(
            id: "wave-headless",
            agentTypes: ["codex"],
            primarySessionId: "sess-headless",
            executionSurface: .headlessOrchestrated,
            pendingHeadlessSteering: PendingHeadlessSteeringSummary(
                id: "steer-h1",
                mode: .hardBrake,
                message: "立即暂停",
                createdAt: 1_759_260_011_000,
                sessionId: "sess-headless"
            ),
            steeringCapabilities: WaveSteeringCapabilities(canSoftInject: true, canHardBrake: true)
        )

        let workspace = WorkspaceSummary(
            id: "ws-phase6",
            projectName: "Vigil",
            cwd: "/Users/dev/work/agentBuild",
            agentTypes: ["claude-code", "antigravity", "codex"],
            primarySessionId: "sess-claude",
            isBusy: true,
            activeWorkerCount: 1,
            totalSessionCount: 3,
            health: .healthy,
            lastActivityAt: 1_759_260_015_000,
            headline: "Phase 6A 实时微调",
            waves: [claudeWave, agyWave, unknownWave, queuedInteractiveWave, headlessWave]
        )
        store.applySnapshot(sessions: [], workspaces: [workspace])

        for wave in [claudeWave, agyWave, unknownWave, queuedInteractiveWave, headlessWave] {
            let card = WaveCard(store: store, wave: wave, isFocusCard: true)
                .frame(width: 580)
                .environment(\.colorScheme, .dark)
            let host = NSHostingView(rootView: card)
            host.frame = NSRect(x: 0, y: 0, width: 580, height: 320)
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.width, 580)
        }
    }

    // MARK: - 5. PulseStore Session-Isolated Busy Keys & Auto-Delivery Toast

    @MainActor
    func testPulseStoreSessionBusyIsolationAndClearForwardsSessionId() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-phase6-iso-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )

        let cwd = "/Users/dev/shared-repo"
        store.enqueueHeadlessSteering(cwd: cwd, sessionId: "sess-A", mode: .softInject, message: "指令 A")
        XCTAssertTrue(store.isSteeringBusy(cwd: cwd, sessionId: "sess-A"))
        XCTAssertFalse(store.isSteeringBusy(cwd: cwd, sessionId: "sess-B"))

        let reqA = try decodeJsonObject(try XCTUnwrap(recorder.last()))["requestId"] as? String ?? ""
        XCTAssertFalse(reqA.isEmpty)

        // Session B in the same cwd can enqueue concurrently without being blocked by Session A
        store.enqueueHeadlessSteering(cwd: cwd, sessionId: "sess-B", mode: .hardBrake, message: "急停 B")
        XCTAssertTrue(store.isSteeringBusy(cwd: cwd, sessionId: "sess-B"))
        XCTAssertEqual(recorder.snapshot().count, 2)

        let reqB = try decodeJsonObject(try XCTUnwrap(recorder.last()))["requestId"] as? String ?? ""
        XCTAssertNotEqual(reqA, reqB)

        // Completing Session A only releases Session A, keeping Session B busy
        store.handle(
            .headlessControlResult(
                HeadlessControlActionResult(
                    requestId: reqA,
                    action: "steer_enqueue",
                    cwd: cwd,
                    ok: true,
                    summary: "A 已排队",
                    ts: 1_759_260_020_000
                )
            )
        )
        XCTAssertFalse(store.isSteeringBusy(cwd: cwd, sessionId: "sess-A"))
        XCTAssertTrue(store.isSteeringBusy(cwd: cwd, sessionId: "sess-B"))
        XCTAssertTrue(store.headlessControlBusyCwds.contains(cwd))

        // Completing Session B releases cwd completely
        store.handle(
            .headlessControlResult(
                HeadlessControlActionResult(
                    requestId: reqB,
                    action: "steer_enqueue",
                    cwd: cwd,
                    ok: true,
                    summary: "B 已排队",
                    ts: 1_759_260_021_000
                )
            )
        )
        XCTAssertFalse(store.isSteeringBusy(cwd: cwd, sessionId: "sess-B"))
        XCTAssertFalse(store.headlessControlBusyCwds.contains(cwd))

        // clearHeadlessSteering forwards sessionId
        store.clearHeadlessSteering(cwd: cwd, sessionId: "sess-A")
        let clearObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(clearObj["type"] as? String, "headless_steer_clear")
        XCTAssertEqual(clearObj["cwd"] as? String, cwd)
        XCTAssertEqual(clearObj["sessionId"] as? String, "sess-A")
    }

    @MainActor
    func testPulseStoreAutoDeliveryToastAndUserClearSuppression() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-phase6-toast-\(UUID().uuidString).sock")
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )

        let cwd = "/Users/dev/toast-repo"

        func applyWaveSnapshot(pending: PendingHeadlessSteeringSummary?, isRunning: Bool = true) {
            let wave = makeWave(
                id: "wave-toast-1",
                isRunning: isRunning,
                primarySessionId: "sess-toast",
                executionSurface: .interactive,
                pendingHeadlessSteering: pending,
                steeringCapabilities: WaveSteeringCapabilities(canSoftInject: true, canHardBrake: true)
            )
            let ws = WorkspaceSummary(
                id: "ws-toast",
                projectName: "ToastRepo",
                cwd: cwd,
                primarySessionId: "sess-toast",
                isBusy: isRunning,
                waves: [wave]
            )
            store.applySnapshot(sessions: [], workspaces: [ws])
        }

        // 1) Soft-inject pending disappears while still running -> "指令已送达"
        applyWaveSnapshot(
            pending: PendingHeadlessSteeringSummary(
                id: "steer-soft-1",
                mode: .softInject,
                message: "保留兼容导出",
                createdAt: 1_759_260_001_000,
                sessionId: "sess-toast"
            )
        )
        XCTAssertNil(store.toastMessage)

        applyWaveSnapshot(pending: nil, isRunning: true)
        XCTAssertEqual(store.toastMessage, "指令已送达")

        // 2) Hard-brake pending disappears while still running -> "急停指令已触发"
        applyWaveSnapshot(
            pending: PendingHeadlessSteeringSummary(
                id: "steer-brake-1",
                mode: .hardBrake,
                message: "立即停手",
                createdAt: 1_759_260_002_000,
                sessionId: "sess-toast"
            )
        )
        applyWaveSnapshot(pending: nil, isRunning: true)
        XCTAssertEqual(store.toastMessage, "急停指令已触发")

        // 3) User explicitly clicks clear -> should NOT emit "指令已送达" when pending disappears
        applyWaveSnapshot(
            pending: PendingHeadlessSteeringSummary(
                id: "steer-clear-1",
                mode: .softInject,
                message: "测试撤回",
                createdAt: 1_759_260_003_000,
                sessionId: "sess-toast"
            )
        )
        store.clearHeadlessSteering(cwd: cwd, sessionId: "sess-toast")
        store.toastMessage = nil

        applyWaveSnapshot(pending: nil, isRunning: true)
        XCTAssertNil(store.toastMessage)
    }

    // MARK: - 6. Multica Deduplication & Unified Live Steering / Settled Rework Rules

    func testMulticaBannerMatchingAndCardDedupeRules() {
        let issue = ExternalTaskContext(
            issueId: "issue-123",
            identifier: "VIG-42",
            title: "修复灵动岛重复编号与标题"
        )

        // matchesExternalTaskBanner: case-insensitive + trimmed identifier match
        XCTAssertTrue(
            WaveCard.matchesExternalTaskBanner(
                task: issue,
                bannerIdentifier: " vig-42 ",
                bannerTitle: "其他标题"
            )
        )
        // matchesExternalTaskBanner: fallback to exact trimmed title match
        XCTAssertTrue(
            WaveCard.matchesExternalTaskBanner(
                task: issue,
                bannerIdentifier: "VIG-99",
                bannerTitle: " 修复灵动岛重复编号与标题 "
            )
        )
        // matchesExternalTaskBanner: mismatch or nil issue -> false
        XCTAssertFalse(
            WaveCard.matchesExternalTaskBanner(
                task: issue,
                bannerIdentifier: "VIG-99",
                bannerTitle: "完全不相关标题"
            )
        )
        XCTAssertFalse(
            WaveCard.matchesExternalTaskBanner(
                task: nil,
                bannerIdentifier: "VIG-42",
                bannerTitle: "修复灵动岛重复编号与标题"
            )
        )

        // shouldShowJumpToHostButton: hidden only for headless matching Multica banner
        let headlessWave = makeWave(
            id: "wave-hl-jump",
            isRunning: true,
            executionSurface: .headlessOrchestrated,
            externalTask: issue
        )
        let interactiveWave = makeWave(
            id: "wave-int-jump",
            isRunning: true,
            executionSurface: .interactive,
            externalTask: nil
        )
        XCTAssertFalse(WaveCard.shouldShowJumpToHostButton(wave: headlessWave, matchesExternalTaskBanner: true))
        XCTAssertTrue(WaveCard.shouldShowJumpToHostButton(wave: headlessWave, matchesExternalTaskBanner: false))
        XCTAssertTrue(WaveCard.shouldShowJumpToHostButton(wave: interactiveWave, matchesExternalTaskBanner: true))
        XCTAssertTrue(WaveCard.shouldShowJumpToHostButton(wave: interactiveWave, matchesExternalTaskBanner: false))

        // Standalone Multica issue without requirement strip must NOT pass banner context,
        // so WaveCard keeps its own `↗` jump-to-board button.
        let standaloneBanner = ExpandedDrawerView.resolvedSingleWaveBannerContext(
            showsExternalTaskStrip: false,
            activeIssueNode: nil,
            showMultiItemContextHeader: false,
            primaryWaves: [headlessWave],
            remoteNodes: [],
            requirement: issue
        )
        XCTAssertNil(standaloneBanner.identifier)
        XCTAssertNil(standaloneBanner.title)
        let standaloneMatchesBanner = WaveCard.matchesExternalTaskBanner(
            task: headlessWave.externalTask,
            bannerIdentifier: standaloneBanner.identifier,
            bannerTitle: standaloneBanner.title
        )
        XCTAssertFalse(standaloneMatchesBanner)
        XCTAssertTrue(
            WaveCard.shouldShowJumpToHostButton(
                wave: headlessWave,
                matchesExternalTaskBanner: standaloneMatchesBanner,
                hasExternalTaskBanner: false
            )
        )

        // When requirement strip IS visible, matching single wave suppresses duplicate `↗` button.
        let stripVisibleBanner = ExpandedDrawerView.resolvedSingleWaveBannerContext(
            showsExternalTaskStrip: true,
            activeIssueNode: nil,
            showMultiItemContextHeader: false,
            primaryWaves: [headlessWave],
            remoteNodes: [],
            requirement: issue
        )
        XCTAssertEqual(stripVisibleBanner.identifier, "VIG-42")
        XCTAssertEqual(stripVisibleBanner.title, "修复灵动岛重复编号与标题")
        XCTAssertFalse(
            WaveCard.shouldShowJumpToHostButton(
                wave: headlessWave,
                matchesExternalTaskBanner: true,
                hasExternalTaskBanner: true
            )
        )

        // shouldShowMulticaIdentifierBadge: hides duplicate identifier (case-insensitive)
        XCTAssertFalse(WaveCard.shouldShowExternalTaskIdentifierBadge(task: issue, bannerIdentifier: "vig-42 "))
        XCTAssertTrue(WaveCard.shouldShowExternalTaskIdentifierBadge(task: issue, bannerIdentifier: "VIG-10"))
        XCTAssertTrue(WaveCard.shouldShowExternalTaskIdentifierBadge(task: issue, bannerIdentifier: nil))
        let blankIdIssue = ExternalTaskContext(issueId: "issue-blank", identifier: "  ", title: "无编号")
        XCTAssertFalse(WaveCard.shouldShowExternalTaskIdentifierBadge(task: blankIdIssue, bannerIdentifier: nil))

        // shouldHideHeadlineAsDuplicate: case-insensitive trimmed equality
        XCTAssertTrue(
            WaveCard.shouldHideHeadlineAsDuplicate(
                headlineText: " Fix Multica Banner ",
                bannerTitle: "fix multica banner"
            )
        )
        XCTAssertFalse(
            WaveCard.shouldHideHeadlineAsDuplicate(
                headlineText: "Fix Multica Banner",
                bannerTitle: "Another Title"
            )
        )
        XCTAssertFalse(WaveCard.shouldHideHeadlineAsDuplicate(headlineText: " ", bannerTitle: " "))
        XCTAssertFalse(WaveCard.shouldHideHeadlineAsDuplicate(headlineText: "Title", bannerTitle: nil))
    }

    func testUnifiedLiveSteeringAndSettledMulticaReworkRules() {
        let caps = WaveSteeringCapabilities(canSoftInject: true, canHardBrake: true)
        let pending = PendingHeadlessSteeringSummary(
            id: "steer-1",
            mode: .softInject,
            message: "补充单测",
            createdAt: 1_759_260_005_000,
            sessionId: "sess-1"
        )
        let issue = ExternalTaskContext(issueId: "issue-rework-1", identifier: "VIG-77", title: "重构")

        // Running headless & interactive waves both show unified live steering pills when no pending steering
        let runningHeadless = makeWave(
            id: "w-hl-run",
            isRunning: true,
            executionSurface: .headlessOrchestrated,
            pendingHeadlessSteering: nil,
            steeringCapabilities: caps,
            externalTask: issue
        )
        let runningInteractive = makeWave(
            id: "w-int-run",
            isRunning: true,
            executionSurface: .interactive,
            pendingHeadlessSteering: nil,
            steeringCapabilities: caps,
            externalTask: issue
        )
        XCTAssertTrue(WaveCard.shouldShowUnifiedLiveSteeringTriggers(for: runningHeadless))
        XCTAssertTrue(WaveCard.shouldShowUnifiedLiveSteeringTriggers(for: runningInteractive))

        // Suppressed when pending steering exists, capability is missing, or wave settled
        let runningHeadlessPending = makeWave(
            id: "w-hl-pending",
            isRunning: true,
            executionSurface: .headlessOrchestrated,
            pendingHeadlessSteering: pending,
            steeringCapabilities: caps,
            externalTask: issue
        )
        let runningUnsupported = makeWave(
            id: "w-unsup",
            isRunning: true,
            executionSurface: .interactive,
            pendingHeadlessSteering: nil,
            steeringCapabilities: WaveSteeringCapabilities(canSoftInject: false, canHardBrake: false),
            externalTask: issue
        )
        let settledHeadless = makeWave(
            id: "w-hl-done",
            isRunning: false,
            executionSurface: .headlessOrchestrated,
            pendingHeadlessSteering: nil,
            steeringCapabilities: caps,
            externalTask: issue
        )
        XCTAssertFalse(WaveCard.shouldShowUnifiedLiveSteeringTriggers(for: runningHeadlessPending))
        XCTAssertFalse(WaveCard.shouldShowUnifiedLiveSteeringTriggers(for: runningUnsupported))
        XCTAssertFalse(WaveCard.shouldShowUnifiedLiveSteeringTriggers(for: settledHeadless))

        // Settled Multica rework pill: only headless + !isRunning + non-empty issueId
        let settledInteractive = makeWave(
            id: "w-int-done",
            isRunning: false,
            executionSurface: .interactive,
            externalTask: nil
        )
        let settledHeadlessBlankIssue = makeWave(
            id: "w-hl-blank",
            isRunning: false,
            executionSurface: .headlessOrchestrated,
            externalTask: ExternalTaskContext(issueId: "   ", identifier: "VIG-78", title: "空白")
        )
        let settledHeadlessNoIssue = makeWave(
            id: "w-hl-no-issue",
            isRunning: false,
            executionSurface: .headlessOrchestrated,
            externalTask: nil
        )
        XCTAssertTrue(WaveCard.shouldShowSettledExternalTaskReworkTrigger(for: settledHeadless))
        XCTAssertFalse(WaveCard.shouldShowSettledExternalTaskReworkTrigger(for: runningHeadless))
        XCTAssertFalse(WaveCard.shouldShowSettledExternalTaskReworkTrigger(for: settledInteractive))
        XCTAssertFalse(WaveCard.shouldShowSettledExternalTaskReworkTrigger(for: settledHeadlessBlankIssue))
        XCTAssertFalse(WaveCard.shouldShowSettledExternalTaskReworkTrigger(for: settledHeadlessNoIssue))
    }

    @MainActor
    func testMulticaDedupedWaveCardAndOverriddenUnifiedAlertPanelRenderOffscreen() {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)
        store.isExpanded = true
        store.visualExpanded = true

        let issue = ExternalTaskContext(
            issueId: "issue-render-1",
            identifier: "VIG-88",
            title: "消除冗余蓝条与重复标识",
            triggerKind: "comment",
            targetRepo: "Vigil",
            issueUrl: "https://multica.example/issues/VIG-88"
        )
        let runningHeadless = makeWave(
            id: "w-render-hl-run",
            isRunning: true,
            executionSurface: .headlessOrchestrated,
            steeringCapabilities: WaveSteeringCapabilities(canSoftInject: true, canHardBrake: true),
            externalTask: issue
        )
        let settledHeadless = makeWave(
            id: "w-render-hl-done",
            isRunning: false,
            executionSurface: .headlessOrchestrated,
            externalTask: issue
        )

        for wave in [runningHeadless, settledHeadless] {
            let card = WaveCard(
                store: store,
                wave: wave,
                isFocusCard: true,
                externalTaskBannerIdentifier: "VIG-88",
                externalTaskBannerTitle: "消除冗余蓝条与重复标识"
            )
            .frame(width: 580)
            .environment(\.colorScheme, .dark)

            let host = NSHostingView(rootView: card)
            host.frame = NSRect(x: 0, y: 0, width: 580, height: 320)
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.width, 580)
        }

        let panel = UnifiedAlertPanel(
            entries: [
                UnifiedAlertEntry(
                    id: "guardrail:stalled",
                    kind: .guardrail,
                    isRed: true,
                    badge: "响应停滞",
                    location: nil,
                    reason: "子任务已超过 120s 无工具调用",
                    prompt: "请检查阻塞原因并继续完成验证"
                )
            ],
            onCopyPrompt: { _ in },
            actionLabelOverride: "一键打回重跑",
            actionIconOverride: "arrow.uturn.forward",
            actionHelpOverride: "带入异常诊断说明并展开评论框，回写平台唤醒返工"
        )
        .frame(width: 540)
        .environment(\.colorScheme, .dark)

        let panelHost = NSHostingView(rootView: panel)
        panelHost.frame = NSRect(x: 0, y: 0, width: 540, height: 120)
        panelHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(panelHost.frame.width, 540)

        // Scheme A 无外框子单分段条 + 诚实进度摘要 + 标题归卡渲染测试
        XCTAssertEqual(
            ExternalTaskRequirementStrip.compactNodeTitle("执行：抢票前端 (train_mrn_app_grabticket)"),
            "抢票前端"
        )
        XCTAssertEqual(
            ExternalTaskRequirementStrip.compactNodeTitle("执行：train-server"),
            "train-server"
        )
        let nodeA = ExternalTaskNode(id: "id-1850", identifier: "TRA-1850", title: "执行：train-server", status: "in_progress", statusCategory: "started", depth: 1)
        let nodeB = ExternalTaskNode(id: "id-1851", identifier: "TRA-1851", title: "执行：抢票前端 (train_mrn_app_grabticket)", status: "in_progress", statusCategory: "started", depth: 1)
        let doneWaveA = makeWave(
            id: "w-1850",
            isRunning: false,
            executionSurface: .headlessOrchestrated,
            externalTask: ExternalTaskContext(issueId: "id-1850", identifier: "TRA-1850", title: "执行：train-server")
        )
        let doneWaveB = makeWave(
            id: "w-1851",
            isRunning: false,
            executionSurface: .headlessOrchestrated,
            externalTask: ExternalTaskContext(issueId: "id-1851", identifier: "TRA-1851", title: "执行：抢票前端 (train_mrn_app_grabticket)")
        )
        XCTAssertEqual(
            ExternalTaskRequirementStrip.progressSummaryText(visibleTree: [nodeA, nodeB], waves: [doneWaveA, doneWaveB]),
            "2/2 待验收"
        )
        XCTAssertFalse(
            WaveCard.shouldShowExternalTaskHeaderStatusText(
                hasDeliveryReceipt: true,
                statusKind: .unverifiedMutation
            )
        )
        XCTAssertTrue(
            WaveCard.shouldShowExternalTaskHeaderStatusText(
                hasDeliveryReceipt: false,
                statusKind: .unverifiedMutation
            )
        )

        let stripReq = ExternalTaskContext(
            issueId: "id-1851",
            identifier: "TRA-1851",
            title: "执行：抢票前端 (train_mrn_app_grabticket)",
            rootIssueId: "id-1847",
            rootIdentifier: "TRA-1847",
            rootTitle: "抢票需求总单",
            rootIssueUrl: "https://multica.example/issues/id-1847",
            issueTree: [nodeA, nodeB]
        )
        XCTAssertEqual(
            ExternalTaskRequirementStrip.resolvedTopRightURL(req: stripReq, activeNode: nodeB, displayedWave: doneWaveB),
            "https://multica.example/issues/id-1851",
            "选中具体子单时右上角唯一入口应直达该子单"
        )
        XCTAssertEqual(
            ExternalTaskRequirementStrip.resolvedTopRightURL(req: stripReq, activeNode: nil, displayedWave: nil),
            "https://multica.example/issues/id-1847",
            "并行概览态时右上角入口应打开父需求看板"
        )
        let stripView = ExternalTaskRequirementStrip(
            req: stripReq,
            waves: [doneWaveA, doneWaveB],
            visibleTree: [nodeA, nodeB],
            displayedWave: doneWaveB,
            selectedIssueId: .constant("id-1851"),
            onOpenURL: { _ in }
        )
        .frame(width: 580)
        .environment(\.colorScheme, .dark)
        let stripHost = NSHostingView(rootView: stripView)
        stripHost.frame = NSRect(x: 0, y: 0, width: 580, height: 36)
        stripHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(stripHost.frame.width, 580)
    }

    // MARK: - 7. Queued Steering Status Copy & Hard-Brake Upgrade

    func testPendingSteeringStatusPrefixAndHardBrakeUpgradeRules() {
        XCTAssertEqual(
            WaveCard.pendingSteeringStatusPrefix(for: .softInject, isWaitingOnSubagent: false),
            "已排队（当前步骤结束后自动注入）"
        )
        XCTAssertEqual(
            WaveCard.pendingSteeringStatusPrefix(for: .hardBrake, isWaitingOnSubagent: false),
            "已排队（下次调工具时立即拦停）"
        )
        XCTAssertEqual(
            WaveCard.pendingSteeringStatusPrefix(for: .softInject, isWaitingOnSubagent: true),
            "已排队（当前子任务返回后自动注入）"
        )
        XCTAssertEqual(
            WaveCard.pendingSteeringStatusPrefix(for: .hardBrake, isWaitingOnSubagent: true),
            "已排队（当前子任务返回后立即拦停）"
        )

        let softPending = PendingHeadlessSteeringSummary(
            id: "steer-soft-upgrade",
            mode: .softInject,
            message: "补充单测",
            createdAt: 1_759_260_005_000,
            sessionId: "sess-1"
        )
        let hardPending = PendingHeadlessSteeringSummary(
            id: "steer-hard-upgrade",
            mode: .hardBrake,
            message: "先汇报现状",
            createdAt: 1_759_260_006_000,
            sessionId: "sess-1"
        )

        let canBrakeWave = makeWave(
            id: "wave-can-brake",
            isRunning: true,
            executionSurface: .headlessOrchestrated,
            pendingHeadlessSteering: softPending,
            steeringCapabilities: WaveSteeringCapabilities(canSoftInject: true, canHardBrake: true)
        )
        let cannotBrakeWave = makeWave(
            id: "wave-cannot-brake",
            isRunning: true,
            executionSurface: .interactive,
            pendingHeadlessSteering: softPending,
            steeringCapabilities: WaveSteeringCapabilities(canSoftInject: true, canHardBrake: false)
        )

        XCTAssertTrue(
            WaveCard.shouldShowHardBrakeUpgradeInPendingStrip(for: canBrakeWave, pending: softPending)
        )
        XCTAssertFalse(
            WaveCard.shouldShowHardBrakeUpgradeInPendingStrip(for: canBrakeWave, pending: hardPending)
        )
        XCTAssertFalse(
            WaveCard.shouldShowHardBrakeUpgradeInPendingStrip(for: cannotBrakeWave, pending: softPending)
        )
    }

    @MainActor
    func testQueuedSoftInjectMulticaCardWithRunningSubagentRendersOffscreen() {
        let defaults = makeIsolatedDefaults()
        let store = PulseStore(userDefaults: defaults)
        store.isExpanded = true
        store.visualExpanded = true

        let issue = ExternalTaskContext(
            issueId: "issue-subagent-1",
            identifier: "VIG-99",
            title: "子任务运行中升级急停测试",
            triggerKind: "comment",
            targetRepo: "Vigil",
            issueUrl: "https://multica.example/issues/VIG-99"
        )
        let runningWorker = WaveWorkerSummary(
            sessionId: "worker-sub-1",
            agentType: "pi",
            role: "worker",
            roleTitle: "执行子任务",
            promptSnippet: "跑测试并核对边界",
            liveState: .executingTool,
            isRunning: true,
            health: .healthy,
            evidenceLevel: .runtimeProbed,
            turnId: "turn-sub-1",
            representativeEpisodeId: nil,
            stageTitle: "等待子任务返回",
            whatChanged: nil,
            decisionNote: nil,
            cacheHit: nil,
            startedAt: 1_759_260_002_000,
            endedAt: nil,
            actionCount: 2,
            mutationCount: 1,
            verifyPassCount: 0,
            verifyFailCount: 0,
            microSteps: [],
            touchedFiles: [],
            inspectedFiles: [],
            steeringGuidance: nil,
            externalTask: nil
        )
        let pendingSoft = PendingHeadlessSteeringSummary(
            id: "steer-sub-soft",
            mode: .softInject,
            message: "完成后请先跑 swift test",
            createdAt: 1_759_260_005_000,
            sessionId: "sess-multica-sub"
        )
        let wave = makeWave(
            id: "wave-multica-sub",
            agentTypes: ["codex"],
            isRunning: true,
            primarySessionId: "sess-multica-sub",
            workers: [runningWorker],
            currentStepLabel: "等待子任务返回",
            executionSurface: .headlessOrchestrated,
            pendingHeadlessSteering: pendingSoft,
            steeringCapabilities: WaveSteeringCapabilities(canSoftInject: true, canHardBrake: true),
            externalTask: issue
        )
        let workspace = WorkspaceSummary(
            id: "ws-multica-sub",
            projectName: "Vigil",
            cwd: "/Users/dev/work/agentBuild",
            agentTypes: ["codex"],
            primarySessionId: "sess-multica-sub",
            isBusy: true,
            activeWorkerCount: 1,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: 1_759_260_015_000,
            headline: "子任务等待中",
            waves: [wave]
        )
        store.applySnapshot(sessions: [], workspaces: [workspace])

        let card = WaveCard(
            store: store,
            wave: wave,
            isFocusCard: true,
            externalTaskBannerIdentifier: "VIG-99",
            externalTaskBannerTitle: "子任务运行中升级急停测试"
        )
        .frame(width: 580)
        .environment(\.colorScheme, .dark)

        let host = NSHostingView(rootView: card)
        host.frame = NSRect(x: 0, y: 0, width: 580, height: 340)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.frame.width, 580)
    }
}
