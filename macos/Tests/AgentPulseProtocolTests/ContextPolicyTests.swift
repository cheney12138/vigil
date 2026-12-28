import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class ContextPolicyTests: XCTestCase {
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

    private func makeIsolatedStore(
        recorder: IpcRecorder? = nil
    ) -> (store: PulseStore, defaults: UserDefaults, suiteName: String) {
        let suiteName = "ContextPolicyTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let socketPath = "/tmp/vigil-context-policy-\(UUID().uuidString).sock"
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

    private func encodeClientToObject(_ message: IpcClientMessage) throws -> [String: Any] {
        let data = try JSONEncoder().encode(message)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    private func makeSampleSnapshot() -> ContextPolicySnapshot {
        ContextPolicySnapshot(
            schemaVersion: 1,
            updatedAt: 1_765_000_123_000,
            headlessDefaultPreset: .balanced,
            headlessDefaultSummary: "默认满 460K（75%）在回合结束后自动整理",
            agents: [
                AgentContextPolicyView(
                    sourceId: "pi",
                    displayName: "Pi",
                    capabilityTier: .runtimeControllable,
                    installed: true,
                    selectedPreset: .nativeDefault,
                    headlessPreset: .balanced,
                    modelLabel: "glm-5.4",
                    modelPhysicalWindow: 1_000_000,
                    harnessEffectiveWindow: 1_000_000,
                    configuredCeiling: 1_000_000,
                    nativeAutoCompactTokens: 983_616,
                    effectiveAutoCompactTokens: nil,
                    effectiveAutoCompactRatio: nil,
                    headlessAutoCompactTokens: 460_000,
                    headlessAutoCompactRatio: 0.46,
                    syncStatus: .synced,
                    configPath: "~/.agentpulse/context-policy.json",
                    externalValueSummary: nil,
                    canResetToBackup: false,
                    statusNote: "仅后台工单满 460K 自动整理 · 本地终端保持默认",
                    limitExplanation: nil,
                    presetPreviews: [
                        ContextPolicyPresetPreview(preset: .nativeDefault, label: "跟随默认", summary: "本地终端跟随工具默认"),
                        ContextPolicyPresetPreview(preset: .compact, label: "紧凑", targetTokens: 300_000, targetRatio: 0.30, summary: "满 300K 自动整理"),
                        ContextPolicyPresetPreview(preset: .balanced, label: "均衡", targetTokens: 460_000, targetRatio: 0.46, summary: "满 460K 自动整理"),
                        ContextPolicyPresetPreview(preset: .spacious, label: "宽裕", targetTokens: 640_000, targetRatio: 0.64, summary: "满 640K 自动整理"),
                    ]
                ),
                AgentContextPolicyView(
                    sourceId: "codex",
                    displayName: "Codex",
                    capabilityTier: .nativeConfigManaged,
                    installed: true,
                    selectedPreset: .balanced,
                    headlessPreset: nil,
                    modelLabel: "gpt-5.4",
                    modelPhysicalWindow: 272_000,
                    harnessEffectiveWindow: 258_400,
                    configuredCeiling: 258_400,
                    nativeAutoCompactTokens: 258_400,
                    effectiveAutoCompactTokens: 193_800,
                    effectiveAutoCompactRatio: 0.75,
                    headlessAutoCompactTokens: nil,
                    headlessAutoCompactRatio: nil,
                    syncStatus: .driftedExternalEdit,
                    configPath: "~/.codex/config.toml",
                    externalValueSummary: "210K",
                    canResetToBackup: true,
                    statusNote: "满 194K（75%）自动整理 · 同步至 ~/.codex/config.toml",
                    limitExplanation: "模型支持更大窗口，但 Codex 工具自身可用上限为 258K，已按真实可用容量对齐。",
                    presetPreviews: [
                        ContextPolicyPresetPreview(preset: .nativeDefault, label: "跟随默认", summary: "使用 Codex 原生上限"),
                        ContextPolicyPresetPreview(preset: .compact, label: "紧凑", targetTokens: 167_960, targetRatio: 0.65, summary: "满 168K 自动整理"),
                        ContextPolicyPresetPreview(preset: .balanced, label: "均衡", targetTokens: 193_800, targetRatio: 0.75, summary: "满 194K 自动整理"),
                        ContextPolicyPresetPreview(preset: .spacious, label: "宽裕", targetTokens: 219_640, targetRatio: 0.85, summary: "满 220K 自动整理"),
                    ]
                ),
                AgentContextPolicyView(
                    sourceId: "claude-code",
                    displayName: "Claude Code",
                    capabilityTier: .nativeConfigManaged,
                    installed: true,
                    selectedPreset: .compact,
                    headlessPreset: nil,
                    modelLabel: "claude-sonnet-5",
                    modelPhysicalWindow: 1_000_000,
                    harnessEffectiveWindow: 980_000,
                    configuredCeiling: 980_000,
                    nativeAutoCompactTokens: 967_000,
                    effectiveAutoCompactTokens: 300_000,
                    effectiveAutoCompactRatio: 0.306,
                    headlessAutoCompactTokens: nil,
                    headlessAutoCompactRatio: nil,
                    syncStatus: .envOverridden,
                    configPath: "~/.claude/settings.json",
                    externalValueSummary: "外部环境变量设为 400K",
                    canResetToBackup: true,
                    statusNote: "环境变量优先生效中",
                    limitExplanation: nil,
                    presetPreviews: []
                ),
            ],
            observeOnlySourceIds: ["antigravity", "workbuddy", "copilot"]
        )
    }

    private func makeWorkWave(
        id: String = "wave-ctx-1",
        isRunning: Bool = false,
        deliveryReceipt: DeliveryReceipt? = nil,
        autoCompactReceipt: AutoCompactReceipt? = nil,
        workers: [WaveWorkerSummary] = []
    ) -> WorkWave {
        WorkWave(
            id: id,
            mode: .singleTurn,
            title: "实现上下文整理 UI",
            summary: "改 3 文件 · 校验通过",
            decisionNote: nil,
            userPrompt: "落地上下文容量与自动整理协议与 UI",
            agentTypes: ["pi"],
            orchestratorAgentType: nil,
            startedAt: 1_765_000_000_000,
            endedAt: isRunning ? nil : 1_765_000_045_000,
            isRunning: isRunning,
            runningWorkerCount: isRunning ? 1 : 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: isRunning ? .runtimeProbed : .verifiedPass,
            actionCount: 6,
            mutationCount: 3,
            verifyPassCount: isRunning ? 0 : 1,
            verifyFailCount: 0,
            touchedFiles: ["a.swift", "b.swift", "c.swift"],
            inspectedFiles: [],
            primarySessionId: "sess-ctx-1",
            primaryTurnId: id,
            turnNumber: 12,
            dominantPhase: isRunning ? .mutating : .verifying,
            microSteps: [],
            cacheHit: true,
            workers: workers,
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: [
                FileChangeSummary(path: "a.swift", addedLines: 20, removedLines: 4, symbols: [], editCount: 1),
                FileChangeSummary(path: "b.swift", addedLines: 18, removedLines: 5, symbols: [], editCount: 1),
                FileChangeSummary(path: "c.swift", addedLines: 10, removedLines: 3, symbols: [], editCount: 1),
            ],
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
            autoCompactReceipt: autoCompactReceipt
        )
    }

    // MARK: - 1. ContextPolicySnapshot & AutoCompactReceipt 解码

    func testDecodesContextPolicySnapshotMessageAndSnapshotPayload() throws {
        let serverJson = """
        {
          "type": "context_policy_snapshot",
          "snapshot": {
            "schemaVersion": 1,
            "updatedAt": 1765000123000,
            "headlessDefaultPreset": "balanced",
            "headlessDefaultSummary": "默认满 460K（75%）在回合结束后自动整理",
            "agents": [
              {
                "sourceId": "codex",
                "displayName": "Codex",
                "capabilityTier": "native_config_managed",
                "installed": true,
                "selectedPreset": "balanced",
                "headlessPreset": null,
                "modelLabel": "gpt-5.4",
                "modelPhysicalWindow": 272000,
                "harnessEffectiveWindow": 258400,
                "configuredCeiling": 258400,
                "nativeAutoCompactTokens": 258400,
                "effectiveAutoCompactTokens": 193800,
                "effectiveAutoCompactRatio": 0.75,
                "syncStatus": "conflict_preexisting",
                "configPath": "~/.codex/config.toml",
                "externalValueSummary": "210K",
                "canResetToBackup": true,
                "statusNote": "满 194K（75%）自动整理",
                "limitExplanation": "Codex 工具自身上限为 258K，已按真实可用容量对齐。",
                "presetPreviews": [
                  {
                    "preset": "compact",
                    "label": "紧凑",
                    "targetTokens": 167960,
                    "targetRatio": 0.65,
                    "summary": "满 168K（65%）自动整理"
                  }
                ]
              }
            ],
            "observeOnlySourceIds": ["antigravity", "workbuddy", "copilot"]
          },
          "ts": 1765000123000
        }
        """

        let message = try JSONDecoder().decode(IpcServerMessage.self, from: Data(serverJson.utf8))
        guard case let .contextPolicySnapshot(snapshot) = message else {
            return XCTFail("Expected .contextPolicySnapshot, got \(message)")
        }

        XCTAssertEqual(snapshot.schemaVersion, 1)
        XCTAssertEqual(snapshot.updatedAt, 1_765_000_123_000)
        XCTAssertEqual(snapshot.headlessDefaultPreset, .balanced)
        XCTAssertEqual(snapshot.headlessDefaultSummary, "默认满 460K（75%）在回合结束后自动整理")
        XCTAssertEqual(snapshot.observeOnlySourceIds, ["antigravity", "workbuddy", "copilot"])
        XCTAssertEqual(snapshot.agents.count, 1)

        let codex = try XCTUnwrap(snapshot.agents.first)
        XCTAssertEqual(codex.sourceId, "codex")
        XCTAssertEqual(codex.capabilityTier, .nativeConfigManaged)
        XCTAssertTrue(codex.installed)
        XCTAssertEqual(codex.selectedPreset, .balanced)
        XCTAssertNil(codex.headlessPreset)
        XCTAssertEqual(codex.configuredCeiling, 258_400)
        XCTAssertEqual(codex.effectiveAutoCompactTokens, 193_800)
        XCTAssertEqual(codex.effectiveAutoCompactRatio ?? -1, 0.75, accuracy: 0.001)
        XCTAssertEqual(codex.syncStatus, .conflictPreexisting)
        XCTAssertEqual(codex.externalValueSummary, "210K")
        XCTAssertTrue(codex.canResetToBackup)
        XCTAssertEqual(codex.presetPreviews.first?.preset, .compact)
        XCTAssertEqual(codex.presetPreviews.first?.targetTokens, 167_960)

        // Also verify optional contextPolicy inside main `snapshot` frame
        let fullSnapshotJson = """
        {
          "type": "snapshot",
          "sessions": [],
          "contextPolicy": {
            "schemaVersion": 1,
            "updatedAt": 1765000200000,
            "headlessDefaultPreset": "spacious",
            "headlessDefaultSummary": "默认满 640K（85%）自动整理",
            "agents": [],
            "observeOnlySourceIds": ["antigravity"]
          },
          "ts": 1765000200000
        }
        """
        let fullMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(fullSnapshotJson.utf8))
        guard case let .snapshot(_, _, _, _, _, _, _, _, _, _, _, decodedPolicy, _, _, _) = fullMsg else {
            return XCTFail("Expected .snapshot")
        }
        XCTAssertEqual(decodedPolicy?.headlessDefaultPreset, .spacious)
        XCTAssertEqual(decodedPolicy?.observeOnlySourceIds, ["antigravity"])
    }

    func testDecodesAutoCompactReceiptOnWorkWaveAndContextPolicyArtifactCategory() throws {
        let waveJson = """
        {
          "id": "wave-auto-compact",
          "mode": "single_turn",
          "userPrompt": "完成收尾",
          "isRunning": false,
          "startedAt": 1765000000000,
          "endedAt": 1765000050000,
          "autoCompactReceipt": {
            "triggerSource": "vigil_auto",
            "tokensBefore": 490000,
            "tokensAfter": 52000,
            "reclaimedTokens": 438000,
            "reclaimedRatio": 0.89387755,
            "completedAt": 1765000049000
          }
        }
        """
        let wave = try JSONDecoder().decode(WorkWave.self, from: Data(waveJson.utf8))
        let receipt = try XCTUnwrap(wave.autoCompactReceipt)
        XCTAssertEqual(receipt.triggerSource, .vigilAuto)
        XCTAssertEqual(receipt.tokensBefore, 490_000)
        XCTAssertEqual(receipt.tokensAfter, 52_000)
        XCTAssertEqual(receipt.reclaimedTokens, 438_000)
        XCTAssertEqual(receipt.reclaimedRatio, 0.89387755, accuracy: 0.0001)
        XCTAssertEqual(receipt.completedAt, 1_765_000_049_000)

        let artifactJson = """
        {
          "id": "context-policy:codex",
          "category": "context_policy",
          "scope": "global",
          "sourceId": "codex",
          "title": "Codex 自动整理配置",
          "description": "写入 ~/.codex/config.toml",
          "origin": "自动整理",
          "targetPath": "~/.codex/config.toml",
          "displayPath": "~/.codex/config.toml",
          "status": "active",
          "removable": true
        }
        """
        let item = try JSONDecoder().decode(ManagedArtifactItem.self, from: Data(artifactJson.utf8))
        XCTAssertEqual(item.category, .contextPolicy)
        XCTAssertEqual(ManagedArtifactsView.categoryDisplayName(for: .contextPolicy), "自动整理配置")
        XCTAssertEqual(ManagedArtifactsView.categoryIcon(for: .contextPolicy), "slider.horizontal.3")
    }

    // MARK: - 2. 空 / 缺省 / 未知字段向后兼容解码

    func testBackwardCompatibleAndTolerantDecodingWithEmptyOrUnknownFields() throws {
        let emptySnapshot = try JSONDecoder().decode(ContextPolicySnapshot.self, from: Data("{}".utf8))
        XCTAssertEqual(emptySnapshot.schemaVersion, 1)
        XCTAssertEqual(emptySnapshot.headlessDefaultPreset, .balanced)
        XCTAssertEqual(emptySnapshot.headlessDefaultSummary, "")
        XCTAssertTrue(emptySnapshot.agents.isEmpty)
        XCTAssertTrue(emptySnapshot.observeOnlySourceIds.isEmpty)

        let emptyAgent = try JSONDecoder().decode(AgentContextPolicyView.self, from: Data("{}".utf8))
        XCTAssertEqual(emptyAgent.sourceId, "")
        XCTAssertEqual(emptyAgent.capabilityTier, .observeOnly)
        XCTAssertEqual(emptyAgent.selectedPreset, .nativeDefault)
        XCTAssertEqual(emptyAgent.syncStatus, .nativeDefault)
        XCTAssertFalse(emptyAgent.canResetToBackup)
        XCTAssertTrue(emptyAgent.presetPreviews.isEmpty)

        let unknownEnumPayload = """
        {
          "type": "context_policy_snapshot",
          "snapshot": {
            "headlessDefaultPreset": "ultra_future_preset",
            "agents": [
              {
                "sourceId": "future-agent",
                "capabilityTier": "quantum_managed",
                "selectedPreset": "future_mode",
                "syncStatus": "future_sync_state",
                "presetPreviews": [
                  { "preset": "future_mode" }
                ]
              }
            ]
          }
        }
        """
        let msg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(unknownEnumPayload.utf8))
        guard case let .contextPolicySnapshot(decoded) = msg else {
            return XCTFail("Expected .contextPolicySnapshot")
        }
        XCTAssertEqual(decoded.headlessDefaultPreset, .nativeDefault)
        XCTAssertEqual(decoded.agents.first?.capabilityTier, .observeOnly)
        XCTAssertEqual(decoded.agents.first?.selectedPreset, .nativeDefault)
        XCTAssertEqual(decoded.agents.first?.syncStatus, .nativeDefault)

        let legacyWave = try JSONDecoder().decode(
            WorkWave.self,
            from: Data(#"{"id":"legacy-wave","mode":"single_turn"}"#.utf8)
        )
        XCTAssertNil(legacyWave.autoCompactReceipt)

        let emptyReceipt = try JSONDecoder().decode(AutoCompactReceipt.self, from: Data("{}".utf8))
        XCTAssertEqual(emptyReceipt.triggerSource, .vigilAuto)
        XCTAssertEqual(emptyReceipt.tokensBefore, 0)
        XCTAssertEqual(emptyReceipt.tokensAfter, 0)

        let legacyServerSnapshot = try JSONDecoder().decode(
            IpcServerMessage.self,
            from: Data(#"{"type":"snapshot","sessions":[],"ts":100}"#.utf8)
        )
        guard case let .snapshot(_, _, _, _, _, _, _, _, _, _, _, legacyPolicy, _, _, _) = legacyServerSnapshot else {
            return XCTFail("Expected .snapshot")
        }
        XCTAssertNil(legacyPolicy)
    }

    // MARK: - 3. IpcClientMessage 4 种新指令编码

    func testEncodesFourContextPolicyClientMessages() throws {
        let getObj = try encodeClientToObject(.contextPolicyGet)
        XCTAssertEqual(getObj["type"] as? String, "context_policy_get")

        let headlessUpdateObj = try encodeClientToObject(
            .contextPolicyUpdate(target: "headless_default", sourceId: nil, preset: .balanced, forceTakeover: nil)
        )
        XCTAssertEqual(headlessUpdateObj["type"] as? String, "context_policy_update")
        XCTAssertEqual(headlessUpdateObj["target"] as? String, "headless_default")
        XCTAssertEqual(headlessUpdateObj["preset"] as? String, "balanced")
        XCTAssertNil(headlessUpdateObj["sourceId"])
        XCTAssertNil(headlessUpdateObj["forceTakeover"])

        let agentUpdateObj = try encodeClientToObject(
            .contextPolicyUpdate(target: "agent", sourceId: "codex", preset: .compact, forceTakeover: true)
        )
        XCTAssertEqual(agentUpdateObj["type"] as? String, "context_policy_update")
        XCTAssertEqual(agentUpdateObj["target"] as? String, "agent")
        XCTAssertEqual(agentUpdateObj["sourceId"] as? String, "codex")
        XCTAssertEqual(agentUpdateObj["preset"] as? String, "compact")
        XCTAssertEqual(agentUpdateObj["forceTakeover"] as? Bool, true)

        let resetObj = try encodeClientToObject(.contextPolicyResetAgent(sourceId: "codex"))
        XCTAssertEqual(resetObj["type"] as? String, "context_policy_reset_agent")
        XCTAssertEqual(resetObj["sourceId"] as? String, "codex")

        let adoptObj = try encodeClientToObject(.contextPolicyAdoptExternal(sourceId: "claude-code"))
        XCTAssertEqual(adoptObj["type"] as? String, "context_policy_adopt_external")
        XCTAssertEqual(adoptObj["sourceId"] as? String, "claude-code")
    }

    // MARK: - 4. CompletionPeekBarView 单行尾缀格式化 & 展开态留痕 & 静默红线

    func testCompletionPeekBarViewSingleLineSuffixAndWaveCardTraceFormatting() throws {
        let receipt = AutoCompactReceipt(
            triggerSource: .vigilAuto,
            tokensBefore: 490_000,
            tokensAfter: 52_000,
            reclaimedTokens: 438_000,
            reclaimedRatio: 0.8938,
            completedAt: 1_765_000_049_000
        )

        let peekWithReceipt = PulseStore.CompletionPeekState(
            id: "peek-1",
            workspaceId: "ws-1",
            externalTaskId: nil,
            agentType: "pi",
            title: "agentBuild",
            subtitle: "改 3 文件 +48 -12 · 校验通过",
            completedCount: 1,
            remainingBusyCount: 0,
            tone: .success,
            isPersistentRollover: false,
            autoCompactReceipt: receipt
        )
        XCTAssertEqual(
            CompletionPeekBarView.formattedSubtitle(for: peekWithReceipt),
            "改 3 文件 +48 -12 · 校验通过 · 已自动整理 490K→52K"
        )
        XCTAssertFalse(peekWithReceipt.isPersistentRollover, "自动整理回执绝不触发双层底栏")

        let peekWithoutReceipt = PulseStore.CompletionPeekState(
            id: "peek-2",
            workspaceId: "ws-1",
            externalTaskId: nil,
            agentType: "pi",
            title: "agentBuild",
            subtitle: "改 3 文件 +48 -12 · 校验通过",
            completedCount: 1,
            remainingBusyCount: 0,
            tone: .success
        )
        XCTAssertEqual(
            CompletionPeekBarView.formattedSubtitle(for: peekWithoutReceipt),
            "改 3 文件 +48 -12 · 校验通过"
        )

        let actionReceiptPeek = PulseStore.CompletionPeekState(
            id: "peek-action",
            workspaceId: "ws-1",
            externalTaskId: nil,
            agentType: "pi",
            title: "已允许",
            subtitle: "正在继续执行",
            completedCount: 1,
            remainingBusyCount: 0,
            tone: .success,
            kind: .actionReceipt,
            autoCompactReceipt: receipt
        )
        XCTAssertEqual(
            CompletionPeekBarView.formattedSubtitle(for: actionReceiptPeek),
            "正在继续执行",
            "动作回执条不追加自动整理尾缀"
        )

        XCTAssertEqual(
            WaveCard.autoCompactTraceText(for: receipt),
            "已自动整理上下文（490K → 52K，释放 89%）"
        )

        // End-to-end PulseStore run -> settle propagation into completionPeek
        let (store, _, _) = makeIsolatedStore()
        store.setCompletionPeekEnabled(true)
        let runningWave = makeWorkWave(id: "w-peek", isRunning: true)
        let settledWave = makeWorkWave(
            id: "w-peek",
            isRunning: false,
            deliveryReceipt: DeliveryReceipt(verdict: "verified_pass", summary: "校验通过", mutatedSourceFiles: 3),
            autoCompactReceipt: receipt
        )
        store.applySnapshot(
            sessions: [],
            workspaces: [
                WorkspaceSummary(
                    id: "ws-peek",
                    projectName: "agentBuild",
                    cwd: "/tmp/agentBuild",
                    agentTypes: ["pi"],
                    primarySessionId: "sess-ctx-1",
                    isBusy: true,
                    activeWorkerCount: 1,
                    totalSessionCount: 1,
                    health: .healthy,
                    lastActivityAt: 1_765_000_010_000,
                    headline: "执行中",
                    waves: [runningWave]
                )
            ]
        )
        store.applySnapshot(
            sessions: [],
            workspaces: [
                WorkspaceSummary(
                    id: "ws-peek",
                    projectName: "agentBuild",
                    cwd: "/tmp/agentBuild",
                    agentTypes: ["pi"],
                    primarySessionId: "sess-ctx-1",
                    isBusy: false,
                    activeWorkerCount: 0,
                    totalSessionCount: 1,
                    health: .healthy,
                    lastActivityAt: 1_765_000_050_000,
                    headline: "已完成",
                    waves: [settledWave]
                )
            ]
        )
        let generatedPeek = try XCTUnwrap(store.completionPeek)
        XCTAssertEqual(generatedPeek.autoCompactReceipt, receipt)
        XCTAssertEqual(
            CompletionPeekBarView.formattedSubtitle(for: generatedPeek),
            "改 3 文件 +48 -12 · 校验通过 · 已自动整理 490K→52K"
        )
        store.dismissCompletionPeek()

        // Verify running `.compacting` worker keeps collapsed alerts silent and renders cleanly
        let compactingWorker = WaveWorkerSummary(
            sessionId: "sess-ctx-1",
            agentType: "pi",
            role: nil,
            roleTitle: "主会话",
            promptSnippet: "整理上下文",
            liveState: .compacting,
            isRunning: true,
            health: .healthy,
            evidenceLevel: .runtimeProbed,
            turnId: "w-compact",
            representativeEpisodeId: nil,
            stageTitle: nil,
            whatChanged: nil,
            decisionNote: nil,
            cacheHit: nil,
            startedAt: 1_765_000_000_000,
            endedAt: nil,
            actionCount: 2,
            mutationCount: 0,
            verifyPassCount: 0,
            verifyFailCount: 0,
            microSteps: [],
            touchedFiles: [],
            inspectedFiles: [],
            steeringGuidance: nil,
            externalTask: nil
        )
        let compactingWave = makeWorkWave(id: "w-compact", isRunning: true, workers: [compactingWorker])
        XCTAssertFalse(compactingWave.hasVisibleAmberAlert)
        XCTAssertFalse(compactingWave.hasVisibleRedAlert())
        XCTAssertEqual(WaveCard.resolveStatusKind(for: compactingWave), .compacting)
    }

    // MARK: - 5. PulseStore 状态同步、IPC 指令派发与深链路由

    func testPulseStoreContextPolicyActionsAndNavigationDeepLink() throws {
        let recorder = IpcRecorder()
        let (store, _, _) = makeIsolatedStore(recorder: recorder)

        store.refreshContextPolicy()
        XCTAssertTrue(store.isContextPolicyLoading)
        guard case .contextPolicyGet? = recorder.snapshot().last else {
            return XCTFail("Expected .contextPolicyGet")
        }

        let sample = makeSampleSnapshot()
        store.handle(.contextPolicySnapshot(sample))
        XCTAssertFalse(store.isContextPolicyLoading)
        XCTAssertEqual(store.contextPolicy, sample)

        store.updateHeadlessDefaultContextPreset(.spacious)
        XCTAssertTrue(store.inFlightContextPolicyKeys.contains("headless_default"))
        guard case let .contextPolicyUpdate(hTarget, hSource, hPreset, hForce)? = recorder.snapshot().last else {
            return XCTFail("Expected .contextPolicyUpdate for headless_default")
        }
        XCTAssertEqual(hTarget, "headless_default")
        XCTAssertNil(hSource)
        XCTAssertEqual(hPreset, .spacious)
        XCTAssertNil(hForce)

        store.handle(.ack(requestType: "context_policy_update", ok: false, detail: "写入权限不足", ts: 1))
        XCTAssertFalse(store.inFlightContextPolicyKeys.contains("headless_default"))
        XCTAssertEqual(store.contextPolicyFeedbackMessage, "写入权限不足")
        XCTAssertTrue(store.contextPolicyFeedbackIsError)

        store.updateAgentContextPreset(sourceId: "codex", preset: .compact, forceTakeover: true)
        guard case let .contextPolicyUpdate(aTarget, aSource, aPreset, aForce)? = recorder.snapshot().last else {
            return XCTFail("Expected .contextPolicyUpdate for agent")
        }
        XCTAssertEqual(aTarget, "agent")
        XCTAssertEqual(aSource, "codex")
        XCTAssertEqual(aPreset, .compact)
        XCTAssertEqual(aForce, true)

        store.handle(.contextPolicySnapshot(sample))
        XCTAssertFalse(store.inFlightContextPolicyKeys.contains("codex"))

        store.resetAgentContextPolicy(sourceId: "codex")
        guard case let .contextPolicyResetAgent(resetId)? = recorder.snapshot().last else {
            return XCTFail("Expected .contextPolicyResetAgent")
        }
        XCTAssertEqual(resetId, "codex")

        store.handle(.contextPolicySnapshot(sample))
        store.adoptExternalAgentContextPolicy(sourceId: "claude-code")
        guard case let .contextPolicyAdoptExternal(adoptId)? = recorder.snapshot().last else {
            return XCTFail("Expected .contextPolicyAdoptExternal")
        }
        XCTAssertEqual(adoptId, "claude-code")

        let nav = SettingsNavigationModel(initialTab: .savingsAndCleanup, initialWorkshopSubtab: .hygieneAudit)
        nav.openContextPolicySettings()
        XCTAssertEqual(nav.selectedTab, .toolsAndRuntime)
        XCTAssertEqual(nav.dataSourcesSubtab, .agents)
        XCTAssertEqual(nav.scrollTargetId, SettingsNavigationModel.contextPolicyAnchorId)
        XCTAssertEqual(nav.highlightedContextPolicyNonce, 1)
    }

    // MARK: - 6. 离屏渲染与静态红线验收

    func testContextPolicyViewsRenderOffscreenAndObeyRedlines() throws {
        let (store, _, _) = makeIsolatedStore()
        store.handle(.contextPolicySnapshot(makeSampleSnapshot()))

        let sectionView = ContextPolicySectionView(store: store)
            .padding(20)
            .frame(width: 720)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let sectionRenderer = ImageRenderer(content: sectionView)
        sectionRenderer.scale = 1.0
        XCTAssertNotNil(sectionRenderer.cgImage)

        let observeFooter = ContextPolicySectionView.observeOnlyFooterText(
            sourceIds: ["antigravity", "workbuddy", "copilot"]
        )
        XCTAssertEqual(
            observeFooter,
            "Antigravity · WorkBuddy · Copilot 暂未开放外部自动整理接口；Vigil 会在对话过载且回合结束后温和提醒压缩或换窗。"
        )

        let embeddedAudit = SessionHygieneAuditView(store: store, showHeaderControls: false)
            .padding(20)
            .frame(width: 720)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let auditRenderer = ImageRenderer(content: embeddedAudit)
        auditRenderer.scale = 1.0
        XCTAssertNotNil(auditRenderer.cgImage)

        let receipt = AutoCompactReceipt(
            triggerSource: .vigilAuto,
            tokensBefore: 490_000,
            tokensAfter: 52_000,
            reclaimedTokens: 438_000,
            reclaimedRatio: 0.8938,
            completedAt: 1_765_000_049_000
        )
        let peek = PulseStore.CompletionPeekState(
            id: "peek-render",
            workspaceId: "ws-render",
            externalTaskId: nil,
            agentType: "pi",
            title: "agentBuild",
            subtitle: "改 3 文件 +48 -12 · 校验通过",
            completedCount: 1,
            remainingBusyCount: 0,
            tone: .success,
            autoCompactReceipt: receipt
        )
        let peekRenderer = ImageRenderer(
            content: CompletionPeekBarView(peek: peek, onTap: {})
                .frame(width: 480, height: NotchGeometry.completionPeekShelfHeight)
                .background(Color.black)
                .environment(\.colorScheme, .dark)
        )
        peekRenderer.scale = 2.0
        XCTAssertNotNil(peekRenderer.cgImage)

        let settledWave = makeWorkWave(
            id: "wave-render",
            isRunning: false,
            deliveryReceipt: DeliveryReceipt(verdict: "verified_pass", summary: "校验通过", mutatedSourceFiles: 3),
            autoCompactReceipt: receipt
        )
        let cardRenderer = ImageRenderer(
            content: WaveCard(store: store, wave: settledWave, isFocusCard: true)
                .frame(width: 480)
                .background(Color.black)
                .environment(\.colorScheme, .dark)
        )
        cardRenderer.scale = 2.0
        XCTAssertNotNil(cardRenderer.cgImage)

        // Verify zero banned internal jargon leaks into user-facing Swift UI files
        let macosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let guardedPaths = [
            "Sources/AgentPulseNotch/Views/Settings/SettingsView.swift",
            "Sources/AgentPulseNotch/Views/Settings/SessionHygieneAuditView.swift",
            "Sources/AgentPulseNotch/Views/Settings/ManagedArtifactsView.swift",
            "Sources/AgentPulseNotch/Views/NotchRootView.swift",
            "Sources/AgentPulseNotch/Views/WaveCardView.swift",
        ]
        let bannedLowLevelTerms = [
            "reserveTokens",
            "keepRecentTokens",
            "effectiveWindow",
            "harnessLimit",
            "autoCompactWindow",
            "model_auto_compact_token_limit",
            "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
        ]
        for relPath in guardedPaths {
            let content = try String(contentsOf: macosRoot.appendingPathComponent(relPath), encoding: .utf8)
            for term in bannedLowLevelTerms {
                XCTAssertFalse(content.contains(term), "\(relPath) 不得暴露底层黑话 \(term)")
            }
        }
    }

    // MARK: - 7. 无头自动整理审计协议、WorkWave 多仓字段与 UI 验证

    func testAutoCompactAuditTolerantDecodingAndIpcMessages() throws {
        // Full snapshot decoding
        let fullJSON = """
        {
          "type": "auto_compact_audit_snapshot",
          "ts": 1765000999000,
          "snapshot": {
            "schemaVersion": 1,
            "generatedAt": 1765000999000,
            "windowDays": 14,
            "summary": {
              "windowDays": 14,
              "totalTriggered": 6,
              "succeededCount": 4,
              "failedCount": 1,
              "timedOutCount": 1,
              "skippedCount": 2,
              "circuitBrokenCount": 1,
              "totalReclaimedTokens": 1240000,
              "averageReclaimedRatio": 0.68,
              "averageDurationMs": 48200,
              "lastAttemptAt": 1765000900000
            },
            "records": [
              {
                "id": "rec-1",
                "ts": 1765000900000,
                "sessionId": "sess-1",
                "agentType": "pi",
                "projectName": "agentBuild",
                "externalTaskIdentifier": "TRA-2133",
                "triggerSource": "vigil_auto",
                "outcome": "succeeded",
                "turnIndex": 12,
                "tokensBefore": 460000,
                "tokensAfter": 130000,
                "reclaimedTokens": 330000,
                "reclaimedRatio": 0.717,
                "thresholdTokens": 460000,
                "durationMs": 48000,
                "timedOut": false
              },
              {
                "id": "rec-2",
                "ts": 1765000800000,
                "sessionId": "sess-2",
                "agentType": "pi",
                "outcome": "future_weird_status"
              },
              {
                "id": "rec-3",
                "ts": 1765000700000,
                "sessionId": "sess-3",
                "agentType": "pi",
                "triggerSource": "harness_native",
                "outcome": "succeeded",
                "tokensBefore": 380000,
                "tokensAfter": 120000,
                "reclaimedTokens": 260000,
                "durationMs": 19500
              }
            ]
          }
        }
        """
        let decoded = try JSONDecoder().decode(
            IpcServerMessage.self,
            from: Data(fullJSON.utf8)
        )
        guard case let .autoCompactAuditSnapshot(snapshot, ts) = decoded else {
            return XCTFail("Expected .autoCompactAuditSnapshot")
        }
        XCTAssertEqual(ts, 1_765_000_999_000)
        XCTAssertEqual(snapshot.windowDays, 14)
        XCTAssertEqual(snapshot.summary.totalTriggered, 6)
        XCTAssertEqual(snapshot.summary.succeededCount, 4)
        XCTAssertEqual(snapshot.summary.timedOutCount, 1)
        XCTAssertEqual(snapshot.summary.circuitBrokenCount, 1)
        XCTAssertEqual(snapshot.summary.totalReclaimedTokens, 1_240_000)
        XCTAssertEqual(snapshot.records.count, 3)
        XCTAssertEqual(snapshot.records[0].outcome, .succeeded)
        XCTAssertEqual(snapshot.records[0].triggerSource, "vigil_auto")
        XCTAssertEqual(snapshot.records[0].externalTaskIdentifier, "TRA-2133")
        XCTAssertEqual(snapshot.records[0].reclaimedTokens, 330_000)
        XCTAssertEqual(snapshot.records[1].outcome, .unknown)
        XCTAssertNil(snapshot.records[1].projectName)
        XCTAssertNil(snapshot.records[1].tokensBefore)
        XCTAssertEqual(snapshot.records[2].triggerSource, "harness_native")
        XCTAssertEqual(snapshot.records[2].outcome, .succeeded)

        // Minimal / missing fields decoding
        let minimalJSON = """
        {
          "type": "auto_compact_audit_snapshot",
          "snapshot": {}
        }
        """
        let minimalDecoded = try JSONDecoder().decode(
            IpcServerMessage.self,
            from: Data(minimalJSON.utf8)
        )
        guard case let .autoCompactAuditSnapshot(emptySnap, _) = minimalDecoded else {
            return XCTFail("Expected .autoCompactAuditSnapshot for minimal payload")
        }
        XCTAssertEqual(emptySnap, .empty(windowDays: 14))

        // Client IPC encoding
        let getObj = try encodeClientToObject(.autoCompactAuditGet(windowDays: 30, limit: 50))
        XCTAssertEqual(getObj["type"] as? String, "auto_compact_audit_get")
        XCTAssertEqual(getObj["windowDays"] as? Int, 30)
        XCTAssertEqual(getObj["limit"] as? Int, 50)

        let clearObj = try encodeClientToObject(.autoCompactAuditClear)
        XCTAssertEqual(clearObj["type"] as? String, "auto_compact_audit_clear")
    }

    func testWorkWaveDecodesReferencedRepoRoots() throws {
        let withRootsJSON = """
        {
          "id": "w-multi-repo",
          "mode": "single_turn",
          "title": "跨仓修复",
          "summary": "",
          "userPrompt": "",
          "agentTypes": ["pi"],
          "startedAt": 1765000000000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "static_only",
          "actionCount": 1,
          "mutationCount": 1,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": [],
          "inspectedFiles": [],
          "primarySessionId": "s-1",
          "dominantPhase": "editing",
          "microSteps": [],
          "workers": [],
          "referencedRepoRoots": ["/Users/dev/repoA", "/Users/dev/repoB"]
        }
        """
        let waveWithRoots = try JSONDecoder().decode(WorkWave.self, from: Data(withRootsJSON.utf8))
        XCTAssertEqual(waveWithRoots.referencedRepoRoots, ["/Users/dev/repoA", "/Users/dev/repoB"])

        let withoutRootsJSON = withRootsJSON.replacingOccurrences(
            of: ",\n  \"referencedRepoRoots\": [\"/Users/dev/repoA\", \"/Users/dev/repoB\"]",
            with: ""
        )
        let waveWithoutRoots = try JSONDecoder().decode(WorkWave.self, from: Data(withoutRootsJSON.utf8))
        XCTAssertNil(waveWithoutRoots.referencedRepoRoots)
    }

    func testPulseStoreAutoCompactAuditStateAndActions() throws {
        let recorder = IpcRecorder()
        let (store, _, _) = makeIsolatedStore(recorder: recorder)

        XCTAssertNil(store.autoCompactAudit)
        XCTAssertEqual(store.autoCompactAuditWindowDays, 14)

        store.refreshAutoCompactAudit(windowDays: 30, limit: 40)
        XCTAssertTrue(store.isAutoCompactAuditLoading)
        XCTAssertEqual(store.autoCompactAuditWindowDays, 30)
        guard case let .autoCompactAuditGet(wDays, limit)? = recorder.snapshot().last else {
            return XCTFail("Expected .autoCompactAuditGet")
        }
        XCTAssertEqual(wDays, 30)
        XCTAssertEqual(limit, 40)

        let snap = AutoCompactAuditSnapshot(
            schemaVersion: 1,
            generatedAt: 1_765_000_999_000,
            windowDays: 30,
            summary: AutoCompactAuditSummary(
                windowDays: 30,
                totalTriggered: 3,
                succeededCount: 2,
                failedCount: 0,
                timedOutCount: 1,
                skippedCount: 1,
                circuitBrokenCount: 0,
                totalReclaimedTokens: 640_000,
                averageReclaimedRatio: 0.64,
                averageDurationMs: 32_000,
                lastAttemptAt: 1_765_000_900_000
            ),
            records: [
                AutoCompactAuditRecord(
                    id: "r1",
                    ts: 1_765_000_900_000,
                    sessionId: "s1",
                    agentType: "pi",
                    projectName: "agentBuild",
                    externalTaskIdentifier: "TRA-2133",
                    outcome: .succeeded,
                    tokensBefore: 460_000,
                    tokensAfter: 140_000,
                    reclaimedTokens: 320_000,
                    reclaimedRatio: 0.70,
                    durationMs: 28_000
                )
            ]
        )
        store.applyAutoCompactAuditSnapshot(snap)
        XCTAssertFalse(store.isAutoCompactAuditLoading)
        XCTAssertEqual(store.autoCompactAudit, snap)

        let emptySnap = AutoCompactAuditSnapshot.empty(windowDays: 14)
        store.handle(.autoCompactAuditSnapshot(snapshot: emptySnap, ts: 1_765_001_000_000))
        XCTAssertEqual(store.autoCompactAudit, emptySnap)
        XCTAssertEqual(store.autoCompactAuditWindowDays, 14)

        store.clearAutoCompactAudit()
        guard case .autoCompactAuditClear? = recorder.snapshot().last else {
            return XCTFail("Expected .autoCompactAuditClear")
        }
    }

    func testAutoCompactAuditSubsectionRendersOffscreenAndFormatsCopy() throws {
        let (store, _, _) = makeIsolatedStore()
        store.handle(.contextPolicySnapshot(makeSampleSnapshot()))

        // Empty state render
        let emptyRenderer = ImageRenderer(
            content: ContextPolicySectionView(store: store)
                .padding(20)
                .frame(width: 720)
                .background(VigilSettingsTheme.contentBackground)
                .environment(\.colorScheme, .dark)
        )
        emptyRenderer.scale = 1.0
        XCTAssertNotNil(emptyRenderer.cgImage)

        // Populated state render & formatting helpers
        let populated = AutoCompactAuditSnapshot(
            schemaVersion: 1,
            generatedAt: 1_765_000_999_000,
            windowDays: 14,
            summary: AutoCompactAuditSummary(
                windowDays: 14,
                totalTriggered: 6,
                succeededCount: 5,
                failedCount: 0,
                timedOutCount: 1,
                skippedCount: 2,
                circuitBrokenCount: 1,
                totalReclaimedTokens: 1_200_000,
                averageReclaimedRatio: 0.72,
                averageDurationMs: 48_000,
                lastAttemptAt: 1_765_000_900_000
            ),
            records: [
                AutoCompactAuditRecord(
                    id: "a1",
                    ts: 1_765_000_900_000,
                    sessionId: "s1",
                    agentType: "pi",
                    projectName: "agentBuild",
                    externalTaskIdentifier: "TRA-2133",
                    outcome: .succeeded,
                    tokensBefore: 460_000,
                    tokensAfter: 130_000,
                    reclaimedTokens: 330_000,
                    reclaimedRatio: 0.72,
                    durationMs: 48_000
                ),
                AutoCompactAuditRecord(
                    id: "a2",
                    ts: 1_765_000_800_000,
                    sessionId: "s2",
                    agentType: "pi",
                    projectName: "agentBuild",
                    outcome: .circuitBroken,
                    circuitReason: "floor_saturated"
                ),
                AutoCompactAuditRecord(
                    id: "a3",
                    ts: 1_765_000_700_000,
                    sessionId: "s3",
                    agentType: "pi",
                    projectName: "agentBuild",
                    outcome: .skipped,
                    skipReason: "insufficient_growth"
                ),
            ]
        )
        store.applyAutoCompactAuditSnapshot(populated)

        let populatedRenderer = ImageRenderer(
            content: AutoCompactAuditSubsection(store: store)
                .frame(width: 720)
                .background(VigilSettingsTheme.groupBackground)
                .environment(\.colorScheme, .dark)
        )
        populatedRenderer.scale = 1.0
        XCTAssertNotNil(populatedRenderer.cgImage)

        XCTAssertEqual(
            AutoCompactAuditSubsection.summaryLine(for: populated),
            "近 14 天触发 6 次 · 成功 5 · 失败/超时 1 · 省回 1.2M token"
        )
        XCTAssertEqual(
            AutoCompactAuditSubsection.summaryLine(for: .empty(windowDays: 14)),
            "近 14 天暂无无头自动整理记录"
        )
        XCTAssertEqual(
            AutoCompactAuditSubsection.formatCompactEffect(populated.records[0]),
            "460K → 130K (-72%)"
        )
        XCTAssertEqual(
            AutoCompactAuditSubsection.friendlyReasonText("floor_saturated"),
            "压缩收益过低已熔断"
        )
        XCTAssertEqual(
            AutoCompactAuditSubsection.friendlyReasonText("insufficient_growth"),
            "净增长未达阈值"
        )
        XCTAssertEqual(
            AutoCompactAuditSubsection.friendlyReasonText("cooldown"),
            "冷却期内暂缓整理"
        )
        XCTAssertEqual(
            AutoCompactAuditSubsection.friendlyReasonText("repeated_failure"),
            "连续失败已熔断"
        )
    }

    func testAutoCompactAuditTriggerSourceBadges() {
        let vigilAuto = AutoCompactAuditRecord(
            id: "s-vigil",
            ts: 1_765_000_900_000,
            agentType: "pi",
            triggerSource: "vigil_auto",
            outcome: .succeeded
        )
        let vigilBadge = AutoCompactAuditSubsection.triggerSourceBadge(for: vigilAuto)
        XCTAssertEqual(vigilBadge?.title, "Vigil 自动")
        XCTAssertEqual(vigilBadge?.tint, PulsePalette.emerald)
        XCTAssertEqual(vigilBadge?.fillOpacity, 0.10)

        let piNative = AutoCompactAuditRecord(
            id: "s-pi-native",
            ts: 1_765_000_800_000,
            agentType: "pi",
            triggerSource: "harness_native",
            outcome: .succeeded
        )
        let piBadge = AutoCompactAuditSubsection.triggerSourceBadge(for: piNative)
        XCTAssertEqual(piBadge?.title, "Pi 原生")
        XCTAssertEqual(piBadge?.tint, PulsePalette.sky)
        XCTAssertEqual(piBadge?.fillOpacity, 0.12)
        XCTAssertNil(AutoCompactAuditSubsection.secondaryNote(for: piNative))

        let multicaNative = AutoCompactAuditRecord(
            id: "s-multica-native",
            ts: 1_765_000_750_000,
            agentType: "Multica",
            triggerSource: "harness_native",
            outcome: .succeeded
        )
        XCTAssertEqual(
            AutoCompactAuditSubsection.triggerSourceBadge(for: multicaNative)?.title,
            "Pi 原生"
        )

        let genericNative = AutoCompactAuditRecord(
            id: "s-claude-native",
            ts: 1_765_000_700_000,
            agentType: "claude-code",
            triggerSource: "harness_native",
            outcome: .succeeded
        )
        let genericBadge = AutoCompactAuditSubsection.triggerSourceBadge(for: genericNative)
        XCTAssertEqual(genericBadge?.title, "宿主原生")
        XCTAssertEqual(genericBadge?.tint, PulsePalette.sky)
        XCTAssertEqual(genericBadge?.fillOpacity, 0.12)

        let userManual = AutoCompactAuditRecord(
            id: "s-manual",
            ts: 1_765_000_650_000,
            agentType: "pi",
            triggerSource: "user_manual",
            outcome: .succeeded
        )
        let manualBadge = AutoCompactAuditSubsection.triggerSourceBadge(for: userManual)
        XCTAssertEqual(manualBadge?.title, "手动整理")
        XCTAssertEqual(manualBadge?.tint, VigilSettingsTheme.rowDescription)
        XCTAssertEqual(manualBadge?.fillOpacity, 0.10)

        let domainManual = AutoCompactAuditRecord(
            id: "s-domain-manual",
            ts: 1_765_000_640_000,
            agentType: "pi",
            triggerSource: "manual",
            outcome: .succeeded
        )
        XCTAssertEqual(
            AutoCompactAuditSubsection.triggerSourceBadge(for: domainManual)?.title,
            "手动整理"
        )

        let unknownSource = AutoCompactAuditRecord(
            id: "s-unknown",
            ts: 1_765_000_600_000,
            agentType: "pi",
            triggerSource: "future_source",
            outcome: .succeeded
        )
        XCTAssertNil(AutoCompactAuditSubsection.triggerSourceBadge(for: unknownSource))
    }
}
