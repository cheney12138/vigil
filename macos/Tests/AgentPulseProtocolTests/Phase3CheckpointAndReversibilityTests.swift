import Foundation
import XCTest

@testable import AgentPulseNotch

final class Phase3CheckpointAndReversibilityTests: XCTestCase {

    // MARK: - Helpers

    private func encodeToJsonObject(_ message: IpcClientMessage) throws -> [String: Any] {
        let data = try JSONEncoder().encode(message)
        let raw = try JSONSerialization.jsonObject(with: data)
        return try XCTUnwrap(raw as? [String: Any])
    }

    // MARK: - WorkWave & WaveCheckpointInfo Decoding

    func testWorkWaveTolerantDecodingWithAndWithoutCheckpoint() throws {
        let withCheckpointJson = """
        {
          "id": "wave-p5-1",
          "mode": "single_turn",
          "title": "重构审批协议",
          "summary": "已修改 2 个文件",
          "userPrompt": "加一个 checkpoint 字段",
          "agentTypes": ["codex"],
          "startedAt": 1759260000000,
          "endedAt": 1759260030000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "verified_pass",
          "actionCount": 5,
          "mutationCount": 2,
          "verifyPassCount": 1,
          "verifyFailCount": 0,
          "touchedFiles": ["src/a.ts", "src/b.ts"],
          "inspectedFiles": [],
          "primarySessionId": "sess-1",
          "dominantPhase": "verifying",
          "microSteps": [],
          "workers": [],
          "checkpoint": {
            "checkpointId": "cp-wave-1",
            "waveId": "wave-p5-1",
            "status": "ready",
            "capturedAt": 1759260005000,
            "rollbackFileCount": 2,
            "rollbackFiles": ["src/a.ts", "src/b.ts"],
            "canUndoRollback": false,
            "lastActionAt": 1759260025000,
            "lastActionSummary": "已捕获 2 个文件变更"
          }
        }
        """

        let waveWithCp = try JSONDecoder().decode(WorkWave.self, from: Data(withCheckpointJson.utf8))
        let cp = try XCTUnwrap(waveWithCp.checkpoint)
        XCTAssertEqual(cp.checkpointId, "cp-wave-1")
        XCTAssertEqual(cp.waveId, "wave-p5-1")
        XCTAssertEqual(cp.status, .ready)
        XCTAssertEqual(cp.capturedAt, 1759260005000)
        XCTAssertEqual(cp.rollbackFileCount, 2)
        XCTAssertEqual(cp.rollbackFiles, ["src/a.ts", "src/b.ts"])
        XCTAssertFalse(cp.canUndoRollback)
        XCTAssertEqual(cp.lastActionAt, 1759260025000)
        XCTAssertEqual(cp.lastActionSummary, "已捕获 2 个文件变更")

        // 旧版 daemon 不下发 checkpoint 字段时平稳回落 nil
        let withoutCheckpointJson = """
        {
          "id": "wave-legacy",
          "mode": "single_turn",
          "title": "旧版波次",
          "summary": "无 checkpoint",
          "userPrompt": "hello",
          "agentTypes": ["pi"],
          "startedAt": 1759260000000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "static_only",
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
        let legacyWave = try JSONDecoder().decode(WorkWave.self, from: Data(withoutCheckpointJson.utf8))
        XCTAssertNil(legacyWave.checkpoint)
    }

    func testWaveCheckpointStatusesAndTolerantFallback() throws {
        let cases: [(String, WaveCheckpointStatus)] = [
            ("ready", .ready),
            ("rolled_back", .rolledBack),
            ("undone", .undone),
            ("unavailable", .unavailable),
            ("future_unknown_status", .unavailable),
        ]

        for (rawStatus, expected) in cases {
            let json = """
            {
              "checkpointId": "cp-1",
              "waveId": "wave-1",
              "status": "\(rawStatus)",
              "capturedAt": 1759260000000,
              "rollbackFileCount": 1,
              "rollbackFiles": ["src/index.ts"],
              "canUndoRollback": true
            }
            """
            let decoded = try JSONDecoder().decode(WaveCheckpointInfo.self, from: Data(json.utf8))
            XCTAssertEqual(decoded.status, expected, "status '\(rawStatus)' mismatch")
            XCTAssertTrue(decoded.canUndoRollback)
        }
    }

    func testWaveCheckpointActionResultTolerantDecoding() throws {
        let json = """
        {
          "requestId": "req-cp-1",
          "action": "rollback",
          "cwd": "/Users/dev/agentBuild",
          "waveId": "wave-1",
          "ok": true,
          "summary": "已回退 3 个文件",
          "restoredCount": 2,
          "removedCount": 1,
          "ts": 1759260099000
        }
        """
        let decoded = try JSONDecoder().decode(WaveCheckpointActionResult.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.requestId, "req-cp-1")
        XCTAssertEqual(decoded.action, "rollback")
        XCTAssertEqual(decoded.cwd, "/Users/dev/agentBuild")
        XCTAssertEqual(decoded.waveId, "wave-1")
        XCTAssertTrue(decoded.ok)
        XCTAssertEqual(decoded.summary, "已回退 3 个文件")
        XCTAssertEqual(decoded.restoredCount, 2)
        XCTAssertEqual(decoded.removedCount, 1)
        XCTAssertNil(decoded.error)
        XCTAssertEqual(decoded.ts, 1759260099000)
    }

    // MARK: - ApprovalDecisionBrief Reversibility Decoding & Upgrade

    func testApprovalDecisionBriefDecodesReversibilityAndLegacyNil() throws {
        let withRevJson = """
        {
          "riskLevel": "medium",
          "headline": "修改本地文件",
          "reversibility": "reversible_local",
          "reversibilityReason": "仅改本地工作区，可 Git 撤回"
        }
        """
        let decoded = try JSONDecoder().decode(ApprovalDecisionBrief.self, from: Data(withRevJson.utf8))
        XCTAssertEqual(decoded.reversibility, .reversibleLocal)
        XCTAssertEqual(decoded.reversibilityReason, "仅改本地工作区，可 Git 撤回")

        // 升级为本轮已建快照
        let upgraded = decoded.upgradedForActiveWaveCheckpoint(true)
        XCTAssertEqual(upgraded.reversibility, .reversibleSnapshot)
        XCTAssertEqual(upgraded.reversibilityReason, "已建本轮快照，可一键回退")
        XCTAssertEqual(upgraded.headline, "修改本地文件")

        // hasCheckpoint == false 时保持不变
        XCTAssertEqual(decoded.upgradedForActiveWaveCheckpoint(false), decoded)

        // 非 .reversibleLocal 不被错误升级
        let readOnlyBrief = ApprovalDecisionBrief(
            riskLevel: .low,
            headline: "查看 Git 状态",
            reversibility: .readOnly,
            reversibilityReason: "纯只读，无副作用"
        )
        XCTAssertEqual(readOnlyBrief.upgradedForActiveWaveCheckpoint(true), readOnlyBrief)

        // 旧版 Daemon 不发送 reversibility 字段：向后兼容为 nil
        let legacyJson = """
        {
          "riskLevel": "low",
          "headline": "只读查询"
        }
        """
        let legacyBrief = try JSONDecoder().decode(ApprovalDecisionBrief.self, from: Data(legacyJson.utf8))
        XCTAssertNil(legacyBrief.reversibility)
        XCTAssertNil(legacyBrief.reversibilityReason)

        // 未来未知枚举值宽容回落为 nil
        let futureJson = """
        {
          "riskLevel": "medium",
          "headline": "未来分级",
          "reversibility": "quantum_reversible"
        }
        """
        let futureBrief = try JSONDecoder().decode(ApprovalDecisionBrief.self, from: Data(futureJson.utf8))
        XCTAssertNil(futureBrief.reversibility)
    }

    // MARK: - IPC Client Message Encoding

    func testIpcClientRollbackAndUndoWaveCheckpointEncoding() throws {
        let rollbackObj = try encodeToJsonObject(
            .rollbackWaveCheckpoint(
                requestId: "req-rb-1",
                cwd: "/Users/dev/agentBuild",
                waveId: "wave-42",
                checkpointId: "cp-42",
                filePaths: ["src/a.ts", "src/b.ts"]
            )
        )
        XCTAssertEqual(rollbackObj["type"] as? String, "rollback_wave_checkpoint")
        XCTAssertEqual(rollbackObj["requestId"] as? String, "req-rb-1")
        XCTAssertEqual(rollbackObj["cwd"] as? String, "/Users/dev/agentBuild")
        XCTAssertEqual(rollbackObj["waveId"] as? String, "wave-42")
        XCTAssertEqual(rollbackObj["checkpointId"] as? String, "cp-42")
        XCTAssertEqual(rollbackObj["filePaths"] as? [String], ["src/a.ts", "src/b.ts"])

        let rollbackMinimalObj = try encodeToJsonObject(
            .rollbackWaveCheckpoint(
                requestId: "req-rb-2",
                cwd: "/Users/dev/agentBuild",
                waveId: "wave-43",
                checkpointId: nil,
                filePaths: nil
            )
        )
        XCTAssertEqual(rollbackMinimalObj["type"] as? String, "rollback_wave_checkpoint")
        XCTAssertNil(rollbackMinimalObj["checkpointId"])
        XCTAssertNil(rollbackMinimalObj["filePaths"])

        let undoObj = try encodeToJsonObject(
            .undoWaveRollback(
                requestId: "req-undo-1",
                cwd: "/Users/dev/agentBuild",
                waveId: "wave-42",
                checkpointId: "cp-42"
            )
        )
        XCTAssertEqual(undoObj["type"] as? String, "undo_wave_rollback")
        XCTAssertEqual(undoObj["requestId"] as? String, "req-undo-1")
        XCTAssertEqual(undoObj["cwd"] as? String, "/Users/dev/agentBuild")
        XCTAssertEqual(undoObj["waveId"] as? String, "wave-42")
        XCTAssertEqual(undoObj["checkpointId"] as? String, "cp-42")
    }

    // MARK: - LocalApprovalBriefAnalyzer Reversibility Classification

    func testLocalAnalyzerReadOnlyToolsAndCommands() {
        let readFileBrief = LocalApprovalBriefAnalyzer.analyze(
            command: "src/app.ts",
            toolName: "read_file",
            cwd: "/Users/dev/agentBuild"
        )
        XCTAssertEqual(readFileBrief.reversibility, .readOnly)

        let planBrief = LocalApprovalBriefAnalyzer.analyze(
            command: nil,
            toolName: "exit_plan_mode",
            cwd: "/Users/dev/agentBuild"
        )
        XCTAssertEqual(planBrief.reversibility, .readOnly)

        let webBrief = LocalApprovalBriefAnalyzer.analyze(
            command: "https://developer.apple.com",
            toolName: "websearch",
            cwd: "/Users/dev/agentBuild"
        )
        XCTAssertEqual(webBrief.reversibility, .readOnly)

        let readCommands = [
            "git status",
            "git diff HEAD",
            "git log -n 5 --oneline",
            "ls -la src",
            "cat package.json",
            "rg ApprovalReversibility macos",
            "find src -name '*.ts'",
            "npx tsc --noEmit",
            "npx vitest run",
            "swift test --package-path macos",
            "npm test",
            "npm run typecheck",
            "npm run check:purity",
        ]
        for cmd in readCommands {
            let brief = LocalApprovalBriefAnalyzer.analyze(
                command: cmd,
                toolName: "bash",
                cwd: "/Users/dev/agentBuild"
            )
            XCTAssertEqual(brief.reversibility, .readOnly, "Expected .readOnly for '\(cmd)'")
            XCTAssertEqual(brief.reversibilityReason, "纯只读，无副作用")
        }
    }

    func testLocalAnalyzerReversibleLocalAndSnapshotUpgrade() {
        let editInside = LocalApprovalBriefAnalyzer.analyze(
            command: "/Users/dev/agentBuild/src/app.ts",
            toolName: "edit_file",
            cwd: "/Users/dev/agentBuild",
            hasActiveWaveCheckpoint: false
        )
        XCTAssertEqual(editInside.reversibility, .reversibleLocal)

        let editWithCheckpoint = LocalApprovalBriefAnalyzer.analyze(
            command: "/Users/dev/agentBuild/src/app.ts",
            toolName: "edit_file",
            cwd: "/Users/dev/agentBuild",
            hasActiveWaveCheckpoint: true
        )
        XCTAssertEqual(editWithCheckpoint.reversibility, .reversibleSnapshot)
        XCTAssertEqual(editWithCheckpoint.reversibilityReason, "已建本轮快照，可一键回退")

        let shellLocalEdits = [
            "touch src/new-file.ts",
            "sed -i '' 's/foo/bar/' src/app.ts",
            "echo hello > src/note.txt",
            "npx prettier --write src/app.ts",
        ]
        for cmd in shellLocalEdits {
            let noCp = LocalApprovalBriefAnalyzer.analyze(
                command: cmd,
                toolName: "bash",
                cwd: "/Users/dev/agentBuild",
                hasActiveWaveCheckpoint: false
            )
            XCTAssertEqual(noCp.reversibility, .reversibleLocal, "Expected .reversibleLocal for '\(cmd)'")

            let withCp = LocalApprovalBriefAnalyzer.analyze(
                command: cmd,
                toolName: "bash",
                cwd: "/Users/dev/agentBuild",
                hasActiveWaveCheckpoint: true
            )
            XCTAssertEqual(withCp.reversibility, .reversibleSnapshot, "Expected .reversibleSnapshot for '\(cmd)'")
        }
    }

    func testLocalAnalyzerLocalStateChangeCases() {
        let sensitiveEdit = LocalApprovalBriefAnalyzer.analyze(
            command: "/Users/dev/agentBuild/.env.local",
            toolName: "write_file",
            cwd: "/Users/dev/agentBuild",
            hasActiveWaveCheckpoint: true
        )
        XCTAssertEqual(sensitiveEdit.reversibility, .localStateChange)
        XCTAssertEqual(sensitiveEdit.reversibilityReason, "修改工作区外或敏感文件")

        let outsideCwdEdit = LocalApprovalBriefAnalyzer.analyze(
            command: "/tmp/external-output.txt",
            toolName: "write_file",
            cwd: "/Users/dev/agentBuild",
            hasActiveWaveCheckpoint: true
        )
        XCTAssertEqual(outsideCwdEdit.reversibility, .localStateChange)

        let stateChangeCommands = [
            "npm install zod",
            "pnpm add -D vitest",
            "cargo add serde",
            "git commit -m 'feat: wip'",
            "git reset --hard HEAD~1",
            "git checkout -b feat/test",
            "git fetch origin",
            "git branch -D old-branch",
            "rm -rf dist",
            "rm -rf .build",
            "rm -rf node_modules",
            "launchctl list",
            "kill -9 12345",
            "chmod 644 src/app.ts",
            "defaults write com.example.app Flag -bool true",
            "mcak dev",
            "touch /tmp/outside.txt",
            "cd /tmp && touch escaped.txt",
        ]
        for cmd in stateChangeCommands {
            let brief = LocalApprovalBriefAnalyzer.analyze(
                command: cmd,
                toolName: "bash",
                cwd: "/Users/dev/agentBuild",
                hasActiveWaveCheckpoint: true
            )
            XCTAssertEqual(brief.reversibility, .localStateChange, "Expected .localStateChange for '\(cmd)'")
        }
    }

    func testLocalAnalyzerIrreversibleExternalAndChainedWorstCase() {
        let irreversibleCommands = [
            "git push origin main",
            "gh pr create --title test --body ok",
            "gh release create v1.0.0",
            "gh issue create --title bug",
            "npm publish",
            "cargo publish",
            "mcak release 1.2.0",
            "vercel --prod",
            "netlify deploy",
            "fly deploy",
            "wrangler deploy",
            "firebase deploy",
            "kubectl apply -f deploy.yaml",
            "helm upgrade web ./chart",
            "terraform apply -auto-approve",
            "docker push ghcr.io/org/app:latest",
            "aws s3 cp build.zip s3://my-bucket/build.zip",
            "gcloud run deploy my-service",
            "curl -X POST -d '{\"ok\":true}' https://api.example.com/hook",
            "mtcurl -X DELETE https://api.sankuai.com/v1/item/42",
            "psql -c \"DELETE FROM users WHERE id = 1\"",
            "sqlite3 app.db \"DROP TABLE sessions\"",
            "npx prisma migrate deploy",
            "rm -rf src",
        ]

        for cmd in irreversibleCommands {
            let brief = LocalApprovalBriefAnalyzer.analyze(
                command: cmd,
                toolName: "bash",
                cwd: "/Users/dev/agentBuild",
                hasActiveWaveCheckpoint: true
            )
            XCTAssertEqual(brief.reversibility, .irreversibleExternal, "Expected .irreversibleExternal for '\(cmd)'")
        }

        // 复合命令取最差可逆性：readOnly && irreversibleExternal -> irreversibleExternal
        let chainedPush = LocalApprovalBriefAnalyzer.analyze(
            command: "npm test && git push origin main",
            toolName: "bash",
            cwd: "/Users/dev/agentBuild",
            hasActiveWaveCheckpoint: true
        )
        XCTAssertEqual(chainedPush.reversibility, .irreversibleExternal)

        // 复合命令：readOnly && localStateChange -> localStateChange
        let chainedCommit = LocalApprovalBriefAnalyzer.analyze(
            command: "git status && git commit -m 'save'",
            toolName: "bash",
            cwd: "/Users/dev/agentBuild",
            hasActiveWaveCheckpoint: true
        )
        XCTAssertEqual(chainedCommit.reversibility, .localStateChange)

        // 复合命令：readOnly && reversibleLocal (with checkpoint) -> reversibleSnapshot
        let chainedLocalEdit = LocalApprovalBriefAnalyzer.analyze(
            command: "npm run typecheck && npx prettier --write src/app.ts",
            toolName: "bash",
            cwd: "/Users/dev/agentBuild",
            hasActiveWaveCheckpoint: true
        )
        XCTAssertEqual(chainedLocalEdit.reversibility, .reversibleSnapshot)
    }

    // MARK: - IPC Server Message Wave Checkpoint Result Decoding

    func testIpcServerWaveCheckpointResultDecoding() throws {
        let rollbackJson = """
        {
          "type": "wave_checkpoint_result",
          "requestId": "req-cp-srv-1",
          "action": "rollback",
          "cwd": "/Users/dev/agentBuild",
          "waveId": "wave-p5-99",
          "ok": true,
          "summary": "已回退 2 个文件（保护快照已存）",
          "restoredCount": 1,
          "removedCount": 1,
          "ts": 1759260123000
        }
        """
        let rollbackMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(rollbackJson.utf8))
        guard case let .waveCheckpointResult(rollbackResult) = rollbackMsg else {
            return XCTFail("Expected .waveCheckpointResult, got \(rollbackMsg)")
        }
        XCTAssertEqual(rollbackResult.requestId, "req-cp-srv-1")
        XCTAssertEqual(rollbackResult.action, "rollback")
        XCTAssertEqual(rollbackResult.cwd, "/Users/dev/agentBuild")
        XCTAssertEqual(rollbackResult.waveId, "wave-p5-99")
        XCTAssertTrue(rollbackResult.ok)
        XCTAssertEqual(rollbackResult.summary, "已回退 2 个文件（保护快照已存）")
        XCTAssertEqual(rollbackResult.restoredCount, 1)
        XCTAssertEqual(rollbackResult.removedCount, 1)
        XCTAssertNil(rollbackResult.error)
        XCTAssertEqual(rollbackResult.ts, 1759260123000)

        let undoFailJson = """
        {
          "type": "wave_checkpoint_result",
          "requestId": "req-cp-srv-2",
          "action": "undo",
          "cwd": "/Users/dev/agentBuild",
          "waveId": "wave-p5-99",
          "ok": false,
          "summary": "",
          "error": "未找到可撤销的保护快照",
          "ts": 1759260124000
        }
        """
        let undoFailMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(undoFailJson.utf8))
        guard case let .waveCheckpointResult(undoResult) = undoFailMsg else {
            return XCTFail("Expected .waveCheckpointResult, got \(undoFailMsg)")
        }
        XCTAssertEqual(undoResult.action, "undo")
        XCTAssertFalse(undoResult.ok)
        XCTAssertEqual(undoResult.error, "未找到可撤销的保护快照")
    }

    // MARK: - Truncated Preview Count & Active Checkpoint Matching

    func testWaveCheckpointInfoPreservesTotalCountWhenPreviewListTruncated() throws {
        let previewFiles = (1...50).map { "src/file-\($0).ts" }
        let previewJson = String(data: try JSONEncoder().encode(previewFiles), encoding: .utf8)!
        let json = """
        {
          "checkpointId": "cp-large-65",
          "waveId": "wave-large-65",
          "status": "ready",
          "capturedAt": 1759260005000,
          "rollbackFileCount": 65,
          "rollbackFiles": \(previewJson),
          "canUndoRollback": false
        }
        """

        let decoded = try JSONDecoder().decode(WaveCheckpointInfo.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.rollbackFileCount, 65)
        XCTAssertEqual(decoded.rollbackFiles.count, 50)
        XCTAssertEqual(max(decoded.rollbackFileCount, decoded.rollbackFiles.count), 65)
    }

    @MainActor
    func testHasActiveWaveCheckpointDoesNotLeakToHistoricalWaves() throws {
        let suiteName = "Phase3CheckpointAndReversibilityTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        func makeStore() -> PulseStore {
            PulseStore(
                socketPath: "/tmp/agent-pulse-cp-test-\(UUID().uuidString).sock",
                userDefaults: defaults
            )
        }

        func makeWorkspace(cwd: String, wavesJson: String) throws -> WorkspaceSummary {
            let json = """
            {
              "id": "ws-cp-test",
              "projectName": "agentBuild",
              "cwd": "\(cwd)",
              "agentTypes": ["codex"],
              "primarySessionId": "sess-cp-test",
              "isBusy": false,
              "activeWorkerCount": 0,
              "totalSessionCount": 1,
              "health": "healthy",
              "lastActivityAt": 1759260120000,
              "headline": "test",
              "waves": \(wavesJson)
            }
            """
            return try JSONDecoder().decode(WorkspaceSummary.self, from: Data(json.utf8))
        }

        func waveJson(id: String, isRunning: Bool, checkpointStatus: String?) -> String {
            let cpPart: String
            if let checkpointStatus {
                cpPart = """
                ,
                "checkpoint": {
                  "checkpointId": "cp-\(id)",
                  "waveId": "\(id)",
                  "status": "\(checkpointStatus)",
                  "capturedAt": 1759260005000,
                  "rollbackFileCount": 3,
                  "rollbackFiles": ["src/a.ts", "src/b.ts", "src/c.ts"],
                  "canUndoRollback": \(checkpointStatus == "rolled_back" ? "true" : "false")
                }
                """
            } else {
                cpPart = ""
            }
            return """
            {
              "id": "\(id)",
              "primarySessionId": "sess-cp-test",
              "agentTypes": ["codex"],
              "isRunning": \(isRunning ? "true" : "false"),
              "startedAt": 1759260100000,
              "actionCount": 2,
              "touchedFiles": ["src/a.ts"],
              "workers": []\(cpPart)
            }
            """
        }

        // 1. 当前运行波次 checkpoint == nil 时，即使历史波次有 .ready 快照，也必须返回 false
        let store1 = makeStore()
        let wsRunningWithoutCp = try makeWorkspace(
            cwd: "/tmp/vigil-nonexistent-repo-1",
            wavesJson: "[\(waveJson(id: "w-cur", isRunning: true, checkpointStatus: nil)), \(waveJson(id: "w-old", isRunning: false, checkpointStatus: "ready"))]"
        )
        store1.applySnapshot(sessions: [], workspaces: [wsRunningWithoutCp])
        XCTAssertFalse(store1.hasActiveWaveCheckpoint(forCwd: "/tmp/vigil-nonexistent-repo-1"))
        XCTAssertFalse(store1.hasActiveWaveCheckpoint(forCwd: "/private/tmp/vigil-nonexistent-repo-1"))

        // 2. 无运行中波次且最新波次 (waves[0]) checkpoint == nil 时，即使更旧波次有 .ready，也必须返回 false
        let store2 = makeStore()
        let wsIdleLatestWithoutCp = try makeWorkspace(
            cwd: "/tmp/vigil-nonexistent-repo-2",
            wavesJson: "[\(waveJson(id: "w-latest", isRunning: false, checkpointStatus: nil)), \(waveJson(id: "w-older", isRunning: false, checkpointStatus: "ready"))]"
        )
        store2.applySnapshot(sessions: [], workspaces: [wsIdleLatestWithoutCp])
        XCTAssertFalse(store2.hasActiveWaveCheckpoint(forCwd: "/tmp/vigil-nonexistent-repo-2"))

        // 3. 运行中波次或空闲最新波次具备 .ready / .undone 时返回 true（且兼容 /tmp 与 /private/tmp）
        let store3 = makeStore()
        let wsRunningReady = try makeWorkspace(
            cwd: "/tmp/vigil-nonexistent-repo-3",
            wavesJson: "[\(waveJson(id: "w-cur-ready", isRunning: true, checkpointStatus: "ready"))]"
        )
        store3.applySnapshot(sessions: [], workspaces: [wsRunningReady])
        XCTAssertTrue(store3.hasActiveWaveCheckpoint(forCwd: "/tmp/vigil-nonexistent-repo-3"))
        XCTAssertTrue(store3.hasActiveWaveCheckpoint(forCwd: "/private/tmp/vigil-nonexistent-repo-3"))
        XCTAssertTrue(store3.hasActiveWaveCheckpoint(forCwd: "/private/tmp/Vigil-Nonexistent-Repo-3/"))

        let wsIdleUndone = try makeWorkspace(
            cwd: "/private/tmp/vigil-nonexistent-repo-3",
            wavesJson: "[\(waveJson(id: "w-latest-undone", isRunning: false, checkpointStatus: "undone")), \(waveJson(id: "w-older", isRunning: false, checkpointStatus: "rolled_back"))]"
        )
        store3.applySnapshot(sessions: [], workspaces: [wsIdleUndone])
        XCTAssertTrue(store3.hasActiveWaveCheckpoint(forCwd: "/tmp/vigil-nonexistent-repo-3"))

        let wsIdleRolledBack = try makeWorkspace(
            cwd: "/tmp/vigil-nonexistent-repo-3",
            wavesJson: "[\(waveJson(id: "w-latest-rb", isRunning: false, checkpointStatus: "rolled_back")), \(waveJson(id: "w-older-ready", isRunning: false, checkpointStatus: "ready"))]"
        )
        store3.applySnapshot(sessions: [], workspaces: [wsIdleRolledBack])
        XCTAssertFalse(store3.hasActiveWaveCheckpoint(forCwd: "/tmp/vigil-nonexistent-repo-3"))
    }

    // MARK: - Baseline Quality Decoding & Reversibility Degradation

    func testWaveCheckpointInfoBaselineQualityDecoding() throws {
        func decodeCheckpoint(baselineQualityJson: String) throws -> WaveCheckpointInfo {
            let json = """
            {
              "checkpointId": "cp-bq-1",
              "waveId": "wave-bq-1",
              "status": "ready",
              "capturedAt": 1759260005000,
              "rollbackFileCount": 1,
              "rollbackFiles": ["src/a.ts"],
              "canUndoRollback": false\(baselineQualityJson)
            }
            """
            return try JSONDecoder().decode(WaveCheckpointInfo.self, from: Data(json.utf8))
        }

        let postMutation = try decodeCheckpoint(baselineQualityJson: #", "baselineQuality": "post_mutation""#)
        XCTAssertEqual(postMutation.baselineQuality, "post_mutation")
        XCTAssertTrue(postMutation.isPostMutationBaseline)

        let preMutation = try decodeCheckpoint(baselineQualityJson: #", "baselineQuality": "pre_mutation""#)
        XCTAssertEqual(preMutation.baselineQuality, "pre_mutation")
        XCTAssertFalse(preMutation.isPostMutationBaseline)

        let omitted = try decodeCheckpoint(baselineQualityJson: "")
        XCTAssertNil(omitted.baselineQuality)
        XCTAssertFalse(omitted.isPostMutationBaseline)
    }

    @MainActor
    func testHasActiveWaveCheckpointExcludesPostMutationBaseline() throws {
        let suiteName = "Phase3CheckpointAndReversibilityTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        func makeStore() -> PulseStore {
            PulseStore(
                socketPath: "/tmp/agent-pulse-cp-bq-test-\(UUID().uuidString).sock",
                userDefaults: defaults
            )
        }

        func makeWorkspace(cwd: String, isRunning: Bool, checkpointStatus: String, baselineQuality: String) throws -> WorkspaceSummary {
            let json = """
            {
              "id": "ws-cp-bq-test",
              "projectName": "agentBuild",
              "cwd": "\(cwd)",
              "agentTypes": ["codex"],
              "primarySessionId": "sess-cp-bq-test",
              "isBusy": \(isRunning ? "true" : "false"),
              "activeWorkerCount": \(isRunning ? 1 : 0),
              "totalSessionCount": 1,
              "health": "healthy",
              "lastActivityAt": 1759260120000,
              "headline": "test",
              "waves": [
                {
                  "id": "wave-bq",
                  "primarySessionId": "sess-cp-bq-test",
                  "agentTypes": ["codex"],
                  "isRunning": \(isRunning ? "true" : "false"),
                  "startedAt": 1759260100000,
                  "actionCount": 2,
                  "touchedFiles": ["src/a.ts"],
                  "workers": [],
                  "checkpoint": {
                    "checkpointId": "cp-bq",
                    "waveId": "wave-bq",
                    "status": "\(checkpointStatus)",
                    "capturedAt": 1759260005000,
                    "rollbackFileCount": 1,
                    "rollbackFiles": ["src/a.ts"],
                    "canUndoRollback": false,
                    "baselineQuality": "\(baselineQuality)"
                  }
                }
              ]
            }
            """
            return try JSONDecoder().decode(WorkspaceSummary.self, from: Data(json.utf8))
        }

        let store = makeStore()
        let cwd = "/tmp/vigil-nonexistent-repo-bq"

        store.applySnapshot(
            sessions: [],
            workspaces: [try makeWorkspace(cwd: cwd, isRunning: true, checkpointStatus: "ready", baselineQuality: "post_mutation")]
        )
        XCTAssertFalse(store.hasActiveWaveCheckpoint(forCwd: cwd))

        store.applySnapshot(
            sessions: [],
            workspaces: [try makeWorkspace(cwd: cwd, isRunning: false, checkpointStatus: "ready", baselineQuality: "post_mutation")]
        )
        XCTAssertFalse(store.hasActiveWaveCheckpoint(forCwd: cwd))

        store.applySnapshot(
            sessions: [],
            workspaces: [try makeWorkspace(cwd: cwd, isRunning: true, checkpointStatus: "ready", baselineQuality: "pre_mutation")]
        )
        XCTAssertTrue(store.hasActiveWaveCheckpoint(forCwd: cwd))

        store.applySnapshot(
            sessions: [],
            workspaces: [try makeWorkspace(cwd: cwd, isRunning: false, checkpointStatus: "ready", baselineQuality: "pre_mutation")]
        )
        XCTAssertTrue(store.hasActiveWaveCheckpoint(forCwd: cwd))
    }
}
