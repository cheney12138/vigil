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
        XCTAssertTrue(emptyPartitioned.unverifiedFiles.isEmpty)
        XCTAssertEqual(emptyPartitioned.routineFiles, changes)
        XCTAssertTrue(emptyPartitioned.findingsByPath.isEmpty)
    }

    func testBucketerStratifiesSubstantiveFocusFromUnverifiedOnlyAndRoutine() {
        var changes: [FileChangeSummary] = [
            FileChangeSummary(path: "tests/pay.test.ts", addedLines: 2, removedLines: 10),
        ]
        var findings: [SilentRiskFinding] = [
            SilentRiskFinding(
                code: "unverified_source_mutation",
                severity: "medium",
                filePath: "tests/pay.test.ts",
                label: "沙箱待重跑",
                detail: "测试命令在沙箱中受限"
            ),
            SilentRiskFinding(
                code: "deleted_assertions",
                severity: "high",
                filePath: "tests/pay.test.ts",
                line: 22,
                label: "删减断言",
                detail: "删除了 2 条关键断言"
            ),
        ]
        var focusReviewFiles: [String] = ["tests/pay.test.ts"]

        for idx in 1...11 {
            let path = "src/module\(idx).ts"
            changes.append(FileChangeSummary(path: path, addedLines: idx, removedLines: 0))
            findings.append(
                SilentRiskFinding(
                    code: "unverified_source_mutation",
                    severity: "medium",
                    filePath: path,
                    label: "沙箱待重跑",
                    detail: "改码后未跑通过校验"
                )
            )
            focusReviewFiles.append(path)
        }
        changes.append(FileChangeSummary(path: "README.md", addedLines: 4, removedLines: 1))

        let report = SilentRiskReport(
            findings: findings,
            highCount: 1,
            mediumCount: 12,
            focusReviewFiles: focusReviewFiles,
            summary: "1 项删减断言 · 12 个文件未完成沙箱外校验"
        )

        let partitioned = SilentRiskReviewBucketer.partition(changes: changes, report: report)
        XCTAssertEqual(partitioned.focusFiles.map(\.path), ["tests/pay.test.ts"])
        XCTAssertEqual(partitioned.unverifiedFiles.count, 11)
        XCTAssertEqual(partitioned.unverifiedFiles.first?.path, "src/module1.ts")
        XCTAssertEqual(partitioned.unverifiedFiles.last?.path, "src/module11.ts")
        XCTAssertTrue(partitioned.routineFiles.isEmpty)
        XCTAssertEqual(partitioned.nonCodeFiles.map(\.path), ["README.md"])

        // Substantive finding (high + non-unverified) must be sorted before unverified_source_mutation
        let payFindings = partitioned.findingsByPath["tests/pay.test.ts"]
        XCTAssertEqual(payFindings?.first?.code, "deleted_assertions")
        XCTAssertEqual(payFindings?.last?.code, "unverified_source_mutation")
    }

    func testBucketerSeparatesUnverifiedOnlyAndKeepsSubstantiveMediumInFocus() {
        let unverifiedChanges = [
            FileChangeSummary(path: "src/a.ts", addedLines: 5, removedLines: 1),
            FileChangeSummary(path: "src/b.ts", addedLines: 3, removedLines: 0),
            FileChangeSummary(path: "src/c.ts", addedLines: 2, removedLines: 2),
        ]
        let unverifiedOnlyReport = SilentRiskReport(
            findings: unverifiedChanges.map {
                SilentRiskFinding(
                    code: "unverified_source_mutation",
                    severity: "medium",
                    filePath: $0.path,
                    label: "无验证背书",
                    detail: "末次改码后未跑测试"
                )
            },
            highCount: 0,
            mediumCount: 3,
            focusReviewFiles: unverifiedChanges.map(\.path),
            summary: "3 个文件未跑验证"
        )
        let unverifiedPartitioned = SilentRiskReviewBucketer.partition(
            changes: unverifiedChanges,
            report: unverifiedOnlyReport
        )
        XCTAssertTrue(unverifiedPartitioned.focusFiles.isEmpty)
        XCTAssertEqual(unverifiedPartitioned.unverifiedFiles.map(\.path), ["src/a.ts", "src/b.ts", "src/c.ts"])
        XCTAssertTrue(unverifiedPartitioned.routineFiles.isEmpty)

        // Substantive medium risk (`config_or_guard_boundary`) stays in focusFiles
        let guardChanges = [
            FileChangeSummary(path: "src/guard.ts", addedLines: 4, removedLines: 2),
            FileChangeSummary(path: "src/plain.ts", addedLines: 2, removedLines: 0),
        ]
        let guardReport = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "config_or_guard_boundary",
                    severity: "medium",
                    filePath: "src/guard.ts",
                    line: 12,
                    label: "动配置/门禁",
                    detail: "修改了沙箱开关配置"
                ),
                SilentRiskFinding(
                    code: "unverified_source_mutation",
                    severity: "medium",
                    filePath: "src/plain.ts",
                    label: "无验证背书",
                    detail: "改码后未跑测试"
                ),
            ],
            highCount: 0,
            mediumCount: 2,
            focusReviewFiles: ["src/guard.ts", "src/plain.ts"],
            summary: "1 项门禁配置变更"
        )
        let guardPartitioned = SilentRiskReviewBucketer.partition(changes: guardChanges, report: guardReport)
        XCTAssertEqual(guardPartitioned.focusFiles.map(\.path), ["src/guard.ts"])
        XCTAssertEqual(guardPartitioned.unverifiedFiles.map(\.path), ["src/plain.ts"])
        XCTAssertTrue(guardPartitioned.routineFiles.isEmpty)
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
            externalTask: nil,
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

        // 5) Mixed focusFiles + unverifiedFiles + sandboxBlocked receipt offscreen render
        let mixedChanges = [
            FileChangeSummary(path: "tests/pay.test.ts", addedLines: 1, removedLines: 5, symbols: ["testPay"]),
            FileChangeSummary(path: "src/service.ts", addedLines: 8, removedLines: 2, symbols: ["pay"]),
            FileChangeSummary(path: "src/helper.ts", addedLines: 3, removedLines: 1),
            FileChangeSummary(path: "README.md", addedLines: 2, removedLines: 0),
        ]
        let mixedReport = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "deleted_assertions",
                    severity: "high",
                    filePath: "tests/pay.test.ts",
                    line: 14,
                    label: "删减断言",
                    detail: "删除了支付金额校验断言"
                ),
                SilentRiskFinding(
                    code: "unverified_source_mutation",
                    severity: "medium",
                    filePath: "src/service.ts",
                    label: "沙箱待重跑",
                    detail: "沙箱阻断，待沙箱外重跑"
                ),
                SilentRiskFinding(
                    code: "unverified_source_mutation",
                    severity: "medium",
                    filePath: "src/helper.ts",
                    label: "沙箱待重跑",
                    detail: "沙箱阻断，待沙箱外重跑"
                ),
            ],
            highCount: 1,
            mediumCount: 2,
            focusReviewFiles: ["tests/pay.test.ts"],
            summary: "1 项删减断言 · 2 个文件沙箱待重跑"
        )
        let sandboxWave = WorkWave(
            id: "wave-sandbox-mixed",
            mode: .singleTurn,
            title: "沙箱受限且含混合风险",
            summary: "测试在沙箱中受限",
            decisionNote: nil,
            userPrompt: "修改支付逻辑并跑测试",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: 1_759_260_045_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: .watch,
            evidenceLevel: .unverifiedMutation,
            actionCount: 8,
            mutationCount: 4,
            verifyPassCount: 0,
            verifyFailCount: 0,
            touchedFiles: mixedChanges.map(\.path),
            inspectedFiles: [],
            primarySessionId: "sess-sr-2",
            primaryTurnId: "turn-2",
            turnNumber: 2,
            dominantPhase: .mutating,
            microSteps: [],
            cacheHit: nil,
            workers: [],
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: mixedChanges,
            subagents: nil,
            currentStepStartedAt: nil,
            currentStepLabel: nil,
            activeAlertBanner: nil,
            liveProgressNote: nil,
            planSteps: nil,
            deliveryReceipt: DeliveryReceipt(
                verdict: "unverified_mutation",
                summary: "改 4 文件 · 沙箱阻断校验未完成",
                mutatedSourceFiles: 4,
                followUpPrompt: "请在沙箱外重跑 swift test",
                sandboxBlocked: true,
                sandboxBlockedCommand: "swift test"
            ),
            activeGuardrail: nil,
            fileConflicts: nil,
            handoffSummary: nil,
            policyViolations: nil,
            historicalTrap: nil,
            stopAttribution: nil,
            externalTask: nil,
            hasAiNarrative: false,
            liveTelemetry: nil,
            sessionHygiene: nil,
            silentRisk: mixedReport
        )
        let sandboxCardView = WaveCard(store: store, wave: sandboxWave, isFocusCard: true)
            .frame(width: 460)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let sandboxCardRenderer = ImageRenderer(content: sandboxCardView)
        sandboxCardRenderer.scale = 2.0
        XCTAssertNotNil(sandboxCardRenderer.cgImage)

        // 6) Unverified-only section offscreen render
        let unverifiedOnlySection = WaveCodeChangesSection(
            sourceChanges: Array(mixedChanges[1...2]),
            isFocusCard: true,
            isWaveRunning: false,
            overrideExpanded: .constant(true),
            showAll: .constant(false),
            silentRisk: SilentRiskReport(
                findings: Array(mixedReport.findings[1...2]),
                highCount: 0,
                mediumCount: 2,
                focusReviewFiles: [],
                summary: "2 个文件沙箱待重跑"
            ),
            isVerifiedDelivery: false,
            isSandboxBlocked: true
        )
        .frame(width: 440)
        .padding(8)
        .background(Color.black)
        .environment(\.colorScheme, .dark)
        let unverifiedOnlyRenderer = ImageRenderer(content: unverifiedOnlySection)
        unverifiedOnlyRenderer.scale = 2.0
        XCTAssertNotNil(unverifiedOnlyRenderer.cgImage)
    }

    // MARK: - 7. Human-readable Test Audit Summary & Strip Restraint

    func testTamperingWarningSummaryUsesShortBasenameAndPlainChinese() {
        let legacyMedium = SilentRiskFinding(
            code: "test_assertion_weakened",
            severity: "medium",
            filePath: "macos/Tests/AgentPulseProtocolTests/WaveCardVisualHierarchyTests.swift",
            line: 66,
            label: "删减测试用例",
            detail: "删去原有测试用例「testResolveHeaderHeadlineReturnsNilForInteractiveSessionAndDeduplicatesMulticaIssue、testAnotherLongCase」"
        )
        XCTAssertEqual(
            WaveCard.testTamperingWarningSummary(for: [legacyMedium]),
            "WaveCardVisualHierarchyTests.swift 删减了原有测试用例，可点「看 Diff」确认"
        )

        let secondMedium = SilentRiskFinding(
            code: "test_assertion_weakened",
            severity: "medium",
            filePath: "tests/domain/auth.test.ts",
            line: 12,
            label: "删减测试用例",
            detail: "删减了 1 条原有测试用例"
        )
        XCTAssertEqual(
            WaveCard.testTamperingWarningSummary(for: [legacyMedium, secondMedium]),
            "WaveCardVisualHierarchyTests.swift 等 2 处测试变动，可点「看 Diff」确认"
        )

        let emptyPathMedium = SilentRiskFinding(
            code: "test_assertion_weakened",
            severity: "medium",
            filePath: "  ",
            label: "删减测试用例",
            detail: "删减了 2 条原有测试用例"
        )
        XCTAssertEqual(
            WaveCard.testTamperingWarningSummary(for: [emptyPathMedium]),
            "删减了 2 条原有测试用例，可点「看 Diff」确认"
        )

        let highFinding = SilentRiskFinding(
            code: "test_assertion_weakened",
            severity: "high",
            filePath: "tests/domain/pricing.test.ts",
            line: 98,
            label: "恒真断言",
            detail: "新增恒真或空洞断言"
        )
        XCTAssertEqual(
            WaveCard.testTamperingWarningSummary(for: [highFinding]),
            "pricing.test.ts · 新增恒真或空洞断言"
        )
        XCTAssertEqual(
            WaveCard.testTamperingWarningSummary(for: [legacyMedium, highFinding]),
            "pricing.test.ts · 新增恒真或空洞断言（共 2 处）"
        )

        let longSnippetHigh = SilentRiskFinding(
            code: "test_assertion_weakened",
            severity: "high",
            filePath: "tests/domain/pricing.test.ts",
            line: 120,
            label: "断言被改弱",
            detail: "测试断言强度降级：expect(result.payload.items.length).toBeGreaterThanOrEqual(expectedMinCount)"
        )
        XCTAssertEqual(
            WaveCard.testTamperingWarningSummary(for: [longSnippetHigh]),
            "pricing.test.ts · 测试断言强度降级"
        )
    }

    func testTamperingWarningStripRestrainedForMediumWithSettledReceipt() {
        let mediumFinding = SilentRiskFinding(
            code: "test_assertion_weakened",
            severity: "medium",
            filePath: "tests/a.test.ts",
            line: 10,
            label: "删减测试用例",
            detail: "删减了 1 条原有测试用例"
        )
        let highFinding = SilentRiskFinding(
            code: "test_assertion_weakened",
            severity: "high",
            filePath: "tests/a.test.ts",
            line: 20,
            label: "恒真断言",
            detail: "新增恒真或空洞断言"
        )

        XCTAssertFalse(
            WaveCard.shouldShowTestTamperingWarningStrip(
                isRunning: false,
                weakenedFindings: [mediumFinding],
                hasSettledDeliveryReceipt: true
            )
        )
        XCTAssertTrue(
            WaveCard.shouldShowTestTamperingWarningStrip(
                isRunning: false,
                weakenedFindings: [mediumFinding],
                hasSettledDeliveryReceipt: false
            )
        )
        XCTAssertTrue(
            WaveCard.shouldShowTestTamperingWarningStrip(
                isRunning: false,
                weakenedFindings: [highFinding],
                hasSettledDeliveryReceipt: true
            )
        )
        XCTAssertFalse(
            WaveCard.shouldShowTestTamperingWarningStrip(
                isRunning: true,
                weakenedFindings: [highFinding],
                hasSettledDeliveryReceipt: false
            )
        )
    }
}
