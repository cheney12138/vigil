import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class LlmUsageAuditViewTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private final class RawJsonRecorder: @unchecked Sendable {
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
    }

    private func makeConnectedStore() -> (store: PulseStore, recorder: RawJsonRecorder) {
        let suiteName = "LlmUsageAuditViewTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)

        let client = PulseSocketClient(socketPath: "/tmp/nonexistent-audit-\(UUID().uuidString).sock")
        let recorder = RawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        store.setConnectedRunningForTesting(true)
        return (store, recorder)
    }

    // MARK: - 1. IPC 协议编解码与容错

    func testDecodesFullAndPartialLlmUsageAuditUpdatePayload() throws {
        let fullJson = """
        {
          "type": "llm_usage_audit_update",
          "ts": 1765500500000,
          "audit": {
            "generatedAt": 1765500500000,
            "ledgerPath": "/Users/test/.agentpulse/usage-ledger.jsonl",
            "today": {
              "remoteCalls": 2,
              "localCacheHits": 1,
              "degradedCalls": 1,
              "promptTokens": 11000,
              "completionTokens": 13100,
              "totalTokens": 24100,
              "promptCacheHitTokens": 2200,
              "avgLatencyMs": 1850,
              "lastCallAt": 1765500400000,
              "byCategory": [
                {
                  "reason": "project_retrospective",
                  "label": "项目深度复盘",
                  "triggerNote": "仅手动点击复盘时触发",
                  "remoteCalls": 1,
                  "localCacheHits": 0,
                  "degradedCalls": 0,
                  "promptTokens": 10000,
                  "completionTokens": 12000,
                  "totalTokens": 22000,
                  "promptCacheHitTokens": 2000,
                  "avgLatencyMs": 2800,
                  "lastCallAt": 1765500400000
                }
              ]
            },
            "last7Days": {
              "remoteCalls": 5,
              "localCacheHits": 2,
              "degradedCalls": 1,
              "promptTokens": 50000,
              "completionTokens": 20000,
              "totalTokens": 70000,
              "promptCacheHitTokens": 14000,
              "avgLatencyMs": 1240,
              "byCategory": []
            },
            "allTime": {
              "remoteCalls": 10,
              "localCacheHits": 4,
              "degradedCalls": 1,
              "promptTokens": 100000,
              "completionTokens": 50000,
              "totalTokens": 150000,
              "promptCacheHitTokens": 30000,
              "avgLatencyMs": 980,
              "byCategory": [
                {
                  "reason": "manual_request",
                  "label": "灵动岛手动解读",
                  "triggerNote": "点击灵动岛 AI 图标时触发",
                  "remoteCalls": 6,
                  "localCacheHits": 3,
                  "degradedCalls": 0,
                  "promptTokens": 40000,
                  "completionTokens": 12000,
                  "totalTokens": 52000,
                  "promptCacheHitTokens": 15000,
                  "avgLatencyMs": 620
                }
              ]
            },
            "recentRecords": [
              {
                "ts": 1765500400000,
                "provider": "catboss",
                "model": "catpaw/deepseek-v4.1-flash",
                "sessionId": "sess-1",
                "targetId": "honour",
                "reason": "project_retrospective",
                "outcome": "remote_call",
                "promptTokens": 10000,
                "completionTokens": 12000,
                "totalTokens": 22000,
                "promptCacheHitTokens": 2000,
                "latencyMs": 2800
              },
              {
                "ts": 1765500400000,
                "provider": "catboss",
                "model": "catpaw/deepseek-v4.1-flash",
                "sessionId": "sess-2",
                "targetId": "glance",
                "reason": "manual_request",
                "outcome": "local_hit",
                "promptTokens": 0,
                "completionTokens": 0,
                "totalTokens": 0,
                "promptCacheHitTokens": 0,
                "latencyMs": 2
              }
            ]
          }
        }
        """

        let message = try JSONDecoder().decode(IpcServerMessage.self, from: Data(fullJson.utf8))
        guard case let .llmUsageAuditUpdate(audit, ts) = message else {
            return XCTFail("expected .llmUsageAuditUpdate, got \(message)")
        }
        XCTAssertEqual(ts, 1_765_500_500_000)
        XCTAssertEqual(audit.ledgerPath, "/Users/test/.agentpulse/usage-ledger.jsonl")
        XCTAssertEqual(audit.today.remoteCalls, 2)
        XCTAssertEqual(audit.today.localCacheHits, 1)
        XCTAssertEqual(audit.today.degradedCalls, 1)
        XCTAssertEqual(audit.today.totalEvents, 4)
        XCTAssertEqual(audit.today.promptCacheHitRate, 20)
        XCTAssertEqual(audit.today.byCategory.first?.id, "project_retrospective")
        XCTAssertEqual(audit.last7Days.totalTokens, 70000)
        XCTAssertEqual(audit.allTime.totalTokens, 150000)
        XCTAssertEqual(audit.recentRecords.count, 2)
        XCTAssertNotEqual(
            audit.recentRecords[0].id,
            audit.recentRecords[1].id,
            "相同时间戳的不同记录 id 不应发生碰撞"
        )

        // 缺失可选字段时的容错解码
        let partialJson = """
        {
          "type": "llm_usage_audit_update",
          "audit": {
            "today": {
              "remoteCalls": 1
            },
            "recentRecords": [
              {
                "ts": 1765500400000,
                "reason": "alert_review"
              }
            ]
          }
        }
        """
        let partialMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(partialJson.utf8))
        guard case let .llmUsageAuditUpdate(partialAudit, partialTs) = partialMsg else {
            return XCTFail("expected .llmUsageAuditUpdate for partial payload")
        }
        XCTAssertEqual(partialTs, 0)
        XCTAssertNil(partialAudit.ledgerPath)
        XCTAssertEqual(partialAudit.today.remoteCalls, 1)
        XCTAssertEqual(partialAudit.today.totalTokens, 0)
        XCTAssertNil(partialAudit.today.promptCacheHitRate)
        XCTAssertEqual(partialAudit.allTime, .empty)
        XCTAssertEqual(partialAudit.recentRecords.count, 1)
        XCTAssertEqual(partialAudit.recentRecords[0].provider, "unknown")
        XCTAssertEqual(partialAudit.recentRecords[0].outcome, "remote_call")

        // 客户端查询消息序列化
        let requestData = try JSONEncoder().encode(IpcClientMessage.llmUsageAuditGet(limit: 80))
        let requestObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: requestData) as? [String: Any]
        )
        XCTAssertEqual(requestObj["type"] as? String, "llm_usage_audit_get")
        XCTAssertEqual(requestObj["limit"] as? Int, 80)
    }

    // MARK: - 2. PulseStore 状态流

    func testPulseStoreRefreshAndUpdateLlmUsageAudit() throws {
        let (store, recorder) = makeConnectedStore()
        defer { store.stop() }

        XCTAssertNil(store.llmUsageAudit)
        XCTAssertFalse(store.isLoadingLlmUsageAudit)

        store.refreshLlmUsageAudit(limit: 80)
        XCTAssertTrue(store.isLoadingLlmUsageAudit)

        let sentJson = try XCTUnwrap(recorder.snapshot().last)
        let sentObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(sentJson.utf8)) as? [String: Any]
        )
        XCTAssertEqual(sentObj["type"] as? String, "llm_usage_audit_get")
        XCTAssertEqual(sentObj["limit"] as? Int, 80)

        let auditSnapshot = LlmUsageAuditSnapshot(
            generatedAt: 1_765_500_500_000,
            ledgerPath: "~/.agentpulse/usage-ledger.jsonl",
            today: LlmUsageWindowStats(
                remoteCalls: 3,
                localCacheHits: 1,
                degradedCalls: 0,
                promptTokens: 5000,
                completionTokens: 2000,
                totalTokens: 7000,
                promptCacheHitTokens: 1000,
                avgLatencyMs: 650
            ),
            last7Days: LlmUsageWindowStats(remoteCalls: 3, totalTokens: 7000),
            allTime: LlmUsageWindowStats(remoteCalls: 3, totalTokens: 7000),
            recentRecords: [
                LlmUsageAuditRecord(
                    ts: 1_765_500_500_000,
                    provider: "deepseek",
                    model: "deepseek-chat",
                    sessionId: "s-1",
                    targetId: "agentBuild",
                    reason: "project_retrospective",
                    outcome: "remote_call",
                    promptTokens: 5000,
                    completionTokens: 2000,
                    totalTokens: 7000,
                    promptCacheHitTokens: 1000,
                    latencyMs: 650
                )
            ]
        )

        store.handle(.llmUsageAuditUpdate(audit: auditSnapshot, ts: 1_765_500_500_000))
        XCTAssertFalse(store.isLoadingLlmUsageAudit)
        XCTAssertEqual(store.llmUsageAudit, auditSnapshot)

        // 断连后应复位加载态，但保留上次审计快照避免页面闪烁
        store.refreshLlmUsageAudit(limit: 40)
        XCTAssertTrue(store.isLoadingLlmUsageAudit)
        store.handleConnectionStatusChanged(false)
        XCTAssertFalse(store.isLoadingLlmUsageAudit)
        XCTAssertEqual(store.llmUsageAudit, auditSnapshot)
    }

    // MARK: - 3. 深度复盘单次 Token 格式化

    func testProjectRetrospectiveFormatReportUsage() {
        XCTAssertNil(ProjectRetrospectiveViewHelper.formatReportUsage(nil))
        XCTAssertNil(
            ProjectRetrospectiveViewHelper.formatReportUsage(
                RetrospectiveUsageSummary(promptTokens: 0, completionTokens: 0, totalTokens: 0)
            )
        )

        let small = RetrospectiveUsageSummary(promptTokens: 520, completionTokens: 340, totalTokens: 860)
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.formatReportUsage(small),
            "本次消耗 860 Token（输入 520 · 输出 340）"
        )

        let medium = RetrospectiveUsageSummary(promptTokens: 11_000, completionTokens: 13_100, totalTokens: 24_100)
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.formatReportUsage(medium),
            "本次消耗 24.1k Token（输入 11.0k · 输出 13.1k）"
        )

        let large = RetrospectiveUsageSummary(promptTokens: 1_050_000, completionTokens: 150_000, totalTokens: 1_200_000)
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.formatReportUsage(large),
            "本次消耗 1.2M Token（输入 1.1M · 输出 150.0k）"
        )
    }

    // MARK: - 4. LlmUsageAuditHelper 纯逻辑与视图渲染

    func testLlmUsageAuditHelperFormattingLabelsAndFiltering() {
        // Token 与耗时格式化
        XCTAssertEqual(LlmUsageAuditHelper.formatTokenCount(0), "0")
        XCTAssertEqual(LlmUsageAuditHelper.formatTokenCount(860), "860")
        XCTAssertEqual(LlmUsageAuditHelper.formatTokenCount(24_100), "24.1k")
        XCTAssertEqual(LlmUsageAuditHelper.formatTokenCount(1_200_000), "1.2M")
        XCTAssertEqual(LlmUsageAuditHelper.formatTokenCount(6_026_700_000), "6.0B")
        XCTAssertEqual(VigilSettingsFormat.tokens(355_130_000), "355.1M tok")
        XCTAssertEqual(VigilSettingsFormat.tokens(6_026_700_000), "6.0B tok")

        XCTAssertEqual(LlmUsageAuditHelper.formatLatency(0), "0ms")
        XCTAssertEqual(LlmUsageAuditHelper.formatLatency(420), "420ms")
        XCTAssertEqual(LlmUsageAuditHelper.formatLatency(55_800), "55.8s")

        // 场景中文标签（8 类全覆盖 + 兜底）
        XCTAssertEqual(LlmUsageAuditHelper.reasonLabel(for: "project_retrospective"), "项目复盘")
        XCTAssertEqual(LlmUsageAuditHelper.reasonLabel(for: "alert_review"), "异常告警诊断")
        XCTAssertEqual(LlmUsageAuditHelper.reasonLabel(for: "episode_closed"), "任务总结")
        XCTAssertEqual(LlmUsageAuditHelper.reasonLabel(for: "manual_request"), "灵动岛手动解读")
        XCTAssertEqual(LlmUsageAuditHelper.reasonLabel(for: "distill_semantic_judge"), "规则提取判断")
        XCTAssertEqual(LlmUsageAuditHelper.reasonLabel(for: "asset_review"), "经验 AI 复核")
        XCTAssertEqual(LlmUsageAuditHelper.reasonLabel(for: "asset_refine"), "经验追问改写")
        XCTAssertEqual(LlmUsageAuditHelper.reasonLabel(for: "connectivity_test"), "连接测试")
        XCTAssertEqual(LlmUsageAuditHelper.reasonLabel(for: "unknown_reason"), "其他 AI 调用")

        // 结果状态映射
        let remote = LlmUsageAuditHelper.outcomeLabel(for: "remote_call")
        XCTAssertEqual(remote.text, "成功")
        XCTAssertFalse(remote.isWarning)
        XCTAssertFalse(remote.isSaved)

        let localHit = LlmUsageAuditHelper.outcomeLabel(for: "local_hit")
        XCTAssertEqual(localHit.text, "本地免消耗")
        XCTAssertFalse(localHit.isWarning)
        XCTAssertTrue(localHit.isSaved)

        let degraded = LlmUsageAuditHelper.outcomeLabel(for: "degraded")
        XCTAssertEqual(degraded.text, "失败降级")
        XCTAssertTrue(degraded.isWarning)
        XCTAssertFalse(degraded.isSaved)

        // 时间窗与场景筛选
        let now = Date(timeIntervalSince1970: 1_765_540_800) // 固定基准时间戳
        let nowMs = now.timeIntervalSince1970 * 1000.0
        let twoDaysAgoMs = (now.timeIntervalSince1970 - 2 * 86_400) * 1000.0
        let tenDaysAgoMs = (now.timeIntervalSince1970 - 10 * 86_400) * 1000.0

        let records = [
            LlmUsageAuditRecord(ts: nowMs, targetId: "r-today", reason: "project_retrospective"),
            LlmUsageAuditRecord(ts: twoDaysAgoMs, targetId: "r-2d", reason: "manual_request"),
            LlmUsageAuditRecord(ts: tenDaysAgoMs, targetId: "r-10d", reason: "custom_unknown"),
        ]

        XCTAssertEqual(
            LlmUsageAuditHelper.filteredRecords(records, window: .today, categoryReason: nil, now: now).map(\.targetId),
            ["r-today"]
        )
        XCTAssertEqual(
            LlmUsageAuditHelper.filteredRecords(records, window: .last7Days, categoryReason: nil, now: now).map(\.targetId),
            ["r-today", "r-2d"]
        )
        XCTAssertEqual(
            LlmUsageAuditHelper.filteredRecords(records, window: .allTime, categoryReason: nil, now: now).map(\.targetId),
            ["r-today", "r-2d", "r-10d"]
        )
        XCTAssertEqual(
            LlmUsageAuditHelper.filteredRecords(records, window: .allTime, categoryReason: "manual_request", now: now).map(\.targetId),
            ["r-2d"]
        )
        XCTAssertEqual(
            LlmUsageAuditHelper.filteredRecords(records, window: .allTime, categoryReason: "other", now: now).map(\.targetId),
            ["r-10d"]
        )
    }

    func testLlmSettingsViewRendersAuditSectionOffscreenAndPassesRedlineChecks() throws {
        let (store, _) = makeConnectedStore()
        defer { store.stop() }

        let audit = LlmUsageAuditSnapshot(
            generatedAt: 1_765_500_500_000,
            ledgerPath: "~/.agentpulse/usage-ledger.jsonl",
            today: LlmUsageWindowStats(
                remoteCalls: 2,
                localCacheHits: 1,
                degradedCalls: 0,
                promptTokens: 11_000,
                completionTokens: 13_100,
                totalTokens: 24_100,
                promptCacheHitTokens: 4_500,
                avgLatencyMs: 2_300,
                byCategory: [
                    LlmUsageCategoryBreakdown(
                        reason: "project_retrospective",
                        label: "项目深度复盘",
                        triggerNote: "仅手动点击复盘时触发",
                        remoteCalls: 1,
                        promptTokens: 9_000,
                        completionTokens: 11_000,
                        totalTokens: 20_000,
                        promptCacheHitTokens: 3_600,
                        avgLatencyMs: 3_400
                    ),
                    LlmUsageCategoryBreakdown(
                        reason: "manual_request",
                        label: "灵动岛手动解读",
                        triggerNote: "点击灵动岛 AI 图标时触发",
                        remoteCalls: 1,
                        localCacheHits: 1,
                        promptTokens: 2_000,
                        completionTokens: 2_100,
                        totalTokens: 4_100,
                        promptCacheHitTokens: 900,
                        avgLatencyMs: 1_200
                    ),
                ]
            ),
            last7Days: LlmUsageWindowStats(remoteCalls: 2, localCacheHits: 1, promptTokens: 11_000, completionTokens: 13_100, totalTokens: 24_100, promptCacheHitTokens: 4_500, avgLatencyMs: 2_300),
            allTime: LlmUsageWindowStats(
                remoteCalls: 2,
                localCacheHits: 1,
                degradedCalls: 0,
                promptTokens: 11_000,
                completionTokens: 13_100,
                totalTokens: 24_100,
                promptCacheHitTokens: 4_500,
                avgLatencyMs: 2_300,
                byCategory: [
                    LlmUsageCategoryBreakdown(
                        reason: "project_retrospective",
                        label: "项目深度复盘",
                        triggerNote: "仅手动点击复盘时触发",
                        remoteCalls: 1,
                        promptTokens: 9_000,
                        completionTokens: 11_000,
                        totalTokens: 20_000,
                        promptCacheHitTokens: 3_600,
                        avgLatencyMs: 3_400
                    ),
                ]
            ),
            recentRecords: [
                LlmUsageAuditRecord(
                    ts: 1_765_500_500_000,
                    provider: "catboss",
                    model: "catpaw/deepseek-v4.1-flash",
                    sessionId: "sess-1",
                    targetId: "honour",
                    reason: "project_retrospective",
                    outcome: "remote_call",
                    promptTokens: 9_000,
                    completionTokens: 11_000,
                    totalTokens: 20_000,
                    promptCacheHitTokens: 3_600,
                    latencyMs: 3_400
                ),
            ]
        )
        store.handle(.llmUsageAuditUpdate(audit: audit, ts: 1_765_500_500_000))

        let view = LlmSettingsView(store: store)
            .frame(width: 720)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: view)
        renderer.scale = 1.0
        XCTAssertNotNil(renderer.cgImage)

        // 静态红线检查：禁用修饰符不得出现
        let llmViewPath = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/LlmSettingsView.swift")
        let source = try String(contentsOf: llmViewPath, encoding: .utf8)
        let codeOnly = source
            .components(separatedBy: .newlines)
            .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            .joined(separator: "\n")

        for forbidden in [".blur(", ".compositingGroup(", ".transition(.move(edge: .top))", "matchedGeometryEffect", "LazyVStack"] {
            XCTAssertFalse(codeOnly.contains(forbidden), "LlmSettingsView.swift 不得包含禁用写法: \(forbidden)")
        }
    }
}
