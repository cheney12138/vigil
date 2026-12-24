import AppKit
import SwiftUI
import XCTest
@testable import AgentPulseNotch

final class WaveDiffAndFileRollbackTests: XCTestCase {

    // MARK: - 1. Preferred Diff Target Selection

    func testPreferredDiffTargetPathReturnsNilWhenNoInspectableSourceFiles() {
        XCTAssertNil(WaveCard.preferredDiffTargetPath(codeChanges: nil, silentRisk: nil))
        XCTAssertNil(WaveCard.preferredDiffTargetPath(codeChanges: [], silentRisk: nil))

        let nonSourceOrTmpChanges = [
            FileChangeSummary(path: "/tmp/screenshot.png", addedLines: 1, removedLines: 0),
            FileChangeSummary(path: "/tmp/debug-helper.swift", addedLines: 10, removedLines: 0),
            FileChangeSummary(path: "/private/tmp/scratch.ts", addedLines: 5, removedLines: 2),
            FileChangeSummary(path: ".agent_context/output.log", addedLines: 20, removedLines: 0),
            FileChangeSummary(path: "workdir/reply.md", addedLines: 8, removedLines: 0),
            FileChangeSummary(path: "   ", addedLines: 0, removedLines: 0),
        ]
        XCTAssertNil(
            WaveCard.preferredDiffTargetPath(
                codeChanges: nonSourceOrTmpChanges,
                silentRisk: SilentRiskReport(
                    findings: [],
                    highCount: 0,
                    mediumCount: 0,
                    focusReviewFiles: ["/tmp/debug-helper.swift"],
                    summary: ""
                )
            )
        )
    }

