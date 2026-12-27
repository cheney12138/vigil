import AppKit
import Foundation
import XCTest

@testable import AgentPulseNotch

final class VigilResourceHygieneTests: XCTestCase {

    func testAgentLogoViewShouldAnimateStopsOnHiddenDrawerOrHiddenViewOrReduceMotion() {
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
                isVisible: true,
                drawerVisible: false,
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
                isVisible: false,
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

    func testAgentLogoViewAnimationFrameIntervalMatchesSizeTier() {
        XCTAssertEqual(AgentLogoView.animationFrameInterval(forSize: 90), 1.0 / 60.0, accuracy: 0.0001)
        XCTAssertEqual(AgentLogoView.animationFrameInterval(forSize: 20), 1.0 / 60.0, accuracy: 0.0001)
        XCTAssertEqual(AgentLogoView.animationFrameInterval(forSize: 19), 1.0 / 30.0, accuracy: 0.0001)
        XCTAssertEqual(AgentLogoView.animationFrameInterval(forSize: 15), 1.0 / 30.0, accuracy: 0.0001)
    }

    func testAntigravityAXApprovalBridgeRecommendedPollIntervalNs() {
        let fast: UInt64 = 1_200_000_000
        let idle: UInt64 = 15_000_000_000

        // Backgrounded with non-urgent thinking session and no mounted/candidate cards -> 15.0s idle backoff
        XCTAssertEqual(
            AntigravityAXApprovalBridge.recommendedPollIntervalNs(
                hasMountedPhysicalApprovalCard: false,
                hasVerifiedPhysicalCards: false,
                hasBackgroundCandidates: false,
                isAntigravityFrontmost: false,
                hasUrgentActiveAntigravitySession: false
            ),
            idle
        )

        // Frontmost without urgent session or pending approval cards -> 15.0s idle backoff (avoids continuous AX scan)
        XCTAssertEqual(
            AntigravityAXApprovalBridge.recommendedPollIntervalNs(
                hasMountedPhysicalApprovalCard: false,
                hasVerifiedPhysicalCards: false,
                hasBackgroundCandidates: false,
                isAntigravityFrontmost: true,
                hasUrgentActiveAntigravitySession: false
            ),
            idle
        )

        // Mounted physical card -> 1.2s
        XCTAssertEqual(
            AntigravityAXApprovalBridge.recommendedPollIntervalNs(
                hasMountedPhysicalApprovalCard: true,
                hasVerifiedPhysicalCards: false,
                hasBackgroundCandidates: false,
                isAntigravityFrontmost: false,
                hasUrgentActiveAntigravitySession: false
            ),
            fast
        )

        // Verified physical card -> 1.2s
        XCTAssertEqual(
            AntigravityAXApprovalBridge.recommendedPollIntervalNs(
                hasMountedPhysicalApprovalCard: false,
                hasVerifiedPhysicalCards: true,
                hasBackgroundCandidates: false,
                isAntigravityFrontmost: false,
                hasUrgentActiveAntigravitySession: false
            ),
            fast
        )

        // Background candidate -> 1.2s
        XCTAssertEqual(
            AntigravityAXApprovalBridge.recommendedPollIntervalNs(
                hasMountedPhysicalApprovalCard: false,
                hasVerifiedPhysicalCards: false,
                hasBackgroundCandidates: true,
                isAntigravityFrontmost: false,
                hasUrgentActiveAntigravitySession: false
            ),
            fast
        )

        // Urgent active session (executing_tool / waiting_user / recent retryable) -> 1.2s
        XCTAssertEqual(
            AntigravityAXApprovalBridge.recommendedPollIntervalNs(
                hasMountedPhysicalApprovalCard: false,
                hasVerifiedPhysicalCards: false,
                hasBackgroundCandidates: false,
                isAntigravityFrontmost: false,
                hasUrgentActiveAntigravitySession: true
            ),
            fast
        )
    }

    func testSettingsWindowControllerAndAgentLogoViewSourceHygiene() throws {
        let macosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()

        let settingsControllerURL = macosRoot.appendingPathComponent(
            "Sources/AgentPulseNotch/Views/Settings/SettingsWindowController.swift"
        )
        let settingsControllerSource = try String(contentsOf: settingsControllerURL, encoding: .utf8)
        XCTAssertTrue(
            settingsControllerSource.contains("if visibilityModel.isMounted"),
            "SettingsWindowVisibilityHost 必须在窗口关闭/未上屏时卸载重型 SwiftUI 视图树，并在窗口打开仅被遮挡时保留后备缓冲"
        )
        XCTAssertTrue(
            settingsControllerSource.contains(".environment(\\.vigilSettingsWindowVisible, visibilityModel.isVisible)"),
            "SettingsWindowVisibilityHost 必须透传 visibilityModel.isVisible 以在遮挡时暂停动画"
        )
        XCTAssertTrue(
            settingsControllerSource.contains(".environment(\\.vigilDrawerVisible, visibilityModel.isVisible)"),
            "SettingsWindowVisibilityHost 必须透传 visibilityModel.isVisible 到 \\.vigilDrawerVisible"
        )
        XCTAssertTrue(
            settingsControllerSource.contains("windowDidChangeOcclusionState"),
            "SettingsWindowController 必须响应窗口遮挡状态变化以在全屏遮挡时停用动画"
        )
        XCTAssertTrue(
            SettingsWindowController.resolvedMounted(isWindowOnScreen: true),
            "窗口在屏上（即便被其他应用遮挡）必须保持挂载，避免 Cmd+Tab 切回出现空白闪屏"
        )
        XCTAssertFalse(
            SettingsWindowController.resolvedMounted(isWindowOnScreen: false),
            "窗口关闭或未上屏时必须卸载视图树"
        )
        XCTAssertTrue(
            SettingsWindowController.resolvedVisibility(
                isWindowOnScreen: true,
                occlusionState: [.visible]
            )
        )
        XCTAssertFalse(
            SettingsWindowController.resolvedVisibility(
                isWindowOnScreen: true,
                occlusionState: []
            )
        )
        XCTAssertFalse(
            SettingsWindowController.resolvedVisibility(
                isWindowOnScreen: false,
                occlusionState: [.visible]
            )
        )

        let schematicsURL = macosRoot.appendingPathComponent(
            "Sources/AgentPulseNotch/Views/Settings/SettingsSchematics.swift"
        )
        let schematicsSource = try String(contentsOf: schematicsURL, encoding: .utf8)
        XCTAssertFalse(
            schematicsSource.contains("TimelineView(.animation(minimumInterval: 1.0 / 60.0, paused: isPaused))"),
            "AboutHeroEcgSweepView 不可在 isPaused 时仍挂载 TimelineView"
        )

        let agentLogoURL = macosRoot.appendingPathComponent(
            "Sources/AgentPulseNotch/Views/AgentLogoView.swift"
        )
        let agentLogoSource = try String(contentsOf: agentLogoURL, encoding: .utf8)
        let agentLogoCodeOnly = agentLogoSource
            .components(separatedBy: .newlines)
            .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            .joined(separator: "\n")
        XCTAssertFalse(
            agentLogoCodeOnly.contains("TimelineView(.animation(paused: !shouldAnimate))"),
            "不可在 !shouldAnimate 时仍挂载 TimelineView"
        )
        XCTAssertTrue(
            agentLogoCodeOnly.contains("if shouldAnimate {"),
            "AgentLogoView.body 必须通过 if shouldAnimate 分支隔离 TimelineView"
        )
        XCTAssertFalse(
            agentLogoCodeOnly.contains(".blur("),
            "AgentLogoView 严禁使用 .blur("
        )
        XCTAssertFalse(
            agentLogoCodeOnly.contains(".compositingGroup("),
            "AgentLogoView 严禁使用 .compositingGroup("
        )
    }

    func testPulseSocketClientFindNewlineOffset() {
        // 1. 单包多行与 offset 增量扫描
        let multiLine = Data("{\"a\":1}\n{\"b\":2}\npartial".utf8)
        let firstHit = PulseSocketClient.findNewlineOffset(in: multiLine, startingAt: 0)
        XCTAssertEqual(firstHit, 7)

        let secondHit = PulseSocketClient.findNewlineOffset(in: multiLine, startingAt: 8)
        XCTAssertEqual(secondHit, 15)

        XCTAssertNil(PulseSocketClient.findNewlineOffset(in: multiLine, startingAt: 16))
        XCTAssertNil(PulseSocketClient.findNewlineOffset(in: multiLine, startingAt: multiLine.count))
        XCTAssertNil(PulseSocketClient.findNewlineOffset(in: multiLine, startingAt: -1))

        // 2. 无换行符返回 nil
        let noNewline = Data("{\"hello\":\"world\"}".utf8)
        XCTAssertNil(PulseSocketClient.findNewlineOffset(in: noNewline, startingAt: 0))
        XCTAssertNil(PulseSocketClient.findNewlineOffset(in: Data(), startingAt: 0))

        // 3. 非零 startIndex Data 切片兼容性
        let backing = Data("01234{\"x\":1}\n{\"y\":2}\nTAIL".utf8)
        let slice = backing[5..<backing.count]
        XCTAssertEqual(slice.startIndex, 5)
        XCTAssertEqual(PulseSocketClient.findNewlineOffset(in: slice, startingAt: 0), 7)
        XCTAssertEqual(PulseSocketClient.findNewlineOffset(in: slice, startingAt: 8), 15)
        XCTAssertNil(PulseSocketClient.findNewlineOffset(in: slice, startingAt: 16))

        // 4. 320 KB 大 payload 扫描准确性与速度
        let payloadSize = 320 * 1024
        var largePayload = Data(repeating: 0x78, count: payloadSize)
        largePayload.append(0x0A)
        let startTime = CFAbsoluteTimeGetCurrent()
        for chunkOffset in stride(from: 0, to: payloadSize, by: 64 * 1024) {
            if chunkOffset + 64 * 1024 <= payloadSize {
                let prefixChunk = largePayload.prefix(chunkOffset + 64 * 1024)
                XCTAssertNil(
                    PulseSocketClient.findNewlineOffset(in: prefixChunk, startingAt: chunkOffset)
                )
            }
        }
        let largeHit = PulseSocketClient.findNewlineOffset(in: largePayload, startingAt: 256 * 1024)
        let elapsed = CFAbsoluteTimeGetCurrent() - startTime
        XCTAssertEqual(largeHit, payloadSize)
        XCTAssertLessThan(elapsed, 0.2)
    }

    func testNotchPanelControllerShouldRunFullscreenProbeThrottle() {
        let lastProbe: CFAbsoluteTime = 1_000.0

        // 2s 内非 force 跳过
        XCTAssertFalse(
            NotchPanelController.shouldRunFullscreenProbe(
                now: lastProbe,
                lastProbeTime: lastProbe,
                force: false
            )
        )
        XCTAssertFalse(
            NotchPanelController.shouldRunFullscreenProbe(
                now: lastProbe + 1.99,
                lastProbeTime: lastProbe,
                force: false
            )
        )

        // force 立即放行
        XCTAssertTrue(
            NotchPanelController.shouldRunFullscreenProbe(
                now: lastProbe + 0.05,
                lastProbeTime: lastProbe,
                force: true
            )
        )

        // 达到或超过 2.0s 放行
        XCTAssertTrue(
            NotchPanelController.shouldRunFullscreenProbe(
                now: lastProbe + 2.0,
                lastProbeTime: lastProbe,
                force: false
            )
        )
        XCTAssertTrue(
            NotchPanelController.shouldRunFullscreenProbe(
                now: lastProbe + 2.5,
                lastProbeTime: lastProbe,
                force: false
            )
        )
    }

    @MainActor
    func testSettingsWindowControllerShowAndCloseLifecycleWithoutCrashing() {
        let suiteName = "VigilResourceHygieneTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let store = PulseStore(userDefaults: defaults)
        let controller = SettingsWindowController(store: store)
        addTeardownBlock { @MainActor in
            controller.windowWillClose(Notification(name: NSWindow.willCloseNotification))
            defaults.removePersistentDomain(forName: suiteName)
        }

        XCTAssertFalse(controller.isWindowVisible)

        controller.showWindow(tab: .about)
        XCTAssertTrue(controller.isWindowVisible)

        controller.closeSilently()
        XCTAssertFalse(controller.isWindowVisible)

        controller.showWindow(tab: .rulesAndAudit)
        XCTAssertTrue(controller.isWindowVisible)

        controller.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        XCTAssertFalse(controller.isWindowVisible)
    }
}
