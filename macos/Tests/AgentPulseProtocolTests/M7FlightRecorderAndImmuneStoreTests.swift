import Foundation
import XCTest

@testable import AgentPulseNotch

@MainActor
final class M7FlightRecorderAndImmuneStoreTests: XCTestCase {
    private var createdSuiteNames: [String] = []
    private var tempDirs: [URL] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        for dir in tempDirs {
            try? FileManager.default.removeItem(at: dir)
        }
        tempDirs.removeAll()
        super.tearDown()
    }

    private final class SentRawJsonRecorder: @unchecked Sendable {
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

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "M7FlightRecorderAndImmuneStoreTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func makeTempGuardConfigURL() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("vigil-m7-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        tempDirs.append(dir)
        return dir.appendingPathComponent("guard-config.json", isDirectory: false)
    }

    private func makeIsolatedStore(
        guardConfigURL: URL? = nil
    ) -> (store: PulseStore, client: PulseSocketClient, recorder: SentRawJsonRecorder) {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/nonexistent-m7-\(UUID().uuidString).sock")
        let recorder = SentRawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults,
            guardConfigURL: guardConfigURL
        )
        return (store, client, recorder)
    }

    private func decodeJsonObject(_ raw: String) throws -> [String: Any] {
        let data = try XCTUnwrap(raw.data(using: .utf8))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    // MARK: - 1. Legacy & M7 DTO Decoding

    func testLegacyAndM7WaveCheckpointInfoDecoding() throws {
        let legacyJson = """
        {
          "checkpointId": "cp-legacy-1",
          "waveId": "wave-1",
          "status": "ready",
          "capturedAt": 1765000000000,
          "rollbackFileCount": 2,
          "rollbackFiles": ["src/a.ts", "src/b.ts"],
          "canUndoRollback": false
        }
        """
        let legacy = try JSONDecoder().decode(WaveCheckpointInfo.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(legacy.checkpointId, "cp-legacy-1")
        XCTAssertEqual(legacy.status, .ready)
        XCTAssertNil(legacy.anchorCount)
        XCTAssertNil(legacy.latestAnchorKind)
        XCTAssertNil(legacy.latestAnchorLabel)

        let m7Json = """
        {
          "checkpointId": "cp-m7-2",
          "waveId": "wave-2",
          "status": "rolled_back",
          "capturedAt": 1765000100000,
          "rollbackFileCount": 1,
          "rollbackFiles": ["src/c.ts"],
          "canUndoRollback": true,
          "anchorCount": 4,
          "latestAnchorKind": "pre_immune_action",
          "latestAnchorLabel": "死循环熔断前"
        }
        """
        let m7 = try JSONDecoder().decode(WaveCheckpointInfo.self, from: Data(m7Json.utf8))
        XCTAssertEqual(m7.anchorCount, 4)
        XCTAssertEqual(m7.latestAnchorKind, .preImmuneAction)
        XCTAssertEqual(m7.latestAnchorLabel, "死循环熔断前")
    }

    func testFlightRecorderAndImmuneDTOsDecodeWithFallbacks() throws {
        let timelineJson = """
        {
          "cwd": "/Users/dev/repo",
          "repoRoot": "/Users/dev/repo",
          "waveId": "wave-1",
          "sessionId": "sess-1",
          "generatedAt": 1765000500000,
          "totalAnchors": 2,
          "latestRollbackAnchorId": "cp-2",
          "anchors": [
            {
              "checkpointId": "cp-1",
              "waveId": "wave-1",
              "sessionId": "sess-1",
              "anchorKind": "pre_compact",
              "label": "压缩前基线",
              "capturedAt": 1765000100000,
              "treeSha": "abc1234",
              "status": "ready",
              "noCodeDiff": false,
              "canUndoRollback": false,
              "factRange": {
                "fromFactId": "f-1",
                "toFactId": "f-20",
                "factCount": 20,
                "firstTimestamp": 1765000000000,
                "lastTimestamp": 1765000100000
              },
              "topologySummary": {
                "totalNodes": 3,
                "runningNodes": 2,
                "blockedNodes": 1,
                "activeNodeLabels": ["主控", "子任务-A"]
              },
              "diffFromPrev": {
                "changedFileCount": 2,
                "addedCount": 1,
                "modifiedCount": 1,
                "deletedCount": 0,
                "sampleFiles": ["src/a.ts", "src/b.ts"]
              },
              "diffVsCurrent": {
                "changedFileCount": 3,
                "addedCount": 1,
                "modifiedCount": 2,
                "deletedCount": 0,
                "sampleFiles": ["src/a.ts", "src/b.ts", "src/c.ts"]
              }
            },
            {
              "checkpointId": "cp-2",
              "waveId": "wave-1",
              "anchorKind": "future_unknown_anchor_kind",
              "label": "未来锚点类型",
              "capturedAt": 1765000200000,
              "treeSha": "def5678",
              "status": "ready",
              "canUndoRollback": true,
              "safetyCheckpointId": "cp-safety-1"
            }
          ]
        }
        """
        let timeline = try JSONDecoder().decode(FlightTimelineSnapshot.self, from: Data(timelineJson.utf8))
        XCTAssertEqual(timeline.totalAnchors, 2)
        XCTAssertEqual(timeline.latestRollbackAnchorId, "cp-2")
        XCTAssertEqual(timeline.anchors.count, 2)
        XCTAssertEqual(timeline.anchors[0].anchorKind, .preCompact)
        XCTAssertEqual(timeline.anchors[0].factRange?.factCount, 20)
        XCTAssertEqual(timeline.anchors[0].topologySummary?.blockedNodes, 1)
        XCTAssertEqual(timeline.anchors[0].diffFromPrev?.addedCount, 1)
        XCTAssertEqual(timeline.anchors[0].diffVsCurrent?.changedFileCount, 3)
        // Unknown anchorKind degrades gracefully to .waveStart
        XCTAssertEqual(timeline.anchors[1].anchorKind, .waveStart)
        XCTAssertEqual(timeline.anchors[1].safetyCheckpointId, "cp-safety-1")

        // Partial ImmuneRuleModeMapDTO missing keys defaults to .softBlock for tamper & loop_breaker, .shadow for unverified_stop
        let partialModeJson = """
        {
          "shadow_loop_breaker": "soft_block"
        }
        """
        let modeMap = try JSONDecoder().decode(ImmuneRuleModeMapDTO.self, from: Data(partialModeJson.utf8))
        XCTAssertEqual(modeMap.shadowLoopBreaker, .softBlock)
        XCTAssertEqual(modeMap.shadowUnverifiedStop, .shadow)
        XCTAssertEqual(modeMap.shadowEvidenceTamper, .softBlock)
        XCTAssertEqual(modeMap.shadowChecklistIncomplete, .shadow)
        XCTAssertEqual(modeMap.shadowCodeRedlineStop, .shadow)
        XCTAssertEqual(modeMap[.shadowLoopBreaker], .softBlock)
        XCTAssertEqual(modeMap.toWireDictionary(), [
            "shadow_loop_breaker": "soft_block",
            "shadow_unverified_stop": "shadow",
            "shadow_evidence_tamper": "soft_block",
            "shadow_checklist_incomplete": "shadow",
            "shadow_code_redline_stop": "shadow",
        ])

        let auditJson = """
        {
          "generatedAt": 1765000900000,
          "sinceMs": 1762408900000,
          "totalTraces": 14,
          "activeModes": {
            "shadow_loop_breaker": "soft_block",
            "shadow_unverified_stop": "shadow",
            "shadow_evidence_tamper": "soft_block"
          },
          "rules": [
            {
              "ruleId": "shadow_loop_breaker",
              "category": "loop_breaker",
              "totalHits": 10,
              "confirmedWaste": 9,
              "selfRecovered": 1,
              "inconclusive": 0,
              "pending": 0,
              "helpfulFeedback": 4,
              "falsePositiveFeedback": 0,
              "precisionRate": 0.9,
              "falsePositiveRate": 0.0,
              "readyForGraduation": true,
              "totalEstimatedSavedMs": 45000,
              "executionMode": "soft_block"
            },
            {
              "ruleId": "shadow_unverified_stop",
              "category": "unverified_stop",
              "totalHits": 4,
              "confirmedWaste": 2,
              "selfRecovered": 1,
              "inconclusive": 0,
              "pending": 1,
              "helpfulFeedback": 0,
              "falsePositiveFeedback": 1,
              "precisionRate": null,
              "falsePositiveRate": 0.25,
              "readyForGraduation": false,
              "totalEstimatedSavedMs": 8000,
              "executionMode": "shadow",
              "graduationGapReason": "样本量不足（需至少 5 条已评估命中）"
            }
          ]
        }
        """
        let audit = try JSONDecoder().decode(ImmuneAuditSummarySnapshotDTO.self, from: Data(auditJson.utf8))
        XCTAssertEqual(audit.totalTraces, 14)
        XCTAssertEqual(audit.activeModes?.shadowEvidenceTamper, .softBlock)
        XCTAssertEqual(audit.rules.count, 2)
        XCTAssertTrue(audit.rules[0].readyForGraduation)
        XCTAssertEqual(audit.rules[0].graduatableRuleId, .shadowLoopBreaker)
        XCTAssertNil(audit.rules[1].precisionRate)
        XCTAssertEqual(audit.rules[1].graduationGapReason, "样本量不足（需至少 5 条已评估命中）")
    }

    // MARK: - 2. IPC Client/Server Wire Serialization

    func testIpcClientAndServerMessageRoundTrips() throws {
        let encoder = JSONEncoder()

        let listData = try encoder.encode(
            IpcClientMessage.flightTimelineList(
                requestId: "req-tl-1",
                cwd: "/Users/dev/repo",
                waveId: "wave-1",
                sessionId: "sess-1",
                limit: 30
            )
        )
        let listObj = try decodeJsonObject(try XCTUnwrap(String(data: listData, encoding: .utf8)))
        XCTAssertEqual(listObj["type"] as? String, "flight_timeline_list")
        XCTAssertEqual(listObj["requestId"] as? String, "req-tl-1")
        XCTAssertEqual(listObj["cwd"] as? String, "/Users/dev/repo")
        XCTAssertEqual(listObj["waveId"] as? String, "wave-1")
        XCTAssertEqual(listObj["sessionId"] as? String, "sess-1")
        XCTAssertEqual(listObj["limit"] as? Int, 30)

        let diffData = try encoder.encode(
            IpcClientMessage.flightAnchorDiff(
                requestId: "req-diff-1",
                cwd: "/Users/dev/repo",
                checkpointId: "cp-1",
                compareToCheckpointId: "cp-0"
            )
        )
        let diffObj = try decodeJsonObject(try XCTUnwrap(String(data: diffData, encoding: .utf8)))
        XCTAssertEqual(diffObj["type"] as? String, "flight_anchor_diff")
        XCTAssertEqual(diffObj["checkpointId"] as? String, "cp-1")
        XCTAssertEqual(diffObj["compareToCheckpointId"] as? String, "cp-0")

        let rbData = try encoder.encode(
            IpcClientMessage.flightRollbackAnchor(
                requestId: "req-rb-1",
                cwd: "/Users/dev/repo",
                checkpointId: "cp-1",
                waveId: "wave-1",
                filePaths: ["src/a.ts"],
                reason: "回退误改"
            )
        )
        let rbObj = try decodeJsonObject(try XCTUnwrap(String(data: rbData, encoding: .utf8)))
        XCTAssertEqual(rbObj["type"] as? String, "flight_rollback_anchor")
        XCTAssertEqual(rbObj["checkpointId"] as? String, "cp-1")
        XCTAssertEqual(rbObj["filePaths"] as? [String], ["src/a.ts"])
        XCTAssertEqual(rbObj["reason"] as? String, "回退误改")

        let auditReqData = try encoder.encode(IpcClientMessage.immuneAuditSummary(requestId: "req-aud-1", sinceDays: 14))
        let auditReqObj = try decodeJsonObject(try XCTUnwrap(String(data: auditReqData, encoding: .utf8)))
        XCTAssertEqual(auditReqObj["type"] as? String, "immune_audit_summary")
        XCTAssertEqual(auditReqObj["sinceDays"] as? Int, 14)

        let guardModeData = try encoder.encode(
            IpcClientMessage.runtimeGuardrailConfig(
                immuneRuleModes: ["shadow_loop_breaker": "soft_block"]
            )
        )
        let guardModeObj = try decodeJsonObject(try XCTUnwrap(String(data: guardModeData, encoding: .utf8)))
        XCTAssertEqual(guardModeObj["type"] as? String, "runtime_guardrail_config")
        let encodedModes = guardModeObj["immuneRuleModes"] as? [String: String]
        XCTAssertEqual(encodedModes?["shadow_loop_breaker"], "soft_block")

        // Server messages decoding
        let decoder = JSONDecoder()

        let timelineServerJson = """
        {
          "type": "flight_timeline_result",
          "requestId": "req-tl-1",
          "snapshot": {
            "cwd": "/Users/dev/repo",
            "waveId": "wave-1",
            "generatedAt": 1765001000000,
            "totalAnchors": 1,
            "anchors": [
              {
                "checkpointId": "cp-1",
                "waveId": "wave-1",
                "anchorKind": "wave_start",
                "label": "波次开始",
                "capturedAt": 1765000900000,
                "treeSha": "abc123",
                "status": "ready",
                "canUndoRollback": false
              }
            ]
          },
          "ts": 1765001000100
        }
        """
        let tlMsg = try decoder.decode(IpcServerMessage.self, from: Data(timelineServerJson.utf8))
        if case let .flightTimelineResult(reqId, snapshot, ts) = tlMsg {
            XCTAssertEqual(reqId, "req-tl-1")
            XCTAssertEqual(snapshot.anchors.count, 1)
            XCTAssertEqual(ts, 1765001000100)
        } else {
            XCTFail("Expected flightTimelineResult")
        }

        let diffServerJson = """
        {
          "type": "flight_anchor_diff_result",
          "requestId": "req-diff-1",
          "diff": {
            "ok": true,
            "checkpointId": "cp-1",
            "compareTarget": "working_tree",
            "totalChangedFiles": 1,
            "files": [
              {
                "path": "src/main.ts",
                "changeKind": "modified",
                "additions": 4,
                "deletions": 2,
                "patchPreview": "@@ -1,2 +1,4 @@"
              }
            ],
            "truncated": false,
            "summary": "1 file changed"
          }
        }
        """
        let diffMsg = try decoder.decode(IpcServerMessage.self, from: Data(diffServerJson.utf8))
        if case let .flightAnchorDiffResult(reqId, diff, ts) = diffMsg {
            XCTAssertEqual(reqId, "req-diff-1")
            XCTAssertTrue(diff.ok)
            XCTAssertEqual(diff.files.first?.path, "src/main.ts")
            XCTAssertNil(ts)
        } else {
            XCTFail("Expected flightAnchorDiffResult")
        }

        let rollbackServerJson = """
        {
          "type": "flight_rollback_result",
          "requestId": "req-rb-1",
          "result": {
            "ok": true,
            "checkpointId": "cp-1",
            "restoredFiles": ["src/main.ts"],
            "removedNewFiles": ["src/tmp.ts"],
            "safetyCheckpointId": "cp-safety-9",
            "summary": "已恢复 1 个文件并清理 1 个新增文件"
          },
          "timeline": {
            "cwd": "/Users/dev/repo",
            "waveId": "wave-1",
            "generatedAt": 1765002000000,
            "totalAnchors": 1,
            "anchors": []
          },
          "ts": 1765002000000
        }
        """
        let rbMsg = try decoder.decode(IpcServerMessage.self, from: Data(rollbackServerJson.utf8))
        if case let .flightRollbackResult(reqId, result, timeline, _) = rbMsg {
            XCTAssertEqual(reqId, "req-rb-1")
            XCTAssertTrue(result.ok)
            XCTAssertEqual(result.restoredFiles, ["src/main.ts"])
            XCTAssertEqual(result.removedNewFiles, ["src/tmp.ts"])
            XCTAssertEqual(result.safetyCheckpointId, "cp-safety-9")
            XCTAssertNotNil(timeline)
        } else {
            XCTFail("Expected flightRollbackResult")
        }
    }

    // MARK: - 3. PulseStore Flight Recorder & Immune Graduation State Transitions

    func testPulseStoreFlightRecorderActionsAndBoundedCaches() throws {
        let (store, _, recorder) = makeIsolatedStore()

        store.fetchFlightTimeline(cwd: "/tmp/repo-m7", waveId: "wave-a", sessionId: "sess-a", limit: 15)
        let tlSent = try decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))
        XCTAssertEqual(tlSent["type"] as? String, "flight_timeline_list")
        XCTAssertEqual(tlSent["cwd"] as? String, "/tmp/repo-m7")
        XCTAssertEqual(tlSent["waveId"] as? String, "wave-a")

        // Cache cap <= 20 timelines
        for idx in 1...25 {
            let snap = FlightTimelineSnapshot(
                cwd: "/tmp/repo-\(idx)",
                waveId: "w-\(idx)",
                generatedAt: Double(idx),
                totalAnchors: 0,
                anchors: []
            )
            store.handle(.flightTimelineResult(requestId: "r-\(idx)", snapshot: snap, ts: nil))
        }
        XCTAssertEqual(store.flightTimelinesByKey.count, 20)
        XCTAssertNil(store.flightTimelinesByKey[PulseStore.flightTimelineCacheKey(cwd: "/tmp/repo-1", waveId: "w-1")])
        XCTAssertNotNil(store.flightTimelinesByKey[PulseStore.flightTimelineCacheKey(cwd: "/tmp/repo-25", waveId: "w-25")])

        // Fetch diff & cache cap <= 16
        store.fetchFlightAnchorDiff(cwd: "/tmp/repo-m7", checkpointId: "cp-target")
        let diffSent = try decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))
        XCTAssertEqual(diffSent["type"] as? String, "flight_anchor_diff")
        XCTAssertEqual(diffSent["checkpointId"] as? String, "cp-target")

        for idx in 1...20 {
            let diff = FlightAnchorDiffResult(
                ok: true,
                checkpointId: "cp-\(idx)",
                compareTarget: "working_tree",
                totalChangedFiles: 1,
                files: [],
                truncated: false,
                summary: "diff-\(idx)"
            )
            store.handle(.flightAnchorDiffResult(requestId: "rd-\(idx)", diff: diff, ts: nil))
        }
        XCTAssertEqual(store.flightAnchorDiffsById.count, 16)
        XCTAssertNil(store.flightAnchorDiffsById["cp-1"])
        XCTAssertEqual(store.flightAnchorDiffsById["cp-20"]?.summary, "diff-20")

        // Rollback flow: busy state -> duplicate ignored -> callback invoked & busy cleared
        var callbackResults: [WaveCheckpointRollbackResultDTO] = []
        store.rollbackToFlightAnchor(
            cwd: "/tmp/repo-m7",
            checkpointId: "cp-rollback-1",
            waveId: "wave-a",
            filePaths: ["src/x.ts"],
            reason: "恢复基线"
        ) { result in
            callbackResults.append(result)
        }
        XCTAssertTrue(store.flightBusyAnchorIds.contains("cp-rollback-1"))

        let countBeforeDuplicate = recorder.snapshot().count
        store.rollbackToFlightAnchor(
            cwd: "/tmp/repo-m7",
            checkpointId: "cp-rollback-1"
        )
        XCTAssertEqual(recorder.snapshot().count, countBeforeDuplicate)

        let rbSent = try decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))
        let sentRequestId = try XCTUnwrap(rbSent["requestId"] as? String)
        XCTAssertEqual(rbSent["type"] as? String, "flight_rollback_anchor")
        XCTAssertEqual(rbSent["checkpointId"] as? String, "cp-rollback-1")

        let updatedTimeline = FlightTimelineSnapshot(
            cwd: "/tmp/repo-m7",
            waveId: "wave-a",
            generatedAt: 9999,
            totalAnchors: 1,
            anchors: [
                FlightAnchorEntry(
                    checkpointId: "cp-rollback-1",
                    waveId: "wave-a",
                    anchorKind: .preSubagentMerge,
                    label: "子任务合流前",
                    capturedAt: 9000,
                    treeSha: "sha999",
                    status: .rolledBack,
                    canUndoRollback: true
                ),
            ]
        )
        let rollbackResult = WaveCheckpointRollbackResultDTO(
            ok: true,
            checkpointId: "cp-rollback-1",
            restoredFiles: ["src/x.ts"],
            removedNewFiles: ["src/y.ts"],
            safetyCheckpointId: "cp-safe",
            summary: "已回退至子任务合流前锚点"
        )
        store.handle(
            .flightRollbackResult(
                requestId: sentRequestId,
                result: rollbackResult,
                timeline: updatedTimeline,
                ts: 10000
            )
        )

        XCTAssertFalse(store.flightBusyAnchorIds.contains("cp-rollback-1"))
        XCTAssertEqual(store.flightLastFeedbackMessage, "已回退至子任务合流前锚点")
        XCTAssertEqual(callbackResults, [rollbackResult])
        let cachedTimeline = store.flightTimelinesByKey[PulseStore.flightTimelineCacheKey(cwd: "/tmp/repo-m7", waveId: "wave-a")]
        XCTAssertEqual(cachedTimeline?.anchors.first?.status, .rolledBack)
    }

    func testPulseStoreImmuneAuditSummaryAndModePersistence() throws {
        let guardConfigURL = try makeTempGuardConfigURL()
        // Seed external keys and an existing immuneRuleModes entry
        let seed: [String: Any] = [
            "customExternalFlag": "preserve-me",
            "customNested": ["keep": 42],
            "immuneRuleModes": [
                "shadow_evidence_tamper": "soft_block",
            ],
        ]
        try JSONSerialization.data(withJSONObject: seed).write(to: guardConfigURL, options: .atomic)

        let (store, _, recorder) = makeIsolatedStore(guardConfigURL: guardConfigURL)
        // Loaded existing mode from isolated guard-config.json (shadowLoopBreaker defaults to .softBlock)
        XCTAssertEqual(store.immuneRuleModes.shadowLoopBreaker, .softBlock)
        XCTAssertEqual(store.immuneRuleModes.shadowUnverifiedStop, .shadow)
        XCTAssertEqual(store.immuneRuleModes.shadowEvidenceTamper, .softBlock)

        // Toggling another guard flag preserves immuneRuleModes and external fields
        store.setDangerousCommandGuardEnabled(true)

        // Fetch audit summary
        store.fetchImmuneAuditSummary(sinceDays: 21)
        let fetchObj = try decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))
        XCTAssertEqual(fetchObj["type"] as? String, "immune_audit_summary")
        XCTAssertEqual(fetchObj["sinceDays"] as? Int, 21)

        // Handle audit summary response syncing activeModes
        let serverSummary = ImmuneAuditSummarySnapshotDTO(
            generatedAt: 1765003000000,
            sinceMs: 1763188600000,
            totalTraces: 8,
            rules: [
                ImmuneRuleAuditStatsDTO(
                    ruleId: "shadow_loop_breaker",
                    category: "loop_breaker",
                    totalHits: 8,
                    confirmedWaste: 7,
                    readyForGraduation: true,
                    executionMode: .shadow
                ),
            ],
            activeModes: ImmuneRuleModeMapDTO(
                shadowLoopBreaker: .shadow,
                shadowUnverifiedStop: .softBlock,
                shadowEvidenceTamper: .softBlock
            )
        )
        store.handle(.immuneAuditSummaryResult(requestId: "r-aud", ok: true, summary: serverSummary, ts: 1765003000100))
        XCTAssertEqual(store.immuneAuditSummary, serverSummary)
        XCTAssertEqual(store.immuneRuleModes.shadowUnverifiedStop, .softBlock)

        // Toggle rule mode -> optimistic update + atomic merge write + runtime_guardrail_config IPC
        store.setImmuneRuleMode(ruleId: .shadowLoopBreaker, mode: .softBlock)
        XCTAssertEqual(store.immuneRuleModes.shadowLoopBreaker, .softBlock)

        let modeIpc = try decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))
        XCTAssertEqual(modeIpc["type"] as? String, "runtime_guardrail_config")
        let sentModes = modeIpc["immuneRuleModes"] as? [String: String]
        XCTAssertEqual(sentModes?["shadow_loop_breaker"], "soft_block")
        XCTAssertEqual(sentModes?["shadow_unverified_stop"], "soft_block")
        XCTAssertEqual(sentModes?["shadow_evidence_tamper"], "soft_block")

        let persistedData = try Data(contentsOf: guardConfigURL)
        let persistedObj = try decodeJsonObject(try XCTUnwrap(String(data: persistedData, encoding: .utf8)))
        XCTAssertEqual(persistedObj["customExternalFlag"] as? String, "preserve-me")
        XCTAssertEqual((persistedObj["customNested"] as? [String: Int])?["keep"], 42)
        XCTAssertEqual(persistedObj["dangerousCommandGuardEnabled"] as? Bool, true)
        let persistedModes = persistedObj["immuneRuleModes"] as? [String: String]
        XCTAssertEqual(persistedModes?["shadow_loop_breaker"], "soft_block")

        // Reload in fresh store instance using same isolated guardConfigURL
        let (reloaded, _, _) = makeIsolatedStore(guardConfigURL: guardConfigURL)
        XCTAssertEqual(reloaded.immuneRuleModes.shadowLoopBreaker, .softBlock)
        XCTAssertEqual(reloaded.immuneRuleModes.shadowUnverifiedStop, .softBlock)
        XCTAssertEqual(reloaded.immuneRuleModes.shadowEvidenceTamper, .softBlock)
    }

    // MARK: - 4. Post-Rollback Clean Restart Handoff

    func testBuildPostRollbackCleanRestartHandoffCleanPlainChineseOutput() {
        let anchor = FlightAnchorEntry(
            checkpointId: "cp-healthy-1",
            waveId: "wave-42",
            anchorKind: .preImmuneAction,
            label: "重构前验证通过基线",
            capturedAt: 1_765_000_000_000,
            treeSha: "deadbeef12345678",
            status: .rolledBack,
            canUndoRollback: true
        )
        let restored = (1...15).map { "src/module\($0).ts" }
        let removed = ["src/experimental.ts", "tmp/debug.log"]

        let handoff = CrossAgentHandoffBuilder.buildPostRollbackCleanRestartHandoff(
            projectName: "Vigil",
            cwd: "/Users/dev/agentBuild",
            anchor: anchor,
            restoredFiles: restored,
            removedNewFiles: removed,
            reason: "连续编译失败后安全回退"
        )

        XCTAssertTrue(handoff.contains("Vigil"))
        XCTAssertTrue(handoff.contains("/Users/dev/agentBuild"))
        XCTAssertTrue(handoff.contains("重构前验证通过基线"))
        XCTAssertTrue(handoff.contains("异常拦截前"))
        XCTAssertTrue(handoff.contains("连续编译失败后安全回退"))
        XCTAssertTrue(handoff.contains("src/module1.ts"))
        XCTAssertTrue(handoff.contains("src/module12.ts"))
        XCTAssertFalse(handoff.contains("src/module13.ts"))
        XCTAssertTrue(handoff.contains("其余 3 个已恢复文件未展开"))
        XCTAssertTrue(handoff.contains("src/experimental.ts"))
        XCTAssertTrue(handoff.contains("不要沿用或重复已被回退的错误修改思路"))

        // Zero internal jargon
        XCTAssertFalse(handoff.contains("shadow_"))
        XCTAssertFalse(handoff.contains("0-Token"))
        XCTAssertFalse(handoff.contains("L1-L3"))
        XCTAssertFalse(handoff.contains("deadbeef12345678"))
        XCTAssertFalse(handoff.contains("treeSha"))
    }

    // MARK: - 5. Phase 2.2 Peer Rollback Conflict & Phase 1.4 Pre-Hydration Throttling

    func testPeerConflictRollbackResultDecodingAndClientAllowPeerOverlapEncoding() throws {
        let json = """
        {
          "ok": false,
          "status": "blocked_by_peer_conflict",
          "checkpointId": "cp-peer-1",
          "restoredFiles": [],
          "removedNewFiles": [],
          "peerConflictPaths": ["src/shared.ts", "src/router.ts"],
          "safeRollbackPaths": ["src/mine.ts"],
          "bashUntrackedPaths": ["scripts/gen.sh"],
          "summary": "检测到同仓另有活跃会话正在修改 2 个重叠文件",
          "error": "PEER_CONFLICT_BLOCKED"
        }
        """
        let dto = try JSONDecoder().decode(WaveCheckpointRollbackResultDTO.self, from: Data(json.utf8))
        XCTAssertFalse(dto.ok)
        XCTAssertEqual(dto.status, "blocked_by_peer_conflict")
        XCTAssertEqual(dto.peerConflictPaths, ["src/shared.ts", "src/router.ts"])
        XCTAssertEqual(dto.safeRollbackPaths, ["src/mine.ts"])
        XCTAssertEqual(dto.bashUntrackedPaths, ["scripts/gen.sh"])
        XCTAssertEqual(dto.error, "PEER_CONFLICT_BLOCKED")

        let encoded = try JSONEncoder().encode(
            IpcClientMessage.flightRollbackAnchor(
                requestId: "req-overlap",
                cwd: "/tmp/repo",
                checkpointId: "cp-peer-1",
                allowPeerOverlap: true
            )
        )
        let encodedObj = try decodeJsonObject(try XCTUnwrap(String(data: encoded, encoding: .utf8)))
        XCTAssertEqual(encodedObj["allowPeerOverlap"] as? Bool, true)
    }

    func testPulseStorePeerRollbackConflictFlowAndBashUntrackedSuffix() throws {
        let (store, _, recorder) = makeIsolatedStore()

        store.rollbackToFlightAnchor(
            cwd: "/tmp/repo-peer",
            checkpointId: "cp-anchor-peer",
            waveId: "wave-peer",
            reason: "回退误改"
        )
        let firstSent = try decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))
        let req1 = try XCTUnwrap(firstSent["requestId"] as? String)

        let conflictResult = WaveCheckpointRollbackResultDTO(
            ok: false,
            checkpointId: "cp-anchor-peer",
            summary: "检测到另一个活跃任务正在修改 2 个重叠文件",
            error: "PEER_CONFLICT_BLOCKED",
            status: "blocked_by_peer_conflict",
            peerConflictPaths: ["src/a.ts", "src/b.ts"],
            safeRollbackPaths: ["src/only-mine.ts"],
            bashUntrackedPaths: ["tmp-script-out.txt"]
        )
        store.handle(.flightRollbackResult(requestId: req1, result: conflictResult, timeline: nil, ts: 2000))

        // Must populate pendingFlightPeerConflict instead of generic red error toast
        XCTAssertNil(store.flightLastFeedbackMessage)
        let conflict = try XCTUnwrap(store.pendingFlightPeerConflict)
        XCTAssertEqual(conflict.repoRoot, "/tmp/repo-peer")
        XCTAssertEqual(conflict.anchorId, "cp-anchor-peer")
        XCTAssertEqual(conflict.waveId, "wave-peer")
        XCTAssertEqual(conflict.peerConflictPaths, ["src/a.ts", "src/b.ts"])
        XCTAssertEqual(conflict.safeRollbackPaths, ["src/only-mine.ts"])
        XCTAssertEqual(conflict.bashUntrackedPaths, ["tmp-script-out.txt"])

        // Dismiss clears conflict
        store.dismissPendingFlightPeerConflict()
        XCTAssertNil(store.pendingFlightPeerConflict)

        // Re-trigger and confirm safe exclusive rollback -> sends safeRollbackPaths
        store.rollbackToFlightAnchor(
            cwd: "/tmp/repo-peer",
            checkpointId: "cp-anchor-peer",
            waveId: "wave-peer",
            reason: "再次回退"
        )
        let retrySent = try decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))
        let reqRetry = try XCTUnwrap(retrySent["requestId"] as? String)
        store.handle(.flightRollbackResult(requestId: reqRetry, result: conflictResult, timeline: nil, ts: 2001))
        XCTAssertNotNil(store.pendingFlightPeerConflict)

        store.confirmSafeExclusiveRollback()
        XCTAssertNil(store.pendingFlightPeerConflict)

        let safeSent = try decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))
        XCTAssertEqual(safeSent["type"] as? String, "flight_rollback_anchor")
        XCTAssertEqual(safeSent["filePaths"] as? [String], ["src/only-mine.ts"])
        let req2 = try XCTUnwrap(safeSent["requestId"] as? String)

        let okResult = WaveCheckpointRollbackResultDTO(
            ok: true,
            checkpointId: "cp-anchor-peer",
            restoredFiles: ["src/only-mine.ts"],
            summary: "已恢复 1 个文件",
            status: "ok",
            bashUntrackedPaths: ["script-a.sh", "script-b.sh"]
        )
        store.handle(.flightRollbackResult(requestId: req2, result: okResult, timeline: nil, ts: 2002))
        XCTAssertNil(store.pendingFlightPeerConflict)
        XCTAssertEqual(store.flightLastFeedbackMessage, "已恢复 1 个文件（含 2 个终端脚本改动文件）")
    }

    func testPulseStoreBackgroundPrehydrationThrottlingAndSettingsOpenRequest() throws {
        let (store, _, recorder) = makeIsolatedStore()
        store.setConnectedRunningForTesting(true)

        let t0 = Date(timeIntervalSince1970: 1_765_000_000)
        let first = store.performBackgroundPrehydrationIfNeeded(now: t0)
        XCTAssertTrue(first.refreshedContextAblation)
        XCTAssertTrue(first.refreshedImmuneAudit)
        XCTAssertEqual(recorder.snapshot().count, 2)

        // Within 30 minutes: neither refreshes
        let within30m = store.performBackgroundPrehydrationIfNeeded(now: t0.addingTimeInterval(29 * 60))
        XCTAssertFalse(within30m.refreshedContextAblation)
        XCTAssertFalse(within30m.refreshedImmuneAudit)
        XCTAssertEqual(recorder.snapshot().count, 2)

        // At +31m: only immune audit refreshes (6h window still blocks context ablation)
        let after31m = store.performBackgroundPrehydrationIfNeeded(now: t0.addingTimeInterval(31 * 60))
        XCTAssertFalse(after31m.refreshedContextAblation)
        XCTAssertTrue(after31m.refreshedImmuneAudit)
        let latestSent = try decodeJsonObject(try XCTUnwrap(recorder.snapshot().last))
        XCTAssertEqual(latestSent["type"] as? String, "immune_audit_summary")

        // At +6h01m: both refresh again
        let after6h = store.performBackgroundPrehydrationIfNeeded(now: t0.addingTimeInterval(6 * 3600 + 60))
        XCTAssertTrue(after6h.refreshedContextAblation)
        XCTAssertTrue(after6h.refreshedImmuneAudit)

        // Extended requestOpenSettings routing payload
        var captured: PendingSettingsOpenRequest?
        store.onOpenSettingsRequested = { req in
            captured = req
        }
        store.requestOpenSettings(
            tab: .savingsAndCleanup,
            workshopSubtab: .rulesAndCleanup,
            rulesCleanupFilter: .unused,
            scrollTargetId: "target-1",
            focusPlaybookId: "pb-1",
            expandRetrospective: true
        )
        XCTAssertEqual(captured?.tab, .savingsAndCleanup)
        XCTAssertEqual(captured?.workshopSubtab, .rulesAndCleanup)
        XCTAssertEqual(captured?.rulesCleanupFilter, .unused)
        XCTAssertEqual(captured?.scrollTargetId, "target-1")
        XCTAssertEqual(captured?.focusPlaybookId, "pb-1")
        XCTAssertEqual(captured?.expandRetrospective, true)
        XCTAssertTrue(store.consumePendingExpandRetrospectiveSection())
        XCTAssertFalse(store.consumePendingExpandRetrospectiveSection())
    }
}
