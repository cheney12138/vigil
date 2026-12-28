import XCTest
import SwiftUI

@testable import AgentPulseNotch

// ============================================================================
// High-ROI wire-protocol tests.
// ----------------------------------------------------------------------------
// These fixtures are byte-for-byte shaped like what the TypeScript daemon emits
// on the Unix socket (src/ports/live.ts + src/app/live-daemon.ts):
//   - extra keys the Swift models don't declare (e.g. `pendingL2Triggers`) are
//     present on purpose, proving the decoders stay forward-compatible;
//   - optional TS fields (`endedAt`, `resolved`, `stageTitle`, ...) appear both
//     omitted and present across fixtures.
// ============================================================================

final class ProtocolDecodingTests: XCTestCase {

    // MARK: - Snapshot

    func testDecodesSnapshotFrame() throws {
        let message = try decode(Fixtures.snapshot)

        guard case let .snapshot(sessions, workspaces, llmUsage, pendingInteractions, notch, agentSources, harnessWorkshop, managedArtifacts, _, _, _, _, _, _, ts) = message else {
            return XCTFail("expected .snapshot, got \(message)")
        }
        XCTAssertNil(pendingInteractions, "旧版快照没有 pendingInteractions，必须回落 nil")
        XCTAssertNil(notch, "旧版快照没有 notch，必须回落 nil")
        XCTAssertNil(agentSources, "旧版快照没有 agentSources，必须回落 nil")
        XCTAssertNil(managedArtifacts, "旧版快照没有 managedArtifacts，必须回落 nil")
        XCTAssertNil(harnessWorkshop, "旧版快照没有 harnessWorkshop，必须回落 nil")

        XCTAssertEqual(ts, 1_759_260_125_000)
        XCTAssertEqual(sessions.count, 2)
        // 旧版 daemon 不发 llmUsage / workspaces / turns / steeringGuidance：必须零报错回落。
        XCTAssertNil(llmUsage)
        XCTAssertNil(workspaces, "缺少 workspaces 的旧快照必须解码成 nil（UI 据此回落会话视图）")

        let primary = try XCTUnwrap(sessions.first)
        XCTAssertEqual(primary.sessionId, "pi-1759260000000-abc123")
        XCTAssertEqual(primary.agentType, "pi")
        XCTAssertEqual(primary.projectName, "agentBuild")
        XCTAssertEqual(primary.cwd, "/Users/dev/work/agentBuild")
        XCTAssertEqual(primary.sourcePath, "/Users/dev/.pi/agent/sessions/abc123.jsonl")
        XCTAssertTrue(primary.isActive)
        XCTAssertEqual(primary.lastActivityAt, 1_759_260_120_000)
        XCTAssertEqual(primary.liveState, .executingTool)
        XCTAssertEqual(primary.headline, "重构 LiveDaemon 会话合并逻辑")
        XCTAssertNil(primary.parentSessionId)
        XCTAssertNil(primary.subagentType)
        XCTAssertNil(primary.waitingPrompt)
        XCTAssertEqual(primary.activeTool?.toolName, "edit")
        XCTAssertEqual(primary.activeTool?.callId, "call_42")
        XCTAssertEqual(primary.activeTool?.detail, "src/app/live-daemon.ts")

        let projection = primary.projection
        XCTAssertEqual(projection.sessionId, primary.sessionId)
        XCTAssertEqual(projection.lifecycleState, .executingTool)
        XCTAssertEqual(projection.health, .watch)
        XCTAssertEqual(projection.currentTurnPrompt, "把 daemon 的会话合并逻辑改成双索引")
        XCTAssertEqual(projection.episodes.count, 1)
        XCTAssertTrue(projection.turns.isEmpty, "旧版快照缺少 turns 时必须回落为空数组")
        XCTAssertNil(projection.steeringGuidance)

        let episode = try XCTUnwrap(projection.episodes.first)
        XCTAssertEqual(episode.id, "ep-1")
        XCTAssertEqual(episode.turnIndex, 3)
        XCTAssertEqual(episode.phase, .mutating)
        XCTAssertNil(episode.endedAt)                // TS omits `endedAt` while open
        XCTAssertEqual(episode.evidenceLevel, .unverifiedMutation)
        XCTAssertEqual(episode.toolsUsed["edit"], 2)
        XCTAssertEqual(episode.touchedFiles, ["src/app/live-daemon.ts"])
        XCTAssertEqual(episode.mutationCount, 2)

        XCTAssertEqual(projection.activeAlerts.count, 1)
        XCTAssertEqual(projection.resolvedAlerts.count, 1)
        XCTAssertEqual(projection.alerts.first?.severity, .alert)
        XCTAssertEqual(projection.alerts.first?.title, "连续修改未验证")
        XCTAssertEqual(projection.alerts.last?.isResolved, true)

        let annotation = try XCTUnwrap(projection.annotation(for: "ep-1"))
        XCTAssertEqual(annotation.stageTitle, "重写会话合并索引")
        XCTAssertEqual(annotation.whatChanged, "用别名表 + sourcePath 双索引替换旧的线性扫描")
        XCTAssertEqual(annotation.decisionNote, "保留 Beacon 会话身份优先于 JSONL 会话")
        XCTAssertEqual(annotation.verificationStatus, "accepted")

        let summary = projection.summary
        XCTAssertEqual(summary.totalTurns, 3)
        XCTAssertEqual(summary.totalFacts, 48)
        XCTAssertEqual(summary.uniqueTouchedFiles, ["src/app/live-daemon.ts", "src/app/cli.ts"])
        XCTAssertEqual(summary.durationMs, 512_000)
        XCTAssertEqual(summary.unverifiedMutationsRemaining, 2)

        let child = try XCTUnwrap(sessions.last)
        XCTAssertEqual(child.sessionId, "pi-1759260000000-def456")
        XCTAssertEqual(child.parentSessionId, "pi-1759260000000-abc123")
        XCTAssertEqual(child.subagentType, "explore")
        XCTAssertEqual(child.liveState, .waitingUser)
        XCTAssertEqual(child.waitingPrompt, "允许删除 3 个过期快照？")
        XCTAssertNil(child.activeTool)
        XCTAssertTrue(child.projection.episodes.isEmpty)
    }

