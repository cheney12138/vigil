import Foundation
import XCTest

@testable import AgentPulseNotch

final class Phase5HeadlessControlTests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "Phase5HeadlessControlTests.\(UUID().uuidString)"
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

    // MARK: - 1. WorkWave Decoding & Isolation Flag

    func testWorkWaveDecodesExecutionSurfaceAndPendingHeadlessSteering() throws {
        let headlessJson = """
        {
          "id": "wave-headless-1",
          "mode": "single_turn",
          "title": "修复支付幂等锁",
          "summary": "正在修改锁校验逻辑",
          "userPrompt": "修复并发回调重复入账",
          "agentTypes": ["codex"],
          "startedAt": 1759260000000,
          "isRunning": true,
          "runningWorkerCount": 1,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "static_only",
          "actionCount": 4,
          "mutationCount": 1,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": ["src/pay.ts"],
          "inspectedFiles": [],
          "primarySessionId": "sess-headless-1",
          "dominantPhase": "mutating",
          "microSteps": [],
          "workers": [],
          "executionSurface": "headless_orchestrated",
          "pendingHeadlessSteering": {
            "id": "steer-1",
            "mode": "soft_inject",
            "message": "不要改动对外 API 签名",
            "createdAt": 1759260005000
          }
        }
        """

        let headlessWave = try JSONDecoder().decode(WorkWave.self, from: Data(headlessJson.utf8))
        XCTAssertEqual(headlessWave.executionSurface, .headlessOrchestrated)
        XCTAssertTrue(headlessWave.isHeadlessOrchestrated)
        let pending = try XCTUnwrap(headlessWave.pendingHeadlessSteering)
        XCTAssertEqual(pending.id, "steer-1")
        XCTAssertEqual(pending.mode, .softInject)
        XCTAssertEqual(pending.message, "不要改动对外 API 签名")
        XCTAssertEqual(pending.createdAt, 1_759_260_005_000)

        let hardBrakeJson = """
        {
          "id": "steer-2",
          "mode": "hard_brake",
          "message": "立即停止并汇报",
          "createdAt": 1759260009000
        }
        """
        let hardBrake = try JSONDecoder().decode(
            PendingHeadlessSteeringSummary.self,
            from: Data(hardBrakeJson.utf8)
        )
        XCTAssertEqual(hardBrake.mode, .hardBrake)
        XCTAssertEqual(hardBrake.message, "立即停止并汇报")

        // Normal interactive wave without multicaIssue MUST NOT be treated as headless orchestrated
        let interactiveJson = """
        {
          "id": "wave-interactive-1",
          "mode": "single_turn",
          "title": "本地终端会话",
          "summary": "正常交互中",
          "userPrompt": "帮我看下测试报错",
          "agentTypes": ["claude-code"],
          "startedAt": 1759260000000,
          "isRunning": true,
          "runningWorkerCount": 1,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "static_only",
          "actionCount": 2,
          "mutationCount": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": [],
          "inspectedFiles": [],
          "primarySessionId": "sess-interactive-1",
          "dominantPhase": "exploring",
          "microSteps": [],
          "workers": [],
          "executionSurface": "interactive"
        }
        """
        let interactiveWave = try JSONDecoder().decode(WorkWave.self, from: Data(interactiveJson.utf8))
        XCTAssertEqual(interactiveWave.executionSurface, .interactive)
        XCTAssertFalse(interactiveWave.isHeadlessOrchestrated)
        XCTAssertNil(interactiveWave.pendingHeadlessSteering)

        // Legacy wave omitting executionSurface and multicaIssue also stays false
        let legacyJson = """
        {
          "id": "wave-legacy-1",
          "mode": "single_turn",
          "title": "旧版波次",
          "summary": "",
          "userPrompt": "hi",
          "agentTypes": ["pi"],
          "startedAt": 1759260000000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "static_only",
          "actionCount": 1,
          "mutationCount": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": [],
          "inspectedFiles": [],
          "primarySessionId": "sess-legacy-1",
          "dominantPhase": "exploring",
          "microSteps": [],
          "workers": []
        }
        """
        let legacyWave = try JSONDecoder().decode(WorkWave.self, from: Data(legacyJson.utf8))
        XCTAssertNil(legacyWave.executionSurface)
        XCTAssertFalse(legacyWave.isHeadlessOrchestrated)

        // Wave with multicaIssue falls back to isHeadlessOrchestrated == true even without executionSurface
        let multicaWave = WorkWave(
            id: "wave-multica-1",
            mode: .singleTurn,
            title: "Issue 任务",
            summary: "",
            decisionNote: nil,
            userPrompt: "处理 Issue",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: nil,
            isRunning: true,
            runningWorkerCount: 1,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .staticOnly,
            actionCount: 1,
            mutationCount: 0,
            verifyPassCount: 0,
            verifyFailCount: 0,
            touchedFiles: [],
            inspectedFiles: [],
            primarySessionId: "sess-multica-1",
            primaryTurnId: nil,
            turnNumber: nil,
            dominantPhase: .exploring,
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
            deliveryReceipt: nil,
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            multicaIssue: MulticaIssueContext(issueId: "issue-123", identifier: "MUL-42", title: "修复问题"),
            hasAiNarrative: nil
        )
        XCTAssertTrue(multicaWave.isHeadlessOrchestrated)
    }

    // MARK: - 2. IpcServerMessage Decoding for headless_control_result

    func testIpcServerMessageDecodesHeadlessControlResult() throws {
        let okJson = """
        {
          "type": "headless_control_result",
          "requestId": "req-steer-1",
          "action": "steer_enqueue",
          "cwd": "/Users/dev/repo",
          "ok": true,
          "summary": "已排队实时纠偏，将在下次工具调用注入",
          "ts": 1759260012000
        }
        """
        let decodedOk = try JSONDecoder().decode(IpcServerMessage.self, from: Data(okJson.utf8))
        guard case let .headlessControlResult(okResult) = decodedOk else {
            return XCTFail("Expected .headlessControlResult")
        }
        XCTAssertEqual(okResult.requestId, "req-steer-1")
        XCTAssertEqual(okResult.action, "steer_enqueue")
        XCTAssertEqual(okResult.cwd, "/Users/dev/repo")
        XCTAssertTrue(okResult.ok)
        XCTAssertEqual(okResult.summary, "已排队实时纠偏，将在下次工具调用注入")
        XCTAssertNil(okResult.error)
        XCTAssertEqual(okResult.ts, 1_759_260_012_000)

        let errJson = """
        {
          "type": "headless_control_result",
          "requestId": "req-comment-1",
          "action": "post_comment",
          "cwd": "/Users/dev/repo",
          "ok": false,
          "summary": "回写评论失败",
          "error": "multica CLI 未配置 Token",
          "ts": 1759260015000
        }
        """
        let decodedErr = try JSONDecoder().decode(IpcServerMessage.self, from: Data(errJson.utf8))
        guard case let .headlessControlResult(errResult) = decodedErr else {
            return XCTFail("Expected .headlessControlResult")
        }
        XCTAssertFalse(errResult.ok)
        XCTAssertEqual(errResult.action, "post_comment")
        XCTAssertEqual(errResult.error, "multica CLI 未配置 Token")
    }

    // MARK: - 3. IpcClientMessage Encoding

    func testIpcClientMessageEncodesPhase5Messages() throws {
        let steerObj = try encodeToJsonObject(
            .headlessSteerEnqueue(
                requestId: "req-1",
                cwd: "/Users/dev/repo",
                sessionId: "sess-1",
                mode: .hardBrake,
                message: "立即停手"
            )
        )
        XCTAssertEqual(steerObj["type"] as? String, "headless_steer_enqueue")
        XCTAssertEqual(steerObj["requestId"] as? String, "req-1")
        XCTAssertEqual(steerObj["cwd"] as? String, "/Users/dev/repo")
        XCTAssertEqual(steerObj["sessionId"] as? String, "sess-1")
        XCTAssertEqual(steerObj["mode"] as? String, "hard_brake")
        XCTAssertEqual(steerObj["message"] as? String, "立即停手")

        let clearObj = try encodeToJsonObject(
            .headlessSteerClear(requestId: "req-2", cwd: "/Users/dev/repo")
        )
        XCTAssertEqual(clearObj["type"] as? String, "headless_steer_clear")
        XCTAssertEqual(clearObj["requestId"] as? String, "req-2")
        XCTAssertEqual(clearObj["cwd"] as? String, "/Users/dev/repo")

        let commentObj = try encodeToJsonObject(
            .orchestratorPostComment(
                requestId: "req-3",
                provider: "multica",
                issueId: "issue-99",
                cwd: "/Users/dev/repo",
                content: "请补充单测再提交"
            )
        )
        XCTAssertEqual(commentObj["type"] as? String, "orchestrator_post_comment")
        XCTAssertEqual(commentObj["requestId"] as? String, "req-3")
        XCTAssertEqual(commentObj["provider"] as? String, "multica")
        XCTAssertEqual(commentObj["issueId"] as? String, "issue-99")
        XCTAssertEqual(commentObj["cwd"] as? String, "/Users/dev/repo")
        XCTAssertEqual(commentObj["content"] as? String, "请补充单测再提交")

        let guardrailDefaultObj = try encodeToJsonObject(
            .runtimeGuardrailConfig(enabled: true)
        )
        XCTAssertEqual(guardrailDefaultObj["type"] as? String, "runtime_guardrail_config")
        XCTAssertNil(guardrailDefaultObj["headlessGitGuardEnabled"])

        let guardrailHeadlessObj = try encodeToJsonObject(
            .runtimeGuardrailConfig(
                enabled: false,
                dangerousCommandGuardEnabled: false,
                headlessGitGuardEnabled: true
            )
        )
        XCTAssertEqual(guardrailHeadlessObj["type"] as? String, "runtime_guardrail_config")
        XCTAssertEqual(guardrailHeadlessObj["enabled"] as? Bool, false)
        XCTAssertEqual(guardrailHeadlessObj["dangerousCommandGuardEnabled"] as? Bool, false)
        XCTAssertEqual(guardrailHeadlessObj["headlessGitGuardEnabled"] as? Bool, true)
    }

    // MARK: - 4. PulseStore Headless Git Guard Default, Persistence, Sync, Reset & Control Actions

    @MainActor
    func testHeadlessGitGuardDefaultPersistenceSyncAndReset() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-phase5-guard-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        defer { store.setConnectedRunningForTesting(false) }

        // 默认开启（仅作用于无窗托管运行时）
        XCTAssertTrue(store.headlessGitGuardEnabled)
        XCTAssertNil(defaults.object(forKey: VigilPreferenceKeys.headlessGitGuardEnabled))

        // 切换关闭并持久化
        store.setHeadlessGitGuardEnabled(false)
        XCTAssertFalse(store.headlessGitGuardEnabled)
        XCTAssertEqual(defaults.object(forKey: VigilPreferenceKeys.headlessGitGuardEnabled) as? Bool, false)

        // 重载 Store 应恢复 false
        let reloaded = PulseStore(
            socketPath: client.socketPath,
            client: PulseSocketClient(socketPath: client.socketPath),
            userDefaults: defaults
        )
        XCTAssertFalse(reloaded.headlessGitGuardEnabled)

        // 建连成功时自动随 runtimeGuardrailConfig 同步 headlessGitGuardEnabled
        store.setConnectedRunningForTesting(true)
        store.handleConnectionStatusChanged(true)
        let connectLine = try XCTUnwrap(
            recorder.snapshot().last { line in
                (try? decodeJsonObject(line)["type"] as? String) == "runtime_guardrail_config"
            }
        )
        let connectPayload = try decodeJsonObject(connectLine)
        XCTAssertEqual(connectPayload["headlessGitGuardEnabled"] as? Bool, false)

        // resetPreferencesToDefaults 恢复为 true 并同步发送 IPC
        store.resetPreferencesToDefaults()
        XCTAssertTrue(store.headlessGitGuardEnabled)
        XCTAssertTrue(defaults.bool(forKey: VigilPreferenceKeys.headlessGitGuardEnabled))

        let resetLine = try XCTUnwrap(
            recorder.snapshot().last { line in
                (try? decodeJsonObject(line)["type"] as? String) == "runtime_guardrail_config"
            }
        )
        let resetPayload = try decodeJsonObject(resetLine)
        XCTAssertEqual(resetPayload["headlessGitGuardEnabled"] as? Bool, true)
    }

    @MainActor
    func testPulseStoreHeadlessControlActionsAndResultHandling() throws {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-phase5-ctrl-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )

        let cwd = "/Users/dev/headless-repo"

        // 1. enqueueHeadlessSteering sets busy and emits headless_steer_enqueue
        store.enqueueHeadlessSteering(
            cwd: cwd,
            sessionId: "sess-1",
            mode: .softInject,
            message: "只修 bug，不要重命名文件"
        )
        XCTAssertTrue(store.headlessControlBusyCwds.contains(cwd))
        let enqueueObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(enqueueObj["type"] as? String, "headless_steer_enqueue")
        XCTAssertEqual(enqueueObj["cwd"] as? String, cwd)
        XCTAssertEqual(enqueueObj["sessionId"] as? String, "sess-1")
        XCTAssertEqual(enqueueObj["mode"] as? String, "soft_inject")
        XCTAssertEqual(enqueueObj["message"] as? String, "只修 bug，不要重命名文件")

        // Duplicate call while busy is debounced
        let countBeforeDuplicate = recorder.snapshot().count
        store.enqueueHeadlessSteering(cwd: cwd, sessionId: "sess-1", mode: .hardBrake, message: "dup")
        XCTAssertEqual(recorder.snapshot().count, countBeforeDuplicate)

        // 2. Receiving headlessControlResult clears busy and sets toast
        store.handle(
            .headlessControlResult(
                HeadlessControlActionResult(
                    requestId: enqueueObj["requestId"] as? String ?? "req",
                    action: "steer_enqueue",
                    cwd: cwd,
                    ok: true,
                    summary: "已排队实时纠偏",
                    error: nil,
                    ts: 1_759_260_020_000
                )
            )
        )
        XCTAssertFalse(store.headlessControlBusyCwds.contains(cwd))
        XCTAssertEqual(store.toastMessage, "已排队实时纠偏")

        // 3. clearHeadlessSteering emits headless_steer_clear and clears on error result
        store.clearHeadlessSteering(cwd: cwd)
        XCTAssertTrue(store.headlessControlBusyCwds.contains(cwd))
        let clearObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(clearObj["type"] as? String, "headless_steer_clear")
        XCTAssertEqual(clearObj["cwd"] as? String, cwd)

        store.handle(
            .headlessControlResult(
                HeadlessControlActionResult(
                    requestId: clearObj["requestId"] as? String ?? "req",
                    action: "steer_clear",
                    cwd: cwd,
                    ok: false,
                    summary: "撤回失败",
                    error: "队列为空",
                    ts: 1_759_260_025_000
                )
            )
        )
        XCTAssertFalse(store.headlessControlBusyCwds.contains(cwd))
        XCTAssertEqual(store.toastMessage, "操作失败：队列为空")

        // 4. postOrchestratorComment emits orchestrator_post_comment
        store.postOrchestratorComment(
            provider: "multica",
            issueId: "issue-77",
            cwd: cwd,
            content: "请保留原有导出函数并补测"
        )
        XCTAssertTrue(store.headlessControlBusyCwds.contains(cwd))
        let commentObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(commentObj["type"] as? String, "orchestrator_post_comment")
        XCTAssertEqual(commentObj["provider"] as? String, "multica")
        XCTAssertEqual(commentObj["issueId"] as? String, "issue-77")
        XCTAssertEqual(commentObj["cwd"] as? String, cwd)
        XCTAssertEqual(commentObj["content"] as? String, "请保留原有导出函数并补测")
    }
}
