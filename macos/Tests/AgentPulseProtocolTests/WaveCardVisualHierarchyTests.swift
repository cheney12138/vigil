import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class WaveCardVisualHierarchyTests: XCTestCase {

    // MARK: - Helpers

    @MainActor
    private func makeIsolatedStore() -> PulseStore {
        let suiteName = "WaveCardVisualHierarchyTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(
            socketPath: "/tmp/vigil-test-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    private func decodeWave(_ json: String) throws -> WorkWave {
        try JSONDecoder().decode(WorkWave.self, from: Data(json.utf8))
    }

    // MARK: - 1. 状态文字隐藏规则（常驻心电图主导常态）

    func testShouldShowStatusTextLabelHidesRoutineStatesAndShowsExceptions() {
        XCTAssertFalse(WaveCard.shouldShowStatusTextLabel(for: .verifiedPass))
        XCTAssertFalse(WaveCard.shouldShowStatusTextLabel(for: .done))
        XCTAssertFalse(WaveCard.shouldShowStatusTextLabel(for: .executingTool))
        XCTAssertFalse(WaveCard.shouldShowStatusTextLabel(for: .thinking))
        XCTAssertFalse(WaveCard.shouldShowStatusTextLabel(for: .running))

        XCTAssertTrue(WaveCard.shouldShowStatusTextLabel(for: .waitingUser))
        XCTAssertTrue(WaveCard.shouldShowStatusTextLabel(for: .stalled))
        XCTAssertTrue(WaveCard.shouldShowStatusTextLabel(for: .aborted))
        XCTAssertTrue(WaveCard.shouldShowStatusTextLabel(for: .failingLoop))
        XCTAssertTrue(WaveCard.shouldShowStatusTextLabel(for: .failingExit))
        XCTAssertTrue(WaveCard.shouldShowStatusTextLabel(for: .unverifiedMutation))
        XCTAssertTrue(WaveCard.shouldShowStatusTextLabel(for: .sandboxBlocked))
        XCTAssertTrue(WaveCard.shouldShowStatusTextLabel(for: .llmStopError))
        XCTAssertTrue(WaveCard.shouldShowStatusTextLabel(for: .llmSilentStop))
        XCTAssertTrue(WaveCard.shouldShowStatusTextLabel(for: .compacting))
    }

    func testResolveStatusLabelPreservesVerifiedPassTextForTooltipsAndTests() throws {
        let wave = try decodeWave("""
        {
          "id": "w-verified",
          "mode": "single_turn",
          "isRunning": false,
          "evidenceLevel": "verified_pass",
          "deliveryReceipt": {
            "verdict": "verified_pass",
            "summary": "2 个文件已实测通过",
            "mutatedSourceFiles": 2
          }
        }
        """)
        XCTAssertEqual(WaveCard.resolveStatusLabel(for: wave), "已实测通过")
    }

    // MARK: - 2. 头部大标题解析（去除普通会话用户输入割裂）

    func testResolveHeaderHeadlineAlwaysReturnsNilAndContextLineDeduplicates() throws {
        let interactiveWave = try decodeWave("""
        {
          "id": "w-chat",
          "mode": "single_turn",
          "title": "不好意思，我再插一句啊，先把这个列表改成手风琴样式",
          "userPrompt": "不好意思，我再插一句啊，先把这个列表改成手风琴样式，然后把上面的大标题去掉",
          "isRunning": false
        }
        """)
        XCTAssertNil(WaveCard.resolveHeaderHeadline(for: interactiveWave, bannerTitle: nil))
        XCTAssertNil(WaveCard.resolveHeaderHeadline(for: interactiveWave, bannerTitle: "其他横幅"))
        XCTAssertNil(
            WaveCard.resolveCompactExternalTaskContextLine(
                for: interactiveWave,
                bannerIdentifier: nil,
                bannerTitle: nil
            )
        )

        let multicaWave = try decodeWave("""
        {
          "id": "w-multica",
          "mode": "single_turn",
          "userPrompt": "处理新指派 Issue 任务",
          "isRunning": true,
          "multicaIssue": {
            "issueId": "iss-42",
            "identifier": "TRA-2165",
            "title": "执行：订详页车站卡加打车入口 (train-active + train_mrn_app_orderdetail)"
          }
        }
        """)
        // 统一头部：外部任务卡也不再显示 14.5pt 双行大字报标题。
        XCTAssertNil(WaveCard.resolveHeaderHeadline(for: multicaWave, bannerTitle: nil))
        XCTAssertNil(WaveCard.resolveHeaderHeadline(for: multicaWave, bannerTitle: "另一个需求"))
        XCTAssertNil(
            WaveCard.resolveHeaderHeadline(
                for: multicaWave,
                bannerTitle: "执行：订详页车站卡加打车入口 (train-active + train_mrn_app_orderdetail)"
            )
        )

        // 顶部已选中同编号子单或标题重复时，不渲染多余上下文行；「全部」视图下展示清理后的 11pt 单行归属。
        XCTAssertNil(
            WaveCard.resolveCompactExternalTaskContextLine(
                for: multicaWave,
                bannerIdentifier: "tra-2165 ",
                bannerTitle: nil
            )
        )
        XCTAssertNil(
            WaveCard.resolveCompactExternalTaskContextLine(
                for: multicaWave,
                bannerIdentifier: nil,
                bannerTitle: "  执行：订详页车站卡加打车入口 (train-active + train_mrn_app_orderdetail) "
            )
        )
        XCTAssertEqual(
            WaveCard.resolveCompactExternalTaskContextLine(
                for: multicaWave,
                bannerIdentifier: nil,
                bannerTitle: nil
            ),
            "TRA-2165 · 订详页车站卡加打车入口"
        )
        XCTAssertEqual(
            WaveCard.resolveCompactExternalTaskContextLine(
                for: multicaWave,
                bannerIdentifier: "TRA-9999",
                bannerTitle: "另一个需求"
            ),
            "TRA-2165 · 订详页车站卡加打车入口"
        )

        let emptyMulticaTitleWave = try decodeWave("""
        {
          "id": "w-multica-empty",
          "mode": "single_turn",
          "userPrompt": "用户的长提示词",
          "isRunning": false,
          "multicaIssue": {
            "issueId": "iss-43",
            "identifier": "VIG-43",
            "title": "   "
          }
        }
        """)
        XCTAssertNil(WaveCard.resolveHeaderHeadline(for: emptyMulticaTitleWave, bannerTitle: nil))
        XCTAssertEqual(
            WaveCard.resolveCompactExternalTaskContextLine(
                for: emptyMulticaTitleWave,
                bannerIdentifier: nil,
                bannerTitle: nil
            ),
            "VIG-43"
        )
    }

    @MainActor
    func testSettledHeadlessWaveWithDeliveryReceiptEmbedsCleanlyWithoutBillboard() throws {
        let store = makeIsolatedStore()
        store.setExpanded(true)

        let settledHeadlessWave = try decodeWave("""
        {
          "id": "w-headless-settled",
          "mode": "single_turn",
          "isRunning": false,
          "executionSurface": "headless_orchestrated",
          "durationSeconds": 89,
          "evidenceLevel": "verified_pass",
          "deliveryReceipt": {
            "verdict": "verified_pass",
            "summary": "改 6 源码 · tsc 通过",
            "mutatedSourceFiles": 6,
            "verifyCommands": ["tsc --noEmit"]
          },
          "multicaIssue": {
            "issueId": "iss-2165",
            "identifier": "TRA-2165",
            "title": "执行：订详页车站卡加打车入口 (train-active + train_mrn_app_orderdetail)",
            "triggerLabel": "由新评论触发",
            "targetRepo": "train-active"
          }
        }
        """)

        XCTAssertNil(
            WaveCard.resolveHeaderHeadline(
                for: settledHeadlessWave,
                bannerTitle: "执行：订详页车站卡加打车入口 (train-active + train_mrn_app_orderdetail)"
            )
        )
        XCTAssertTrue(
            WaveCard.hasSettledDeliveryReceipt(
                for: settledHeadlessWave,
                kind: WaveCard.resolveStatusKind(for: settledHeadlessWave),
                activeDeliveryReceipt: settledHeadlessWave.deliveryReceipt,
                trimmedHandoffSummary: nil,
                hasVisibleCheckpointAction: false
            )
        )

        let cardWithBanner = WaveCard(
            store: store,
            wave: settledHeadlessWave,
            isFocusCard: true,
            externalTaskBannerIdentifier: "TRA-2165",
            externalTaskBannerTitle: "执行：订详页车站卡加打车入口 (train-active + train_mrn_app_orderdetail)",
            hasExternalTaskRequirementRail: true
        )
        .frame(width: 580)
        .environment(\.colorScheme, .dark)

        let host = NSHostingView(rootView: cardWithBanner)
        host.frame = NSRect(x: 0, y: 0, width: 580, height: 320)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.frame.width, 580)
        // 无大字报双行标题 + 内嵌交付回执时，头部紧凑（远小于旧版双行大字报 + 独立回执框堆叠）。
        XCTAssertGreaterThan(host.fittingSize.height, 0)
        XCTAssertLessThan(host.fittingSize.height, 200)
    }

    // MARK: - 3. 常规运行态简洁状态标签

    func testCompactLiveStatusLabelCoversActiveStatesAndSkipsTerminalAndAlertStates() {
        XCTAssertEqual(WaveCard.compactLiveStatusLabel(for: .executingTool), "执行工具")
        XCTAssertEqual(WaveCard.compactLiveStatusLabel(for: .thinking), "思考中")
        XCTAssertEqual(WaveCard.compactLiveStatusLabel(for: .running), "进行中")
        XCTAssertEqual(WaveCard.compactLiveStatusLabel(for: .done, isWaitingUser: true), "等待你确认")
        XCTAssertNil(WaveCard.compactLiveStatusLabel(for: .stalled))
        XCTAssertNil(WaveCard.compactLiveStatusLabel(for: .done))
    }

    @MainActor
    func testSessionTokenUsageMigrationDefaultsOffPreservesOptInAndWaveCardRendersOffscreen() throws {
        let suiteName = "WaveCardVisualHierarchyTests.cardDisplay.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)

        let store = PulseStore(
            socketPath: "/tmp/vigil-test-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
        store.setExpanded(true)

        let runningWave = try decodeWave("""
        {
          "id": "w-running-no-osc",
          "mode": "single_turn",
          "isRunning": true,
          "startedAt": 1759260000000,
          "agentTypes": ["antigravity"],
          "primarySessionId": "s-running",
          "health": "healthy",
          "workers": [
            { "sessionId": "s-running", "agentType": "antigravity", "liveState": "executing_tool" }
          ]
        }
        """)
        let card = WaveCard(store: store, wave: runningWave, isFocusCard: true)
            .frame(width: 480)
        let renderer = ImageRenderer(content: card)
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.nsImage)

        // 存量用户一次性迁移：即使旧配置里开启过 Token 消耗，升级首次启动也会默认关闭；
        // 之后用户手动重新开启则持久化保留。
        let legacySuite = "WaveCardVisualHierarchyTests.legacyMigration.\(UUID().uuidString)"
        let legacyDefaults = UserDefaults(suiteName: legacySuite)!
        legacyDefaults.removePersistentDomain(forName: legacySuite)
        legacyDefaults.set(true, forKey: VigilPreferenceKeys.showSessionTokenUsage)

        let migratedStore = PulseStore(
            socketPath: "/tmp/vigil-test-\(UUID().uuidString).sock",
            userDefaults: legacyDefaults
        )
        XCTAssertFalse(migratedStore.showSessionTokenUsage)
        XCTAssertTrue(legacyDefaults.bool(forKey: VigilPreferenceKeys.migratedCardDisplayOptionalMetricsOffV1))

        migratedStore.setShowSessionTokenUsage(true)

        let afterOptInStore = PulseStore(
            socketPath: "/tmp/vigil-test-\(UUID().uuidString).sock",
            userDefaults: legacyDefaults
        )
        XCTAssertTrue(afterOptInStore.showSessionTokenUsage)
    }

    // MARK: - 4. 离屏 ImageRenderer 渲染验收

    @MainActor
    func testWaveCardWithAccordionSectionsAndCompactHeaderRendersOffscreenWithoutCrash() throws {
        let store = makeIsolatedStore()
        store.setExpanded(true)

        let complexWave = try decodeWave("""
        {
          "id": "w-complex-verified",
          "mode": "parallel_wave",
          "isOrchestrated": true,
          "orchestratorAgentType": "claude",
          "title": "重构 WaveCard 视觉层级并验证",
          "userPrompt": "不好意思，我再插一句啊，把这个卡片的展开区域做成可点击的手风琴下拉栏",
          "summary": "已完成手风琴组件重构与单测覆盖",
          "isRunning": false,
          "startedAt": 1759260000000,
          "endedAt": 1759260260000,
          "agentTypes": ["claude"],
          "primarySessionId": "s-main",
          "health": "healthy",
          "evidenceLevel": "verified_pass",
          "actionCount": 8,
          "mutationCount": 4,
          "verifyPassCount": 2,
          "verifyFailCount": 0,
          "planSteps": [
            { "title": "梳理现有折叠区域结构", "status": "done" },
            { "title": "统一 WaveDisclosureCard 与 WaveSubDisclosureBar", "status": "done" },
            { "title": "补充视觉层级与离屏渲染测试", "status": "in_progress" }
          ],
          "timeline": [
            { "id": "t1", "ts": 1759260010000, "kind": "command", "label": "检索 WaveSubsections.swift", "status": "done" },
            { "id": "t2", "ts": 1759260030000, "kind": "thinking", "label": "设计手风琴样式", "status": "done" },
            { "id": "t3", "ts": 1759260060000, "kind": "edit", "label": "修改 WaveSubsections.swift", "status": "done" },
            { "id": "t4", "ts": 1759260120000, "kind": "edit", "label": "修改 WaveCardView.swift", "status": "done" },
            { "id": "t5", "ts": 1759260200000, "kind": "verify", "label": "运行 swift test", "status": "done" }
          ],
          "codeChanges": [
            { "path": "macos/Sources/AgentPulseNotch/Views/WaveSubsections.swift", "addedLines": 140, "removedLines": 62, "symbols": ["WaveDisclosureCard", "WaveSubDisclosureBar"] },
            { "path": "macos/Sources/AgentPulseNotch/Views/WaveCardView.swift", "addedLines": 28, "removedLines": 19, "symbols": ["resolveHeaderHeadline", "statusChip"] },
            { "path": "macos/Sources/AgentPulseNotch/Views/DrawerSharedComponents.swift", "addedLines": 45, "removedLines": 8, "symbols": ["BreathingDot"] },
            { "path": "macos/Tests/AgentPulseProtocolTests/WaveCardVisualHierarchyTests.swift", "addedLines": 180, "removedLines": 0, "symbols": ["WaveCardVisualHierarchyTests"] }
          ],
          "silentRisk": {
            "findings": [
              {
                "code": "public_contract_change",
                "severity": "medium",
                "filePath": "macos/Sources/AgentPulseNotch/Views/WaveCardView.swift",
                "line": 168,
                "label": "状态枚举可见性调整",
                "detail": "WaveStatusKind 由 private 调整为 internal"
              },
              {
                "code": "unverified_source_mutation",
                "severity": "low",
                "filePath": "macos/Sources/AgentPulseNotch/Views/DrawerSharedComponents.swift",
                "line": 420,
                "label": "改动后未跑测试",
                "detail": "新增静态心电图绘制分支"
              }
            ],
            "highCount": 0,
            "mediumCount": 1,
            "focusReviewFiles": ["macos/Sources/AgentPulseNotch/Views/WaveCardView.swift"],
            "summary": "1 项重点复核 · 1 项待验证"
          },
          "deliveryReceipt": {
            "verdict": "verified_pass",
            "summary": "4 个源码文件已改，swift test 实测通过",
            "mutatedSourceFiles": 4
          },
          "workers": [
            {
              "sessionId": "s-main",
              "agentType": "claude",
              "role": "orchestrator",
              "roleTitle": "主控协调",
              "promptSnippet": "统筹改造",
              "liveState": "idle",
              "isRunning": false,
              "health": "healthy",
              "evidenceLevel": "verified_pass"
            },
            {
              "sessionId": "s-sub-1",
              "agentType": "pi",
              "role": "worker",
              "roleTitle": "UI 视图重构",
              "promptSnippet": "完成手风琴与常驻心电图改造",
              "liveState": "idle",
              "isRunning": false,
              "health": "healthy",
              "evidenceLevel": "verified_pass"
            }
          ]
        }
        """)

        let card = WaveCard(store: store, wave: complexWave, isFocusCard: true)
            .frame(width: 574)
            .padding(12)
            .background(Color.black)
            .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: card)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage, "复杂已实测通过 WaveCard 应能离屏渲染为 CGImage")
        XCTAssertGreaterThan(cgImage.width, 0)
        XCTAssertGreaterThan(cgImage.height, 0)
    }

    // MARK: - 5. 会话卫生微条判定与去重逻辑

    func testShouldShowSessionHygieneRolloverStripPreventsHeaderDuplicateAndRespectsSnoozeAndRunning() throws {
        let coldIdleSettledWave = try decodeWave("""
        {
          "id": "w-cold-idle",
          "mode": "single_turn",
          "isRunning": false,
          "sessionHygiene": {
            "sessionId": "s-cold",
            "level": "watch",
            "headline": "对话已闲置，开新窗更快",
            "summary": "已闲置 54 分钟 · 上下文 237K",
            "reasons": [
              {
                "code": "idle_cache_cold",
                "severity": "warn",
                "label": "长对话变冷",
                "detail": "上下文 237K 已闲置 54 分钟"
              }
            ],
            "compactionCount": 0,
            "sessionAgeHours": 1.1,
            "turnCount": 9,
            "trashablePaths": ["/tmp/vigil-preview.png"]
          }
        }
        """)

        XCTAssertTrue(
            WaveCard.shouldShowSettledHygieneCallout(
                wave: coldIdleSettledWave,
                isFocusCard: true,
                coldCacheAlertEnabled: true,
                isSnoozed: false
            ),
            "闲置冷缓存激活且开启提醒时应展示卫生微条（顶栏不再重复显示垃圾桶）"
        )
        XCTAssertFalse(
            WaveCard.shouldShowSettledHygieneCallout(
                wave: coldIdleSettledWave,
                isFocusCard: true,
                coldCacheAlertEnabled: true,
                isSnoozed: true
            ),
            "已 snooze 时不应展示卫生微条"
        )
        XCTAssertFalse(
            WaveCard.shouldShowSettledHygieneCallout(
                wave: coldIdleSettledWave,
                isFocusCard: true,
                coldCacheAlertEnabled: false,
                isSnoozed: false
            ),
            "关闭冷缓存提醒且非 rolloverRecommended 时不应展示卫生微条"
        )
        XCTAssertFalse(
            WaveCard.shouldShowSettledHygieneCallout(
                wave: coldIdleSettledWave,
                isFocusCard: false,
                coldCacheAlertEnabled: true,
                isSnoozed: false
            ),
            "非焦点卡不应展示卫生微条"
        )

        let runningColdWave = try decodeWave("""
        {
          "id": "w-cold-running",
          "mode": "single_turn",
          "isRunning": true,
          "sessionHygiene": {
            "sessionId": "s-cold-run",
            "level": "rollover_recommended",
            "headline": "建议切换新会话",
            "summary": "上下文偏重",
            "reasons": [
              {
                "code": "idle_cache_cold",
                "severity": "warn",
                "label": "长对话变冷",
                "detail": "闲置变冷"
              }
            ],
            "compactionCount": 2,
            "sessionAgeHours": 2.0,
            "turnCount": 12
          }
        }
        """)
        XCTAssertFalse(
            WaveCard.shouldShowSettledHygieneCallout(
                wave: runningColdWave,
                isFocusCard: true,
                coldCacheAlertEnabled: true,
                isSnoozed: false
            ),
            "运行中的波次不应展示结束态卫生微条"
        )

        let headlessColdWave = try decodeWave("""
        {
          "id": "w-cold-headless",
          "mode": "single_turn",
          "isRunning": false,
          "executionSurface": "headless_orchestrated",
          "sessionHygiene": {
            "sessionId": "s-cold-headless",
            "level": "watch",
            "headline": "上下文 365K · 已闲置 14 分钟",
            "summary": "上下文 365K · 已闲置 14 分钟",
            "reasons": [
              {
                "code": "idle_cache_cold",
                "severity": "warn",
                "label": "长对话变冷",
                "detail": "上下文 365K 已闲置 14 分钟"
              }
            ],
            "compactionCount": 0,
            "sessionAgeHours": 0.4,
            "turnCount": 3
          }
        }
        """)
        XCTAssertFalse(
            WaveCard.shouldShowSettledHygieneCallout(
                wave: headlessColdWave,
                isFocusCard: true,
                coldCacheAlertEnabled: true,
                isSnoozed: false
            ),
            "无头托管波次无本地窗口可粘贴摘要，不应展示换窗/冷缓存微条"
        )
    }

    @MainActor
    func testWaveCardWithReceiptHygieneCompletedPlanTimelineChangesAndSubtasksRendersOffscreenWithoutCrash() throws {
        let store = makeIsolatedStore()
        store.setExpanded(true)
        store.coldCacheAlertEnabled = true

        let settledFullWave = try decodeWave("""
        {
          "id": "w-settled-full-hierarchy",
          "mode": "parallel_wave",
          "isOrchestrated": true,
          "orchestratorAgentType": "claude",
          "title": "重构 WaveCard 视觉层级并收拢折叠区",
          "userPrompt": "按 impeccable 标准做减法与左对齐网格",
          "summary": "已完成顶栏三段式、回执按钮分层与 Zone 3 证据重排",
          "isRunning": false,
          "startedAt": 1759260000000,
          "endedAt": 1759260180000,
          "agentTypes": ["claude"],
          "primarySessionId": "s-settled-main",
          "health": "healthy",
          "evidenceLevel": "verified_pass",
          "actionCount": 10,
          "mutationCount": 4,
          "verifyPassCount": 1,
          "verifyFailCount": 0,
          "planSteps": [
            { "title": "梳理顶栏重复按钮与空白断层", "status": "done" },
            { "title": "统一 18pt 瑞士左对齐网格", "status": "done" },
            { "title": "运行全量 swift test 验收", "status": "done" }
          ],
          "timeline": [
            { "id": "t1", "ts": 1759260010000, "kind": "command", "label": "检索 WaveCardView.swift", "status": "done" },
            { "id": "t2", "ts": 1759260030000, "kind": "thinking", "label": "规划三段式与手风琴收拢", "status": "done" },
            { "id": "t3", "ts": 1759260060000, "kind": "edit", "label": "修改 WaveCardView.swift", "status": "done" },
            { "id": "t4", "ts": 1759260090000, "kind": "edit", "label": "修改 DrawerSharedComponents.swift", "status": "done" },
            { "id": "t5", "ts": 1759260120000, "kind": "edit", "label": "修改 WaveSubsections.swift", "status": "done" },
            { "id": "t6", "ts": 1759260160000, "kind": "verify", "label": "swift test 全量通过", "status": "done" }
          ],
          "codeChanges": [
            { "path": "macos/Sources/AgentPulseNotch/Views/WaveCardView.swift", "addedLines": 62, "removedLines": 48, "symbols": ["statusRow", "sessionHygieneRolloverStrip"] },
            { "path": "macos/Sources/AgentPulseNotch/Views/DrawerSharedComponents.swift", "addedLines": 54, "removedLines": 40, "symbols": ["DeliveryReceiptStrip", "ReceiptGhostActionButton"] },
            { "path": "macos/Sources/AgentPulseNotch/Views/WaveSubsections.swift", "addedLines": 42, "removedLines": 31, "symbols": ["WaveDisclosureCard", "WaveSubDisclosureBar"] }
          ],
          "deliveryReceipt": {
            "verdict": "verified_pass",
            "summary": "3 个源码文件已实测通过",
            "mutatedSourceFiles": 3
          },
          "sessionHygiene": {
            "sessionId": "s-settled-main",
            "level": "watch",
            "headline": "对话已闲置，开新窗更快",
            "summary": "已闲置 54 分钟 · 上下文 237K",
            "reasons": [
              {
                "code": "idle_cache_cold",
                "severity": "warn",
                "label": "长对话变冷",
                "detail": "上下文 237K 已闲置 54 分钟"
              }
            ],
            "compactionCount": 0,
            "sessionAgeHours": 1.2,
            "turnCount": 14,
            "inspectPath": "/tmp",
            "trashablePaths": ["/tmp/vigil-shot-1.png", "/tmp/vigil-shot-2.png"]
          },
          "workers": [
            {
              "sessionId": "s-settled-main",
              "agentType": "claude",
              "role": "orchestrator",
              "roleTitle": "主控协调",
              "promptSnippet": "统筹重构",
              "liveState": "idle",
              "isRunning": false,
              "health": "healthy",
              "evidenceLevel": "verified_pass"
            },
            {
              "sessionId": "s-settled-sub",
              "agentType": "pi",
              "role": "worker",
              "roleTitle": "视觉网格校验",
              "promptSnippet": "校验单测与渲染",
              "liveState": "idle",
              "isRunning": false,
              "health": "healthy",
              "evidenceLevel": "verified_pass"
            }
          ]
        }
        """)

        let card = WaveCard(store: store, wave: settledFullWave, isFocusCard: true)
            .frame(width: 574)
            .padding(12)
            .background(Color.black)
            .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: card)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage, "含回执、冷缓存卫生条、3/3 清单、多条时间线、代码改动与子任务的 WaveCard 应能离屏渲染")
        XCTAssertGreaterThan(cgImage.width, 0)
        XCTAssertGreaterThan(cgImage.height, 0)
    }

    // MARK: - 6. 运行态执行步骤去重与离屏渲染

    func testWaveTimelineDeduplicatedStepsFoldsAdjacentDuplicateReadIntoRunningStep() {
        let steps: [TurnTimelineStep] = [
            TurnTimelineStep(id: "s1", ts: 1000, kind: "command", label: "asset-workbench.js", status: "fail", count: 3),
            TurnTimelineStep(id: "s2", ts: 2000, kind: "command", label: "阅读 asset-workbench.ts", status: "ok"),
            TurnTimelineStep(id: "s3", ts: 3000, kind: "command", label: "正在阅读 asset-workbench.ts", status: "running"),
        ]

        let cleaned = WaveTimelineSection.deduplicatedSteps(steps)
        XCTAssertEqual(cleaned.count, 2, "紧邻的「阅读 X」与「正在阅读 X」应合并为单条活跃步骤")
        XCTAssertEqual(cleaned[0].label, "asset-workbench.js")
        XCTAssertEqual(cleaned[0].count, 3)
        XCTAssertEqual(cleaned[1].label, "正在阅读 asset-workbench.ts")
        XCTAssertTrue(cleaned[1].isRunning)

        let finishedDuplicates: [TurnTimelineStep] = [
            TurnTimelineStep(id: "a1", ts: 1000, kind: "command", label: "阅读 foo.ts", status: "ok"),
            TurnTimelineStep(id: "a2", ts: 2000, kind: "command", label: "阅读 foo.ts", status: "ok"),
        ]
        let merged = WaveTimelineSection.deduplicatedSteps(finishedDuplicates)
        XCTAssertEqual(merged.count, 1)
        XCTAssertEqual(merged[0].count, 2)
    }

    @MainActor
    func testRunningWaveCardWithProgressNoteTimelineAndSubtaskRendersOffscreenWithoutCrash() throws {
        let store = makeIsolatedStore()
        store.setExpanded(true)

        let runningWave = try decodeWave("""
        {
          "id": "w-running-clean",
          "mode": "single_turn",
          "isRunning": true,
          "startedAt": 1796950000000,
          "liveProgressNote": "同时核对本机真实轨迹与后端三触点接线状态，确认无缺口后统一验证。",
          "timeline": [
            { "id": "t1", "ts": 1796950010000, "kind": "command", "label": "asset-workbench.js", "status": "fail", "count": 3 },
            { "id": "t2", "ts": 1796950020000, "kind": "command", "label": "阅读 asset-workbench.ts", "status": "ok" },
            { "id": "t3", "ts": 1796950030000, "kind": "command", "label": "正在阅读 asset-workbench.ts", "status": "running" }
          ],
          "subagents": [
            { "id": "sub-1", "name": "Distillation V2 Gap Auditor", "status": "running", "taskSnippet": "只读深度缺口审计" }
          ]
        }
        """)

        let card = WaveCard(store: store, wave: runningWave, isFocusCard: true)
            .frame(width: 574)
            .padding(12)
            .background(Color.black)
            .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: card)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage, "运行态 WaveCard 应能离屏渲染为 CGImage")
        XCTAssertGreaterThan(cgImage.width, 0)
        XCTAssertGreaterThan(cgImage.height, 0)
    }

    // MARK: - 7. 两档卡住/慢响应（耗时偏长 vs 命令卡住）与宿主感知行动指引

    func testGuardrailAlertAndWorkerSummaryDecodeActionHintAndStalledActionabilityWithBackCompat() throws {
        let waveWithNewFields = try decodeWave("""
        {
          "id": "w-new-fields",
          "mode": "parallel_wave",
          "isRunning": true,
          "health": "watch",
          "activeGuardrail": {
            "code": "stalled",
            "severity": "amber",
            "proactiveBanner": true,
            "reason": "运行 cargo test 已跑 1m 14s",
            "steeringPrompt": "检查 cargo test 进度",
            "actionHint": "工具自带 120s 超时，建议再等 46s"
          },
          "workers": [
            {
              "sessionId": "w-soft",
              "agentType": "pi",
              "role": "worker",
              "roleTitle": "跑全量单测",
              "liveState": "stalled",
              "isRunning": true,
              "stalledDetail": "已运行 1m 14s · 工具会在超时后自动回收",
              "stalledActionability": "wait_for_timeout"
            },
            {
              "sessionId": "w-hard",
              "agentType": "pi",
              "role": "worker",
              "roleTitle": "卡死构建",
              "liveState": "stalled",
              "isRunning": false,
              "stalledDetail": "模型流断连 · 已停滞 3m 10s",
              "stalledActionability": "manual_interrupt"
            }
          ]
        }
        """)

        let guardrail = try XCTUnwrap(waveWithNewFields.activeGuardrail)
        XCTAssertEqual(guardrail.actionHint, "工具自带 120s 超时，建议再等 46s")

        let softWorker = try XCTUnwrap(waveWithNewFields.workers.first { $0.sessionId == "w-soft" })
        XCTAssertEqual(softWorker.stalledActionability, "wait_for_timeout")
        XCTAssertTrue(softWorker.isSoftSlow)
        XCTAssertFalse(softWorker.isHardStalled)

        let hardWorker = try XCTUnwrap(waveWithNewFields.workers.first { $0.sessionId == "w-hard" })
        XCTAssertEqual(hardWorker.stalledActionability, "manual_interrupt")
        XCTAssertFalse(hardWorker.isSoftSlow)
        XCTAssertTrue(hardWorker.isHardStalled)

        // 旧版 daemon JSON 缺失新字段时必须 100% 向后兼容
        let legacyWave = try decodeWave("""
        {
          "id": "w-legacy",
          "mode": "single_turn",
          "isRunning": true,
          "health": "alert",
          "activeGuardrail": {
            "code": "stalled",
            "severity": "red",
            "proactiveBanner": true,
            "reason": "调用命令 npm test 已跑 4m",
            "steeringPrompt": "中断 npm test"
          },
          "workers": [
            {
              "sessionId": "w-legacy-1",
              "agentType": "claude-code",
              "liveState": "stalled",
              "isRunning": true
            }
          ]
        }
        """)
        XCTAssertNil(legacyWave.activeGuardrail?.actionHint)
        let legacyWorker = try XCTUnwrap(legacyWave.workers.first)
        XCTAssertNil(legacyWorker.stalledActionability)
        XCTAssertFalse(legacyWorker.isSoftSlow)
        XCTAssertTrue(legacyWorker.isHardStalled)
    }

    func testResolveStalledAlertPresentationAcrossObservationAndHostFallbacks() throws {
        // 1) amber 温和观察态：命令耗时偏长（带默认兜底 + 带后端 actionHint）
        let amberWave = try decodeWave("""
        {
          "id": "w-amber",
          "mode": "single_turn",
          "isRunning": true,
          "health": "watch",
          "agentTypes": ["antigravity"],
          "workers": [
            {
              "sessionId": "s-amber",
              "agentType": "antigravity",
              "liveState": "stalled",
              "isRunning": true,
              "stalledActionability": "wait_for_timeout"
            }
          ]
        }
        """)
        let amberCmdGuardrail = GuardrailAlert(
            code: "stalled",
            severity: "amber",
            proactiveBanner: true,
            reason: "调用命令 swift test 已跑 1m 20s",
            steeringPrompt: "等待测试完成"
        )
        let amberCmdResult = WaveCard.resolveStalledAlertPresentation(
            guardrail: amberCmdGuardrail,
            wave: amberWave,
            reason: amberCmdGuardrail.reason
        )
        XCTAssertEqual(amberCmdResult.badge, "耗时偏长")
        XCTAssertEqual(amberCmdResult.location, "耗时较平时偏长 · 若属正常任务可点忽略")

        let amberSlowWithHint = GuardrailAlert(
            code: "stalled",
            severity: "amber",
            proactiveBanner: true,
            reason: "正在等待模型返回",
            steeringPrompt: "再观察一下",
            actionHint: "预计还需 20s"
        )
        let amberSlowResult = WaveCard.resolveStalledAlertPresentation(
            guardrail: amberSlowWithHint,
            wave: amberWave,
            reason: amberSlowWithHint.reason
        )
        XCTAssertEqual(amberSlowResult.badge, "进展偏慢")
        XCTAssertEqual(amberSlowResult.location, "预计还需 20s")

        // 非 .alert 健康态绝不在顶部渲染红色「卡住」
        XCTAssertNotEqual(WaveCard.resolveStatusKind(for: amberWave), .stalled)
        XCTAssertNotEqual(WaveCard.resolveStatusLabel(for: amberWave), "卡住")

        // 2) 红卡 + 后端显式 actionHint
        let redWithHint = GuardrailAlert(
            code: "stalled",
            severity: "red",
            proactiveBanner: true,
            reason: "运行 vite dev 已跑 5m 10s",
            steeringPrompt: "改用单次构建命令",
            actionHint: "后台服务占住了端口，请改用 build 验证"
        )
        let cliWave = try decodeWave("""
        {
          "id": "w-cli",
          "mode": "single_turn",
          "isRunning": true,
          "health": "alert",
          "agentTypes": ["claude-code"]
        }
        """)
        let explicitResult = WaveCard.resolveStalledAlertPresentation(
            guardrail: redWithHint,
            wave: cliWave,
            reason: redWithHint.reason
        )
        XCTAssertEqual(explicitResult.badge, "命令卡住")
        XCTAssertEqual(explicitResult.location, "后台服务占住了端口，请改用 build 验证")

        // 3) 红卡 + Antigravity 子任务兜底（无 actionHint）
        let agySubtaskWave = try decodeWave("""
        {
          "id": "w-agy-sub",
          "mode": "parallel_wave",
          "isOrchestrated": true,
          "orchestratorAgentType": "antigravity",
          "agentTypes": ["antigravity", "pi"],
          "isRunning": true,
          "health": "alert"
        }
        """)
        let redSubtaskGuardrail = GuardrailAlert(
            code: "stalled",
            severity: "red",
            proactiveBanner: true,
            reason: "子任务调用命令 swift test 已跑 4m 05s",
            steeringPrompt: "中止卡住子任务并重派"
        )
        let agySubtaskResult = WaveCard.resolveStalledAlertPresentation(
            guardrail: redSubtaskGuardrail,
            wave: agySubtaskWave,
            reason: redSubtaskGuardrail.reason
        )
        XCTAssertEqual(agySubtaskResult.badge, "命令卡住")
        XCTAssertEqual(agySubtaskResult.location, "子任务疑似死挂 · 复制止损指令发给主控中止或重派")

        // Antigravity 主步（不含"子任务"）
        let redHostStepGuardrail = GuardrailAlert(
            code: "stalled",
            severity: "red",
            proactiveBanner: true,
            reason: "运行 xcodebuild 已跑 3m 40s",
            steeringPrompt: "停止该步并换轻量校验"
        )
        let agyHostResult = WaveCard.resolveStalledAlertPresentation(
            guardrail: redHostStepGuardrail,
            wave: agySubtaskWave,
            reason: redHostStepGuardrail.reason
        )
        XCTAssertEqual(agyHostResult.badge, "命令卡住")
        XCTAssertEqual(agyHostResult.location, "疑似阻塞 · 切回宿主窗口停止该步，再粘纠偏")

        // 4) 红卡 + WorkBuddy / CodeBuddy 桌面客户端宿主兜底
        let workbuddyWave = try decodeWave("""
        {
          "id": "w-workbuddy",
          "mode": "single_turn",
          "isRunning": true,
          "health": "alert",
          "agentTypes": ["workbuddy"]
        }
        """)
        let workbuddyResult = WaveCard.resolveStalledAlertPresentation(
            guardrail: redHostStepGuardrail,
            wave: workbuddyWave,
            reason: redHostStepGuardrail.reason
        )
        XCTAssertEqual(workbuddyResult.badge, "命令卡住")
        XCTAssertEqual(workbuddyResult.location, "疑似阻塞 · 切回宿主窗口停止该步，再粘纠偏")

        let codebuddySubtaskWave = try decodeWave("""
        {
          "id": "w-codebuddy",
          "mode": "parallel_wave",
          "isOrchestrated": true,
          "orchestratorAgentType": "codebuddy",
          "agentTypes": ["codebuddy"],
          "isRunning": true,
          "health": "alert"
        }
        """)
        let codebuddySubtaskResult = WaveCard.resolveStalledAlertPresentation(
            guardrail: redSubtaskGuardrail,
            wave: codebuddySubtaskWave,
            reason: redSubtaskGuardrail.reason
        )
        XCTAssertEqual(codebuddySubtaskResult.badge, "命令卡住")
        XCTAssertEqual(codebuddySubtaskResult.location, "子任务疑似死挂 · 复制止损指令发给主控中止或重派")

        // 5) 红卡 + 终端 CLI 兜底
        let cliResult = WaveCard.resolveStalledAlertPresentation(
            guardrail: redHostStepGuardrail,
            wave: cliWave,
            reason: redHostStepGuardrail.reason
        )
        XCTAssertEqual(cliResult.badge, "命令卡住")
        XCTAssertEqual(cliResult.location, "不会自动恢复 · 切终端按 Esc 中断，再粘纠偏")
    }

    @MainActor
    func testWaveCardWithSoftSlowSubtaskRendersOffscreenAndDoesNotCountSoftSlowAsDone() throws {
        let store = makeIsolatedStore()
        store.setExpanded(true)

        let softSlowWave = try decodeWave("""
        {
          "id": "w-soft-slow-subtask",
          "mode": "parallel_wave",
          "isOrchestrated": true,
          "orchestratorAgentType": "antigravity",
          "title": "并行运行测试与类型检查",
          "isRunning": true,
          "startedAt": 1796950000000,
          "agentTypes": ["antigravity", "pi"],
          "primarySessionId": "s-orch",
          "health": "watch",
          "evidenceLevel": "static_only",
          "activeGuardrail": {
            "code": "stalled",
            "severity": "amber",
            "proactiveBanner": true,
            "reason": "子任务调用命令 swift test 已跑 1m 14s",
            "steeringPrompt": "等待超时回收或缩小测试范围"
          },
          "workers": [
            {
              "sessionId": "s-orch",
              "agentType": "antigravity",
              "role": "orchestrator",
              "roleTitle": "主控协调",
              "liveState": "thinking",
              "isRunning": true,
              "health": "healthy",
              "evidenceLevel": "static_only"
            },
            {
              "sessionId": "s-slow-child",
              "agentType": "pi",
              "role": "worker",
              "roleTitle": "全量单测回归",
              "liveState": "stalled",
              "isRunning": true,
              "health": "watch",
              "evidenceLevel": "static_only",
              "stalledDetail": "已运行 1m 14s · 工具会在超时后自动回收",
              "stalledActionability": "wait_for_timeout"
            },
            {
              "sessionId": "s-done-child",
              "agentType": "pi",
              "role": "worker",
              "roleTitle": "TypeScript 类型检查",
              "liveState": "idle",
              "isRunning": false,
              "health": "healthy",
              "evidenceLevel": "verified_pass"
            }
          ]
        }
        """)

        let rows = WaveSubtasksSection.buildSubtaskRows(for: softSlowWave)
        XCTAssertEqual(rows.count, 2)
        let counts = WaveSubtasksSection.summarizeRows(rows)
        XCTAssertEqual(counts.softSlow, 1)
        XCTAssertEqual(counts.hardStalled, 0)
        XCTAssertEqual(counts.running, 0)
        XCTAssertEqual(counts.done, 1, "softSlow 子任务绝不能被误算为已完成")

        let slowRow = try XCTUnwrap(rows.first { $0.id == "worker-s-slow-child" })
        XCTAssertTrue(slowRow.isSoftSlow)
        XCTAssertFalse(slowRow.isHardStalled)
        XCTAssertEqual(slowRow.detail, "已运行 1m 14s · 工具会在超时后自动回收")

        let card = WaveCard(store: store, wave: softSlowWave, isFocusCard: true)
            .frame(width: 574)
            .padding(12)
            .background(Color.black)
            .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: card)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage, "含 softSlow 子任务的 WaveCard 应能离屏渲染为 CGImage")
        XCTAssertGreaterThan(cgImage.width, 0)
        XCTAssertGreaterThan(cgImage.height, 0)
    }

    // MARK: - 8. macOS 26 禁用修饰符静态校验

    func testTargetViewSourcesContainNoMacOS26ForbiddenModifiers() throws {
        let testFileURL = URL(fileURLWithPath: #filePath)
        let macosRoot = testFileURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()

        let relativePaths = [
            "Sources/AgentPulseNotch/Views/WaveSubsections.swift",
            "Sources/AgentPulseNotch/Views/WaveCardView.swift",
            "Sources/AgentPulseNotch/Views/DrawerSharedComponents.swift",
            "Sources/AgentPulseNotch/Views/NotchRootView.swift",
            "Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift",
            "Sources/AgentPulseNotch/Views/InteractionPromptCard.swift",
        ]
        let forbiddenTokens = [
            ".blur(",
            ".compositingGroup()",
            ".transition(.move(edge: .top))",
            "matchedGeometryEffect",
        ]

        for relativePath in relativePaths {
            let fileURL = macosRoot.appendingPathComponent(relativePath)
            let source = try String(contentsOf: fileURL, encoding: .utf8)
            let codeOnlyLines = source
                .components(separatedBy: .newlines)
                .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
                .joined(separator: "\n")

            for token in forbiddenTokens {
                XCTAssertFalse(
                    codeOnlyLines.contains(token),
                    "\(relativePath) 不得包含 macOS 26 禁用修饰符 \(token)"
                )
            }
        }
    }

    @MainActor
    func testSettledDoneWaveNeverInheritsWorkspaceOrResidualStalledAlertStrip() throws {
        let store = makeIsolatedStore()
        store.setExpanded(true)

        let staleStalledGuidance = try JSONDecoder().decode(
            SteeringGuidance.self,
            from: Data(
                """
                {
                  "decision": "intervene",
                  "headline": "当前步骤长时间无响应",
                  "detail": "已超过 120s 无输出",
                  "recommendedAction": "中断卡住命令",
                  "steeringPrompt": "中断当前卡住的 git clone 并检查 SSH 凭证"
                }
                """.utf8
            )
        )

        // 1. Completed focus wave (!isRunning, .done) even with stale wave/workspace stall banners MUST stay silent.
        let doneWaveWithStaleResidual = try decodeWave("""
        {
          "id": "w-pi-done",
          "mode": "single_turn",
          "title": "重新克隆 train-server",
          "summary": "克隆完成",
          "isRunning": false,
          "endedAt": 1759260050000,
          "agentTypes": ["pi"],
          "primarySessionId": "pi-train-1",
          "health": "healthy",
          "evidenceLevel": "static_only",
          "activeAlertBanner": "当前步骤长时间无响应",
          "activeGuardrail": {
            "code": "stalled",
            "severity": "red",
            "proactiveBanner": true,
            "reason": "当前步骤长时间无响应",
            "steeringPrompt": "中断当前卡住的 git clone"
          },
          "steeringGuidance": {
            "decision": "intervene",
            "headline": "当前步骤长时间无响应",
            "detail": "疑似卡住",
            "recommendedAction": "中断并重试",
            "steeringPrompt": "中断当前卡住的 git clone 并检查 SSH 凭证"
          },
          "workers": [
            {
              "sessionId": "pi-train-1",
              "agentType": "pi",
              "liveState": "idle",
              "isRunning": false
            }
          ]
        }
        """)

        let historicalStalledWave = try decodeWave("""
        {
          "id": "w-pi-hist-stalled",
          "mode": "single_turn",
          "isRunning": false,
          "endedAt": 1759259900000,
          "agentTypes": ["pi"],
          "primarySessionId": "pi-train-old",
          "health": "alert",
          "activeAlertBanner": "当前步骤长时间无响应",
          "steeringGuidance": {
            "decision": "intervene",
            "headline": "当前步骤长时间无响应",
            "detail": "历史卡住",
            "recommendedAction": "中断",
            "steeringPrompt": "停止旧步骤"
          }
        }
        """)

        XCTAssertEqual(WaveCard.resolveStatusKind(for: doneWaveWithStaleResidual), .done)
        XCTAssertTrue(WaveCard.isSettledCompletedWave(doneWaveWithStaleResidual))
        XCTAssertFalse(WaveCard.shouldShowUnifiedRunningAlerts(for: doneWaveWithStaleResidual))
        XCTAssertNil(
            WaveCard.resolveFinishedAlertStripContent(
                wave: doneWaveWithStaleResidual,
                alertBannerFallback: "当前步骤长时间无响应",
                guidanceFallback: staleStalledGuidance
            ),
            "「✓ 本轮已完成」卡片绝不能在下方挂载「当前步骤长时间无响应」+「复制纠偏指令」"
        )

        let staleWorkspace = WorkspaceSummary(
            id: "ws-train-server",
            projectName: "train-server-reclone",
            cwd: "/Users/dev/work/train-server-reclone",
            agentTypes: ["pi"],
            primarySessionId: "pi-train-1",
            isBusy: false,
            activeWorkerCount: 0,
            totalSessionCount: 1,
            health: .healthy,
            lastActivityAt: 1_759_260_050_000,
            headline: "本轮已完成",
            waves: [doneWaveWithStaleResidual, historicalStalledWave],
            steeringGuidance: staleStalledGuidance,
            activeAlertBanner: "当前步骤长时间无响应"
        )

        let settledFallbacks = ExpandedDrawerView.resolvedRuntimeFallbacks(
            for: doneWaveWithStaleResidual,
            in: staleWorkspace,
            isPrimaryWave: true
        )
        XCTAssertNil(settledFallbacks.alertBanner)
        XCTAssertNil(settledFallbacks.guidance)

        // 2. Settled aborted wave preserves genuine abort banner, while rejecting unrelated leaked runtime stall text.
        let abortedWave = try decodeWave("""
        {
          "id": "w-pi-aborted",
          "mode": "single_turn",
          "isRunning": false,
          "endedAt": 1759260060000,
          "agentTypes": ["pi"],
          "health": "alert",
          "stopAttribution": {
            "kind": "user_aborted",
            "severity": "amber",
            "label": "已中断"
          }
        }
        """)
        let abortStrip = try XCTUnwrap(
            WaveCard.resolveFinishedAlertStripContent(
                wave: abortedWave,
                alertBannerFallback: "当前步骤长时间无响应",
                guidanceFallback: staleStalledGuidance
            )
        )
        XCTAssertEqual(abortStrip.reason, "任务已中断")
        XCTAssertNil(abortStrip.steeringPrompt)

        // 3. Actively running wave still receives workspace runtime fallback cleanly.
        let runningHealthyWave = try decodeWave("""
        {
          "id": "w-pi-running",
          "mode": "single_turn",
          "isRunning": true,
          "agentTypes": ["pi"],
          "health": "watch"
        }
        """)
        let runningWorkspace = WorkspaceSummary(
            id: "ws-train-running",
            projectName: "train-server-reclone",
            cwd: "/Users/dev/work/train-server-reclone",
            agentTypes: ["pi"],
            primarySessionId: "pi-train-2",
            isBusy: true,
            activeWorkerCount: 1,
            totalSessionCount: 1,
            health: .alert,
            lastActivityAt: 1_759_260_070_000,
            headline: "执行中",
            waves: [runningHealthyWave],
            steeringGuidance: staleStalledGuidance,
            activeAlertBanner: "当前步骤长时间无响应"
        )
        let runningFallbacks = ExpandedDrawerView.resolvedRuntimeFallbacks(
            for: runningHealthyWave,
            in: runningWorkspace,
            isPrimaryWave: true
        )
        XCTAssertEqual(runningFallbacks.alertBanner, "当前步骤长时间无响应")
        XCTAssertEqual(runningFallbacks.guidance?.steeringPrompt, staleStalledGuidance.steeringPrompt)

        // 4. Offscreen render settled card & drawer cleanly without crash.
        let cardRenderer = ImageRenderer(
            content: WaveCard(store: store, wave: doneWaveWithStaleResidual, isFocusCard: true)
                .frame(width: 460)
                .background(Color.black)
                .environment(\.colorScheme, .dark)
        )
        cardRenderer.scale = 2.0
        XCTAssertNotNil(cardRenderer.cgImage)
    }

    func testActiveStalledWaveWithLegacyDeliveryReceiptKeepsTabRedAndCardAlertSynchronized() throws {
        // 复现 TRA-1847 线上竞态：旧/异常快照同时带 stalled 红灯护栏和 premature verified_pass 时，
        // 顶栏红点与卡内红框必须保持 1:1 严格一致——卡片必须展示 .stalled 红框，绝不能吞掉告警假装已通过。
        let stalledWithReceipt = try decodeWave("""
        {
          "id": "w-tra-1847-stalled",
          "mode": "single_turn",
          "isRunning": false,
          "agentTypes": ["pi"],
          "primarySessionId": "pi-tra-1847",
          "health": "alert",
          "workers": [
            {
              "sessionId": "pi-tra-1847",
              "agentType": "pi",
              "liveState": "stalled",
              "isRunning": false
            }
          ],
          "deliveryReceipt": {
            "verdict": "verified_pass",
            "summary": "改 2 文件 · 验证通过",
            "mutatedSourceFiles": 2
          },
          "activeGuardrail": {
            "code": "stalled",
            "severity": "red",
            "proactiveBanner": true,
            "reason": "python3 已运行 1m 11s（平时 <22s）· 进程静默挂起（CPU 0%）",
            "steeringPrompt": "中止并排查阻塞"
          }
        }
        """)

        XCTAssertTrue(stalledWithReceipt.hasVisibleRedAlert())
        XCTAssertEqual(WaveCard.resolveStatusKind(for: stalledWithReceipt), .stalled)
        XCTAssertFalse(WaveCard.isSettledCompletedWave(stalledWithReceipt))
        XCTAssertTrue(WaveCard.shouldShowUnifiedRunningAlerts(for: stalledWithReceipt))

        // 反向不变量：若只是已结束波次残留了非红灯或已收口 idle 状态下的 stalled guardrail，顶栏绝不能无故亮红点
        let settledWithStaleAmberGuardrail = try decodeWave("""
        {
          "id": "w-settled-stale-guardrail",
          "mode": "single_turn",
          "isRunning": false,
          "endedAt": 1759260000000,
          "agentTypes": ["pi"],
          "primarySessionId": "pi-done",
          "health": "healthy",
          "workers": [
            {
              "sessionId": "pi-done",
              "agentType": "pi",
              "liveState": "idle",
              "isRunning": false
            }
          ],
          "deliveryReceipt": {
            "verdict": "verified_pass",
            "summary": "改 2 文件 · 验证通过",
            "mutatedSourceFiles": 2
          },
          "activeGuardrail": {
            "code": "stalled",
            "severity": "amber",
            "proactiveBanner": true,
            "reason": "历史耗时偏长",
            "steeringPrompt": "忽略"
          }
        }
        """)

        XCTAssertFalse(settledWithStaleAmberGuardrail.hasVisibleRedAlert())
        XCTAssertEqual(WaveCard.resolveStatusKind(for: settledWithStaleAmberGuardrail), .verifiedPass)
        XCTAssertFalse(WaveCard.shouldShowUnifiedRunningAlerts(for: settledWithStaleAmberGuardrail))
    }

    @MainActor
    func testMoreActionsMenuOnlyShowsForRunningSteerableWaves() throws {
        let settledWithAction = try decodeWave("""
        {
          "id": "w-settled-diagnose",
          "mode": "single_turn",
          "isRunning": false,
          "actionCount": 3,
          "summary": "旧缓存结论：完成了重构",
          "decisionNote": "旧关注点：记得补测",
          "hasRealAiNarrative": true,
          "agentTypes": ["antigravity"]
        }
        """)
        let runningSteerable = try decodeWave("""
        {
          "id": "w-running-steerable",
          "mode": "single_turn",
          "isRunning": true,
          "actionCount": 3,
          "agentTypes": ["antigravity"],
          "steeringCapabilities": {
            "canSoftInject": true,
            "canHardBrake": true
          }
        }
        """)
        let runningNonSteerable = try decodeWave("""
        {
          "id": "w-running-nonsteerable",
          "mode": "single_turn",
          "isRunning": true,
          "actionCount": 1,
          "agentTypes": ["antigravity"],
          "steeringCapabilities": {
            "canSoftInject": false,
            "canHardBrake": false
          }
        }
        """)

        // 4 段式架构已移除头部 `···` 盲盒；插话/暂停入口统一沉到底部 Zone 4 固定交互槽
        XCTAssertFalse(WaveCard.shouldShowMoreActionsTrigger(for: settledWithAction))
        XCTAssertFalse(WaveCard.shouldShowMoreActionsTrigger(for: runningNonSteerable))
        XCTAssertFalse(WaveCard.shouldShowMoreActionsTrigger(for: runningSteerable))
        XCTAssertTrue(WaveCard.shouldShowBottomCommandDock(for: runningSteerable))
        XCTAssertFalse(WaveCard.shouldShowBottomCommandDock(for: runningNonSteerable))
    }

    @MainActor
    func testFilterSourceChangesExcludesEphemeralHarnessArtifactsAndExplainsMissingFiles() {
        let changes: [FileChangeSummary] = [
            FileChangeSummary(
                path: "/Users/dev/multica_workspaces/ws/b70d/workdir/reply.md",
                addedLines: 29,
                removedLines: 0,
                symbols: [],
                editCount: 1
            ),
            FileChangeSummary(
                path: "/Users/dev/multica_workspaces/ws/b70d/workdir/.agent_context/state.json",
                addedLines: 12,
                removedLines: 0,
                symbols: [],
                editCount: 1
            ),
            FileChangeSummary(
                path: "/Users/dev/multica_workspaces/ws/b70d/workdir/train-server/src/Foo.java",
                addedLines: 15,
                removedLines: 3,
                symbols: [],
                editCount: 1
            ),
            FileChangeSummary(
                path: "/Users/dev/multica_workspaces/ws/b70d/workdir/验证记录-v1.md",
                addedLines: 20,
                removedLines: 0,
                symbols: [],
                editCount: 1
            ),
        ]

        let filtered = WaveCard.filterSourceChanges(changes)
        XCTAssertEqual(
            filtered.map(\.path),
            [
                "/Users/dev/multica_workspaces/ws/b70d/workdir/train-server/src/Foo.java",
                "/Users/dev/multica_workspaces/ws/b70d/workdir/验证记录-v1.md",
            ]
        )
        XCTAssertTrue(
            WaveCodeChangesSection.isTemporaryPath(
                "/Users/dev/multica_workspaces/ws/b70d/workdir/reply.md"
            )
        )
        XCTAssertFalse(
            WaveCodeChangesSection.isTemporaryPath(
                "/Users/dev/project/docs/reply.md"
            )
        )

        XCTAssertTrue(
            ApprovalDiffReviewWindowController.resolveWaveEmptyReason(
                filteredChangeCount: 1,
                previewEmptyReasons: ["文件不存在或不在 Git 仓库内"]
            ).contains("可能为发完即删的临时文件")
        )
        XCTAssertEqual(
            ApprovalDiffReviewWindowController.resolveWaveEmptyReason(
                filteredChangeCount: 1,
                previewEmptyReasons: ["当前工作区无未提交的 Git 差异（可能已提交或已还原）"]
            ),
            "当前工作区无有效代码差异（改动可能已还原）"
        )
    }

    // MARK: - Topology Drilldown Push/Pop Transition

    @MainActor
    func testTopologyDrilldownUsesZStackDirectionalSlideTransitionAndRendersCleanly() throws {
        XCTAssertEqual(WaveCard.topologyDrilldownPushOffset, 32)
        XCTAssertEqual(WaveCard.topologyMainCardPushOffset, -24)
        XCTAssertEqual(WaveCard.topologyDrilldownExitDuration, 0.14)
        XCTAssertEqual(WaveCard.topologyMainCardExitDuration, 0.12)

        // Ensure both standard and reduce-motion transition builders construct cleanly.
        _ = WaveCard.topologyDrilldownTransition(reduceMotion: false)
        _ = WaveCard.topologyDrilldownTransition(reduceMotion: true)
        _ = WaveCard.topologyMainCardTransition(reduceMotion: false)
        _ = WaveCard.topologyMainCardTransition(reduceMotion: true)

        let sourceURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/WaveCardView.swift")
        let source = try String(contentsOf: sourceURL, encoding: .utf8)

        XCTAssertTrue(
            source.contains("let cardSurface = ZStack(alignment: .top) {"),
            "Topology drilldown switch must use ZStack(alignment: .top) to avoid vertical height doubling"
        )
        XCTAssertTrue(
            source.contains(".transition(Self.topologyDrilldownTransition(reduceMotion: reduceMotion))"),
            "Drilldown view must use directional push/pop transition"
        )
        XCTAssertTrue(
            source.contains(".transition(Self.topologyMainCardTransition(reduceMotion: reduceMotion))"),
            "Main card must use counter-directional push/pop transition"
        )
        XCTAssertTrue(
            source.contains("private struct HorizontalSlideOpacityModifier: ViewModifier"),
            "WaveCardView must define HorizontalSlideOpacityModifier"
        )

        let store = makeIsolatedStore()
        store.setExpanded(true)
        let waveWithTopology = try decodeWave("""
        {
          "id": "w-topo-slide",
          "mode": "parallel_wave",
          "isRunning": true,
          "topology": {
            "rootId": "root",
            "nodes": [
              {
                "id": "root",
                "label": "Coordinator",
                "role": "coordinator",
                "state": "running",
                "children": ["child-1"]
              },
              {
                "id": "child-1",
                "parentId": "root",
                "label": "Worker",
                "role": "subagent",
                "state": "running",
                "children": []
              }
            ],
            "edges": [
              { "from": "root", "to": "child-1", "kind": "spawn" }
            ]
          }
        }
        """)
        let card = WaveCard(store: store, wave: waveWithTopology, isFocusCard: true)
        let host = NSHostingView(rootView: card.frame(width: 440))
        host.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(host.fittingSize.height, 0)
    }
}
