import AppKit
import CoreGraphics
import XCTest

@testable import AgentPulseNotch

@MainActor
final class PermissionDragOverlayTests: XCTestCase {

    override func tearDown() {
        DragSourceCoordinator.shared.isDragging = false
        DragSourceCoordinator.shared.onDragEnd = nil
        super.tearDown()
    }

    // MARK: - 4-Gate System Settings Window Matcher

    func testMatchesSystemSettingsWindowRejectsSmallDialogs() {
        XCTAssertFalse(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 520,
                height: 360,
                layer: 0,
                title: ""
            )
        )
        XCTAssertFalse(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 699,
                height: 500,
                layer: 0,
                title: "系统设置"
            )
        )
        XCTAssertFalse(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 700,
                height: 499,
                layer: 0,
                title: "System Settings"
            )
        )
    }

    func testMatchesSystemSettingsWindowRejectsNonZeroLayer() {
        XCTAssertFalse(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 820,
                height: 640,
                layer: 25,
                title: "System Settings"
            )
        )
        XCTAssertFalse(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 820,
                height: 640,
                layer: 3,
                title: ""
            )
        )
    }

    func testMatchesSystemSettingsWindowRejectsUnrelatedTitledWindows() {
        XCTAssertFalse(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 900,
                height: 700,
                layer: 0,
                title: "About This Mac"
            )
        )
        XCTAssertFalse(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 800,
                height: 620,
                layer: 0,
                title: "关于本机"
            )
        )
    }

    func testMatchesSystemSettingsWindowAcceptsEmptyRedactedAndSettingsTitles() {
        XCTAssertTrue(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 800,
                height: 620,
                layer: 0,
                title: ""
            )
        )
        XCTAssertTrue(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 800,
                height: 620,
                layer: 0,
                title: "系统设置"
            )
        )
        XCTAssertTrue(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 800,
                height: 620,
                layer: 0,
                title: "System Settings"
            )
        )
        XCTAssertTrue(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 700,
                height: 500,
                layer: 0,
                title: "privacy & security settings"
            )
        )
        XCTAssertTrue(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 800,
                height: 620,
                layer: 0,
                title: "辅助功能"
            )
        )
        XCTAssertTrue(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 800,
                height: 620,
                layer: 0,
                title: "Accessibility"
            )
        )
        XCTAssertTrue(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 800,
                height: 620,
                layer: 0,
                title: "隐私与安全性"
            )
        )
        XCTAssertTrue(
            PermissionDragOverlay.matchesSystemSettingsWindow(
                width: 800,
                height: 620,
                layer: 0,
                title: "Privacy & Security"
            )
        )
    }

    // MARK: - Anchored Panel Geometry

    func testAnchoredPanelOriginConvertsCGToAppKitWithBottomRightInset() {
        // 主屏 1440x900；可见区顶部留 25pt 菜单栏、底部留 50pt Dock
        let primaryScreenHeight: CGFloat = 900
        let visibleFrame = CGRect(x: 0, y: 50, width: 1440, height: 825)
        let panelSize = CGSize(width: 268, height: 108)

        // CG 坐标 (x: 300, y: 120, w: 800, h: 600) -> maxY = 720
        // AppKit minY = 900 - 720 = 180; maxX = 1100
        // 锚定右下内缩 (right: 14, bottom: 18):
        // origin.x = 1100 - 268 - 14 = 818
        // origin.y = 180 + 18 = 198
        let targetCGFrame = CGRect(x: 300, y: 120, width: 800, height: 600)
        let origin = PermissionDragOverlay.anchoredPanelOrigin(
            targetCGFrame: targetCGFrame,
            primaryScreenHeight: primaryScreenHeight,
            visibleFrame: visibleFrame,
            panelSize: panelSize
        )

        XCTAssertEqual(origin.x, 818, accuracy: 0.001)
        XCTAssertEqual(origin.y, 198, accuracy: 0.001)
    }

    func testAnchoredPanelOriginClampsInsideVisibleFrame() {
        let primaryScreenHeight: CGFloat = 900
        let visibleFrame = CGRect(x: 0, y: 60, width: 1440, height: 815) // maxY = 875
        let panelSize = CGSize(width: 268, height: 108)

        // 1. 目标窗口右下角超出屏幕右侧与 Dock 下界：应钳位在 visibleFrame 内
        let offBottomRightCG = CGRect(x: 800, y: 350, width: 800, height: 600) // CG maxY = 950 -> AppKit minY = -50
        let clampedBottomRight = PermissionDragOverlay.anchoredPanelOrigin(
            targetCGFrame: offBottomRightCG,
            primaryScreenHeight: primaryScreenHeight,
            visibleFrame: visibleFrame,
            panelSize: panelSize
        )
        XCTAssertEqual(clampedBottomRight.x, visibleFrame.maxX - panelSize.width, accuracy: 0.001)
        XCTAssertEqual(clampedBottomRight.y, visibleFrame.minY, accuracy: 0.001)

        // 2. 目标窗口过于靠左上且越出左界：应钳位到 visibleFrame.minX 与 visibleFrame.maxY - panelSize.height
        let offTopLeftCG = CGRect(x: -700, y: -200, width: 800, height: 220) // CG maxY = 20 -> AppKit minY = 880
        let clampedTopLeft = PermissionDragOverlay.anchoredPanelOrigin(
            targetCGFrame: offTopLeftCG,
            primaryScreenHeight: primaryScreenHeight,
            visibleFrame: visibleFrame,
            panelSize: panelSize
        )
        XCTAssertEqual(clampedTopLeft.x, visibleFrame.minX, accuracy: 0.001)
        XCTAssertEqual(clampedTopLeft.y, visibleFrame.maxY - panelSize.height, accuracy: 0.001)
    }

    // MARK: - DragSourceCoordinator

    func testDragSourceCoordinatorIsSingletonAndTracksDragCallbacks() {
        let first = DragSourceCoordinator.shared
        let second = DragSourceCoordinator.shared
        XCTAssertTrue(first === second)
        XCTAssertFalse(first.isDragging)

        var dragEndCallCount = 0
        first.onDragEnd = {
            dragEndCallCount += 1
        }

        // 1. 取消拖放 (operation == [])：恢复 isDragging，不触发 onDragEnd
        first.handleDragWillBegin()
        XCTAssertTrue(first.isDragging)
        first.handleDragDidEnd(operation: [])
        XCTAssertFalse(first.isDragging)
        XCTAssertEqual(dragEndCallCount, 0)

        // 2. 成功拖放 (operation != [])：恢复 isDragging，触发 onDragEnd
        first.handleDragWillBegin()
        XCTAssertTrue(first.isDragging)
        first.handleDragDidEnd(operation: .copy)
        XCTAssertFalse(first.isDragging)
        XCTAssertEqual(dragEndCallCount, 1)
    }

    // MARK: - Stay-Alive & Retry Lifecycle Policy

    func testLifecycleStayAliveAfterDropAndAllowsRetryWithoutAutoDismiss() {
        var state = PermissionDragOverlay.LifecycleState()

        let shown = PermissionDragOverlay.transitionLifecycle(
            state: state,
            event: .show(resetUserDismiss: true, isTrusted: false)
        )
        state = shown.state
        XCTAssertTrue(state.isShown)
        XCTAssertEqual(state.phase, .initial)
        XCTAssertEqual(shown.effect, .none)

        // 1. 拖入列表：进入 droppedWaiting 并仅触发 retryHintTimer，绝不调度自动关闭
        let dropped = PermissionDragOverlay.transitionLifecycle(state: state, event: .dropped)
        state = dropped.state
        XCTAssertTrue(state.isShown)
        XCTAssertEqual(state.phase, .droppedWaiting)
        XCTAssertEqual(dropped.effect, .startRetryHintTimer)

        // 2. 未授权状态下超时：切到 retryPrompt，保持浮窗存活，可再次拖拽
        let retried = PermissionDragOverlay.transitionLifecycle(
            state: state,
            event: .retryTimeout(isTrusted: false)
        )
        state = retried.state
        XCTAssertTrue(state.isShown)
        XCTAssertEqual(state.phase, .retryPrompt)
        XCTAssertEqual(retried.effect, .none)

        // 3. 轮询仍未授权：保持当前状态不变
        let stillUntrusted = PermissionDragOverlay.transitionLifecycle(
            state: state,
            event: .permissionPolled(isTrusted: false)
        )
        XCTAssertEqual(stillUntrusted.state, state)
        XCTAssertEqual(stillUntrusted.effect, .none)

        // 4. 在 retryPrompt 下允许再次拖放
        let redropped = PermissionDragOverlay.transitionLifecycle(state: state, event: .dropped)
        state = redropped.state
        XCTAssertTrue(state.isShown)
        XCTAssertEqual(state.phase, .droppedWaiting)
        XCTAssertEqual(redropped.effect, .startRetryHintTimer)

        // 5. 再次点击「始终允许」重开引导：重置为 initial 并保持显示
        let reopened = PermissionDragOverlay.transitionLifecycle(
            state: state,
            event: .reopenRequested(isTrusted: false)
        )
        state = reopened.state
        XCTAssertTrue(state.isShown)
        XCTAssertEqual(state.phase, .initial)
        XCTAssertEqual(reopened.effect, .none)

        // 6. 检测到已授权：进入 granted 并调度延迟自动关闭
        let granted = PermissionDragOverlay.transitionLifecycle(
            state: state,
            event: .permissionPolled(isTrusted: true)
        )
        state = granted.state
        XCTAssertTrue(state.isShown)
        XCTAssertEqual(state.phase, .granted)
        XCTAssertEqual(granted.effect, .scheduleGrantedDismiss)
    }

    func testLifecycleDismissesOnUserCloseOrSettingsWindowLoss() {
        let active = PermissionDragOverlay.LifecycleState(isShown: true, phase: .retryPrompt)

        let lostWindow = PermissionDragOverlay.transitionLifecycle(
            state: active,
            event: .settingsWindowLostTimeout
        )
        XCTAssertFalse(lostWindow.state.isShown)
        XCTAssertEqual(lostWindow.state.phase, .initial)
        XCTAssertEqual(lostWindow.effect, .dismissNow)

        let userClosed = PermissionDragOverlay.transitionLifecycle(
            state: active,
            event: .userDismissed
        )
        XCTAssertFalse(userClosed.state.isShown)
        XCTAssertTrue(userClosed.state.dismissedForCurrentSettingsActivation)
        XCTAssertEqual(userClosed.effect, .dismissNow)
    }
}
