import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class BtwSideAskUITests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "BtwSideAskUITests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func decodeWave(_ json: String) throws -> WorkWave {
        try JSONDecoder().decode(WorkWave.self, from: Data(json.utf8))
    }

    // MARK: - 1. Pure Helper Tests

    func testDetectBtwPrefix() {
        let lower = WaveCard.detectBtwPrefix(in: "/btw 刚才改了哪几个文件？")
        XCTAssertTrue(lower.matched)
        XCTAssertEqual(lower.remainder, "刚才改了哪几个文件？")

        let upper = WaveCard.detectBtwPrefix(in: "/BTW   why skip utils.ts?")
        XCTAssertTrue(upper.matched)
        XCTAssertEqual(upper.remainder, "why skip utils.ts?")

        let tab = WaveCard.detectBtwPrefix(in: "/btw\t测试挂在哪一行")
        XCTAssertTrue(tab.matched)
        XCTAssertEqual(tab.remainder, "测试挂在哪一行")

        let newline = WaveCard.detectBtwPrefix(in: "/btw\n总结一下")
        XCTAssertTrue(newline.matched)
        XCTAssertEqual(newline.remainder, "总结一下")

        let emptyRemainder = WaveCard.detectBtwPrefix(in: "/btw   ")
        XCTAssertTrue(emptyRemainder.matched)
        XCTAssertEqual(emptyRemainder.remainder, "")

        let bareCommand = WaveCard.detectBtwPrefix(in: "/btw")
        XCTAssertFalse(bareCommand.matched)
        XCTAssertEqual(bareCommand.remainder, "/btw")

        let nonMatching = WaveCard.detectBtwPrefix(in: "/btwx hello")
        XCTAssertFalse(nonMatching.matched)
        XCTAssertEqual(nonMatching.remainder, "/btwx hello")

        let normalText = WaveCard.detectBtwPrefix(in: "请帮我检查 /btw 逻辑")
        XCTAssertFalse(normalText.matched)
        XCTAssertEqual(normalText.remainder, "请帮我检查 /btw 逻辑")
    }

    func testShouldShowSettledBtwTriggerAcrossCardStates() throws {
        // Running + live steering -> uses liveSteeringBottomDock, NOT standalone header button
        let runningSteering = try decodeWave("""
        {
          "id": "w-run-steer",
          "mode": "single_turn",
          "isRunning": true,
          "startedAt": 1000,
          "title": "运行中可纠偏",
          "agentTypes": ["pi"],
          "primarySessionId": "s-1",
          "workers": [],
          "executionSurface": "headless_orchestrated",
          "steeringCapabilities": { "canSoftInject": true, "canHardBrake": true }
        }
        """)
        XCTAssertFalse(WaveCard.shouldShowSettledBtwTrigger(for: runningSteering, isStalled: false))

        // Stalled + live steering -> uses liveSteeringBottomDock
        let stalledSteering = try decodeWave("""
        {
          "id": "w-stalled-steer",
          "mode": "single_turn",
          "isRunning": false,
          "startedAt": 1000,
          "title": "卡住可纠偏",
          "agentTypes": ["pi"],
          "primarySessionId": "s-2",
          "workers": [],
          "health": "alert",
          "executionSurface": "headless_orchestrated",
          "steeringCapabilities": { "canSoftInject": true, "canHardBrake": true }
        }
        """)
        XCTAssertFalse(WaveCard.shouldShowSettledBtwTrigger(for: stalledSteering, isStalled: true))

        // Settled external task -> uses settledReworkBottomDock
        let settledExternal = try decodeWave("""
        {
          "id": "w-ext-done",
          "mode": "single_turn",
          "isRunning": false,
          "startedAt": 1000,
          "endedAt": 5000,
          "title": "已结束外部任务",
          "agentTypes": ["pi"],
          "primarySessionId": "s-3",
          "workers": [],
          "executionSurface": "headless_orchestrated",
          "externalTask": {
            "provider": "multica",
            "issueId": "issue-123",
            "identifier": "TRA-123",
            "title": "外部任务"
          }
        }
        """)
        XCTAssertFalse(WaveCard.shouldShowSettledBtwTrigger(for: settledExternal, isStalled: false))

        // Settled local wave -> NO permanent bottom dock, MUST show subtle header trigger
        let settledLocal = try decodeWave("""
        {
          "id": "w-local-done",
          "mode": "single_turn",
          "isRunning": false,
          "startedAt": 1000,
          "endedAt": 5000,
          "title": "已结束本地波次",
          "agentTypes": ["claude-code"],
          "primarySessionId": "s-4",
          "workers": []
        }
        """)
        XCTAssertTrue(WaveCard.shouldShowSettledBtwTrigger(for: settledLocal, isStalled: false))

        // Running non-steering wave (e.g. Copilot-style) -> NO permanent bottom dock, MUST show subtle header trigger
        let runningNoSteering = try decodeWave("""
        {
          "id": "w-copilot-run",
          "mode": "single_turn",
          "isRunning": true,
          "startedAt": 1000,
          "title": "Copilot 运行中",
          "agentTypes": ["copilot"],
          "primarySessionId": "s-5",
          "workers": []
        }
        """)
        XCTAssertTrue(WaveCard.shouldShowSettledBtwTrigger(for: runningNoSteering, isStalled: false))
    }

    func testDockModeSegmentLabels() {
        let steering = WaveCard.dockModeSegmentLabels(isSettledExternal: false)
        XCTAssertEqual(steering.primary, "纠偏")
        XCTAssertEqual(steering.sideAsk, "/btw")

        let external = WaveCard.dockModeSegmentLabels(isSettledExternal: true)
        XCTAssertEqual(external.primary, "评论")
        XCTAssertEqual(external.sideAsk, "/btw")
    }

    func testFormattedSourceLabelMapping() {
        XCTAssertEqual(BtwSideAskStrip.formattedSourceLabel("pi-models-json"), "Pi 自动发现")
        XCTAssertEqual(BtwSideAskStrip.formattedSourceLabel("claude-settings"), "Claude 配置")
        XCTAssertEqual(BtwSideAskStrip.formattedSourceLabel("codex-config"), "Codex 配置")
        XCTAssertEqual(BtwSideAskStrip.formattedSourceLabel("cc-switch"), "cc-switch")
        XCTAssertEqual(BtwSideAskStrip.formattedSourceLabel("env"), "环境变量")
        XCTAssertEqual(BtwSideAskStrip.formattedSourceLabel("vigil-config"), "自定义模型")
        XCTAssertEqual(BtwSideAskStrip.formattedSourceLabel("custom-proxy"), "custom-proxy")
        XCTAssertNil(BtwSideAskStrip.formattedSourceLabel(nil))
        XCTAssertNil(BtwSideAskStrip.formattedSourceLabel("   "))
    }

    // MARK: - 2. Offscreen NSHostingView Render Tests

    @MainActor
    private func renderOffscreen(_ view: some View, width: CGFloat) -> NSHostingView<AnyView> {
        let host = NSHostingView(rootView: AnyView(view.frame(width: width)))
        host.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(host.fittingSize.height, 0)
        return host
    }

    @MainActor
    func testOffscreenRenderBtwSideAskStripAllPhases() {
        let turns = [
            BtwEphemeralTurnDTO(
                question: "刚才改了哪几个文件？",
                answer: "修改了 `WaveCardView.swift` 和 `BtwSideAskStrip.swift`。",
                createdAt: 1_765_000_000_001,
                modelLabel: "deepseek-chat"
            ),
            BtwEphemeralTurnDTO(
                question: "有运行测试吗？",
                answer: "尚未运行，仅做了语法校验。",
                createdAt: 1_765_000_000_002,
                modelLabel: "deepseek-chat"
            ),
            BtwEphemeralTurnDTO(
                question: "下一步建议做什么？",
                answer: "先执行 **swift test** 验证全部协议与 UI 回归测试，再执行 `mcak dev`。",
                createdAt: 1_765_000_000_003,
                modelLabel: "deepseek-chat"
            ),
        ]

        let states: [BtwWaveSessionState] = [
            BtwWaveSessionState(
                waveId: "w-ask",
                activeRequestId: "r-1",
                phase: .asking,
                currentQuestion: "为什么没动 utils.ts？"
            ),
            BtwWaveSessionState(
                waveId: "w-stream",
                activeRequestId: "r-2",
                phase: .streaming,
                currentQuestion: "现在进度如何？",
                streamingAnswer: "正在检查 `BtwSideAskStrip` 的 **548pt** 宽度边界与有界滚动。",
                lastSeq: 3,
                turns: Array(turns.prefix(1)),
                modelLabel: "deepseek-chat",
                source: "pi-models-json"
            ),
            BtwWaveSessionState(
                waveId: "w-done",
                phase: .done,
                currentQuestion: turns.last!.question,
                turns: turns,
                modelLabel: "deepseek-chat",
                source: "pi-models-json",
                redactedCount: 2
            ),
            BtwWaveSessionState(
                waveId: "w-fallback",
                phase: .fallback,
                currentQuestion: "报错原因是什么？",
                userMessage: "本机暂未检测到可用的模型凭证，已打包当前波次上下文",
                fallbackPrompt: "背景摘要：...\n问题：报错原因是什么？"
            ),
            BtwWaveSessionState(
                waveId: "w-failed",
                phase: .failed,
                currentQuestion: "测试为何失败？",
                errorCode: "auth_failed",
                userMessage: "模型凭证鉴权失败，请检查配置",
                fallbackPrompt: "背景摘要：...\n问题：测试为何失败？"
            ),
        ]

        for state in states {
            let strip = BtwSideAskStrip(
                session: state,
                canConvertToSteering: true,
                isAnimating: false,
                onDismiss: {},
                onCancel: {},
                onCopyAnswer: { _ in },
                onCopyFallback: { _ in },
                onOpenModelSettings: {},
                onRetry: { _ in },
                onConvertToSteering: { _ in },
                onFocusFollowUp: {}
            )
            _ = renderOffscreen(strip, width: 548)
            _ = renderOffscreen(strip, width: 580)
        }
    }

    @MainActor
    func testOffscreenRenderWaveCardWithActiveBtwStrip() throws {
        let client = PulseSocketClient(socketPath: "/tmp/nonexistent-btw-ui-\(UUID().uuidString).sock")
        client.onSendForTesting = { _ in }
        client.onSendRawJsonForTesting = { _ in }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        store.isExpanded = true
        store.visualExpanded = true
        store.handleConnectionStatusChanged(true)

        let runningWave = try decodeWave("""
        {
          "id": "w-btw-running",
          "mode": "single_turn",
          "isRunning": true,
          "startedAt": 1760000000000,
          "title": "重构 /btw 浮条布局",
          "summary": "正在更新 WaveCardView",
          "agentTypes": ["pi"],
          "primarySessionId": "s-btw-1",
          "workers": [],
          "executionSurface": "headless_orchestrated",
          "steeringCapabilities": { "canSoftInject": true, "canHardBrake": true }
        }
        """)
        store.submitBtwAsk(waveId: runningWave.id, sessionId: "s-btw-1", question: "改动了几个文件？")
        let reqId = try XCTUnwrap(store.btwSession(for: runningWave.id)?.activeRequestId)
        store.handle(.btwAskResult(BtwAskResultDTO(
            requestId: reqId,
            waveId: runningWave.id,
            ok: true,
            answer: "目前仅修改了 `WaveCardView.swift` 与 `BtwSideAskStrip.swift`。",
            channel: "http_direct",
            modelLabel: "deepseek-chat",
            source: "pi-models-json",
            redactedCount: 1
        )))

        let runningCard = WaveCard(store: store, wave: runningWave, isFocusCard: true)
        _ = renderOffscreen(runningCard, width: 548)

        let settledWave = try decodeWave("""
        {
          "id": "w-btw-settled",
          "mode": "single_turn",
          "isRunning": false,
          "startedAt": 1760000000000,
          "endedAt": 1760000030000,
          "title": "已完成本地波次",
          "summary": "已完成协议与 UI 检查",
          "agentTypes": ["claude-code"],
          "primarySessionId": "s-btw-2",
          "workers": []
        }
        """)
        store.submitBtwAsk(waveId: settledWave.id, sessionId: "s-btw-2", question: "总结一下本轮结论")
        let settledCard = WaveCard(store: store, wave: settledWave, isFocusCard: true)
        _ = renderOffscreen(settledCard, width: 548)
    }

    @MainActor
    func testOffscreenRenderWaveCardDockModeSwitcherAllStates() throws {
        let client = PulseSocketClient(socketPath: "/tmp/nonexistent-btw-switcher-\(UUID().uuidString).sock")
        client.onSendForTesting = { _ in }
        client.onSendRawJsonForTesting = { _ in }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        store.isExpanded = true
        store.visualExpanded = true
        store.handleConnectionStatusChanged(true)

        let runningSteeringWave = try decodeWave("""
        {
          "id": "w-switcher-running",
          "mode": "single_turn",
          "isRunning": true,
          "startedAt": 1760000000000,
          "title": "运行中两段切换胶囊回归",
          "summary": "正在校验纠偏与 /btw 切换布局",
          "agentTypes": ["pi"],
          "primarySessionId": "s-sw-1",
          "workers": [],
          "executionSurface": "headless_orchestrated",
          "steeringCapabilities": { "canSoftInject": true, "canHardBrake": true }
        }
        """)

        let settledExternalWave = try decodeWave("""
        {
          "id": "w-switcher-external",
          "mode": "single_turn",
          "isRunning": false,
          "startedAt": 1760000000000,
          "endedAt": 1760000045000,
          "title": "已结束外部任务两段切换回归",
          "summary": "正在校验评论与 /btw 切换布局",
          "agentTypes": ["pi"],
          "primarySessionId": "s-sw-2",
          "workers": [],
          "executionSurface": "headless_orchestrated",
          "externalTask": {
            "provider": "multica",
            "issueId": "issue-sw-2",
            "identifier": "TRA-900",
            "title": "外部任务"
          }
        }
        """)

        let settledLocalWave = try decodeWave("""
        {
          "id": "w-switcher-local",
          "mode": "single_turn",
          "isRunning": false,
          "startedAt": 1760000000000,
          "endedAt": 1760000020000,
          "title": "本地波次独立 /btw 模式回归",
          "summary": "已完成本地检查",
          "agentTypes": ["claude-code"],
          "primarySessionId": "s-sw-3",
          "workers": []
        }
        """)

        // Running steering: default & /btw
        _ = renderOffscreen(
            WaveCard.makeForBtwTesting(
                store: store,
                wave: runningSteeringWave,
                isBtwModeActive: false
            ),
            width: 548
        )
        _ = renderOffscreen(
            WaveCard.makeForBtwTesting(
                store: store,
                wave: runningSteeringWave,
                isBtwModeActive: true
            ),
            width: 548
        )

        // Settled external task: default & /btw
        _ = renderOffscreen(
            WaveCard.makeForBtwTesting(
                store: store,
                wave: settledExternalWave,
                isBtwModeActive: false
            ),
            width: 548
        )
        _ = renderOffscreen(
            WaveCard.makeForBtwTesting(
                store: store,
                wave: settledExternalWave,
                isBtwModeActive: true
            ),
            width: 548
        )

        // Settled local wave: standalone /btw capsule badge + dismiss × button
        _ = renderOffscreen(
            WaveCard.makeForBtwTesting(
                store: store,
                wave: settledLocalWave,
                isBtwModeActive: true,
                isStandaloneBtwComposerOpen: true
            ),
            width: 548
        )
    }
}
