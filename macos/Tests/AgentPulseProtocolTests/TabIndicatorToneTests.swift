import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class TabIndicatorToneTests: XCTestCase {

    // MARK: - Helpers

    private func decodeWave(_ json: String) throws -> WorkWave {
        try JSONDecoder().decode(WorkWave.self, from: Data(json.utf8))
    }

    private func makeWorkspace(
        id: String = "ws-tab",
        isBusy: Bool,
        activeWorkerCount: Int = 1,
        waves: [WorkWave],
        fileConflicts: [FileConflictDetail]? = nil
    ) -> WorkspaceSummary {
        WorkspaceSummary(
            id: id,
            projectName: "agentBuild",
            cwd: "/Users/dev/agentBuild",
            agentTypes: ["codex"],
            primarySessionId: "s-1",
            isBusy: isBusy,
            activeWorkerCount: activeWorkerCount,
            totalSessionCount: max(1, activeWorkerCount),
            health: .healthy,
            lastActivityAt: 1_759_260_100_000,
            headline: "测试任务",
            waves: waves,
            fileConflicts: fileConflicts
        )
    }

    private func makeSession(
        sessionId: String = "s-tab",
        liveState: LifecycleState,
        health: HealthLevel
    ) -> LiveSessionSnapshot {
        LiveSessionSnapshot(
            sessionId: sessionId,
            agentType: "codex",
            cwd: "/Users/dev/agentBuild",
            projectName: "agentBuild",
            isActive: liveState.isBusy,
            lastActivityAt: 1_759_260_100_000,
            liveState: liveState,
            headline: "测试会话",
            projection: SessionProjection(
                sessionId: sessionId,
                agentType: "codex",
                cwd: "/Users/dev/agentBuild",
                lifecycleState: liveState,
                health: health,
                currentTurnPrompt: "",
                episodes: [],
                turns: [],
                alerts: [],
                steeringGuidance: nil,
                annotations: [],
                summary: .empty
            )
        )
    }

    // MARK: - 1. 顶栏项目 Tab 指示灯 5 级色阶与优先级

    func testWorkspaceTabIndicatorToneCoversFiveStatesAndMatchesCollapsedPillPriority() throws {
        let redWave = try decodeWave("""
        {
          "id": "w-red",
          "mode": "single_turn",
          "isRunning": true,
          "health": "alert",
          "activeGuardrail": {
            "code": "error_loop",
            "severity": "red",
            "proactiveBanner": true,
            "reason": "连续失败 3 次"
          },
          "workers": []
        }
        """)
        let waitingWave = try decodeWave("""
        {
          "id": "w-wait",
          "mode": "single_turn",
          "isRunning": true,
          "health": "healthy",
          "workers": [
            {
              "sessionId": "s-wait",
              "agentType": "claude-code",
              "liveState": "waiting_user",
              "isRunning": true
            }
          ]
        }
        """)
        let watchWave = try decodeWave("""
        {
          "id": "w-watch",
          "mode": "single_turn",
          "isRunning": true,
          "health": "watch",
          "activeGuardrail": {
            "code": "unverified_streak",
            "severity": "amber",
            "proactiveBanner": true,
            "reason": "已改多处代码尚未验证"
          },
          "workers": []
        }
        """)
        let healthyRunningWave = try decodeWave("""
        {
          "id": "w-run",
          "mode": "single_turn",
          "isRunning": true,
          "health": "healthy",
          "workers": []
        }
        """)
        let settledWave = try decodeWave("""
        {
          "id": "w-done",
          "mode": "single_turn",
          "isRunning": false,
          "health": "healthy",
          "evidenceLevel": "verified_pass",
          "workers": []
        }
        """)
        let settledWatchWave = try decodeWave("""
        {
          "id": "w-done-unverified",
          "mode": "single_turn",
          "isRunning": false,
          "health": "watch",
          "evidenceLevel": "unverified_mutation",
          "deliveryReceipt": {
            "verdict": "unverified_mutation",
            "summary": "改动尚未跑测试",
            "mutatedSourceFiles": 1
          },
          "workers": []
        }
        """)

        // 1) 红色告警 (coral)
        let redStyle = DrawerHeaderView.workspaceTabIndicatorStyle(
            for: makeWorkspace(isBusy: true, activeWorkerCount: 1, waves: [redWave])
        )
        XCTAssertEqual(redStyle.tone, .alert)
        XCTAssertEqual(redStyle.dotColor, PulsePalette.coral)
        XCTAssertEqual(redStyle.accentTint, PulsePalette.coral)
        XCTAssertTrue(redStyle.dotGlowing)
        XCTAssertEqual(redStyle.badgeColor, PulsePalette.coral)
        XCTAssertEqual(redStyle.statusText, "有告警或冲突需处理")

        // 2) 等待用户确认 (amber)
        let waitingStyle = DrawerHeaderView.workspaceTabIndicatorStyle(
            for: makeWorkspace(isBusy: true, activeWorkerCount: 1, waves: [waitingWave])
        )
        XCTAssertEqual(waitingStyle.tone, .waitingUser)
        XCTAssertEqual(waitingStyle.dotColor, PulsePalette.amber)
        XCTAssertEqual(waitingStyle.accentTint, PulsePalette.amber)
        XCTAssertTrue(waitingStyle.dotGlowing)
        XCTAssertEqual(waitingStyle.badgeColor, PulsePalette.sky)
        XCTAssertEqual(waitingStyle.statusText, "等待你的确认")

        // 3) 柔沙金运行提示 (warn)，单/多 worker 文案区分
        let watchSingleStyle = DrawerHeaderView.workspaceTabIndicatorStyle(
            for: makeWorkspace(isBusy: true, activeWorkerCount: 1, waves: [watchWave])
        )
        XCTAssertEqual(watchSingleStyle.tone, .watch)
        XCTAssertEqual(watchSingleStyle.dotColor, PulsePalette.warn)
        XCTAssertEqual(watchSingleStyle.accentTint, PulsePalette.warn)
        XCTAssertTrue(watchSingleStyle.dotGlowing)
        XCTAssertEqual(watchSingleStyle.badgeColor, PulsePalette.sky)
        XCTAssertEqual(watchSingleStyle.statusText, "有运行提示")

        let watchMultiStyle = DrawerHeaderView.workspaceTabIndicatorStyle(
            for: makeWorkspace(isBusy: true, activeWorkerCount: 2, waves: [watchWave])
        )
        XCTAssertEqual(watchMultiStyle.tone, .watch)
        XCTAssertEqual(watchMultiStyle.dotColor, PulsePalette.warn)
        XCTAssertEqual(watchMultiStyle.accentTint, PulsePalette.warn)
        XCTAssertTrue(watchMultiStyle.dotGlowing)
        XCTAssertEqual(watchMultiStyle.statusText, "有运行提示（2 个 AI 并行运行中）")

        // 已结束但存在未验证改动提示，同样点亮柔沙金（与刘海折叠灯一致）
        let settledWatchStyle = DrawerHeaderView.workspaceTabIndicatorStyle(
            for: makeWorkspace(isBusy: false, activeWorkerCount: 0, waves: [settledWatchWave])
        )
        XCTAssertEqual(settledWatchStyle.tone, .watch)
        XCTAssertEqual(settledWatchStyle.dotColor, PulsePalette.warn)
        XCTAssertEqual(settledWatchStyle.accentTint, PulsePalette.warn)
        XCTAssertTrue(settledWatchStyle.dotGlowing)
        XCTAssertEqual(settledWatchStyle.statusText, "有运行提示")

        // 4) 健康运行中 (emerald)
        let runningStyle = DrawerHeaderView.workspaceTabIndicatorStyle(
            for: makeWorkspace(isBusy: true, activeWorkerCount: 1, waves: [healthyRunningWave])
        )
        XCTAssertEqual(runningStyle.tone, .running)
        XCTAssertEqual(runningStyle.dotColor, PulsePalette.emerald)
        XCTAssertNil(runningStyle.accentTint)
        XCTAssertTrue(runningStyle.dotGlowing)
        XCTAssertEqual(runningStyle.badgeColor, PulsePalette.sky)
        XCTAssertEqual(runningStyle.statusText, "AI 任务运行中")

        // 5) 已结束 (灰)
        let settledStyle = DrawerHeaderView.workspaceTabIndicatorStyle(
            for: makeWorkspace(isBusy: false, activeWorkerCount: 0, waves: [settledWave])
        )
        XCTAssertEqual(settledStyle.tone, .settled)
        XCTAssertEqual(settledStyle.dotColor, Color.white.opacity(0.28))
        XCTAssertNil(settledStyle.accentTint)
        XCTAssertFalse(settledStyle.dotGlowing)
        XCTAssertEqual(settledStyle.badgeColor, PulsePalette.sky)
        XCTAssertEqual(settledStyle.statusText, "已结束")

        // 优先级验证：red > waitingUser > watch > running
        let redBeatsAll = DrawerHeaderView.workspaceTabIndicatorStyle(
            for: makeWorkspace(isBusy: true, activeWorkerCount: 3, waves: [watchWave, waitingWave, redWave])
        )
        XCTAssertEqual(redBeatsAll.tone, .alert)
        XCTAssertEqual(redBeatsAll.dotColor, PulsePalette.coral)

        let waitingBeatsWatch = DrawerHeaderView.workspaceTabIndicatorStyle(
            for: makeWorkspace(isBusy: true, activeWorkerCount: 2, waves: [watchWave, waitingWave])
        )
        XCTAssertEqual(waitingBeatsWatch.tone, .waitingUser)
        XCTAssertEqual(waitingBeatsWatch.dotColor, PulsePalette.amber)
    }

    // MARK: - 2. Fallback sessionSwitcher 五级指示灯色阶

    func testSessionTabIndicatorStyleCoversAllFiveStates() {
        let alertStyle = DrawerHeaderView.sessionTabIndicatorStyle(
            for: makeSession(liveState: .executingTool, health: .alert)
        )
        XCTAssertEqual(alertStyle.tone, .alert)
        XCTAssertEqual(alertStyle.dotColor, PulsePalette.coral)
        XCTAssertEqual(alertStyle.accentTint, PulsePalette.coral)
        XCTAssertTrue(alertStyle.dotGlowing)

        let waitingStyle = DrawerHeaderView.sessionTabIndicatorStyle(
            for: makeSession(liveState: .waitingUser, health: .watch)
        )
        XCTAssertEqual(waitingStyle.tone, .waitingUser)
        XCTAssertEqual(waitingStyle.dotColor, PulsePalette.amber)
        XCTAssertEqual(waitingStyle.accentTint, PulsePalette.amber)
        XCTAssertTrue(waitingStyle.dotGlowing)

        let watchStyle = DrawerHeaderView.sessionTabIndicatorStyle(
            for: makeSession(liveState: .executingTool, health: .watch)
        )
        XCTAssertEqual(watchStyle.tone, .watch)
        XCTAssertEqual(watchStyle.dotColor, PulsePalette.warn)
        XCTAssertEqual(watchStyle.accentTint, PulsePalette.warn)
        XCTAssertTrue(watchStyle.dotGlowing)

        let runningStyle = DrawerHeaderView.sessionTabIndicatorStyle(
            for: makeSession(liveState: .thinking, health: .healthy)
        )
        XCTAssertEqual(runningStyle.tone, .running)
        XCTAssertEqual(runningStyle.dotColor, PulsePalette.emerald)
        XCTAssertNil(runningStyle.accentTint)
        XCTAssertTrue(runningStyle.dotGlowing)

        let settledStyle = DrawerHeaderView.sessionTabIndicatorStyle(
            for: makeSession(liveState: .idle, health: .healthy)
        )
        XCTAssertEqual(settledStyle.tone, .settled)
        XCTAssertEqual(settledStyle.dotColor, Color.white.opacity(0.28))
        XCTAssertNil(settledStyle.accentTint)
        XCTAssertFalse(settledStyle.dotGlowing)
    }

    // MARK: - 3. 无头子单 Tab 指示灯判定

    func testExternalTaskNodeStatusAndIndicatorColorAlignWithWatchTier() throws {
        let redNode = ExternalTaskNode(
            id: "issue-red",
            identifier: "VIG-101",
            title: "红告警子单",
            status: "in_progress",
            statusCategory: "started"
        )
        let waitNode = ExternalTaskNode(
            id: "issue-wait",
            identifier: "VIG-102",
            title: "等待确认子单",
            status: "in_progress",
            statusCategory: "started"
        )
        let watchNode = ExternalTaskNode(
            id: "issue-watch",
            identifier: "VIG-103",
            title: "柔沙金提示子单",
            status: "in_progress",
            statusCategory: "started"
        )
        let runNode = ExternalTaskNode(
            id: "issue-run",
            identifier: "VIG-104",
            title: "正常运行子单",
            status: "in_progress",
            statusCategory: "started"
        )
        let doneNode = ExternalTaskNode(
            id: "issue-done",
            identifier: "VIG-105",
            title: "已完结子单",
            status: "done",
            statusCategory: "completed"
        )

        let wavesJson = """
        [
          {
            "id": "w-red",
            "mode": "single_turn",
            "isRunning": true,
            "health": "alert",
            "activeGuardrail": {
              "code": "error_loop",
              "severity": "red",
              "proactiveBanner": true,
              "reason": "连续失败"
            },
            "workers": [],
            "multicaIssue": { "issueId": "issue-red", "identifier": "VIG-101" }
          },
          {
            "id": "w-wait",
            "mode": "single_turn",
            "isRunning": true,
            "health": "healthy",
            "workers": [
              {
                "sessionId": "s-wait",
                "agentType": "claude-code",
                "liveState": "waiting_user",
                "isRunning": true,
                "multicaIssue": { "issueId": "issue-wait", "identifier": "VIG-102" }
              }
            ]
          },
          {
            "id": "w-watch",
            "mode": "single_turn",
            "isRunning": true,
            "health": "watch",
            "activeGuardrail": {
              "code": "unverified_streak",
              "severity": "amber",
              "proactiveBanner": true,
              "reason": "连续修改尚未验证"
            },
            "workers": [],
            "multicaIssue": { "issueId": "issue-watch", "identifier": "VIG-103" }
          },
          {
            "id": "w-run",
            "mode": "single_turn",
            "isRunning": true,
            "health": "healthy",
            "workers": [],
            "multicaIssue": { "issueId": "issue-run", "identifier": "VIG-104" }
          }
        ]
        """
        let waves = try JSONDecoder().decode([WorkWave].self, from: Data(wavesJson.utf8))

        let redStatus = ExternalTaskWaveMatcher.status(for: redNode, in: waves)
        XCTAssertEqual(redStatus, .running(hasRedAlert: true, hasWaitingUser: false, hasWatchAlert: false))
        XCTAssertEqual(
            ExternalTaskRequirementStrip.runningIndicatorColor(
                hasRedAlert: true,
                hasWaitingUser: false,
                hasWatchAlert: false
            ),
            PulsePalette.coral
        )

        let waitStatus = ExternalTaskWaveMatcher.status(for: waitNode, in: waves)
        XCTAssertEqual(waitStatus, .running(hasRedAlert: false, hasWaitingUser: true, hasWatchAlert: false))
        XCTAssertEqual(
            ExternalTaskRequirementStrip.runningIndicatorColor(
                hasRedAlert: false,
                hasWaitingUser: true,
                hasWatchAlert: false
            ),
            PulsePalette.amber
        )

        let watchStatus = ExternalTaskWaveMatcher.status(for: watchNode, in: waves)
        XCTAssertEqual(watchStatus, .running(hasRedAlert: false, hasWaitingUser: false, hasWatchAlert: true))
        XCTAssertEqual(
            ExternalTaskRequirementStrip.runningIndicatorColor(
                hasRedAlert: false,
                hasWaitingUser: false,
                hasWatchAlert: true
            ),
            PulsePalette.warn
        )

        let runStatus = ExternalTaskWaveMatcher.status(for: runNode, in: waves)
        XCTAssertEqual(runStatus, .running(hasRedAlert: false, hasWaitingUser: false, hasWatchAlert: false))
        XCTAssertEqual(
            ExternalTaskRequirementStrip.runningIndicatorColor(
                hasRedAlert: false,
                hasWaitingUser: false,
                hasWatchAlert: false
            ),
            PulsePalette.emerald
        )

        XCTAssertEqual(ExternalTaskWaveMatcher.status(for: doneNode, in: waves), .completed)

        // 验证 runningIndicatorColor 自身优先级：red > waitingUser > watch > emerald
        XCTAssertEqual(
            ExternalTaskRequirementStrip.runningIndicatorColor(
                hasRedAlert: true,
                hasWaitingUser: true,
                hasWatchAlert: true
            ),
            PulsePalette.coral
        )
        XCTAssertEqual(
            ExternalTaskRequirementStrip.runningIndicatorColor(
                hasRedAlert: false,
                hasWaitingUser: true,
                hasWatchAlert: true
            ),
            PulsePalette.amber
        )
    }

    @MainActor
    func testSubIssueTabVisualStyleDistinguishesSelectedHoverAndIdleAndRendersOffscreen() throws {
        let selected = ExternalTaskRequirementStrip.tabVisualStyle(isSelected: true, isHovered: false)
        let selectedHovered = ExternalTaskRequirementStrip.tabVisualStyle(isSelected: true, isHovered: true)
        let hovered = ExternalTaskRequirementStrip.tabVisualStyle(isSelected: false, isHovered: true)
        let idle = ExternalTaskRequirementStrip.tabVisualStyle(isSelected: false, isHovered: false)

        // 选中态：与顶栏 HeaderTabChip / StageSpotlightCanvas 1:1 对齐——纯平哑光无边框胶囊 + 纯白加粗文字
        XCTAssertEqual(selected, selectedHovered)
        XCTAssertEqual(selected.idColor, PulsePalette.primaryText)
        XCTAssertEqual(selected.titleColor, PulsePalette.primaryText)
        XCTAssertEqual(selected.separatorColor, PulsePalette.secondaryText)
        XCTAssertEqual(selected.fillColor, PulsePalette.matteTabActive)
        XCTAssertEqual(selected.borderColor, Color.clear)
        XCTAssertTrue(selected.titleUsesStrongWeight)
        XCTAssertTrue(selected.usesSelectedContainer)

        // 未选中悬停态：与顶栏 HeaderTabChip 悬停态 1:1 一致（white 0.05 无描边 + #CFD4DE）
        XCTAssertEqual(hovered.idColor, Color(agentPulseHex: 0xCFD4DE))
        XCTAssertEqual(hovered.titleColor, Color(agentPulseHex: 0xCFD4DE))
        XCTAssertEqual(hovered.separatorColor, PulsePalette.tertiaryText)
        XCTAssertEqual(hovered.fillColor, Color.white.opacity(0.05))
        XCTAssertEqual(hovered.borderColor, Color.clear)
        XCTAssertFalse(hovered.titleUsesStrongWeight)
        XCTAssertFalse(hovered.usesSelectedContainer)

        // 未选中静息态：编号与标题统一退后到 metaText，透明底无描边
        XCTAssertEqual(idle.idColor, PulsePalette.metaText)
        XCTAssertEqual(idle.titleColor, PulsePalette.metaText)
        XCTAssertEqual(idle.separatorColor, PulsePalette.tertiaryText)
        XCTAssertEqual(idle.fillColor, Color.clear)
        XCTAssertEqual(idle.borderColor, Color.clear)
        XCTAssertFalse(idle.titleUsesStrongWeight)
        XCTAssertFalse(idle.usesSelectedContainer)

        // 三态对比度硬断言：选中 vs 未选中必须全部可区分（且三态均无亮边描边）
        XCTAssertNotEqual(selected.titleColor, idle.titleColor)
        XCTAssertNotEqual(selected.idColor, idle.idColor)
        XCTAssertNotEqual(selected.fillColor, idle.fillColor)
        XCTAssertNotEqual(selected.titleUsesStrongWeight, idle.titleUsesStrongWeight)
        XCTAssertNotEqual(hovered.titleColor, idle.titleColor)
        XCTAssertNotEqual(hovered.titleColor, selected.titleColor)
        XCTAssertNotEqual(hovered.fillColor, selected.fillColor)

        // 离屏渲染：同时包含运行中未选中子单与选中子单
        let nodeA = ExternalTaskNode(
            id: "issue-2150",
            identifier: "TRA-2150",
            title: "后端接口开发",
            status: "in_progress",
            depth: 1
        )
        let nodeB = ExternalTaskNode(
            id: "issue-2151",
            identifier: "TRA-2151",
            title: "前端页面联调",
            status: "in_progress",
            depth: 1
        )
        let wavesJson = """
        [
          {
            "id": "w-2150",
            "agentType": "codex",
            "projectName": "agentBuild",
            "label": "后端",
            "status": "running",
            "health": "healthy",
            "isPrimary": true,
            "stepsCount": 3,
            "startedAt": 1710000000000,
            "lastEventAt": 1710000005000,
            "activeToolCount": 1,
            "multicaIssue": { "issueId": "issue-2150", "identifier": "TRA-2150" }
          },
          {
            "id": "w-2151",
            "agentType": "codex",
            "projectName": "agentBuild",
            "label": "前端",
            "status": "running",
            "health": "healthy",
            "isPrimary": false,
            "stepsCount": 2,
            "startedAt": 1710000001000,
            "lastEventAt": 1710000006000,
            "activeToolCount": 1,
            "multicaIssue": { "issueId": "issue-2151", "identifier": "TRA-2151" }
          }
        ]
        """
        let waves = try JSONDecoder().decode([WorkWave].self, from: Data(wavesJson.utf8))
        let req = ExternalTaskContext(
            issueId: "issue-2150",
            identifier: "TRA-2150",
            title: "后端接口开发",
            rootIssueId: "issue-2100",
            rootIdentifier: "TRA-2100",
            rootTitle: "聚合需求",
            rootIssueUrl: "https://multica.example/issues/issue-2100",
            issueTree: [nodeA, nodeB]
        )
        let view = ExternalTaskRequirementStrip(
            req: req,
            waves: waves,
            visibleTree: [nodeA, nodeB],
            displayedWave: waves.first,
            selectedIssueId: .constant("issue-2150"),
            onOpenURL: { _ in }
        )
        .frame(width: 580, height: 32)
        .background(Color.black)
        .environment(\.colorScheme, .dark)

        let host = NSHostingView(rootView: view)
        host.frame = NSRect(x: 0, y: 0, width: 580, height: 32)
        host.layoutSubtreeIfNeeded()
        let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        XCTAssertGreaterThanOrEqual(rep.pixelsWide, 580)
        XCTAssertGreaterThanOrEqual(rep.pixelsHigh, 32)
    }
}
