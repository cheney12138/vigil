import AppKit
import SwiftUI
import XCTest
@testable import AgentPulseNotch

final class SessionHygieneTests: XCTestCase {
    private var createdTempDirs: [URL] = []

    override func tearDownWithError() throws {
        for dir in createdTempDirs {
            try? FileManager.default.removeItem(at: dir)
        }
        createdTempDirs.removeAll()
    }

    private func makeTempDir(prefix: String = "vigil-hygiene-test") throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        createdTempDirs.append(dir)
        return dir
    }

    private func makeWave(
        id: String = "wave-hygiene",
        isRunning: Bool = false,
        verifyFailCount: Int = 0,
        codeChanges: [FileChangeSummary]? = nil,
        deliveryReceipt: DeliveryReceipt? = nil,
        sessionHygiene: SessionHygieneReport? = nil
    ) -> WorkWave {
        WorkWave(
            id: id,
            mode: .singleTurn,
            title: "完成会话健康度监控",
            summary: "已完成模型与 UI 联调",
            decisionNote: nil,
            userPrompt: "实现 Session Hygiene 体检报告与净身换窗闭环",
            agentTypes: ["codex"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: isRunning ? nil : 1_759_260_045_000,
            isRunning: isRunning,
            runningWorkerCount: isRunning ? 1 : 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: verifyFailCount > 0 ? .failingLoop : .verifiedPass,
            actionCount: 10,
            mutationCount: 2,
            verifyPassCount: verifyFailCount > 0 ? 0 : 2,
            verifyFailCount: verifyFailCount,
            touchedFiles: [],
            inspectedFiles: [],
            primarySessionId: "sess-hygiene-1",
            primaryTurnId: "turn-9",
            turnNumber: 9,
            dominantPhase: .verifying,
            microSteps: [],
            cacheHit: nil,
            workers: [],
            steeringGuidance: nil,
            timeline: nil,
            codeChanges: codeChanges,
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
            multicaIssue: nil,
            hasAiNarrative: false,
            liveTelemetry: nil,
            sessionHygiene: sessionHygiene
        )
    }

    // MARK: - 1. Protocol Decoding

    func testWorkWaveDecodesSessionHygieneAndDefaultsNilWhenMissing() throws {
        let withHygieneJSON = """
        {
          "id": "wave-1",
          "mode": "single_turn",
          "title": "重构上下文压缩",
          "summary": "已完成",
          "userPrompt": "优化上下文压缩阈值",
          "agentTypes": ["claude"],
          "startedAt": 1759260000000,
          "endedAt": 1759260020000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "watch",
          "evidenceLevel": "verified_pass",
          "actionCount": 5,
          "mutationCount": 1,
          "verifyPassCount": 1,
          "verifyFailCount": 0,
          "touchedFiles": ["src/app.ts"],
          "inspectedFiles": [],
          "primarySessionId": "sess-abc",
          "dominantPhase": "verifying",
          "microSteps": [],
          "workers": [],
          "sessionHygiene": {
            "sessionId": "sess-abc",
            "level": "rollover_recommended",
            "headline": "建议趁现在切换新会话",
            "summary": "已压缩 3 次 · 压缩后底噪 68% · 临时截图 42 MB",
            "reasons": [
              {
                "code": "compaction_floor_high",
                "severity": "alert",
                "label": "压缩底噪过高",
                "detail": "最近一次压缩后仍占 68% 上下文窗口"
              }
            ],
            "compactionCount": 3,
            "contextFillRatio": 0.74,
            "postCompactionFloorRatio": 0.68,
            "postCompactionFloorTokens": 136000,
            "sessionAgeHours": 2.5,
            "turnCount": 14,
            "latencyDegradationRatio": 1.85,
            "recentMedianLatencyMs": 4200,
            "totalFootprintBytes": 58720256,
            "tempFileCount": 3,
            "tempFileBytes": 44040192,
            "inspectPath": "/Users/dev/.gemini/antigravity/brain/sess-abc",
            "trashablePaths": ["/tmp/shot-1.png", "/tmp/shot-2.png"]
          }
        }
        """

        let decoder = JSONDecoder()
        let waveWithHygiene = try decoder.decode(WorkWave.self, from: Data(withHygieneJSON.utf8))
        let hygiene = try XCTUnwrap(waveWithHygiene.sessionHygiene)
        XCTAssertEqual(hygiene.sessionId, "sess-abc")
        XCTAssertEqual(hygiene.level, "rollover_recommended")
        XCTAssertTrue(hygiene.isRolloverRecommended)
        XCTAssertFalse(hygiene.isWatch)
        XCTAssertEqual(hygiene.compactionCount, 3)
        XCTAssertEqual(hygiene.turnCount, 14)
        XCTAssertEqual(hygiene.totalFootprintBytes, 58_720_256)
        XCTAssertEqual(hygiene.tempFileCount, 3)
        XCTAssertEqual(hygiene.tempFileBytes, 44_040_192)
        XCTAssertEqual(hygiene.reasons.count, 1)
        XCTAssertEqual(hygiene.reasons.first?.code, "compaction_floor_high")
        XCTAssertEqual(hygiene.reasons.first?.severity, "alert")
        XCTAssertEqual(hygiene.trashablePaths, ["/tmp/shot-1.png", "/tmp/shot-2.png"])

        let legacyJSON = """
        {
          "id": "wave-legacy",
          "mode": "single_turn",
          "title": "旧版快照",
          "summary": "无 hygiene 字段",
          "userPrompt": "旧版兼容",
          "agentTypes": ["pi"],
          "startedAt": 1759260000000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "verified_pass",
          "actionCount": 1,
          "mutationCount": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "touchedFiles": [],
          "inspectedFiles": [],
          "primarySessionId": "sess-legacy",
          "dominantPhase": "exploring",
          "microSteps": [],
          "workers": []
        }
        """
        let legacyWave = try decoder.decode(WorkWave.self, from: Data(legacyJSON.utf8))
        XCTAssertNil(legacyWave.sessionHygiene)
    }

    func testV4SessionHygieneDecodingReasonCodesAndBackwardCompatibility() throws {
        let v4JSON = """
        {
          "sessionId": "sess-v4-evidence",
          "level": "rollover_recommended",
          "headline": "缓存抖动与多模态膨胀",
          "summary": "命中率 22% · 活跃图 8 张",
          "reasons": [
            {
              "code": "cache_thrashing",
              "severity": "alert",
              "label": "Prompt 缓存命中骤降",
              "detail": "最近 4 步未命中 prefill 累计 420k tokens"
            },
            {
              "code": "multimodal_bloat",
              "severity": "watch",
              "label": "活跃窗口图片偏多",
              "detail": "当前活动窗口内累计 8 张截图"
            },
            {
              "code": "future_hygiene_reason_v9",
              "severity": "watch",
              "label": "未来规则",
              "detail": "用于验证向前兼容"
            }
          ],
          "compactionCount": 2,
          "latestContextTokens": 148000,
          "contextWindowTokens": 200000,
          "contextFillRatio": 0.74,
          "recentCacheHitRatio": 0.22,
          "recentUncachedTokens": 420000,
          "activeWindowImageCount": 8,
          "sessionAgeHours": 1.6,
          "turnCount": 11
        }
        """

        let decoder = JSONDecoder()
        let report = try decoder.decode(SessionHygieneReport.self, from: Data(v4JSON.utf8))

        XCTAssertEqual(report.sessionId, "sess-v4-evidence")
        XCTAssertEqual(report.latestContextTokens, 148_000)
        XCTAssertEqual(report.contextWindowTokens, 200_000)
        XCTAssertEqual(report.recentCacheHitRatio ?? -1, 0.22, accuracy: 0.0001)
        XCTAssertEqual(report.recentUncachedTokens, 420_000)
        XCTAssertEqual(report.activeWindowImageCount, 8)
        XCTAssertEqual(report.reasons.count, 3)
        XCTAssertEqual(report.reasons[0].code, "cache_thrashing")
        XCTAssertEqual(report.reasons[0].reasonCode, .cacheThrashing)
        XCTAssertEqual(report.reasons[1].code, "multimodal_bloat")
        XCTAssertEqual(report.reasons[1].reasonCode, .multimodalBloat)
        XCTAssertEqual(report.reasons[2].code, "future_hygiene_reason_v9")
        XCTAssertEqual(report.reasons[2].reasonCode, .unknown)

        // Direct tolerant decoding of SessionHygieneReasonCode enum
        let decodedCache = try decoder.decode(SessionHygieneReasonCode.self, from: Data("\"cache_thrashing\"".utf8))
        let decodedMultimodal = try decoder.decode(SessionHygieneReasonCode.self, from: Data("\"multimodal_bloat\"".utf8))
        let decodedCompound = try decoder.decode(SessionHygieneReasonCode.self, from: Data("\"multi_watch_compounded\"".utf8))
        let decodedUnknown = try decoder.decode(SessionHygieneReasonCode.self, from: Data("\"unrecognized_future_code\"".utf8))
        XCTAssertEqual(decodedCache, .cacheThrashing)
        XCTAssertEqual(decodedMultimodal, .multimodalBloat)
        XCTAssertEqual(decodedCompound, .multiWatchCompounded)
        XCTAssertEqual(decodedUnknown, .unknown)

        // Codable round-trip & Equatable preserve V4 fields
        let encoded = try JSONEncoder().encode(report)
        let roundTripped = try decoder.decode(SessionHygieneReport.self, from: encoded)
        XCTAssertEqual(roundTripped, report)

        // Backward compatibility: older JSON omitting V4 fields decodes cleanly with nil defaults
        let legacyReportJSON = """
        {
          "sessionId": "sess-v3-legacy",
          "level": "watch",
          "headline": "旧版报告",
          "summary": "无 V4 指标",
          "reasons": [],
          "compactionCount": 1,
          "sessionAgeHours": 0.8,
          "turnCount": 5
        }
        """
        let legacyReport = try decoder.decode(SessionHygieneReport.self, from: Data(legacyReportJSON.utf8))
        XCTAssertNil(legacyReport.latestContextTokens)
        XCTAssertNil(legacyReport.contextWindowTokens)
        XCTAssertNil(legacyReport.recentCacheHitRatio)
        XCTAssertNil(legacyReport.recentUncachedTokens)
        XCTAssertNil(legacyReport.activeWindowImageCount)

        // Memberwise init defaults V4 properties to nil and supports SessionHygieneReasonCode convenience init
        let reasonFromEnum = SessionHygieneReason(
            code: .cacheThrashing,
            severity: "alert",
            label: "缓存抖动",
            detail: "命中率下降"
        )
        XCTAssertEqual(reasonFromEnum.code, "cache_thrashing")
        XCTAssertEqual(reasonFromEnum.reasonCode, .cacheThrashing)

        let constructed = SessionHygieneReport(
            sessionId: "sess-init",
            level: "healthy",
            headline: "正常",
            summary: "正常",
            reasons: [reasonFromEnum]
        )
        XCTAssertNil(constructed.latestContextTokens)
        XCTAssertNil(constructed.contextWindowTokens)
        XCTAssertNil(constructed.recentCacheHitRatio)
        XCTAssertNil(constructed.recentUncachedTokens)
        XCTAssertNil(constructed.activeWindowImageCount)
    }

    // MARK: - 2. Path Safety Double-Check

    func testIsSafeToTrashRejectsDangerousPathsAndAllowsEphemeralRoots() throws {
        let home = "/Users/dev"
        let cwd = "/Users/dev/work/agentBuild"

        // Allowed ephemeral locations
        XCTAssertTrue(SessionHygieneCleaner.isSafeToTrash(
            path: "/tmp/screenshot-1.png",
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertTrue(SessionHygieneCleaner.isSafeToTrash(
            path: "/private/tmp/build-cache.log",
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertTrue(SessionHygieneCleaner.isSafeToTrash(
            path: "/var/folders/ab/cd/T/preview.png",
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertTrue(SessionHygieneCleaner.isSafeToTrash(
            path: "\(home)/.gemini/antigravity/brain/conv-123/scratch",
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertTrue(SessionHygieneCleaner.isSafeToTrash(
            path: "\(home)/.gemini/antigravity/brain/conv-123/scratch/temp.png",
            workspaceCwd: cwd,
            homeDirectory: home
        ))

        // Rejected: relative paths, traversal, root, home
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: "tmp/relative.png",
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: "/tmp/../Users/dev/secret.txt",
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: "/",
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: home,
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: "/tmp",
            workspaceCwd: cwd,
            homeDirectory: home
        ))

        // Rejected: workspace source, .git, transcripts, databases
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: "\(cwd)/src/domain/types.ts",
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: "/tmp/repo/.git/index",
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: "/tmp/transcript.jsonl",
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: "/tmp/state.sqlite",
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: "/tmp/history.db",
            workspaceCwd: cwd,
            homeDirectory: home
        ))

        // Rejected: brain files outside scratch/
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: "\(home)/.gemini/antigravity/brain/conv-123/implementation_plan.md",
            workspaceCwd: cwd,
            homeDirectory: home
        ))
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: "\(home)/.gemini/antigravity/brain/a/b/scratch/file.png",
            workspaceCwd: cwd,
            homeDirectory: home
        ))

        // Rejected: workspace inside /tmp must still block files inside workspaceCwd
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: "/tmp/test-repo/Sources/Main.swift",
            workspaceCwd: "/tmp/test-repo",
            homeDirectory: home
        ))

        // Rejected: symlink inside temp dir pointing into workspaceCwd
        let tempDir = try makeTempDir()
        let fakeWorkspace = try makeTempDir(prefix: "vigil-fake-cwd")
        let sourceFile = fakeWorkspace.appendingPathComponent("secret.swift")
        try Data("let x = 1\n".utf8).write(to: sourceFile)
        let symlinkURL = tempDir.appendingPathComponent("escape-link.swift")
        try FileManager.default.createSymbolicLink(at: symlinkURL, withDestinationURL: sourceFile)
        XCTAssertFalse(SessionHygieneCleaner.isSafeToTrash(
            path: symlinkURL.path,
            workspaceCwd: fakeWorkspace.path,
            homeDirectory: home
        ))
    }

    func testTrashTempItemsMovesSafeFilesToTrashAndSkipsUnsafe() throws {
        let tempDir = try makeTempDir()
        let safeFile = tempDir.appendingPathComponent("artifact-preview.png")
        let payload = Data(repeating: 0x41, count: 2048)
        try payload.write(to: safeFile)

        let unsafeTranscript = tempDir.appendingPathComponent("live-session.jsonl")
        try Data("{\"type\":\"event\"}\n".utf8).write(to: unsafeTranscript)

        let result = SessionHygieneCleaner.trashTempItems(
            [safeFile.path, unsafeTranscript.path, "/nonexistent/path/missing.png"],
            workspaceCwd: "/Users/dev/work/agentBuild"
        )

        XCTAssertEqual(result.trashedCount, 1)
        XCTAssertEqual(result.skippedCount, 2)
        XCTAssertEqual(result.freedBytes, 2048)
        XCTAssertFalse(FileManager.default.fileExists(atPath: safeFile.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: unsafeTranscript.path))
    }

    func testFormatBytesFormatsExpectedUnits() {
        XCTAssertEqual(SessionHygieneCleaner.formatBytes(512), "512 B")
        XCTAssertEqual(SessionHygieneCleaner.formatBytes(320 * 1024), "320 KB")
        XCTAssertEqual(SessionHygieneCleaner.formatBytes(46 * 1024 * 1024), "46 MB")
        XCTAssertEqual(SessionHygieneCleaner.formatBytes(Int64(1.2 * 1024 * 1024 * 1024)), "1.2 GB")
    }

    // MARK: - 3. Clean Rollover Handoff Builder

    func testBuildCleanRolloverHandoffFormatsVerifiedAndUnverifiedWaves() {
        let workspace = WorkspaceSummary(
            id: "ws-1",
            projectName: "Vigil",
            cwd: "/Users/dev/work/agentBuild",
            agentTypes: ["codex"],
            primarySessionId: "sess-hygiene-1",
            isBusy: false,
            activeWorkerCount: 0,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: 1_759_260_045_000,
            headline: "完成健康度监控",
            waves: []
        )
        let hygiene = SessionHygieneReport(
            sessionId: "sess-hygiene-1",
            level: "rollover_recommended",
            headline: "建议趁现在切换新会话",
            summary: "已压缩 3 次，上下文底噪达 71%",
            compactionCount: 3,
            sessionAgeHours: 1.8,
            turnCount: 12
        )

        let changes = (1...10).map { index in
            FileChangeSummary(
                path: "macos/Sources/File\(index).swift",
                addedLines: index * 2,
                removedLines: index,
                symbols: ["Symbol\(index)"]
            )
        }

        let verifiedWave = makeWave(
            codeChanges: changes,
            deliveryReceipt: DeliveryReceipt(
                verdict: "verified_pass",
                summary: "swift test 全部通过（18/18）",
                mutatedSourceFiles: 10
            ),
            sessionHygiene: hygiene
        )

        let cleanHandoff = CrossAgentHandoffBuilder.buildCleanRolloverHandoff(
            wave: verifiedWave,
            workspace: workspace,
            hygiene: hygiene
        )
        XCTAssertTrue(cleanHandoff.contains("# 净身换窗交接包 · Vigil (`/Users/dev/work/agentBuild`)"))
        XCTAssertTrue(cleanHandoff.contains("## 换窗原因（已体检）"))
        XCTAssertTrue(cleanHandoff.contains("已压缩 3 次，上下文底噪达 71%"))
        XCTAssertTrue(cleanHandoff.contains("## 刚完成的已验证进展"))
        XCTAssertTrue(cleanHandoff.contains("swift test 全部通过（18/18）"))
        XCTAssertTrue(cleanHandoff.contains("File8.swift"))
        XCTAssertFalse(cleanHandoff.contains("File9.swift"), "最多列出 8 个改动文件")
        XCTAssertTrue(cleanHandoff.contains("其余 2 个文件未展开"))
        XCTAssertTrue(cleanHandoff.contains("## 下一步衔接建议"))
        XCTAssertTrue(cleanHandoff.contains("无需重复探索"))

        let unverifiedWave = makeWave(
            verifyFailCount: 1,
            codeChanges: [changes[0]],
            deliveryReceipt: DeliveryReceipt(
                verdict: "failing_exit",
                summary: "单测有 1 项失败",
                mutatedSourceFiles: 1,
                followUpPrompt: "先修复 SessionHygieneTests 中的断言并重跑 swift test"
            ),
            sessionHygiene: hygiene
        )
        let followUpHandoff = CrossAgentHandoffBuilder.buildCleanRolloverHandoff(
            wave: unverifiedWave,
            workspace: workspace,
            hygiene: hygiene
        )
        XCTAssertTrue(followUpHandoff.contains("先修复 SessionHygieneTests 中的断言并重跑 swift test"))
    }

    // MARK: - 4. PulseStore Snooze & Cleanup State

    @MainActor
    func testPulseStoreSnoozeLastsThreeTurnsAndTracksCleanedSession() throws {
        let suiteName = "SessionHygieneTests.Store.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-hygiene-\(UUID().uuidString).sock",
            userDefaults: defaults
        )

        XCTAssertFalse(store.isSessionHygieneSnoozed(sessionId: "sess-1", currentTurnCount: 5))
        store.snoozeSessionHygiene(sessionId: "sess-1", currentTurnCount: 5)
        XCTAssertTrue(store.isSessionHygieneSnoozed(sessionId: "sess-1", currentTurnCount: 5))
        XCTAssertTrue(store.isSessionHygieneSnoozed(sessionId: "sess-1", currentTurnCount: 6))
        XCTAssertTrue(store.isSessionHygieneSnoozed(sessionId: "sess-1", currentTurnCount: 7))
        XCTAssertFalse(store.isSessionHygieneSnoozed(sessionId: "sess-1", currentTurnCount: 8))

        let tempDir = try makeTempDir()
        let tempPng = tempDir.appendingPathComponent("capture.png")
        try Data(repeating: 0x55, count: 1024).write(to: tempPng)

        store.trashSessionTempFiles(
            sessionId: "sess-1",
            paths: [tempPng.path],
            workspaceCwd: "/Users/dev/work/agentBuild"
        )
        XCTAssertTrue(store.cleanedHygieneSessionIds.contains("sess-1"))
        XCTAssertTrue(store.toastMessage?.contains("已移入废纸篓 1 项") == true)
    }

    // MARK: - 5. Offscreen SwiftUI Rendering

    @MainActor
    func testWaveCardWithSessionHygieneRendersOffscreenWithoutCrash() {
        let suiteName = "SessionHygieneTests.Render.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-hygiene-render-\(UUID().uuidString).sock",
            userDefaults: defaults
        )

        let rolloverHygiene = SessionHygieneReport(
            sessionId: "sess-hygiene-1",
            level: "rollover_recommended",
            headline: "建议趁现在切换新会话",
            summary: "已压缩 3 次 · 底噪 68%",
            reasons: [
                SessionHygieneReason(
                    code: "compaction_floor_high",
                    severity: "alert",
                    label: "压缩底噪过高",
                    detail: "压缩后仍占 68%"
                )
            ],
            compactionCount: 3,
            sessionAgeHours: 2.0,
            turnCount: 10,
            inspectPath: "/tmp",
            trashablePaths: ["/tmp/nonexistent-preview.png"]
        )

        let settledWave = makeWave(isRunning: false, sessionHygiene: rolloverHygiene)
        let settledCard = WaveCard(store: store, wave: settledWave, isFocusCard: true)
            .frame(width: 460)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let settledRenderer = ImageRenderer(content: settledCard)
        settledRenderer.scale = 2.0
        XCTAssertNotNil(settledRenderer.cgImage)

        let runningWave = makeWave(isRunning: true, sessionHygiene: rolloverHygiene)
        let runningCard = WaveCard(store: store, wave: runningWave, isFocusCard: true)
            .frame(width: 460)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let runningRenderer = ImageRenderer(content: runningCard)
        runningRenderer.scale = 2.0
        XCTAssertNotNil(runningRenderer.cgImage)
    }

    @MainActor
    func testV2SessionHygieneNoiseReductionHelpersAndOffscreenRendering() throws {
        let watchJSON = """
        {
          "sessionId": "sess-v2-watch",
          "level": "watch",
          "headline": "长会话留意收口",
          "summary": "底噪 28% (压缩 1 次)",
          "reasons": [
            {
              "code": "compaction_floor_elevated",
              "severity": "watch",
              "label": "压缩底噪抬升",
              "detail": "最近一次压缩后仍占 28% 上下文窗口"
            }
          ],
          "compactionCount": 1,
          "postCompactionFloorRatio": 0.28,
          "sessionAgeHours": 1.2,
          "turnCount": 7
        }
        """
        let rolloverJSON = """
        {
          "sessionId": "sess-v2-rollover",
          "level": "rollover_recommended",
          "headline": "建议切换新会话",
          "summary": "日志 190 MB",
          "reasons": [
            {
              "code": "footprint_heavy",
              "severity": "alert",
              "label": "会话日志偏大",
              "detail": "会话目录累计 190 MB"
            }
          ],
          "compactionCount": 0,
          "sessionAgeHours": 3.0,
          "turnCount": 16,
          "totalFootprintBytes": 199229440,
          "inspectPath": "/tmp",
          "trashablePaths": ["/tmp/nonexistent-v2-preview.png"]
        }
        """

        let decoder = JSONDecoder()
        let watchHygiene = try decoder.decode(SessionHygieneReport.self, from: Data(watchJSON.utf8))
        let rolloverHygiene = try decoder.decode(SessionHygieneReport.self, from: Data(rolloverJSON.utf8))
        let healthyHeavyTempHygiene = SessionHygieneReport(
            sessionId: "sess-v2-healthy-temp",
            level: "healthy",
            headline: "会话状态健康",
            summary: "临时文件 96 MB",
            compactionCount: 0,
            sessionAgeHours: 0.4,
            turnCount: 3,
            tempFileCount: 2,
            tempFileBytes: 96 * 1024 * 1024,
            trashablePaths: ["/tmp/temp-1.png", "/tmp/temp-2.png"]
        )

        // Running live capsule: only rollover_recommended renders; healthy and watch stay hidden.
        XCTAssertNil(WaveCard.sessionHygieneLivePillText(for: healthyHeavyTempHygiene))
        XCTAssertNil(WaveCard.sessionHygieneLivePillText(for: watchHygiene))
        XCTAssertEqual(WaveCard.sessionHygieneLivePillText(for: rolloverHygiene), "建议收口后换窗")

        // Settled inline label in statusRow: only watch renders "· <summary>".
        XCTAssertNil(WaveCard.sessionHygieneWatchInlineText(for: healthyHeavyTempHygiene))
        XCTAssertEqual(WaveCard.sessionHygieneWatchInlineText(for: watchHygiene), "· 底噪 28% (压缩 1 次)")
        XCTAssertNil(WaveCard.sessionHygieneWatchInlineText(for: rolloverHygiene))

        let suiteName = "SessionHygieneTests.V2Render.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-hygiene-v2-\(UUID().uuidString).sock",
            userDefaults: defaults
        )

        for (isRunning, hygiene) in [
            (false, watchHygiene),
            (true, watchHygiene),
            (false, rolloverHygiene),
            (true, rolloverHygiene),
            (false, healthyHeavyTempHygiene),
        ] {
            let wave = makeWave(
                id: "wave-\(hygiene.sessionId)-\(isRunning)",
                isRunning: isRunning,
                sessionHygiene: hygiene
            )
            let card = WaveCard(store: store, wave: wave, isFocusCard: true)
                .frame(width: 460)
                .background(Color.black)
                .environment(\.colorScheme, .dark)
            let renderer = ImageRenderer(content: card)
            renderer.scale = 2.0
            XCTAssertNotNil(renderer.cgImage)
        }

        // Snooze suppresses both settled watch inline label and settled rollover banner cleanly.
        store.snoozeSessionHygiene(sessionId: watchHygiene.sessionId, currentTurnCount: watchHygiene.turnCount)
        XCTAssertTrue(store.isSessionHygieneSnoozed(sessionId: watchHygiene.sessionId, currentTurnCount: watchHygiene.turnCount))
        let snoozedWatchWave = makeWave(id: "wave-snoozed-watch", isRunning: false, sessionHygiene: watchHygiene)
        let snoozedRenderer = ImageRenderer(
            content: WaveCard(store: store, wave: snoozedWatchWave, isFocusCard: true)
                .frame(width: 460)
                .background(Color.black)
                .environment(\.colorScheme, .dark)
        )
        snoozedRenderer.scale = 2.0
        XCTAssertNotNil(snoozedRenderer.cgImage)
    }

    // MARK: - 6. Show Session Token Usage Preference

    @MainActor
    func testShowSessionTokenUsagePreferenceDefaultsFalsePersistsAndResets() {
        let suiteName = "SessionHygieneTests.TokenPref.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let socketPath = "/tmp/vigil-token-pref-\(UUID().uuidString).sock"
        let store = PulseStore(socketPath: socketPath, userDefaults: defaults)
        XCTAssertFalse(store.showSessionTokenUsage)

        store.setShowSessionTokenUsage(true)
        XCTAssertTrue(store.showSessionTokenUsage)

        let reloadedStore = PulseStore(socketPath: socketPath, userDefaults: defaults)
        XCTAssertTrue(reloadedStore.showSessionTokenUsage)

        reloadedStore.resetPreferencesToDefaults()
        XCTAssertFalse(reloadedStore.showSessionTokenUsage)

        let postResetStore = PulseStore(socketPath: socketPath, userDefaults: defaults)
        XCTAssertFalse(postResetStore.showSessionTokenUsage)
    }

    func testWaveCardLiveTelemetrySummaryTextRespectsShowSessionTokenUsage() {
        let telemetry = WaveLiveTelemetry(
            inputTokens: 14_000_000,
            outputTokens: 150_000,
            totalTokens: 14_150_000,
            llmCalls: 12,
            estimatedCostUsd: 12.10
        )

        XCTAssertNil(WaveCard.liveTelemetrySummaryText(
            for: telemetry,
            isRunning: true,
            showSessionTokenUsage: false
        ))
        XCTAssertNil(WaveCard.liveTelemetrySummaryText(
            for: telemetry,
            isRunning: false,
            showSessionTokenUsage: false
        ))
        XCTAssertNil(WaveCard.liveTelemetrySummaryText(
            for: nil,
            isRunning: false,
            showSessionTokenUsage: true
        ))

        XCTAssertEqual(
            WaveCard.liveTelemetrySummaryText(
                for: telemetry,
                isRunning: true,
                showSessionTokenUsage: true
            ),
            "14.15M tok"
        )
        XCTAssertEqual(
            WaveCard.liveTelemetrySummaryText(
                for: telemetry,
                isRunning: false,
                showSessionTokenUsage: true
            ),
            "14.15M tok · ~$12.10"
        )
    }

    func testBuildCleanRolloverHandoffEmitsSessionContextAndArtifactDirectory() throws {
        let home = try makeTempDir(prefix: "vigil-clean-rollover-home")
        let agyId = "agy-rollover-9"
        let brainDir = home.appendingPathComponent(".gemini/antigravity/brain/\(agyId)", isDirectory: true)
        let transcript = brainDir.appendingPathComponent(".system_generated/logs/transcript.jsonl")
        try FileManager.default.createDirectory(
            at: transcript.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data("{}\n".utf8).write(to: transcript)

        let cwd = "/Users/dev/work/agentBuild"
        let workspace = WorkspaceSummary(
            id: "ws-agy",
            projectName: "Vigil",
            cwd: cwd,
            agentTypes: ["antigravity"],
            primarySessionId: agyId,
            isBusy: false,
            activeWorkerCount: 0,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: 1_759_260_045_000,
            headline: "净身换窗测试",
            waves: []
        )
        let hygiene = SessionHygieneReport(
            sessionId: agyId,
            level: "rollover_recommended",
            headline: "建议趁现在切换新会话",
            summary: "上下文体积偏大",
            compactionCount: 2,
            sessionAgeHours: 1.5,
            turnCount: 10,
            inspectPath: brainDir.path
        )
        let wave = WorkWave(
            id: "wave-agy-rollover",
            mode: .singleTurn,
            title: "完成路径注入",
            summary: "已验证",
            decisionNote: nil,
            userPrompt: "补齐净身交接会话路径",
            agentTypes: ["antigravity"],
            orchestratorAgentType: nil,
            startedAt: 1_759_260_000_000,
            endedAt: 1_759_260_045_000,
            isRunning: false,
            runningWorkerCount: 0,
            totalWorkerCount: 1,
            health: .healthy,
            evidenceLevel: .verifiedPass,
            actionCount: 6,
            mutationCount: 1,
            verifyPassCount: 1,
            verifyFailCount: 0,
            touchedFiles: ["macos/Sources/AgentPulseNotch/State/DeliveryHandoffEngine.swift"],
            inspectedFiles: [],
            primarySessionId: agyId,
            primaryTurnId: "t1",
            turnNumber: 1,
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
            multicaIssue: nil,
            hasAiNarrative: false,
            liveTelemetry: nil,
            sessionHygiene: hygiene
        )

        let handoff = CrossAgentHandoffBuilder.buildCleanRolloverHandoff(
            wave: wave,
            workspace: workspace,
            hygiene: hygiene,
            sessions: [],
            probeDisk: true,
            homeDirectory: home.path,
            environment: [:]
        )

        XCTAssertTrue(handoff.contains("## 来源会话与路径"))
        XCTAssertTrue(handoff.contains("- **来源会话**：Antigravity · Session ID `\(agyId)`"))
        XCTAssertTrue(handoff.contains("- **会话路径**：`\(transcript.standardizedFileURL.path)`"))
        XCTAssertTrue(handoff.contains("- **会话产物目录**：`\(brainDir.standardizedFileURL.path)`"))
        XCTAssertTrue(handoff.contains("- **原项目目录**：`\(cwd)`"))
        let sourceRange = try XCTUnwrap(handoff.range(of: "## 来源会话与路径"))
        let reasonRange = try XCTUnwrap(handoff.range(of: "## 换窗原因（已体检）"))
        XCTAssertLessThan(sourceRange.lowerBound, reasonRange.lowerBound)
    }

    // MARK: - 7. Rollover Callout Copy, Sticky Post-Turn Peek & Per-Turn Dismiss

    func testRolloverCopyExplicitlyCommunicatesWatermarkEfficiencyAndOpenNewWindow() {
        let compoundHygiene = SessionHygieneReport(
            sessionId: "sess-compound-copy",
            level: "rollover_recommended",
            headline: "建议切换新会话",
            summary: "4 项预警叠加 · 上下文 280K · 响应 14.6s",
            reasons: [
                SessionHygieneReason(
                    code: .multiWatchCompounded,
                    severity: "alert",
                    label: "多项预警复合升级",
                    detail: "同时命中 4 项会话退化信号"
                ),
            ],
            compactionCount: 11,
            sessionAgeHours: 6.5,
            turnCount: 52,
            latencyDegradationRatio: 2.7,
            recentMedianLatencyMs: 14_600,
            totalFootprintBytes: 58 * 1024 * 1024,
            tempFileBytes: 0,
            latestContextTokens: 280_000,
            contextWindowTokens: 1_000_000
        )

        let copy = SessionHygieneRolloverCopy.resolve(for: compoundHygiene)
        XCTAssertEqual(copy.tier, .rolloverRecommended)
        XCTAssertEqual(copy.badgeTitle, "建议开新窗")
        XCTAssertTrue(copy.cardTitle.contains("水位"))
        XCTAssertTrue(copy.cardTitle.contains("效率"))
        XCTAssertTrue(copy.cardTitle.contains("开新窗"))
        XCTAssertTrue(copy.peekTitle.contains("开新窗"))
        XCTAssertEqual(copy.primaryActionTitle, "复制摘要 · 开新窗")
        XCTAssertEqual(copy.compactActionTitle, "复制摘要·开新窗")
        XCTAssertNil(copy.secondaryHandoffTitle)
        XCTAssertTrue(copy.copiedToast.contains("新建对话窗口"))
        XCTAssertTrue(copy.metricsLine.contains("上下文 280K"))
        XCTAssertTrue(copy.metricsLine.contains("已压缩 11 次"))
        XCTAssertTrue(copy.metricsLine.contains("日志 58 MB"))

        // Fresh window with 17 images + 16.3s latency -> compactRecoverable (suggest /compact first, not forced new window)
        let freshImagesHygiene = SessionHygieneReport(
            sessionId: "sess-fresh-images",
            level: "rollover_recommended",
            headline: "建议切换新会话",
            summary: "携带 17 张图片 · 响应 16.3s",
            reasons: [
                SessionHygieneReason(
                    code: .multimodalBloat,
                    severity: "alert",
                    label: "活跃窗口图片偏多",
                    detail: "当前上下文仍携带 17 张图片且已引发缓存/延迟退化"
                ),
                SessionHygieneReason(
                    code: .latencyDegraded,
                    severity: "alert",
                    label: "首字响应明显变慢",
                    detail: "近 4 步首字响应中位数 16.3s"
                ),
            ],
            compactionCount: 0,
            sessionAgeHours: 0.4,
            turnCount: 6,
            latencyDegradationRatio: 3.1,
            recentMedianLatencyMs: 16_300,
            activeWindowImageCount: 17
        )
        let freshImagesCopy = SessionHygieneRolloverCopy.resolve(for: freshImagesHygiene)
        XCTAssertEqual(freshImagesCopy.tier, .compactRecoverable)
        XCTAssertEqual(freshImagesCopy.badgeTitle, "可先 /compact")
        XCTAssertTrue(freshImagesCopy.cardTitle.contains("/compact"))
        XCTAssertEqual(freshImagesCopy.primaryActionTitle, "复制 /compact")
        XCTAssertEqual(freshImagesCopy.secondaryHandoffTitle, "开新窗摘要")
        XCTAssertEqual(WaveCard.sessionHygieneLivePillText(for: freshImagesHygiene), "收口后可 /compact")

        // Same 17 images AFTER repeated compactions (>= 2) -> rolloverRecommended
        let chronicImagesHygiene = SessionHygieneReport(
            sessionId: "sess-chronic-images",
            level: "rollover_recommended",
            headline: "建议切换新会话",
            summary: "携带 17 张图片 · 响应 16.3s",
            reasons: freshImagesHygiene.reasons,
            compactionCount: 3,
            sessionAgeHours: 3.0,
            turnCount: 30,
            latencyDegradationRatio: 3.1,
            recentMedianLatencyMs: 16_300,
            activeWindowImageCount: 17
        )
        let chronicImagesCopy = SessionHygieneRolloverCopy.resolve(for: chronicImagesHygiene)
        XCTAssertEqual(chronicImagesCopy.tier, .rolloverRecommended)
        XCTAssertTrue(chronicImagesCopy.cardTitle.contains("已压缩 3 次"))
        XCTAssertTrue(chronicImagesCopy.peekTitle.contains("已压缩 3 次"))
        XCTAssertEqual(WaveCard.sessionHygieneLivePillText(for: chronicImagesHygiene), "建议收口后换窗")

        // Memory drift error loop at high context -> urgentRollover
        let driftHygiene = SessionHygieneReport(
            sessionId: "sess-drift-urgent",
            level: "rollover_recommended",
            headline: "建议切换新会话",
            summary: "高水位叠加报错循环 · 上下文 86%",
            reasons: [
                SessionHygieneReason(
                    code: .memoryDriftCompounded,
                    severity: "alert",
                    label: "高水位叠加报错循环",
                    detail: "重会话当轮出现持续报错循环"
                ),
            ]
        )
        let driftCopy = SessionHygieneRolloverCopy.resolve(for: driftHygiene)
        XCTAssertEqual(driftCopy.tier, .urgentRollover)
        XCTAssertEqual(driftCopy.badgeTitle, "立即开新窗")

        let cacheHygiene = SessionHygieneReport(
            sessionId: "sess-cache-copy",
            level: "rollover_recommended",
            headline: "建议切换新会话",
            summary: "未命中 480K (缓存 15%)",
            reasons: [
                SessionHygieneReason(
                    code: .cacheThrashing,
                    severity: "alert",
                    label: "缓存持续未命中",
                    detail: "连续 3 步未命中"
                ),
            ]
        )
        let cacheCopy = SessionHygieneRolloverCopy.resolve(for: cacheHygiene)
        XCTAssertEqual(cacheCopy.tier, .rolloverRecommended)
        XCTAssertTrue(cacheCopy.cardTitle.contains("缓存持续未命中"))
        XCTAssertTrue(cacheCopy.cardTitle.contains("开新窗"))

        // Fresh window hitting 97% context with 0 compactions -> compactRecoverable (/compact first)
        let freshContextFullHygiene = SessionHygieneReport(
            sessionId: "sess-fresh-ctx-97",
            level: "rollover_recommended",
            headline: "建议切换新会话",
            summary: "上下文 97%",
            reasons: [
                SessionHygieneReason(
                    code: .contextFillHigh,
                    severity: "alert",
                    label: "上下文接近上限",
                    detail: "当前上下文已达 97%"
                ),
            ],
            compactionCount: 0,
            contextFillRatio: 0.97,
            sessionAgeHours: 0.5,
            turnCount: 14,
            latestContextTokens: 496_000,
            contextWindowTokens: 512_000
        )
        let freshContextCopy = SessionHygieneRolloverCopy.resolve(for: freshContextFullHygiene)
        XCTAssertEqual(freshContextCopy.tier, .compactRecoverable)
        XCTAssertEqual(freshContextCopy.badgeTitle, "可先 /compact")
        XCTAssertTrue(freshContextCopy.cardTitle.contains("97%"))
        XCTAssertTrue(freshContextCopy.cardTitle.contains("/compact"))
        XCTAssertEqual(freshContextCopy.primaryActionTitle, "复制 /compact")
        XCTAssertEqual(freshContextCopy.secondaryHandoffTitle, "开新窗摘要")
        XCTAssertEqual(WaveCard.sessionHygieneLivePillText(for: freshContextFullHygiene), "收口后可 /compact")

        // Same 97% context AFTER >= 2 compactions -> rolloverRecommended
        let repeatedCompactedContextHygiene = SessionHygieneReport(
            sessionId: "sess-chronic-ctx-97",
            level: "rollover_recommended",
            headline: "建议切换新会话",
            summary: "上下文 97%",
            reasons: freshContextFullHygiene.reasons,
            compactionCount: 2,
            contextFillRatio: 0.97,
            sessionAgeHours: 2.0,
            turnCount: 38,
            latestContextTokens: 496_000,
            contextWindowTokens: 512_000
        )
        let chronicContextCopy = SessionHygieneRolloverCopy.resolve(for: repeatedCompactedContextHygiene)
        XCTAssertEqual(chronicContextCopy.tier, .rolloverRecommended)
        XCTAssertTrue(chronicContextCopy.cardTitle.contains("已压缩 2 次"))
        XCTAssertEqual(WaveCard.sessionHygieneLivePillText(for: repeatedCompactedContextHygiene), "建议收口后换窗")
    }

    @MainActor
    func testStickyRolloverCompletionPeekPersistsPerTurnAndReappearsNextTurn() async throws {
        let suiteName = "SessionHygieneTests.StickyPeek.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-sticky-peek-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
        defer { store.dismissCompletionPeek() }
        store.setCompletionPeekEnabled(true)
        store.setCompletionPeekDurationPreset(.brief)

        let hygieneTurn10 = SessionHygieneReport(
            sessionId: "sess-sticky-1",
            level: "rollover_recommended",
            headline: "建议切换新会话",
            summary: "4 项预警叠加 · 上下文 280K · 响应 14.6s",
            reasons: [
                SessionHygieneReason(
                    code: .multiWatchCompounded,
                    severity: "alert",
                    label: "多项预警复合升级",
                    detail: "同时命中 4 项退化信号"
                ),
            ],
            compactionCount: 11,
            sessionAgeHours: 5.0,
            turnCount: 10,
            latencyDegradationRatio: 2.7,
            recentMedianLatencyMs: 14_600,
            latestContextTokens: 280_000,
            contextWindowTokens: 1_000_000
        )

        func makeWs(waveId: String, isRunning: Bool, hygiene: SessionHygieneReport?) -> WorkspaceSummary {
            let wave = WorkWave(
                id: waveId,
                mode: .singleTurn,
                title: "完成接口优化",
                summary: "已完成",
                decisionNote: nil,
                userPrompt: "优化逻辑",
                agentTypes: ["antigravity"],
                orchestratorAgentType: "antigravity",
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
                touchedFiles: ["src/a.ts"],
                inspectedFiles: [],
                primarySessionId: "sess-sticky-1",
                primaryTurnId: waveId,
                turnNumber: 10,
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
                deliveryReceipt: isRunning ? nil : DeliveryReceipt(verdict: "verified_pass", summary: "测试通过", mutatedSourceFiles: 1),
                activeGuardrail: nil,
                fileConflicts: nil,
                handoffSummary: nil,
                policyViolations: nil,
                historicalTrap: nil,
                stopAttribution: nil,
                multicaIssue: nil,
                hasAiNarrative: false,
                liveTelemetry: nil,
                sessionHygiene: hygiene
            )
            return WorkspaceSummary(
                id: "ws-sticky",
                projectName: "agentBuild",
                cwd: "/Users/dev/work/agentBuild",
                agentTypes: ["antigravity"],
                primarySessionId: "sess-sticky-1",
                isBusy: isRunning,
                activeWorkerCount: isRunning ? 1 : 0,
                totalSessionCount: 1,
                health: .healthy,
                lastActivityAt: 1_759_260_020_000,
                headline: isRunning ? "执行中" : "已完成",
                waves: [wave]
            )
        }

        // Seed running wave -> settle into rollover_recommended
        store.applySnapshot(sessions: [], workspaces: [makeWs(waveId: "w-10", isRunning: true, hygiene: hygieneTurn10)])
        store.applySnapshot(sessions: [], workspaces: [makeWs(waveId: "w-10", isRunning: false, hygiene: hygieneTurn10)])

        let peek1 = try XCTUnwrap(store.completionPeek)
        XCTAssertTrue(peek1.isPersistentRollover)
        XCTAssertTrue(peek1.rolloverTitle?.contains("开新窗") == true)
        XCTAssertTrue(peek1.rolloverMetrics?.contains("上下文 280K") == true)

        // Rollover peek lingers past .brief (1.2s) so user won't miss it, yet auto-dismisses cleanly after hover leave instead of hanging forever
        try await Task.sleep(for: .milliseconds(1400))
        XCTAssertNotNil(store.completionPeek, "换窗提示微展条应比普通 1.2s 驻留更久，避免瞬间闪过漏看")
        store.setCompletionPeekHovered(true)
        store.setCompletionPeekHovered(false)
        try await Task.sleep(for: .milliseconds(1700))
        XCTAssertNil(store.completionPeek, "鼠标移开换窗微展条后应温和自动收起，不长期挡住顶部标签栏")

        // Re-present turn 10 rollover peek and verify explicit per-turn dismiss only snoozes 1 turn
        store.applySnapshot(sessions: [], workspaces: [makeWs(waveId: "w-10b", isRunning: true, hygiene: hygieneTurn10)])
        store.applySnapshot(sessions: [], workspaces: [makeWs(waveId: "w-10b", isRunning: false, hygiene: hygieneTurn10)])
        XCTAssertNotNil(store.completionPeek)
        store.dismissCompletionPeekRolloverForCurrentTurn()
        XCTAssertNil(store.completionPeek)
        XCTAssertTrue(store.isSessionHygieneSnoozed(sessionId: "sess-sticky-1", currentTurnCount: 10))
        XCTAssertFalse(store.isSessionHygieneSnoozed(sessionId: "sess-sticky-1", currentTurnCount: 11))

        // Next turn (turn 11) starts and finishes -> rollover peek appears again right after the conversation
        let hygieneTurn11 = SessionHygieneReport(
            sessionId: "sess-sticky-1",
            level: "rollover_recommended",
            headline: "建议切换新会话",
            summary: "4 项预警叠加 · 上下文 295K · 响应 14.8s",
            reasons: hygieneTurn10.reasons,
            compactionCount: 11,
            sessionAgeHours: 5.2,
            turnCount: 11,
            latencyDegradationRatio: 2.8,
            recentMedianLatencyMs: 14_800,
            latestContextTokens: 295_000,
            contextWindowTokens: 1_000_000
        )
        store.applySnapshot(sessions: [], workspaces: [makeWs(waveId: "w-11", isRunning: true, hygiene: hygieneTurn11)])
        store.applySnapshot(sessions: [], workspaces: [makeWs(waveId: "w-11", isRunning: false, hygiene: hygieneTurn11)])
        let peek2 = try XCTUnwrap(store.completionPeek)
        XCTAssertTrue(peek2.isPersistentRollover)
        XCTAssertTrue(peek2.rolloverMetrics?.contains("295K") == true)

        // Geometry for rollover peek is wider and taller than standard peek while default stays backward-compatible
        let metrics = NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1512, height: 982),
            hasNotch: true,
            notchWidth: 200,
            notchHeight: 34,
            collapsedSize: CGSize(width: 272, height: 34),
            expandedSize: NotchGeometry.expandedSize
        )
        let standardSize = NotchGeometry.peekSize(for: metrics)
        let rolloverSize = NotchGeometry.peekSize(for: metrics, isRollover: true)
        XCTAssertEqual(standardSize.width, NotchGeometry.completionPeekMinWidth)
        XCTAssertEqual(rolloverSize.width, NotchGeometry.rolloverPeekMinWidth)
        XCTAssertEqual(rolloverSize.height, metrics.collapsedSize.height + NotchGeometry.rolloverPeekShelfHeight)

        // Offscreen render rollover CompletionPeekBarView cleanly
        let rolloverPeekView = CompletionPeekBarView(peek: peek2, onTap: {})
            .frame(width: rolloverSize.width, height: NotchGeometry.rolloverPeekShelfHeight)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: rolloverPeekView)
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage)
    }

    // MARK: - 7. Immune Trace Provenance & False-Positive Feedback Loop

    func testSessionHygieneReportDecodesTraceIdAndOmitsGracefullyWhenMissing() throws {
        let withTraceJSON = """
        {
          "sessionId": "sess-trace-1",
          "level": "rollover_recommended",
          "headline": "建议趁现在开新窗",
          "summary": "压缩底噪 68%",
          "reasons": [],
          "compactionCount": 3,
          "sessionAgeHours": 1.2,
          "turnCount": 9,
          "traceId": "hygiene-sess-trace-1-9"
        }
        """
        let withoutTraceJSON = """
        {
          "sessionId": "sess-trace-2",
          "level": "rollover_recommended",
          "headline": "建议趁现在开新窗",
          "summary": "压缩底噪 68%",
          "reasons": [],
          "compactionCount": 2,
          "sessionAgeHours": 0.9,
          "turnCount": 6
        }
        """

        let decoder = JSONDecoder()
        let reportWithTrace = try decoder.decode(SessionHygieneReport.self, from: Data(withTraceJSON.utf8))
        XCTAssertEqual(reportWithTrace.traceId, "hygiene-sess-trace-1-9")

        let reportWithoutTrace = try decoder.decode(SessionHygieneReport.self, from: Data(withoutTraceJSON.utf8))
        XCTAssertNil(reportWithoutTrace.traceId)
    }

    func testImmuneTraceServerMessageDecodingAndClientMessageEncoding() throws {
        let detailJSON = """
        {
          "type": "immune_trace_detail",
          "requestId": "req-trace-1",
          "ok": true,
          "traceId": "trace-abc",
          "trace": {
            "traceId": "trace-abc",
            "timestamp": 1765500123000,
            "sessionId": "sess-trace-1",
            "waveId": "wave-42",
            "agent": "codex",
            "projectKey": "/Users/dev/work/agentBuild",
            "ruleId": "compaction_floor_high",
            "category": "hygiene",
            "mode": "alert",
            "evidence": {
              "citedFactIds": ["fact-1", "fact-2"],
              "summary": "压缩后底噪 68% 超过阈值",
              "metrics": {
                "compactionCount": 3,
                "postCompactionFloorRatio": 0.68,
                "agentMode": "codex",
                "isRollover": true
              },
              "thresholds": {
                "rolloverCompactionCountWithFloor": 2,
                "rolloverPostCompactionFloorRatio": 0.6
              },
              "errorFingerprint": "fp-none",
              "commandNormalized": "npm test",
              "affectedFiles": ["src/app.ts"]
            },
            "counterfactual": {
              "status": "inconclusive",
              "evaluatedAt": 1765500200000,
              "extraFailureSteps": 2,
              "extraWastedMs": 4500,
              "note": "alert_only"
            },
            "userFeedback": "none"
          },
          "ts": 1765500300000
        }
        """

        let decoder = JSONDecoder()
        let detailMessage = try decoder.decode(IpcServerMessage.self, from: Data(detailJSON.utf8))
        guard case let .immuneTraceDetail(reqId, ok, traceId, trace, error) = detailMessage else {
            return XCTFail("expected .immuneTraceDetail, got \(detailMessage)")
        }
        XCTAssertEqual(reqId, "req-trace-1")
        XCTAssertTrue(ok)
        XCTAssertEqual(traceId, "trace-abc")
        XCTAssertNil(error)
        let dto = try XCTUnwrap(trace)
        XCTAssertEqual(dto.ruleId, "compaction_floor_high")
        XCTAssertEqual(dto.evidence.citedFactIds, ["fact-1", "fact-2"])
        XCTAssertEqual(dto.evidence.metrics?["compactionCount"], .int(3))
        XCTAssertEqual(dto.evidence.metrics?["compactionCount"]?.displayString, "3")
        XCTAssertEqual(dto.evidence.metrics?["postCompactionFloorRatio"], .double(0.68))
        XCTAssertEqual(dto.evidence.metrics?["postCompactionFloorRatio"]?.displayString, "0.68")
        XCTAssertEqual(dto.evidence.metrics?["agentMode"], .string("codex"))
        XCTAssertEqual(dto.evidence.metrics?["agentMode"]?.displayString, "codex")
        XCTAssertEqual(dto.evidence.metrics?["isRollover"], .bool(true))
        XCTAssertEqual(dto.evidence.metrics?["isRollover"]?.displayString, "true")
        XCTAssertEqual(dto.counterfactual.status, "inconclusive")
        XCTAssertEqual(dto.counterfactual.extraFailureSteps, 2)
        XCTAssertEqual(dto.userFeedback, "none")

        let feedbackResultJSON = """
        {
          "type": "immune_trace_feedback_result",
          "requestId": "req-fb-1",
          "ok": true,
          "traceId": "trace-abc",
          "feedback": "false_positive",
          "message": "已记录用户反馈",
          "ts": 1765500400000
        }
        """
        let feedbackMessage = try decoder.decode(IpcServerMessage.self, from: Data(feedbackResultJSON.utf8))
        guard case let .immuneTraceFeedbackResult(fbReqId, fbOk, fbTraceId, fbValue, fbMsg) = feedbackMessage else {
            return XCTFail("expected .immuneTraceFeedbackResult, got \(feedbackMessage)")
        }
        XCTAssertEqual(fbReqId, "req-fb-1")
        XCTAssertTrue(fbOk)
        XCTAssertEqual(fbTraceId, "trace-abc")
        XCTAssertEqual(fbValue, "false_positive")
        XCTAssertEqual(fbMsg, "已记录用户反馈")

        let encoder = JSONEncoder()
        let getPayload = try encoder.encode(IpcClientMessage.immuneTraceGet(requestId: "r-get", traceId: "trace-abc"))
        let getObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: getPayload) as? [String: Any])
        XCTAssertEqual(getObj["type"] as? String, "immune_trace_get")
        XCTAssertEqual(getObj["requestId"] as? String, "r-get")
        XCTAssertEqual(getObj["traceId"] as? String, "trace-abc")

        let fbPayload = try encoder.encode(
            IpcClientMessage.immuneTraceFeedback(
                requestId: "r-fb",
                traceId: "trace-abc",
                feedback: "false_positive",
                note: "正常长对话"
            )
        )
        let fbObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: fbPayload) as? [String: Any])
        XCTAssertEqual(fbObj["type"] as? String, "immune_trace_feedback")
        XCTAssertEqual(fbObj["requestId"] as? String, "r-fb")
        XCTAssertEqual(fbObj["traceId"] as? String, "trace-abc")
        XCTAssertEqual(fbObj["feedback"] as? String, "false_positive")
        XCTAssertEqual(fbObj["note"] as? String, "正常长对话")
    }

    @MainActor
    func testPulseStoreImmuneTraceLifecycleAndFeedbackRollback() {
        let suiteName = "SessionHygieneTests.ImmuneTrace.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-immune-trace-\(UUID().uuidString).sock",
            userDefaults: defaults
        )

        let traceId = "trace-hygiene-001"
        store.fetchImmuneTraceDetail(traceId: traceId)
        XCTAssertTrue(store.loadingImmuneTraceIds.contains(traceId))

        let detail = ImmuneTraceDetailDTO(
            traceId: traceId,
            timestamp: 1_765_500_000_000,
            sessionId: "sess-hygiene-1",
            waveId: "wave-hygiene",
            agent: "codex",
            ruleId: "compaction_floor_high",
            category: "hygiene",
            mode: "alert",
            evidence: ImmuneTraceEvidenceDTO(
                citedFactIds: [],
                summary: "压缩底噪 68%",
                metrics: ["postCompactionFloorRatio": .double(0.68)],
                thresholds: ["rolloverPostCompactionFloorRatio": .double(0.6)]
            ),
            counterfactual: ImmuneCounterfactualDTO(status: "inconclusive"),
            userFeedback: "none"
        )
        store.handle(.immuneTraceDetail(requestId: "req-1", ok: true, traceId: traceId, trace: detail, error: nil))
        XCTAssertFalse(store.loadingImmuneTraceIds.contains(traceId))
        XCTAssertEqual(store.immuneTraceDetails[traceId], detail)

        store.submitImmuneTraceFeedback(traceId: traceId, feedback: "false_positive")
        XCTAssertEqual(store.immuneTraceFeedbackById[traceId], "false_positive")
        XCTAssertEqual(store.toastMessage, "已标记误报，将用于调优规则 ✓")

        store.handle(.immuneTraceFeedbackResult(
            requestId: "req-2",
            ok: false,
            traceId: traceId,
            feedback: "false_positive",
            message: "写入失败"
        ))
        XCTAssertEqual(store.immuneTraceFeedbackById[traceId], "none")
        XCTAssertEqual(store.toastMessage, "反馈未保存：写入失败")

        store.submitImmuneTraceFeedback(traceId: traceId, feedback: "false_positive")
        store.handle(.immuneTraceFeedbackResult(
            requestId: "req-3",
            ok: true,
            traceId: traceId,
            feedback: "false_positive",
            message: "ok"
        ))
        XCTAssertEqual(store.immuneTraceFeedbackById[traceId], "false_positive")
        XCTAssertEqual(store.immuneTraceDetails[traceId]?.userFeedback, "false_positive")
    }

    @MainActor
    func testWaveCardWithHygieneTraceIdRendersOffscreenWithoutCrash() {
        let suiteName = "SessionHygieneTests.TraceRender.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-hygiene-trace-render-\(UUID().uuidString).sock",
            userDefaults: defaults
        )

        let hygieneWithTrace = SessionHygieneReport(
            sessionId: "sess-hygiene-trace",
            level: "rollover_recommended",
            headline: "建议趁现在开新窗",
            summary: "压缩底噪 68% · 响应 12.4s",
            reasons: [
                SessionHygieneReason(
                    code: "compaction_floor_high",
                    severity: "alert",
                    label: "压缩底噪过高",
                    detail: "压缩后仍占 68%"
                )
            ],
            compactionCount: 3,
            sessionAgeHours: 2.1,
            turnCount: 11,
            traceId: "hygiene-sess-hygiene-trace-11"
        )

        let wave = makeWave(isRunning: false, sessionHygiene: hygieneWithTrace)
        let card = WaveCard(store: store, wave: wave, isFocusCard: true)
            .frame(width: 460)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: card)
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage)
    }
}
