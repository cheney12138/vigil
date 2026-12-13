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
        let moderate: UInt64 = 3_000_000_000

        // Backgrounded with non-urgent thinking session and no mounted/candidate cards -> 3.0s
        XCTAssertEqual(
            AntigravityAXApprovalBridge.recommendedPollIntervalNs(
                hasMountedPhysicalApprovalCard: false,
                hasVerifiedPhysicalCards: false,
                hasBackgroundCandidates: false,
                isAntigravityFrontmost: false,
                hasUrgentActiveAntigravitySession: false
            ),
            moderate
        )

        // Frontmost -> 1.2s
        XCTAssertEqual(
            AntigravityAXApprovalBridge.recommendedPollIntervalNs(
                hasMountedPhysicalApprovalCard: false,
                hasVerifiedPhysicalCards: false,
                hasBackgroundCandidates: false,
                isAntigravityFrontmost: true,
                hasUrgentActiveAntigravitySession: false
            ),
            fast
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
            settingsControllerSource.contains(".environment(\\.vigilDrawerVisible, visibilityModel.isVisible)"),
            "SettingsWindowVisibilityHost 必须同时注入 \\.vigilDrawerVisible"
        )
        XCTAssertTrue(
            settingsControllerSource.contains("windowDidChangeOcclusionState"),
            "SettingsWindowController 必须响应窗口遮挡状态变化以在全屏遮挡时停用动画"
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
}
