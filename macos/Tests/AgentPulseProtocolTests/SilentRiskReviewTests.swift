import AppKit
import SwiftUI
import XCTest
@testable import AgentPulseNotch

final class SilentRiskReviewTests: XCTestCase {
    // MARK: - 1. Protocol Decoding

    func testWorkWaveDecodesSilentRiskAndDefaultsNilWhenOmitted() throws {
        let withSilentRiskJSON = """
        {
          "id": "wave-risk-1",
          "mode": "single_turn",
          "title": "重构支付回调与测试",
          "summary": "已完成重构并跑通部分单测",
          "userPrompt": "优化支付回调并补充测试",
          "agentTypes": ["codex"],
          "startedAt": 1759260000000,
          "endedAt": 1759260030000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "watch",
          "evidenceLevel": "verified_pass",
          "actionCount": 8,
          "mutationCount": 3,
          "verifyPassCount": 1,
          "verifyFailCount": 0,
          "touchedFiles": ["src/api.ts", "tests/api.test.ts", "src/utils.ts"],
          "inspectedFiles": [],
          "primarySessionId": "sess-risk-1",
          "dominantPhase": "verifying",
          "microSteps": [],
          "workers": [],
          "silentRisk": {
            "findings": [
              {
                "code": "public_contract_change",
                "severity": "high",
                "filePath": "src/api.ts",
                "line": 42,
                "label": "改公共签名",
                "detail": "导出的 handlePayment 参数新增必选参数 currency",
                "snippet": "export function handlePayment(id: string, currency: string)"
              },
              {
                "code": "test_assertion_weakened",
                "severity": "medium",
                "filePath": "tests/api.test.ts",
                "label": "删减断言",
                "detail": "移除了 1 条状态码断言"
              }
            ],
            "highCount": 1,
            "mediumCount": 1,
            "focusReviewFiles": ["src/api.ts", "tests/api.test.ts"],
            "summary": "发现 1 项高危签名变更与 1 项断言弱化，建议优先复核 2 个文件"
          }
        }
        """

        let decoder = JSONDecoder()
        let decoded = try decoder.decode(WorkWave.self, from: Data(withSilentRiskJSON.utf8))
        let report = try XCTUnwrap(decoded.silentRisk)
        XCTAssertTrue(report.hasFindings)
        XCTAssertTrue(report.hasHighRisk)
        XCTAssertEqual(report.highCount, 1)
        XCTAssertEqual(report.mediumCount, 1)
        XCTAssertEqual(report.focusReviewFiles, ["src/api.ts", "tests/api.test.ts"])
        XCTAssertEqual(report.findings.count, 2)
        XCTAssertTrue(report.findings[0].isHigh)
        XCTAssertEqual(report.findings[0].line, 42)
        XCTAssertEqual(report.findings[0].snippet, "export function handlePayment(id: string, currency: string)")
        XCTAssertFalse(report.findings[1].isHigh)
        XCTAssertNil(report.findings[1].line)

        let withoutSilentRiskJSON = """
        {
          "id": "wave-legacy-1",
          "mode": "single_turn",
          "title": "普通改动",
          "summary": "已完成",
          "userPrompt": "修个文案",
          "agentTypes": ["claude"],
          "startedAt": 1759260000000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "verified_pass",
          "actionCount": 2,
          "mutationCount": 1,
          "verifyPassCount": 1,
          "verifyFailCount": 0,
          "touchedFiles": [],
          "inspectedFiles": [],
          "primarySessionId": "sess-legacy",
          "dominantPhase": "verifying",
          "microSteps": [],
          "workers": []
        }
        """

        let legacyWave = try decoder.decode(WorkWave.self, from: Data(withoutSilentRiskJSON.utf8))
        XCTAssertNil(legacyWave.silentRisk)
    }

    // MARK: - 2. 20/80 Bucketing & Path Normalization

