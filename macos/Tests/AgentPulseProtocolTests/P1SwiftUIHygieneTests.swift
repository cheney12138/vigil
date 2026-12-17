import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class P1SwiftUIHygieneTests: XCTestCase {

    // MARK: - Helpers

    @MainActor
    private func makeIsolatedStore() -> PulseStore {
        let suiteName = "P1SwiftUIHygieneTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(userDefaults: defaults)
    }

    private func makeSampleWave(isRunning: Bool = true) throws -> WorkWave {
        let json = """
        {
          "id": "wave-1",
          "mode": "single_turn",
          "title": "实现渲染性能优化",
          "summary": "测试波次",
          "userPrompt": "测试波次",
          "agentTypes": ["claude"],
          "startedAt": 1759260000000,
          "isRunning": \(isRunning),
          "runningWorkerCount": \(isRunning ? 1 : 0),
          "totalWorkerCount": 1,
          "health": "healthy",
          "evidenceLevel": "\(isRunning ? "runtime_probed" : "verified_pass")",
          "actionCount": 1,
          "mutationCount": 0,
          "verifyPassCount": 0,
          "verifyFailCount": 0,
          "workers": []
        }
        """
        return try JSONDecoder().decode(WorkWave.self, from: Data(json.utf8))
    }

    private var defaultNotchMetrics: NotchMetrics {
        NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1512, height: 982),
            hasNotch: true,
            notchWidth: 210,
            notchHeight: 37,
            collapsedSize: CGSize(width: 340, height: 37),
            expandedSize: CGSize(width: 610, height: 420)
        )
    }

    // MARK: - P1-20A: Settings Window Visibility & Accessibility Polling Lifecycle

    @MainActor
    func testAccessibilityTrustMonitorResumeAndRestartPolling() {
        let monitor = AccessibilityTrustMonitor()
        XCTAssertFalse(monitor.isPolling)

        monitor.startPolling()
        XCTAssertTrue(monitor.isPolling)

        monitor.stopPolling()
        XCTAssertFalse(monitor.isPolling)

        monitor.resumePolling()
        XCTAssertTrue(monitor.isPolling)

        monitor.restartPolling()
        XCTAssertTrue(monitor.isPolling)

        monitor.stopPolling()
        XCTAssertFalse(monitor.isPolling)
    }

    @MainActor
    func testSettingsWindowControllerVisibilityAndPollingLifecycle() {
        let store = makeIsolatedStore()
        let controller = SettingsWindowController(store: store)
        addTeardownBlock { @MainActor in
            controller.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        }

        XCTAssertFalse(controller.isWindowVisible)
        XCTAssertFalse(controller.isAccessibilityPollingActive)

        // Show on About tab: window becomes visible and AX polling starts (without flashing native window on screen in XCTest)
        controller.showWindow(tab: .about)
        XCTAssertTrue(controller.isWindowVisible)
        XCTAssertTrue(controller.isAccessibilityPollingActive)
        XCTAssertFalse(controller.isWindowRestorable, "设置窗口禁止 macOS 状态恢复，避免重启后自动弹到台前")
        XCTAssertFalse(controller.isNativeWindowOnScreen, "XCTest 期间禁止真实上屏设置窗口或抢前台焦点")

        // Closing the window hides visibility and stops AX polling
        controller.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        XCTAssertFalse(controller.isWindowVisible)
        XCTAssertFalse(controller.isAccessibilityPollingActive)

        // Reopening with tab: nil preserves About tab and restarts AX polling cleanly
        controller.showWindow()
        XCTAssertTrue(controller.isWindowVisible)
        XCTAssertTrue(controller.isAccessibilityPollingActive)

        // Switching to a non-AX tab pauses unnecessary AX polling while keeping visibility true
        controller.showWindow(tab: .islandScreen)
        XCTAssertTrue(controller.isWindowVisible)
        XCTAssertFalse(controller.isAccessibilityPollingActive)

        // Opening Rules & Audit tab resumes AX polling
        controller.showWindow(tab: .rulesAndAudit)
        XCTAssertTrue(controller.isWindowVisible)
        XCTAssertTrue(controller.isAccessibilityPollingActive)

        controller.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        XCTAssertFalse(controller.isWindowVisible)
        XCTAssertFalse(controller.isAccessibilityPollingActive)
    }

    @MainActor
    func testSettingsSchematicsRenderOffscreenWithHiddenAndVisibleWindowStates() {
        let envDefaults = EnvironmentValues()
        XCTAssertTrue(envDefaults.vigilSettingsWindowVisible)

        for isVisible in [false, true] {
            let content = VStack(spacing: 12) {
                VigilAboutBrandHeroCard(versionText: "v1.0.0")
                TelemetryTopologySchematicBanner(
                    isConnected: true,
                    isAccessibilityTrusted: true,
                    activeSessionCount: 2
                )
                IslandScreenSchematicBanner(
                    placementMode: .builtInNotch,
                    hoverToExpandEnabled: true,
                    hoverDelayPreset: .standard,
                    isPinned: false
                )
            }
            .frame(width: 680)
            .environment(\.colorScheme, .dark)
            .environment(\.vigilSettingsWindowVisible, isVisible)

            let host = NSHostingView(rootView: content)
            host.frame = NSRect(x: 0, y: 0, width: 680, height: 760)
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.width, 680)
            XCTAssertGreaterThan(host.fittingSize.height, 0)
        }
    }

    // MARK: - P1-20B & P1-21: Drawer Visibility, Mascot Timer Pause, ReduceMotion

    func testDrawerVisibleEnvironmentDefaultsToTrue() {
        let envDefaults = EnvironmentValues()
        XCTAssertTrue(envDefaults.vigilDrawerVisible)
    }

    func testWaveInlinePulseMonitorPausesWhenCollapsedOrReduceMotion() throws {
        let runningWave = try makeSampleWave(isRunning: true)
        let idleWave = try makeSampleWave(isRunning: false)

        XCTAssertTrue(
            WaveInlinePulseMonitorView.shouldAnimate(
                wave: runningWave,
                hasPendingInteraction: false,
                mode: .thinking,
                reduceMotion: false,
                isPaused: false
            )
        )
        XCTAssertFalse(
            WaveInlinePulseMonitorView.shouldAnimate(
                wave: runningWave,
                hasPendingInteraction: false,
                mode: .thinking,
                reduceMotion: false,
                isPaused: true
            )
        )
        XCTAssertFalse(
            WaveInlinePulseMonitorView.shouldAnimate(
                wave: runningWave,
                hasPendingInteraction: false,
                mode: .thinking,
                reduceMotion: true,
                isPaused: false
            )
        )
        XCTAssertFalse(
            WaveInlinePulseMonitorView.shouldAnimate(
                wave: idleWave,
                hasPendingInteraction: false,
                mode: .idle(verified: true),
                reduceMotion: false,
                isPaused: false
            )
        )
    }

    func testVigilPulseMonitorShouldPauseRespectsVisibilityAndReduceMotion() {
        // Active mode when expanded & visible -> not paused
        XCTAssertFalse(
            VigilPulseMonitorView.shouldPause(
                mode: .thinking,
                reduceMotion: false,
                isExpanded: true,
                visualExpanded: true,
                isVisible: true,
                drawerVisible: true
            )
        )
        // Explicit isVisible == false -> paused
        XCTAssertTrue(
            VigilPulseMonitorView.shouldPause(
                mode: .thinking,
                reduceMotion: false,
                isExpanded: true,
                visualExpanded: true,
                isVisible: false,
                drawerVisible: true
            )
        )
        // Drawer hidden in environment -> paused
        XCTAssertTrue(
            VigilPulseMonitorView.shouldPause(
                mode: .thinking,
                reduceMotion: false,
                isExpanded: true,
                visualExpanded: true,
                isVisible: true,
                drawerVisible: false
            )
        )
        // Collapsed store -> paused
        XCTAssertTrue(
            VigilPulseMonitorView.shouldPause(
                mode: .thinking,
                reduceMotion: false,
                isExpanded: false,
                visualExpanded: false,
                isVisible: true,
                drawerVisible: true
            )
        )
        // Reduce motion -> paused
        XCTAssertTrue(
            VigilPulseMonitorView.shouldPause(
                mode: .executing(workers: 2, watch: false),
                reduceMotion: true,
                isExpanded: true,
                visualExpanded: true,
                isVisible: true,
                drawerVisible: true
            )
        )
        // Idle mode -> paused
        XCTAssertTrue(
            VigilPulseMonitorView.shouldPause(
                mode: .idle(verified: true),
                reduceMotion: false,
                isExpanded: true,
                visualExpanded: true,
                isVisible: true,
                drawerVisible: true
            )
        )
    }

    func testAgentLogoViewShouldAnimatePausesWhenHiddenCollapsedOrReduceMotion() {
        XCTAssertTrue(
            AgentLogoView.shouldAnimate(
                isProcessing: true,
                isVisible: true,
                drawerVisible: true,
                reduceMotion: false
            )
        )
        XCTAssertFalse(
            AgentLogoView.shouldAnimate(
                isProcessing: true,
                isVisible: false,
                drawerVisible: true,
                reduceMotion: false
            )
        )
        XCTAssertFalse(
            AgentLogoView.shouldAnimate(
                isProcessing: true,
                isVisible: true,
                drawerVisible: false,
                reduceMotion: false
            )
        )
        XCTAssertFalse(
            AgentLogoView.shouldAnimate(
                isProcessing: true,
                isVisible: true,
                drawerVisible: true,
                reduceMotion: true
            )
        )
        XCTAssertFalse(
            AgentLogoView.shouldAnimate(
                isProcessing: false,
                isVisible: true,
                drawerVisible: true,
                reduceMotion: false
            )
        )
    }

    @MainActor
    func testNotchViewsAndDrawerRenderOffscreenCollapsedAndExpanded() {
        let store = makeIsolatedStore()
        let metrics = defaultNotchMetrics

        for expanded in [false, true] {
            store.isExpanded = expanded
            store.visualExpanded = expanded

            let notchRoot = NotchRootView(store: store, metrics: metrics, onToggleExpanded: {})
                .frame(width: 640, height: expanded ? 440 : 60)
                .environment(\.colorScheme, .dark)
            let notchHost = NSHostingView(rootView: notchRoot)
            notchHost.frame = NSRect(x: 0, y: 0, width: 640, height: expanded ? 440 : 60)
            notchHost.layoutSubtreeIfNeeded()
            XCTAssertEqual(notchHost.frame.width, 640)

            let monitor = VigilPulseMonitorView(store: store, isVisible: expanded)
                .environment(\.vigilDrawerVisible, expanded)
            let monitorHost = NSHostingView(rootView: monitor)
            monitorHost.frame = NSRect(x: 0, y: 0, width: 60, height: 24)
            monitorHost.layoutSubtreeIfNeeded()
            XCTAssertEqual(monitorHost.frame.width, 60)

            let dot = BreathingDot(
                color: PulsePalette.coral,
                diameter: 7,
                animated: true,
                motionStyle: .bounce
            )
            let dotHost = NSHostingView(rootView: dot)
            dotHost.frame = NSRect(x: 0, y: 0, width: 20, height: 20)
            dotHost.layoutSubtreeIfNeeded()
            XCTAssertEqual(dotHost.frame.width, 20)
        }
    }

    func testSettingsViewsHaveNoUnclickableHelpOnlyInfoIcons() throws {
        let settingsDir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings")
        let files = try FileManager.default.contentsOfDirectory(
            at: settingsDir,
            includingPropertiesForKeys: nil
        ).filter { $0.pathExtension == "swift" }

        var violations: [String] = []
        for file in files {
            guard file.lastPathComponent != "SettingsComponents.swift" else { continue }
            let lines = try String(contentsOf: file, encoding: .utf8)
                .components(separatedBy: .newlines)
            for (index, line) in lines.enumerated() where line.contains("Image(systemName: \"info.circle\")") {
                let windowEnd = min(lines.count - 1, index + 6)
                let window = lines[index...windowEnd].joined(separator: "\n")
                let looksLikeDeadTooltipIcon = window.contains("Color.white.opacity(0.3")
                    || window.contains(".help(")
                if looksLikeDeadTooltipIcon {
                    violations.append("\(file.lastPathComponent):\(index + 1)")
                }
            }
        }
        XCTAssertTrue(
            violations.isEmpty,
            "设置页禁止手写不可点击的静态 info.circle 提示图标，请统一使用 VigilSettingsInfoTipButton：\(violations)"
        )
    }
}