    func testDecodesEmptySnapshotFrame() throws {
        let message = try decode(#"{"type":"snapshot","sessions":[],"ts":1}"#)

        guard case let .snapshot(sessions, workspaces, _, _, notch, _, _, _, _, _, _, _, _, _, ts) = message else {
            return XCTFail("expected .snapshot, got \(message)")
        }
        XCTAssertTrue(sessions.isEmpty)
        XCTAssertNil(workspaces)
        XCTAssertNil(notch)
        XCTAssertEqual(ts, 1)
    }

    // MARK: - Session update (the streaming hot path)

    func testDecodesSessionUpdateWithL2Storyline() throws {
        let message = try decode(Fixtures.sessionUpdate)

        guard case let .sessionUpdate(session, workspaces, llmUsage, _, ts) = message else {
            return XCTFail("expected .sessionUpdate, got \(message)")
        }

        XCTAssertEqual(ts, 1_759_260_130_000)
        XCTAssertNil(llmUsage)
        XCTAssertNil(workspaces)
        XCTAssertEqual(session.sessionId, "pi-1759260000000-abc123")
        XCTAssertEqual(session.liveState, .executingTool)
        XCTAssertEqual(session.headline, "补齐 stalled 会话复活用例")
        XCTAssertEqual(session.activeTool?.callId, "call_43")
        XCTAssertEqual(session.activeTool?.toolName, "bash")
        XCTAssertEqual(session.activeTool?.startedAt, 1_759_260_129_000)
        XCTAssertEqual(session.activeTool?.detail, "npx vitest run tests/live-daemon.test.ts")

        let projection = session.projection
        XCTAssertEqual(projection.activeAlerts.count, 1)
        XCTAssertEqual(projection.resolvedAlerts.count, 1)
        XCTAssertNil(projection.alerts.first?.resolved)          // unresolved == key omitted
        XCTAssertEqual(projection.alerts.last?.resolved, true)

        let annotation = try XCTUnwrap(projection.annotation(for: "ep-1"))
        XCTAssertEqual(annotation.stageTitle, "补齐 stalled 回归用例")
        XCTAssertEqual(annotation.whatChanged, "新增 JSONL 事实复活 stalled 会话的用例")
        XCTAssertEqual(annotation.decisionNote, "复用 handleBatch 的既有复活分支，不新增状态机")
        XCTAssertEqual(annotation.verdict, "grounded_progress")
        XCTAssertEqual(annotation.confidence, "high")
        XCTAssertEqual(annotation.oneLineSummary, "补测试，未改产品代码")
        XCTAssertEqual(
            annotation.steeringPrompt,
            "stalled 复活只应发生在收到新 JSONL 事实时，请确认没有对 waiting_user 误判。"
        )
        XCTAssertEqual(projection.latestSteeringPrompt, annotation.steeringPrompt)

        XCTAssertEqual(projection.episodes.first?.evidenceLevel, .verifiedPass)
        XCTAssertEqual(projection.episodes.first?.verifyPassCount, 5)
        XCTAssertEqual(projection.episodes.first?.durationSeconds, 42)
    }

    // MARK: - Removal / ack / pong / error

    func testDecodesSessionRemovedFrame() throws {
        let message = try decode(#"{"type":"session_removed","sessionId":"pi-1","ts":1759260140000}"#)

        guard case let .sessionRemoved(sessionId, workspaces, _, ts) = message else {
            return XCTFail("expected .sessionRemoved, got \(message)")
        }
        XCTAssertEqual(sessionId, "pi-1")
        XCTAssertNil(workspaces)
        XCTAssertEqual(ts, 1_759_260_140_000)
    }

    func testDecodesAckFrame() throws {
        let withDetail = try decode(
            #"{"type":"ack","requestType":"request_diagnose","ok":true,"detail":"queued","ts":1759260150000}"#
        )
        guard case let .ack(requestType, ok, detail, ts) = withDetail else {
            return XCTFail("expected .ack, got \(withDetail)")
        }
        XCTAssertEqual(requestType, "request_diagnose")
        XCTAssertTrue(ok)
        XCTAssertEqual(detail, "queued")
        XCTAssertEqual(ts, 1_759_260_150_000)

        let withoutDetail = try decode(#"{"type":"ack","requestType":"ping","ok":false,"ts":1759260150001}"#)
        guard case let .ack(requestType2, ok2, detail2, ts2) = withoutDetail else {
            return XCTFail("expected .ack, got \(withoutDetail)")
        }
        XCTAssertEqual(requestType2, "ping")
        XCTAssertFalse(ok2)
        XCTAssertNil(detail2)
        XCTAssertEqual(ts2, 1_759_260_150_001)
    }

    func testDecodesPongFrame() throws {
        guard case let .pong(ts) = try decode(#"{"type":"pong","ts":1759260160000}"#) else {
            return XCTFail("expected .pong")
        }
        XCTAssertEqual(ts, 1_759_260_160_000)
    }

    func testDecodesErrorFrame() throws {
        guard case let .error(message, _) = try decode(#"{"type":"error","message":"unknown session","ts":1}"#) else {
            return XCTFail("expected .error")
        }
        XCTAssertEqual(message, "unknown session")
    }

    // MARK: - v0.2 轮次投影 / 干预建议 / LLM 用量

    func testDecodesSnapshotWithTurnsSteeringAndLlmUsage() throws {
        let message = try decode(Fixtures.v2Snapshot)

        guard case let .snapshot(sessions, workspaces, llmUsage, pendingInteractions, notch, _, _, _, _, _, _, _, _, _, ts) = message else {
            return XCTFail("expected .snapshot, got \(message)")
        }
        XCTAssertNil(pendingInteractions, "旧版快照没有 pendingInteractions，必须回落 nil")
        XCTAssertNil(notch, "旧版快照没有 notch，必须回落 nil")
        XCTAssertEqual(ts, 1_759_260_340_000)
        XCTAssertNil(workspaces, "v0.2 快照没有 workspaces，必须平稳回落")

        let usage = try XCTUnwrap(llmUsage)
        XCTAssertEqual(usage.model, "catpaw/deepseek-v4.1-flash")
        XCTAssertEqual(usage.shortModelName, "deepseek-v4.1-flash")
        XCTAssertEqual(usage.remoteCalls, 3)
        XCTAssertEqual(usage.localCacheHits, 12)
        XCTAssertEqual(usage.degradedCalls, 1)
        XCTAssertEqual(usage.promptTokens, 1_000)
        XCTAssertEqual(usage.promptCacheHitTokens, 680)
        XCTAssertEqual(usage.totalTokens, 4_200)
        XCTAssertEqual(usage.promptCacheHitRate, 68)
        XCTAssertEqual(usage.avgLatencyMs, 820)

        let session = try XCTUnwrap(sessions.first)
        let projection = session.projection
        XCTAssertEqual(projection.turns.count, 2)

        // 已结束的轮次（旧式批注：只有 targetEpisodeId）
        let closed = try XCTUnwrap(projection.turns.first)
        XCTAssertEqual(closed.id, "turn-7")
        XCTAssertEqual(closed.displayNumber, 7)
        XCTAssertFalse(closed.isRunning)
        XCTAssertEqual(closed.durationSeconds ?? -1, 63, accuracy: 0.001)
        XCTAssertEqual(closed.dominantPhase, .mutating)
        XCTAssertEqual(closed.evidenceLevel, .unverifiedMutation)
        XCTAssertEqual(closed.microSteps.map(\.phase), [.exploring, .mutating])
        XCTAssertEqual(closed.activeAlertCount, 1)
        XCTAssertEqual(closed.contentHash, "sha256:turn7")
        XCTAssertEqual(closed.toolsUsed["edit"], 3)
        XCTAssertTrue(closed.toolsSummary.contains("read ×4"))

        let closedAnnotation = try XCTUnwrap(projection.annotation(forTurn: closed))
        XCTAssertEqual(closedAnnotation.id, "ann-7", "无 targetTurnId 时回落到阶段批注")
        XCTAssertNil(closedAnnotation.cacheHit)

        // 正在跑的轮次（轮次级批注：targetTurnId + contentHash + cacheHit）
        let running = try XCTUnwrap(projection.turns.last)
        XCTAssertEqual(running.id, "turn-8")
        XCTAssertEqual(running.displayNumber, 8)
        XCTAssertTrue(running.isRunning)
        XCTAssertNil(running.durationSeconds)
        XCTAssertEqual(running.dominantPhase, .verifying)
        XCTAssertEqual(running.evidenceLevel, .verifiedPass)
        XCTAssertEqual(running.microSteps.count, 3)
        XCTAssertEqual(running.microSteps[2].verifyPassCount, 2)
        XCTAssertEqual(running.microSteps[2].verifyFailCount, 0)
        XCTAssertEqual(running.representativeEpisodeId, "ep-8")

        let runningAnnotation = try XCTUnwrap(projection.annotation(forTurn: running))
        XCTAssertEqual(runningAnnotation.id, "ann-8")
        XCTAssertEqual(runningAnnotation.targetTurnId, "turn-8")
        XCTAssertEqual(runningAnnotation.contentHash, "sha256:turn8")
        XCTAssertEqual(runningAnnotation.cacheHit, true)
        XCTAssertEqual(runningAnnotation.stageTitle, "补齐轮次级叙事")

        // 干预建议：轮到用户出手时才存在
        let guidance = try XCTUnwrap(projection.steeringGuidance)
        XCTAssertEqual(guidance.decision, .intervene)
        XCTAssertTrue(guidance.decision.isUrgent)
        XCTAssertEqual(guidance.decision.tintLabel, "建议插入 Steering 打断")
        XCTAssertEqual(guidance.relatedTurnId, "turn-8")
        XCTAssertEqual(guidance.alertCodes, ["unverified_mutation_streak"])
        XCTAssertEqual(guidance.steeringPrompt, "请先运行 npm run build 确认没有编译错误，再继续改日历样式。")
    }

    func testDecodesSessionUpdateWithLlmUsage() throws {
        let message = try decode(Fixtures.v2SessionUpdate)

        guard case let .sessionUpdate(session, workspaces, llmUsage, _, _) = message else {
            return XCTFail("expected .sessionUpdate, got \(message)")
        }
        XCTAssertEqual(session.projection.turns.count, 2)
        XCTAssertEqual(session.projection.steeringGuidance?.decision, .intervene)
        XCTAssertEqual(llmUsage?.shortModelName, "deepseek-v4.1-flash")
        XCTAssertNil(workspaces)
    }

    func testLegacySnapshotHasNoNewFields() throws {
        guard case let .sessionUpdate(session, workspaces, llmUsage, _, _) = try decode(Fixtures.sessionUpdate) else {
            return XCTFail("expected .sessionUpdate")
        }
        XCTAssertTrue(session.projection.turns.isEmpty)
        XCTAssertNil(session.projection.steeringGuidance)
        XCTAssertNil(llmUsage)
        XCTAssertNil(workspaces)
    }

    func testMalformedGuidanceAndUsageStillDecode() throws {
        // 单条建议 / 用量条缺字段不应该把整帧快照打挂。
        let guidance = try JSONDecoder().decode(
            SteeringGuidance.self,
            from: Data(#"{"headline":"先跑一次构建"}"#.utf8)
        )
        XCTAssertEqual(guidance.decision, .observe)
        XCTAssertEqual(guidance.headline, "先跑一次构建")
        XCTAssertTrue(guidance.alertCodes.isEmpty)
        XCTAssertNil(guidance.steeringPrompt)

        let usage = try JSONDecoder().decode(
            LlmUsageSummary.self,
            from: Data(#"{"model":"deepseek-v4.1-flash","totalTokens":4200}"#.utf8)
        )
        XCTAssertEqual(usage.shortModelName, "deepseek-v4.1-flash")
        XCTAssertEqual(usage.totalTokens, 4_200)
        XCTAssertEqual(usage.remoteCalls, 0)
        XCTAssertNil(usage.promptCacheHitRate)
    }

    // MARK: - v0.5 项目工作区 / 任务波次（WorkWave）

    func testDecodesV5SnapshotWithWorkspacesAndParallelWave() throws {
        let message = try decode(Fixtures.v5Snapshot)

        guard case let .snapshot(sessions, workspaces, llmUsage, pendingInteractions, notch, _, _, _, _, _, _, _, _, _, ts) = message else {
            return XCTFail("expected .snapshot, got \(message)")
        }
        XCTAssertNil(pendingInteractions, "旧版快照没有 pendingInteractions，必须回落 nil")
        XCTAssertNil(notch, "旧版快照没有 notch，必须回落 nil")
        XCTAssertEqual(ts, 1_759_260_350_000)
        XCTAssertEqual(sessions.count, 1)
        XCTAssertNotNil(llmUsage)

        let all = try XCTUnwrap(workspaces)
        XCTAssertEqual(all.count, 2)
        XCTAssertEqual(all.map(\.projectName), ["agentBuild", "train-package-deep-analysis"])

        let workspace = try XCTUnwrap(all.first { $0.id == "agentBuild" })
        XCTAssertEqual(workspace.cwd, "/Users/dev/work/agentBuild")
        XCTAssertEqual(workspace.agentTypes, ["pi", "gemini"])
        XCTAssertEqual(workspace.primarySessionId, "pi-1759260000000-abc123")
        XCTAssertTrue(workspace.isBusy)
        XCTAssertEqual(workspace.activeWorkerCount, 2)
        XCTAssertEqual(workspace.liveWorkerCount, 2)
        XCTAssertEqual(workspace.totalSessionCount, 3)
        XCTAssertEqual(workspace.health, .watch)
        XCTAssertEqual(workspace.waves.count, 2)
        XCTAssertEqual(workspace.headline, "灵动岛并行波次落地")

        // 并行波次：进行中 → 默认展开，worker 明细齐全
        let parallel = try XCTUnwrap(workspace.waves.first)
        XCTAssertEqual(parallel.mode, .parallelWave)
        XCTAssertTrue(parallel.isRunning)
        XCTAssertEqual(parallel.runningWorkerCount, 1)
        XCTAssertEqual(parallel.totalWorkerCount, 2)
        XCTAssertEqual(parallel.completedWorkerCount, 1)
        XCTAssertNil(parallel.durationSeconds, "进行中的波次没有 endedAt")
        XCTAssertEqual(parallel.primarySessionId, "pi-1759260000000-abc123")
        XCTAssertEqual(parallel.agentTypes, ["pi", "gemini"])
        XCTAssertEqual(parallel.effectiveTouchedFileCount, 2)
        XCTAssertEqual(parallel.workers.count, 2)

        let runningWorker = try XCTUnwrap(parallel.workers.first { $0.isRunning })
        XCTAssertEqual(runningWorker.id, runningWorker.sessionId, "Worker 的 Identifiable id 就是 sessionId")
        XCTAssertEqual(runningWorker.agentType, "gemini")
        XCTAssertEqual(runningWorker.roleTitle, "灵动岛动效")
        XCTAssertEqual(runningWorker.liveState, .executingTool)
        XCTAssertEqual(runningWorker.statusLabel, "执行工具")
        XCTAssertNil(runningWorker.durationSeconds)
        XCTAssertEqual(runningWorker.turnId, "turn-8")
        XCTAssertEqual(runningWorker.microSteps.count, 2)
        XCTAssertEqual(runningWorker.touchedFiles, ["macos/Sources/AgentPulseNotch/Views/NotchRootView.swift"])

        let finishedWorker = try XCTUnwrap(parallel.workers.first { !$0.isRunning })
        XCTAssertFalse(finishedWorker.isRunning)
        XCTAssertEqual(finishedWorker.evidenceLevel, .verifiedPass)
        XCTAssertEqual(finishedWorker.statusLabel, "命令通过")
        XCTAssertEqual(finishedWorker.durationSeconds ?? -1, 90, accuracy: 0.001)

        // 单轮波次：轮次编号 + 阶段轨迹 + 证据闭环
        let single = try XCTUnwrap(workspace.waves.last)
        XCTAssertEqual(single.mode, .singleTurn)
        XCTAssertFalse(single.isRunning)
        XCTAssertEqual(single.turnNumber, 8)
        XCTAssertEqual(single.dominantPhase, .verifying)
        XCTAssertEqual(single.evidenceLevel, .verifiedPass)
        XCTAssertEqual(single.durationSeconds ?? -1, 120, accuracy: 0.001)
        XCTAssertEqual(single.renderableMicroSteps.count, 2)
        XCTAssertEqual(single.primaryTurnId, "turn-8")
    }

    func testV5LegacyAndPartialWorkspacesStillDecode() throws {
        // 1) 旧版 snapshot 完全没有 workspaces：回落 nil，不报错。
        let legacy = try decode(#"{"type":"snapshot","sessions":[],"ts":1}"#)
        guard case let .snapshot(_, legacyWorkspaces, _, _, _, _, _, _, _, _, _, _, _, _, _) = legacy else {
            return XCTFail("expected .snapshot")
        }
        XCTAssertNil(legacyWorkspaces)

        // 2) 只给了 cwd 的工作区：其余字段全部优雅兜底。
        let workspace = try JSONDecoder().decode(
            WorkspaceSummary.self,
            from: Data(#"{"cwd":"/Users/dev/work/train-package-deep-analysis"}"#.utf8)
        )
        XCTAssertEqual(workspace.projectName, "train-package-deep-analysis")
        XCTAssertEqual(workspace.id, workspace.cwd)
        XCTAssertFalse(workspace.isBusy)
        XCTAssertEqual(workspace.liveWorkerCount, 0)
        XCTAssertTrue(workspace.waves.isEmpty)
        XCTAssertNil(workspace.steeringGuidance)

        // 3) 未来新增的未知 mode / 缺字段波次：不把整帧打挂。
        let wave = try JSONDecoder().decode(
            WorkWave.self,
            from: Data(#"{"id":"wave-9","mode":"quantum_wave","title":"未来模式"}"#.utf8)
        )
        XCTAssertEqual(wave.mode, .singleTurn, "未知 mode 回落单轮，UI 仍可渲染")
        XCTAssertEqual(wave.title, "未来模式")
        XCTAssertTrue(wave.workers.isEmpty)
        XCTAssertNil(wave.durationSeconds)
    }

    // MARK: - v0.6 主从协作波次（Antigravity 主控 + Pi 子任务）

    func testDecodesOrchestratedWaveWithRoles() throws {
        let wave = try JSONDecoder().decode(WorkWave.self, from: Data(Fixtures.orchestratedWave.utf8))

        XCTAssertEqual(wave.orchestratorAgentType, "antigravity")
        XCTAssertTrue(wave.isOrchestrated, "带 orchestratorAgentType 的波次必须识别为主从协作波次")
        XCTAssertEqual(wave.workers.count, 3)
        XCTAssertEqual(wave.childWorkers.count, 2, "childWorkers 不能把主控算成子任务")
        XCTAssertEqual(wave.childWorkers.map(\.sessionId), ["pi-child-1", "pi-child-2"])
        XCTAssertEqual(wave.childWorkers.map(\.agentType), ["pi", "pi"])
        XCTAssertFalse(wave.childWorkers.contains(where: \.isOrchestrator))

        let orchestrator = try XCTUnwrap(wave.orchestratorWorker)
        XCTAssertEqual(orchestrator.sessionId, "agy-1")
        XCTAssertEqual(orchestrator.agentType, "antigravity")
        XCTAssertEqual(orchestrator.role, "orchestrator")
        XCTAssertTrue(orchestrator.isOrchestrator)

        let piWorker = try XCTUnwrap(wave.childWorkers.first)
        XCTAssertEqual(piWorker.role, "worker")
        XCTAssertFalse(piWorker.isOrchestrator)
    }

    func testDecodesWaveWorkerStalledDetail() throws {
        let wave = try JSONDecoder().decode(
            WorkWave.self,
            from: Data(#"{"id":"wave-stalled","mode":"parallel_wave","totalWorkerCount":1,"workers":[{"sessionId":"w-stalled","agentType":"antigravity","role":"worker","roleTitle":"macOS Harness Workshop 增量优化","liveState":"stalled","isRunning":false,"stalledDetail":"模型流断连 (unexpected EOF) · 已停滞 2m 37s"},{"sessionId":"w-ok","agentType":"pi","role":"worker","roleTitle":"单测验证","liveState":"idle","isRunning":false}]}"#.utf8)
        )
        let stalledWorker = try XCTUnwrap(wave.workers.first { $0.sessionId == "w-stalled" })
        XCTAssertEqual(stalledWorker.stalledDetail, "模型流断连 (unexpected EOF) · 已停滞 2m 37s")

        let normalWorker = try XCTUnwrap(wave.workers.first { $0.sessionId == "w-ok" })
        XCTAssertNil(normalWorker.stalledDetail)
    }

    func testOrchestrationIsInferredFromWorkerRoleWithoutAgentType() throws {
        // 旧版 / 兼容口径：daemon 只给 worker.role，没给 orchestratorAgentType，也要认出主从波次。
        let wave = try JSONDecoder().decode(
            WorkWave.self,
            from: Data(#"{"id":"wave-role-only","mode":"parallel_wave","totalWorkerCount":2,"workers":[{"sessionId":"o-1","agentType":"gemini","role":"orchestrator"},{"sessionId":"w-1","agentType":"pi","role":"worker"}]}"#.utf8)
        )
        XCTAssertNil(wave.orchestratorAgentType)
        XCTAssertTrue(wave.isOrchestrated)
        XCTAssertEqual(wave.orchestratorWorker?.sessionId, "o-1")
        XCTAssertEqual(wave.childWorkers.map(\.sessionId), ["w-1"])

        // 空字符串等同没填；未知 role 当成普通子任务，不把整波误判成主从。
        let emptyType = try JSONDecoder().decode(
            WorkWave.self,
            from: Data(#"{"orchestratorAgentType":"","workers":[{"sessionId":"w-2","role":"foreman"}]}"#.utf8)
        )
        XCTAssertFalse(emptyType.isOrchestrated)
        XCTAssertEqual(emptyType.childWorkers.count, 1)
        XCTAssertNil(emptyType.orchestratorWorker)
    }

    func testLegacyWaveWithoutOrchestratorFieldsStillDecodes() throws {
        // v0.5 快照里两个新字段都没发：必须 100% 兼容，全部回落为纯 Pi 波次语义。
        guard case let .snapshot(_, workspaces, _, _, _, _, _, _, _, _, _, _, _, _, _) = try decode(Fixtures.v5Snapshot) else {
            return XCTFail("expected .snapshot")
        }
        let workspace = try XCTUnwrap(workspaces?.first { $0.id == "agentBuild" })
        let parallel = try XCTUnwrap(workspace.waves.first)

        XCTAssertNil(parallel.orchestratorAgentType)
        XCTAssertFalse(parallel.isOrchestrated, "旧 JSON 缺字段时不能被误判成主从波次")
        XCTAssertNil(parallel.orchestratorWorker)
        XCTAssertEqual(parallel.childWorkers.map(\.sessionId), parallel.workers.map(\.sessionId))
        XCTAssertTrue(parallel.workers.allSatisfy { $0.role == nil })
        XCTAssertFalse(parallel.childWorkers.contains(where: \.isOrchestrator))
    }

    // MARK: - v0.6 AI 解读落地标记（hasAiNarrative）

    func testDecodesAiNarrativeFlag() throws {
        // 1) 真正跑过 AI 解读：按钮才应该显示「重新解读」。
        let interpreted = try JSONDecoder().decode(
            WorkWave.self,
            from: Data(#"{"id":"wave-ai","title":"已生成 AI 标题","summary":"实质改动","hasAiNarrative":true}"#.utf8)
        )
        XCTAssertEqual(interpreted.hasAiNarrative, true)
        XCTAssertTrue(interpreted.hasRealAiNarrative)

        // 2) 显式 false（0-Token 本地模式）：标题往往只是复读提问，不能当解读过的证据。
        let localOnly = try JSONDecoder().decode(
            WorkWave.self,
            from: Data(#"{"id":"wave-local","title":"复读用户提问","hasAiNarrative":false}"#.utf8)
        )
        XCTAssertEqual(localOnly.hasAiNarrative, false)
        XCTAssertFalse(localOnly.hasRealAiNarrative, "hasAiNarrative == false 时不能声称已有 AI 解读")

        // 3) 旧 JSON 缺省该字段：向后兼容回落 nil，同样视为没解读过。
        let legacy = try JSONDecoder().decode(
            WorkWave.self,
            from: Data(#"{"id":"wave-legacy","title":"旧版波次","mode":"single_turn"}"#.utf8)
        )
        XCTAssertNil(legacy.hasAiNarrative)
        XCTAssertFalse(legacy.hasRealAiNarrative, "旧版 daemon 不发该字段，不能靠 title 非空冒充已解读")

        // 4) v0.5 完整快照里的波次也没这个字段：全量兼容。
        guard case let .snapshot(_, workspaces, _, _, _, _, _, _, _, _, _, _, _, _, _) = try decode(Fixtures.v5Snapshot) else {
            return XCTFail("expected .snapshot")
        }
        let waves = workspaces?.flatMap(\.waves) ?? []
        XCTAssertFalse(waves.isEmpty)
        XCTAssertTrue(waves.allSatisfy { $0.hasAiNarrative == nil })
        XCTAssertFalse(waves.contains(where: \.hasRealAiNarrative))
    }

    // MARK: - v0.7 具象节点 / 代码改动 / 子任务 / 主动告警

    func testDecodesV7TimelineCodeChangesAndSubagents() throws {
        let json = """
        {
          "id": "wave-v7",
          "mode": "single_turn",
          "userPrompt": "把灵动岛顶部那张大统计卡砍掉",
          "summary": "顶部只剩 Tab 切换条，卡片改成时间线",
          "isRunning": true,
          "startedAt": 1759260400000,
          "currentStepStartedAt": 1759260522000,
          "currentStepLabel": "改 ExpandedDrawerView.swift",
          "activeAlertBanner": "连续报错 3 次：TS2339 ...",
          "timeline": [
            {"id":"step-1","ts":1759260400000,"kind":"command","label":"读 NotchRootView.swift","status":"ok","durationMs":900},
            {"id":"step-2","ts":1759260410000,"kind":"edit","label":"改 Index.jsx","detail":"NotchGeometry.swift","status":"ok","count":2},
            {"id":"step-3","ts":1759260522000,"kind":"verify","label":"跑 swift test","status":"running"}
          ],
          "codeChanges": [
            {"path":"macos/Sources/AgentPulseNotch/Window/NotchGeometry.swift","addedLines":14,"removedLines":2,"symbols":["screenContainingMouse","preferredScreen"],"editCount":3},
            {"path":"/tmp/notch-shot.png","addedLines":0,"removedLines":0,"symbols":[],"editCount":1}
          ],
          "subagents": [
            {"id":"sub-1","name":"SwiftUI 卡面重构","taskSnippet":"重写 WaveCard","status":"running","startedAt":1759260450000},
            {"id":"sub-2","name":"协议解码","taskSnippet":"补解码测试","status":"done","startedAt":1759260400000,"endedAt":1759260460000,"detail":"3 个用例通过"}
          ]
        }
        """
        let wave = try JSONDecoder().decode(WorkWave.self, from: Data(json.utf8))

        XCTAssertEqual(wave.currentStepLabel, "改 ExpandedDrawerView.swift")
        XCTAssertEqual(wave.currentStepStartedAt, 1_759_260_522_000)
        XCTAssertEqual(wave.activeAlertBanner, "连续报错 3 次：TS2339 ...")

        let timeline = try XCTUnwrap(wave.timeline)
        XCTAssertEqual(timeline.count, 3)
        XCTAssertEqual(timeline.map(\.kind), ["command", "edit", "verify"])
        XCTAssertEqual(timeline.map(\.status), ["ok", "ok", "running"])
        XCTAssertEqual(timeline[1].count, 2, "连续重复的节点靠 count 画 ×2 徽标")
        XCTAssertNil(timeline[0].count)
        XCTAssertEqual(timeline.last?.isRunning, true)
        XCTAssertFalse(timeline[0].isFailed)
        XCTAssertEqual(timeline[0].durationMs, 900)
        XCTAssertEqual(timeline[2].detail, nil)

        let changes = try XCTUnwrap(wave.codeChanges)
        XCTAssertEqual(changes.count, 2)
        XCTAssertEqual(changes.first?.id, changes.first?.path, "FileChangeSummary 的 id 就是文件路径")
        XCTAssertEqual(changes.first?.addedLines, 14)
        XCTAssertEqual(changes.first?.removedLines, 2)
        XCTAssertEqual(changes.first?.symbols, ["screenContainingMouse", "preferredScreen"])
        XCTAssertEqual(changes.first?.editCount, 3)

        let subagents = try XCTUnwrap(wave.subagents)
        XCTAssertEqual(subagents.map(\.status), ["running", "done"])
        XCTAssertTrue(subagents[0].isRunning)
        XCTAssertNil(subagents[0].endedAt)
        XCTAssertEqual(subagents[1].durationSeconds ?? -1, 60, accuracy: 0.001)
        XCTAssertEqual(subagents[1].detail, "3 个用例通过")
        XCTAssertFalse(subagents[1].isFailed)
    }

    func testTimelineStepIsTolerantToUnknownKinds() throws {
        // 未来新增 kind / status、缺 id：一律不把整帧快照打挂。
        let step = try JSONDecoder().decode(
            TurnTimelineStep.self,
            from: Data(#"{"kind":"teleport","label":"未来节点","status":"quantum"}"#.utf8)
        )
        XCTAssertEqual(step.kind, "teleport")
        XCTAssertEqual(step.status, "quantum")
        XCTAssertFalse(step.id.isEmpty)
        XCTAssertFalse(step.isRunning)
        XCTAssertFalse(step.isFailed)
        XCTAssertNil(step.detail)
        XCTAssertNil(step.count)
    }

    func testDecodesTurnProjectionWithV7Fields() throws {
        let json = """
        {
          "id": "turn-9",
          "turnIndex": 8,
          "userPrompt": "把顶部大统计卡砍掉",
          "startedAt": 1759260400000,
          "endedAt": 1759260530000,
          "isRunning": false,
          "dominantPhase": "verifying",
          "evidenceLevel": "verified_pass",
          "microSteps": [{"phase":"mutating","actionCount":3,"verifyPassCount":0,"verifyFailCount":0,"mutationCount":2,"probeCount":0}],
          "episodeIds": ["ep-9"],
          "representativeEpisodeId": "ep-9",
          "actionCount": 12,
          "mutationCount": 4,
          "verifyPassCount": 2,
          "verifyFailCount": 0,
          "probeCount": 1,
          "toolsUsed": {"edit": 4},
          "touchedFiles": ["macos/Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift"],
          "inspectedFiles": [],
          "activeAlertCount": 0,
          "contentHash": "hash-v7",
          "timeline": [{"id":"s1","ts":1759260400000,"kind":"edit","label":"改 ExpandedDrawerView.swift","status":"ok"}],
          "codeChanges": [{"path":"macos/Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift","addedLines":120,"removedLines":340,"symbols":["WaveCard"],"editCount":2}],
          "subagents": [{"id":"sa-1","name":"解码测试","taskSnippet":"补用例","status":"done","startedAt":1759260410000,"endedAt":1759260420000}],
          "currentStepStartedAt": 1759260522000,
          "currentStepLabel": "跑 swift test"
        }
        """
        let turn = try JSONDecoder().decode(TurnProjection.self, from: Data(json.utf8))

        XCTAssertEqual(turn.timeline?.count, 1)
        XCTAssertEqual(turn.timeline?.first?.kind, "edit")
        XCTAssertEqual(turn.codeChanges?.first?.addedLines, 120)
        XCTAssertEqual(turn.subagents?.first?.name, "解码测试")
        XCTAssertEqual(turn.currentStepStartedAt, 1_759_260_522_000)
        XCTAssertEqual(turn.currentStepLabel, "跑 swift test")
    }

    func testLegacyTurnProjectionWithoutV7FieldsStillDecodes() throws {
        // v0.6 及更早的 daemon：turn 里完全没有 timeline / codeChanges / subagents。
        let legacyTurn = try JSONDecoder().decode(
            TurnProjection.self,
            from: Data("""
            {"id":"turn-1","turnIndex":0,"userPrompt":"旧版一轮","startedAt":1,"isRunning":false,
             "dominantPhase":"exploring","evidenceLevel":"static_only","microSteps":[],"episodeIds":[],
             "representativeEpisodeId":"ep-1","actionCount":0,"mutationCount":0,"verifyPassCount":0,
             "verifyFailCount":0,"probeCount":0,"toolsUsed":{},"touchedFiles":[],"inspectedFiles":[],
             "activeAlertCount":0,"contentHash":"h"}
            """.utf8)
        )
        XCTAssertNil(legacyTurn.timeline)
        XCTAssertNil(legacyTurn.codeChanges)
        XCTAssertNil(legacyTurn.subagents)
        XCTAssertNil(legacyTurn.currentStepStartedAt)
        XCTAssertNil(legacyTurn.currentStepLabel)
        XCTAssertNil(legacyTurn.deliveryReceipt)
        XCTAssertNil(legacyTurn.activeGuardrail)
    }

    // MARK: - v1.1 交付质检单与高精度运行期护栏

    func testDecodesDeliveryReceiptVerdictsOnTurnAndWave() throws {
        let cases: [(verdict: String, expectedEnum: DeliveryVerdict, isPass: Bool, isUnverified: Bool, isFailing: Bool, isReadOnly: Bool)] = [
            ("verified_pass", .verifiedPass, true, false, false, false),
            ("unverified_mutation", .unverifiedMutation, false, true, false, false),
            ("failing_exit", .failingExit, false, false, true, false),
            ("read_only", .readOnly, false, false, false, true),
        ]

        for item in cases {
            let followUpJson = (item.isUnverified || item.isFailing)
                ? "\"你刚才修改了 3 个文件，请补跑测试\""
                : "null"

            let waveJson = """
            {
              "id": "wave-\(item.verdict)",
              "mode": "single_turn",
              "userPrompt": "完成 v1.1 交付",
              "summary": "改 3 文件 · Swift 测试 45/45 通过",
              "isRunning": false,
              "startedAt": 1759260400000,
              "endedAt": 1759260450000,
              "deliveryReceipt": {
                "verdict": "\(item.verdict)",
                "summary": "改 3 文件 · Swift 测试 45/45 通过",
                "mutatedSourceFiles": 3,
                "followUpPrompt": \(followUpJson)
              }
            }
            """
            let wave = try JSONDecoder().decode(WorkWave.self, from: Data(waveJson.utf8))
            let receipt = try XCTUnwrap(wave.deliveryReceipt)
            XCTAssertEqual(receipt.verdict, item.verdict)
            XCTAssertEqual(receipt.parsedVerdict, item.expectedEnum)
            XCTAssertEqual(receipt.isVerifiedPass, item.isPass)
            XCTAssertEqual(receipt.isUnverifiedMutation, item.isUnverified)
            XCTAssertEqual(receipt.isFailingExit, item.isFailing)
            XCTAssertEqual(receipt.isReadOnly, item.isReadOnly)
            XCTAssertEqual(receipt.mutatedSourceFiles, 3)
            XCTAssertEqual(receipt.summary, "改 3 文件 · Swift 测试 45/45 通过")
            if item.isUnverified || item.isFailing {
                XCTAssertEqual(receipt.followUpPrompt, "你刚才修改了 3 个文件，请补跑测试")
            } else {
                XCTAssertNil(receipt.followUpPrompt)
            }
            XCTAssertNil(wave.activeGuardrail)

            let turnJson = """
            {
              "id": "turn-\(item.verdict)",
              "turnIndex": 1,
              "userPrompt": "完成 v1.1 交付",
              "startedAt": 1759260400000,
              "endedAt": 1759260450000,
              "isRunning": false,
              "dominantPhase": "verifying",
              "evidenceLevel": "verified_pass",
              "microSteps": [],
              "episodeIds": [],
              "representativeEpisodeId": "ep-1",
              "actionCount": 5,
              "mutationCount": 3,
              "verifyPassCount": 1,
              "verifyFailCount": 0,
              "probeCount": 0,
              "toolsUsed": {"edit": 3},
              "touchedFiles": [],
              "inspectedFiles": [],
              "activeAlertCount": 0,
              "contentHash": "hash-\(item.verdict)",
              "deliveryReceipt": {
                "verdict": "\(item.verdict)",
                "summary": "改 3 文件 · Swift 测试 45/45 通过",
                "mutatedSourceFiles": 3,
                "followUpPrompt": \(followUpJson)
              }
            }
            """
            let turn = try JSONDecoder().decode(TurnProjection.self, from: Data(turnJson.utf8))
            XCTAssertEqual(turn.deliveryReceipt, receipt)
            XCTAssertNil(turn.activeGuardrail)
            XCTAssertNil(receipt.sandboxBlocked)
            XCTAssertNil(receipt.sandboxBlockedCommand)
            XCTAssertFalse(receipt.isSandboxBlocked)
        }
    }

    func testDecodesDeliveryReceiptSandboxBlockedFieldsAndDefaultsNil() throws {
        let sandboxBlockedJson = """
        {
          "verdict": "unverified_mutation",
          "summary": "改 2 文件 · 沙箱阻断测试",
          "mutatedSourceFiles": 2,
          "followUpPrompt": "请在沙箱外重跑 npx vitest run",
          "sandboxBlocked": true,
          "sandboxBlockedCommand": "npx vitest run"
        }
        """
        let blocked = try JSONDecoder().decode(DeliveryReceipt.self, from: Data(sandboxBlockedJson.utf8))
        XCTAssertEqual(blocked.sandboxBlocked, true)
        XCTAssertEqual(blocked.sandboxBlockedCommand, "npx vitest run")
        XCTAssertTrue(blocked.isUnverifiedMutation)
        XCTAssertTrue(blocked.isSandboxBlocked)
        XCTAssertFalse(blocked.isFailingExit)

        let legacyJson = """
        {
          "verdict": "unverified_mutation",
          "summary": "改 1 文件 · 未跑测试",
          "mutatedSourceFiles": 1
        }
        """
        let legacy = try JSONDecoder().decode(DeliveryReceipt.self, from: Data(legacyJson.utf8))
        XCTAssertNil(legacy.sandboxBlocked)
        XCTAssertNil(legacy.sandboxBlockedCommand)
        XCTAssertFalse(legacy.isSandboxBlocked)
    }

    func testDecodesActiveGuardrailRedAndAmberOnTurnAndWave() throws {
        let redWaveJson = """
        {
          "id": "wave-red",
          "mode": "single_turn",
          "userPrompt": "修复编译报错",
          "summary": "",
          "isRunning": true,
          "startedAt": 1759260400000,
          "activeAlertBanner": "NotchPanelController.swift 反复修改 3 次且校验仍失败",
          "activeGuardrail": {
            "code": "churn_while_failing",
            "severity": "red",
            "proactiveBanner": true,
            "reason": "NotchPanelController.swift 反复修改 3 次且校验仍失败",
            "steeringPrompt": "文件 NotchPanelController.swift 已经反复修改了 3 次，请先停下来看完整错误日志。"
          }
        }
        """
        let redWave = try JSONDecoder().decode(WorkWave.self, from: Data(redWaveJson.utf8))
        let redGuardrail = try XCTUnwrap(redWave.activeGuardrail)
        XCTAssertEqual(redGuardrail.code, "churn_while_failing")
        XCTAssertTrue(redGuardrail.isRed)
        XCTAssertFalse(redGuardrail.isAmber)
        XCTAssertTrue(redGuardrail.proactiveBanner)
        XCTAssertEqual(redGuardrail.reason, "NotchPanelController.swift 反复修改 3 次且校验仍失败")
        XCTAssertTrue(redGuardrail.steeringPrompt.contains("NotchPanelController.swift"))
        XCTAssertNil(redWave.deliveryReceipt)

        let amberTurnJson = """
        {
          "id": "turn-amber",
          "turnIndex": 2,
          "userPrompt": "连续改多个文件",
          "startedAt": 1759260400000,
          "isRunning": true,
          "dominantPhase": "mutating",
          "evidenceLevel": "unverified_mutation",
          "microSteps": [],
          "episodeIds": [],
          "representativeEpisodeId": "ep-2",
          "actionCount": 8,
          "mutationCount": 6,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "probeCount": 0,
          "toolsUsed": {"edit": 6},
          "touchedFiles": [],
          "inspectedFiles": [],
          "activeAlertCount": 0,
          "contentHash": "hash-amber",
          "activeGuardrail": {
            "code": "unverified_burst",
            "severity": "amber",
            "proactiveBanner": false,
            "reason": "已连续修改 4 个文件但尚未运行校验",
            "steeringPrompt": "请先跑一次 swift test 验证已修改的 4 个文件。"
          }
        }
        """
        let amberTurn = try JSONDecoder().decode(TurnProjection.self, from: Data(amberTurnJson.utf8))
        let amberGuardrail = try XCTUnwrap(amberTurn.activeGuardrail)
        XCTAssertEqual(amberGuardrail.code, "unverified_burst")
        XCTAssertFalse(amberGuardrail.isRed)
        XCTAssertTrue(amberGuardrail.isAmber)
        XCTAssertFalse(amberGuardrail.proactiveBanner)
        XCTAssertEqual(amberGuardrail.reason, "已连续修改 4 个文件但尚未运行校验")
        XCTAssertNil(amberTurn.deliveryReceipt)
    }

    func testDeliveryReceiptAndGuardrailTolerateUnknownFutureValues() throws {
        let verdict = try JSONDecoder().decode(DeliveryVerdict.self, from: Data(#""future_verdict""#.utf8))
        XCTAssertEqual(verdict, .unknown)

        let waveJson = """
        {
          "id": "wave-future",
          "deliveryReceipt": {
            "verdict": "future_verdict_v2",
            "summary": "未来交付状态",
            "mutatedSourceFiles": 1
          },
          "activeGuardrail": {
            "code": "future_guardrail_code",
            "severity": "orange",
            "proactiveBanner": false,
            "reason": "未来新增护栏原因",
            "steeringPrompt": "请检查"
          }
        }
        """
        let wave = try JSONDecoder().decode(WorkWave.self, from: Data(waveJson.utf8))
        XCTAssertEqual(wave.deliveryReceipt?.verdict, "future_verdict_v2")
        XCTAssertEqual(wave.deliveryReceipt?.parsedVerdict, .unknown)
        XCTAssertEqual(wave.activeGuardrail?.code, "future_guardrail_code")
        XCTAssertFalse(wave.activeGuardrail?.isRed ?? true)
        XCTAssertFalse(wave.activeGuardrail?.isAmber ?? true)
    }

    func testDecodesWorkspaceActiveAlertBanner() throws {
        let workspace = try JSONDecoder().decode(
            WorkspaceSummary.self,
            from: Data(#"{"cwd":"/Users/dev/work/agentBuild","activeAlertBanner":"等待你确认操作"}"#.utf8)
        )
        XCTAssertEqual(workspace.activeAlertBanner, "等待你确认操作")

        // 旧 JSON 缺字段：回落 nil，卡片零占位。
        let legacy = try JSONDecoder().decode(
            WorkspaceSummary.self,
            from: Data(#"{"cwd":"/tmp/legacy-project"}"#.utf8)
        )
        XCTAssertNil(legacy.activeAlertBanner)
    }

    func testV5WavesHaveNoV7Fields() throws {
        // v0.5 快照里的波次一个新字段都没发：全量向后兼容。
        guard case let .snapshot(_, workspaces, _, _, _, _, _, _, _, _, _, _, _, _, _) = try decode(Fixtures.v5Snapshot) else {
            return XCTFail("expected .snapshot")
        }
        let all = try XCTUnwrap(workspaces)
        XCTAssertTrue(all.allSatisfy { $0.activeAlertBanner == nil })
        let waves = all.flatMap(\.waves)
        XCTAssertFalse(waves.isEmpty)
        XCTAssertTrue(waves.allSatisfy { $0.timeline == nil })
        XCTAssertTrue(waves.allSatisfy { $0.codeChanges == nil })
        XCTAssertTrue(waves.allSatisfy { $0.subagents == nil })
        XCTAssertTrue(waves.allSatisfy { $0.currentStepStartedAt == nil })
        XCTAssertTrue(waves.allSatisfy { $0.currentStepLabel == nil })
        XCTAssertTrue(waves.allSatisfy { $0.activeAlertBanner == nil })
        XCTAssertTrue(waves.allSatisfy { $0.deliveryReceipt == nil })
        XCTAssertTrue(waves.allSatisfy { $0.activeGuardrail == nil })
        XCTAssertTrue(waves.allSatisfy { $0.fileConflicts == nil })
        XCTAssertTrue(waves.allSatisfy { $0.handoffSummary == nil })
        XCTAssertTrue(all.allSatisfy { $0.fileConflicts == nil })
        XCTAssertTrue(all.allSatisfy { $0.activeConflictPrompt == nil })
    }

    // MARK: - v1.2 并发文件撞车雷达与 0-Token 交接摘要

    func testDecodesV12FileConflictsHandoffSummaryAndConflictGuardrail() throws {
        let detail = try JSONDecoder().decode(
            FileConflictDetail.self,
            from: Data("""
            {
              "filePath": "macos/Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift",
              "fileName": "ExpandedDrawerView.swift",
              "sessionIds": ["sess-a", "sess-b"],
              "agentLabels": ["前端组件拆分", "状态栏修复"]
            }
            """.utf8)
        )
        XCTAssertEqual(detail.filePath, "macos/Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift")
        XCTAssertEqual(detail.fileName, "ExpandedDrawerView.swift")
        XCTAssertEqual(detail.sessionIds, ["sess-a", "sess-b"])
        XCTAssertEqual(detail.agentLabels, ["前端组件拆分", "状态栏修复"])

        // 缺 fileName 时从 filePath 自动回落末段文件名，缺数组字段回落空数组。
        let minimalDetail = try JSONDecoder().decode(
            FileConflictDetail.self,
            from: Data(#"{"filePath":"src/app/live-daemon.ts"}"#.utf8)
        )
        XCTAssertEqual(minimalDetail.fileName, "live-daemon.ts")
        XCTAssertTrue(minimalDetail.sessionIds.isEmpty)
        XCTAssertTrue(minimalDetail.agentLabels.isEmpty)

        let workspaceJson = """
        {
          "id": "agentBuild",
          "projectName": "agentBuild",
          "cwd": "/Users/dev/work/agentBuild",
          "isBusy": true,
          "activeWorkerCount": 2,
          "fileConflicts": [
            {
              "filePath": "macos/Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift",
              "fileName": "ExpandedDrawerView.swift",
              "sessionIds": ["sess-a", "sess-b"],
              "agentLabels": ["前端组件拆分", "状态栏修复"]
            }
          ],
          "activeConflictPrompt": "请暂停对 ExpandedDrawerView.swift 的并行写入，先由「前端组件拆分」完成结构调整后再合入。",
          "waves": [
            {
              "id": "wave-conflict",
              "mode": "parallel_wave",
              "userPrompt": "并行改造灵动岛抽屉",
              "summary": "",
              "isRunning": true,
              "startedAt": 1759260500000,
              "fileConflicts": [
                {
                  "filePath": "macos/Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift",
                  "fileName": "ExpandedDrawerView.swift",
                  "sessionIds": ["sess-a", "sess-b"],
                  "agentLabels": ["前端组件拆分", "状态栏修复"]
                }
              ],
              "activeGuardrail": {
                "code": "file_conflict",
                "severity": "red",
                "proactiveBanner": true,
                "reason": "2 个子任务正在同时修改 ExpandedDrawerView.swift",
                "steeringPrompt": "请让两个子任务错开修改 ExpandedDrawerView.swift。"
              }
            },
            {
              "id": "wave-finished-handoff",
              "mode": "single_turn",
              "userPrompt": "完成 v1.2 协议对接",
              "summary": "已补齐协议字段并验证通过",
              "isRunning": false,
              "startedAt": 1759260400000,
              "endedAt": 1759260460000,
              "handoffSummary": "## 改动摘要\\n- 新增 FileConflictDetail 解码\\n- 实测 swift test 全量通过",
              "deliveryReceipt": {
                "verdict": "verified_pass",
                "summary": "改 2 文件 · Swift 测试全部通过",
                "mutatedSourceFiles": 2
              }
            }
          ]
        }
        """

        let workspace = try JSONDecoder().decode(WorkspaceSummary.self, from: Data(workspaceJson.utf8))
        XCTAssertEqual(workspace.fileConflicts?.count, 1)
        XCTAssertEqual(workspace.fileConflicts?.first, detail)
        XCTAssertEqual(
            workspace.activeConflictPrompt,
            "请暂停对 ExpandedDrawerView.swift 的并行写入，先由「前端组件拆分」完成结构调整后再合入。"
        )

        let runningWave = try XCTUnwrap(workspace.waves.first)
        XCTAssertEqual(runningWave.fileConflicts, [detail])
        XCTAssertNil(runningWave.handoffSummary)
        let conflictGuardrail = try XCTUnwrap(runningWave.activeGuardrail)
        XCTAssertEqual(conflictGuardrail.code, "file_conflict")
        XCTAssertTrue(conflictGuardrail.isRed)
        XCTAssertTrue(conflictGuardrail.isFileConflict)
        XCTAssertTrue(conflictGuardrail.proactiveBanner)

        let finishedWave = try XCTUnwrap(workspace.waves.last)
        XCTAssertNil(finishedWave.fileConflicts)
        XCTAssertEqual(
            finishedWave.handoffSummary,
            "## 改动摘要\n- 新增 FileConflictDetail 解码\n- 实测 swift test 全量通过"
        )
        XCTAssertEqual(finishedWave.deliveryReceipt?.isVerifiedPass, true)
    }

    func testV12NewFieldsDefaultToNilWhenOmitted() throws {
        let workspace = try JSONDecoder().decode(
            WorkspaceSummary.self,
            from: Data(#"{"cwd":"/Users/dev/work/agentBuild","isBusy":false,"waves":[{"id":"w-legacy"}]}"#.utf8)
        )
        XCTAssertNil(workspace.fileConflicts)
        XCTAssertNil(workspace.activeConflictPrompt)
        let wave = try XCTUnwrap(workspace.waves.first)
        XCTAssertNil(wave.fileConflicts)
        XCTAssertNil(wave.handoffSummary)
    }

    @MainActor
    func testCollapsedAlertBannerFrameGrowsDownward() {
        let metrics = NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1728, height: 1117),
            hasNotch: true,
            notchWidth: 200,
            notchHeight: 32,
            collapsedSize: CGSize(width: 308, height: 32),
            expandedSize: NotchGeometry.expandedSize
        )

        let plain = NotchGeometry.panelFrame(for: metrics, expanded: false)
        let withBanner = NotchGeometry.panelFrame(for: metrics, expanded: false, alertBannerVisible: true)

        XCTAssertEqual(withBanner.height, plain.height + NotchGeometry.alertBannerHeight)
        XCTAssertEqual(withBanner.width, max(plain.width, NotchGeometry.alertBannerMinWidth))
        XCTAssertEqual(withBanner.midX, metrics.screenFrame.midX, "告警胶囊必须水平居中，绝不突兀")
        XCTAssertEqual(withBanner.maxY, metrics.screenFrame.maxY, "顶边永远贴死屏幕顶部")
        XCTAssertEqual(withBanner.minY, plain.minY - NotchGeometry.alertBannerHeight, "只在刘海下方向下长高")

        // 已经很宽的项目条不会被缩窄。
        let wide = NotchMetrics(
            screenFrame: metrics.screenFrame,
            hasNotch: true,
            notchWidth: 200,
            notchHeight: 32,
            collapsedSize: CGSize(width: 400, height: 32),
            expandedSize: NotchGeometry.expandedSize
        )
        XCTAssertEqual(
            NotchGeometry.panelFrame(for: wide, expanded: false, alertBannerVisible: true).width,
            400
        )

        // 展开态忽略告警胶囊参数（抽屉里自带告警条）。
        XCTAssertEqual(
            NotchGeometry.panelFrame(for: metrics, expanded: true, expandedHeight: 320),
            NotchGeometry.panelFrame(
                for: metrics,
                expanded: true,
                expandedHeight: 320,
                alertBannerVisible: true
            )
        )
    }

    @MainActor
    func testNotchGeometryShadowMarginIsLightweight() {
        // 展开态阴影呼吸区收到 18pt：干净克制的贴身影，不再留巨大厚黑边。
        XCTAssertEqual(NotchGeometry.shadowMargin, 18)
        XCTAssertEqual(NotchGeometry.collapsedEarWidth, 88)
        XCTAssertEqual(NotchGeometry.minimumCollapsedWidth, 68)
        XCTAssertEqual(NotchGeometry.completionPeekShelfHeight, 48)
        XCTAssertEqual(NotchGeometry.completionPeekMinWidth, 388)
    }

    @MainActor
    func testCollapsedHitRectExtendsTopBezelAndBannerDownward() {
        let metrics = NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1728, height: 1117),
            hasNotch: true,
            notchWidth: 200,
            notchHeight: 32,
            collapsedSize: CGSize(width: 308, height: 32),
            expandedSize: NotchGeometry.expandedSize
        )

        let plainFrame = NotchGeometry.panelFrame(for: metrics, expanded: false)
        let hitRect = NotchGeometry.collapsedHitRect(for: metrics)

        XCTAssertEqual(hitRect.minX, plainFrame.minX)
        XCTAssertEqual(hitRect.width, plainFrame.width)
        XCTAssertEqual(hitRect.minY, plainFrame.minY)
        XCTAssertEqual(hitRect.maxY, plainFrame.maxY + 4)
        XCTAssertTrue(hitRect.contains(CGPoint(x: metrics.screenFrame.midX, y: metrics.screenFrame.maxY + 2)))
        XCTAssertFalse(hitRect.contains(CGPoint(x: plainFrame.minX - 1, y: metrics.screenFrame.midY)))
        XCTAssertFalse(hitRect.contains(CGPoint(x: plainFrame.minX - 1, y: plainFrame.midY)))
        XCTAssertFalse(hitRect.contains(CGPoint(x: plainFrame.maxX + 1, y: plainFrame.midY)))

        let bannerFrame = NotchGeometry.panelFrame(for: metrics, expanded: false, alertBannerVisible: true)
        let bannerHitRect = NotchGeometry.collapsedHitRect(for: metrics, alertBannerVisible: true)

        XCTAssertEqual(bannerHitRect.minX, bannerFrame.minX)
        XCTAssertEqual(bannerHitRect.width, bannerFrame.width)
        XCTAssertEqual(bannerHitRect.minY, bannerFrame.minY)
        XCTAssertEqual(bannerHitRect.maxY, bannerFrame.maxY + 4)
        XCTAssertTrue(bannerHitRect.contains(CGPoint(x: metrics.screenFrame.midX, y: bannerFrame.minY + 4)))
    }

    @MainActor
    func testExpandedHoverRectUsesClampedVisibleHeightAndCushion() {
        let metrics = NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1728, height: 1117),
            hasNotch: true,
            notchWidth: 200,
            notchHeight: 32,
            collapsedSize: CGSize(width: 308, height: 32),
            expandedSize: NotchGeometry.expandedSize
        )

        let compactHeight: CGFloat = 220
        let cushion: CGFloat = 12
        let compactHover = NotchGeometry.expandedHoverRect(
            for: metrics,
            expandedHeight: compactHeight,
            cushion: cushion
        )

        let expectedMinX = metrics.screenFrame.midX - metrics.expandedSize.width / 2 - cushion
        let expectedMaxX = metrics.screenFrame.midX + metrics.expandedSize.width / 2 + cushion
        let expectedMinY = metrics.screenFrame.maxY - compactHeight - cushion
        let expectedMaxY = metrics.screenFrame.maxY + 4

        XCTAssertEqual(compactHover.minX, expectedMinX)
        XCTAssertEqual(compactHover.maxX, expectedMaxX)
        XCTAssertEqual(compactHover.minY, expectedMinY)
        XCTAssertEqual(compactHover.maxY, expectedMaxY)

        // Points within cushion and top bezel are inside; points below compact visible drawer + cushion are outside.
        XCTAssertTrue(compactHover.contains(CGPoint(x: expectedMinX + 1, y: expectedMinY + 1)))
        XCTAssertTrue(compactHover.contains(CGPoint(x: metrics.screenFrame.midX, y: metrics.screenFrame.maxY + 2)))
        XCTAssertFalse(compactHover.contains(CGPoint(x: metrics.screenFrame.midX, y: expectedMinY - 1)))
        XCTAssertFalse(compactHover.contains(CGPoint(x: metrics.screenFrame.midX, y: metrics.screenFrame.maxY - 400)))

        // Clamps below minExpandedHeight and above maxExpandedHeight.
        let underflowHover = NotchGeometry.expandedHoverRect(for: metrics, expandedHeight: 80)
        XCTAssertEqual(underflowHover.minY, metrics.screenFrame.maxY - NotchGeometry.minExpandedHeight - 12)

        let overflowHover = NotchGeometry.expandedHoverRect(for: metrics, expandedHeight: 900)
        XCTAssertEqual(overflowHover.minY, metrics.screenFrame.maxY - NotchGeometry.maxExpandedHeight - 12)
    }

    // MARK: - 任务卡展示规则

    /// v0.8 视觉回归：纯符号改名 / 空改动会下发 0/0 增删行，
    /// 卡片里必须整段不渲染（不再出现 `+0 -0` 这种假零）。
    func testLineDeltaTextHidesZeroAndNegativeDeltas() {
        XCTAssertNil(LineDeltaText.added(0))
        XCTAssertNil(LineDeltaText.removed(0))
        XCTAssertNil(LineDeltaText.added(-4), "负数脏数据同样不该渲染成 +-4")
        XCTAssertNil(LineDeltaText.removed(-4))
        XCTAssertEqual(LineDeltaText.added(3), "+3")
        XCTAssertEqual(LineDeltaText.removed(2), "-2")
    }

    // MARK: - v0.9 交互确认 / 单选多选问答

    func testDecodesPermissionInteractionPrompt() throws {
        let message = try decode(Fixtures.permissionPrompt)

        guard case let .interactionPrompt(request, ts) = message else {
            return XCTFail("expected .interactionPrompt, got \(message)")
        }

        XCTAssertEqual(ts, 1_759_260_400_000)
        XCTAssertEqual(request.requestId, "req-perm-1")
        XCTAssertEqual(request.id, "req-perm-1", "Identifiable 必须直接用 requestId")
        XCTAssertEqual(request.kind, .permission)
        XCTAssertEqual(request.agentType, "pi")
        XCTAssertEqual(request.sessionId, "pi-1759260000000-abc123")
        XCTAssertEqual(request.cwd, "/Users/dev/work/agentBuild")
        XCTAssertEqual(request.displayProjectName, "agentBuild")
        XCTAssertEqual(request.toolName, "bash")
        XCTAssertEqual(request.command, "rm -rf dist && npm run build")
        XCTAssertEqual(request.reason, "构建产物需要重新生成")
        XCTAssertNil(request.questions, "权限确认不该带问答题")

        // createdAt / expiresAt 都是毫秒时间戳。
        XCTAssertEqual(request.createdTimestampMs, 1_759_260_395_000)
        XCTAssertEqual(request.expiresTimestampMs, 1_759_260_485_000)
        XCTAssertFalse(request.isExpired(now: Date(timeIntervalSince1970: 1_759_260_400)))
        XCTAssertEqual(
            request.remainingSeconds(now: Date(timeIntervalSince1970: 1_759_260_400)),
            85,
            "90s 的 TTL 过了 5s，卡片必须显示「剩 85s」"
        )
        XCTAssertTrue(request.isExpired(now: Date(timeIntervalSince1970: 1_759_260_500)))
    }

    func testDecodesQuestionInteractionPromptSingleAndMulti() throws {
        let message = try decode(Fixtures.questionPrompt)

        guard case let .interactionPrompt(request, _) = message else {
            return XCTFail("expected .interactionPrompt, got \(message)")
        }

        XCTAssertEqual(request.requestId, "req-q-7")
        XCTAssertEqual(request.kind, .question)
        XCTAssertEqual(request.projectName, "tbms-orderdetail-boost")
        XCTAssertEqual(request.agentType, "antigravity")
        XCTAssertNil(request.command)

        let questions = try XCTUnwrap(request.questions)
        XCTAssertEqual(questions.count, 2)

        // 第 1 题：单选，选项里带 `(Recommended)` 前缀原样保留（剥壳在视图层做）。
        let single = questions[0]
        XCTAssertEqual(single.question, "用哪种方案改这个接口？")
        XCTAssertFalse(single.isMultiSelect)
        XCTAssertEqual(single.options.count, 3)
        XCTAssertEqual(single.options[1], "(Recommended) 复用现有 batch 接口")

        // 第 2 题：多选。
        let multi = questions[1]
        XCTAssertTrue(multi.isMultiSelect)
        XCTAssertEqual(multi.options, ["改单测", "补日志", "跑一次回归"])
    }

    func testDecodesInteractionResolvedFrame() throws {
        let message = try decode(Fixtures.interactionResolved)

        guard case let .interactionResolved(requestId, action, ts) = message else {
            return XCTFail("expected .interactionResolved, got \(message)")
        }
        XCTAssertEqual(requestId, "req-perm-1")
        XCTAssertEqual(action, .fallbackNative)
        XCTAssertEqual(ts, 1_759_260_490_000)
    }

    /// v0.9 兼容帧：daemon 也可能直接回执 `interaction_result`，绝不能因此把这一帧丢掉。
    func testInteractionResultFrameIsToleratedAsResolved() throws {
        let message = try decode(Fixtures.interactionResult)

        guard case let .interactionResolved(requestId, action, ts) = message else {
            return XCTFail("expected .interactionResolved, got \(message)")
        }
        XCTAssertEqual(requestId, "req-q-7")
        XCTAssertEqual(action, .answer)
        XCTAssertEqual(ts, 1_759_260_495_000)

        // 连 response 都没有的脏帧也不能抛错（宁可丢弃这一条，不可打挂长连接）。
        guard case let .interactionResolved(emptyId, fallbackAction, _) =
            try decode(#"{"type":"interaction_result","ts":1}"#) else {
            return XCTFail("expected .interactionResolved fallback")
        }
        XCTAssertEqual(emptyId, "")
        XCTAssertEqual(fallbackAction, .fallbackNative)
    }

    func testDecodesSnapshotWithPendingInteractions() throws {
        let message = try decode(Fixtures.snapshotWithPendingInteractions)

        guard case let .snapshot(sessions, workspaces, _, pending, _, _, _, _, _, _, _, _, _, _, ts) = message else {
            return XCTFail("expected .snapshot, got \(message)")
        }

        XCTAssertEqual(ts, 1_759_260_405_000)
        XCTAssertTrue(sessions.isEmpty)
        XCTAssertNil(workspaces)

        let queued = try XCTUnwrap(pending)
        XCTAssertEqual(queued.count, 2)
        XCTAssertEqual(queued.map(\.requestId), ["req-perm-1", "req-q-7"])
        XCTAssertEqual(queued.map(\.kind), [.permission, .question])
    }

    /// 未知枚举 rawValue（未来 daemon 新增动作 / 新请求类型）一律宽容兜底，绝不抛错。
    func testInteractionEnumsFallBackTolerantly() throws {
        let action = try JSONDecoder().decode(InteractionAction.self, from: Data(#""brand_new_action""#.utf8))
        XCTAssertEqual(action, .fallbackNative, "不认识的动作必须当成「交回原窗口」，绝不误放行")

        let kind = try JSONDecoder().decode(InteractionKind.self, from: Data(#""brand_new_kind""#.utf8))
        XCTAssertEqual(kind, .question)

        let response = try JSONDecoder().decode(
            InteractionResponse.self,
            from: Data(#"{"requestId":"r1","action":"wild"}"#.utf8)
        )
        XCTAssertEqual(response.requestId, "r1")
        XCTAssertEqual(response.action, .fallbackNative)
    }

    /// 没有 expiresAt 的请求永不过期（旧版 hook 不发 TTL 时卡片不该自己消失）。
    func testInteractionWithoutExpiryNeverExpires() throws {
        let request = try JSONDecoder().decode(
            InteractionRequest.self,
            from: Data(#"{"requestId":"r1","kind":"question"}"#.utf8)
        )
        XCTAssertEqual(request.expiresTimestampMs, 0)
        XCTAssertNil(request.remainingSeconds())
        XCTAssertFalse(request.isExpired(now: Date(timeIntervalSince1970: 4_000_000_000)))
        XCTAssertEqual(request.displayProjectName, "未命名项目", "projectName / cwd 全缺时回落人话")
    }

    // MARK: - v0.9 交互回执编码（allow / deny / answer / fallback_native）

    func testEncodesInteractionResponseAllowAndDeny() throws {
        let allow = try jsonObject(.interactionResponse(
            InteractionResponse(requestId: "req-perm-1", action: .allow)
        ))
        XCTAssertEqual(allow["type"] as? String, "interaction_response")
        let allowBody = try XCTUnwrap(allow["response"] as? [String: Any])
        XCTAssertEqual(allowBody["requestId"] as? String, "req-perm-1")
        XCTAssertEqual(allowBody["action"] as? String, "allow")
        XCTAssertNil(allowBody["reason"], "缺省 reason 不能被序列化成 null")
        XCTAssertNil(allowBody["answers"])

        let deny = try jsonObject(.interactionResponse(
            InteractionResponse(requestId: "req-perm-1", action: .deny, reason: "不要删 dist")
        ))
        let denyBody = try XCTUnwrap(deny["response"] as? [String: Any])
        XCTAssertEqual(denyBody["action"] as? String, "deny")
        XCTAssertEqual(denyBody["reason"] as? String, "不要删 dist")
    }

    func testEncodesInteractionResponseAnswers() throws {
        let object = try jsonObject(.interactionResponse(
            InteractionResponse(
                requestId: "req-q-7",
                action: .answer,
                answers: [
                    InteractionAnswer(
                        questionIndex: 0,
                        selectedOptions: ["(Recommended) 复用现有 batch 接口"],
                        customText: "别动老客户端的字段顺序"
                    ),
                    InteractionAnswer(questionIndex: 1, selectedOptions: ["补日志", "跑一次回归"], skipped: nil),
                    InteractionAnswer(questionIndex: 2, selectedOptions: [], skipped: true),
                ]
            )
        ))

        XCTAssertEqual(object["type"] as? String, "interaction_response")
        let body = try XCTUnwrap(object["response"] as? [String: Any])
        XCTAssertEqual(body["action"] as? String, "answer")

        let answers = try XCTUnwrap(body["answers"] as? [[String: Any]])
        XCTAssertEqual(answers.count, 3)
        XCTAssertEqual(answers[0]["questionIndex"] as? Int, 0)
        XCTAssertEqual(
            answers[0]["selectedOptions"] as? [String],
            ["(Recommended) 复用现有 batch 接口"]
        )
        XCTAssertEqual(answers[0]["customText"] as? String, "别动老客户端的字段顺序")
        XCTAssertNil(answers[1]["skipped"], "skipped 为 nil 时不能写进 JSON")
        XCTAssertEqual(answers[2]["skipped"] as? Bool, true)
    }

    /// 编码出的 `fallback_native` 必须与 TS 后端一字不差（下划线命名）。
    func testEncodesFallbackNativeInteractionResponse() throws {
        let object = try jsonObject(.interactionResponse(
            InteractionResponse(requestId: "req-q-7", action: .fallbackNative)
        ))
        let body = try XCTUnwrap(object["response"] as? [String: Any])
        XCTAssertEqual(body["action"] as? String, "fallback_native")
    }

    /// 回执往返：编码 → 用模型自己再解一遍，字段不丢。
    func testInteractionResponseRoundTrip() throws {
        let original = InteractionResponse(
            requestId: "req-q-7",
            action: .answer,
            reason: "已按推荐项回答",
            answers: [
                InteractionAnswer(
                    questionIndex: 0,
                    selectedOptions: ["方案 A"],
                    customText: "顺手补个注释",
                    skipped: false
                )
            ]
        )
        let data = try JSONEncoder().encode(original)
        let decoded = try JSONDecoder().decode(InteractionResponse.self, from: data)
        XCTAssertEqual(decoded, original)
    }

    // MARK: - Malformed input

    func testUnknownMessageTypeFailsToDecode() {
        XCTAssertThrowsError(try decode(#"{"type":"telemetry","ts":1}"#))
    }

    func testMissingRequiredFieldFailsToDecode() {
        XCTAssertThrowsError(try decode(#"{"type":"session_removed","ts":1}"#))
    }

    // MARK: - Client → daemon encoding

    func testEncodesClientMessages() throws {
        XCTAssertEqual(try jsonObject(.subscribe) as NSDictionary, NSDictionary(dictionary: ["type": "subscribe"]))
        XCTAssertEqual(try jsonObject(.getSnapshot) as NSDictionary, NSDictionary(dictionary: ["type": "get_snapshot"]))
        XCTAssertEqual(
            try jsonObject(.ping(ts: 1_759_260_170_000)) as NSDictionary,
            NSDictionary(dictionary: ["type": "ping", "ts": 1_759_260_170_000])
        )
    }

    func testEncodesRequestDiagnoseWithAndWithoutEpisode() throws {
        let withoutEpisode = try jsonObject(.requestDiagnose(sessionId: "pi-1", episodeId: nil, turnId: nil))
        XCTAssertEqual(withoutEpisode["type"] as? String, "request_diagnose")
        XCTAssertEqual(withoutEpisode["sessionId"] as? String, "pi-1")
        XCTAssertNil(withoutEpisode["episodeId"], "omitted episodeId must not be serialized as null")
        XCTAssertNil(withoutEpisode["turnId"], "omitted turnId must not be serialized as null")

        let withEpisode = try jsonObject(.requestDiagnose(sessionId: "pi-1", episodeId: "ep-1", turnId: nil))
        XCTAssertEqual(withEpisode["type"] as? String, "request_diagnose")
        XCTAssertEqual(withEpisode["sessionId"] as? String, "pi-1")
        XCTAssertEqual(withEpisode["episodeId"] as? String, "ep-1")
        XCTAssertNil(withEpisode["turnId"])
    }

    func testEncodesRequestDiagnoseWithTurnId() throws {
        let turnOnly = try jsonObject(.requestDiagnose(sessionId: "pi-1", episodeId: nil, turnId: "turn-7"))
        XCTAssertEqual(turnOnly["type"] as? String, "request_diagnose")
        XCTAssertEqual(turnOnly["sessionId"] as? String, "pi-1")
        XCTAssertEqual(turnOnly["turnId"] as? String, "turn-7")
        XCTAssertNil(turnOnly["episodeId"])

        let both = try jsonObject(.requestDiagnose(sessionId: "pi-1", episodeId: "ep-1", turnId: "turn-7"))
        XCTAssertEqual(both["episodeId"] as? String, "ep-1")
        XCTAssertEqual(both["turnId"] as? String, "turn-7")
    }

    // MARK: - v1.0 长任务进度广播（liveProgressNote）与清单进度（planSteps）

    func testDecodesTurnProjectionWithLongTaskProgressFields() throws {
        let json = """
        {
          "id": "turn-10",
          "turnIndex": 9,
          "userPrompt": "完成长任务全量重构与验证",
          "startedAt": 1759260400000,
          "isRunning": true,
          "dominantPhase": "verifying",
          "evidenceLevel": "runtime_probed",
          "microSteps": [],
          "episodeIds": ["ep-10"],
          "representativeEpisodeId": "ep-10",
          "actionCount": 18,
          "mutationCount": 6,
          "verifyPassCount": 2,
          "verifyFailCount": 1,
          "probeCount": 3,
          "toolsUsed": {"edit": 6, "bash": 4},
          "touchedFiles": ["macos/Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift"],
          "inspectedFiles": [],
          "activeAlertCount": 0,
          "contentHash": "hash-v10",
          "liveProgressNote": "正在跑 Swift 6 严格并发构建并核对边界状态",
          "planSteps": [
            {"title": "扩展协议解码模型", "status": "done"},
            {"title": "更新灵动岛长任务卡片", "status": "in_progress"},
            {"title": "补充单元测试", "status": "pending"},
            {"title": "旧版兼容回落", "status": "skipped"},
            {"title": "全量构建检查", "status": "failed"}
          ]
        }
        """
        let turn = try JSONDecoder().decode(TurnProjection.self, from: Data(json.utf8))

        XCTAssertEqual(turn.liveProgressNote, "正在跑 Swift 6 严格并发构建并核对边界状态")
        let steps = try XCTUnwrap(turn.planSteps)
        XCTAssertEqual(steps.count, 5)
        XCTAssertEqual(steps.map(\.title), [
            "扩展协议解码模型",
            "更新灵动岛长任务卡片",
            "补充单元测试",
            "旧版兼容回落",
            "全量构建检查",
        ])
        XCTAssertTrue(steps[0].isDone)
        XCTAssertFalse(steps[0].isInProgress)
        XCTAssertTrue(steps[1].isInProgress)
        XCTAssertFalse(steps[1].isDone)
        XCTAssertEqual(steps[2].status, "pending")
        XCTAssertFalse(steps[2].isDone)
        XCTAssertFalse(steps[2].isInProgress)
        XCTAssertFalse(steps[2].isFailed)
        XCTAssertFalse(steps[2].isSkipped)
        XCTAssertTrue(steps[3].isSkipped)
        XCTAssertTrue(steps[4].isFailed)
    }

    func testDecodesWorkWaveWithLongTaskProgressFields() throws {
        let json = """
        {
          "id": "wave-v10",
          "mode": "single_turn",
          "userPrompt": "优化灵动岛切 Tab 稳定性",
          "isRunning": true,
          "startedAt": 1759260400000,
          "currentStepStartedAt": 1759264480000,
          "currentStepLabel": "执行 swift test",
          "liveProgressNote": "已定位到面板缩窗时机早于 SwiftUI 动画，正在验证延迟裁剪方案",
          "planSteps": [
            {"title": "定位面板缩窗抖动根因", "status": "done"},
            {"title": "调整 NotchPanelController 缩窗时序", "status": "in_progress"},
            {"title": "跑通全部测试", "status": "pending"},
            {"title": "清理临时调试代码", "status": "skipped"},
            {"title": "验证签名", "status": "failed"}
          ]
        }
        """
        let wave = try JSONDecoder().decode(WorkWave.self, from: Data(json.utf8))

        XCTAssertEqual(
            wave.liveProgressNote,
            "已定位到面板缩窗时机早于 SwiftUI 动画，正在验证延迟裁剪方案"
        )
        let steps = try XCTUnwrap(wave.planSteps)
        XCTAssertEqual(steps.count, 5)
        XCTAssertTrue(steps[0].isDone)
        XCTAssertTrue(steps[1].isInProgress)
        XCTAssertEqual(steps[2].status, "pending")
        XCTAssertTrue(steps[3].isSkipped)
        XCTAssertTrue(steps[4].isFailed)
    }

    func testLegacyTurnProjectionAndWorkWaveWithoutLongTaskFieldsDecodeAsNil() throws {
        let legacyTurn = try JSONDecoder().decode(
            TurnProjection.self,
            from: Data("""
            {"id":"turn-legacy","turnIndex":0,"userPrompt":"旧版轮次","startedAt":1,"isRunning":false,
             "dominantPhase":"exploring","evidenceLevel":"static_only","microSteps":[],"episodeIds":[],
             "representativeEpisodeId":"ep-1","actionCount":0,"mutationCount":0,"verifyPassCount":0,
             "verifyFailCount":0,"probeCount":0,"toolsUsed":{},"touchedFiles":[],"inspectedFiles":[],
             "activeAlertCount":0,"contentHash":"h"}
            """.utf8)
        )
        XCTAssertNil(legacyTurn.liveProgressNote)
        XCTAssertNil(legacyTurn.planSteps)

        let legacyWave = try JSONDecoder().decode(
            WorkWave.self,
            from: Data(#"{"id":"wave-legacy","mode":"single_turn","userPrompt":"旧版波次"}"#.utf8)
        )
        XCTAssertNil(legacyWave.liveProgressNote)
        XCTAssertNil(legacyWave.planSteps)

        guard case let .snapshot(_, workspaces, _, _, _, _, _, _, _, _, _, _, _, _, _) = try decode(Fixtures.v5Snapshot) else {
            return XCTFail("expected .snapshot")
        }
        let waves = workspaces?.flatMap(\.waves) ?? []
        XCTAssertFalse(waves.isEmpty)
        XCTAssertTrue(waves.allSatisfy { $0.liveProgressNote == nil })
        XCTAssertTrue(waves.allSatisfy { $0.planSteps == nil })
    }

    // MARK: - SSOT NotchPillState

    func testDecodesSnapshotWithNotchPillState() throws {
        let json = """
        {
          "type": "snapshot",
          "sessions": [],
          "workspaces": [],
          "notch": {
            "isBouncing": true,
            "dotTone": "active",
            "brandAgentType": "antigravity",
            "activeTaskCount": 3,
            "focusWorkspaceId": "/Users/dev/agentBuild",
            "workspaceCount": 2
          },
          "ts": 1759260500000
        }
        """

        let message = try decode(json)
        guard case let .snapshot(_, workspaces, _, _, notch, _, _, _, _, _, _, _, _, _, ts) = message else {
            return XCTFail("expected .snapshot, got \(message)")
        }
        XCTAssertEqual(ts, 1_759_260_500_000)
        XCTAssertEqual(workspaces?.count, 0)

        let pill = try XCTUnwrap(notch)
        XCTAssertTrue(pill.isBouncing)
        XCTAssertEqual(pill.dotTone, .active)
        XCTAssertEqual(pill.brandAgentType, "antigravity")
        XCTAssertEqual(pill.activeTaskCount, 3)
        XCTAssertEqual(pill.focusWorkspaceId, "/Users/dev/agentBuild")
        XCTAssertEqual(pill.workspaceCount, 2)
    }

    func testDecodesUnknownNotchDotToneTolerantly() throws {
        let json = """
        {
          "type": "snapshot",
          "sessions": [],
          "notch": {
            "isBouncing": false,
            "dotTone": "future_tone_v99",
            "brandAgentType": "pi",
            "activeTaskCount": 0,
            "workspaceCount": 1
          },
          "ts": 1759260501000
        }
        """

        let message = try decode(json)
        guard case let .snapshot(_, _, _, _, notch, _, _, _, _, _, _, _, _, _, _) = message else {
            return XCTFail("expected .snapshot, got \(message)")
        }
        let pill = try XCTUnwrap(notch)
        XCTAssertFalse(pill.isBouncing)
        XCTAssertEqual(pill.dotTone, .unknown)
        XCTAssertEqual(pill.brandAgentType, "pi")
        XCTAssertEqual(pill.activeTaskCount, 0)
        XCTAssertNil(pill.focusWorkspaceId)
        XCTAssertEqual(pill.workspaceCount, 1)
    }

    // MARK: - v1.3 Git 核验与跨栈交付质检

    func testDecodesFileChangeSummaryWithAndWithoutFromGit() throws {
        let fromGitChange = try JSONDecoder().decode(
            FileChangeSummary.self,
            from: Data(#"{"path":"macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift","addedLines":18,"removedLines":3,"symbols":[],"editCount":1,"fromGit":true}"#.utf8)
        )
        XCTAssertEqual(fromGitChange.path, "macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift")
        XCTAssertEqual(fromGitChange.addedLines, 18)
        XCTAssertEqual(fromGitChange.removedLines, 3)
        XCTAssertEqual(fromGitChange.fromGit, true)

        let legacyChange = try JSONDecoder().decode(
            FileChangeSummary.self,
            from: Data(#"{"path":"src/domain/types.ts","addedLines":10,"removedLines":2,"symbols":["DeliveryReceipt"],"editCount":1}"#.utf8)
        )
        XCTAssertNil(legacyChange.fromGit)
    }

    func testDecodesDeliveryReceiptWithUncoveredStacksAndGitReconciled() throws {
        let receipt = try JSONDecoder().decode(
            DeliveryReceipt.self,
            from: Data("""
            {
              "verdict": "unverified_mutation",
              "summary": "改 2 文件 · 改动含 Swift，但未跑 Swift/Xcode 校验",
              "mutatedSourceFiles": 2,
              "followUpPrompt": "请运行 swift test --package-path macos 校验本次 Swift 改动。",
              "uncoveredStacks": ["swift"],
              "gitReconciled": true
            }
            """.utf8)
        )
        XCTAssertTrue(receipt.isUnverifiedMutation)
        XCTAssertTrue(receipt.hasUncoveredStacks)
        XCTAssertEqual(receipt.uncoveredStacks, ["swift"])
        XCTAssertEqual(receipt.gitReconciled, true)

        let legacyReceipt = try JSONDecoder().decode(
            DeliveryReceipt.self,
            from: Data(#"{"verdict":"verified_pass","summary":"改 1 文件 · 测试通过","mutatedSourceFiles":1}"#.utf8)
        )
        XCTAssertFalse(legacyReceipt.hasUncoveredStacks)
        XCTAssertNil(legacyReceipt.uncoveredStacks)
        XCTAssertNil(legacyReceipt.gitReconciled)
    }

    func testDecodesWorkspaceSummaryWithAndWithoutGitSummary() throws {
        let withGit = try JSONDecoder().decode(
            WorkspaceSummary.self,
            from: Data("""
            {
              "id": "agentBuild",
              "projectName": "agentBuild",
              "cwd": "/Users/dev/work/agentBuild",
              "gitSummary": {
                "branch": "feat/v1.3-git-truth",
                "dirtyFileCount": 4,
                "untrackedCount": 1,
                "totalAddedLines": 142,
                "totalRemovedLines": 28,
                "capturedAt": 1759260600000
              }
            }
            """.utf8)
        )
        let gitSummary = try XCTUnwrap(withGit.gitSummary)
        XCTAssertEqual(gitSummary.branch, "feat/v1.3-git-truth")
        XCTAssertEqual(gitSummary.dirtyFileCount, 4)
        XCTAssertEqual(gitSummary.untrackedCount, 1)
        XCTAssertEqual(gitSummary.totalAddedLines, 142)
        XCTAssertEqual(gitSummary.totalRemovedLines, 28)
        XCTAssertEqual(gitSummary.capturedAt, 1_759_260_600_000)

        let withoutGit = try JSONDecoder().decode(
            WorkspaceSummary.self,
            from: Data(#"{"cwd":"/Users/dev/work/agentBuild"}"#.utf8)
        )
        XCTAssertNil(withoutGit.gitSummary)
    }

    func testDecodesStopAttributionOnWaveAndTurnAndToleratesLegacyOmission() throws {
        let silentWaveJson = """
        {
          "id": "wave-silent-stop",
          "mode": "single_turn",
          "userPrompt": "继续排查接口超时问题",
          "summary": "",
          "isRunning": false,
          "startedAt": 1759260700000,
          "endedAt": 1759260712000,
          "deliveryReceipt": {
            "verdict": "read_only",
            "summary": "",
            "mutatedSourceFiles": 0
          },
          "stopAttribution": {
            "kind": "llm_empty_stop",
            "blame": "llm",
            "severity": "amber",
            "label": "LLM 空回早停",
            "reason": "LLM 仅吐 1 tok 空响应便提前停机（deepseek-v4.1-flash · 280K 上下文），非 Agent 故障",
            "resumePrompt": "刚才模型在工具返回后返回空响应提前停机，请基于上一步工具结果继续执行。",
            "model": "catpaw-cli/deepseek-v4.1-flash",
            "provider": "catboss",
            "stopReason": "stop",
            "outputTokens": 1,
            "totalTokens": 280269
          }
        }
        """
        let silentWave = try JSONDecoder().decode(WorkWave.self, from: Data(silentWaveJson.utf8))
        let silentAttr = try XCTUnwrap(silentWave.stopAttribution)
        XCTAssertEqual(silentAttr.kind, "llm_empty_stop")
        XCTAssertEqual(silentAttr.blame, "llm")
        XCTAssertEqual(silentAttr.severity, "amber")
        XCTAssertEqual(silentAttr.label, "LLM 空回早停")
        XCTAssertTrue(silentAttr.isLlmFault)
        XCTAssertFalse(silentAttr.isRed)
        XCTAssertEqual(silentAttr.model, "catpaw-cli/deepseek-v4.1-flash")
        XCTAssertEqual(silentAttr.provider, "catboss")
        XCTAssertEqual(silentAttr.stopReason, "stop")
        XCTAssertEqual(silentAttr.outputTokens, 1)
        XCTAssertEqual(silentAttr.totalTokens, 280_269)
        XCTAssertNil(silentAttr.errorMessage)
        XCTAssertEqual(
            silentAttr.resumePrompt,
            "刚才模型在工具返回后返回空响应提前停机，请基于上一步工具结果继续执行。"
        )

        let errorTurnJson = """
        {
          "id": "turn-api-error",
          "turnIndex": 4,
          "userPrompt": "运行全量测试",
          "startedAt": 1759260800000,
          "endedAt": 1759260805000,
          "isRunning": false,
          "dominantPhase": "exploring",
          "evidenceLevel": "static_only",
          "microSteps": [],
          "episodeIds": [],
          "representativeEpisodeId": "ep-4",
          "actionCount": 1,
          "mutationCount": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "probeCount": 0,
          "toolsUsed": {},
          "touchedFiles": [],
          "inspectedFiles": [],
          "activeAlertCount": 0,
          "contentHash": "hash-err",
          "stopAttribution": {
            "kind": "llm_api_error",
            "blame": "llm",
            "severity": "red",
            "label": "LLM 接口报错",
            "reason": "上游模型返回 503 Service Unavailable",
            "errorMessage": "503 Service Unavailable"
          }
        }
        """
        let errorTurn = try JSONDecoder().decode(TurnProjection.self, from: Data(errorTurnJson.utf8))
        let errorAttr = try XCTUnwrap(errorTurn.stopAttribution)
        XCTAssertEqual(errorAttr.kind, "llm_api_error")
        XCTAssertTrue(errorAttr.isLlmFault)
        XCTAssertTrue(errorAttr.isRed)
        XCTAssertEqual(errorAttr.errorMessage, "503 Service Unavailable")
        XCTAssertNil(errorAttr.resumePrompt)

        let userAbortedWave = try JSONDecoder().decode(
            WorkWave.self,
            from: Data("""
            {
              "id": "wave-user-aborted",
              "stopAttribution": {
                "kind": "user_aborted",
                "blame": "user",
                "severity": "amber",
                "label": "已中断",
                "reason": "用户主动取消了本轮执行"
              }
            }
            """.utf8)
        )
        let abortedAttr = try XCTUnwrap(userAbortedWave.stopAttribution)
        XCTAssertEqual(abortedAttr.kind, "user_aborted")
        XCTAssertFalse(abortedAttr.isLlmFault)
        XCTAssertFalse(abortedAttr.isRed)

        let legacyWave = try JSONDecoder().decode(WorkWave.self, from: Data(#"{"id":"wave-legacy"}"#.utf8))
        XCTAssertNil(legacyWave.stopAttribution)
        XCTAssertNil(silentAttr.completedBeforeStop)
        XCTAssertNil(silentAttr.irreversibleCommand)
        XCTAssertFalse(silentAttr.isCompletedBeforeStop)
        XCTAssertNil(errorAttr.completedBeforeStop)
        XCTAssertNil(errorAttr.irreversibleCommand)
        XCTAssertFalse(errorAttr.isCompletedBeforeStop)
    }

    func testDecodesStopAttributionCompletedBeforeStopAndIrreversibleCommand() throws {
        let completedTailJson = """
        {
          "id": "wave-completed-tail-disconnect",
          "mode": "single_turn",
          "userPrompt": "打包发布新版本并验证",
          "summary": "已完成测试并通过验收",
          "isRunning": false,
          "startedAt": 1759260900000,
          "endedAt": 1759260945000,
          "deliveryReceipt": {
            "verdict": "verified_pass",
            "summary": "测试已实测通过",
            "mutatedSourceFiles": 2
          },
          "stopAttribution": {
            "kind": "llm_api_error",
            "blame": "llm",
            "severity": "amber",
            "label": "尾端断连（已完成）",
            "reason": "主体改动与验收已完成，仅尾端流连接断开；已跳过自动重试以防重复执行",
            "resumePrompt": "请仅核对 git status 与最新测试结果，不要重新执行发布命令。",
            "errorMessage": "stream disconnected before response.completed",
            "retryable": false,
            "completedBeforeStop": true,
            "irreversibleCommand": "mcak release 0.1.4"
          }
        }
        """
        let wave = try JSONDecoder().decode(WorkWave.self, from: Data(completedTailJson.utf8))
        let attr = try XCTUnwrap(wave.stopAttribution)
        XCTAssertEqual(attr.completedBeforeStop, true)
        XCTAssertTrue(attr.isCompletedBeforeStop)
        XCTAssertEqual(attr.irreversibleCommand, "mcak release 0.1.4")
        XCTAssertEqual(attr.severity, "amber")
        XCTAssertFalse(attr.isRed)
        XCTAssertEqual(attr.retryable, false)
        XCTAssertTrue(wave.hasVisibleAmberAlert)
        XCTAssertFalse(wave.hasVisibleRedAlert())

        // Verify wave status badge stays calm when completedBeforeStop + verified_pass
        XCTAssertEqual(WaveCard.resolveStatusLabel(for: wave), "已实测通过")
        XCTAssertEqual(WaveCard.stopAttributionCopyToast(for: attr), "核对指令已复制 ✓")
        XCTAssertFalse(WaveCard.shouldShowStopAttributionRetryAction(attr, isAntigravityWave: true))

        // Verify normal red llm_api_error without completedBeforeStop keeps red status & retry toast
        let normalErrorWave = try JSONDecoder().decode(
            WorkWave.self,
            from: Data("""
            {
              "id": "wave-normal-llm-error",
              "isRunning": false,
              "stopAttribution": {
                "kind": "llm_api_error",
                "blame": "llm",
                "severity": "red",
                "label": "LLM 接口报错",
                "reason": "上游模型返回 503 Service Unavailable",
                "retryable": true
              }
            }
            """.utf8)
        )
        let normalAttr = try XCTUnwrap(normalErrorWave.stopAttribution)
        XCTAssertFalse(normalAttr.isCompletedBeforeStop)
        XCTAssertEqual(WaveCard.resolveStatusLabel(for: normalErrorWave), "LLM 接口报错")
        XCTAssertEqual(WaveCard.stopAttributionCopyToast(for: normalAttr), "续跑指令已复制 ✓")
        XCTAssertTrue(WaveCard.shouldShowStopAttributionRetryAction(normalAttr, isAntigravityWave: true))
    }

    @MainActor
    func testWaveCardWithCompletedBeforeStopAmberAttributionRendersOffscreenWithoutCrash() throws {
        let suiteName = "ProtocolDecodingTests.CompletedBeforeStopWaveCard.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = PulseStore(
            socketPath: "/tmp/vigil-test-\(UUID().uuidString).sock",
            userDefaults: defaults
        )

        let waveJson = """
        {
          "id": "wave-completed-before-stop-ui",
          "mode": "single_turn",
          "title": "校验尾端断连冷静态渲染",
          "summary": "已完成并实测通过",
          "userPrompt": "修改协议并运行 Swift 测试",
          "agentTypes": ["antigravity"],
          "startedAt": 1759260900000,
          "endedAt": 1759260932000,
          "isRunning": false,
          "runningWorkerCount": 0,
          "totalWorkerCount": 1,
          "health": "watch",
          "evidenceLevel": "verified_pass",
          "actionCount": 6,
          "mutationCount": 2,
          "verifyPassCount": 1,
          "verifyFailCount": 0,
          "touchedFiles": ["macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift"],
          "inspectedFiles": [],
          "primarySessionId": "sess-completed-stop",
          "primaryTurnId": "turn-1",
          "turnNumber": 1,
          "dominantPhase": "verifying",
          "microSteps": [],
          "workers": [],
          "deliveryReceipt": {
            "verdict": "verified_pass",
            "summary": "已实测通过",
            "mutatedSourceFiles": 1
          },
          "stopAttribution": {
            "kind": "llm_api_error",
            "blame": "llm",
            "severity": "amber",
            "label": "尾端断连（已完成）",
            "reason": "主体工作已完成，仅尾端连接中断，请核对结果而非盲目重跑",
            "resumePrompt": "请仅核对测试输出与 git status。",
            "retryable": false,
            "completedBeforeStop": true,
            "irreversibleCommand": "git push"
          }
        }
        """
        let wave = try JSONDecoder().decode(WorkWave.self, from: Data(waveJson.utf8))
        let card = WaveCard(store: store, wave: wave, isFocusCard: true)
            .frame(width: 460)
            .background(Color.black)
            .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: card)
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage, "含 completedBeforeStop=true 琥珀态 StopAttribution 的 WaveCard 应可正常离屏渲染")
    }

    // MARK: - Managed Agent Sources & Four-Brand Recognition

    func testDecodesSnapshotWithAgentSources() throws {
        let json = """
        {
          "type": "snapshot",
          "sessions": [],
          "agentSources": [
            {
              "id": "claude-code",
              "monitoringEnabled": true,
              "detectedOnDisk": true,
              "activeSessionCount": 2,
              "hookSupported": true,
              "hookInstalled": true,
              "hookConfigPath": "~/.claude/settings.json"
            },
            {
              "id": "codex",
              "monitoringEnabled": false,
              "detectedOnDisk": true,
              "activeSessionCount": 0,
              "hookSupported": true,
              "hookInstalled": false,
              "hookConfigPath": "~/.codex/hooks.json"
            },
            {
              "id": "antigravity",
              "monitoringEnabled": true,
              "detectedOnDisk": true,
              "activeSessionCount": 1,
              "hookSupported": true,
              "hookInstalled": false
            },
            {
              "id": "pi",
              "monitoringEnabled": true,
              "detectedOnDisk": false,
              "activeSessionCount": 0,
              "hookSupported": true,
              "hookInstalled": true,
              "hookConfigPath": "~/.pi/agent/extensions"
            }
          ],
          "ts": 1759260600000
        }
        """

        let message = try decode(json)
        guard case let .snapshot(_, _, _, _, _, agentSources, _, _, _, _, _, _, _, _, ts) = message else {
            return XCTFail("expected .snapshot, got \(message)")
        }
        XCTAssertEqual(ts, 1_759_260_600_000)
        let sources = try XCTUnwrap(agentSources)
        XCTAssertEqual(sources.count, 4)

        XCTAssertEqual(sources[0].id, "claude-code")
        XCTAssertEqual(sources[0].parsedSourceId, .claudeCode)
        XCTAssertTrue(sources[0].monitoringEnabled)
        XCTAssertTrue(sources[0].detectedOnDisk)
        XCTAssertEqual(sources[0].activeSessionCount, 2)
        XCTAssertTrue(sources[0].hookSupported)
        XCTAssertTrue(sources[0].hookInstalled)
        XCTAssertEqual(sources[0].hookConfigPath, "~/.claude/settings.json")

        XCTAssertEqual(sources[1].id, "codex")
        XCTAssertEqual(sources[1].parsedSourceId, .codex)
        XCTAssertFalse(sources[1].monitoringEnabled)
        XCTAssertFalse(sources[1].hookInstalled)
        XCTAssertEqual(sources[1].hookConfigPath, "~/.codex/hooks.json")

        XCTAssertEqual(sources[2].parsedSourceId, .antigravity)
        XCTAssertNil(sources[2].hookConfigPath)

        XCTAssertEqual(sources[3].parsedSourceId, .pi)
        XCTAssertFalse(sources[3].detectedOnDisk)
    }

    func testDecodesAgentSourcesUpdateFrame() throws {
        let json = """
        {
          "type": "agent_sources_update",
          "agentSources": [
            {
              "id": "codex",
              "monitoringEnabled": true,
              "detectedOnDisk": true,
              "activeSessionCount": 1,
              "hookSupported": true,
              "hookInstalled": true,
              "hookConfigPath": "~/.codex/hooks.json"
            }
          ],
          "lastResult": {
            "sourceId": "codex",
            "op": "install_hook",
            "ok": true,
            "message": "已写入 ~/.codex/hooks.json"
          },
          "ts": 1759260605000
        }
        """

        let message = try decode(json)
        guard case let .agentSourcesUpdate(sources, lastResult, ts) = message else {
            return XCTFail("expected .agentSourcesUpdate, got \(message)")
        }
        XCTAssertEqual(ts, 1_759_260_605_000)
        XCTAssertEqual(sources.count, 1)
        XCTAssertEqual(sources[0].id, "codex")
        XCTAssertTrue(sources[0].hookInstalled)

        let result = try XCTUnwrap(lastResult)
        XCTAssertEqual(result.sourceId, "codex")
        XCTAssertEqual(result.op, .installHook)
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.message, "已写入 ~/.codex/hooks.json")
    }

    func testEncodesSourceControlClientMessage() throws {
        let monitoringObj = try jsonObject(
            .sourceControl(SourceControlAction(sourceId: "claude-code", op: .setMonitoring, enabled: false))
        )
        XCTAssertEqual(monitoringObj["type"] as? String, "source_control")
        let monitoringControl = try XCTUnwrap(monitoringObj["control"] as? [String: Any])
        XCTAssertEqual(monitoringControl["sourceId"] as? String, "claude-code")
        XCTAssertEqual(monitoringControl["op"] as? String, "set_monitoring")
        XCTAssertEqual(monitoringControl["enabled"] as? Bool, false)

        let installObj = try jsonObject(
            .sourceControl(SourceControlAction(sourceId: "codex", op: .installHook))
        )
        XCTAssertEqual(installObj["type"] as? String, "source_control")
        let installControl = try XCTUnwrap(installObj["control"] as? [String: Any])
        XCTAssertEqual(installControl["sourceId"] as? String, "codex")
        XCTAssertEqual(installControl["op"] as? String, "install_hook")
        XCTAssertNil(installControl["enabled"])

        let installPackObj = try jsonObject(
            .sourceControl(SourceControlAction(sourceId: "claude-code", op: .installHarnessPack))
        )
        let installPackControl = try XCTUnwrap(installPackObj["control"] as? [String: Any])
        XCTAssertEqual(installPackControl["sourceId"] as? String, "claude-code")
        XCTAssertEqual(installPackControl["op"] as? String, "install_harness_pack")
        XCTAssertNil(installPackControl["enabled"])

        let uninstallPackObj = try jsonObject(
            .sourceControl(SourceControlAction(sourceId: "pi", op: .uninstallHarnessPack))
        )
        let uninstallPackControl = try XCTUnwrap(uninstallPackObj["control"] as? [String: Any])
        XCTAssertEqual(uninstallPackControl["sourceId"] as? String, "pi")
        XCTAssertEqual(uninstallPackControl["op"] as? String, "uninstall_harness_pack")
    }

    func testDecodesHarnessPackFieldsOnAgentSourceStatusAndResult() throws {
        let json = """
        {
          "type": "agent_sources_update",
          "agentSources": [
            {
              "id": "claude-code",
              "monitoringEnabled": true,
              "detectedOnDisk": true,
              "activeSessionCount": 1,
              "hookSupported": true,
              "hookInstalled": true,
              "hookConfigPath": "~/.claude/settings.json",
              "harnessPackSupported": true,
              "harnessPackInstalled": true,
              "harnessPackPath": "~/.claude/CLAUDE.md"
            },
            {
              "id": "antigravity",
              "monitoringEnabled": true,
              "detectedOnDisk": false,
              "activeSessionCount": 0,
              "hookSupported": true,
              "hookInstalled": false
            }
          ],
          "lastResult": {
            "sourceId": "claude-code",
            "op": "install_harness_pack",
            "ok": true,
            "message": "已写入 ~/.claude/CLAUDE.md"
          },
          "ts": 1759260610000
        }
        """

        let message = try decode(json)
        guard case let .agentSourcesUpdate(sources, lastResult, ts) = message else {
            return XCTFail("expected .agentSourcesUpdate, got \(message)")
        }
        XCTAssertEqual(ts, 1_759_260_610_000)
        XCTAssertEqual(sources.count, 2)

        XCTAssertTrue(sources[0].harnessPackSupported)
        XCTAssertTrue(sources[0].harnessPackInstalled)
        XCTAssertEqual(sources[0].harnessPackPath, "~/.claude/CLAUDE.md")

        // Omitted harnessPack fields safely default to false / nil
        XCTAssertFalse(sources[1].harnessPackSupported)
        XCTAssertFalse(sources[1].harnessPackInstalled)
        XCTAssertNil(sources[1].harnessPackPath)
        XCTAssertNil(sources[1].usage)

        let result = try XCTUnwrap(lastResult)
        XCTAssertEqual(result.sourceId, "claude-code")
        XCTAssertEqual(result.op, .installHarnessPack)
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.message, "已写入 ~/.claude/CLAUDE.md")
    }

    func testDecodesAgentSourceStatusWithAndWithoutUsage() throws {
        let json = """
        {
          "type": "agent_sources_update",
          "agentSources": [
            {
              "id": "antigravity",
              "monitoringEnabled": true,
              "detectedOnDisk": true,
              "activeSessionCount": 2,
              "hookSupported": true,
              "hookInstalled": true,
              "hookConfigPath": "~/.gemini/antigravity",
              "usage": {
                "trackedSessions": 4,
                "totalTurns": 28,
                "totalActions": 165,
                "totalTokens": 2450000,
                "outputTokens": 182000,
                "lastActivityAt": 1759260715000,
                "latestModel": "gemini-4-neon-high"
              }
            },
            {
              "id": "codex",
              "monitoringEnabled": true,
              "detectedOnDisk": true,
              "activeSessionCount": 0,
              "hookSupported": true,
              "hookInstalled": false,
              "usage": {}
            },
            {
              "id": "pi",
              "monitoringEnabled": true,
              "detectedOnDisk": false,
              "activeSessionCount": 0,
              "hookSupported": true,
              "hookInstalled": false
            }
          ],
          "ts": 1759260716000
        }
        """

        let message = try decode(json)
        guard case let .agentSourcesUpdate(sources, _, _) = message else {
            return XCTFail("expected .agentSourcesUpdate, got \(message)")
        }
        XCTAssertEqual(sources.count, 3)

        let agyUsage = try XCTUnwrap(sources[0].usage)
        XCTAssertEqual(agyUsage.trackedSessions, 4)
        XCTAssertEqual(agyUsage.totalTurns, 28)
        XCTAssertEqual(agyUsage.totalActions, 165)
        XCTAssertEqual(agyUsage.totalTokens, 2_450_000)
        XCTAssertEqual(agyUsage.outputTokens, 182_000)
        XCTAssertEqual(agyUsage.lastActivityAt, 1_759_260_715_000)
        XCTAssertEqual(agyUsage.latestModel, "gemini-4-neon-high")

        // 缺失数值字段的 usage 容错默认 0 / nil
        let partialUsage = try XCTUnwrap(sources[1].usage)
        XCTAssertEqual(partialUsage, AgentSourceUsage())
        XCTAssertEqual(partialUsage.trackedSessions, 0)
        XCTAssertEqual(partialUsage.totalTurns, 0)
        XCTAssertEqual(partialUsage.totalActions, 0)
        XCTAssertEqual(partialUsage.totalTokens, 0)
        XCTAssertEqual(partialUsage.outputTokens, 0)
        XCTAssertNil(partialUsage.lastActivityAt)
        XCTAssertNil(partialUsage.latestModel)

        // 旧版无 usage 字段向后兼容为 nil
        XCTAssertNil(sources[2].usage)
    }

    func testAgentBrandRecognitionAndDisplayName() {
        XCTAssertEqual(AgentBrand(agentType: "claude-code"), .claude)
        XCTAssertEqual(AgentBrand(agentType: "claude"), .claude)
        XCTAssertEqual(AgentBrand(agentType: "anthropic"), .claude)
        XCTAssertEqual(AgentBrand.displayName(for: "claude-code"), "Claude")

        XCTAssertEqual(AgentBrand(agentType: "codex"), .codex)
        XCTAssertEqual(AgentBrand(agentType: "openai"), .codex)
        XCTAssertEqual(AgentBrand.displayName(for: "codex"), "Codex")

        XCTAssertEqual(AgentBrand(agentType: "gemini"), .gemini)
        XCTAssertEqual(AgentBrand(agentType: "antigravity"), .gemini)
        XCTAssertEqual(AgentBrand(agentType: "agy"), .gemini)
        XCTAssertEqual(AgentBrand.displayName(for: "antigravity"), "Gemini")

        XCTAssertEqual(AgentBrand(agentType: "pi"), .pi)
        XCTAssertEqual(AgentBrand.displayName(for: "pi"), "Pi")
        XCTAssertEqual(AgentBrand(agentType: "custom-agent"), .pi)
        XCTAssertEqual(AgentBrand.displayName(for: "custom-agent"), "Custom-agent")

        XCTAssertEqual(AgentBrand(agentType: "workbuddy"), .workbuddy)
        XCTAssertEqual(AgentBrand(agentType: "codebuddy"), .workbuddy)
        XCTAssertEqual(AgentBrand(agentType: "work-buddy"), .workbuddy)
        XCTAssertEqual(AgentBrand.displayName(for: "workbuddy"), "WorkBuddy")
        XCTAssertEqual(AgentBrand.displayName(for: "codebuddy"), "WorkBuddy")
    }

    func testDecodesAlwaysAllowActionWorkBuddySourceAndTerminalRoutingHint() throws {
        let alwaysAllow = try JSONDecoder().decode(InteractionAction.self, from: Data(#""always_allow""#.utf8))
        XCTAssertEqual(alwaysAllow, .alwaysAllow)
        XCTAssertEqual(alwaysAllow.label, "始终允许")

        let encodedResponse = try JSONEncoder().encode(
            InteractionResponse(requestId: "req-wb-1", action: .alwaysAllow)
        )
        let responseDict = try XCTUnwrap(JSONSerialization.jsonObject(with: encodedResponse) as? [String: Any])
        XCTAssertEqual(responseDict["requestId"] as? String, "req-wb-1")
        XCTAssertEqual(responseDict["action"] as? String, "always_allow")

        let workbuddySource = try JSONDecoder().decode(
            AgentSourceStatus.self,
            from: Data("""
            {
              "id": "workbuddy",
              "monitoringEnabled": true,
              "detectedOnDisk": true,
              "activeSessionCount": 1,
              "hookSupported": true,
              "hookInstalled": true,
              "hookConfigPath": "~/.workbuddy/settings.json"
            }
            """.utf8)
        )
        XCTAssertEqual(workbuddySource.parsedSourceId, .workbuddy)
        XCTAssertEqual(workbuddySource.hookConfigPath, "~/.workbuddy/settings.json")

        let requestJson = """
        {
          "type": "interaction_prompt",
          "request": {
            "requestId": "req-wb-perm",
            "kind": "permission",
            "agentType": "workbuddy",
            "sessionId": "wb-sess-1",
            "cwd": "/Users/dev/work/agentBuild",
            "projectName": "agentBuild",
            "toolName": "Bash",
            "createdAt": 1759260700000,
            "expiresAt": 1759260760000,
            "command": "npm test",
            "terminal": {
              "termProgram": "Ghostty",
              "termBundleId": "com.mitchellh.ghostty",
              "tty": "/dev/ttys004",
              "tmuxPane": "%12",
              "tmuxClientTty": "/dev/ttys003",
              "itermSessionId": "w0t0p0:ABC",
              "weztermPane": "42",
              "kittyWindowId": "9",
              "zellijPaneId": "terminal_1",
              "cmuxSurfaceId": "surf_1",
              "hostPid": 4321
            }
          },
          "ts": 1759260700000
        }
        """
        let promptMsg = try decode(requestJson)
        guard case let .interactionPrompt(req, _) = promptMsg else {
            return XCTFail("expected .interactionPrompt")
        }
        XCTAssertEqual(req.agentType, "workbuddy")
        let reqTerminal = try XCTUnwrap(req.terminal)
        XCTAssertEqual(reqTerminal.termProgram, "Ghostty")
        XCTAssertEqual(reqTerminal.termBundleId, "com.mitchellh.ghostty")
        XCTAssertEqual(reqTerminal.tty, "/dev/ttys004")
        XCTAssertEqual(reqTerminal.tmuxPane, "%12")
        XCTAssertEqual(reqTerminal.tmuxClientTty, "/dev/ttys003")
        XCTAssertEqual(reqTerminal.itermSessionId, "w0t0p0:ABC")
        XCTAssertEqual(reqTerminal.weztermPane, "42")
        XCTAssertEqual(reqTerminal.kittyWindowId, "9")
        XCTAssertEqual(reqTerminal.zellijPaneId, "terminal_1")
        XCTAssertEqual(reqTerminal.cmuxSurfaceId, "surf_1")
        XCTAssertEqual(reqTerminal.hostPid, 4321)

        let sessionJson = """
        {
          "sessionId": "wb-sess-1",
          "agentType": "workbuddy",
          "cwd": "/Users/dev/work/agentBuild",
          "projectName": "agentBuild",
          "isActive": true,
          "lastActivityAt": 1759260700000,
          "liveState": "executing_tool",
          "headline": "Running tests",
          "terminal": {
            "termBundleId": "com.mitchellh.ghostty",
            "tmuxPane": "%12"
          },
          "projection": {
            "sessionId": "wb-sess-1",
            "agentType": "workbuddy",
            "cwd": "/Users/dev/work/agentBuild",
            "lifecycleState": "executing_tool",
            "health": "healthy",
            "currentTurnPrompt": "Run tests",
            "episodes": [],
            "alerts": [],
            "annotations": [],
            "summary": {
              "totalTurns": 1,
              "totalFacts": 1,
              "totalActions": 1,
              "totalMutations": 0,
              "totalVerifies": 0,
              "verifyPassCount": 0,
              "verifyFailCount": 0,
              "probeCount": 0,
              "errorCount": 0,
              "compactionCount": 0,
              "uniqueTouchedFiles": [],
              "durationMs": 100,
              "unverifiedMutationsRemaining": 0
            }
          }
        }
        """
        let session = try JSONDecoder().decode(LiveSessionSnapshot.self, from: Data(sessionJson.utf8))
        XCTAssertEqual(session.terminal?.termBundleId, "com.mitchellh.ghostty")
        XCTAssertEqual(session.terminal?.tmuxPane, "%12")
    }

    // MARK: - Phase 4: Foreground Focus & Harness Workshop

    func testDecodesSnapshotWithHarnessWorkshopAndTolerantFallbacks() throws {
        let json = """
        {
          "type": "snapshot",
          "sessions": [],
          "harnessWorkshop": {
            "status": "ready",
            "days": 14,
            "minSamples": 5,
            "lastAnalyzedAt": 1759260800000,
            "durationMs": 420.5,
            "scannedSessions": 18,
            "totalEpisodes": 64,
            "mutatingEpisodes": 29,
            "scaleCounts": { "S": 10, "M": 12, "L": 7 },
            "playbooks": [
              {
                "id": "checklist-anchoring",
                "title": "任务清单锚定",
                "subtitle": "在复杂任务开始前固定步骤清单",
                "mechanism": "减少返工",
                "evidenceSummary": "返工率下降 22%",
                "evidenceReady": true,
                "sampleProgress": "12/10",
                "agents": [
                  {
                    "sourceId": "claude-code",
                    "enabled": true,
                    "targetPath": "~/.claude/CLAUDE.md",
                    "rulePreview": "## Checklist",
                    "abStatus": "evaluated",
                    "abVerdict": "有效",
                    "abSampleProgress": "8/8",
                    "abComplianceRate": 0.85,
                    "abNetBenefitScore": 0.31,
                    "abRecommendation": "建议开启"
                  }
                ]
              }
            ],
            "matrix": [
              {
                "agent": "claude-code",
                "scale": "M",
                "sampleCount": 12,
                "planUsageRate": 0.75,
                "subagentUsageRate": 0.25,
                "parallelizableRate": 0.5,
                "medianSpeedup": 1.4,
                "reworkRate": 0.1,
                "correctionRate": 0.08,
                "compactionRate": 0.05,
                "medianDurationPerFileMs": 12000
              }
            ],
            "insights": [
              {
                "id": "insight-1",
                "kind": "plan_benefit",
                "scale": "M",
                "agent": "claude-code",
                "title": "清单显著降返工",
                "summary": "中等规模下开启清单可降低返工",
                "severity": "positive"
              }
            ]
          },
          "ts": 1759260800000
        }
        """

        let message = try decode(json)
        guard case let .snapshot(_, _, _, _, _, _, harnessWorkshop, _, _, _, _, _, _, _, ts) = message else {
            return XCTFail("expected .snapshot, got \(message)")
        }
        XCTAssertEqual(ts, 1_759_260_800_000)

        let workshop = try XCTUnwrap(harnessWorkshop)
        XCTAssertEqual(workshop.status, .ready)
        XCTAssertEqual(workshop.days, 14)
        XCTAssertEqual(workshop.minSamples, 5)
        XCTAssertEqual(workshop.scannedSessions, 18)
        XCTAssertEqual(workshop.totalEpisodes, 64)
        XCTAssertEqual(workshop.mutatingEpisodes, 29)
        XCTAssertEqual(workshop.scaleCounts, HarnessScaleCounts(S: 10, M: 12, L: 7))

        let playbook = try XCTUnwrap(workshop.playbooks.first)
        XCTAssertEqual(playbook.id, "checklist-anchoring")
        XCTAssertTrue(playbook.evidenceReady)
        let agent = try XCTUnwrap(playbook.agents.first)
        XCTAssertEqual(agent.id, "claude-code")
        XCTAssertTrue(agent.enabled)
        XCTAssertEqual(agent.abStatus, "evaluated")
        XCTAssertEqual(agent.abComplianceRate, 0.85)
        XCTAssertEqual(agent.abNetBenefitScore, 0.31)

        let row = try XCTUnwrap(workshop.matrix.first)
        XCTAssertEqual(row.id, "claude-code|M")
        XCTAssertEqual(row.sampleCount, 12)
        XCTAssertEqual(row.medianSpeedup, 1.4)

        let insight = try XCTUnwrap(workshop.insights.first)
        XCTAssertEqual(insight.id, "insight-1")
        XCTAssertEqual(insight.severity, "positive")

        // 缺字段 / 未知状态枚举宽容回落，不打挂解码
        let partialWorkshop = try JSONDecoder().decode(
            HarnessWorkshopSnapshot.self,
            from: Data(#"{"status":"future_status"}"#.utf8)
        )
        XCTAssertEqual(partialWorkshop.status, .idle)
        XCTAssertEqual(partialWorkshop.scaleCounts, HarnessScaleCounts(S: 0, M: 0, L: 0))
        XCTAssertTrue(partialWorkshop.playbooks.isEmpty)
        XCTAssertTrue(partialWorkshop.matrix.isEmpty)
        XCTAssertTrue(partialWorkshop.insights.isEmpty)
        XCTAssertNil(partialWorkshop.recommendationCount)
        XCTAssertNil(playbook.painPointHeadline)
        XCTAssertNil(playbook.whyRecommended)
        XCTAssertNil(playbook.cases)
        XCTAssertNil(agent.recommended)
        XCTAssertNil(agent.recommendReason)
    }

    func testDecodesHarnessWorkshopCausalFlowFieldsAndLegacyDefaults() throws {
        let json = """
        {
          "type": "harness_workshop_update",
          "workshop": {
            "status": "ready",
            "days": 14,
            "minSamples": 5,
            "lastAnalyzedAt": 1759260900000,
            "scannedSessions": 24,
            "totalEpisodes": 58,
            "mutatingEpisodes": 22,
            "scaleCounts": { "S": 10, "M": 8, "L": 4 },
            "recommendationCount": 2,
            "playbooks": [
              {
                "id": "disjoint-parallel-subagents",
                "title": "无交叉文件并行",
                "subtitle": "把彼此不冲突的文件拆给子任务并行修改",
                "mechanism": "先分析读写边界，再派发互斥子任务",
                "evidenceSummary": "约 45% 的多文件任务可安全并行",
                "evidenceReady": true,
                "sampleProgress": "12/5",
                "painPointHeadline": "约 45% 的多文件改动彼此无依赖，可拆成多路并行",
                "whyRecommended": "扫描近 14 天多文件任务，发现有 45% 改的是互不相干的文件，却由主线程逐个串行改完。",
                "cases": [
                  {
                    "id": "ep-case-1",
                    "agent": "Pi",
                    "projectName": "agentBuild",
                    "occurredAt": 1759260500000,
                    "summary": "一次串行改了 5 个文件，其中 2 组文件彼此无读写依赖，本可拆成多路并行",
                    "fileGroups": [
                      ["ProtocolModels.swift", "ProtocolDecodingTests.swift"],
                      ["HarnessWorkshopView.swift"]
                    ],
                    "highlightTag": "2 组互不依赖"
                  },
                  {
                    "id": "ep-case-2",
                    "agent": "Claude Code",
                    "projectName": "smartflow-cli",
                    "occurredAt": 1759174100000,
                    "summary": "单线程串行完成跨模块重构，耗时较长"
                  }
                ],
                "agents": [
                  {
                    "sourceId": "pi",
                    "enabled": false,
                    "targetPath": "~/.pi/agent/AGENTS.md",
                    "rulePreview": "## Parallel",
                    "recommended": true,
                    "recommendReason": "45% 大活可并行 · 当前并行率 0%",
                    "abStatus": "untracked"
                  },
                  {
                    "sourceId": "claude-code",
                    "enabled": true,
                    "targetPath": "~/.claude/CLAUDE.md",
                    "rulePreview": "## Parallel",
                    "abStatus": "evaluated",
                    "abVerdict": "effective",
                    "abSampleProgress": "6/5",
                    "abComplianceRate": 0.88,
                    "abNetBenefitScore": 0.42
                  }
                ]
              }
            ],
            "matrix": [],
            "insights": []
          },
          "ts": 1759260900000
        }
        """

        let message = try decode(json)
        guard case let .harnessWorkshopUpdate(workshop, _) = message else {
            return XCTFail("expected .harnessWorkshopUpdate, got \(message)")
        }
        XCTAssertEqual(workshop.recommendationCount, 2)

        let playbook = try XCTUnwrap(workshop.playbooks.first)
        XCTAssertEqual(playbook.painPointHeadline, "约 45% 的多文件改动彼此无依赖，可拆成多路并行")
        XCTAssertEqual(
            playbook.whyRecommended,
            "扫描近 14 天多文件任务，发现有 45% 改的是互不相干的文件，却由主线程逐个串行改完。"
        )

        let cases = try XCTUnwrap(playbook.cases)
        XCTAssertEqual(cases.count, 2)

        let firstCase = cases[0]
        XCTAssertEqual(firstCase.id, "ep-case-1")
        XCTAssertEqual(firstCase.agent, "Pi")
        XCTAssertEqual(firstCase.projectName, "agentBuild")
        XCTAssertEqual(firstCase.occurredAt, 1_759_260_500_000)
        XCTAssertEqual(firstCase.highlightTag, "2 组互不依赖")
        XCTAssertEqual(
            firstCase.fileGroups,
            [
                ["ProtocolModels.swift", "ProtocolDecodingTests.swift"],
                ["HarnessWorkshopView.swift"]
            ]
        )

        let secondCase = cases[1]
        XCTAssertEqual(secondCase.id, "ep-case-2")
        XCTAssertNil(secondCase.fileGroups)
        XCTAssertNil(secondCase.highlightTag)

        let piAgent = try XCTUnwrap(playbook.agents.first { $0.sourceId == "pi" })
        XCTAssertEqual(piAgent.recommended, true)
        XCTAssertEqual(piAgent.recommendReason, "45% 大活可并行 · 当前并行率 0%")

        let claudeAgent = try XCTUnwrap(playbook.agents.first { $0.sourceId == "claude-code" })
        XCTAssertNil(claudeAgent.recommended)
        XCTAssertNil(claudeAgent.recommendReason)

        // 缺字段案例与空对象向后兼容兜底
        let minimalCase = try JSONDecoder().decode(
            HarnessPlaybookCase.self,
            from: Data(#"{}"#.utf8)
        )
        XCTAssertFalse(minimalCase.id.isEmpty)
        XCTAssertEqual(minimalCase.agent, "")
        XCTAssertEqual(minimalCase.projectName, "")
        XCTAssertEqual(minimalCase.occurredAt, 0)
        XCTAssertEqual(minimalCase.summary, "")
        XCTAssertNil(minimalCase.fileGroups)
        XCTAssertNil(minimalCase.highlightTag)
    }

    func testDecodesHarnessWorkshopUpdateFrame() throws {
        let json = """
        {
          "type": "harness_workshop_update",
          "workshop": {
            "status": "analyzing",
            "days": 30,
            "minSamples": 5,
            "scannedSessions": 4,
            "totalEpisodes": 12,
            "mutatingEpisodes": 5,
            "scaleCounts": { "S": 2, "M": 2, "L": 1 },
            "playbooks": [],
            "matrix": [],
            "insights": [],
            "errorMessage": "partial warning"
          },
          "ts": 1759260810000
        }
        """

        let message = try decode(json)
        guard case let .harnessWorkshopUpdate(workshop, ts) = message else {
            return XCTFail("expected .harnessWorkshopUpdate, got \(message)")
        }
        XCTAssertEqual(ts, 1_759_260_810_000)
        XCTAssertEqual(workshop.status, .analyzing)
        XCTAssertEqual(workshop.days, 30)
        XCTAssertEqual(workshop.scaleCounts, HarnessScaleCounts(S: 2, M: 2, L: 1))
        XCTAssertEqual(workshop.errorMessage, "partial warning")
    }

    func testEncodesSetHarnessPlaybookClientFocusStateAndHarnessWorkshopRefresh() throws {
        let playbookObj = try jsonObject(
            .sourceControl(
                SourceControlAction(
                    sourceId: "codex",
                    op: .setHarnessPlaybook,
                    enabled: true,
                    playbookId: "checklist-anchoring"
                )
            )
        )
        XCTAssertEqual(playbookObj["type"] as? String, "source_control")
        let playbookControl = try XCTUnwrap(playbookObj["control"] as? [String: Any])
        XCTAssertEqual(playbookControl["sourceId"] as? String, "codex")
        XCTAssertEqual(playbookControl["op"] as? String, "set_harness_playbook")
        XCTAssertEqual(playbookControl["enabled"] as? Bool, true)
        XCTAssertEqual(playbookControl["playbookId"] as? String, "checklist-anchoring")

        let promoteObj = try jsonObject(
            .sourceControl(
                SourceControlAction(
                    sourceId: "claude-code",
                    op: .promoteHarnessPackTop,
                    playbookId: "disjoint-parallel-subagents"
                )
            )
        )
        XCTAssertEqual(promoteObj["type"] as? String, "source_control")
        let promoteControl = try XCTUnwrap(promoteObj["control"] as? [String: Any])
        XCTAssertEqual(promoteControl["sourceId"] as? String, "claude-code")
        XCTAssertEqual(promoteControl["op"] as? String, "promote_harness_pack_top")
        XCTAssertEqual(promoteControl["playbookId"] as? String, "disjoint-parallel-subagents")

        let focusObj = try jsonObject(
            .clientFocusState(
                ClientFocusState(
                    frontmostBundleId: "com.google.antigravity",
                    frontmostAppName: "Antigravity",
                    frontmostPid: 9527,
                    mountedAntigravitySessionIds: ["conv-1", "conv-2"],
                    deferralMode: "gui_only",
                    updatedAt: 1_759_260_820_000
                )
            )
        )
        XCTAssertEqual(focusObj["type"] as? String, "client_focus_state")
        let focusState = try XCTUnwrap(focusObj["state"] as? [String: Any])
        XCTAssertEqual(focusState["frontmostBundleId"] as? String, "com.google.antigravity")
        XCTAssertEqual(focusState["frontmostAppName"] as? String, "Antigravity")
        XCTAssertEqual(focusState["frontmostPid"] as? Int, 9527)
        XCTAssertEqual(focusState["mountedAntigravitySessionIds"] as? [String], ["conv-1", "conv-2"])
        XCTAssertEqual(focusState["deferralMode"] as? String, "gui_only")
        XCTAssertEqual(focusState["updatedAt"] as? Double, 1_759_260_820_000)

        let refreshDefaultObj = try jsonObject(.harnessWorkshopRefresh(days: nil))
        XCTAssertEqual(refreshDefaultObj["type"] as? String, "harness_workshop_refresh")
        XCTAssertNil(refreshDefaultObj["days"])

        let refreshDaysObj = try jsonObject(.harnessWorkshopRefresh(days: 30))
        XCTAssertEqual(refreshDaysObj["type"] as? String, "harness_workshop_refresh")
        XCTAssertEqual(refreshDaysObj["days"] as? Int, 30)
    }

    func testDecodesHarnessWorkshopInsightActionFieldsAndLegacyDefaults() throws {
        let json = """
        {
          "type": "harness_workshop_update",
          "workshop": {
            "status": "ready",
            "insights": [
              {
                "id": "warn-rollback-1",
                "kind": "ab_regression",
                "scale": "M",
                "agent": "claude-code",
                "title": "开启后返工或耗时上升 · 建议撤回",
                "summary": "开启「任务清单锚定」后返工率较对照上升。",
                "severity": "warning",
                "playbookId": "checklist-anchoring",
                "actionType": "rollback_playbook",
                "actionLabel": "一键撤回"
              },
              {
                "id": "warn-small-guard-1",
                "kind": "small_task_overhead",
                "scale": "S",
                "agent": "codex",
                "title": "小活耗时偏高",
                "summary": "建议配套开启小活直改防过度仪式感。",
                "severity": "warning",
                "playbookId": "small-task-fast-path",
                "actionType": "enable_small_task_guard",
                "actionLabel": "开启小活护栏"
              },
              {
                "id": "legacy-insight-1",
                "kind": "plan_benefit",
                "scale": "M",
                "agent": "pi",
                "title": "旧版洞察无动作字段",
                "summary": "兼容旧版数据结构",
                "severity": "info"
              }
            ]
          },
          "ts": 1759260850000
        }
        """

        let message = try decode(json)
        guard case let .harnessWorkshopUpdate(workshop, _) = message else {
            return XCTFail("expected .harnessWorkshopUpdate, got \(message)")
        }
        XCTAssertEqual(workshop.insights.count, 3)

        let rollback = workshop.insights[0]
        XCTAssertEqual(rollback.id, "warn-rollback-1")
        XCTAssertEqual(rollback.agent, "claude-code")
        XCTAssertEqual(rollback.playbookId, "checklist-anchoring")
        XCTAssertEqual(rollback.actionType, "rollback_playbook")
        XCTAssertEqual(rollback.actionLabel, "一键撤回")

        let smallGuard = workshop.insights[1]
        XCTAssertEqual(smallGuard.id, "warn-small-guard-1")
        XCTAssertEqual(smallGuard.agent, "codex")
        XCTAssertEqual(smallGuard.playbookId, "small-task-fast-path")
        XCTAssertEqual(smallGuard.actionType, "enable_small_task_guard")
        XCTAssertEqual(smallGuard.actionLabel, "开启小活护栏")

        let legacy = workshop.insights[2]
        XCTAssertEqual(legacy.id, "legacy-insight-1")
        XCTAssertNil(legacy.playbookId)
        XCTAssertNil(legacy.actionType)
        XCTAssertNil(legacy.actionLabel)
    }

    func testDecodesHarnessWorkshopWave2CaseAndCohortFieldsWithLegacyDefaults() throws {
        let json = """
        {
          "type": "harness_workshop_update",
          "workshop": {
            "status": "ready",
            "playbooks": [
              {
                "id": "disjoint-parallel-subagents",
                "title": "无交叉文件并行",
                "cases": [
                  {
                    "id": "case-with-saved",
                    "agent": "codex",
                    "projectName": "agentBuild",
                    "occurredAt": 1759260500000,
                    "summary": "拆成 2 路并行后可显著缩短等待时间",
                    "estimatedSavedLabel": "预计可省 42 秒"
                  },
                  {
                    "id": "case-legacy",
                    "agent": "pi",
                    "projectName": "legacy-repo",
                    "occurredAt": 1759250000000,
                    "summary": "旧版案例无预计耗时字段"
                  }
                ],
                "agents": []
              }
            ],
            "matrix": [
              {
                "agent": "claude-code",
                "scale": "L",
                "sampleCount": 8,
                "planUsageRate": 0.75,
                "subagentUsageRate": 0.5,
                "parallelizableRate": 0.625,
                "medianSpeedup": 1.65,
                "reworkRate": 0.125,
                "correctionRate": 0.0,
                "compactionRate": 0.0,
                "medianDurationPerFileMs": 14500,
                "medianTokensPerFile": 2450.5,
                "verifiedPassRate": 0.875
              },
              {
                "agent": "pi",
                "scale": "S",
                "sampleCount": 5,
                "planUsageRate": 0.2,
                "subagentUsageRate": 0.0,
                "parallelizableRate": 0.0,
                "reworkRate": 0.0,
                "correctionRate": 0.0,
                "compactionRate": 0.0,
                "medianDurationPerFileMs": 4200
              }
            ],
            "insights": []
          },
          "ts": 1759260950000
        }
        """

        let message = try decode(json)
        guard case let .harnessWorkshopUpdate(workshop, _) = message else {
            return XCTFail("expected .harnessWorkshopUpdate, got \(message)")
        }

        let cases = try XCTUnwrap(workshop.playbooks.first?.cases)
        XCTAssertEqual(cases.count, 2)
        XCTAssertEqual(cases[0].estimatedSavedLabel, "预计可省 42 秒")
        XCTAssertNil(cases[1].estimatedSavedLabel)

        XCTAssertEqual(workshop.matrix.count, 2)
        let richRow = workshop.matrix[0]
        XCTAssertEqual(richRow.medianTokensPerFile ?? -1, 2450.5, accuracy: 0.001)
        XCTAssertEqual(richRow.verifiedPassRate ?? -1, 0.875, accuracy: 0.001)

        let legacyRow = workshop.matrix[1]
        XCTAssertNil(legacyRow.medianTokensPerFile)
        XCTAssertNil(legacyRow.verifiedPassRate)

        let minimalRow = try JSONDecoder().decode(
            HarnessCohortRow.self,
            from: Data(#"{}"#.utf8)
        )
        XCTAssertNil(minimalRow.medianTokensPerFile)
        XCTAssertNil(minimalRow.verifiedPassRate)
    }

    func testDecodesHarnessPlaybookAgentAbBeforeComplianceRateWithTolerantNilFallback() throws {
        let withRateJson = """
        {
          "sourceId": "antigravity",
          "enabled": true,
          "targetPath": "~/.gemini/GEMINI.md",
          "rulePreview": "规则正文",
          "abStatus": "evaluated",
          "abVerdict": "effective",
          "abBeforeComplianceRate": 0.15,
          "abComplianceRate": 0.85,
          "rulePinnedToTop": true
        }
        """
        let decodedWithRate = try JSONDecoder().decode(
            HarnessPlaybookAgentState.self,
            from: Data(withRateJson.utf8)
        )
        XCTAssertEqual(decodedWithRate.abBeforeComplianceRate ?? -1, 0.15, accuracy: 0.0001)
        XCTAssertEqual(decodedWithRate.abComplianceRate ?? -1, 0.85, accuracy: 0.0001)
        XCTAssertEqual(decodedWithRate.rulePinnedToTop, true)

        let withoutRateJson = """
        {
          "sourceId": "codex",
          "enabled": true,
          "targetPath": "~/.codex/AGENTS.md",
          "rulePreview": "规则正文",
          "abStatus": "no_baseline",
          "abVerdict": "no_baseline",
          "abComplianceRate": 0.72
        }
        """
        let decodedWithoutRate = try JSONDecoder().decode(
            HarnessPlaybookAgentState.self,
            from: Data(withoutRateJson.utf8)
        )
        XCTAssertNil(decodedWithoutRate.abBeforeComplianceRate)
        XCTAssertEqual(decodedWithoutRate.abComplianceRate ?? -1, 0.72, accuracy: 0.0001)
        XCTAssertNil(decodedWithoutRate.rulePinnedToTop)
    }

    func testDecodesSnapshotManagedArtifactsAndTolerantFallbacks() throws {
        let json = """
        {
          "type": "snapshot",
          "sessions": [],
          "managedArtifacts": {
            "scannedAt": 1759261000000,
            "vigilRoot": "~/.vigil",
            "handbookDir": "~/.vigil/handbook",
            "items": [
              {
                "id": "fence-claude-1",
                "category": "efficiency_fence",
                "scope": "global",
                "sourceId": "claude-code",
                "title": "Claude Code 首轮围栏",
                "description": "L0 常驻指令围栏",
                "origin": "能效工坊",
                "targetPath": "/Users/test/.claude/CLAUDE.md",
                "displayPath": "~/.claude/CLAUDE.md",
                "status": "active",
                "removable": true,
                "lineCount": 14,
                "estimatedTokens": 120,
                "preview": "<!-- vigil:start -->\\nUse parallel reads\\n<!-- vigil:end -->",
                "updatedAt": 1759260900000
              },
              {
                "id": "policy-proj-1",
                "category": "policy_guard",
                "scope": "project",
                "title": "禁止强推 main",
                "description": "项目私密隔离规则",
                "origin": "门禁规则",
                "targetPath": "/Users/test/.vigil/projects/agentBuild/rules.json",
                "displayPath": "~/.vigil/projects/agentBuild/rules.json",
                "status": "active",
                "removable": true,
                "projectName": "agentBuild",
                "projectCwd": "/Users/test/work/agentBuild"
              },
              {
                "id": "future-cat-1",
                "category": "future_unknown_category",
                "scope": "future_scope",
                "status": "future_status",
                "title": "未来版本字段容错",
                "description": "未知枚举应安全回落",
                "origin": "legacy",
                "targetPath": "/tmp/a",
                "displayPath": "/tmp/a",
                "removable": false
              }
            ],
            "summary": {
              "activeCount": 2,
              "legacyCount": 1,
              "hookCount": 0,
              "fenceCount": 1,
              "handbookRuleCount": 0,
              "policyGuardCount": 1,
              "totalEstimatedTokens": 120
            }
          },
          "ts": 1759261000000
        }
        """

        let message = try decode(json)
        guard case let .snapshot(_, _, _, _, _, _, _, managedArtifacts, _, _, _, _, _, _, ts) = message else {
            return XCTFail("expected .snapshot, got \(message)")
        }
        XCTAssertEqual(ts, 1_759_261_000_000)

        let snapshot = try XCTUnwrap(managedArtifacts)
        XCTAssertEqual(snapshot.vigilRoot, "~/.vigil")
        XCTAssertEqual(snapshot.handbookDir, "~/.vigil/handbook")
        XCTAssertEqual(snapshot.summary.activeCount, 2)
        XCTAssertEqual(snapshot.summary.legacyCount, 1)
        XCTAssertEqual(snapshot.summary.fenceCount, 1)
        XCTAssertEqual(snapshot.summary.policyGuardCount, 1)
        XCTAssertEqual(snapshot.summary.totalEstimatedTokens, 120)
        XCTAssertEqual(snapshot.items.count, 3)

        let fence = snapshot.items[0]
        XCTAssertEqual(fence.category, .efficiencyFence)
        XCTAssertEqual(fence.scope, .global)
        XCTAssertEqual(fence.sourceId, "claude-code")
        XCTAssertEqual(fence.estimatedTokens, 120)
        XCTAssertEqual(fence.lineCount, 14)
        XCTAssertEqual(fence.status, .active)

        let guardItem = snapshot.items[1]
        XCTAssertEqual(guardItem.category, .policyGuard)
        XCTAssertEqual(guardItem.scope, .project)
        XCTAssertEqual(guardItem.projectName, "agentBuild")
        XCTAssertEqual(guardItem.projectCwd, "/Users/test/work/agentBuild")

        let unknownItem = snapshot.items[2]
        XCTAssertEqual(unknownItem.category, .legacyRule)
        XCTAssertEqual(unknownItem.scope, .global)
        XCTAssertEqual(unknownItem.status, .active)
        XCTAssertFalse(unknownItem.removable)
    }

    func testDecodesManagedArtifactsUpdateAndEncodesClientMessages() throws {
        let updateJson = """
        {
          "type": "managed_artifacts_update",
          "snapshot": {
            "scannedAt": 1759261100000,
            "vigilRoot": "~/.vigil",
            "handbookDir": "~/.vigil/handbook",
            "items": [
              {
                "id": "handbook-skill-claude",
                "category": "handbook_skill",
                "scope": "global",
                "sourceId": "claude-code",
                "title": "vigil-handbook Skill",
                "description": "按需加载开发手册索引",
                "origin": "沉淀工坊",
                "targetPath": "~/.claude/skills/vigil-handbook",
                "displayPath": "~/.claude/skills/vigil-handbook",
                "status": "active",
                "removable": true
              }
            ],
            "summary": {
              "activeCount": 1,
              "legacyCount": 0,
              "hookCount": 0,
              "fenceCount": 0,
              "handbookRuleCount": 1,
              "policyGuardCount": 0,
              "totalEstimatedTokens": 48
            }
          },
          "lastActionMessage": "已迁回 2 项历史散落规则",
          "lastActionOk": true,
          "ts": 1759261100000
        }
        """

        let message = try decode(updateJson)
        guard case let .managedArtifactsUpdate(snapshot, lastActionMessage, lastActionOk, ts) = message else {
            return XCTFail("expected .managedArtifactsUpdate, got \(message)")
        }
        XCTAssertEqual(ts, 1_759_261_100_000)
        XCTAssertEqual(lastActionMessage, "已迁回 2 项历史散落规则")
        XCTAssertEqual(lastActionOk, true)
        XCTAssertEqual(snapshot.items.count, 1)
        XCTAssertEqual(snapshot.items[0].category, .handbookSkill)
        XCTAssertEqual(snapshot.summary.totalEstimatedTokens, 48)

        let refreshObj = try jsonObject(.managedArtifactsRefresh)
        XCTAssertEqual(refreshObj["type"] as? String, "managed_artifacts_refresh")
        XCTAssertEqual(refreshObj.keys.count, 1)

        let uninstallItemObj = try jsonObject(
            .managedArtifactsUninstall(artifactId: "hook-claude", category: nil, mode: nil)
        )
        XCTAssertEqual(uninstallItemObj["type"] as? String, "managed_artifacts_uninstall")
        XCTAssertEqual(uninstallItemObj["artifactId"] as? String, "hook-claude")
        XCTAssertNil(uninstallItemObj["category"])
        XCTAssertNil(uninstallItemObj["mode"])

        let uninstallCategoryObj = try jsonObject(
            .managedArtifactsUninstall(artifactId: nil, category: .efficiencyFence, mode: nil)
        )
        XCTAssertEqual(uninstallCategoryObj["type"] as? String, "managed_artifacts_uninstall")
        XCTAssertEqual(uninstallCategoryObj["category"] as? String, "efficiency_fence")
        XCTAssertNil(uninstallCategoryObj["artifactId"])
        XCTAssertNil(uninstallCategoryObj["mode"])

        let uninstallAllObj = try jsonObject(
            .managedArtifactsUninstall(artifactId: nil, category: nil, mode: .purgeLocalData)
        )
        XCTAssertEqual(uninstallAllObj["type"] as? String, "managed_artifacts_uninstall")
        XCTAssertEqual(uninstallAllObj["mode"] as? String, "purge_local_data")
        XCTAssertNil(uninstallAllObj["artifactId"])
        XCTAssertNil(uninstallAllObj["category"])

        let migrateObj = try jsonObject(.managedArtifactsMigrate)
        XCTAssertEqual(migrateObj["type"] as? String, "managed_artifacts_migrate")
        XCTAssertEqual(migrateObj.keys.count, 1)
    }

    // MARK: - SmartFlow 沉淀工坊 L3 门禁与 L2 Skill 解码

    func testDecodesL3HookCandidateWithHumanPreviewDiff() throws {
        let json = """
        {
          "id": "sf_l3_human_1",
          "fingerprint": "fp_l3_human_1",
          "source": "verdict_cluster",
          "tier": "repo_rule",
          "exportKind": "l3_hook",
          "scope": "project",
          "projectName": "agentBuild",
          "projectCwd": "/Users/dev/work/agentBuild",
          "categoryLabel": "协作红线",
          "title": "禁止使用 .blur 与 .compositingGroup",
          "draftContent": "{\\"kind\\":\\"codeRule\\",\\"rule\\":{\\"id\\":\\"no-blur\\",\\"files\\":[\\"macos/**/*.swift\\"],\\"forbidPattern\\":\\"\\\\.(blur|compositingGroup)\\\\(\\",\\"severity\\":\\"red\\",\\"reason\\":\\"macOS 26 禁用模糊与合成组\\"}}",
          "targetPath": "/Users/dev/.vigil/projects/agentbuild/policy.json",
          "displayTargetPath": "~/.vigil/projects/agentbuild/policy.json",
          "writeMode": "append",
          "previewDiff": "+ 生效方式：改码保存时自动静态扫描，命中即红灯拦截\\n+ 作用范围：macos/**/*.swift\\n+ 拦截规则：禁止调用 .blur() / .compositingGroup()\\n+ 会拦截：❌ .blur(radius: 8)\\n+ 会放行：✅ .background(PulsePalette.cardFill)\\n+ <!-- smartflow-asset: sf_l3_human_1 -->",
          "canWrite": true,
          "hitCount": 3,
          "distinctSessionCount": 2,
          "totalFollowupTokens": 1200,
          "confidence": 0.92,
          "latestAt": 1759260500000,
          "evidences": [
            { "id": "ev-1", "timestamp": 1759260400000, "quote": "全目录严禁 .blur 和 .compositingGroup" }
          ]
        }
        """

        let candidate = try JSONDecoder().decode(AssetCandidate.self, from: Data(json.utf8))
        XCTAssertEqual(candidate.exportKind, .l3Hook)
        XCTAssertEqual(candidate.precomputedL3HookLines, [
            "生效方式：改码保存时自动静态扫描，命中即红灯拦截",
            "作用范围：macos/**/*.swift",
            "拦截规则：禁止调用 .blur() / .compositingGroup()",
            "会拦截：❌ .blur(radius: 8)",
            "会放行：✅ .background(PulsePalette.cardFill)",
        ])
        XCTAssertFalse(candidate.precomputedL3HookLines.joined().contains("{"))
    }

    func testDecodesL3HookPolicyDraftEnvelopeCodeRuleAndDeliveryContract() throws {
        let codeRuleDraft = """
        {"kind":"codeRule","rule":{"id":"no-blur","files":["macos/**/*.swift"],"exclude":["**/Tests/**"],"forbidPattern":"\\\\.blur\\\\(","protectPath":false,"severity":"red","reason":"禁止在视图中使用 .blur()","fixHint":"改用纯色半透明底色"},"examples":{"blocked":".blur(radius: 6)","allowed":".background(Color.black.opacity(0.45))"}}
        """.trimmingCharacters(in: .whitespacesAndNewlines)

        let codeRuleJson: [String: Any] = [
            "id": "sf_code_rule_1",
            "fingerprint": "fp_code_1",
            "exportKind": "l3_hook",
            "projectName": "agentBuild",
            "title": "禁止视图模糊",
            "draftContent": codeRuleDraft,
            "targetPath": "/tmp/policy.json",
            "displayTargetPath": "~/.vigil/projects/agentbuild/policy.json",
            "previewDiff": "",
            "canWrite": true,
        ]
        let codeRuleData = try JSONSerialization.data(withJSONObject: codeRuleJson)
        let codeRuleCandidate = try JSONDecoder().decode(AssetCandidate.self, from: codeRuleData)
        XCTAssertEqual(codeRuleCandidate.precomputedL3HookLines, [
            "生效方式：改码保存时自动静态扫描，命中即红灯拦截",
            "作用范围：macos/**/*.swift（排除 **/Tests/**）",
            "拦截规则：禁止在视图中使用 .blur()",
            "修复建议：改用纯色半透明底色",
            "会拦截：❌ .blur(radius: 6)",
            "会放行：✅ .background(Color.black.opacity(0.45))",
        ])

        let protectPathDraft = """
        {"kind":"codeRule","rule":{"id":"protect-domain","files":["src/domain/**"],"protectPath":true,"severity":"red","reason":"领域内核禁止非授权直接修改"}}
        """.trimmingCharacters(in: .whitespacesAndNewlines)
        let protectLines = AssetCandidate.formatL3HookPreviewLines(previewDiff: "", draftContent: protectPathDraft)
        XCTAssertEqual(protectLines, [
            "生效方式：修改受保护路径时自动拦截（高危阻断）",
            "作用范围：src/domain/**",
            "拦截规则：领域内核禁止非授权直接修改",
        ])

        let contractDraft = """
        {"kind":"deliveryContract","rule":{"id":"swift-verify","whenModified":["macos/**/*.swift"],"requireVerify":["swift test --package-path macos"],"label":"Swift 单测必须通过","verifyHint":"swift test --package-path macos"},"examples":{"blocked":"仅改 Swift 代码未跑 swift test"}}
        """.trimmingCharacters(in: .whitespacesAndNewlines)
        let contractJson: [String: Any] = [
            "id": "sf_contract_1",
            "fingerprint": "fp_contract_1",
            "exportKind": "l3_hook",
            "projectName": "agentBuild",
            "title": "改 Swift 后必跑单测",
            "draftContent": contractDraft,
            "targetPath": "/tmp/policy.json",
            "displayTargetPath": "~/.vigil/projects/agentbuild/policy.json",
            "previewDiff": contractDraft,
            "canWrite": true,
        ]
        let contractData = try JSONSerialization.data(withJSONObject: contractJson)
        let contractCandidate = try JSONDecoder().decode(AssetCandidate.self, from: contractData)
        XCTAssertEqual(contractCandidate.precomputedL3HookLines, [
            "生效方式：改码交付前自动校验是否完成必跑验证",
            "作用范围：macos/**/*.swift",
            "拦截规则：Swift 单测必须通过（需通过：swift test --package-path macos）",
            "会拦截：❌ 仅改 Swift 代码未跑 swift test",
            "会放行：✅ swift test --package-path macos",
        ])

        let legacyGuardDraft = #"{"id":"sf-guard-1","pattern":"\\bgit\\s+push\\b","action":"confirm","reason":"推送前需弹窗确认"}"#
        let legacyLines = AssetCandidate.formatL3HookPreviewLines(previewDiff: "", draftContent: legacyGuardDraft)
        XCTAssertEqual(legacyLines, [
            "生效方式：执行前在灵动岛弹窗确认（拒绝即拦截）",
            "作用范围：终端命令（git push）",
            "拦截规则：推送前需弹窗确认",
        ])
    }

    func testDecodesL2SkillCandidate() throws {
        let json = """
        {
          "id": "sf_skill_1",
          "fingerprint": "fp_skill_1",
          "source": "mined_signal",
          "tier": "global_stage",
          "exportKind": "l2_skill",
          "scope": "global",
          "projectName": "全局通用",
          "categoryLabel": "可执行脚本",
          "title": "一键跑 Swift 单测并检查零禁用渲染修饰符",
          "draftContent": "---\\nname: swift-render-check\\ndescription: Run swift test and scan .blur\\n---\\n# Script\\n#!/usr/bin/env bash\\necho dry-run",
          "targetPath": "/Users/dev/.vigil/skills/swift-render-check/SKILL.md",
          "displayTargetPath": "~/.vigil/skills/swift-render-check/SKILL.md",
          "writeMode": "create",
          "previewDiff": "+ name: swift-render-check\\n+ --dry-run 支持预览\\n+ <!-- smartflow-asset: sf_skill_1 -->",
          "canWrite": true,
          "targetOptions": [
            {
              "id": "vigil:skill:global",
              "label": "托管可执行脚本（带 --dry-run）",
              "exportKind": "l2_skill",
              "targetPath": "/Users/dev/.vigil/skills/swift-render-check/SKILL.md",
              "displayTargetPath": "~/.vigil/skills/swift-render-check/SKILL.md",
              "writeMode": "create",
              "draftContent": "---\\nname: swift-render-check\\n---",
              "previewDiff": "+ name: swift-render-check",
              "canWrite": true
            }
          ],
          "hitCount": 4,
          "distinctSessionCount": 3,
          "totalFollowupTokens": 900,
          "confidence": 0.89,
          "latestAt": 1759260600000,
          "evidences": [
            { "id": "ev-skill-1", "timestamp": 1759260550000, "quote": "每次改完都要跑 swift test 顺便检查 blur" }
          ]
        }
        """

        let candidate = try JSONDecoder().decode(AssetCandidate.self, from: Data(json.utf8))
        XCTAssertEqual(candidate.id, "sf_skill_1")
        XCTAssertEqual(candidate.exportKind, .l2Skill)
        XCTAssertEqual(candidate.writeMode, .create)
        XCTAssertEqual(candidate.scope, "global")
        XCTAssertTrue(candidate.canWrite)
        XCTAssertTrue(candidate.precomputedL3HookLines.isEmpty)
        XCTAssertEqual(candidate.precomputedCleanedDiffLines, [
            "+ name: swift-render-check",
            "+ --dry-run 支持预览",
        ])
        XCTAssertEqual(candidate.targetOptions?.count, 1)
        XCTAssertEqual(candidate.targetOptions?.first?.exportKind, .l2Skill)
        XCTAssertEqual(candidate.targetOptions?.first?.writeMode, .create)
        XCTAssertEqual(candidate.evidences.count, 1)
    }

    // MARK: - 按需 AI 复核与四分流闭环协议

    func testDecodesAssetAiReviewAndResultAndCandidateWithEmbeddedReview() throws {
        let reviewJson = """
        {
          "type": "asset_ai_review_result",
          "candidateId": "cand-ai-1",
          "ok": true,
          "ts": 1759260900000,
          "review": {
            "candidateId": "cand-ai-1",
            "sourceDigest": "sha256:abc123",
            "modelId": "deepseek-v4.1-flash",
            "verdict": "narrow_scope",
            "summary": "当前规则对全仓库生效过宽，建议仅针对 Java 源码目录并放行单测。",
            "risks": ["可能误伤测试夹具中的示例代码"],
            "coveredBy": {
              "filePath": "~/.vigil/handbook/projects/demo/rules.md",
              "excerpt": "禁止在业务代码中使用静态 Util"
            },
            "proposals": [
              {
                "id": "prop-1",
                "label": "只拦生产代码",
                "exportKind": "l3_hook",
                "title": "禁止业务目录新增静态 Util 类",
                "draftContent": "{\\"kind\\":\\"codeRule\\",\\"rule\\":{\\"id\\":\\"no-util\\",\\"files\\":[\\"src/main/**/*.java\\"],\\"forbidPattern\\":\\"static class\\",\\"severity\\":\\"red\\",\\"reason\\":\\"请使用 Spring Bean 注入\\"}}",
                "targetOptionId": "vigil:policy:project",
                "previewExamples": [
                  { "input": "src/main/java/DateUtil.java: public static class DateUtil", "outcome": "block" },
                  { "input": "src/test/java/TestUtil.java: static class Helper", "outcome": "allow" }
                ]
              }
            ],
            "reviewedAt": 1759260900000
          }
        }
        """

        let message = try decode(reviewJson)
        guard case let .assetAiReviewResult(candidateId, ok, reviewOpt, error, ts) = message else {
            return XCTFail("expected .assetAiReviewResult, got \(message)")
        }
        XCTAssertEqual(candidateId, "cand-ai-1")
        XCTAssertTrue(ok)
        XCTAssertNil(error)
        XCTAssertEqual(ts, 1_759_260_900_000)

        let review = try XCTUnwrap(reviewOpt)
        XCTAssertEqual(review.sourceDigest, "sha256:abc123")
        XCTAssertEqual(review.modelId, "deepseek-v4.1-flash")
        XCTAssertEqual(review.verdict, .narrowScope)
        XCTAssertEqual(review.risks, ["可能误伤测试夹具中的示例代码"])
        XCTAssertEqual(review.coveredBy?.filePath, "~/.vigil/handbook/projects/demo/rules.md")
        XCTAssertEqual(review.proposals.count, 1)
        XCTAssertEqual(review.proposals.first?.exportKind, .l3Hook)
        XCTAssertEqual(review.proposals.first?.previewExamples?.count, 2)
        XCTAssertEqual(review.proposals.first?.previewExamples?.first?.outcome, "block")

        // 未知 verdict 回落 .narrowScope，失败帧正确携带 error
        let unknownVerdict = try JSONDecoder().decode(AssetReviewVerdict.self, from: Data(#""future_verdict""#.utf8))
        XCTAssertEqual(unknownVerdict, .narrowScope)

        let failedMsg = try decode(#"{"type":"asset_ai_review_result","candidateId":"cand-ai-2","ok":false,"error":"LLM 请求超时","ts":123}"#)
        guard case let .assetAiReviewResult(errId, errOk, errReview, errText, _) = failedMsg else {
            return XCTFail("expected failed .assetAiReviewResult")
        }
        XCTAssertEqual(errId, "cand-ai-2")
        XCTAssertFalse(errOk)
        XCTAssertNil(errReview)
        XCTAssertEqual(errText, "LLM 请求超时")

        // AssetCandidate 携带 sourceDigest 与 aiReview
        let candidateJson = """
        {
          "id": "cand-ai-1",
          "fingerprint": "fp-ai-1",
          "projectName": "demo",
          "title": "禁止静态 Util",
          "draftContent": "禁止 static class",
          "targetPath": "/tmp/rules.md",
          "displayTargetPath": "~/.vigil/rules.md",
          "canWrite": true,
          "sourceDigest": "sha256:abc123",
          "aiReview": {
            "candidateId": "cand-ai-1",
            "sourceDigest": "sha256:abc123",
            "modelId": "deepseek-v4.1-flash",
            "verdict": "promote",
            "summary": "规则清晰可直接落地",
            "risks": [],
            "proposals": [],
            "reviewedAt": 1759260905000
          }
        }
        """
        let candidate = try JSONDecoder().decode(AssetCandidate.self, from: Data(candidateJson.utf8))
        XCTAssertEqual(candidate.sourceDigest, "sha256:abc123")
        XCTAssertEqual(candidate.aiReview?.verdict, .promote)
        XCTAssertEqual(candidate.aiReview?.summary, "规则清晰可直接落地")
    }

    func testEncodesAssetAiReviewRefineAndExtendedDecisionMessages() throws {
        let reviewObj = try jsonObject(.assetAiReview(candidateId: "cand-1", force: true))
        XCTAssertEqual(reviewObj["type"] as? String, "asset_ai_review")
        XCTAssertEqual(reviewObj["candidateId"] as? String, "cand-1")
        XCTAssertEqual(reviewObj["force"] as? Bool, true)

        let refineObj = try jsonObject(
            .assetAiRefine(
                candidateId: "cand-1",
                instruction: "只拦截 Java Util，放行单测",
                currentTitle: "原标题",
                currentDraft: "原正文",
                currentExportKind: .l3Hook
            )
        )
        XCTAssertEqual(refineObj["type"] as? String, "asset_ai_refine")
        XCTAssertEqual(refineObj["candidateId"] as? String, "cand-1")
        XCTAssertEqual(refineObj["instruction"] as? String, "只拦截 Java Util，放行单测")
        XCTAssertEqual(refineObj["currentTitle"] as? String, "原标题")
        XCTAssertEqual(refineObj["currentDraft"] as? String, "原正文")
        XCTAssertEqual(refineObj["currentExportKind"] as? String, "l3_hook")

        let overrideDecisionObj = try jsonObject(
            .assetDecision(
                AssetDecisionRequest(
                    candidateId: "cand-1",
                    action: .promote,
                    targetOptionId: "vigil:policy:project",
                    overrideDraft: AssetOverrideDraft(
                        title: "修订后标题",
                        draftContent: "修订后正文",
                        exportKind: .l1Rule,
                        origin: "ai_refined"
                    ),
                    dismissReason: nil
                )
            )
        )
        XCTAssertEqual(overrideDecisionObj["type"] as? String, "asset_decision")
        let decisionDict = try XCTUnwrap(overrideDecisionObj["decision"] as? [String: Any])
        XCTAssertEqual(decisionDict["action"] as? String, "promote")
        XCTAssertEqual(decisionDict["targetOptionId"] as? String, "vigil:policy:project")
        let overrideDict = try XCTUnwrap(decisionDict["overrideDraft"] as? [String: Any])
        XCTAssertEqual(overrideDict["title"] as? String, "修订后标题")
        XCTAssertEqual(overrideDict["draftContent"] as? String, "修订后正文")
        XCTAssertEqual(overrideDict["exportKind"] as? String, "l1_rule")
        XCTAssertEqual(overrideDict["origin"] as? String, "ai_refined")

        let archiveDecisionObj = try jsonObject(
            .assetDecision(
                AssetDecisionRequest(
                    candidateId: "cand-2",
                    action: .archiveCovered,
                    targetOptionId: nil,
                    overrideDraft: nil,
                    dismissReason: .covered
                )
            )
        )
        let archiveDict = try XCTUnwrap(archiveDecisionObj["decision"] as? [String: Any])
        XCTAssertEqual(archiveDict["action"] as? String, "archive_covered")
        XCTAssertEqual(archiveDict["dismissReason"] as? String, "covered")
    }

    // MARK: - WaveSubtasksSection 去重与裸 UUID 过滤兜底

    func testFilteredSubagentsConsumesMatchedWorkersOneToOneAndDeduplicatesIds() throws {
        let workersJson = """
        [
          {
            "sessionId": "90b024df-a8a1-4993-8f5e-d937082eb645",
            "agentType": "pi",
            "role": "worker",
            "roleTitle": "SwiftUI 卡面重构",
            "promptSnippet": "重构波次子任务区块",
            "liveState": "executing_tool",
            "isRunning": true,
            "health": "healthy",
            "evidenceLevel": "unverified_mutation",
            "startedAt": 1759260400000
          },
          {
            "sessionId": "ab12cd34-ef56-4789-9abc-1234567890ef",
            "agentType": "pi",
            "role": "worker",
            "roleTitle": "后端协议",
            "promptSnippet": "补齐字段",
            "liveState": "idle",
            "isRunning": false,
            "health": "healthy",
            "evidenceLevel": "verified_pass",
            "startedAt": 1759260401000
          },
          {
            "sessionId": "cd56ef78",
            "agentType": "pi",
            "role": "worker",
            "roleTitle": "Code Reviewer",
            "promptSnippet": "交叉审查",
            "liveState": "idle",
            "isRunning": false,
            "health": "healthy",
            "evidenceLevel": "verified_pass",
            "startedAt": 1759260402000
          }
        ]
        """
        let subagentsJson = """
        [
          {
            "id": " 90B024DF-A8A1-4993-8F5E-D937082EB645 ",
            "name": "完全不同的展示名",
            "taskSnippet": "同 sessionId 精确抵消",
            "status": "running",
            "startedAt": 1759260400000
          },
          {
            "id": "ab12cd34",
            "name": "短前缀匹配",
            "taskSnippet": "8 字符前缀抵消长 sessionId",
            "status": "done",
            "startedAt": 1759260401000
          },
          {
            "id": "cd56ef78-9999-4000-8000-111122223333",
            "name": "反向前缀匹配",
            "taskSnippet": "长 id 抵消 8 字符 sessionId",
            "status": "done",
            "startedAt": 1759260402000
          },
          {
            "id": "ab12cd3",
            "name": "不足 8 字符前缀",
            "taskSnippet": "不应按前缀抵消",
            "status": "running",
            "startedAt": 1759260403000
          }
        ]
        """
        let workers = try JSONDecoder().decode([WaveWorkerSummary].self, from: Data(workersJson.utf8))
        let subagents = try JSONDecoder().decode([SubagentActivity].self, from: Data(subagentsJson.utf8))

        let filtered = WaveSubtasksSection.filteredSubagents(subagents, against: workers)
        XCTAssertEqual(filtered.map(\.id), ["ab12cd3"])

        // 即使 worker 未被消费，不足 8 字符前缀也不会误抵消；同时验证 "子任务" 通用名不参与名称抵消。
        let unconsumedWorkerJson = """
        [
          {
            "sessionId": "ab12cd34-ef56-4789-9abc-1234567890ef",
            "agentType": "pi",
            "role": "worker",
            "roleTitle": "子任务",
            "promptSnippet": "测试短前缀与通用名边界",
            "liveState": "idle",
            "isRunning": false,
            "health": "healthy",
            "evidenceLevel": "verified_pass",
            "startedAt": 1759260400000
          }
        ]
        """
        let boundarySubagentsJson = """
        [
          {
            "id": "ab12cd3",
            "name": "子任务",
            "taskSnippet": "短前缀与通用占位名均保留",
            "status": "running",
            "startedAt": 1759260400000
          }
        ]
        """
        let unconsumedWorkers = try JSONDecoder().decode([WaveWorkerSummary].self, from: Data(unconsumedWorkerJson.utf8))
        let boundarySubagents = try JSONDecoder().decode([SubagentActivity].self, from: Data(boundarySubagentsJson.utf8))
        XCTAssertEqual(
            WaveSubtasksSection.filteredSubagents(boundarySubagents, against: unconsumedWorkers).map(\.id),
            ["ab12cd3"]
        )

        // 同名 roleTitle 按 1 对 1 抵消：2 个同名 tool-call 配 1 个 worker 时保留第 2 个，不误删。
        let singleRoleWorkerJson = """
        [
          {
            "sessionId": "pi-worker-role-1",
            "agentType": "pi",
            "role": "worker",
            "roleTitle": "Code Reviewer",
            "promptSnippet": "单测审查",
            "liveState": "executing_tool",
            "isRunning": true,
            "health": "healthy",
            "evidenceLevel": "static_only",
            "startedAt": 1759260400000
          },
          {
            "sessionId": "pi-worker-generic",
            "agentType": "pi",
            "role": "worker",
            "roleTitle": "并行子任务",
            "promptSnippet": "通用占位名不应参与名称抵消",
            "liveState": "idle",
            "isRunning": false,
            "health": "healthy",
            "evidenceLevel": "verified_pass",
            "startedAt": 1759260401000
          }
        ]
        """
        let duplicateRoleSubagentsJson = """
        [
          {
            "id": "call-role-1",
            "name": "  code reviewer ",
            "taskSnippet": "第 1 组审查",
            "status": "done",
            "startedAt": 1759260400000
          },
          {
            "id": "call-role-2",
            "name": "Code Reviewer",
            "taskSnippet": "第 2 组审查",
            "status": "running",
            "startedAt": 1759260401000
          },
          {
            "id": "call-generic",
            "name": "并行子任务",
            "taskSnippet": "占位标题保留",
            "status": "running",
            "startedAt": 1759260402000
          }
        ]
        """
        let roleWorkers = try JSONDecoder().decode([WaveWorkerSummary].self, from: Data(singleRoleWorkerJson.utf8))
        let roleSubagents = try JSONDecoder().decode([SubagentActivity].self, from: Data(duplicateRoleSubagentsJson.utf8))

        let roleFiltered = WaveSubtasksSection.filteredSubagents(roleSubagents, against: roleWorkers)
        XCTAssertEqual(roleFiltered.map(\.id), ["call-role-2", "call-generic"])
    }

    func testFilteredSubagentsSkipsBareUuidRowsAndPreservesRealSubagents() throws {
        let subagentsJson = """
        [
          {
            "id": "poll-1",
            "name": "90b024df-a8a1-4993-8f5e-d937082eb645",
            "taskSnippet": "",
            "status": "running",
            "startedAt": 1759260400000
          },
          {
            "id": "poll-2",
            "name": " 90B024DF-A8A1-4993-8F5E-D937082EB645 ",
            "taskSnippet": "90b024df-a8a1-4993-8f5e-d937082eb645",
            "status": "done",
            "startedAt": 1759260401000
          },
          {
            "id": "real-task-with-uuid-name",
            "name": "90b024df-a8a1-4993-8f5e-d937082eb645",
            "taskSnippet": "检查协议解码边界",
            "status": "running",
            "startedAt": 1759260402000
          },
          {
            "id": "real-named-subagent",
            "name": "协议单测补充",
            "taskSnippet": "",
            "status": "done",
            "startedAt": 1759260403000
          }
        ]
        """
        let subagents = try JSONDecoder().decode([SubagentActivity].self, from: Data(subagentsJson.utf8))

        let filteredWithoutWorkers = WaveSubtasksSection.filteredSubagents(subagents, against: [])
        XCTAssertEqual(
            filteredWithoutWorkers.map(\.id),
            ["real-task-with-uuid-name", "real-named-subagent"]
        )
    }

    func testDecodesAgentSourceStatusWithAndWithoutAdapterHealth() throws {
        let json = """
        {
          "type": "agent_sources_update",
          "agentSources": [
            {
              "id": "claude-code",
              "monitoringEnabled": true,
              "detectedOnDisk": true,
              "activeSessionCount": 1,
              "hookSupported": true,
              "hookInstalled": true,
              "adapterHealth": {
                "state": "schema_mismatch",
                "code": "LOG_SCHEMA_CHANGED",
                "message": "日志格式与预期不符，部分指标可能无法解析",
                "consecutiveFailures": 3,
                "lastHealthyAt": 1759260700000,
                "degradedSince": 1759260710000
              }
            },
            {
              "id": "antigravity",
              "monitoringEnabled": true,
              "detectedOnDisk": true,
              "activeSessionCount": 0,
              "hookSupported": true,
              "hookInstalled": true,
              "adapterHealth": {
                "state": "permission_denied",
                "code": "AX_PERMISSION_DENIED",
                "message": "辅助功能权限未生效",
                "consecutiveFailures": 1
              }
            },
            {
              "id": "codex",
              "monitoringEnabled": true,
              "detectedOnDisk": true,
              "activeSessionCount": 0,
              "hookSupported": true,
              "hookInstalled": false,
              "adapterHealth": {
                "state": "degraded",
                "consecutiveFailures": 2
              }
            },
            {
              "id": "pi",
              "monitoringEnabled": true,
              "detectedOnDisk": true,
              "activeSessionCount": 0,
              "hookSupported": true,
              "hookInstalled": true,
              "adapterHealth": {
                "state": "healthy",
                "consecutiveFailures": 0,
                "lastHealthyAt": 1759260715000
              }
            },
            {
              "id": "workbuddy",
              "monitoringEnabled": true,
              "detectedOnDisk": true,
              "activeSessionCount": 0,
              "hookSupported": true,
              "hookInstalled": false,
              "adapterHealth": {
                "state": "unknown_future_state"
              }
            },
            {
              "id": "dsh",
              "monitoringEnabled": true,
              "detectedOnDisk": false,
              "activeSessionCount": 0,
              "hookSupported": true,
              "hookInstalled": false
            }
          ],
          "ts": 1759260720000
        }
        """

        let message = try decode(json)
        guard case let .agentSourcesUpdate(sources, _, _) = message else {
            return XCTFail("expected .agentSourcesUpdate, got \(message)")
        }
        XCTAssertEqual(sources.count, 6)

        let claudeHealth = try XCTUnwrap(sources[0].adapterHealth)
        XCTAssertEqual(claudeHealth.state, .schemaMismatch)
        XCTAssertTrue(claudeHealth.isDegraded)
        XCTAssertEqual(claudeHealth.code, "LOG_SCHEMA_CHANGED")
        XCTAssertEqual(claudeHealth.message, "日志格式与预期不符，部分指标可能无法解析")
        XCTAssertEqual(claudeHealth.consecutiveFailures, 3)
        XCTAssertEqual(claudeHealth.lastHealthyAt, 1_759_260_700_000)
        XCTAssertEqual(claudeHealth.degradedSince, 1_759_260_710_000)

        let agyHealth = try XCTUnwrap(sources[1].adapterHealth)
        XCTAssertEqual(agyHealth.state, .permissionDenied)
        XCTAssertTrue(agyHealth.isDegraded)
        XCTAssertEqual(agyHealth.code, "AX_PERMISSION_DENIED")
        XCTAssertEqual(agyHealth.consecutiveFailures, 1)

        let codexHealth = try XCTUnwrap(sources[2].adapterHealth)
        XCTAssertEqual(codexHealth.state, .degraded)
        XCTAssertTrue(codexHealth.isDegraded)
        XCTAssertEqual(codexHealth.consecutiveFailures, 2)
        XCTAssertNil(codexHealth.code)

        let piHealth = try XCTUnwrap(sources[3].adapterHealth)
        XCTAssertEqual(piHealth.state, .healthy)
        XCTAssertFalse(piHealth.isDegraded)
        XCTAssertEqual(piHealth.consecutiveFailures, 0)

        // 未知状态与缺失计数字段容错降级
        let unknownHealth = try XCTUnwrap(sources[4].adapterHealth)
        XCTAssertEqual(unknownHealth.state, .degraded)
        XCTAssertTrue(unknownHealth.isDegraded)
        XCTAssertEqual(unknownHealth.consecutiveFailures, 0)

        // 无 adapterHealth 字段向后兼容为 nil
        XCTAssertNil(sources[5].adapterHealth)
    }

    // MARK: - Helpers

    private func decode(_ json: String) throws -> IpcServerMessage {
        try JSONDecoder().decode(IpcServerMessage.self, from: Data(json.utf8))
    }

    private func jsonObject(_ message: IpcClientMessage) throws -> [String: Any] {
        let data = try JSONEncoder().encode(message)
        let object = try JSONSerialization.jsonObject(with: data)
        return try XCTUnwrap(object as? [String: Any])
    }
}

// ============================================================================
// Fixtures — captured shape of real daemon frames.
// ============================================================================

private enum Fixtures {

    /// `{"type":"session_update", ...}` on the streaming hot path.
    static let sessionUpdate = """
    {
      "type": "session_update",
      "session": {
        "sessionId": "pi-1759260000000-abc123",
        "agentType": "pi",
        "cwd": "/Users/dev/work/agentBuild",
        "projectName": "agentBuild",
        "sourcePath": "/Users/dev/.pi/agent/sessions/abc123.jsonl",
        "isActive": true,
        "lastActivityAt": 1759260130000,
        "liveState": "executing_tool",
        "headline": "补齐 stalled 会话复活用例",
        "activeTool": {
          "callId": "call_43",
          "toolName": "bash",
          "startedAt": 1759260129000,
          "detail": "npx vitest run tests/live-daemon.test.ts"
        },
        "projection": {
          "sessionId": "pi-1759260000000-abc123",
          "agentType": "pi",
          "cwd": "/Users/dev/work/agentBuild",
          "lifecycleState": "executing_tool",
          "health": "watch",
          "currentTurnPrompt": "把 daemon 的会话合并逻辑改成双索引",
          "episodes": [
            {
              "id": "ep-1",
              "turnIndex": 3,
              "phase": "verifying",
              "startedAt": 1759260088000,
              "endedAt": 1759260130000,
              "factIds": ["f-1", "f-2"],
              "actionCount": 9,
              "toolsUsed": {"edit": 1, "bash": 4},
              "evidenceLevel": "verified_pass",
              "touchedFiles": ["tests/live-daemon.test.ts"],
              "inspectedFiles": ["src/app/live-daemon.ts"],
              "probeCount": 0,
              "verifyPassCount": 5,
              "verifyFailCount": 0,
              "mutationCount": 1,
              "ruleAlerts": []
            }
          ],
          "alerts": [
            {
              "id": "alert-1",
              "code": "edit_without_verify",
              "severity": "alert",
              "episodeId": "ep-1",
              "title": "连续修改未验证",
              "detail": "2 次 mutation 后没有 probe/verify",
              "factIds": ["f-1"],
              "metricValue": 2,
              "threshold": 1,
              "detectedAt": 1759260100000
            },
            {
              "id": "alert-0",
              "code": "long_thinking",
              "severity": "watch",
              "episodeId": "ep-1",
              "title": "长时间思考",
              "detail": "单次 thinking 超过 90s",
              "factIds": ["f-0"],
              "metricValue": 95,
              "threshold": 90,
              "detectedAt": 1759260050000,
              "resolved": true
            }
          ],
          "annotations": [
            {
              "id": "ann-1",
              "targetEpisodeId": "ep-1",
              "verdict": "grounded_progress",
              "confidence": "high",
              "citedFactIds": ["f-1", "f-2"],
              "verificationStatus": "accepted",
              "stageTitle": "补齐 stalled 回归用例",
              "whatChanged": "新增 JSONL 事实复活 stalled 会话的用例",
              "decisionNote": "复用 handleBatch 的既有复活分支，不新增状态机",
              "oneLineSummary": "补测试，未改产品代码",
              "steeringPrompt": "stalled 复活只应发生在收到新 JSONL 事实时，请确认没有对 waiting_user 误判。",
              "createdAt": 1759260131000
            }
          ],
          "summary": {
            "totalTurns": 3,
            "totalFacts": 48,
            "totalActions": 21,
            "totalMutations": 3,
            "totalVerifies": 5,
            "verifyPassCount": 5,
            "verifyFailCount": 0,
            "probeCount": 1,
            "errorCount": 0,
            "compactionCount": 0,
            "uniqueTouchedFiles": ["src/app/live-daemon.ts", "tests/live-daemon.test.ts"],
            "durationMs": 542000,
            "unverifiedMutationsRemaining": 1
          },
          "pendingL2Triggers": []
        }
      },
      "ts": 1759260130000
    }
    """

    /// Primary session embedded in the broadcast snapshot.
    static let primarySession = """
    {
      "sessionId": "pi-1759260000000-abc123",
      "agentType": "pi",
      "cwd": "/Users/dev/work/agentBuild",
      "projectName": "agentBuild",
      "sourcePath": "/Users/dev/.pi/agent/sessions/abc123.jsonl",
      "isActive": true,
      "lastActivityAt": 1759260120000,
      "liveState": "executing_tool",
      "headline": "重构 LiveDaemon 会话合并逻辑",
      "activeTool": {
        "callId": "call_42",
        "toolName": "edit",
        "startedAt": 1759260110000,
        "detail": "src/app/live-daemon.ts"
      },
      "projection": {
        "sessionId": "pi-1759260000000-abc123",
        "agentType": "pi",
        "cwd": "/Users/dev/work/agentBuild",
        "lifecycleState": "executing_tool",
        "health": "watch",
        "currentTurnPrompt": "把 daemon 的会话合并逻辑改成双索引",
        "episodes": [
          {
            "id": "ep-1",
            "turnIndex": 3,
            "phase": "mutating",
            "startedAt": 1759260088000,
            "factIds": ["f-1", "f-2"],
            "actionCount": 7,
            "toolsUsed": {"edit": 2, "read": 3},
            "evidenceLevel": "unverified_mutation",
            "touchedFiles": ["src/app/live-daemon.ts"],
            "inspectedFiles": ["src/ports/live.ts"],
            "probeCount": 0,
            "verifyPassCount": 0,
            "verifyFailCount": 0,
            "mutationCount": 2,
            "ruleAlerts": []
          }
        ],
        "alerts": [
          {
            "id": "alert-1",
            "code": "edit_without_verify",
            "severity": "alert",
            "episodeId": "ep-1",
            "title": "连续修改未验证",
            "detail": "2 次 mutation 后没有 probe/verify",
            "factIds": ["f-1"],
            "metricValue": 2,
            "threshold": 1,
            "detectedAt": 1759260100000
          },
          {
            "id": "alert-0",
            "code": "long_thinking",
            "severity": "watch",
            "episodeId": "ep-1",
            "title": "长时间思考",
            "detail": "单次 thinking 超过 90s",
            "factIds": ["f-0"],
            "metricValue": 95,
            "threshold": 90,
            "detectedAt": 1759260050000,
            "resolved": true
          }
        ],
        "annotations": [
          {
            "id": "ann-1",
            "targetEpisodeId": "ep-1",
            "verdict": "grounded_progress",
            "confidence": "medium",
            "citedFactIds": ["f-1"],
            "verificationStatus": "accepted",
            "stageTitle": "重写会话合并索引",
            "whatChanged": "用别名表 + sourcePath 双索引替换旧的线性扫描",
            "decisionNote": "保留 Beacon 会话身份优先于 JSONL 会话",
            "oneLineSummary": "正在重构会话合并",
            "createdAt": 1759260115000
          }
        ],
        "summary": {
          "totalTurns": 3,
          "totalFacts": 48,
          "totalActions": 19,
          "totalMutations": 2,
          "totalVerifies": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "probeCount": 0,
          "errorCount": 1,
          "compactionCount": 0,
          "uniqueTouchedFiles": ["src/app/live-daemon.ts", "src/app/cli.ts"],
          "durationMs": 512000,
          "unverifiedMutationsRemaining": 2
        },
        "pendingL2Triggers": []
      }
    }
    """

    /// Sub-agent session (parentSessionId set) — drives the nested notch row.
    static let secondarySession = """
    {
      "sessionId": "pi-1759260000000-def456",
      "agentType": "pi",
      "cwd": "/Users/dev/work/agentBuild",
      "projectName": "agentBuild",
      "parentSessionId": "pi-1759260000000-abc123",
      "subagentType": "explore",
      "isActive": true,
      "lastActivityAt": 1759260115000,
      "liveState": "waiting_user",
      "headline": "等待确认：是否删除旧快照文件",
      "waitingPrompt": "允许删除 3 个过期快照？",
      "projection": {
        "sessionId": "pi-1759260000000-def456",
        "agentType": "pi",
        "cwd": "/Users/dev/work/agentBuild",
        "lifecycleState": "waiting_user",
        "health": "healthy",
        "currentTurnPrompt": "清理过期的 build 快照",
        "episodes": [],
        "alerts": [],
        "annotations": [],
        "summary": {
          "totalTurns": 0,
          "totalFacts": 0,
          "totalActions": 0,
          "totalMutations": 0,
          "totalVerifies": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "probeCount": 0,
          "errorCount": 0,
          "compactionCount": 0,
          "uniqueTouchedFiles": [],
          "durationMs": 0,
          "unverifiedMutationsRemaining": 0
        },
        "pendingL2Triggers": []
      }
    }
    """

    static let snapshot = """
    {
      "type": "snapshot",
      "sessions": [
        \(primarySession),
        \(secondarySession)
      ],
      "ts": 1759260125000
    }
    """

    // MARK: - v0.2 帧（轮次投影 + 干预建议 + LLM 用量）

    static let v2Session = """
    {
      "sessionId": "pi-1759260000000-v2",
      "agentType": "pi",
      "cwd": "/Users/dev/work/agentBuild",
      "projectName": "agentBuild",
      "sourcePath": "/Users/dev/.pi/agent/sessions/v2.jsonl",
      "isActive": true,
      "lastActivityAt": 1759260330000,
      "liveState": "executing_tool",
      "headline": "调整日历弹窗样式并截图确认",
      "activeTool": {
        "callId": "call_50",
        "toolName": "bash",
        "startedAt": 1759260328000,
        "detail": "npm run build"
      },
      "projection": {
        "sessionId": "pi-1759260000000-v2",
        "agentType": "pi",
        "cwd": "/Users/dev/work/agentBuild",
        "lifecycleState": "executing_tool",
        "health": "watch",
        "currentTurnPrompt": "调整日历弹窗样式并截图确认",
        "episodes": [],
        "turns": [
          {
            "id": "turn-7",
            "turnIndex": 6,
            "userPrompt": "把 DiffTable 换成任意日期区间",
            "startedAt": 1759260257000,
            "endedAt": 1759260320000,
            "isRunning": false,
            "dominantPhase": "mutating",
            "evidenceLevel": "unverified_mutation",
            "microSteps": [
              {
                "phase": "exploring",
                "actionCount": 4,
                "verifyPassCount": 0,
                "verifyFailCount": 0,
                "mutationCount": 0,
                "probeCount": 0
              },
              {
                "phase": "mutating",
                "actionCount": 8,
                "verifyPassCount": 0,
                "verifyFailCount": 0,
                "mutationCount": 3,
                "probeCount": 0
              }
            ],
            "episodeIds": ["ep-7"],
            "representativeEpisodeId": "ep-7",
            "actionCount": 12,
            "mutationCount": 3,
            "verifyPassCount": 0,
            "verifyFailCount": 0,
            "probeCount": 0,
            "toolsUsed": {"read": 4, "edit": 3},
            "touchedFiles": ["src/views/DiffTable.jsx"],
            "inspectedFiles": ["src/views/Index.jsx"],
            "activeAlertCount": 1,
            "contentHash": "sha256:turn7"
          },
          {
            "id": "turn-8",
            "turnIndex": 7,
            "userPrompt": "调整日历弹窗样式并截图确认",
            "startedAt": 1759260330000,
            "isRunning": true,
            "dominantPhase": "verifying",
            "evidenceLevel": "verified_pass",
            "microSteps": [
              {
                "phase": "exploring",
                "actionCount": 4,
                "verifyPassCount": 0,
                "verifyFailCount": 0,
                "mutationCount": 0,
                "probeCount": 0
              },
              {
                "phase": "mutating",
                "actionCount": 8,
                "verifyPassCount": 0,
                "verifyFailCount": 0,
                "mutationCount": 5,
                "probeCount": 0
              },
              {
                "phase": "verifying",
                "actionCount": 2,
                "verifyPassCount": 2,
                "verifyFailCount": 0,
                "mutationCount": 0,
                "probeCount": 1
              }
            ],
            "episodeIds": ["ep-8"],
            "representativeEpisodeId": "ep-8",
            "actionCount": 14,
            "mutationCount": 5,
            "verifyPassCount": 2,
            "verifyFailCount": 0,
            "probeCount": 1,
            "toolsUsed": {"edit": 5, "bash": 2, "read": 3},
            "touchedFiles": ["src/views/Calendar.jsx"],
            "inspectedFiles": ["src/views/DateRangeField.jsx"],
            "activeAlertCount": 0,
            "contentHash": "sha256:turn8"
          }
        ],
        "alerts": [],
        "steeringGuidance": {
          "decision": "intervene",
          "headline": "连续 3 次修改仍未验证，先让 Agent 跑一次构建",
          "detail": "最近一轮只改代码没有验证，风险在累积。",
          "recommendedAction": "插入一条指令：先 npm run build，再继续调整样式。",
          "steeringPrompt": "请先运行 npm run build 确认没有编译错误，再继续改日历样式。",
          "relatedTurnId": "turn-8",
          "relatedEpisodeId": "ep-8",
          "alertCodes": ["unverified_mutation_streak"]
        },
        "annotations": [
          {
            "id": "ann-7",
            "targetEpisodeId": "ep-7",
            "verdict": "grounded_progress",
            "confidence": "high",
            "citedFactIds": ["f-7"],
            "verificationStatus": "accepted",
            "stageTitle": "迁移任意区间筛选",
            "oneLineSummary": "换掉固定窗口",
            "createdAt": 1759260321000
          },
          {
            "id": "ann-8",
            "targetEpisodeId": "ep-8",
            "targetTurnId": "turn-8",
            "contentHash": "sha256:turn8",
            "cacheHit": true,
            "verdict": "grounded_progress",
            "confidence": "high",
            "citedFactIds": ["f-8"],
            "verificationStatus": "accepted",
            "stageTitle": "补齐轮次级叙事",
            "whatChanged": "新增轮次级投影与胶囊轨迹",
            "decisionNote": "保留阶段卡片作为回落",
            "oneLineSummary": "补齐轮次级叙事",
            "createdAt": 1759260330000
          }
        ],
        "summary": {
          "totalTurns": 8,
          "totalFacts": 120,
          "totalActions": 96,
          "totalMutations": 21,
          "totalVerifies": 9,
          "verifyPassCount": 8,
          "verifyFailCount": 1,
          "probeCount": 3,
          "errorCount": 1,
          "compactionCount": 0,
          "uniqueTouchedFiles": ["src/views/Calendar.jsx", "src/views/DiffTable.jsx"],
          "durationMs": 1200000,
          "unverifiedMutationsRemaining": 1
        },
        "pendingL2Triggers": []
      }
    }
    """

    static let v2Snapshot = """
    {
      "type": "snapshot",
      "sessions": [
        \(v2Session)
      ],
      "llmUsage": {
        "model": "catpaw/deepseek-v4.1-flash",
        "remoteCalls": 3,
        "localCacheHits": 12,
        "degradedCalls": 1,
        "promptTokens": 1000,
        "completionTokens": 3200,
        "totalTokens": 4200,
        "promptCacheHitTokens": 680,
        "avgLatencyMs": 820,
        "lastCallAt": 1759260332000,
        "ledgerPath": "/Users/dev/.agentpulse/llm-usage.jsonl"
      },
      "ts": 1759260340000
    }
    """

    /// v0.5：带 workspaces + parallel_wave workers 的完整快照。
    static let v5Snapshot = """
    {
      "type": "snapshot",
      "sessions": [
        \(v2Session)
      ],
      "workspaces": [
        {
          "id": "agentBuild",
          "projectName": "agentBuild",
          "cwd": "/Users/dev/work/agentBuild",
          "agentTypes": ["pi", "gemini"],
          "primarySessionId": "pi-1759260000000-abc123",
          "isBusy": true,
          "activeWorkerCount": 2,
          "totalSessionCount": 3,
          "health": "watch",
          "lastActivityAt": 1759260345000,
          "headline": "灵动岛并行波次落地",
          "waves": [
            {
              "id": "wave-parallel-1",
              "mode": "parallel_wave",
              "title": "会话列表去重、灵动岛动效与高度自适应",
              "summary": "Tab 按项目去重落地，叠加 Logo 跳动与内容自适应高度。",
              "userPrompt": "You are a focused implementation worker.",
              "agentTypes": ["pi", "gemini"],
              "startedAt": 1759260300000,
              "isRunning": true,
              "runningWorkerCount": 1,
              "totalWorkerCount": 2,
              "health": "watch",
              "evidenceLevel": "unverified_mutation",
              "actionCount": 26,
              "mutationCount": 9,
              "verifyPassCount": 3,
              "verifyFailCount": 1,
              "touchedFiles": ["src/app/live-daemon.ts"],
              "inspectedFiles": ["src/domain/types.ts"],
              "primarySessionId": "pi-1759260000000-abc123",
              "dominantPhase": "mutating",
              "microSteps": [
                {"phase": "exploring", "actionCount": 6, "verifyPassCount": 0, "verifyFailCount": 0, "mutationCount": 0, "probeCount": 1},
                {"phase": "mutating", "actionCount": 12, "verifyPassCount": 0, "verifyFailCount": 0, "mutationCount": 9, "probeCount": 0}
              ],
              "workers": [
                {
                  "sessionId": "pi-worker-1",
                  "agentType": "pi",
                  "roleTitle": "会话去重",
                  "promptSnippet": "把重复的 agentBuild 折叠成一个项目 Tab",
                  "liveState": "thinking",
                  "isRunning": false,
                  "health": "healthy",
                  "evidenceLevel": "verified_pass",
                  "turnId": "turn-7",
                  "stageTitle": "项目级 Tab 去重",
                  "whatChanged": "按 cwd 折叠同名会话",
                  "startedAt": 1759260300000,
                  "endedAt": 1759260390000,
                  "actionCount": 18,
                  "mutationCount": 6,
                  "verifyPassCount": 3,
                  "verifyFailCount": 0,
                  "microSteps": [
                    {"phase": "mutating", "actionCount": 10, "verifyPassCount": 0, "verifyFailCount": 0, "mutationCount": 6, "probeCount": 0}
                  ],
                  "touchedFiles": ["src/app/live-daemon.ts"],
                  "inspectedFiles": [],
                  "cacheHit": true
                },
                {
                  "sessionId": "pi-worker-2",
                  "agentType": "gemini",
                  "roleTitle": "灵动岛动效",
                  "promptSnippet": "让 Logo 欢快跳动并收轻底部阴影",
                  "liveState": "executing_tool",
                  "isRunning": true,
                  "health": "watch",
                  "evidenceLevel": "unverified_mutation",
                  "turnId": "turn-8",
                  "stageTitle": "收轻展开态阴影",
                  "startedAt": 1759260330000,
                  "actionCount": 8,
                  "mutationCount": 3,
                  "verifyPassCount": 0,
                  "verifyFailCount": 1,
                  "microSteps": [
                    {"phase": "exploring", "actionCount": 2, "verifyPassCount": 0, "verifyFailCount": 0, "mutationCount": 0, "probeCount": 0},
                    {"phase": "verifying", "actionCount": 2, "verifyPassCount": 0, "verifyFailCount": 1, "mutationCount": 0, "probeCount": 0}
                  ],
                  "touchedFiles": ["macos/Sources/AgentPulseNotch/Views/NotchRootView.swift"],
                  "inspectedFiles": ["macos/Sources/AgentPulseNotch/Window/NotchGeometry.swift"]
                }
              ]
            },
            {
              "id": "wave-single-8",
              "mode": "single_turn",
              "title": "轮次级投影收敛",
              "summary": "补齐轮次批注与胶囊轨迹，旧阶段卡作为回落。",
              "userPrompt": "补齐轮次级叙事",
              "agentTypes": ["pi"],
              "startedAt": 1759260200000,
              "endedAt": 1759260320000,
              "isRunning": false,
              "runningWorkerCount": 0,
              "totalWorkerCount": 1,
              "health": "healthy",
              "evidenceLevel": "verified_pass",
              "actionCount": 16,
              "mutationCount": 4,
              "verifyPassCount": 2,
              "verifyFailCount": 0,
              "touchedFiles": ["src/domain/turn-projection.ts"],
              "inspectedFiles": [],
              "primarySessionId": "pi-1759260000000-abc123",
              "primaryTurnId": "turn-8",
              "turnNumber": 8,
              "dominantPhase": "verifying",
              "microSteps": [
                {"phase": "exploring", "actionCount": 3, "verifyPassCount": 0, "verifyFailCount": 0, "mutationCount": 0, "probeCount": 1},
                {"phase": "verifying", "actionCount": 2, "verifyPassCount": 2, "verifyFailCount": 0, "mutationCount": 0, "probeCount": 0}
              ],
              "workers": []
            }
          ]
        },
        {
          "id": "train-package-deep-analysis",
          "projectName": "train-package-deep-analysis",
          "cwd": "/Users/dev/work/train-package-deep-analysis",
          "agentTypes": ["pi"],
          "primarySessionId": "pi-1759260000000-def456",
          "isBusy": false,
          "activeWorkerCount": 0,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1759260100000,
          "headline": "火车票打包链路分析",
          "waves": []
        }
      ],
      "llmUsage": {
        "model": "catpaw/deepseek-v4.1-flash",
        "remoteCalls": 3,
        "localCacheHits": 12,
        "degradedCalls": 0,
        "promptTokens": 1000,
        "completionTokens": 3200,
        "totalTokens": 4200,
        "promptCacheHitTokens": 680,
        "avgLatencyMs": 820
      },
      "ts": 1759260350000
    }
    """

    static let v2SessionUpdate = """
    {
      "type": "session_update",
      "session": \(v2Session),
      "llmUsage": {
        "model": "catpaw/deepseek-v4.1-flash",
        "remoteCalls": 3,
        "localCacheHits": 12,
        "degradedCalls": 0,
        "promptTokens": 1000,
        "completionTokens": 3200,
        "totalTokens": 4200,
        "promptCacheHitTokens": 680,
        "avgLatencyMs": 820
      },
      "ts": 1759260341000
    }
    """

    // MARK: - v0.6 主从协作波次（orchestratorAgentType + worker.role）

    /// Antigravity（Gemini）主控 + 两个 Pi 子任务的并行波次（与 TS 后端 1:1）。
    static let orchestratedWave = """
    {
      "id": "wave-agy-1",
      "mode": "parallel_wave",
      "title": "灵动岛适配 Antigravity 主控与 Pi 子任务",
      "summary": "主控下发收起态 Logo、展开态波次卡与测试三路子任务。",
      "userPrompt": "把灵动岛适配 Gemini 主控 + Pi 子任务波次",
      "agentTypes": ["antigravity", "pi"],
      "orchestratorAgentType": "antigravity",
      "startedAt": 1759260400000,
      "isRunning": true,
      "runningWorkerCount": 2,
      "totalWorkerCount": 3,
      "health": "healthy",
      "evidenceLevel": "unverified_mutation",
      "actionCount": 30,
      "mutationCount": 8,
      "verifyPassCount": 1,
      "verifyFailCount": 0,
      "primarySessionId": "agy-1",
      "dominantPhase": "mutating",
      "workers": [
        {
          "sessionId": "agy-1",
          "agentType": "antigravity",
          "role": "orchestrator",
          "roleTitle": "Gemini 主控",
          "promptSnippet": "拆分三路子任务并汇总",
          "liveState": "thinking",
          "isRunning": true,
          "health": "healthy",
          "evidenceLevel": "static_only",
          "startedAt": 1759260400000,
          "actionCount": 6
        },
        {
          "sessionId": "pi-child-1",
          "agentType": "pi",
          "role": "worker",
          "roleTitle": "收起态 Gemini Logo",
          "promptSnippet": "左耳跳 Gemini 极光 Logo",
          "liveState": "executing_tool",
          "isRunning": true,
          "health": "healthy",
          "evidenceLevel": "unverified_mutation",
          "startedAt": 1759260401000,
          "actionCount": 12,
          "mutationCount": 4,
          "touchedFiles": ["macos/Sources/AgentPulseNotch/Views/CollapsedPillView.swift"]
        },
        {
          "sessionId": "pi-child-2",
          "agentType": "pi",
          "role": "worker",
          "roleTitle": "展开态主控波次卡",
          "promptSnippet": "文件夹里逐行列子任务",
          "liveState": "idle",
          "isRunning": false,
          "health": "healthy",
          "evidenceLevel": "verified_pass",
          "startedAt": 1759260402000,
          "endedAt": 1759260452000,
          "actionCount": 12,
          "mutationCount": 4,
          "touchedFiles": ["macos/Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift"]
        }
      ]
    }
    """

    // MARK: - v0.9 交互确认 / 问答（与 src/ports/live.ts 1:1）

    /// 命令权限确认：90s TTL，带着要执行的命令与原因。
    static let permissionPrompt = """
    {
      "type": "interaction_prompt",
      "request": {
        "requestId": "req-perm-1",
        "kind": "permission",
        "agentType": "pi",
        "sessionId": "pi-1759260000000-abc123",
        "cwd": "/Users/dev/work/agentBuild",
        "projectName": "agentBuild",
        "toolName": "bash",
        "createdAt": 1759260395000,
        "expiresAt": 1759260485000,
        "command": "rm -rf dist && npm run build",
        "reason": "构建产物需要重新生成"
      },
      "ts": 1759260400000
    }
    """

    /// 问答：第 1 题单选（选项带 `(Recommended)` 前缀）、第 2 题多选。
    static let questionPrompt = """
    {
      "type": "interaction_prompt",
      "request": {
        "requestId": "req-q-7",
        "kind": "question",
        "agentType": "antigravity",
        "sessionId": "agy-q-1",
        "cwd": "/Users/dev/work/tbms-orderdetail-boost",
        "projectName": "tbms-orderdetail-boost",
        "toolName": "ask_user",
        "createdAt": 1759260400000,
        "expiresAt": 1759260700000,
        "questions": [
          {
            "question": "用哪种方案改这个接口？",
            "options": [
              "新开一个专用接口",
              "(Recommended) 复用现有 batch 接口",
              "先不改接口，只在客户端兼容"
            ],
            "isMultiSelect": false
          },
          {
            "question": "提交前还要做哪些事？",
            "options": ["改单测", "补日志", "跑一次回归"],
            "isMultiSelect": true
          }
        ]
      },
      "ts": 1759260400500
    }
    """

    static let interactionResolved = """
    {
      "type": "interaction_resolved",
      "requestId": "req-perm-1",
      "action": "fallback_native",
      "ts": 1759260490000
    }
    """

    /// v0.9 兼容帧：daemon 直接回执最终结果。
    static let interactionResult = """
    {
      "type": "interaction_result",
      "response": {
        "requestId": "req-q-7",
        "action": "answer",
        "answers": [
          { "questionIndex": 0, "selectedOptions": ["(Recommended) 复用现有 batch 接口"] }
        ]
      },
      "ts": 1759260495000
    }
    """

    /// 重连 / 重放后的全量真源：待处理队列随快照一起下发。
    static let snapshotWithPendingInteractions = """
    {
      "type": "snapshot",
      "sessions": [],
      "pendingInteractions": [
        {
          "requestId": "req-perm-1",
          "kind": "permission",
          "agentType": "pi",
          "sessionId": "pi-1759260000000-abc123",
          "cwd": "/Users/dev/work/agentBuild",
          "projectName": "agentBuild",
          "toolName": "bash",
          "createdAt": 1759260395000,
          "expiresAt": 1759260485000,
          "command": "rm -rf dist && npm run build"
        },
        {
          "requestId": "req-q-7",
          "kind": "question",
          "agentType": "antigravity",
          "sessionId": "agy-q-1",
          "cwd": "/Users/dev/work/tbms-orderdetail-boost",
          "projectName": "tbms-orderdetail-boost",
          "toolName": "ask_user",
          "createdAt": 1759260400000,
          "expiresAt": 1759260700000,
          "questions": [
            {
              "question": "用哪种方案改这个接口？",
              "options": ["新开一个专用接口", "(Recommended) 复用现有 batch 接口"],
              "isMultiSelect": false
            }
          ]
        }
      ],
      "ts": 1759260405000
    }
    """

    func testHygieneDecisionAndSnoozeProtocolCodingRoundTripAndTolerantFallbacks() throws {
        let json = """
        {
          "sessionId": "sess-ssot-1",
          "level": "watch",
          "headline": "上下文水位偏高，建议 /compact 减负",
          "summary": "占用 456K/512K (89%)",
          "reasons": [
            {
              "code": "idle_cache_cold",
              "severity": "watch",
              "label": "长对话变冷",
              "detail": "缓存已冷"
            },
            {
              "code": "future_reason_xyz",
              "severity": "watch",
              "label": "未知原因",
              "detail": "未来新增原因"
            }
          ],
          "compactionCount": 4,
          "contextFillRatio": 0.89,
          "postCompactionFloorRatio": 0.10,
          "postCompactionFloorTokens": 49800,
          "sessionAgeHours": 4.8,
          "turnCount": 42,
          "lastPreCompactionTokens": 440000,
          "compactionRetentionRatio": 0.113,
          "prefixRetentionRatio": 0.994,
          "decision": {
            "decisionVersion": 1,
            "recommendedAction": "compact",
            "severity": "gentle",
            "guidanceTier": "compact_recoverable",
            "primaryReasonCode": "context_fill_high",
            "suppressedReason": "healthy",
            "reclaimableTokens": 405880,
            "effectiveWindowTokens": 512000,
            "compactionRetentionRatio": 0.113,
            "surfaces": {
              "collapsedPill": false,
              "completionPeek": false,
              "runningCardStrip": false,
              "settledCardCallout": true
            },
            "copy": {
              "badgeTitle": "可 /compact 减负",
              "cardTitle": "上下文水位偏高，建议 /compact 减负",
              "compactTitle": "占用 456K/512K (89%)",
              "explanation": "底噪仅 50K (10%)，建议先 /compact。",
              "primaryActionTitle": "复制 /compact",
              "secondaryActionTitle": "复制交接包",
              "evidenceLines": [
                {
                  "label": "当前占用",
                  "current": "456K/512K (89%)",
                  "threshold": ">= 85%",
                  "triggered": true
                }
              ]
            },
            "evidence": {
              "metrics": {
                "contextFillRatio": 0.89,
                "postCompactionFloorRatio": 0.0973,
                "futureBadType": "ignored_gracefully"
              },
              "thresholds": {
                "compactFillRatio": 0.85
              }
            }
          }
        }
        """

        let decoder = JSONDecoder()
        let report = try decoder.decode(SessionHygieneReport.self, from: Data(json.utf8))
        XCTAssertEqual(report.reasons[0].reasonCode, .idleCacheCold)
        XCTAssertEqual(report.reasons[1].reasonCode, .unknown)
        XCTAssertEqual(report.lastPreCompactionTokens, 440_000)
        XCTAssertEqual(report.compactionRetentionRatio ?? -1, 0.113, accuracy: 0.0001)
        XCTAssertEqual(report.prefixRetentionRatio ?? -1, 0.994, accuracy: 0.0001)

        let decision = try XCTUnwrap(report.decision)
        XCTAssertEqual(decision.decisionVersion, 1)
        XCTAssertEqual(decision.recommendedAction, .compact)
        XCTAssertEqual(decision.severity, .gentle)
        XCTAssertEqual(decision.guidanceTier, .compactRecoverable)
        XCTAssertEqual(decision.primaryReasonCode, .contextFillHigh)
        XCTAssertEqual(decision.suppressedReason, .healthy)
        XCTAssertEqual(decision.reclaimableTokens, 405_880)
        XCTAssertEqual(decision.effectiveWindowTokens, 512_000)
        XCTAssertEqual(decision.compactionRetentionRatio ?? -1, 0.113, accuracy: 0.0001)
        XCTAssertFalse(decision.surfaces.collapsedPill)
        XCTAssertFalse(decision.surfaces.completionPeek)
        XCTAssertFalse(decision.surfaces.runningCardStrip)
        XCTAssertTrue(decision.surfaces.settledCardCallout)
        XCTAssertEqual(decision.copy.primaryActionTitle, "复制 /compact")
        XCTAssertEqual(decision.copy.secondaryActionTitle, "复制交接包")
        XCTAssertEqual(decision.copy.evidenceLines.count, 1)
        XCTAssertEqual(decision.evidence.metrics["contextFillRatio"] ?? -1, 0.89, accuracy: 0.0001)
        XCTAssertNil(decision.evidence.metrics["futureBadType"])

        // Unknown future enum values fall back to .unknown safely
        XCTAssertEqual(try decoder.decode(HygieneRecommendedAction.self, from: Data("\"auto_reset\"".utf8)), .unknown)
        XCTAssertEqual(try decoder.decode(HygieneDecisionSeverity.self, from: Data("\"critical_v9\"".utf8)), .unknown)
        XCTAssertEqual(try decoder.decode(HygieneSuppressedReason.self, from: Data("\"future_policy\"".utf8)), .unknown)
        XCTAssertEqual(try decoder.decode(SessionHygieneReasonCode.self, from: Data("\"idle_cache_cold\"".utf8)), .idleCacheCold)

        // IpcClientMessage.hygieneSnooze encodes exact wire payload
        let snoozeMsg = IpcClientMessage.hygieneSnooze(
            requestId: "req-snz-1",
            sessionId: "sess-ssot-1",
            mode: "session",
            turns: nil,
            durationMs: nil,
            contextFillRatio: 0.89,
            traceId: "tr-1"
        )
        let snoozeData = try JSONEncoder().encode(snoozeMsg)
        let snoozeObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: snoozeData) as? [String: Any])
        XCTAssertEqual(snoozeObj["type"] as? String, "hygiene_snooze")
        XCTAssertEqual(snoozeObj["requestId"] as? String, "req-snz-1")
        XCTAssertEqual(snoozeObj["sessionId"] as? String, "sess-ssot-1")
        XCTAssertEqual(snoozeObj["mode"] as? String, "session")
        XCTAssertEqual(snoozeObj["traceId"] as? String, "tr-1")

        // IpcServerMessage.hygieneSnoozeResult decodes accurately
        let resultJson = """
        {
          "type": "hygiene_snooze_result",
          "requestId": "req-snz-1",
          "ok": true,
          "sessionId": "sess-ssot-1",
          "mode": "session"
        }
        """
        let serverMsg = try decoder.decode(IpcServerMessage.self, from: Data(resultJson.utf8))
        guard case let .hygieneSnoozeResult(reqId, ok, sessId, mode, error) = serverMsg else {
            return XCTFail("Expected hygieneSnoozeResult, got \(serverMsg)")
        }
        XCTAssertEqual(reqId, "req-snz-1")
        XCTAssertTrue(ok)
        XCTAssertEqual(sessId, "sess-ssot-1")
        XCTAssertEqual(mode, "session")
        XCTAssertNil(error)
    }
}