    func testBucketerOrdersFocusFilesByPriorityAndNormalizesPaths() {
        let changes = [
            FileChangeSummary(path: "src/routine1.ts", addedLines: 10, removedLines: 2),
            FileChangeSummary(path: "./src/tests/pay.test.ts", addedLines: 4, removedLines: 6),
            FileChangeSummary(path: "src/routine2.ts", addedLines: 3, removedLines: 1),
            FileChangeSummary(path: "  ./src/core/contract.ts ", addedLines: 12, removedLines: 3),
            FileChangeSummary(path: "src/extra/silent.ts", addedLines: 5, removedLines: 2),
        ]

        let report = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "test_assertion_weakened",
                    severity: "medium",
                    filePath: "src/tests/pay.test.ts",
                    line: 18,
                    label: "删减断言",
                    detail: "跳过了一个边界用例"
                ),
                SilentRiskFinding(
                    code: "error_or_check_suppressed",
                    severity: "medium",
                    filePath: "src\\core\\contract.ts",
                    line: 90,
                    label: "吞异常",
                    detail: "空 catch 块"
                ),
                SilentRiskFinding(
                    code: "public_contract_change",
                    severity: "high",
                    filePath: "src/core/contract.ts",
                    line: 14,
                    label: "改公共签名",
                    detail: "修改了对外 export 接口"
                ),
                SilentRiskFinding(
                    code: "config_or_guard_modified",
                    severity: "medium",
                    filePath: "./src/extra/silent.ts",
                    line: 7,
                    label: "改配置护栏",
                    detail: "放宽超时阈值"
                ),
            ],
            highCount: 1,
            mediumCount: 3,
            focusReviewFiles: ["src/core/contract.ts", "src\\tests\\pay.test.ts"],
            summary: "建议重点复核 2 个核心文件"
        )

        let partitioned = SilentRiskReviewBucketer.partition(changes: changes, report: report)

        // Focus files ordered by focusReviewFiles index first, then remaining files with findings
        XCTAssertEqual(
            partitioned.focusFiles.map(\.path),
            [
                "  ./src/core/contract.ts ",
                "./src/tests/pay.test.ts",
                "src/extra/silent.ts",
            ]
        )

        // Routine files keep original order
        XCTAssertEqual(
            partitioned.routineFiles.map(\.path),
            ["src/routine1.ts", "src/routine2.ts"]
        )

        // Findings grouped by normalized path and sorted with high severity first
        let contractFindings = partitioned.findingsByPath["src/core/contract.ts"]
        XCTAssertEqual(contractFindings?.count, 2)
        XCTAssertEqual(contractFindings?.first?.severity, "high")
        XCTAssertEqual(contractFindings?.last?.severity, "medium")
    }

    func testBucketerHandlesNilAndEmptyReportGracefully() {
        let changes = [
            FileChangeSummary(path: "src/a.swift", addedLines: 5, removedLines: 1),
            FileChangeSummary(path: "src/b.swift", addedLines: 2, removedLines: 0),
        ]

        let nilPartitioned = SilentRiskReviewBucketer.partition(changes: changes, report: nil)
        XCTAssertTrue(nilPartitioned.focusFiles.isEmpty)
        XCTAssertEqual(nilPartitioned.routineFiles, changes)
        XCTAssertTrue(nilPartitioned.findingsByPath.isEmpty)

        let emptyReport = SilentRiskReport(findings: [], highCount: 0, mediumCount: 0, focusReviewFiles: [], summary: "")
        let emptyPartitioned = SilentRiskReviewBucketer.partition(changes: changes, report: emptyReport)
        XCTAssertTrue(emptyPartitioned.focusFiles.isEmpty)
        XCTAssertEqual(emptyPartitioned.routineFiles, changes)
        XCTAssertTrue(emptyPartitioned.findingsByPath.isEmpty)
    }

    // MARK: - 3. Offscreen SwiftUI Rendering Smoke Tests

    @MainActor
    func testWaveCodeChangesSectionAndWaveCardRenderOffscreenWithAndWithoutSilentRisk() {
        let changes = [
            FileChangeSummary(path: "src/core/contract.ts", addedLines: 18, removedLines: 4, symbols: ["chargeOrder"]),
            FileChangeSummary(path: "tests/order.test.ts", addedLines: 2, removedLines: 8, symbols: ["testCharge"]),
            FileChangeSummary(path: "src/ui/badge.ts", addedLines: 6, removedLines: 1, symbols: ["Badge"]),
            FileChangeSummary(path: "src/ui/helper.ts", addedLines: 4, removedLines: 0),
        ]

        let report = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "public_contract_change",
                    severity: "high",
                    filePath: "src/core/contract.ts",
                    line: 25,
                    label: "改公共签名",
                    detail: "chargeOrder 新增必填字段 idempotencyKey"
                ),
                SilentRiskFinding(
                    code: "test_assertion_weakened",
                    severity: "medium",
                    filePath: "tests/order.test.ts",
                    line: 48,
                    label: "删减断言",
                    detail: "删除了金额校验 expect"
                ),
            ],
            highCount: 1,
            mediumCount: 1,
            focusReviewFiles: ["src/core/contract.ts", "tests/order.test.ts"],
            summary: "1 项高危签名变更 · 1 项断言删减"
        )

        // 1) Split 20/80 bucket mode (verified + active inline diff callout strip)
        let splitView = WaveCodeChangesSection(
            sourceChanges: changes,
            isFocusCard: false,
            isWaveRunning: false,
            overrideExpanded: .constant(nil),
            showAll: .constant(false),
            workspaceCwd: "/tmp",
            selectedDiffPath: .constant("src/core/contract.ts"),
            silentRisk: report,
            isVerifiedDelivery: true
        )
        .frame(width: 440)
        .padding(8)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let splitRenderer = ImageRenderer(content: splitView)
        splitRenderer.scale = 2.0
        XCTAssertNotNil(splitRenderer.cgImage)

        // 2) Unverified split bucket mode
        let unverifiedSplitView = WaveCodeChangesSection(
            sourceChanges: changes,
            isFocusCard: true,
            isWaveRunning: false,
            overrideExpanded: .constant(true),
            showAll: .constant(false),
            silentRisk: report,
            isVerifiedDelivery: false
        )
        .frame(width: 440)
        .padding(8)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let unverifiedRenderer = ImageRenderer(content: unverifiedSplitView)
        unverifiedRenderer.scale = 2.0
        XCTAssertNotNil(unverifiedRenderer.cgImage)

        // 3) Clean fallback mode (no silent risk)
        let cleanView = WaveCodeChangesSection(
            sourceChanges: changes,
            isFocusCard: true,
            isWaveRunning: false,
            overrideExpanded: .constant(nil),
            showAll: .constant(false),
            silentRisk: nil
        )
        .frame(width: 440)
        .padding(8)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let cleanRenderer = ImageRenderer(content: cleanView)
        cleanRenderer.scale = 2.0
        XCTAssertNotNil(cleanRenderer.cgImage)

        // 4) Full WaveCard integration render with silentRisk
        let suiteName = "SilentRiskReviewTests.Render.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-silent-risk-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
        let wave = WorkWave(
            id: "wave-silent-risk-render",
            mode: .singleTurn,
            title: "完成风控分桶",
            summary: "已修改 4 个文件并通过测试",
            decisionNote: nil,
            userPrompt: "修改支付接口并跑通单测",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: 1_759_260_045_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: .watch,
            evidenceLevel: .verifiedPass,
            actionCount: 8,
            mutationCount: 4,
            verifyPassCount: 1,
            verifyFailCount: 0,
            touchedFiles: changes.map(\.path),
            inspectedFiles: [],
            primarySessionId: "sess-sr-1",
            primaryTurnId: "turn-1",
            turnNumber: 1,
            dominantPhase: .verifying,
            microSteps: [],
            cacheHit: nil,
            workers: [],
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: changes,
            subagents: nil,
            currentStepStartedAt: nil,
            currentStepLabel: nil,
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: DeliveryReceipt(
                verdict: "verified_pass",
                summary: "所有测试通过",
                mutatedSourceFiles: 4
            ),
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            multicaIssue: nil,
            hasAiNarrative: false,
            liveTelemetry: nil,
            sessionHygiene: nil,
            silentRisk: report
        )

        let cardView = WaveCard(store: store, wave: wave, isFocusCard: false)
            .frame(width: 460)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let cardRenderer = ImageRenderer(content: cardView)
        cardRenderer.scale = 2.0
        XCTAssertNotNil(cardRenderer.cgImage)
    }
}
