import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class M65AblationAndHygieneAuditTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private final class SentMessageRecorder: @unchecked Sendable {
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

    private func makeIsolatedStore() -> (store: PulseStore, recorder: SentMessageRecorder) {
        let suiteName = "M65AblationAndHygieneAuditTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let client = PulseSocketClient(socketPath: "/tmp/nonexistent-m65-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        return (store, recorder)
    }

    // MARK: - 1. Context Ablation DTO Decoding & Unknown Fallbacks

    func testContextAblationSnapshotAndActionResultDecodingWithFallbacks() throws {
        let json = """
        {
          "scannedAt": 1765000000000,
          "windowDays": 30,
          "scannedSessionsCount": 42,
          "totalAssets": 3,
          "totalAlwaysInPromptTokens": 4850,
          "zombieCount": 1,
          "zombieEstimatedTokens": 1200,
          "mechanicalCandidateCount": 1,
          "archivedCount": 1,
          "items": [
            {
              "id": "skill:unused-helper",
              "name": "unused-helper",
              "path": "/Users/dev/.agents/skills/unused-helper/SKILL.md",
              "kind": "skill",
              "scope": "global",
              "hostSource": "agents",
              "byteSize": 3200,
              "estimatedTokens": 1200,
              "alwaysInPrompt": false,
              "indexEstimatedTokens": 85,
              "openCount30d": 0,
              "verdict": "zombie_unused",
              "canArchive": true,
              "mechanicalCandidates": [],
              "recommendation": "近 30 天内未被打开过，可安全归档释放索引空间"
            },
            {
              "id": "doc:agents-md",
              "name": "AGENTS.md",
              "path": "/Users/dev/work/AGENTS.md",
              "kind": "instruction_doc",
              "scope": "project",
              "hostSource": "project",
              "byteSize": 8400,
              "estimatedTokens": 3100,
              "alwaysInPrompt": true,
              "indexEstimatedTokens": 3100,
              "openCount30d": 18,
              "lastOpenedAt": 1764999000000,
              "verdict": "mechanical_candidate",
              "canArchive": false,
              "mechanicalCandidates": [
                {
                  "lineExcerpt": "严禁在 SwiftUI 中使用 .blur() 或 .compositingGroup()",
                  "suggestedGuardKind": "code_rule",
                  "reason": "可转为 0-Token 静态代码规则检查"
                },
                {
                  "lineExcerpt": "每次改动必须通过 npm run typecheck",
                  "suggestedGuardKind": "delivery_contract",
                  "reason": "可转为提交前必检契约"
                },
                {
                  "lineExcerpt": "切勿运行 rm -rf",
                  "suggestedGuardKind": "future_guard_kind",
                  "reason": "未来扩展规则形态"
                }
              ],
              "recommendation": "建议先将可机械化条款转为硬门禁后再删减文档"
            },
            {
              "id": "rule:future-item",
              "name": "legacy-cursor-rule",
              "path": "/Users/dev/.vigil/ablation-archive/legacy/SKILL.md",
              "kind": "future_asset_kind",
              "scope": "future_scope",
              "hostSource": "cursor",
              "byteSize": 640,
              "estimatedTokens": 210,
              "alwaysInPrompt": true,
              "indexEstimatedTokens": 210,
              "openCount30d": 0,
              "verdict": "future_verdict",
              "canArchive": false,
              "archivedAt": 1764900000000,
              "originalPath": "/Users/dev/work/.cursor/rules/legacy.mdc"
            }
          ],
          "ablationPrompt": "请按实测数据精简 AGENTS.md 中的可机械化条款。"
        }
        """

        let snapshot = try JSONDecoder().decode(ContextAblationSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(snapshot.windowDays, 30)
        XCTAssertEqual(snapshot.scannedSessionsCount, 42)
        XCTAssertEqual(snapshot.totalAlwaysInPromptTokens, 4850)
        XCTAssertEqual(snapshot.zombieCount, 1)
        XCTAssertEqual(snapshot.items.count, 3)

        let zombie = snapshot.items[0]
        XCTAssertEqual(zombie.kind, .skill)
        XCTAssertEqual(zombie.kind.displayLabel, "Skill")
        XCTAssertEqual(zombie.scope, .global)
        XCTAssertEqual(zombie.scope.displayLabel, "全局")
        XCTAssertEqual(zombie.verdict, .zombieUnused)
        XCTAssertNil(zombie.lastOpenedAt)
        XCTAssertTrue(zombie.canArchive)

        let doc = snapshot.items[1]
        XCTAssertEqual(doc.kind, .instructionDoc)
        XCTAssertEqual(doc.kind.displayLabel, "指令文档")
        XCTAssertEqual(doc.scope, .project)
        XCTAssertEqual(doc.scope.displayLabel, "项目")
        XCTAssertEqual(doc.verdict, .mechanicalCandidate)
        XCTAssertEqual(doc.mechanicalCandidates.count, 3)
        XCTAssertEqual(doc.mechanicalCandidates[0].suggestedGuardKind, .codeRule)
        XCTAssertEqual(doc.mechanicalCandidates[0].suggestedGuardKind.displayLabel, "代码检查规则")
        XCTAssertEqual(doc.mechanicalCandidates[1].suggestedGuardKind, .deliveryContract)
        XCTAssertEqual(doc.mechanicalCandidates[1].suggestedGuardKind.displayLabel, "提交前检查")
        XCTAssertEqual(doc.mechanicalCandidates[2].suggestedGuardKind, .unknown("future_guard_kind"))
        XCTAssertFalse(doc.mechanicalCandidates[0].id.isEmpty)

        let unknownItem = snapshot.items[2]
        XCTAssertEqual(unknownItem.kind, .unknown("future_asset_kind"))
        XCTAssertEqual(unknownItem.scope, .unknown("future_scope"))
        XCTAssertEqual(unknownItem.verdict, .unknown("future_verdict"))
        XCTAssertEqual(unknownItem.recommendation, "")
        XCTAssertEqual(ContextAssetKind.ruleFile.displayLabel, "规则文件")
        XCTAssertEqual(MechanicalGuardSuggestionKind.commandGuard.displayLabel, "命令拦截规则")

        // Round-trip encode/decode preserves unknown rawValue
        let reEncoded = try JSONEncoder().encode(snapshot)
        let reDecoded = try JSONDecoder().decode(ContextAblationSnapshot.self, from: reEncoded)
        XCTAssertEqual(reDecoded, snapshot)

        let actionJson = """
        {
          "ok": true,
          "action": "archive",
          "assetId": "skill:unused-helper",
          "archivePath": "/Users/dev/.vigil/ablation-archive/unused-helper/payload"
        }
        """
        let actionResult = try JSONDecoder().decode(ContextAblationActionResult.self, from: Data(actionJson.utf8))
        XCTAssertTrue(actionResult.ok)
        XCTAssertEqual(actionResult.action, "archive")
        XCTAssertEqual(actionResult.assetId, "skill:unused-helper")
        XCTAssertNil(actionResult.restoredPath)
        XCTAssertNil(actionResult.error)
        XCTAssertNil(actionResult.snapshot)

        // Old JSON without symlink fields defaults all 4 optional fields to nil
        XCTAssertNil(zombie.isSymlink)
        XCTAssertNil(zombie.mountCount)
        XCTAssertNil(zombie.mountedPaths)
        XCTAssertNil(zombie.canonicalSourcePath)
    }

    func testContextAssetAuditItemSymlinkAndMultiHostFieldsDecodingAndCompatibility() throws {
        let withSymlinkJson = """
        {
          "id": "skill:cc-switch-shared",
          "name": "cc-switch-shared",
          "path": "/Users/dev/.claude/skills/cc-switch-shared/SKILL.md",
          "kind": "skill",
          "scope": "global",
          "hostSource": "claude",
          "byteSize": 4096,
          "estimatedTokens": 1100,
          "alwaysInPrompt": false,
          "indexEstimatedTokens": 70,
          "openCount30d": 0,
          "verdict": "zombie_unused",
          "canArchive": true,
          "mechanicalCandidates": [],
          "recommendation": "仅解除当前宿主软链挂载，不影响其他宿主与源目录",
          "isSymlink": true,
          "mountCount": 3,
          "mountedPaths": [
            "/Users/dev/.claude/skills/cc-switch-shared/SKILL.md",
            "/Users/dev/.codex/skills/cc-switch-shared/SKILL.md",
            "/Users/dev/.agents/skills/cc-switch-shared/SKILL.md"
          ],
          "canonicalSourcePath": "/Users/dev/.cc-switch/skills/cc-switch-shared/SKILL.md"
        }
        """
        let symlinkItem = try JSONDecoder().decode(ContextAssetAuditItem.self, from: Data(withSymlinkJson.utf8))
        XCTAssertEqual(symlinkItem.isSymlink, true)
        XCTAssertEqual(symlinkItem.mountCount, 3)
        XCTAssertEqual(symlinkItem.mountedPaths?.count, 3)
        XCTAssertEqual(symlinkItem.canonicalSourcePath, "/Users/dev/.cc-switch/skills/cc-switch-shared/SKILL.md")

        let reEncoded = try JSONEncoder().encode(symlinkItem)
        let reDecoded = try JSONDecoder().decode(ContextAssetAuditItem.self, from: reEncoded)
        XCTAssertEqual(reDecoded, symlinkItem)

        let legacyJson = """
        {
          "id": "skill:legacy-no-symlink-fields",
          "name": "legacy-skill",
          "path": "/Users/dev/.agents/skills/legacy-skill/SKILL.md",
          "kind": "skill",
          "scope": "global",
          "hostSource": "agents",
          "byteSize": 1024,
          "estimatedTokens": 300,
          "alwaysInPrompt": false,
          "indexEstimatedTokens": 40,
          "openCount30d": 5,
          "verdict": "active",
          "canArchive": false
        }
        """
        let legacyItem = try JSONDecoder().decode(ContextAssetAuditItem.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(legacyItem.id, "skill:legacy-no-symlink-fields")
        XCTAssertNil(legacyItem.isSymlink)
        XCTAssertNil(legacyItem.mountCount)
        XCTAssertNil(legacyItem.mountedPaths)
        XCTAssertNil(legacyItem.canonicalSourcePath)
    }

    // MARK: - 2. Session Hygiene Audit DTO Decoding & Unknown Fallbacks

    func testSessionHygieneAuditSnapshotDecodingWithNullRatesAndUnknownEnums() throws {
        let json = """
        {
          "generatedAt": 1765000100000,
          "sinceDays": 14,
          "totalSessions": 2,
          "totalAlerts": 3,
          "adoptedCount": 1,
          "ignoredDegradedCount": 0,
          "ignoredRecoveredCount": 0,
          "falsePositiveCount": 0,
          "adoptionRate": null,
          "falsePositiveRate": 0.0,
          "sessions": [
            {
              "sessionId": "sess-1",
              "projectKey": "/Users/dev/work/agentBuild",
              "agent": "claude-code",
              "firstAlertAt": 1765000010000,
              "lastAlertAt": 1765000050000,
              "totalAlerts": 2,
              "compactSuggestedCount": 1,
              "rolloverSuggestedCount": 1,
              "urgentRolloverCount": 0,
              "latestTier": "rollover_recommended",
              "outcome": "adopted_rolled_over",
              "outcomeSummary": "已切新窗",
              "peakContextFillRatio": 0.86,
              "peakLatencyMs": 42100,
              "falsePositiveCount": 0,
              "events": [
                {
                  "traceId": "trace-h-1",
                  "timestamp": 1765000010000,
                  "tier": "compact_recoverable",
                  "primaryReason": "上下文接近 78%，建议先执行压缩",
                  "summary": "上下文填充偏高，可通过 /compact 回收",
                  "contextFillRatio": 0.78,
                  "compactionCount": 0,
                  "recentMedianLatencyMs": 12000,
                  "activeWindowImageCount": 1,
                  "userFeedback": "none",
                  "counterfactualStatus": "confirmed_waste"
                },
                {
                  "traceId": "trace-h-2",
                  "timestamp": 1765000050000,
                  "tier": "rollover_recommended",
                  "primaryReason": "已连续压缩 2 次，建议新开会话窗口",
                  "summary": "多次压缩后建议切换新窗口保持效率",
                  "userFeedback": "helpful",
                  "counterfactualStatus": "confirmed_waste",
                  "extraWastedMs": 18500,
                  "note": "会话在提醒后结束或切换新窗（adopted_rolled_over）"
                }
              ]
            },
            {
              "sessionId": "sess-future",
              "projectKey": "/Users/dev/work/demo",
              "agent": "codex",
              "firstAlertAt": 1765000080000,
              "lastAlertAt": 1765000080000,
              "totalAlerts": 1,
              "compactSuggestedCount": 0,
              "rolloverSuggestedCount": 0,
              "urgentRolloverCount": 0,
              "latestTier": "future_tier",
              "outcome": "future_outcome",
              "outcomeSummary": "未来状态",
              "falsePositiveCount": 0,
              "events": [
                {
                  "traceId": "trace-h-3",
                  "timestamp": 1765000080000,
                  "tier": "urgent_rollover",
                  "primaryReason": "延迟持续恶化",
                  "summary": "建议立即切窗",
                  "userFeedback": "future_feedback",
                  "counterfactualStatus": "future_cf_status"
                }
              ]
            }
          ]
        }
        """

        let snapshot = try JSONDecoder().decode(SessionHygieneAuditSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(snapshot.sinceDays, 14)
        XCTAssertEqual(snapshot.totalSessions, 2)
        XCTAssertNil(snapshot.adoptionRate)
        XCTAssertEqual(snapshot.falsePositiveRate, 0.0)
        XCTAssertEqual(snapshot.sessions.count, 2)

        let firstRow = snapshot.sessions[0]
        XCTAssertEqual(firstRow.id, "sess-1")
        XCTAssertEqual(firstRow.latestTier, .rolloverRecommended)
        XCTAssertEqual(firstRow.latestTier.displayLabel, "建议开新窗")
        XCTAssertEqual(firstRow.outcome, .adoptedRolledOver)
        XCTAssertEqual(firstRow.outcome.displayLabel, "已切新窗")
        XCTAssertEqual(firstRow.events[0].id, "trace-h-1")
        XCTAssertEqual(firstRow.events[0].tier, .compactRecoverable)
        XCTAssertEqual(firstRow.events[0].tier.displayLabel, "建议 /compact")
        XCTAssertEqual(firstRow.events[0].userFeedback, .none)
        XCTAssertEqual(firstRow.events[0].counterfactualStatus, .confirmedWaste)
        XCTAssertEqual(firstRow.events[1].userFeedback, .helpful)

        let futureRow = snapshot.sessions[1]
        XCTAssertEqual(futureRow.latestTier, .unknown("future_tier"))
        XCTAssertEqual(futureRow.outcome, .unknown("future_outcome"))
        XCTAssertEqual(futureRow.events[0].tier, .urgentRollover)
        XCTAssertEqual(futureRow.events[0].tier.displayLabel, "立即开新窗")
        XCTAssertEqual(futureRow.events[0].userFeedback, .unknown("future_feedback"))
        XCTAssertEqual(futureRow.events[0].counterfactualStatus, .unknown("future_cf_status"))

        // Labels for remaining known outcomes
        XCTAssertEqual(HygieneSessionOutcome.adoptedCompacted.displayLabel, "已采纳压缩")
        XCTAssertEqual(HygieneSessionOutcome.ignoredDegraded.displayLabel, "忽略后变慢")
        XCTAssertEqual(HygieneSessionOutcome.ignoredRecovered.displayLabel, "忽略后平稳")
        XCTAssertEqual(HygieneSessionOutcome.falsePositive.displayLabel, "已标误报")
        XCTAssertEqual(HygieneSessionOutcome.pending.displayLabel, "观察中")
    }

    // MARK: - 3. Client & Server IPC Messages

    func testM65ClientIpcMessagesEncoding() throws {
        let encoder = JSONEncoder()

        let scanData = try encoder.encode(IpcClientMessage.contextAblationScan(requestId: "req-scan", windowDays: 30))
        let scanObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: scanData) as? [String: Any])
        XCTAssertEqual(scanObj["type"] as? String, "context_ablation_scan")
        XCTAssertEqual(scanObj["requestId"] as? String, "req-scan")
        XCTAssertEqual(scanObj["windowDays"] as? Int, 30)

        let archiveData = try encoder.encode(IpcClientMessage.contextAblationArchive(requestId: "req-arch", assetId: "skill:foo"))
        let archiveObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: archiveData) as? [String: Any])
        XCTAssertEqual(archiveObj["type"] as? String, "context_ablation_archive")
        XCTAssertEqual(archiveObj["requestId"] as? String, "req-arch")
        XCTAssertEqual(archiveObj["assetId"] as? String, "skill:foo")

        let restoreData = try encoder.encode(IpcClientMessage.contextAblationRestore(requestId: "req-rest", assetId: "skill:foo"))
        let restoreObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: restoreData) as? [String: Any])
        XCTAssertEqual(restoreObj["type"] as? String, "context_ablation_restore")
        XCTAssertEqual(restoreObj["requestId"] as? String, "req-rest")
        XCTAssertEqual(restoreObj["assetId"] as? String, "skill:foo")

        let auditData = try encoder.encode(IpcClientMessage.hygieneSessionAudit(requestId: "req-audit", sinceDays: 7))
        let auditObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: auditData) as? [String: Any])
        XCTAssertEqual(auditObj["type"] as? String, "hygiene_session_audit")
        XCTAssertEqual(auditObj["requestId"] as? String, "req-audit")
        XCTAssertEqual(auditObj["sinceDays"] as? Int, 7)
    }

    func testM65ServerIpcMessagesDecoding() throws {
        let decoder = JSONDecoder()

        let snapshotMsgJson = """
        {
          "type": "context_ablation_snapshot",
          "requestId": "req-scan",
          "ok": true,
          "snapshot": {
            "scannedAt": 1765000000000,
            "windowDays": 30,
            "scannedSessionsCount": 12,
            "totalAssets": 1,
            "totalAlwaysInPromptTokens": 500,
            "zombieCount": 1,
            "zombieEstimatedTokens": 500,
            "mechanicalCandidateCount": 0,
            "archivedCount": 0,
            "items": [],
            "ablationPrompt": "Prompt"
          },
          "ts": 1765000000100
        }
        """
        let decodedSnap = try decoder.decode(IpcServerMessage.self, from: Data(snapshotMsgJson.utf8))
        guard case let .contextAblationSnapshot(reqId, ok, snap, error, ts) = decodedSnap else {
            return XCTFail("Expected .contextAblationSnapshot")
        }
        XCTAssertEqual(reqId, "req-scan")
        XCTAssertTrue(ok)
        XCTAssertEqual(snap?.zombieCount, 1)
        XCTAssertNil(error)
        XCTAssertEqual(ts, 1765000000100)

        let actionMsgJson = """
        {
          "type": "context_ablation_action_result",
          "requestId": "req-arch",
          "ok": true,
          "result": {
            "ok": true,
            "action": "archive",
            "assetId": "skill:foo",
            "archivePath": "/tmp/archive/foo"
          },
          "ts": 1765000000200
        }
        """
        let decodedAction = try decoder.decode(IpcServerMessage.self, from: Data(actionMsgJson.utf8))
        guard case let .contextAblationActionResult(aReqId, aOk, aResult, aTs) = decodedAction else {
            return XCTFail("Expected .contextAblationActionResult")
        }
        XCTAssertEqual(aReqId, "req-arch")
        XCTAssertTrue(aOk)
        XCTAssertEqual(aResult.action, "archive")
        XCTAssertEqual(aResult.assetId, "skill:foo")
        XCTAssertEqual(aResult.archivePath, "/tmp/archive/foo")
        XCTAssertEqual(aTs, 1765000000200)

        let hygieneMsgJson = """
        {
          "type": "hygiene_session_audit_result",
          "requestId": "req-audit",
          "ok": true,
          "snapshot": {
            "generatedAt": 1765000000300,
            "sinceDays": 14,
            "totalSessions": 1,
            "totalAlerts": 1,
            "adoptedCount": 0,
            "ignoredDegradedCount": 1,
            "ignoredRecoveredCount": 0,
            "falsePositiveCount": 0,
            "adoptionRate": 0.0,
            "falsePositiveRate": 0.0,
            "sessions": []
          },
          "ts": 1765000000300
        }
        """
        let decodedHygiene = try decoder.decode(IpcServerMessage.self, from: Data(hygieneMsgJson.utf8))
        guard case let .hygieneSessionAuditResult(hReqId, hOk, hSnap, hTs) = decodedHygiene else {
            return XCTFail("Expected .hygieneSessionAuditResult")
        }
        XCTAssertEqual(hReqId, "req-audit")
        XCTAssertTrue(hOk)
        XCTAssertEqual(hSnap.ignoredDegradedCount, 1)
        XCTAssertEqual(hTs, 1765000000300)
    }

    // MARK: - 4. PulseStore State Synchronization & Optimistic False-Positive Update

    func testPulseStoreContextAblationAndHygieneAuditSync() {
        let (store, recorder) = makeIsolatedStore()

        // 4a. Scan request & snapshot response
        store.refreshContextAblation(windowDays: 30)
        XCTAssertTrue(store.isContextAblationLoading)
        guard case let .contextAblationScan(_, sentWindow)? = recorder.snapshot().last else {
            return XCTFail("Expected .contextAblationScan")
        }
        XCTAssertEqual(sentWindow, 30)

        let zombieItem = ContextAssetAuditItem(
            id: "skill:zombie",
            name: "zombie",
            path: "/Users/dev/.agents/skills/zombie/SKILL.md",
            kind: .skill,
            scope: .global,
            hostSource: "agents",
            byteSize: 2400,
            estimatedTokens: 900,
            alwaysInPrompt: false,
            indexEstimatedTokens: 60,
            openCount30d: 0,
            verdict: .zombieUnused,
            canArchive: true
        )
        let scannedSnapshot = ContextAblationSnapshot(
            scannedAt: 1000,
            windowDays: 30,
            scannedSessionsCount: 10,
            totalAssets: 1,
            totalAlwaysInPromptTokens: 60,
            zombieCount: 1,
            zombieEstimatedTokens: 900,
            mechanicalCandidateCount: 0,
            archivedCount: 0,
            items: [zombieItem],
            ablationPrompt: "Prompt"
        )
        store.handle(.contextAblationSnapshot(requestId: nil, ok: true, snapshot: scannedSnapshot, error: nil, ts: 1000))
        XCTAssertFalse(store.isContextAblationLoading)
        XCTAssertEqual(store.contextAblationSnapshot, scannedSnapshot)

        // 4b. Archive request & action result updates snapshot + banner
        store.archiveContextAsset(assetId: "skill:zombie")
        XCTAssertEqual(store.contextAblationActionAssetId, "skill:zombie")
        guard case let .contextAblationArchive(_, archivedAssetId)? = recorder.snapshot().last else {
            return XCTFail("Expected .contextAblationArchive")
        }
        XCTAssertEqual(archivedAssetId, "skill:zombie")

        let archivedSnapshot = ContextAblationSnapshot(
            scannedAt: 1100,
            windowDays: 30,
            scannedSessionsCount: 10,
            totalAssets: 1,
            totalAlwaysInPromptTokens: 0,
            zombieCount: 0,
            zombieEstimatedTokens: 0,
            mechanicalCandidateCount: 0,
            archivedCount: 1,
            items: [],
            ablationPrompt: ""
        )
        store.handle(.contextAblationActionResult(
            requestId: nil,
            ok: true,
            result: ContextAblationActionResult(
                ok: true,
                action: "archive",
                assetId: "skill:zombie",
                archivePath: "/tmp/archive/zombie",
                snapshot: archivedSnapshot
            ),
            ts: 1100
        ))
        XCTAssertNil(store.contextAblationActionAssetId)
        XCTAssertEqual(store.contextAblationSnapshot?.archivedCount, 1)
        XCTAssertEqual(store.contextAblationBannerMessage, "已归档，可随时恢复")

        // 4c. Restore request & failure banner
        store.restoreContextAsset(assetId: "skill:zombie")
        XCTAssertEqual(store.contextAblationActionAssetId, "skill:zombie")
        guard case let .contextAblationRestore(_, restoredAssetId)? = recorder.snapshot().last else {
            return XCTFail("Expected .contextAblationRestore")
        }
        XCTAssertEqual(restoredAssetId, "skill:zombie")

        store.handle(.contextAblationActionResult(
            requestId: nil,
            ok: false,
            result: ContextAblationActionResult(
                ok: false,
                action: "restore",
                assetId: "skill:zombie",
                error: "目标路径已存在同名目录"
            ),
            ts: 1200
        ))
        XCTAssertNil(store.contextAblationActionAssetId)
        XCTAssertEqual(store.contextAblationBannerMessage, "目标路径已存在同名目录")

        // 4d. Hygiene session audit refresh & in-place optimistic update on immuneTraceFeedbackResult
        store.refreshHygieneSessionAudit(sinceDays: 7)
        XCTAssertTrue(store.isHygieneSessionAuditLoading)
        XCTAssertEqual(store.hygieneSessionAuditWindowDays, 7)
        guard case let .hygieneSessionAudit(_, sentSinceDays)? = recorder.snapshot().last else {
            return XCTFail("Expected .hygieneSessionAudit")
        }
        XCTAssertEqual(sentSinceDays, 7)

        let event1 = SessionHygieneAuditEvent(
            traceId: "trace-hyg-100",
            timestamp: 2000,
            tier: .rolloverRecommended,
            primaryReason: "上下文 82% 且延迟偏高",
            summary: "建议开新窗",
            contextFillRatio: 0.82,
            compactionCount: 1,
            recentMedianLatencyMs: 22000,
            activeWindowImageCount: 0,
            userFeedback: .none,
            counterfactualStatus: .pending
        )
        let row1 = SessionHygieneAuditRow(
            sessionId: "sess-hyg-1",
            projectKey: "/Users/dev/work/agentBuild",
            agent: "claude-code",
            firstAlertAt: 2000,
            lastAlertAt: 2000,
            totalAlerts: 1,
            compactSuggestedCount: 0,
            rolloverSuggestedCount: 1,
            urgentRolloverCount: 0,
            latestTier: .rolloverRecommended,
            outcome: .pending,
            outcomeSummary: "观察中",
            peakContextFillRatio: 0.82,
            peakLatencyMs: 22000,
            falsePositiveCount: 0,
            events: [event1]
        )
        let initialAudit = SessionHygieneAuditSnapshot(
            generatedAt: 2100,
            sinceDays: 7,
            totalSessions: 1,
            totalAlerts: 1,
            adoptedCount: 0,
            ignoredDegradedCount: 0,
            ignoredRecoveredCount: 0,
            falsePositiveCount: 0,
            adoptionRate: nil,
            falsePositiveRate: 0.0,
            sessions: [row1]
        )
        store.handle(.hygieneSessionAuditResult(requestId: nil, ok: true, snapshot: initialAudit, ts: 2100))
        XCTAssertFalse(store.isHygieneSessionAuditLoading)
        XCTAssertEqual(store.hygieneSessionAudit, initialAudit)

        // Mark trace-hyg-100 as false_positive without socket connection
        store.handle(.immuneTraceFeedbackResult(
            requestId: "req-fp",
            ok: true,
            traceId: "trace-hyg-100",
            feedback: "false_positive",
            message: "已记录"
        ))

        let updatedAudit = store.hygieneSessionAudit
        XCTAssertEqual(updatedAudit?.falsePositiveCount, 1)
        XCTAssertEqual(updatedAudit?.falsePositiveRate, 1.0)
        XCTAssertEqual(updatedAudit?.sessions.first?.falsePositiveCount, 1)
        XCTAssertEqual(updatedAudit?.sessions.first?.outcome, .falsePositive)
        XCTAssertEqual(updatedAudit?.sessions.first?.outcomeSummary, "已标为误报")
        XCTAssertEqual(updatedAudit?.sessions.first?.events.first?.userFeedback, .falsePositive)
    }

    // MARK: - 5. Legacy downgrade_to_l1 Backward Compatibility & Flattened Display

    func testDistilledRuleRecommendationDowngradeToL1CompatibilityAndFlattenedLabel() throws {
        let decoded = try JSONDecoder().decode(
            DistilledRuleRecommendation.self,
            from: Data(#""downgrade_to_l1""#.utf8)
        )
        XCTAssertEqual(decoded, .downgradeToL1)
        XCTAssertEqual(decoded.rawValue, "downgrade_to_l1")
        XCTAssertEqual(decoded.displayLabel, "建议停用归档")

        let legacyRuleWithOldLabel = DistilledActiveRuleItem(
            assetId: "legacy-l2-idle",
            title: "旧版长期未用脚本",
            ruleKind: .script,
            level: "L2_SKILL",
            recommendation: .downgradeToL1,
            recommendationLabel: "可转为项目规矩"
        )
        XCTAssertEqual(
            DistilledObservabilityView.resolvedRecommendationLabel(for: legacyRuleWithOldLabel),
            "建议停用归档"
        )
    }

    // MARK: - 6. Offscreen Rendering & macOS 26 UI Hygiene

    private func renderOffscreen<V: View>(_ view: V, width: CGFloat = 780, height: CGFloat = 900) {
        let wrapped = view
            .padding(24)
            .frame(width: width, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: wrapped)
        host.frame = NSRect(x: 0, y: 0, width: width, height: height)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.frame.width, width)
        XCTAssertGreaterThan(host.fittingSize.height, 0)
    }

    func testContextAblationViewRendersOffscreenPopulatedAndEmptyStates() {
        // 1. 空态离屏渲染
        let (emptyStore, _) = makeIsolatedStore()
        renderOffscreen(ContextAblationView(store: emptyStore))

        // 2. 完整填充态：含僵尸 Skill、可转硬门禁条文的指令文档、低频规则文件、已归档项与反馈条
        let (populatedStore, _) = makeIsolatedStore()
        let zombieSkill = ContextAssetAuditItem(
            id: "skill:zombie-helper",
            name: "zombie-helper",
            path: "/Users/dev/.agents/skills/zombie-helper/SKILL.md",
            kind: .skill,
            scope: .global,
            hostSource: "agents",
            byteSize: 4200,
            estimatedTokens: 1450,
            alwaysInPrompt: false,
            indexEstimatedTokens: 90,
            openCount30d: 0,
            verdict: .zombieUnused,
            canArchive: true,
            recommendation: "近 30 天内未被打开过，可安全归档停用"
        )
        let docWithCandidates = ContextAssetAuditItem(
            id: "doc:agents-md",
            name: "AGENTS.md",
            path: "/Users/dev/work/agentBuild/AGENTS.md",
            kind: .instructionDoc,
            scope: .project,
            hostSource: "project",
            byteSize: 9600,
            estimatedTokens: 3200,
            alwaysInPrompt: true,
            indexEstimatedTokens: 3200,
            openCount30d: 24,
            lastOpenedAt: 1_765_000_000_000,
            verdict: .mechanicalCandidate,
            canArchive: false,
            mechanicalCandidates: [
                MechanicalRuleCandidate(
                    lineExcerpt: "严禁直接执行 rm -rf 或 git push --force",
                    suggestedGuardKind: .commandGuard,
                    reason: "可改为执行前命令硬门禁"
                ),
                MechanicalRuleCandidate(
                    lineExcerpt: "每次改动必须通过 npm run typecheck",
                    suggestedGuardKind: .deliveryContract,
                    reason: "可转为提交前必检契约"
                ),
            ],
            recommendation: "可将 2 条规则转为硬门禁后精简说明"
        )
        let archivedRule = ContextAssetAuditItem(
            id: "rule:archived-legacy",
            name: "legacy-style.mdc",
            path: "/Users/dev/.vigil/ablation-archive/legacy-style/payload",
            kind: .ruleFile,
            scope: .project,
            hostSource: "cursor",
            byteSize: 1200,
            estimatedTokens: 380,
            alwaysInPrompt: true,
            indexEstimatedTokens: 380,
            openCount30d: 0,
            verdict: .archived,
            canArchive: false,
            archivedAt: 1_764_950_000_000,
            originalPath: "/Users/dev/work/agentBuild/.cursor/rules/legacy-style.mdc",
            recommendation: "已安全归档，随时可还原"
        )
        let snapshot = ContextAblationSnapshot(
            scannedAt: 1_765_000_000_000,
            windowDays: 30,
            scannedSessionsCount: 38,
            totalAssets: 3,
            totalAlwaysInPromptTokens: 3670,
            zombieCount: 1,
            zombieEstimatedTokens: 1450,
            mechanicalCandidateCount: 2,
            archivedCount: 1,
            items: [zombieSkill, docWithCandidates, archivedRule],
            ablationPrompt: "请基于以上实测数据清理僵尸上下文并迁移硬门禁条款。"
        )
        populatedStore.handle(.contextAblationSnapshot(
            requestId: nil,
            ok: true,
            snapshot: snapshot,
            error: nil,
            ts: 1_765_000_000_000
        ))
        populatedStore.handle(.contextAblationActionResult(
            requestId: nil,
            ok: true,
            result: ContextAblationActionResult(
                ok: true,
                action: "archive",
                assetId: "rule:archived-legacy",
                archivePath: "/Users/dev/.vigil/ablation-archive/legacy-style/payload"
            ),
            ts: 1_765_000_001_000
        ))

        renderOffscreen(ContextAblationView(store: populatedStore, navigation: SettingsNavigationModel()))
        XCTAssertEqual(ContextAblationView.filterItems(snapshot.items, filter: .zombie).map(\.id), ["skill:zombie-helper"])
        XCTAssertEqual(ContextAblationView.filterItems(snapshot.items, filter: .mechanical).map(\.id), ["doc:agents-md"])
        XCTAssertEqual(ContextAblationView.filterItems(snapshot.items, filter: .archived).map(\.id), ["rule:archived-legacy"])
    }

    func testContextAblationMarkdownCleaningMetadataLineAndMonochromeAgentTags() {
        // 1. Markdown 清洗与 0-Token 术语去除
        let rawExcerpt = "- **Brief 自包含**：子任务看不到主对话历史，严禁在 SwiftUI 中使用 `.blur()` 或执行 `git push`；"
        let cleaned = ContextAblationView.cleanMarkdownExcerpt(rawExcerpt)
        XCTAssertFalse(cleaned.contains("**"))
        XCTAssertFalse(cleaned.contains("`"))
        XCTAssertTrue(cleaned.hasPrefix("Brief 自包含："))
        XCTAssertTrue(cleaned.contains(".blur()"))
        XCTAssertTrue(cleaned.hasSuffix("git push"))

        let cleanedReason = ContextAblationView.cleanCandidateReason("可转为 0-Token 静态代码检查规则")
        XCTAssertFalse(cleanedReason.localizedCaseInsensitiveContains("0-token"))
        XCTAssertEqual(cleanedReason, "可转为静态代码检查规则")

        // 2. alwaysInPrompt == true 文档不显示“打开 0 次”
        let agentsDoc = ContextAssetAuditItem(
            id: "doc:agents",
            name: "AGENTS.md",
            path: "/Users/dev/work/agentBuild/AGENTS.md",
            kind: .instructionDoc,
            scope: .project,
            hostSource: "project",
            byteSize: 8400,
            estimatedTokens: 3100,
            alwaysInPrompt: true,
            indexEstimatedTokens: 3100,
            openCount30d: 0,
            verdict: .mechanicalCandidate,
            canArchive: false
        )
        let docMeta = ContextAblationView.metadataLine(for: agentsDoc, windowDays: 30)
        XCTAssertTrue(docMeta.contains("每轮默认注入"))
        XCTAssertFalse(docMeta.contains("打开 0 次"))
        XCTAssertFalse(docMeta.contains("打开"))

        // 3. Skill 正常显示索引与近 N 天打开次数
        let skillItem = ContextAssetAuditItem(
            id: "skill:demo",
            name: "demo",
            path: "/Users/dev/.agents/skills/demo/SKILL.md",
            kind: .skill,
            scope: .global,
            hostSource: "agents",
            byteSize: 2048,
            estimatedTokens: 900,
            alwaysInPrompt: false,
            indexEstimatedTokens: 70,
            openCount30d: 0,
            verdict: .zombieUnused,
            canArchive: true
        )
        let skillMeta = ContextAblationView.metadataLine(for: skillItem, windowDays: 30)
        XCTAssertTrue(skillMeta.contains("索引"))
        XCTAssertTrue(skillMeta.contains("近 30 天打开 0 次"))

        // 4. 所有 Agent 标签统一使用单色中性灰阶
        let hostIds = [
            "antigravity", "claude", "pi", "codex",
            "shared-agents", "cursor", "copilot", "project", "workbuddy",
        ]
        for hostId in hostIds {
            let meta = ContextAblationView.agentDisplayMeta(for: hostId)
            XCTAssertFalse(meta.label.isEmpty)
            XCTAssertEqual(meta.tint, ContextAblationView.neutralTagTextColor, "\(hostId) 标签必须使用统一单色中性灰")
        }
        let multiHostTags = ContextAblationView.agentHostTags(for: ContextAssetAuditItem(
            id: "skill:multi",
            name: "multi",
            path: "/Users/dev/.claude/skills/multi/SKILL.md",
            hostSource: "antigravity · claude · pi · workbuddy"
        ))
        XCTAssertEqual(multiHostTags.map(\.label), ["AGY", "Claude", "Pi", "WorkBuddy"])
        XCTAssertTrue(multiHostTags.allSatisfy { $0.tint == ContextAblationView.neutralTagTextColor })
    }

    func testContextAblationBuildPolicyRuleDraftAndNavigationHandoff() {
        let projectDoc = ContextAssetAuditItem(
            id: "doc:project-agents",
            name: "AGENTS.md",
            path: "/Users/dev/work/agentBuild/AGENTS.md",
            kind: .instructionDoc,
            scope: .project,
            hostSource: "project"
        )
        let cursorRuleDoc = ContextAssetAuditItem(
            id: "rule:cursor-guard",
            name: "safety.mdc",
            path: "/Users/dev/work/demo/.cursor/rules/safety.mdc",
            kind: .ruleFile,
            scope: .project,
            hostSource: "cursor"
        )
        let globalDoc = ContextAssetAuditItem(
            id: "doc:global-claude",
            name: "CLAUDE.md",
            path: "/Users/dev/.claude/CLAUDE.md",
            kind: .instructionDoc,
            scope: .global,
            hostSource: "claude"
        )

        // git commit / git push -> confirm + 项目目录推导
        let gitCommitPushDraft = ContextAblationView.buildPolicyRuleDraft(
            for: MechanicalRuleCandidate(
                lineExcerpt: "严禁擅自执行 `git commit` 或 `git push`",
                suggestedGuardKind: .commandGuard,
                reason: "改为执行前确认"
            ),
            item: projectDoc
        )
        XCTAssertEqual(gitCommitPushDraft.pattern, #"\bgit\s+(?:commit|push)\b"#)
        XCTAssertEqual(gitCommitPushDraft.action, "confirm")
        XCTAssertEqual(gitCommitPushDraft.scope, .privateProject)
        XCTAssertEqual(gitCommitPushDraft.workspaceCwd, "/Users/dev/work/agentBuild")
        XCTAssertTrue(gitCommitPushDraft.reason.hasPrefix("来自 AGENTS.md："))
        XCTAssertFalse(gitCommitPushDraft.reason.contains("`"))

        // git push --force -> deny
        let forcePushDraft = ContextAblationView.buildPolicyRuleDraft(
            for: MechanicalRuleCandidate(
                lineExcerpt: "禁止执行 git push --force",
                suggestedGuardKind: .commandGuard,
                reason: "强制推送拦截"
            ),
            item: projectDoc
        )
        XCTAssertEqual(
            forcePushDraft.pattern,
            #"\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+push\b[^\n;&|]*(?:--force\b|--force-with-lease\b|-f\b)"#
        )
        XCTAssertEqual(forcePushDraft.action, "deny")

        // pkill -9 / kill -9 -> deny + .cursor/rules 父目录推导
        let killDraft = ContextAblationView.buildPolicyRuleDraft(
            for: MechanicalRuleCandidate(
                lineExcerpt: "严禁直接 `pkill -9` / `kill -9` 进程",
                suggestedGuardKind: .commandGuard,
                reason: "优雅退出拦截"
            ),
            item: cursorRuleDoc
        )
        XCTAssertEqual(killDraft.pattern, #"\b(?:pkill|kill)\s+-9\b"#)
        XCTAssertEqual(killDraft.action, "deny")
        XCTAssertEqual(killDraft.scope, .privateProject)
        XCTAssertEqual(killDraft.workspaceCwd, "/Users/dev/work/demo")

        // rm -rf -> deny + 全局作用域
        let rmDraft = ContextAblationView.buildPolicyRuleDraft(
            for: MechanicalRuleCandidate(
                lineExcerpt: "禁止运行 rm -rf",
                suggestedGuardKind: .commandGuard,
                reason: "高危删除"
            ),
            item: globalDoc
        )
        XCTAssertEqual(rmDraft.pattern, #"\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r"#)
        XCTAssertEqual(rmDraft.action, "deny")
        XCTAssertEqual(rmDraft.scope, .global)
        XCTAssertNil(rmDraft.workspaceCwd)

        // Navigation handoff -> .rulesAndAudit / .customRules + pendingPolicyRuleDraft
        let navigation = SettingsNavigationModel(initialTab: .savingsAndCleanup, initialWorkshopSubtab: .rulesAndCleanup)
        navigation.openPolicyRuleDraft(gitCommitPushDraft)
        XCTAssertEqual(navigation.selectedTab, .rulesAndAudit)
        XCTAssertEqual(navigation.rulesSubtab, .customRules)
        XCTAssertEqual(navigation.pendingPolicyRuleDraft, gitCommitPushDraft)
        XCTAssertEqual(navigation.consumePendingPolicyRuleDraft(), gitCommitPushDraft)
        XCTAssertNil(navigation.pendingPolicyRuleDraft)
    }

    func testCommandGuardCoveragePartialFullDisabledAndPersistedRuleHandoff() {
        let projectDoc = ContextAssetAuditItem(
            id: "doc:project-agents",
            name: "AGENTS.md",
            path: "/Users/dev/work/agentBuild/AGENTS.md",
            kind: .instructionDoc,
            scope: .project,
            hostSource: "project"
        )

        let gitPushRule = PersistedCommandGuardSummary(
            id: "vigil-preset-confirm-git-push",
            scope: .global,
            filePath: "/Users/dev/.vigil/policy.json",
            pattern: #"\bgit\s+push\b"#,
            action: "confirm",
            reason: "远程推送前需人工确认",
            enabled: true
        )

        // 1. 部分覆盖：git push 已被全局规则覆盖，仅缺 git commit，生成的草稿只含 git commit
        let commitAndPushCandidate = MechanicalRuleCandidate(
            lineExcerpt: "严禁擅自执行 git commit 或 git push",
            suggestedGuardKind: .commandGuard,
            reason: "改为执行前确认"
        )
        let partialReport = ContextAblationView.evaluateCommandGuardCoverage(
            for: commitAndPushCandidate,
            item: projectDoc,
            persistedRules: [gitPushRule]
        )
        XCTAssertEqual(partialReport.coveredTargets.map(\.label), ["git push"])
        XCTAssertEqual(partialReport.uncoveredTargets.map(\.label), ["git commit"])
        XCTAssertEqual(partialReport.matchedRules, [gitPushRule])

        let deduplicatedDraft = ContextAblationView.buildPolicyRuleDraft(
            for: commitAndPushCandidate,
            item: projectDoc,
            persistedRules: [gitPushRule]
        )
        XCTAssertEqual(deduplicatedDraft.pattern, #"\bgit\s+commit\b"#)
        XCTAssertFalse(deduplicatedDraft.pattern.contains("push"))
        XCTAssertEqual(deduplicatedDraft.action, "confirm")

        // 2. 完全覆盖：禁止 git push --force 命中全局 vigil-preset-deny-force-push
        let forcePushRule = PersistedCommandGuardSummary(
            id: "vigil-preset-deny-force-push",
            scope: .global,
            filePath: "/Users/dev/.vigil/policy.json",
            pattern: #"\bgit\s+push\b.*(?:--force|-f\b)"#,
            action: "deny",
            reason: "禁止强推覆盖远端历史",
            enabled: true
        )
        let forcePushCandidate = MechanicalRuleCandidate(
            lineExcerpt: "禁止 git push --force",
            suggestedGuardKind: .commandGuard,
            reason: "高危推送拦截"
        )
        let fullReport = ContextAblationView.evaluateCommandGuardCoverage(
            for: forcePushCandidate,
            item: projectDoc,
            persistedRules: [forcePushRule]
        )
        XCTAssertEqual(fullReport.coveredTargets.map(\.label), ["git push --force"])
        XCTAssertTrue(fullReport.uncoveredTargets.isEmpty)
        XCTAssertEqual(fullReport.matchedRules, [forcePushRule])

        // 3. 禁用规则（enabled: false）不被计为已覆盖
        let disabledForcePushRule = PersistedCommandGuardSummary(
            id: "vigil-preset-deny-force-push-disabled",
            scope: .global,
            filePath: "/Users/dev/.vigil/policy.json",
            pattern: #"\bgit\s+push\b.*(?:--force|-f\b)"#,
            action: "deny",
            reason: "已停用规则",
            enabled: false
        )
        let disabledReport = ContextAblationView.evaluateCommandGuardCoverage(
            for: forcePushCandidate,
            item: projectDoc,
            persistedRules: [disabledForcePushRule]
        )
        XCTAssertTrue(disabledReport.coveredTargets.isEmpty)
        XCTAssertEqual(disabledReport.uncoveredTargets.map(\.label), ["git push --force"])
        XCTAssertTrue(disabledReport.matchedRules.isEmpty)

        // 4. 直达已有规则编辑链路
        let navigation = SettingsNavigationModel(initialTab: .savingsAndCleanup, initialWorkshopSubtab: .rulesAndCleanup)
        navigation.openPersistedPolicyRule("vigil-preset-confirm-git-push")
        XCTAssertEqual(navigation.selectedTab, .rulesAndAudit)
        XCTAssertEqual(navigation.rulesSubtab, .customRules)
        XCTAssertNil(navigation.pendingPolicyRuleDraft)
        XCTAssertNil(navigation.pendingInspectPolicyArtifact)
        XCTAssertEqual(navigation.scrollTargetId, "policy-rule-vigil-preset-confirm-git-push")
        XCTAssertEqual(navigation.consumePendingInspectPolicyRuleId(), "vigil-preset-confirm-git-push")
        XCTAssertNil(navigation.consumePendingInspectPolicyRuleId())
    }

    func testCodeRuleCoverageEvaluationDraftBuildingAndNavigationHandoff() {
        let projectDoc = ContextAssetAuditItem(
            id: "doc:project-agents",
            name: "AGENTS.md",
            path: "/Users/dev/work/agentBuild/AGENTS.md",
            kind: .instructionDoc,
            scope: .project,
            hostSource: "project"
        )
        let globalDoc = ContextAssetAuditItem(
            id: "doc:global-claude",
            name: "CLAUDE.md",
            path: "/Users/dev/.claude/CLAUDE.md",
            kind: .instructionDoc,
            scope: .global,
            hostSource: "claude"
        )

        let domainCandidate = MechanicalRuleCandidate(
            lineExcerpt: "`src/domain/**` 是纯领域内核：严禁 import `src/adapters/`、`src/app/` 或任何 Node I/O 模块（`node:fs`, `node:net`, `node:child_process`）。",
            suggestedGuardKind: .codeRule,
            reason: "可转为静态代码红线检查"
        )

        // 1. 无规则时判定为未覆盖，并正确提取 files / 正则 / red 级别 / 项目作用域
        let emptyReport = ContextAblationView.evaluateCodeRuleCoverage(
            for: domainCandidate,
            item: projectDoc,
            persistedCodeRules: []
        )
        XCTAssertFalse(emptyReport.isCovered)
        XCTAssertTrue(emptyReport.matchedRules.isEmpty)

        let domainDraft = ContextAblationView.buildCodeRuleDraft(for: domainCandidate, item: projectDoc)
        XCTAssertEqual(domainDraft.scope, .privateProject)
        XCTAssertEqual(domainDraft.cwd, "/Users/dev/work/agentBuild")
        XCTAssertEqual(domainDraft.files, ["src/domain/**"])
        XCTAssertEqual(domainDraft.severity, "red")
        XCTAssertEqual(domainDraft.sourceLabel, "AGENTS.md")
        XCTAssertFalse(domainDraft.forbidPattern.isEmpty)
        XCTAssertNotNil(try? NSRegularExpression(pattern: domainDraft.forbidPattern))
        let draftRegex = try? NSRegularExpression(pattern: domainDraft.forbidPattern)
        XCTAssertNotNil(draftRegex?.firstMatch(in: "import fs from 'node:fs'", range: NSRange(location: 0, length: 23)))
        XCTAssertNotNil(draftRegex?.firstMatch(in: "import repo from 'src/adapters/foo'", range: NSRange(location: 0, length: 35)))

        // 非严禁类措辞使用 amber，扩展名自动映射 **/*.java
        let javaSoftCandidate = MechanicalRuleCandidate(
            lineExcerpt: "尽量避免在 `*.java` 中使用 `System.out.println`",
            suggestedGuardKind: .codeRule,
            reason: "建议改用日志框架"
        )
        let javaDraft = ContextAblationView.buildCodeRuleDraft(for: javaSoftCandidate, item: globalDoc)
        XCTAssertEqual(javaDraft.scope, .global)
        XCTAssertNil(javaDraft.cwd)
        XCTAssertEqual(javaDraft.files, ["**/*.java"])
        XCTAssertEqual(javaDraft.severity, "amber")
        XCTAssertEqual(javaDraft.sourceLabel, "CLAUDE.md")
        XCTAssertEqual(javaDraft.forbidPattern, #"System\.out\.println"#)

        // 2. 已停用规则、其他项目规则及不重叠目录规则均不计入覆盖
        let disabledRule = PersistedCodeRuleSummary(
            id: "code-disabled",
            scope: .global,
            files: ["src/domain/**"],
            forbidPattern: "node:fs",
            severity: "red",
            reason: "已停用规则",
            enabled: false
        )
        let otherProjectRule = PersistedCodeRuleSummary(
            id: "code-other-proj",
            scope: .privateProject,
            cwd: "/Users/dev/work/anotherRepo",
            files: ["src/domain/**"],
            forbidPattern: "node:fs",
            severity: "red",
            reason: "其他项目规则",
            enabled: true
        )
        let nonOverlappingRule = PersistedCodeRuleSummary(
            id: "code-ports-only",
            scope: .privateProject,
            cwd: "/Users/dev/work/agentBuild",
            files: ["src/ports/**"],
            forbidPattern: "node:fs",
            severity: "red",
            reason: "仅限 ports 目录",
            enabled: true
        )
        let ignoredReport = ContextAblationView.evaluateCodeRuleCoverage(
            for: domainCandidate,
            item: projectDoc,
            persistedCodeRules: [disabledRule, otherProjectRule, nonOverlappingRule]
        )
        XCTAssertFalse(ignoredReport.isCovered)

        // 3. 匹配同项目或全局启用红线时判定为已覆盖
        let matchingGlobalRule = PersistedCodeRuleSummary(
            id: "code-domain-node-io",
            scope: .global,
            files: ["src/domain/**"],
            forbidPattern: #"node:(?:fs|net|child_process)"#,
            severity: "red",
            reason: "领域内核禁止 Node I/O",
            enabled: true
        )
        let matchingProjectProtectRule = PersistedCodeRuleSummary(
            id: "code-domain-protect",
            scope: .privateProject,
            cwd: "/Users/dev/work/agentBuild",
            files: ["src/domain/**"],
            forbidPattern: nil,
            protectPath: true,
            severity: "red",
            reason: "保护领域内核",
            enabled: true
        )
        let coveredReport = ContextAblationView.evaluateCodeRuleCoverage(
            for: domainCandidate,
            item: projectDoc,
            persistedCodeRules: [disabledRule, matchingGlobalRule, matchingProjectProtectRule]
        )
        XCTAssertTrue(coveredReport.isCovered)
        XCTAssertEqual(coveredReport.matchedRules.map(\.id), ["code-domain-node-io", "code-domain-protect"])

        // 4. 导航直达预填与查看已有红线
        let navigation = SettingsNavigationModel(initialTab: .savingsAndCleanup, initialWorkshopSubtab: .rulesAndCleanup)
        navigation.openCodeRuleDraft(domainDraft)
        XCTAssertEqual(navigation.selectedTab, .rulesAndAudit)
        XCTAssertEqual(navigation.rulesSubtab, .customRules)
        XCTAssertEqual(navigation.pendingCodeRuleDraft, domainDraft)
        XCTAssertEqual(navigation.consumePendingCodeRuleDraft(), domainDraft)
        XCTAssertNil(navigation.pendingCodeRuleDraft)

        navigation.openPersistedCodeRule("code-domain-node-io")
        XCTAssertEqual(navigation.scrollTargetId, "policy-code-rule-code-domain-node-io")
        XCTAssertEqual(navigation.consumePendingInspectCodeRuleId(), "code-domain-node-io")
        XCTAssertNil(navigation.consumePendingInspectCodeRuleId())
    }

    func testDeliveryContractCoveragePartialFullAndDraftDeduplication() {
        let projectDoc = ContextAssetAuditItem(
            id: "doc:project-agents",
            name: "AGENTS.md",
            path: "/Users/dev/work/agentBuild/AGENTS.md",
            kind: .instructionDoc,
            scope: .project,
            hostSource: "project"
        )

        let verifyCandidate = MechanicalRuleCandidate(
            lineExcerpt: "改动完成后必须通过 `npm run typecheck` 和对应 `npx vitest run`",
            suggestedGuardKind: .deliveryContract,
            reason: "可转为提交前必检契约"
        )

        // 1. 提取两条目标验证命令并去重
        let targets = ContextAblationView.extractVerifyCommandTargets(from: verifyCandidate.lineExcerpt)
        XCTAssertEqual(targets.map(\.label), ["npm run typecheck", "npx vitest run"])
        XCTAssertEqual(targets.map(\.pattern), [#"npm\s+run\s+typecheck"#, #"vitest\s+run"#])

        // 2. 部分覆盖：typecheck 已有启用契约，仅缺 npx vitest run -> 草稿仅补配缺失项
        let typecheckContract = PersistedDeliveryContractSummary(
            id: "contract-typecheck",
            scope: .privateProject,
            cwd: "/Users/dev/work/agentBuild",
            whenModified: ["src/**/*.ts"],
            requireVerify: [#"npm\s+run\s+typecheck"#],
            label: "TS 类型检查",
            verifyHint: "npm run typecheck",
            enabled: true
        )
        let disabledVitestContract = PersistedDeliveryContractSummary(
            id: "contract-vitest-disabled",
            scope: .global,
            whenModified: ["src/**/*.ts"],
            requireVerify: [#"vitest\s+run"#],
            label: "已停用 Vitest",
            verifyHint: "npx vitest run",
            enabled: false
        )
        let otherProjectVitestContract = PersistedDeliveryContractSummary(
            id: "contract-vitest-other",
            scope: .privateProject,
            cwd: "/Users/dev/work/other",
            whenModified: ["src/**/*.ts"],
            requireVerify: [#"vitest\s+run"#],
            label: "其他项目 Vitest",
            verifyHint: "npx vitest run",
            enabled: true
        )

        let partialReport = ContextAblationView.evaluateDeliveryContractCoverage(
            for: verifyCandidate,
            item: projectDoc,
            persistedContracts: [typecheckContract, disabledVitestContract, otherProjectVitestContract]
        )
        XCTAssertEqual(partialReport.coveredTargets.map(\.label), ["npm run typecheck"])
        XCTAssertEqual(partialReport.uncoveredTargets.map(\.label), ["npx vitest run"])
        XCTAssertEqual(partialReport.matchedContracts, [typecheckContract])

        let partialDraft = ContextAblationView.buildDeliveryContractDraft(
            for: verifyCandidate,
            item: projectDoc,
            persistedContracts: [typecheckContract, disabledVitestContract]
        )
        XCTAssertEqual(partialDraft.scope, .privateProject)
        XCTAssertEqual(partialDraft.cwd, "/Users/dev/work/agentBuild")
        XCTAssertEqual(partialDraft.whenModified, ["src/**/*.ts"])
        XCTAssertEqual(partialDraft.requireVerify, [#"vitest\s+run"#])
        XCTAssertEqual(partialDraft.verifyHint, "npx vitest run")
        XCTAssertEqual(partialDraft.label, "提交前必检：npx vitest run")
        XCTAssertEqual(partialDraft.sourceLabel, "AGENTS.md")

        // 3. 全覆盖：uncoveredTargets 为空
        let vitestContract = PersistedDeliveryContractSummary(
            id: "contract-vitest",
            scope: .global,
            whenModified: ["src/**/*.ts"],
            requireVerify: [#"vitest\s+run"#],
            label: "单测必跑",
            verifyHint: "npx vitest run",
            enabled: true
        )
        let fullReport = ContextAblationView.evaluateDeliveryContractCoverage(
            for: verifyCandidate,
            item: projectDoc,
            persistedContracts: [typecheckContract, vitestContract]
        )
        XCTAssertEqual(fullReport.coveredTargets.map(\.label), ["npm run typecheck", "npx vitest run"])
        XCTAssertTrue(fullReport.uncoveredTargets.isEmpty)
        XCTAssertEqual(fullReport.matchedContracts.map(\.id), ["contract-typecheck", "contract-vitest"])

        // 4. Swift 命令特征推断
        let swiftCandidate = MechanicalRuleCandidate(
            lineExcerpt: "修改 macOS 客户端后必须运行 `swift test`",
            suggestedGuardKind: .deliveryContract,
            reason: "提交前测试"
        )
        let swiftDraft = ContextAblationView.buildDeliveryContractDraft(for: swiftCandidate, item: projectDoc)
        XCTAssertEqual(swiftDraft.whenModified, ["macos/Sources/**/*.swift"])
        XCTAssertEqual(swiftDraft.requireVerify, [#"swift\s+test"#])

        // 5. 导航直达预填与查看已有契约
        let navigation = SettingsNavigationModel(initialTab: .savingsAndCleanup, initialWorkshopSubtab: .rulesAndCleanup)
        navigation.openDeliveryContractDraft(partialDraft)
        XCTAssertEqual(navigation.selectedTab, .rulesAndAudit)
        XCTAssertEqual(navigation.rulesSubtab, .customRules)
        XCTAssertEqual(navigation.pendingDeliveryContractDraft, partialDraft)
        XCTAssertEqual(navigation.consumePendingDeliveryContractDraft(), partialDraft)
        XCTAssertNil(navigation.pendingDeliveryContractDraft)

        navigation.openPersistedDeliveryContract("contract-typecheck")
        XCTAssertEqual(navigation.scrollTargetId, "policy-delivery-contract-contract-typecheck")
        XCTAssertEqual(navigation.consumePendingInspectDeliveryContractId(), "contract-typecheck")
        XCTAssertNil(navigation.consumePendingInspectDeliveryContractId())
    }

    func testContextAblationViewOffscreenRenderingWithProgressiveMountCanvasToolbarAndAllCandidateKinds() {
        let (store, _) = makeIsolatedStore()

        let docWithAllCandidateKinds = ContextAssetAuditItem(
            id: "doc:agents-all-kinds",
            name: "AGENTS.md",
            path: "/Users/dev/work/agentBuild/AGENTS.md",
            kind: .instructionDoc,
            scope: .project,
            hostSource: "project · claude",
            byteSize: 9600,
            estimatedTokens: 3200,
            alwaysInPrompt: true,
            indexEstimatedTokens: 3200,
            openCount30d: 18,
            verdict: .mechanicalCandidate,
            canArchive: false,
            mechanicalCandidates: [
                MechanicalRuleCandidate(
                    lineExcerpt: "严禁直接执行 git push --force",
                    suggestedGuardKind: .commandGuard,
                    reason: "可转为命令硬门禁"
                ),
                MechanicalRuleCandidate(
                    lineExcerpt: "严禁在 `src/domain/**` 中 import `node:fs`",
                    suggestedGuardKind: .codeRule,
                    reason: "可转为代码红线"
                ),
                MechanicalRuleCandidate(
                    lineExcerpt: "严禁使用 `.blur()`",
                    suggestedGuardKind: .codeRule,
                    reason: "可转为代码红线"
                ),
                MechanicalRuleCandidate(
                    lineExcerpt: "必须通过 `npm run typecheck` 和 `npx vitest run`",
                    suggestedGuardKind: .deliveryContract,
                    reason: "可转为提交前必检"
                ),
            ],
            recommendation: "包含全部 3 类可转硬门禁条文"
        )

        var items: [ContextAssetAuditItem] = [docWithAllCandidateKinds]
        for idx in 1..<14 {
            items.append(
                ContextAssetAuditItem(
                    id: "skill:item-\(idx)",
                    name: "skill-\(idx)",
                    path: "/Users/dev/.claude/skills/skill-\(idx)/SKILL.md",
                    kind: .skill,
                    scope: .global,
                    hostSource: idx % 2 == 0 ? "claude" : "antigravity",
                    byteSize: 1500,
                    estimatedTokens: 500,
                    alwaysInPrompt: false,
                    indexEstimatedTokens: 60,
                    openCount30d: 0,
                    verdict: .zombieUnused,
                    canArchive: true
                )
            )
        }

        let snapshot = ContextAblationSnapshot(
            scannedAt: 1_765_000_000_000,
            windowDays: 30,
            scannedSessionsCount: 25,
            totalAssets: items.count,
            totalAlwaysInPromptTokens: 4200,
            zombieCount: 13,
            zombieEstimatedTokens: 6500,
            mechanicalCandidateCount: 4,
            archivedCount: 0,
            items: items,
            ablationPrompt: "请精简上下文。"
        )
        store.handle(.contextAblationSnapshot(
            requestId: nil,
            ok: true,
            snapshot: snapshot,
            error: nil,
            ts: 1_765_000_000_000
        ))
        store.handle(.approvalAuditUpdate(
            audit: ApprovalAuditSnapshot(
                persistedRules: [
                    PersistedCommandGuardSummary(
                        id: "guard-force-push",
                        scope: .global,
                        pattern: #"\bgit\s+push\b.*(?:--force|-f\b)"#,
                        action: "deny",
                        reason: "禁止强推",
                        enabled: true
                    ),
                ],
                persistedCodeRules: [
                    PersistedCodeRuleSummary(
                        id: "code-domain-fs",
                        scope: .privateProject,
                        cwd: "/Users/dev/work/agentBuild",
                        files: ["src/domain/**"],
                        forbidPattern: #"node:fs"#,
                        severity: "red",
                        reason: "领域内核禁止 node:fs",
                        enabled: true
                    ),
                ],
                persistedDeliveryContracts: [
                    PersistedDeliveryContractSummary(
                        id: "contract-typecheck",
                        scope: .global,
                        whenModified: ["src/**/*.ts"],
                        requireVerify: [#"npm\s+run\s+typecheck"#],
                        label: "TS 类型检查",
                        verifyHint: "npm run typecheck",
                        enabled: true
                    ),
                ]
            ),
            lastRuleNotice: nil,
            ts: 1_765_000_000_000
        ))

        renderOffscreen(ContextAblationView(store: store, navigation: SettingsNavigationModel()))
        renderOffscreen(
            ContextAblationView(
                store: store,
                navigation: SettingsNavigationModel(),
                embeddedFilter: .constant(.zombie),
                hideTopCategoryPills: true
            )
        )
    }

    func testContextAblationViewRendersOffscreenWith60AssetsIncludingSymlinkMultiHost() {
        let (store, _) = makeIsolatedStore()

        var items: [ContextAssetAuditItem] = []
        items.reserveCapacity(60)

        for idx in 0..<60 {
            let isSymlinkMultiHost = idx % 5 == 0
            let isDirectMultiHost = idx % 5 == 1
            let isMechanical = idx % 7 == 0
            let isArchived = idx == 59

            let verdict: ContextAblationVerdict
            if isArchived {
                verdict = .archived
            } else if isMechanical {
                verdict = .mechanicalCandidate
            } else if idx % 2 == 0 {
                verdict = .zombieUnused
            } else {
                verdict = .active
            }

            let candidates: [MechanicalRuleCandidate] = isMechanical
                ? [
                    MechanicalRuleCandidate(
                        lineExcerpt: "严禁直接执行 rm -rf",
                        suggestedGuardKind: .commandGuard,
                        reason: "可转为命令硬门禁"
                    )
                ]
                : []

            items.append(
                ContextAssetAuditItem(
                    id: "asset:\(idx)",
                    name: "skill-\(idx)",
                    path: "/Users/dev/.claude/skills/skill-\(idx)/SKILL.md",
                    kind: idx % 3 == 0 ? .skill : (idx % 3 == 1 ? .instructionDoc : .ruleFile),
                    scope: idx % 2 == 0 ? .global : .project,
                    hostSource: isSymlinkMultiHost
                        ? "claude · shared-agents"
                        : (isDirectMultiHost ? "antigravity · pi · shared-agents" : "claude"),
                    byteSize: 2048 + idx * 64,
                    estimatedTokens: 600 + idx * 10,
                    alwaysInPrompt: idx % 3 != 0,
                    indexEstimatedTokens: 60,
                    openCount30d: verdict == .zombieUnused ? 0 : (idx % 12 + 1),
                    verdict: verdict,
                    canArchive: verdict == .zombieUnused,
                    mechanicalCandidates: candidates,
                    recommendation: isSymlinkMultiHost ? "仅解除软链，保留源目录" : "按需精简",
                    isSymlink: isSymlinkMultiHost ? true : (idx % 5 == 2 ? true : nil),
                    mountCount: isSymlinkMultiHost ? 2 : (isDirectMultiHost ? 3 : nil),
                    mountedPaths: (isSymlinkMultiHost || isDirectMultiHost)
                        ? [
                            "/Users/dev/.claude/skills/skill-\(idx)/SKILL.md",
                            "/Users/dev/.agents/skills/skill-\(idx)/SKILL.md",
                        ]
                        : nil,
                    canonicalSourcePath: isSymlinkMultiHost
                        ? "/Users/dev/.cc-switch/skills/skill-\(idx)/SKILL.md"
                        : nil
                )
            )
        }

        let counts = ContextAblationView.computeFilterCounts(in: items)
        XCTAssertEqual(counts[.all], 60)
        XCTAssertEqual(counts[.zombie], ContextAblationView.filterItems(items, filter: .zombie).count)
        XCTAssertEqual(counts[.mechanical], ContextAblationView.filterItems(items, filter: .mechanical).count)
        XCTAssertEqual(counts[.archived], ContextAblationView.filterItems(items, filter: .archived).count)

        let symlinkMultiHostItem = items[0]
        XCTAssertEqual(
            ContextAblationView.displayPathLabel(for: symlinkMultiHostItem),
            "源文件 ~/.cc-switch/skills/skill-0/SKILL.md"
        )
        XCTAssertTrue(ContextAblationView.pathTooltip(for: symlinkMultiHostItem).contains("~/.agents/skills/skill-0/SKILL.md"))
        XCTAssertEqual(ContextAblationView.archiveButtonTitle(for: symlinkMultiHostItem, isInFlight: false), "取消挂载")
        XCTAssertEqual(ContextAblationView.archiveButtonTitle(for: items[4], isInFlight: false), "停用并归档")
        XCTAssertEqual(
            ContextAblationView.agentHostTags(for: symlinkMultiHostItem).map(\.label),
            ["Claude", "通用"]
        )
        let agentFilters = ContextAblationView.availableAgentFilters(in: items)
        XCTAssertTrue(agentFilters.contains(where: { $0.id == "claude" && $0.label == "Claude" }))
        XCTAssertTrue(agentFilters.contains(where: { $0.id == "shared-agents" && $0.label == "通用" }))
        XCTAssertEqual(
            ContextAblationView.filterItemsByAgent(items, agent: "shared-agents").count,
            items.filter { $0.hostSource.contains("shared-agents") }.count
        )

        let snapshot = ContextAblationSnapshot(
            scannedAt: 1_765_000_500_000,
            windowDays: 30,
            scannedSessionsCount: 80,
            totalAssets: 60,
            totalAlwaysInPromptTokens: 12000,
            zombieCount: counts[.zombie] ?? 0,
            zombieEstimatedTokens: 18000,
            mechanicalCandidateCount: counts[.mechanical] ?? 0,
            archivedCount: counts[.archived] ?? 0,
            items: items,
            ablationPrompt: "请基于 60 份资产数据精简上下文。"
        )
        store.handle(.contextAblationSnapshot(
            requestId: nil,
            ok: true,
            snapshot: snapshot,
            error: nil,
            ts: 1_765_000_500_000
        ))

        renderOffscreen(ContextAblationView(store: store))
    }

    func testSessionHygieneAuditViewRendersOffscreenAcrossOutcomesAndEmptyState() {
        // 1. 空态离屏渲染
        let (emptyStore, _) = makeIsolatedStore()
        renderOffscreen(SessionHygieneAuditView(store: emptyStore))

        // 2. 多会话不同 outcome 与事件明细离屏渲染
        let (populatedStore, _) = makeIsolatedStore()
        let adoptedRow = SessionHygieneAuditRow(
            sessionId: "sess-adopted-1",
            projectKey: "/Users/dev/work/agentBuild",
            agent: "claude-code",
            firstAlertAt: 1_765_000_010_000,
            lastAlertAt: 1_765_000_060_000,
            totalAlerts: 2,
            compactSuggestedCount: 1,
            rolloverSuggestedCount: 1,
            urgentRolloverCount: 0,
            latestTier: .rolloverRecommended,
            outcome: .adoptedRolledOver,
            outcomeSummary: "提醒后已切换新窗",
            peakContextFillRatio: 0.84,
            peakLatencyMs: 18500,
            falsePositiveCount: 0,
            events: [
                SessionHygieneAuditEvent(
                    traceId: "tr-1",
                    timestamp: 1_765_000_010_000,
                    tier: .compactRecoverable,
                    primaryReason: "上下文填充偏高",
                    summary: "建议先执行 /compact",
                    contextFillRatio: 0.78,
                    compactionCount: 0,
                    recentMedianLatencyMs: 9200,
                    activeWindowImageCount: 1,
                    userFeedback: .none,
                    counterfactualStatus: .confirmedWaste
                ),
                SessionHygieneAuditEvent(
                    traceId: "tr-2",
                    timestamp: 1_765_000_060_000,
                    tier: .rolloverRecommended,
                    primaryReason: "多次压缩后延迟仍升高",
                    summary: "建议开新窗继续",
                    contextFillRatio: 0.84,
                    compactionCount: 2,
                    recentMedianLatencyMs: 18500,
                    userFeedback: .helpful,
                    counterfactualStatus: .confirmedWaste,
                    note: "采纳后新窗口响应恢复至 2.1s"
                ),
            ]
        )
        let degradedRow = SessionHygieneAuditRow(
            sessionId: "sess-degraded-2",
            projectKey: "/Users/dev/work/payments",
            agent: "codex",
            firstAlertAt: 1_765_000_100_000,
            lastAlertAt: 1_765_000_120_000,
            totalAlerts: 1,
            compactSuggestedCount: 0,
            rolloverSuggestedCount: 0,
            urgentRolloverCount: 1,
            latestTier: .urgentRollover,
            outcome: .ignoredDegraded,
            outcomeSummary: "忽略后单轮耗时升至 41s",
            peakContextFillRatio: 0.93,
            peakLatencyMs: 41200,
            falsePositiveCount: 0,
            events: [
                SessionHygieneAuditEvent(
                    traceId: "tr-3",
                    timestamp: 1_765_000_120_000,
                    tier: .urgentRollover,
                    primaryReason: "上下文接近上限且连续变慢",
                    summary: "建议立即开新窗",
                    contextFillRatio: 0.93,
                    compactionCount: 3,
                    recentMedianLatencyMs: 41200,
                    userFeedback: .none,
                    counterfactualStatus: .confirmedWaste,
                    extraWastedMs: 26000,
                    note: "忽略建议后后续 4 轮额外耗时 26.0s"
                ),
            ]
        )
        let falsePositiveRow = SessionHygieneAuditRow(
            sessionId: "sess-fp-3",
            projectKey: "",
            agent: "pi",
            firstAlertAt: 1_765_000_200_000,
            lastAlertAt: 1_765_000_200_000,
            totalAlerts: 1,
            compactSuggestedCount: 1,
            rolloverSuggestedCount: 0,
            urgentRolloverCount: 0,
            latestTier: .compactRecoverable,
            outcome: .falsePositive,
            outcomeSummary: "已标为误报",
            peakContextFillRatio: 0.65,
            peakLatencyMs: 6400,
            falsePositiveCount: 1,
            events: [
                SessionHygieneAuditEvent(
                    traceId: "tr-4",
                    timestamp: 1_765_000_200_000,
                    tier: .compactRecoverable,
                    primaryReason: "图片较多触发提醒",
                    summary: "建议 /compact",
                    activeWindowImageCount: 3,
                    userFeedback: .falsePositive,
                    counterfactualStatus: .selfRecovered
                ),
            ]
        )

        let auditSnapshot = SessionHygieneAuditSnapshot(
            generatedAt: 1_765_000_300_000,
            sinceDays: 14,
            totalSessions: 3,
            totalAlerts: 4,
            adoptedCount: 1,
            ignoredDegradedCount: 1,
            ignoredRecoveredCount: 0,
            falsePositiveCount: 1,
            adoptionRate: 0.33,
            falsePositiveRate: 0.25,
            sessions: [adoptedRow, degradedRow, falsePositiveRow]
        )
        populatedStore.handle(.hygieneSessionAuditResult(
            requestId: nil,
            ok: true,
            snapshot: auditSnapshot,
            ts: 1_765_000_300_000
        ))

        renderOffscreen(SessionHygieneAuditView(store: populatedStore))
        XCTAssertEqual(SessionHygieneAuditView.projectDisplayName(for: adoptedRow), "agentBuild")
        XCTAssertEqual(SessionHygieneAuditView.projectDisplayName(for: falsePositiveRow), "sess-fp-")
        XCTAssertEqual(SessionHygieneAuditView.formatRatePercent(nil), "—")
        XCTAssertEqual(SessionHygieneAuditView.formatRatePercent(0.33), "33%")

        let degradedOnly = SessionHygieneAuditView.filterSessions([adoptedRow, falsePositiveRow], filter: .ignoredDegraded)
        XCTAssertTrue(degradedOnly.isEmpty)
        let fpOnly = SessionHygieneAuditView.filterSessions([adoptedRow, falsePositiveRow], filter: .falsePositive)
        XCTAssertEqual(fpOnly.count, 1)
        let adoptedOnly = SessionHygieneAuditView.filterSessions([adoptedRow, falsePositiveRow], filter: .adopted)
        XCTAssertEqual(adoptedOnly.count, 1)

        let fallbackSnapshot = ContextAblationSnapshot(
            mechanicalCandidateCount: 11,
            items: [
                ContextAssetAuditItem(
                    id: "doc-active",
                    name: "AGENTS.md",
                    verdict: .mechanicalCandidate,
                    mechanicalCandidates: [MechanicalRuleCandidate(lineExcerpt: "e1", suggestedGuardKind: .commandGuard, reason: "r1")]
                ),
                ContextAssetAuditItem(
                    id: "doc-archived",
                    name: "OLD.md",
                    verdict: .archived,
                    mechanicalCandidates: [MechanicalRuleCandidate(lineExcerpt: "e2", suggestedGuardKind: .commandGuard, reason: "r2")]
                ),
            ]
        )
        XCTAssertEqual(fallbackSnapshot.resolvedMechanicalFileCount, 1)

        let explicitSnapshot = ContextAblationSnapshot(
            mechanicalCandidateCount: 11,
            mechanicalFileCount: 4,
            items: fallbackSnapshot.items
        )
        XCTAssertEqual(explicitSnapshot.resolvedMechanicalFileCount, 4)
    }

    func testM65ViewsContainNoForbiddenMacOS26ModifiersOrEmojis() throws {
        let testFileURL = URL(fileURLWithPath: #filePath)
        let settingsDir = testFileURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources")
            .appendingPathComponent("AgentPulseNotch")
            .appendingPathComponent("Views")
            .appendingPathComponent("Settings")

        let targetFiles = [
            "ContextAblationView.swift",
            "SessionHygieneAuditView.swift",
            "CostAuditView.swift",
        ]
        let forbiddenTokens = [
            ".blur(",
            ".compositingGroup(",
            ".compositingGroup()",
            ".transition(.move(edge: .top))",
            "matchedGeometryEffect",
            "LinearGradient",
        ]

        for fileName in targetFiles {
            let source = try String(contentsOf: settingsDir.appendingPathComponent(fileName), encoding: .utf8)
            let codeOnly = source
                .components(separatedBy: .newlines)
                .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
                .joined(separator: "\n")

            for token in forbiddenTokens {
                XCTAssertFalse(
                    codeOnly.contains(token),
                    "\(fileName) 不得包含 macOS 26 禁用修饰符或高风险组件: \(token)"
                )
            }

            if fileName == "ContextAblationView.swift" || fileName == "SessionHygieneAuditView.swift" {
                XCTAssertFalse(
                    codeOnly.contains("LazyVStack"),
                    "\(fileName) 不得包含 LazyVStack"
                )
            }
        }

        // 验证 CostAuditView 及其子视图开关可正常离屏渲染
        let (store, _) = makeIsolatedStore()
        renderOffscreen(CostAuditView(store: store, navigation: SettingsNavigationModel(), showPageHeader: true))
    }
}
