import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class ContractConflictUITests: XCTestCase {

    // MARK: - Helpers

    @MainActor
    private func makeIsolatedStore() -> PulseStore {
        let suiteName = "ContractConflictUITests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(
            socketPath: "/tmp/vigil-contract-conflict-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    // MARK: - 1. Tolerant JSON Decoding

    func testWorkWaveAndWorkspaceSummaryDecodeContractConflictsAndDefaultNilWhenAbsent() throws {
        let decoder = JSONDecoder()

        let fullPayloadJSON = """
        {
          "id": "ws-1",
          "projectName": "agentBuild",
          "cwd": "/Users/dev/work/agentBuild",
          "contractConflicts": [
            {
              "id": "cc-1",
              "producerFilePath": "src/domain/types.ts",
              "producerFileName": "types.ts",
              "symbolName": "fetchUser",
              "kind": "required_param_added",
              "signatureDelta": "fetchUser(id) → fetchUser(id, opts)",
              "consumerFilePath": "src/ui/ProfileCard.tsx",
              "consumerFileName": "ProfileCard.tsx",
              "consumerLine": 42,
              "siblingWorkspaceId": "ws-2",
              "siblingWorkspaceName": "feat-profile",
              "siblingBranch": "feat/profile",
              "producerAgentLabel": "Claude",
              "consumerAgentLabel": "Codex",
              "syncPrompt": "请同步更新接口调用：fetchUser(id, opts)"
            }
          ],
          "waves": [
            {
              "id": "wave-1",
              "mode": "single_turn",
              "title": "修改用户查询签名",
              "summary": "已更新接口定义",
              "userPrompt": "给 fetchUser 加必填配置参数",
              "agentTypes": ["claude"],
              "startedAt": 1759260000000,
              "isRunning": false,
              "contractConflicts": [
                {
                  "producerFilePath": "src/domain/types.ts",
                  "symbolName": "fetchUser",
                  "kind": "future_contract_kind",
                  "signatureDelta": "fetchUser(id) → fetchUser(id, opts)",
                  "consumerFilePath": "src/ui/ProfileCard.tsx",
                  "syncPrompt": "同步更新 fetchUser 调用"
                }
              ]
            }
          ]
        }
        """

        let workspace = try decoder.decode(WorkspaceSummary.self, from: Data(fullPayloadJSON.utf8))
        let wsConflicts = try XCTUnwrap(workspace.contractConflicts)
        XCTAssertEqual(wsConflicts.count, 1)
        let fullConflict = wsConflicts[0]
        XCTAssertEqual(fullConflict.id, "cc-1")
        XCTAssertEqual(fullConflict.producerFilePath, "src/domain/types.ts")
        XCTAssertEqual(fullConflict.producerFileName, "types.ts")
        XCTAssertEqual(fullConflict.symbolName, "fetchUser")
        XCTAssertEqual(fullConflict.kind, "required_param_added")
        XCTAssertEqual(fullConflict.signatureDelta, "fetchUser(id) → fetchUser(id, opts)")
        XCTAssertEqual(fullConflict.consumerFilePath, "src/ui/ProfileCard.tsx")
        XCTAssertEqual(fullConflict.consumerFileName, "ProfileCard.tsx")
        XCTAssertEqual(fullConflict.consumerLine, 42)
        XCTAssertEqual(fullConflict.siblingWorkspaceId, "ws-2")
        XCTAssertEqual(fullConflict.siblingWorkspaceName, "feat-profile")
        XCTAssertEqual(fullConflict.siblingBranch, "feat/profile")
        XCTAssertEqual(fullConflict.producerAgentLabel, "Claude")
        XCTAssertEqual(fullConflict.consumerAgentLabel, "Codex")
        XCTAssertEqual(fullConflict.syncPrompt, "请同步更新接口调用：fetchUser(id, opts)")

        let wave = try XCTUnwrap(workspace.waves.first)
        let waveConflicts = try XCTUnwrap(wave.contractConflicts)
        XCTAssertEqual(waveConflicts.count, 1)
        let minimalConflict = waveConflicts[0]
        XCTAssertFalse(minimalConflict.id.isEmpty)
        XCTAssertEqual(minimalConflict.producerFileName, "types.ts")
        XCTAssertEqual(minimalConflict.consumerFileName, "ProfileCard.tsx")
        XCTAssertEqual(minimalConflict.kind, "future_contract_kind")
        XCTAssertNil(minimalConflict.consumerLine)
        XCTAssertNil(minimalConflict.siblingBranch)
        XCTAssertEqual(minimalConflict.syncPrompt, "同步更新 fetchUser 调用")

        let absentPayloadJSON = """
        {
          "id": "ws-legacy",
          "projectName": "agentBuild",
          "cwd": "/Users/dev/work/agentBuild",
          "waves": [
            {
              "id": "wave-legacy",
              "mode": "single_turn",
              "startedAt": 1759260000000,
              "isRunning": false,
              "contractConflicts": []
            }
          ]
        }
        """

        let legacyWorkspace = try decoder.decode(WorkspaceSummary.self, from: Data(absentPayloadJSON.utf8))
        XCTAssertNil(legacyWorkspace.contractConflicts)
        XCTAssertNil(legacyWorkspace.waves.first?.contractConflicts)
    }

    // MARK: - 2. Summary Formatting

    func testContractConflictBannerSummaryTextFormatting() {
        let withBranchAndLine = ContractConflictDetail(
            id: "c-1",
            producerFilePath: "src/domain/types.ts",
            producerFileName: "types.ts",
            symbolName: "fetchUser",
            kind: "required_param_added",
            signatureDelta: "fetchUser(id) → fetchUser(id, opts)",
            consumerFilePath: "src/ui/ProfileCard.tsx",
            consumerFileName: "ProfileCard.tsx",
            consumerLine: 42,
            siblingWorkspaceId: "ws-2",
            siblingWorkspaceName: "feat-profile",
            siblingBranch: "feat/profile",
            producerAgentLabel: "Claude",
            consumerAgentLabel: "Codex",
            syncPrompt: "同步调用参数"
        )
        XCTAssertEqual(
            ContractConflictBanner.summaryText(for: [withBranchAndLine]),
            "接口契约冲突 · feat/profile 改动 fetchUser(id) → fetchUser(id, opts)，影响 ProfileCard.tsx:42"
        )

        let withAgentAndNoLine = ContractConflictDetail(
            id: "c-2",
            producerFilePath: "src/api/client.ts",
            producerFileName: "client.ts",
            symbolName: "ClientOptions",
            kind: "member_made_required",
            signatureDelta: "ClientOptions.timeout?: number → timeout: number",
            consumerFilePath: "src/app/runner.ts",
            consumerFileName: "runner.ts",
            consumerLine: nil,
            siblingWorkspaceId: nil,
            siblingWorkspaceName: nil,
            siblingBranch: nil,
            producerAgentLabel: "Claude",
            consumerAgentLabel: "Codex",
            syncPrompt: "补充 timeout 字段"
        )
        XCTAssertEqual(
            ContractConflictBanner.summaryText(for: [withAgentAndNoLine]),
            "接口契约冲突 · Claude 改动 ClientOptions.timeout?: number → timeout: number，影响 runner.ts"
        )

        XCTAssertEqual(
            ContractConflictBanner.summaryText(for: [withBranchAndLine, withAgentAndNoLine]),
            "接口契约冲突 · feat/profile 改动 fetchUser(id) → fetchUser(id, opts)，影响 ProfileCard.tsx:42（共 2 处）"
        )
        XCTAssertEqual(ContractConflictBanner.summaryText(for: []), "")
    }

    // MARK: - 3. Offscreen ImageRenderer & Compact Height

    @MainActor
    func testContractConflictBannerRendersCompactlyOffscreen() throws {
        let conflict = ContractConflictDetail(
            id: "c-render",
            producerFilePath: "src/domain/types.ts",
            producerFileName: "types.ts",
            symbolName: "fetchUser",
            kind: "required_param_added",
            signatureDelta: "fetchUser(id) → fetchUser(id, opts)",
            consumerFilePath: "src/ui/ProfileCard.tsx",
            consumerFileName: "ProfileCard.tsx",
            consumerLine: 42,
            siblingWorkspaceId: "ws-2",
            siblingWorkspaceName: "feat-profile",
            siblingBranch: "feat/profile",
            producerAgentLabel: "Claude",
            consumerAgentLabel: "Codex",
            syncPrompt: "请同步更新 fetchUser(id, opts) 调用"
        )

        let banner = ContractConflictBanner(
            conflicts: [conflict],
            onCopySyncPrompt: { _ in }
        )
        .frame(width: 520)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: banner)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage, "ContractConflictBanner 应能离屏渲染为 CGImage")
        let logicalHeight = CGFloat(cgImage.height) / renderer.scale
        XCTAssertGreaterThan(cgImage.width, 0)
        XCTAssertLessThanOrEqual(logicalHeight, 56, "ContractConflictBanner 高度应保持紧凑（<= 56pt）")
    }

    // MARK: - 4. M10.1 AST Test Tampering Display & WaveCard Integration

    @MainActor
    func testTestTamperingDetailAndLocationFlowIntoWarningAndPrompt() throws {
        let finding = SilentRiskFinding(
            code: "test_assertion_weakened",
            severity: "high",
            filePath: "tests/pay.test.ts",
            line: 42,
            label: "断言被改弱",
            detail: "测试断言强度降级：toBe(128.5) → toBeDefined()"
        )

        let warningSummary = try XCTUnwrap(WaveCard.testTamperingWarningSummary(for: [finding]))
        XCTAssertEqual(warningSummary, "pay.test.ts · 测试断言强度降级：toBe(128.5) → toBeDefined()")
        XCTAssertFalse(warningSummary.contains("tests/pay.test.ts"))
        XCTAssertFalse(warningSummary.contains(":42"))

        let prompt = try XCTUnwrap(SilentRiskFixPromptBuilder.build(findings: [finding], waveTitle: "修复支付测试"))
        XCTAssertTrue(prompt.contains("tests/pay.test.ts:L42"))
        XCTAssertTrue(prompt.contains("测试断言强度降级：toBe(128.5) → toBeDefined()"))

        let conflict = ContractConflictDetail(
            id: "c-wave",
            producerFilePath: "src/domain/types.ts",
            producerFileName: "types.ts",
            symbolName: "fetchUser",
            kind: "required_param_added",
            signatureDelta: "fetchUser(id) → fetchUser(id, opts)",
            consumerFilePath: "src/ui/ProfileCard.tsx",
            consumerFileName: "ProfileCard.tsx",
            consumerLine: 42,
            siblingBranch: "feat/profile",
            syncPrompt: "请同步更新接口调用：fetchUser(id, opts)"
        )

        let store = makeIsolatedStore()
        let wave = WorkWave(
            id: "wave-m10",
            mode: .singleTurn,
            title: "更新用户资料接口",
            summary: "已修改接口与测试",
            decisionNote: nil,
            userPrompt: "更新 fetchUser 签名",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: 1_759_260_020_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: .watch,
            evidenceLevel: .verifiedPass,
            actionCount: 4,
            mutationCount: 2,
            verifyPassCount: 1,
            verifyFailCount: 0,
            touchedFiles: ["tests/pay.test.ts"],
            inspectedFiles: [],
            primarySessionId: "sess-m10",
            primaryTurnId: "turn-m10",
            turnNumber: 1,
            dominantPhase: .verifying,
            microSteps: [],
            cacheHit: nil,
            workers: [],
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: [
                FileChangeSummary(path: "tests/pay.test.ts", addedLines: 1, removedLines: 1)
            ],
            subagents: nil,
            currentStepStartedAt: nil,
            currentStepLabel: nil,
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: DeliveryReceipt(
                verdict: "verified_pass",
                summary: "1 个文件已实测 · 1 项高危隐患",
                mutatedSourceFiles: 1
            ),
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: nil,
            hasAiNarrative: false,
            silentRisk: SilentRiskReport(
                findings: [finding],
                highCount: 1,
                mediumCount: 0,
                focusReviewFiles: ["tests/pay.test.ts"],
                summary: "1 项高危隐患"
            ),
            contractConflicts: [conflict]
        )

        XCTAssertEqual(WaveCard.rollbackReason(for: wave), warningSummary)

        let card = WaveCard(store: store, wave: wave, isFocusCard: true)
            .frame(width: 520)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: card)
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage)
    }

    // MARK: - 5. 卡住 / 告警波次微展色调与展开卡去重回归测试

    func testStalledAndAlertWavesNeverShowGreenCompletedPeekOrDuplicateAlertStrips() throws {
        let waveJSON = """
        {
          "id": "wave-stalled-1",
          "mode": "single_turn",
          "title": "排查取消回调",
          "summary": "正在查询主题",
          "userPrompt": "查一下订单取消回调",
          "agentTypes": ["pi"],
          "startedAt": 1000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "alert",
          "evidenceLevel": "static_only",
          "actionCount": 1,
          "mutationCount": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": [],
          "inspectedFiles": [],
          "primarySessionId": "s-stalled",
          "dominantPhase": "exploring",
          "microSteps": [],
          "workers": [
            {
              "sessionId": "s-stalled",
              "agentType": "pi",
              "roleTitle": "Pi",
              "promptSnippet": "排查取消回调",
              "liveState": "stalled",
              "isRunning": false,
              "health": "alert",
              "evidenceLevel": "static_only",
              "startedAt": 1000,
              "actionCount": 1,
              "mutationCount": 0,
              "verifyPassCount": 0,
              "verifyFailCount": 0,
              "microSteps": [],
              "touchedFiles": [],
              "inspectedFiles": [],
              "stalledDetail": "mtdev 已运行 1m 35s · 进程静默挂起 (CPU 0%)"
            }
          ],
          "activeAlertBanner": "mtdev 已运行 1m 35s · 进程静默挂起 (CPU 0%)",
          "activeGuardrail": {
            "code": "stalled",
            "severity": "red",
            "proactiveBanner": "命令卡住",
            "reason": "mtdev 已运行 1m 35s · 进程静默挂起 (CPU 0%)",
            "steeringPrompt": "请中断卡住的 mtdev 并换用带超时参数的查询"
          }
        }
        """
        let stalledWave = try JSONDecoder().decode(WorkWave.self, from: Data(waveJSON.utf8))

        // 1. 微展色调必须是 .failed（红色告警），绝不是 .success（已完成绿灯）
        XCTAssertEqual(PulseStore.resolvedCompletionPeekTone(for: stalledWave), .failed)

        // 2. 微展副标题必须显式展示卡住原因，绝不可伪装为「已完成」
        let subtitle = CompletionPeekFormatter.formatSubtitle(wave: stalledWave)
        XCTAssertTrue(subtitle.contains("卡住"), "卡住波次微展副标题应标明卡住，实得: \(subtitle)")
        XCTAssertFalse(subtitle.contains("已完成"), "卡住波次微展绝不可显示已完成，实得: \(subtitle)")

        // 3. 展开卡中当 UnifiedAlertPanel 已渲染卡住红框时，fallbackFinishedAlertStrip 必须让位去重
        XCTAssertTrue(WaveCard.shouldShowUnifiedRunningAlerts(for: stalledWave))
        XCTAssertNil(WaveCard.resolveFinishedAlertStripContent(wave: stalledWave))
    }

    // MARK: - 6. 绝对路径 codeChanges 与相对路径 SilentRiskReport 分桶对齐回归测试

    func testSilentRiskBucketerMatchesAbsoluteChangePathAgainstRelativeFindingPath() {
        let absTestPath = "/Users/dev/m10-demo/tests/pricing.test.ts"
        let absCleanPath = "/Users/dev/m10-demo/src/helper.ts"
        let changes = [
            FileChangeSummary(path: absCleanPath, addedLines: 2, removedLines: 0),
            FileChangeSummary(path: absTestPath, addedLines: 2, removedLines: 4)
        ]
        let report = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "test_assertion_weakened",
                    severity: "high",
                    filePath: "tests/pricing.test.ts",
                    line: 7,
                    label: "断言被改弱",
                    detail: "测试断言强度降级：toBe(108) → toBeDefined()"
                )
            ],
            highCount: 1,
            mediumCount: 0,
            focusReviewFiles: ["tests/pricing.test.ts"],
            summary: "含 1 处高风险隐患待复核"
        )

        let partitioned = SilentRiskReviewBucketer.partition(changes: changes, report: report)
        XCTAssertEqual(partitioned.focusFiles.map(\.path), [absTestPath])
        XCTAssertEqual(partitioned.routineFiles.map(\.path), [absCleanPath])
        XCTAssertEqual(
            partitioned.findingsByPath[SilentRiskReviewBucketer.normalizePath(absTestPath)]?.first?.code,
            "test_assertion_weakened"
        )
    }
}
