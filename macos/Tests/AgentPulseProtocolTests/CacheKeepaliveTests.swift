import Foundation
import XCTest

@testable import AgentPulseNotch

final class CacheKeepaliveTests: XCTestCase {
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
    private func makeIsolatedStore(
        recorder: IpcRecorder? = nil
    ) -> (store: PulseStore, defaults: UserDefaults, suiteName: String) {
        let suiteName = "CacheKeepaliveTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let socketPath = "/tmp/vigil-cache-keepalive-\(UUID().uuidString).sock"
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

    private func makeWave(
        isRunning: Bool = false,
        isHeadlessOrchestrated: Bool = false,
        sessionHygiene: SessionHygieneReport?
    ) -> WorkWave {
        WorkWave(
            id: "wave-cache",
            mode: .singleTurn,
            title: "缓存保活测试任务",
            summary: "已完成",
            decisionNote: nil,
            userPrompt: "测试缓存保活单槽位逻辑",
            agentTypes: ["pi"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: isRunning ? nil : 1_759_260_020_000,
            isRunning: isRunning,
            runningWorkerCount: isRunning ? 1 : 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .verifiedPass,
            actionCount: 4,
            mutationCount: 1,
            verifyPassCount: 1,
            verifyFailCount: 0,
            touchedFiles: [],
            inspectedFiles: [],
            primarySessionId: "sess-cache-1",
            primaryTurnId: "turn-1",
            turnNumber: 12,
            dominantPhase: .verifying,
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
            externalTask: nil,
            hasAiNarrative: false,
            liveTelemetry: nil,
            sessionHygiene: sessionHygiene,
            executionSurface: isHeadlessOrchestrated ? .headlessOrchestrated : nil
        )
    }

    private func encodeJSONObject(_ message: IpcClientMessage) throws -> [String: Any] {
        let data = try JSONEncoder().encode(message)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    // MARK: - Protocol Decoding & Tolerant Fallbacks

    func testSessionHygieneReportDecodesFullCacheWarmthProjection() throws {
        let json = """
        {
          "sessionId": "sess-1",
          "level": "healthy",
          "headline": "正常",
          "summary": "正常",
          "reasons": [],
          "compactionCount": 0,
          "sessionAgeHours": 0.4,
          "turnCount": 14,
          "cacheWarmth": {
            "state": "cooling",
            "cacheSupported": true,
            "ttlMs": 300000,
            "ttlSource": "provider_default",
            "lastWarmTs": 1759260000000,
            "expiresAt": 1759260300000,
            "remainingMs": 45000,
            "estimatedReadRatio": 0.1,
            "capability": "native_silent",
            "keepaliveStatus": "armed",
            "keepalivePingCount": 1,
            "keepaliveMaxPings": 3,
            "keepaliveTokensSpent": 24,
            "nextPingAt": 1759260270000,
            "guardReason": null
          }
        }
        """
        let decoded = try JSONDecoder().decode(SessionHygieneReport.self, from: Data(json.utf8))
        let warmth = try XCTUnwrap(decoded.cacheWarmth)
        XCTAssertEqual(warmth.state, .cooling)
        XCTAssertTrue(warmth.cacheSupported)
        XCTAssertEqual(warmth.ttlMs, 300_000)
        XCTAssertEqual(warmth.ttlSource, "provider_default")
        XCTAssertEqual(warmth.remainingMs, 45_000)
        XCTAssertEqual(warmth.estimatedReadRatio, 0.1)
        XCTAssertEqual(warmth.capability, .nativeSilent)
        XCTAssertEqual(warmth.keepaliveStatus, .armed)
        XCTAssertEqual(warmth.keepalivePingCount, 1)
        XCTAssertEqual(warmth.keepaliveMaxPings, 3)
        XCTAssertEqual(warmth.keepaliveTokensSpent, 24)
        XCTAssertNil(warmth.guardReason)
    }

    func testSessionHygieneReportDecodesLegacyPayloadWithoutCacheWarmthAndUnknownEnums() throws {
        let legacyJSON = """
        {
          "sessionId": "sess-legacy",
          "level": "healthy",
          "headline": "正常",
          "summary": "正常",
          "reasons": [],
          "compactionCount": 0,
          "sessionAgeHours": 0.1,
          "turnCount": 3
        }
        """
        let legacy = try JSONDecoder().decode(SessionHygieneReport.self, from: Data(legacyJSON.utf8))
        XCTAssertNil(legacy.cacheWarmth)

        let unknownEnumJSON = """
        {
          "state": "superheated_future_state",
          "capability": "future_warp",
          "keepaliveStatus": "future_mode",
          "keepalivePingCount": 2,
          "keepaliveMaxPings": 4
        }
        """
        let warmth = try JSONDecoder().decode(CacheWarmthProjection.self, from: Data(unknownEnumJSON.utf8))
        XCTAssertEqual(warmth.state, .exempt)
        XCTAssertEqual(warmth.capability, .alertOnly)
        XCTAssertEqual(warmth.keepaliveStatus, .off)
        XCTAssertEqual(warmth.keepalivePingCount, 2)
        XCTAssertEqual(warmth.keepaliveMaxPings, 4)
    }

    // MARK: - IPC Encoding

    func testIpcClientMessageEncodesKeepaliveConfigAndNewMessages() throws {
        let configPayload = try encodeJSONObject(
            .runtimeGuardrailConfig(
                enabled: true,
                cacheKeepaliveEnabled: true,
                cacheKeepaliveMaxPings: 4,
                cacheKeepalivePauseOnBattery: false,
                cacheKeepaliveMinContextTokens: 32_000
            )
        )
        XCTAssertEqual(configPayload["type"] as? String, "runtime_guardrail_config")
        XCTAssertEqual(configPayload["cacheKeepaliveEnabled"] as? Bool, true)
        XCTAssertEqual(configPayload["cacheKeepaliveMaxPings"] as? Int, 4)
        XCTAssertEqual(configPayload["cacheKeepalivePauseOnBattery"] as? Bool, false)
        XCTAssertEqual(configPayload["cacheKeepaliveMinContextTokens"] as? Int, 32_000)

        let omittedConfigPayload = try encodeJSONObject(.runtimeGuardrailConfig(enabled: true))
        XCTAssertNil(omittedConfigPayload["cacheKeepaliveEnabled"])
        XCTAssertNil(omittedConfigPayload["cacheKeepaliveMaxPings"])
        XCTAssertNil(omittedConfigPayload["cacheKeepalivePauseOnBattery"])
        XCTAssertNil(omittedConfigPayload["cacheKeepaliveMinContextTokens"])

        let presencePayload = try encodeJSONObject(
            .hostPresenceUpdate(
                isSleeping: true,
                isScreenLocked: false,
                isLowPowerMode: true,
                isOnBattery: true
            )
        )
        XCTAssertEqual(presencePayload["type"] as? String, "host_presence_update")
        XCTAssertEqual(presencePayload["isSleeping"] as? Bool, true)
        XCTAssertEqual(presencePayload["isScreenLocked"] as? Bool, false)
        XCTAssertEqual(presencePayload["isLowPowerMode"] as? Bool, true)
        XCTAssertEqual(presencePayload["isOnBattery"] as? Bool, true)

        let togglePayload = try encodeJSONObject(
            .cacheKeepaliveSessionToggle(sessionId: "sess-abc", paused: true)
        )
        XCTAssertEqual(togglePayload["type"] as? String, "cache_keepalive_session_toggle")
        XCTAssertEqual(togglePayload["sessionId"] as? String, "sess-abc")
        XCTAssertEqual(togglePayload["paused"] as? Bool, true)
    }

    // MARK: - PulseStore Preferences, Clamping & IPC Sync

    @MainActor
    func testPulseStoreDefaultsPersistenceClampingAndSync() throws {
        let recorder = IpcRecorder()
        let (store, defaults, suiteName) = makeIsolatedStore(recorder: recorder)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        XCTAssertTrue(store.cacheKeepaliveEnabled, "默认必须开启（default-ON）")
        XCTAssertEqual(store.cacheKeepaliveMaxPings, 3)
        XCTAssertTrue(store.cacheKeepalivePauseOnBattery)

        store.handleConnectionStatusChanged(true)
        store.setCacheKeepaliveEnabled(false)
        XCTAssertFalse(store.cacheKeepaliveEnabled)
        XCTAssertFalse(defaults.bool(forKey: VigilPreferenceKeys.cacheKeepaliveEnabled))
        store.setCacheKeepaliveEnabled(true)
        store.setCacheKeepaliveMaxPings(9) // clamp -> 4
        XCTAssertEqual(store.cacheKeepaliveMaxPings, 4)
        store.setCacheKeepaliveMaxPings(1) // clamp -> 2
        XCTAssertEqual(store.cacheKeepaliveMaxPings, 2)
        store.setCacheKeepalivePauseOnBattery(false)

        XCTAssertTrue(defaults.bool(forKey: VigilPreferenceKeys.cacheKeepaliveEnabled))
        XCTAssertEqual(defaults.integer(forKey: VigilPreferenceKeys.cacheKeepaliveMaxPings), 2)
        XCTAssertFalse(defaults.bool(forKey: VigilPreferenceKeys.cacheKeepalivePauseOnBattery))

        let configMessages = try recorder.snapshot().compactMap { msg -> [String: Any]? in
            let obj = try encodeJSONObject(msg)
            return obj["type"] as? String == "runtime_guardrail_config" ? obj : nil
        }
        let lastConfig = try XCTUnwrap(configMessages.last)
        XCTAssertEqual(lastConfig["cacheKeepaliveEnabled"] as? Bool, true)
        XCTAssertEqual(lastConfig["cacheKeepaliveMaxPings"] as? Int, 2)
        XCTAssertEqual(lastConfig["cacheKeepalivePauseOnBattery"] as? Bool, false)

        // Session pause/resume toggle
        store.toggleCacheKeepalivePause(sessionId: "sess-42")
        XCTAssertTrue(store.pausedKeepaliveSessionIds.contains("sess-42"))
        store.toggleCacheKeepalivePause(sessionId: "sess-42")
        XCTAssertFalse(store.pausedKeepaliveSessionIds.contains("sess-42"))

        let toggles = try recorder.snapshot().compactMap { msg -> [String: Any]? in
            let obj = try encodeJSONObject(msg)
            return obj["type"] as? String == "cache_keepalive_session_toggle" ? obj : nil
        }
        XCTAssertEqual(toggles.count, 2)
        XCTAssertEqual(toggles[0]["paused"] as? Bool, true)
        XCTAssertEqual(toggles[1]["paused"] as? Bool, false)

        // Host presence push + dedup
        let beforePresenceCount = recorder.snapshot().filter {
            (try? encodeJSONObject($0)["type"] as? String) == "host_presence_update"
        }.count
        store.updateHostPresence(isSleeping: false, isScreenLocked: true, isLowPowerMode: false, isOnBattery: true)
        store.updateHostPresence(isSleeping: false, isScreenLocked: true, isLowPowerMode: false, isOnBattery: true)
        let presenceMessages = try recorder.snapshot().compactMap { msg -> [String: Any]? in
            let obj = try encodeJSONObject(msg)
            return obj["type"] as? String == "host_presence_update" ? obj : nil
        }
        XCTAssertEqual(presenceMessages.count, beforePresenceCount + 1)
        let latestPresence = try XCTUnwrap(presenceMessages.last)
        XCTAssertEqual(latestPresence["isScreenLocked"] as? Bool, true)
        XCTAssertEqual(latestPresence["isOnBattery"] as? Bool, true)
    }

    @MainActor
    func testHostPresenceMonitorDebouncesAndFlushesSleepImmediately() async {
        var emitted: [(HostPresenceState, Bool)] = []
        var onBattery = false
        var lowPower = false
        let monitor = HostPresenceMonitor(
            debounceNanoseconds: 60_000_000,
            batteryStateProvider: { onBattery },
            lowPowerModeProvider: { lowPower }
        )
        monitor.onChange = { state, immediate in
            emitted.append((state, immediate))
        }

        monitor.update(isScreenLocked: true, immediate: false)
        onBattery = true
        lowPower = true
        monitor.refreshPowerState()
        XCTAssertTrue(emitted.isEmpty, "非睡眠变化应防抖合并")

        try? await Task.sleep(nanoseconds: 120_000_000)
        XCTAssertEqual(emitted.count, 1)
        XCTAssertEqual(
            emitted.first?.0,
            HostPresenceState(isSleeping: false, isScreenLocked: true, isLowPowerMode: true, isOnBattery: true)
        )

        monitor.update(isSleeping: true, immediate: true)
        XCTAssertEqual(emitted.count, 2, "进入睡眠前必须立即上报")
        XCTAssertTrue(emitted.last?.0.isSleeping ?? false)
        XCTAssertEqual(emitted.last?.1, true)
        monitor.stop()
    }

    // MARK: - WaveCardView Single-Slot Callout Matrix

    func testSettledCacheWarmthCalloutArmedPingingPausedAndAlertOnlyBranches() {
        // 1. Armed with pingCount == 0 -> "准备续温 · 45秒" + "暂停"
        let armedZero = makeWave(
            sessionHygiene: SessionHygieneReport(
                sessionId: "sess-1",
                level: "healthy",
                headline: "正常",
                summary: "正常",
                cacheWarmth: CacheWarmthProjection(
                    state: .cooling,
                    cacheSupported: true,
                    ttlMs: 300_000,
                    remainingMs: 45_000,
                    capability: .nativeSilent,
                    keepaliveStatus: .armed,
                    keepalivePingCount: 0,
                    keepaliveMaxPings: 3
                )
            )
        )
        let armedZeroModel = WaveCard.settledCacheWarmthCalloutModel(
            wave: armedZero,
            isFocusCard: true,
            coldCacheAlertEnabled: false,
            cacheKeepaliveEnabled: true,
            isSnoozed: false
        )
        XCTAssertEqual(armedZeroModel?.label, "准备续温 · 45秒")
        XCTAssertEqual(armedZeroModel?.actionTitle, "暂停")
        XCTAssertEqual(armedZeroModel?.dotTone, .sky)

        // 2. Pinging with pingCount == 2 -> "缓存保活中 · 2/3 次" + "暂停"
        let pinging = makeWave(
            sessionHygiene: SessionHygieneReport(
                sessionId: "sess-1",
                level: "healthy",
                headline: "正常",
                summary: "正常",
                cacheWarmth: CacheWarmthProjection(
                    state: .hot,
                    cacheSupported: true,
                    ttlMs: 300_000,
                    remainingMs: 80_000,
                    capability: .nativeSilent,
                    keepaliveStatus: .pinging,
                    keepalivePingCount: 2,
                    keepaliveMaxPings: 3
                )
            )
        )
        let pingingModel = WaveCard.settledCacheWarmthCalloutModel(
            wave: pinging,
            isFocusCard: true,
            coldCacheAlertEnabled: false,
            cacheKeepaliveEnabled: true,
            isSnoozed: false
        )
        XCTAssertEqual(pingingModel?.label, "缓存保活中 · 2/3 次")
        XCTAssertEqual(pingingModel?.actionTitle, "暂停")

        // 3. Hot + armed outside 90s window -> hidden
        let hotFar = makeWave(
            sessionHygiene: SessionHygieneReport(
                sessionId: "sess-1",
                level: "healthy",
                headline: "正常",
                summary: "正常",
                cacheWarmth: CacheWarmthProjection(
                    state: .hot,
                    cacheSupported: true,
                    ttlMs: 300_000,
                    remainingMs: 180_000,
                    capability: .nativeSilent,
                    keepaliveStatus: .armed,
                    keepalivePingCount: 1,
                    keepaliveMaxPings: 3
                )
            )
        )
        XCTAssertNil(
            WaveCard.settledCacheWarmthCalloutModel(
                wave: hotFar,
                isFocusCard: true,
                coldCacheAlertEnabled: true,
                cacheKeepaliveEnabled: true,
                isSnoozed: false
            )
        )

        // 4. Paused by user -> "已暂停保活 · 1分 后变冷" + "恢复"
        let paused = makeWave(
            sessionHygiene: SessionHygieneReport(
                sessionId: "sess-1",
                level: "healthy",
                headline: "正常",
                summary: "正常",
                cacheWarmth: CacheWarmthProjection(
                    state: .cooling,
                    cacheSupported: true,
                    ttlMs: 300_000,
                    remainingMs: 60_000,
                    capability: .nativeSilent,
                    keepaliveStatus: .pausedGuard,
                    keepalivePingCount: 1,
                    keepaliveMaxPings: 3,
                    guardReason: "session_paused"
                )
            )
        )
        let pausedModel = WaveCard.settledCacheWarmthCalloutModel(
            wave: paused,
            isFocusCard: true,
            coldCacheAlertEnabled: false,
            cacheKeepaliveEnabled: true,
            isSnoozed: false
        )
        XCTAssertEqual(pausedModel?.label, "已暂停保活 · 1分 后变冷")
        XCTAssertEqual(pausedModel?.actionTitle, "恢复")
        XCTAssertEqual(pausedModel?.dotTone, .muted)

        // 5. Alert-only client: hidden when coldCacheAlertEnabled == false, muted tag when keepalive ON
        let alertOnly = makeWave(
            sessionHygiene: SessionHygieneReport(
                sessionId: "sess-1",
                level: "healthy",
                headline: "正常",
                summary: "正常",
                cacheWarmth: CacheWarmthProjection(
                    state: .cooling,
                    cacheSupported: true,
                    ttlMs: 300_000,
                    remainingMs: 90_000,
                    capability: .alertOnly,
                    keepaliveStatus: .alertOnly,
                    keepalivePingCount: 0,
                    keepaliveMaxPings: 3
                )
            )
        )
        XCTAssertNil(
            WaveCard.settledCacheWarmthCalloutModel(
                wave: alertOnly,
                isFocusCard: true,
                coldCacheAlertEnabled: false,
                cacheKeepaliveEnabled: true,
                isSnoozed: false
            )
        )
        let alertOnlyModel = WaveCard.settledCacheWarmthCalloutModel(
            wave: alertOnly,
            isFocusCard: true,
            coldCacheAlertEnabled: true,
            cacheKeepaliveEnabled: true,
            isSnoozed: false
        )
        XCTAssertEqual(alertOnlyModel?.label, "缓存约 1分30秒 后变冷")
        XCTAssertEqual(alertOnlyModel?.trailingMutedTag, "当前客户端仅提醒")
        XCTAssertNil(alertOnlyModel?.actionTitle)

        // 5b. Antigravity Sidecar unavailable -> explicit "Sidecar 未就绪" tag
        let sidecarUnavailable = makeWave(
            sessionHygiene: SessionHygieneReport(
                sessionId: "sess-sidecar-down",
                level: "healthy",
                headline: "",
                summary: "",
                cacheWarmth: CacheWarmthProjection(
                    state: .cooling,
                    cacheSupported: true,
                    ttlMs: 1_500_000,
                    ttlSource: "model_profile",
                    remainingMs: 60_000,
                    estimatedReadRatio: 0.1,
                    capability: .alertOnly,
                    keepaliveStatus: .alertOnly,
                    keepalivePingCount: 0,
                    keepaliveMaxPings: 2,
                    guardReason: "sidecar_unavailable"
                )
            )
        )
        let sidecarDownModel = WaveCard.settledCacheWarmthCalloutModel(
            wave: sidecarUnavailable,
            isFocusCard: true,
            coldCacheAlertEnabled: true,
            cacheKeepaliveEnabled: true,
            isSnoozed: false
        )
        XCTAssertEqual(sidecarDownModel?.label, "缓存约 1分 后变冷")
        XCTAssertEqual(sidecarDownModel?.trailingMutedTag, "Sidecar 未就绪")
        XCTAssertNil(sidecarDownModel?.actionTitle)

        // 6. Higher-priority hygiene callout ALWAYS wins (never stack)
        let higherPriority = makeWave(
            sessionHygiene: SessionHygieneReport(
                sessionId: "sess-urgent",
                level: "rollover_recommended",
                headline: "建议换窗",
                summary: "已膨胀",
                reasons: [
                    SessionHygieneReason(
                        code: .contextFillHigh,
                        severity: "rollover_recommended",
                        label: "上下文接近上限",
                        detail: "已达 88%"
                    )
                ],
                cacheWarmth: CacheWarmthProjection(
                    state: .cooling,
                    cacheSupported: true,
                    ttlMs: 300_000,
                    remainingMs: 30_000,
                    capability: .nativeSilent,
                    keepaliveStatus: .armed,
                    keepalivePingCount: 1,
                    keepaliveMaxPings: 3
                )
            )
        )
        XCTAssertTrue(
            WaveCard.shouldShowSettledHygieneCallout(
                wave: higherPriority,
                isFocusCard: true,
                coldCacheAlertEnabled: true,
                isSnoozed: false
            )
        )
        XCTAssertNil(
            WaveCard.settledCacheWarmthCalloutModel(
                wave: higherPriority,
                isFocusCard: true,
                coldCacheAlertEnabled: true,
                cacheKeepaliveEnabled: true,
                isSnoozed: false
            )
        )

        // 7. Running / headless / non-focus / snoozed always return nil
        XCTAssertNil(
            WaveCard.settledCacheWarmthCalloutModel(
                wave: makeWave(isRunning: true, sessionHygiene: armedZero.sessionHygiene),
                isFocusCard: true,
                coldCacheAlertEnabled: true,
                cacheKeepaliveEnabled: true,
                isSnoozed: false
            )
        )
        XCTAssertNil(
            WaveCard.settledCacheWarmthCalloutModel(
                wave: makeWave(isHeadlessOrchestrated: true, sessionHygiene: armedZero.sessionHygiene),
                isFocusCard: true,
                coldCacheAlertEnabled: true,
                cacheKeepaliveEnabled: true,
                isSnoozed: false
            )
        )
        XCTAssertNil(
            WaveCard.settledCacheWarmthCalloutModel(
                wave: armedZero,
                isFocusCard: false,
                coldCacheAlertEnabled: true,
                cacheKeepaliveEnabled: true,
                isSnoozed: false
            )
        )
        XCTAssertNil(
            WaveCard.settledCacheWarmthCalloutModel(
                wave: armedZero,
                isFocusCard: true,
                coldCacheAlertEnabled: true,
                cacheKeepaliveEnabled: true,
                isSnoozed: true
            )
        )
    }

    // MARK: - Reset Defaults

    @MainActor
    func testResetPreferencesResetsCacheKeepaliveEnabledToTrue() {
        let (store, defaults, suiteName) = makeIsolatedStore()
        defer { defaults.removePersistentDomain(forName: suiteName) }

        store.setCacheKeepaliveEnabled(false)
        XCTAssertFalse(store.cacheKeepaliveEnabled)

        store.resetPreferencesToDefaults()
        XCTAssertTrue(store.cacheKeepaliveEnabled)
        XCTAssertTrue(defaults.bool(forKey: VigilPreferenceKeys.cacheKeepaliveEnabled))
    }

    // MARK: - Keepalive Audit Decoding, IPC, Store State & Formatting

    func testCacheKeepaliveAuditSnapshotDecodesFullAndLegacyPayloads() throws {
        let fullJSON = """
        {
          "type": "cache_keepalive_audit_snapshot",
          "ts": 1759260500000,
          "snapshot": {
            "windowDays": 30,
            "generatedAt": 1759260499000,
            "summary": {
              "windowDays": 30,
              "totalRecords": 4,
              "warmedCount": 2,
              "verifiedHitCount": 1,
              "missColdCount": 1,
              "skippedCount": 1,
              "failedCount": 0,
              "totalCacheReadTokens": 180000,
              "estimatedSavedTokens": 120000,
              "lastWarmedAt": 1759260400000,
              "skipReasonCounts": { "host_on_battery": 1 }
            },
            "records": [
              {
                "id": "rec-1",
                "ts": 1759260400000,
                "sessionId": "sess-1",
                "agentType": "pi",
                "projectName": "agentBuild",
                "model": "claude-sonnet-4",
                "provider": "anthropic",
                "capability": "native_silent",
                "outcome": "hit",
                "contextTokens": 128000,
                "cacheReadTokens": 120000,
                "uncachedInputTokens": 24,
                "estimatedReadRatio": 0.1,
                "estimatedSavedTokens": 108000,
                "pingIndex": 1,
                "maxPings": 3,
                "guardReason": null,
                "errorMessage": null
              },
              {
                "id": "rec-2",
                "ts": 1759260300000,
                "sessionId": "sess-2",
                "agentType": "claude",
                "capability": "future_cap",
                "outcome": "mystery_outcome",
                "guardReason": "host_on_battery"
              }
            ]
          }
        }
        """

        let message = try JSONDecoder().decode(IpcServerMessage.self, from: Data(fullJSON.utf8))
        guard case let .cacheKeepaliveAuditSnapshot(snapshot, ts) = message else {
            return XCTFail("Expected cacheKeepaliveAuditSnapshot, got \(message)")
        }
        XCTAssertEqual(ts, 1_759_260_500_000)
        XCTAssertEqual(snapshot.windowDays, 30)
        XCTAssertEqual(snapshot.summary.warmedCount, 2)
        XCTAssertEqual(snapshot.summary.verifiedHitCount, 1)
        XCTAssertEqual(snapshot.summary.missColdCount, 1)
        XCTAssertEqual(snapshot.summary.skippedCount, 1)
        XCTAssertEqual(snapshot.summary.totalCacheReadTokens, 180_000)
        XCTAssertEqual(snapshot.summary.estimatedSavedTokens, 120_000)
        XCTAssertEqual(snapshot.summary.skipReasonCounts, ["host_on_battery": 1])
        XCTAssertEqual(snapshot.records.count, 2)
        XCTAssertEqual(snapshot.records[0].outcome, .hit)
        XCTAssertEqual(snapshot.records[0].capability, .nativeSilent)
        XCTAssertEqual(snapshot.records[0].estimatedSavedTokens, 108_000)
        XCTAssertEqual(snapshot.records[1].outcome, .unknown)
        XCTAssertEqual(snapshot.records[1].capability, .alertOnly)

        // Legacy / minimal summary omitting skipReasonCounts
        let legacyJSON = """
        {
          "windowDays": 7,
          "generatedAt": 100,
          "summary": {
            "windowDays": 7,
            "totalRecords": 0,
            "warmedCount": 0,
            "verifiedHitCount": 0,
            "missColdCount": 0,
            "skippedCount": 0,
            "failedCount": 0,
            "totalCacheReadTokens": 0,
            "estimatedSavedTokens": 0
          },
          "records": []
        }
        """
        let legacy = try JSONDecoder().decode(CacheKeepaliveAuditSnapshot.self, from: Data(legacyJSON.utf8))
        XCTAssertEqual(legacy.windowDays, 7)
        XCTAssertEqual(legacy.summary.skipReasonCounts, [:])
        XCTAssertTrue(legacy.records.isEmpty)
    }

    func testIpcClientMessageEncodesKeepaliveAuditGetAndClear() throws {
        let getPayload = try encodeJSONObject(.cacheKeepaliveAuditGet(windowDays: 30, limit: 50))
        XCTAssertEqual(getPayload["type"] as? String, "cache_keepalive_audit_get")
        XCTAssertEqual(getPayload["windowDays"] as? Int, 30)
        XCTAssertEqual(getPayload["limit"] as? Int, 50)

        let clearPayload = try encodeJSONObject(.cacheKeepaliveAuditClear)
        XCTAssertEqual(clearPayload["type"] as? String, "cache_keepalive_audit_clear")
    }

    @MainActor
    func testPulseStoreCacheKeepaliveAuditRefreshApplyAndClear() throws {
        let recorder = IpcRecorder()
        let (store, defaults, suiteName) = makeIsolatedStore(recorder: recorder)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        XCTAssertNil(store.cacheKeepaliveAudit)
        XCTAssertEqual(store.cacheKeepaliveAuditWindowDays, 14)
        XCTAssertFalse(store.isCacheKeepaliveAuditLoading)

        store.refreshCacheKeepaliveAudit(windowDays: 30, limit: 40)
        XCTAssertEqual(store.cacheKeepaliveAuditWindowDays, 30)
        XCTAssertTrue(store.isCacheKeepaliveAuditLoading)

        let getMessages = try recorder.snapshot().compactMap { msg -> [String: Any]? in
            let obj = try encodeJSONObject(msg)
            return obj["type"] as? String == "cache_keepalive_audit_get" ? obj : nil
        }
        let lastGet = try XCTUnwrap(getMessages.last)
        XCTAssertEqual(lastGet["windowDays"] as? Int, 30)
        XCTAssertEqual(lastGet["limit"] as? Int, 40)

        let snapshot = CacheKeepaliveAuditSnapshot(
            windowDays: 7,
            generatedAt: 1_759_260_500_000,
            summary: CacheKeepaliveAuditSummary(
                windowDays: 7,
                totalRecords: 3,
                warmedCount: 2,
                verifiedHitCount: 1,
                missColdCount: 1,
                skippedCount: 0,
                failedCount: 0,
                totalCacheReadTokens: 150_000,
                estimatedSavedTokens: 120_000,
                lastWarmedAt: 1_759_260_400_000,
                skipReasonCounts: [:]
            ),
            records: [
                CacheKeepaliveAuditRecord(
                    id: "r1",
                    ts: 1_759_260_400_000,
                    sessionId: "s1",
                    agentType: "pi",
                    capability: .nativeSilent,
                    outcome: .hit,
                    estimatedSavedTokens: 120_000
                )
            ]
        )
        store.handle(.cacheKeepaliveAuditSnapshot(snapshot: snapshot, ts: 1_759_260_500_000))
        XCTAssertFalse(store.isCacheKeepaliveAuditLoading)
        XCTAssertEqual(store.cacheKeepaliveAudit, snapshot)
        XCTAssertEqual(store.cacheKeepaliveAuditWindowDays, 7)

        store.clearCacheKeepaliveAudit()
        let clearMessages = try recorder.snapshot().compactMap { msg -> [String: Any]? in
            let obj = try encodeJSONObject(msg)
            return obj["type"] as? String == "cache_keepalive_audit_clear" ? obj : nil
        }
        XCTAssertEqual(clearMessages.count, 1)
    }

    func testCacheKeepaliveAuditSectionFormattingHelpers() {
        XCTAssertEqual(CacheKeepaliveAuditSection.friendlyGuardReason("cost_unprofitable"), "读费率偏高")
        XCTAssertEqual(CacheKeepaliveAuditSection.friendlyGuardReason("host_on_battery"), "电池暂停")
        XCTAssertEqual(CacheKeepaliveAuditSection.friendlyGuardReason("host_sleeping"), "休眠暂停")
        XCTAssertEqual(CacheKeepaliveAuditSection.friendlyGuardReason("host_screen_locked"), "锁屏暂停")
        XCTAssertEqual(CacheKeepaliveAuditSection.friendlyGuardReason("host_low_power"), "低电量暂停")
        XCTAssertEqual(CacheKeepaliveAuditSection.friendlyGuardReason("max_pings_reached"), "达上限")
        XCTAssertEqual(CacheKeepaliveAuditSection.friendlyGuardReason("unsupported_agent"), "仅提醒客户端")
        XCTAssertEqual(CacheKeepaliveAuditSection.friendlyGuardReason("sidecar_unavailable"), "Sidecar 未就绪")
        XCTAssertEqual(CacheKeepaliveAuditOutcome.skipped.label, "跳过")
        let legacySidecarSkip = CacheKeepaliveAuditRecord(
            id: "legacy-sidecar",
            ts: 1_759_260_400_000,
            sessionId: "s-agy",
            agentType: "antigravity",
            capability: .nativeTurn,
            outcome: .skipped,
            guardReason: "unsupported_agent"
        )
        XCTAssertEqual(CacheKeepaliveAuditSection.secondaryNote(for: legacySidecarSkip), "Sidecar 未就绪")
        XCTAssertEqual(CacheKeepaliveAuditSection.friendlyGuardReason("session_paused"), "手动暂停")
        XCTAssertEqual(CacheKeepaliveAuditSection.friendlyGuardReason("long_ttl_exempt"), "长缓存豁免")
        XCTAssertEqual(CacheKeepaliveAuditSection.friendlyGuardReason("already_cold"), "已过期")
        XCTAssertEqual(CacheKeepaliveAuditSection.formatSavedTokens(0), "--")
        XCTAssertEqual(CacheKeepaliveAuditSection.formatSavedTokens(120_000), "120K")

        let emptyLine = CacheKeepaliveAuditSection.summaryLine(
            for: .empty(windowDays: 14),
            fallbackWindowDays: 14
        )
        XCTAssertEqual(emptyLine, "近 14 天暂无缓存保活记录")

        let populated = CacheKeepaliveAuditSnapshot(
            windowDays: 14,
            generatedAt: 1,
            summary: CacheKeepaliveAuditSummary(
                windowDays: 14,
                totalRecords: 5,
                warmedCount: 3,
                verifiedHitCount: 2,
                missColdCount: 1,
                skippedCount: 1,
                failedCount: 0,
                totalCacheReadTokens: 200_000,
                estimatedSavedTokens: 120_000
            ),
            records: []
        )
        let summaryLine = CacheKeepaliveAuditSection.summaryLine(for: populated, fallbackWindowDays: 14)
        XCTAssertEqual(summaryLine, "近 14 天续温 3 次 · 跳过 1 · 冷断 1 · 预计省 120K")
    }

    // MARK: - Antigravity Keepalive Sidecar Status, IPC & Store Transitions

    func testCacheKeepaliveAuditSnapshotDecodesAgySidecarStatusesAndTargetDir() throws {
        let cases: [(String, CacheKeepaliveSidecarStatus)] = [
            ("running", .running),
            ("installed_inactive", .installedInactive),
            ("not_installed", .notInstalled),
            ("not_applicable", .notApplicable),
            ("some_future_status", .unknown),
        ]

        for (raw, expected) in cases {
            let json = """
            {
              "windowDays": 14,
              "generatedAt": 100,
              "summary": {
                "windowDays": 14,
                "totalRecords": 0,
                "warmedCount": 0,
                "verifiedHitCount": 0,
                "missColdCount": 0,
                "skippedCount": 0,
                "failedCount": 0,
                "totalCacheReadTokens": 0,
                "estimatedSavedTokens": 0
              },
              "records": [],
              "agySidecarStatus": "\(raw)",
              "agySidecarTargetDir": "/Users/test/.gemini/antigravity/plugins/vigil-keepalive-sidecar"
            }
            """
            let decoded = try JSONDecoder().decode(CacheKeepaliveAuditSnapshot.self, from: Data(json.utf8))
            XCTAssertEqual(decoded.agySidecarStatus, expected, "Failed for raw value: \(raw)")
            XCTAssertEqual(
                decoded.agySidecarTargetDir,
                "/Users/test/.gemini/antigravity/plugins/vigil-keepalive-sidecar"
            )
        }

        let legacyJSON = """
        {
          "windowDays": 14,
          "generatedAt": 100,
          "summary": {
            "windowDays": 14,
            "totalRecords": 0,
            "warmedCount": 0,
            "verifiedHitCount": 0,
            "missColdCount": 0,
            "skippedCount": 0,
            "failedCount": 0,
            "totalCacheReadTokens": 0,
            "estimatedSavedTokens": 0
          },
          "records": []
        }
        """
        let legacy = try JSONDecoder().decode(CacheKeepaliveAuditSnapshot.self, from: Data(legacyJSON.utf8))
        XCTAssertNil(legacy.agySidecarStatus)
        XCTAssertNil(legacy.agySidecarTargetDir)
    }

    func testIpcClientMessageEncodesCacheKeepaliveSidecarInstall() throws {
        let installPayload = try encodeJSONObject(.cacheKeepaliveSidecarInstall(uninstall: false))
        XCTAssertEqual(installPayload["type"] as? String, "cache_keepalive_sidecar_install")
        XCTAssertEqual(installPayload["uninstall"] as? Bool, false)

        let uninstallPayload = try encodeJSONObject(.cacheKeepaliveSidecarInstall(uninstall: true))
        XCTAssertEqual(uninstallPayload["type"] as? String, "cache_keepalive_sidecar_install")
        XCTAssertEqual(uninstallPayload["uninstall"] as? Bool, true)

        let omittedPayload = try encodeJSONObject(.cacheKeepaliveSidecarInstall())
        XCTAssertEqual(omittedPayload["type"] as? String, "cache_keepalive_sidecar_install")
        XCTAssertNil(omittedPayload["uninstall"])
    }

    @MainActor
    func testPulseStoreInstallAgyKeepaliveSidecarStateTransitions() throws {
        let recorder = IpcRecorder()
        let (store, defaults, suiteName) = makeIsolatedStore(recorder: recorder)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        XCTAssertFalse(store.isCacheKeepaliveSidecarBusy)
        XCTAssertNil(store.cacheKeepaliveSidecarFeedback)

        // 1. Install triggers busy & clears feedback, sends IPC
        store.installAgyKeepaliveSidecar(uninstall: false)
        XCTAssertTrue(store.isCacheKeepaliveSidecarBusy)
        XCTAssertNil(store.cacheKeepaliveSidecarFeedback)

        let firstMsg = try XCTUnwrap(recorder.snapshot().last.map { try encodeJSONObject($0) })
        XCTAssertEqual(firstMsg["type"] as? String, "cache_keepalive_sidecar_install")
        XCTAssertEqual(firstMsg["uninstall"] as? Bool, false)

        // 2. Success ack clears busy and captures feedback message
        store.handle(.ack(requestType: "cache_keepalive_sidecar_install", ok: true, detail: "已安装，请在插件页启用", ts: 1))
        XCTAssertFalse(store.isCacheKeepaliveSidecarBusy)
        XCTAssertEqual(store.cacheKeepaliveSidecarFeedback, "已安装，请在插件页启用")

        // 3. Uninstall clears prior feedback and sets busy; error ack clears busy and stores error
        store.installAgyKeepaliveSidecar(uninstall: true)
        XCTAssertTrue(store.isCacheKeepaliveSidecarBusy)
        XCTAssertNil(store.cacheKeepaliveSidecarFeedback)

        let secondMsg = try XCTUnwrap(recorder.snapshot().last.map { try encodeJSONObject($0) })
        XCTAssertEqual(secondMsg["type"] as? String, "cache_keepalive_sidecar_install")
        XCTAssertEqual(secondMsg["uninstall"] as? Bool, true)

        store.handle(.ack(requestType: "cache_keepalive_sidecar_install", ok: false, detail: "目录无写权限", ts: 2))
        XCTAssertFalse(store.isCacheKeepaliveSidecarBusy)
        XCTAssertEqual(store.cacheKeepaliveSidecarFeedback, "目录无写权限")

        // 4. Incoming snapshot clears busy state
        store.installAgyKeepaliveSidecar(uninstall: false)
        XCTAssertTrue(store.isCacheKeepaliveSidecarBusy)
        let snapshot = CacheKeepaliveAuditSnapshot(
            windowDays: 14,
            generatedAt: 3,
            summary: .empty(windowDays: 14),
            records: [],
            agySidecarStatus: .running,
            agySidecarTargetDir: "/tmp/vigil-keepalive-sidecar"
        )
        store.handle(.cacheKeepaliveAuditSnapshot(snapshot: snapshot, ts: 3))
        XCTAssertFalse(store.isCacheKeepaliveSidecarBusy)
        XCTAssertEqual(store.cacheKeepaliveAudit?.agySidecarStatus, .running)
        XCTAssertEqual(store.cacheKeepaliveAudit?.agySidecarTargetDir, "/tmp/vigil-keepalive-sidecar")
    }

    // MARK: - Settings Relocation Guard (Tab 3: 上下文容量与缓存保活 / Tab 4: 审计与成效中心)

    func testCacheKeepaliveControlsLiveInContextPolicySectionNotAlertsTab() throws {
        let macosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let settingsURL = macosRoot.appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/SettingsView.swift")
        let source = try String(contentsOf: settingsURL, encoding: .utf8)

        let islandStart = try XCTUnwrap(source.range(of: "struct IslandScreenSettingsTab: View {"))
        let islandEnd = try XCTUnwrap(
            source.range(
                of: "private struct ClearCompletedWorkspacesSettingsRow: View {",
                range: islandStart.upperBound..<source.endIndex
            )
        )
        let islandSection = String(source[islandStart.lowerBound..<islandEnd.lowerBound])

        XCTAssertTrue(islandSection.contains(#"VigilSettingsSection("基础外观与交互", isFirst: true)"#))
        XCTAssertTrue(islandSection.contains(#"VigilSettingsSection("进阶与远程提醒（按需展开）")"#))

        let contextStart = try XCTUnwrap(source.range(of: #"VigilSettingsSection("上下文容量与缓存保活")"#))
        let contextEnd = try XCTUnwrap(
            source.range(
                of: "private func collapsibleAgentPolicyItem(",
                range: contextStart.upperBound..<source.endIndex
            )
        )
        let contextSection = String(source[contextStart.lowerBound..<contextEnd.lowerBound])

        let keepaliveControlTokens = [
            "长对话缓存自动保活",
            "单次空闲保活上限",
            "使用电池时暂停保活",
            "CacheKeepaliveSidecarRow(store: store)",
            "冷缓存开新会话提醒",
        ]

        for token in keepaliveControlTokens {
            XCTAssertFalse(islandSection.contains(token), "Tab 1 「灵动岛与提醒」不应包含 \(token)")
            XCTAssertTrue(contextSection.contains(token), "Tab 3 「上下文容量与缓存保活」应包含 \(token)")
        }

        XCTAssertFalse(
            islandSection.contains("CacheKeepaliveAuditSection(store: store)"),
            "Tab 1 「灵动岛与提醒」不应包含 CacheKeepaliveAuditSection(store: store)"
        )

        // Verify Tab 1 keeps surrounding rows intact
        XCTAssertTrue(islandSection.contains("上下文过载时附带换窗建议"))
        XCTAssertTrue(islandSection.contains("命令卡死提醒灵敏度"))

        // Verify Tab 4 (审计与成效中心) embeds CacheKeepaliveAuditSection
        let workshopURL = macosRoot.appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/HarnessWorkshopView.swift")
        let workshopSource = try String(contentsOf: workshopURL, encoding: .utf8)
        XCTAssertTrue(
            workshopSource.contains("CacheKeepaliveAuditSection(store: store)"),
            "Tab 4 「审计与成效中心」应包含 CacheKeepaliveAuditSection(store: store)"
        )

        // Verify no forbidden modifiers or terminology were introduced in the relocated section
        let forbidden = [
            ".blur(",
            ".compositingGroup(",
            "matchedGeometryEffect(",
            ".popover(",
            "Menu(",
            "LazyVStack",
            "@available(macOS 26",
            "TimelineView(",
            ".transition(.move(",
            "安全护栏",
        ]
        for item in forbidden {
            XCTAssertFalse(contextSection.contains(item), "「上下文容量与缓存保活」区块不得包含禁用写法: \(item)")
        }

        // Verify no duplicate occurrences across SettingsView.swift for the relocated titles/rows
        for uniqueToken in [
            "title: \"长对话缓存自动保活\"",
            "title: \"冷缓存开新会话提醒\"",
            "CacheKeepaliveSidecarRow(store: store)",
        ] {
            let occurrences = source.components(separatedBy: uniqueToken).count - 1
            XCTAssertEqual(occurrences, 1, "SettingsView.swift 中 \(uniqueToken) 应仅出现 1 次")
        }
    }
}