    func testPreferredDiffTargetPathPrioritizesSilentRiskFocusFileThenUnverifiedThenFirstSource() {
        let changes = [
            FileChangeSummary(path: "/tmp/noise.swift", addedLines: 3, removedLines: 0),
            FileChangeSummary(path: "src/routine.swift", addedLines: 5, removedLines: 1),
            FileChangeSummary(path: "src/unverified.swift", addedLines: 6, removedLines: 2),
            FileChangeSummary(path: "src/critical.swift", addedLines: 12, removedLines: 4),
        ]

        // 1. No silent risk -> first non-/tmp source file
        XCTAssertEqual(
            WaveCard.preferredDiffTargetPath(codeChanges: changes, silentRisk: nil),
            "src/routine.swift"
        )

        // 2. Substantive silent risk focus file wins (ignoring /tmp entries in focusReviewFiles)
        let focusReport = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "public_contract_change",
                    severity: "high",
                    filePath: "src/critical.swift",
                    line: 14,
                    label: "改公共签名",
                    detail: "新增必填参数"
                ),
            ],
            highCount: 1,
            mediumCount: 0,
            focusReviewFiles: ["/tmp/noise.swift", "src/critical.swift"],
            summary: "1 项高危改动"
        )
        XCTAssertEqual(
            WaveCard.preferredDiffTargetPath(codeChanges: changes, silentRisk: focusReport),
            "src/critical.swift"
        )

        // 3. Unverified-only silent risk -> picks first unverified file over routine file
        let unverifiedOnlyReport = SilentRiskReport(
            findings: [
                SilentRiskFinding(
                    code: "unverified_source_mutation",
                    severity: "medium",
                    filePath: "src/unverified.swift",
                    label: "无验证背书",
                    detail: "改码后未跑测试"
                ),
            ],
            highCount: 0,
            mediumCount: 1,
            focusReviewFiles: ["src/unverified.swift"],
            summary: "1 个文件待验证"
        )
        XCTAssertEqual(
            WaveCard.preferredDiffTargetPath(codeChanges: changes, silentRisk: unverifiedOnlyReport),
            "src/unverified.swift"
        )

        // 4. Stale focus path not in changes -> falls back to first source change
        let staleFocusReport = SilentRiskReport(
            findings: [],
            highCount: 0,
            mediumCount: 0,
            focusReviewFiles: ["src/deleted.swift"],
            summary: ""
        )
        XCTAssertEqual(
            WaveCard.preferredDiffTargetPath(codeChanges: changes, silentRisk: staleFocusReport),
            "src/routine.swift"
        )
    }

    func testIsInlineDiffActiveSyncsWithSectionExpansionAndValidPath() {
        let changes = [
            FileChangeSummary(path: "src/a.swift", addedLines: 4, removedLines: 1),
            FileChangeSummary(path: "src/b.swift", addedLines: 2, removedLines: 0),
        ]

        XCTAssertTrue(
            WaveCard.isInlineDiffActive(
                selectedDiffPath: "src/b.swift",
                sourceChanges: changes,
                isCodeChangesExpanded: true,
                workspaceCwd: "/Users/dev/project"
            )
        )

        // Collapsed section -> button must sync back to inactive ("看 Diff")
        XCTAssertFalse(
            WaveCard.isInlineDiffActive(
                selectedDiffPath: "src/b.swift",
                sourceChanges: changes,
                isCodeChangesExpanded: false,
                workspaceCwd: "/Users/dev/project"
            )
        )

        // Nil or stale path -> inactive
        XCTAssertFalse(
            WaveCard.isInlineDiffActive(
                selectedDiffPath: nil,
                sourceChanges: changes,
                isCodeChangesExpanded: true,
                workspaceCwd: "/Users/dev/project"
            )
        )
        XCTAssertFalse(
            WaveCard.isInlineDiffActive(
                selectedDiffPath: "src/removed.swift",
                sourceChanges: changes,
                isCodeChangesExpanded: true,
                workspaceCwd: "/Users/dev/project"
            )
        )

        // Empty workspace cwd -> inactive
        XCTAssertFalse(
            WaveCard.isInlineDiffActive(
                selectedDiffPath: "src/a.swift",
                sourceChanges: changes,
                isCodeChangesExpanded: true,
                workspaceCwd: "   "
            )
        )
    }

    // MARK: - 2. Single-File Rollback Eligibility

    func testCanRollbackCheckpointFilesChecksStatusCountAndWorkspaceCwd() {
        let readyCp = WaveCheckpointInfo(
            checkpointId: "cp-1",
            waveId: "w-1",
            status: .ready,
            rollbackFileCount: 2,
            rollbackFiles: ["src/a.swift", "src/b.swift"]
        )
        let undoneCp = WaveCheckpointInfo(
            checkpointId: "cp-2",
            waveId: "w-1",
            status: .undone,
            rollbackFileCount: 1,
            rollbackFiles: ["src/a.swift"]
        )
        let rolledBackCp = WaveCheckpointInfo(
            checkpointId: "cp-3",
            waveId: "w-1",
            status: .rolledBack,
            rollbackFileCount: 2,
            rollbackFiles: ["src/a.swift", "src/b.swift"],
            canUndoRollback: true
        )
        let unavailableCp = WaveCheckpointInfo(
            checkpointId: "cp-4",
            waveId: "w-1",
            status: .unavailable,
            rollbackFileCount: 2,
            rollbackFiles: ["src/a.swift", "src/b.swift"]
        )
        let zeroCountCp = WaveCheckpointInfo(
            checkpointId: "cp-5",
            waveId: "w-1",
            status: .ready,
            rollbackFileCount: 0,
            rollbackFiles: []
        )

        XCTAssertTrue(WaveCard.canRollbackCheckpointFiles(checkpoint: readyCp, workspaceCwd: "/repo"))
        XCTAssertTrue(WaveCard.canRollbackCheckpointFiles(checkpoint: undoneCp, workspaceCwd: "/repo"))
        XCTAssertFalse(WaveCard.canRollbackCheckpointFiles(checkpoint: readyCp, workspaceCwd: "  "))
        XCTAssertFalse(WaveCard.canRollbackCheckpointFiles(checkpoint: nil, workspaceCwd: "/repo"))
        XCTAssertFalse(WaveCard.canRollbackCheckpointFiles(checkpoint: rolledBackCp, workspaceCwd: "/repo"))
        XCTAssertFalse(WaveCard.canRollbackCheckpointFiles(checkpoint: unavailableCp, workspaceCwd: "/repo"))
        XCTAssertFalse(WaveCard.canRollbackCheckpointFiles(checkpoint: zeroCountCp, workspaceCwd: "/repo"))
    }

    func testFileRollbackEligibilityRejectsTmpPathsAndRespectsBusyAndHandlerState() {
        // Normal source file with valid checkpoint & handler
        XCTAssertTrue(
            WaveCodeChangesSection.isFileRollbackEligible(
                path: "macos/Sources/WaveCardView.swift",
                canRollbackFiles: true,
                hasRollbackHandler: true
            )
        )
        XCTAssertTrue(
            WaveCodeChangesSection.canTriggerFileRollback(
                path: "macos/Sources/WaveCardView.swift",
                canRollbackFiles: true,
                isCheckpointBusy: false,
                hasRollbackHandler: true
            )
        )

        // Busy state keeps entry visible as disabled progress, but blocks trigger
        XCTAssertTrue(
            WaveCodeChangesSection.isFileRollbackEligible(
                path: "macos/Sources/WaveCardView.swift",
                canRollbackFiles: true,
                hasRollbackHandler: true
            )
        )
        XCTAssertFalse(
            WaveCodeChangesSection.canTriggerFileRollback(
                path: "macos/Sources/WaveCardView.swift",
                canRollbackFiles: true,
                isCheckpointBusy: true,
                hasRollbackHandler: true
            )
        )

        // Rolled back / unavailable / missing handler -> disabled
        XCTAssertFalse(
            WaveCodeChangesSection.isFileRollbackEligible(
                path: "macos/Sources/WaveCardView.swift",
                canRollbackFiles: false,
                hasRollbackHandler: true
            )
        )
        XCTAssertFalse(
            WaveCodeChangesSection.isFileRollbackEligible(
                path: "macos/Sources/WaveCardView.swift",
                canRollbackFiles: true,
                hasRollbackHandler: false
            )
        )

        // /tmp, /private/tmp, nested /tmp/, and empty paths -> ineligible
        for badPath in ["/tmp/a.swift", "/private/tmp/b.ts", "work/tmp/c.py", ""] {
            XCTAssertFalse(
                WaveCodeChangesSection.isFileRollbackEligible(
                    path: badPath,
                    canRollbackFiles: true,
                    hasRollbackHandler: true
                ),
                "Expected \(badPath) to be ineligible for file rollback"
            )
            XCTAssertFalse(
                WaveCodeChangesSection.canTriggerFileRollback(
                    path: badPath,
                    canRollbackFiles: true,
                    isCheckpointBusy: false,
                    hasRollbackHandler: true
                )
            )
        }
    }

    // MARK: - 3. Offscreen SwiftUI Integration Rendering

    @MainActor
    func testWaveCardAndCodeChangesSectionRenderWithDiffToggleAndRollbackActions() throws {
        let suiteName = "WaveDiffAndFileRollbackTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-diff-rollback-\(UUID().uuidString).sock",
            userDefaults: defaults
        )

        let changes = [
            FileChangeSummary(path: "src/service.swift", addedLines: 14, removedLines: 3, symbols: ["save"]),
            FileChangeSummary(path: "src/helper.swift", addedLines: 4, removedLines: 1),
        ]
        let wave = WorkWave(
            id: "wave-diff-rb-1",
            mode: .singleTurn,
            title: "重构服务与单文件回退",
            summary: "已修改 2 个文件并通过测试",
            decisionNote: nil,
            userPrompt: "重构保存逻辑",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: 1_759_260_030_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .verifiedPass,
            actionCount: 4,
            mutationCount: 2,
            verifyPassCount: 1,
            verifyFailCount: 0,
            touchedFiles: changes.map(\.path),
            inspectedFiles: [],
            primarySessionId: "sess-diff-1",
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
                summary: "测试全部通过",
                mutatedSourceFiles: 2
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
            silentRisk: nil,
            checkpoint: WaveCheckpointInfo(
                checkpointId: "cp-diff-1",
                waveId: "wave-diff-rb-1",
                status: .ready,
                capturedAt: 1_759_260_005_000,
                rollbackFileCount: 2,
                rollbackFiles: changes.map(\.path),
                canUndoRollback: false
            )
        )

        let workspace = WorkspaceSummary(
            id: "ws-diff-rb",
            projectName: "agentBuild",
            cwd: "/tmp/vigil-ui-diff-rb-ws",
            agentTypes: ["codex"],
            primarySessionId: "sess-diff-1",
            isBusy: false,
            activeWorkerCount: 0,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: 1_759_260_030_000,
            headline: "重构服务与单文件回退",
            waves: [wave]
        )
        store.applySnapshot(sessions: [], workspaces: [workspace])

        let cardView = WaveCard(store: store, wave: wave, isFocusCard: true)
            .frame(width: 460)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let cardRenderer = ImageRenderer(content: cardView)
        cardRenderer.scale = 2.0
        XCTAssertNotNil(cardRenderer.cgImage, "WaveCard 接入看 Diff 与单文件回退透传后应可离屏渲染")

        let sectionBusy = WaveCodeChangesSection(
            sourceChanges: changes,
            isFocusCard: true,
            isWaveRunning: false,
            overrideExpanded: .constant(true),
            showAll: .constant(false),
            workspaceCwd: "/tmp/vigil-ui-diff-rb-ws",
            selectedDiffPath: .constant(nil),
            canRollbackFiles: true,
            isCheckpointBusy: true,
            onRollbackFile: { _ in }
        )
        .frame(width: 440)
        .background(Color.black)
        .environment(\.colorScheme, .dark)
        let sectionRenderer = ImageRenderer(content: sectionBusy)
        sectionRenderer.scale = 2.0
        XCTAssertNotNil(sectionRenderer.cgImage, "WaveCodeChangesSection 忙碌态应可离屏渲染")
    }
}
