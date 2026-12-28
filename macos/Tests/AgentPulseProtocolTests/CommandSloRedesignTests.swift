import Foundation
import XCTest

@testable import AgentPulseNotch

final class CommandSloRedesignTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private final class IpcRecorder: @unchecked Sendable {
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
    private func makeIsolatedStore(recorder: IpcRecorder? = nil) -> PulseStore {
        let suiteName = "CommandSloRedesignTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let socketPath = "/tmp/vigil-cmd-slo-\(UUID().uuidString).sock"
        let client = PulseSocketClient(socketPath: socketPath)
        if let recorder {
            client.onSendForTesting = { message in
                recorder.append(message)
            }
        }
        return PulseStore(socketPath: socketPath, client: client, userDefaults: defaults)
    }

    private func decodeJSON<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    private func encodeClientToObject(_ message: IpcClientMessage) throws -> [String: Any] {
        let data = try JSONEncoder().encode(message)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testNewEnumsAndTolerantDecoding() throws {
        XCTAssertEqual(try decodeJSON(ProcessProbeVerdict.self, "\"multi_core_active\""), .multiCoreActive)
        XCTAssertEqual(try decodeJSON(ProcessProbeVerdict.self, "\"single_core_high_cpu\""), .singleCoreHighCpu)
        XCTAssertEqual(try decodeJSON(ProcessProbeVerdict.self, "\"future_verdict\""), .unknown)

        XCTAssertEqual(try decodeJSON(CommandLivenessSeverity.self, "\"healthy\""), .healthy)
        XCTAssertEqual(try decodeJSON(CommandLivenessSeverity.self, "\"baseline_slow_info\""), .baselineSlowInfo)
        XCTAssertEqual(try decodeJSON(CommandLivenessSeverity.self, "\"suspect_amber\""), .suspectAmber)
        XCTAssertEqual(try decodeJSON(CommandLivenessSeverity.self, "\"hard_stuck_red\""), .hardStuckRed)
        XCTAssertEqual(try decodeJSON(CommandLivenessSeverity.self, "\"unexpected\""), .unknown)

        XCTAssertEqual(try decodeJSON(CommandStallSensitivity.self, "\"strict_deadlock_only\""), .strictDeadlockOnly)
        XCTAssertEqual(try decodeJSON(CommandStallSensitivity.self, "\"balanced\""), .balanced)
        XCTAssertEqual(try decodeJSON(CommandStallSensitivity.self, "\"off\""), .off)
        XCTAssertEqual(try decodeJSON(CommandStallSensitivity.self, "\"unknown_mode\""), .strictDeadlockOnly)
        XCTAssertEqual(CommandStallSensitivity.strictDeadlockOnly.title, "仅确定性卡死")
        XCTAssertEqual(CommandStallSensitivity.balanced.title, "标准")
        XCTAssertEqual(CommandStallSensitivity.off.title, "关闭")

        XCTAssertEqual(try decodeJSON(CommandSloSuppressMode.self, "\"once\""), .once)
        XCTAssertEqual(try decodeJSON(CommandSloSuppressMode.self, "\"snooze_24h\""), .snooze24h)
        XCTAssertEqual(try decodeJSON(CommandSloSuppressMode.self, "\"whitelist_project\""), .whitelistProject)
        XCTAssertEqual(try decodeJSON(CommandSloSuppressMode.self, "\"clear\""), .clear)

        let config = try decodeJSON(
            CommandSloConfigSnapshot.self,
            """
            {
              "sensitivity": "balanced",
              "overrides": [
                {
                  "key": "proj::cargo test",
                  "projectKey": "/tmp/proj",
                  "commandKey": "cargo test",
                  "mode": "whitelist_project",
                  "createdAt": 1700000000000,
                  "untilTs": null
                }
              ]
            }
            """
        )
        XCTAssertEqual(config.sensitivity, .balanced)
        XCTAssertEqual(config.overrides.count, 1)
        XCTAssertEqual(config.overrides[0].id, "proj::cargo test")
        XCTAssertNil(config.overrides[0].untilTs)

        let emptyConfig = try decodeJSON(CommandSloConfigSnapshot.self, "{}")
        XCTAssertEqual(emptyConfig.sensitivity, .strictDeadlockOnly)
        XCTAssertTrue(emptyConfig.overrides.isEmpty)
    }

    func testGuardrailAndDiagnosisOptionalFieldsBackwardCompatibility() throws {
        let legacyGuardrail = try decodeJSON(
            GuardrailAlert.self,
            """
            {
              "code": "stalled",
              "severity": "amber",
              "proactiveBanner": false,
              "reason": "运行 swift test 已跑 2m",
              "steeringPrompt": "等待结束"
            }
            """
        )
        XCTAssertNil(legacyGuardrail.commandKey)
        XCTAssertNil(legacyGuardrail.sessionId)
        XCTAssertNil(legacyGuardrail.pid)

        let fullGuardrail = try decodeJSON(
            GuardrailAlert.self,
            """
            {
              "code": "stalled",
              "severity": "amber",
              "proactiveBanner": false,
              "reason": "单核持续高占用",
              "steeringPrompt": "确认是否正常",
              "actionHint": "单线程计算中",
              "commandKey": "swift test",
              "sessionId": "sess-42",
              "pid": 9876
            }
            """
        )
        XCTAssertEqual(fullGuardrail.commandKey, "swift test")
        XCTAssertEqual(fullGuardrail.sessionId, "sess-42")
        XCTAssertEqual(fullGuardrail.pid, 9876)

        let diag = try decodeJSON(
            StalledCommandDiagnosis.self,
            """
            {
              "commandKey": "cargo build",
              "tier": "t3_build_test",
              "elapsedMs": 180000,
              "effectiveTimeoutMs": 600000,
              "antiPatterns": [],
              "probeVerdict": "multi_core_active",
              "diagnosisHeadline": "多核编译正常推进",
              "steeringPrompt": "继续等待",
              "actionability": "wait_for_timeout",
              "actionHint": "多核活跃中",
              "severity": "baseline_slow_info",
              "pid": 4321,
              "projectScopedBaseline": true
            }
            """
        )
        XCTAssertEqual(diag.probeVerdict, .multiCoreActive)
        XCTAssertEqual(diag.actionability, "wait_for_timeout")
        XCTAssertEqual(diag.actionHint, "多核活跃中")
        XCTAssertEqual(diag.severity, .baselineSlowInfo)
        XCTAssertEqual(diag.pid, 4321)
        XCTAssertEqual(diag.projectScopedBaseline, true)
    }

    func testSnapshotAndCommandSloIpcMessages() throws {
        let legacySnapshot = try decodeJSON(
            IpcServerMessage.self,
            """
            {"type":"snapshot","sessions":[],"ts":100}
            """
        )
        guard case let .snapshot(_, _, _, _, _, _, _, _, _, _, _, _, _, legacyConfig, legacyTs) = legacySnapshot else {
            return XCTFail("Expected snapshot")
        }
        XCTAssertNil(legacyConfig)
        XCTAssertEqual(legacyTs, 100)

        let fullSnapshot = try decodeJSON(
            IpcServerMessage.self,
            """
            {
              "type": "snapshot",
              "sessions": [],
              "commandSloConfig": {
                "sensitivity": "off",
                "overrides": [
                  {
                    "key": "k1",
                    "projectKey": "/repo",
                    "commandKey": "pytest",
                    "mode": "snooze_24h",
                    "createdAt": 1,
                    "untilTs": 2
                  }
                ]
              },
              "ts": 200
            }
            """
        )
        guard case let .snapshot(_, _, _, _, _, _, _, _, _, _, _, _, _, config, fullTs) = fullSnapshot else {
            return XCTFail("Expected snapshot")
        }
        XCTAssertEqual(fullTs, 200)
        XCTAssertEqual(config?.sensitivity, .off)
        XCTAssertEqual(config?.overrides.count, 1)

        let cfgMsg = try decodeJSON(
            IpcServerMessage.self,
            """
            {
              "type": "command_slo_config_snapshot",
              "requestId": "req-1",
              "ok": true,
              "config": { "sensitivity": "balanced", "overrides": [] },
              "ts": 300
            }
            """
        )
        guard case let .commandSloConfigSnapshot(reqId, ok, cfg, err, ts) = cfgMsg else {
            return XCTFail("Expected commandSloConfigSnapshot")
        }
        XCTAssertEqual(reqId, "req-1")
        XCTAssertTrue(ok)
        XCTAssertEqual(cfg.sensitivity, .balanced)
        XCTAssertNil(err)
        XCTAssertEqual(ts, 300)

        let suppressObj = try encodeClientToObject(
            .commandSloSuppress(
                requestId: "r-sup",
                sessionId: "s1",
                commandKey: "npm test",
                projectCwd: "/repo",
                mode: .snooze24h,
                durationMs: 86_400_000
            )
        )
        XCTAssertEqual(suppressObj["type"] as? String, "command_slo_suppress")
        XCTAssertEqual(suppressObj["requestId"] as? String, "r-sup")
        XCTAssertEqual(suppressObj["sessionId"] as? String, "s1")
        XCTAssertEqual(suppressObj["commandKey"] as? String, "npm test")
        XCTAssertEqual(suppressObj["projectCwd"] as? String, "/repo")
        XCTAssertEqual(suppressObj["mode"] as? String, "snooze_24h")
        XCTAssertEqual(suppressObj["durationMs"] as? Double, 86_400_000)

        let getObj = try encodeClientToObject(.commandSloConfigGet(requestId: "r-get"))
        XCTAssertEqual(getObj["type"] as? String, "command_slo_config_get")
        XCTAssertEqual(getObj["requestId"] as? String, "r-get")

        let setObj = try encodeClientToObject(.commandSloSetSensitivity(requestId: "r-set", sensitivity: .balanced))
        XCTAssertEqual(setObj["type"] as? String, "command_slo_set_sensitivity")
        XCTAssertEqual(setObj["sensitivity"] as? String, "balanced")

        let rmObj = try encodeClientToObject(.commandSloRemoveOverride(requestId: "r-rm", key: "k1", clearAll: nil))
        XCTAssertEqual(rmObj["type"] as? String, "command_slo_remove_override")
        XCTAssertEqual(rmObj["key"] as? String, "k1")
        XCTAssertNil(rmObj["clearAll"])
    }

    @MainActor
    func testPulseStoreOptimisticSuppressSensitivityOverridesAndPrune() throws {
        let recorder = IpcRecorder()
        let store = makeIsolatedStore(recorder: recorder)

        let waveWithAlert = try decodeJSON(
            WorkWave.self,
            """
            {
              "id": "w-1",
              "mode": "single_turn",
              "primarySessionId": "s-1",
              "isRunning": true,
              "health": "watch",
              "activeGuardrail": {
                "code": "stalled",
                "severity": "amber",
                "proactiveBanner": false,
                "reason": "单核持续高占用",
                "steeringPrompt": "等待结束",
                "commandKey": "swift test",
                "sessionId": "s-1"
              }
            }
            """
        )
        let workspace = WorkspaceSummary(
            id: "ws-demo",
            projectName: "demo",
            cwd: "/tmp/demo",
            primarySessionId: "s-1",
            waves: [waveWithAlert]
        )

        store.handle(.commandSloConfigSnapshot(
            requestId: "init",
            ok: true,
            config: CommandSloConfigSnapshot(
                sensitivity: .balanced,
                overrides: [
                    CommandSloOverrideEntry(key: "o1", projectKey: "/tmp/demo", commandKey: "cmd1", mode: "snooze_24h"),
                    CommandSloOverrideEntry(key: "o2", projectKey: "/tmp/demo", commandKey: "cmd2", mode: "whitelist_project"),
                ]
            ),
            error: nil,
            ts: 1
        ))
        XCTAssertEqual(store.commandSloSensitivity, .balanced)
        XCTAssertEqual(store.commandSloOverrides.count, 2)

        store.applySnapshot(sessions: [], workspaces: [workspace])
        store.suppressCommandSloAlert(
            sessionId: "s-1",
            commandKey: "swift test",
            projectCwd: "/tmp/demo",
            mode: .snooze24h
        )
        XCTAssertTrue(store.isCommandAlertLocallyDismissed(sessionId: "s-1", commandKey: "swift test"))
        XCTAssertEqual(store.toastMessage, "已忽略，24 小时内不再提醒 ✓")

        // Still present in snapshot -> remains optimistically hidden
        store.applySnapshot(sessions: [], workspaces: [workspace])
        XCTAssertTrue(store.isCommandAlertLocallyDismissed(sessionId: "s-1", commandKey: "swift test"))

        // Alert disappears -> pruned automatically
        store.applySnapshot(sessions: [], workspaces: [])
        XCTAssertFalse(store.isCommandAlertLocallyDismissed(sessionId: "s-1", commandKey: "swift test"))

        store.setCommandStallSensitivity(.off)
        XCTAssertEqual(store.commandSloSensitivity, .off)

        store.removeCommandSloOverride(key: "o1")
        XCTAssertEqual(store.commandSloOverrides.map(\.key), ["o2"])

        store.removeCommandSloOverride(clearAll: true)
        XCTAssertTrue(store.commandSloOverrides.isEmpty)

        store.refreshCommandSloConfig()

        let sent = recorder.snapshot()
        XCTAssertEqual(sent.count, 5)
    }

    func testAmberStalledGuardrailAndSoftSlowDoNotProduceFailedPeekTone() throws {
        let amberWave = try decodeJSON(
            WorkWave.self,
            """
            {
              "id": "w-amber",
              "mode": "single_turn",
              "isRunning": true,
              "health": "watch",
              "activeGuardrail": {
                "code": "stalled",
                "severity": "amber",
                "proactiveBanner": false,
                "reason": "单核持续高占用",
                "steeringPrompt": "确认是否正常"
              },
              "workers": [
                {
                  "sessionId": "s-soft",
                  "agentType": "claude",
                  "roleTitle": "主任务",
                  "promptSnippet": "run",
                  "liveState": "stalled",
                  "isRunning": true,
                  "stalledActionability": "wait_for_timeout"
                }
              ]
            }
            """
        )
        XCTAssertEqual(PulseStore.resolvedCompletionPeekTone(for: amberWave), .warn)
    }

    func testResolveStalledAlertPresentationVariants() throws {
        let cliWave = try decodeJSON(
            WorkWave.self,
            """
            {"id":"w-cli","mode":"single_turn","isRunning":true,"health":"watch","agentTypes":["claude-code"]}
            """
        )
        let ideWave = try decodeJSON(
            WorkWave.self,
            """
            {"id":"w-ide","mode":"single_turn","isRunning":true,"health":"alert","agentTypes":["antigravity"]}
            """
        )

        let amberSingleCore = GuardrailAlert(
            code: "stalled",
            severity: "amber",
            proactiveBanner: false,
            reason: "单核高占用已持续 3m",
            steeringPrompt: "确认是否正常"
        )
        let singleCoreRes = WaveCard.resolveStalledAlertPresentation(
            guardrail: amberSingleCore,
            wave: cliWave,
            reason: amberSingleCore.reason
        )
        XCTAssertEqual(singleCoreRes.badge, "单核高占用")
        XCTAssertEqual(singleCoreRes.location, "单线程满载 · 若属正常重计算可点「正常，别提醒」")

        let amberSlow = GuardrailAlert(
            code: "stalled",
            severity: "amber",
            proactiveBanner: false,
            reason: "等待模型输出",
            steeringPrompt: "继续等待"
        )
        let slowRes = WaveCard.resolveStalledAlertPresentation(
            guardrail: amberSlow,
            wave: cliWave,
            reason: amberSlow.reason
        )
        XCTAssertEqual(slowRes.badge, "进展偏慢")
        XCTAssertEqual(slowRes.location, "暂无需介入")

        let redSuspended = GuardrailAlert(
            code: "stalled",
            severity: "red",
            proactiveBanner: true,
            reason: "进程被 SIGSTOP 暂停",
            steeringPrompt: "恢复或终止进程"
        )
        let suspendedRes = WaveCard.resolveStalledAlertPresentation(
            guardrail: redSuspended,
            wave: cliWave,
            reason: redSuspended.reason
        )
        XCTAssertEqual(suspendedRes.badge, "命令已挂起")

        let redCpuSpin = GuardrailAlert(
            code: "stalled",
            severity: "red",
            proactiveBanner: true,
            reason: "单核满载疑似死循环",
            steeringPrompt: "检查循环条件"
        )
        let spinRes = WaveCard.resolveStalledAlertPresentation(
            guardrail: redCpuSpin,
            wave: ideWave,
            reason: redCpuSpin.reason
        )
        XCTAssertEqual(spinRes.badge, "命令卡住")
        XCTAssertFalse((spinRes.location ?? "").contains("疑似阻塞"))

        // 零 CPU 停滞不得被 "CPU" 字样误判为 CPU 空转，且可现场纠偏的无头波次不得透出协作平台兜底文案
        let liveSteerableHeadlessWave = try decodeJSON(
            WorkWave.self,
            """
            {
              "id": "w-headless-live",
              "mode": "single_turn",
              "isRunning": true,
              "health": "alert",
              "agentTypes": ["pi"],
              "executionSurface": "headless_orchestrated",
              "steeringCapabilities": { "canSoftInject": true, "canHardBrake": true }
            }
            """
        )
        let zeroCpuHeadlessGuardrail = GuardrailAlert(
            code: "stalled",
            severity: "red",
            proactiveBanner: true,
            reason: "python3 flow_read.py 已运行 4m 25s · 进程长时间零 CPU 且无输出推进",
            steeringPrompt: "请检查阻塞原因",
            actionHint: "无头任务疑似卡死 · 请在协作平台发评论返工或中止重跑"
        )
        let zeroCpuHeadlessRes = WaveCard.resolveStalledAlertPresentation(
            guardrail: zeroCpuHeadlessGuardrail,
            wave: liveSteerableHeadlessWave,
            reason: zeroCpuHeadlessGuardrail.reason
        )
        XCTAssertEqual(zeroCpuHeadlessRes.badge, "命令卡住")
        XCTAssertEqual(
            zeroCpuHeadlessRes.location,
            "疑似死锁或外部无响应 · 可直接在底部插话纠偏或点「暂停」"
        )

        let ttyWaitZeroCpuRes = WaveCard.resolveStalledAlertPresentation(
            guardrail: GuardrailAlert(
                code: "stalled",
                severity: "red",
                proactiveBanner: true,
                reason: "git commit 已运行 3m 10s · 阻塞在终端输入或交互确认 (CPU 0%)",
                steeringPrompt: "改为非交互参数"
            ),
            wave: cliWave,
            reason: "git commit 已运行 3m 10s · 阻塞在终端输入或交互确认 (CPU 0%)"
        )
        XCTAssertEqual(ttyWaitZeroCpuRes.badge, "命令卡住")
        XCTAssertFalse((ttyWaitZeroCpuRes.location ?? "").contains("满载"))

        // 即便无头波次确实发生单核高占用，若支持底部现场插话也应优先展示现场纠偏文案
        let headlessSpinRes = WaveCard.resolveStalledAlertPresentation(
            guardrail: GuardrailAlert(
                code: "stalled",
                severity: "red",
                proactiveBanner: true,
                reason: "node build.mjs 已运行 5m 10s · CPU 99% 单核持续高占用，暂无新输出推进",
                steeringPrompt: "检查死循环",
                actionHint: "无头任务疑似卡死 · 请在协作平台发评论返工或中止重跑"
            ),
            wave: liveSteerableHeadlessWave,
            reason: "node build.mjs 已运行 5m 10s · CPU 99% 单核持续高占用，暂无新输出推进"
        )
        XCTAssertEqual(headlessSpinRes.badge, "命令卡住")
        XCTAssertEqual(
            headlessSpinRes.location,
            "单核持续满载 · 可直接在底部插话纠偏或点「暂停」"
        )
    }
}
