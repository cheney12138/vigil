import AppKit
import CoreGraphics
import XCTest

@testable import AgentPulseNotch

@MainActor
final class MenuBarAvoidanceTests: XCTestCase {

    // MARK: - Preference Keys

    func testWindowPreferenceKeysDefaultValuesAndOverrides() {
        let suiteName = "MenuBarAvoidanceTests.\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suiteName) else {
            XCTFail("Failed to create isolated UserDefaults suite")
            return
        }
        defer { defaults.removePersistentDomain(forName: suiteName) }

        XCTAssertEqual(VigilWindowPreferenceKeys.hideInFullscreen, "vigil.hideInFullscreen")
        XCTAssertEqual(VigilWindowPreferenceKeys.menuBarIconAvoidance, "vigil.menuBarIconAvoidance")

        XCTAssertTrue(VigilWindowPreferenceKeys.isHideInFullscreenEnabled(defaults: defaults))
        XCTAssertTrue(VigilWindowPreferenceKeys.isMenuBarIconAvoidanceEnabled(defaults: defaults))

        defaults.set(false, forKey: VigilWindowPreferenceKeys.hideInFullscreen)
        defaults.set(false, forKey: VigilWindowPreferenceKeys.menuBarIconAvoidance)

        XCTAssertFalse(VigilWindowPreferenceKeys.isHideInFullscreenEnabled(defaults: defaults))
        XCTAssertFalse(VigilWindowPreferenceKeys.isMenuBarIconAvoidanceEnabled(defaults: defaults))
    }

    // MARK: - MenuBarIconAvoidance.computeHorizontalShift

    func testComputeHorizontalShiftReturnsZeroWhenNoOverlap() {
        let screen = CGRect(x: 0, y: 0, width: 1920, height: 1080)
        let pillWidth: CGFloat = 252
        let centeredX = screen.midX - pillWidth / 2 // 834 ..< 1086

        // 远端图标 + 刚好满足 8pt 安全间距的图标均不触发偏移
        let intervals: [ClosedRange<CGFloat>] = [
            1500...1600,
            700...826,   // 834 - 8 == 826，刚好留足 8pt 间距
            1094...1200  // 1086 + 8 == 1094，刚好留足 8pt 间距
        ]

        let dx = MenuBarIconAvoidance.computeHorizontalShift(
            screenFrame: screen,
            centeredOriginX: centeredX,
            pillWidth: pillWidth,
            iconIntervals: intervals
        )
        XCTAssertEqual(dx, 0, accuracy: 0.001)
    }

    func testComputeHorizontalShiftMovesRightWhenIconOverlapsLeftPortion() {
        let screen = CGRect(x: 0, y: 0, width: 1920, height: 1080)
        let pillWidth: CGFloat = 252
        let centeredX = screen.midX - pillWidth / 2 // 834 ..< 1086

        // 图标覆盖 810...860，向右只需移到 860 + 8 = 868（dx = +34），比向左 810 - 8 - 252 = 550（dx = -284）更近
        let dx = MenuBarIconAvoidance.computeHorizontalShift(
            screenFrame: screen,
            centeredOriginX: centeredX,
            pillWidth: pillWidth,
            iconIntervals: [810...860]
        )
        XCTAssertEqual(dx, 34, accuracy: 0.001)
    }

    func testComputeHorizontalShiftMovesLeftWhenIconOverlapsRightPortion() {
        let screen = CGRect(x: 0, y: 0, width: 1920, height: 1080)
        let pillWidth: CGFloat = 252
        let centeredX = screen.midX - pillWidth / 2 // 834 ..< 1086

        // 图标覆盖 1050...1100，向左移到 1050 - 8 - 252 = 790（dx = -44），比向右 1100 + 8 = 1108（dx = +274）更近
        let dx = MenuBarIconAvoidance.computeHorizontalShift(
            screenFrame: screen,
            centeredOriginX: centeredX,
            pillWidth: pillWidth,
            iconIntervals: [1050...1100]
        )
        XCTAssertEqual(dx, -44, accuracy: 0.001)
    }

    func testComputeHorizontalShiftPicksClosestClearGapBetweenTwoSidedIcons() {
        let screen = CGRect(x: 0, y: 0, width: 1920, height: 1080)
        let pillWidth: CGFloat = 240
        let centeredX = screen.midX - pillWidth / 2 // 840 ..< 1080

        // 左侧图标 780...880（向左出清需到 780 - 8 - 240 = 532，dx = -308）
        // 右侧图标 980...1040（向右出清需到 1040 + 8 = 1048，dx = +208），中间空隙 880...980 不够放 240
        // 因此选择右侧最近空隙 +208
        let dx = MenuBarIconAvoidance.computeHorizontalShift(
            screenFrame: screen,
            centeredOriginX: centeredX,
            pillWidth: pillWidth,
            iconIntervals: [780...880, 980...1040]
        )
        XCTAssertEqual(dx, 208, accuracy: 0.001)
    }

    func testComputeHorizontalShiftReturnsZeroWhenExceedingMaxShiftFraction() {
        let screen = CGRect(x: 0, y: 0, width: 1000, height: 800)
        let pillWidth: CGFloat = 200
        let centeredX = screen.midX - pillWidth / 2 // 400 ..< 600
        // maxShift = 1000 * 0.25 = 250
        // 大片图标占满 100...900，左右最近出清分别需移 -308 / +508，均超出 250
        let dx = MenuBarIconAvoidance.computeHorizontalShift(
            screenFrame: screen,
            centeredOriginX: centeredX,
            pillWidth: pillWidth,
            iconIntervals: [100...900],
            maxShiftFraction: 0.25,
            margin: 8
        )
        XCTAssertEqual(dx, 0, accuracy: 0.001)
    }

    func testComputeHorizontalShiftRespectsScreenEdgeMarginBounds() {
        let screen = CGRect(x: 0, y: 0, width: 600, height: 500)
        let pillWidth: CGFloat = 200
        let centeredX = screen.midX - pillWidth / 2 // 200 ..< 400
        // maxShift = 600 * 0.45 = 270
        // 右侧图标 390...420：向右候选 420 + 8 = 428 会导致 right = 628 > 600 - 8（出屏），必须淘汰；
        // 向左候选 390 - 8 - 200 = 182（dx = -18）在屏内且有效
        let dx = MenuBarIconAvoidance.computeHorizontalShift(
            screenFrame: screen,
            centeredOriginX: centeredX,
            pillWidth: pillWidth,
            iconIntervals: [390...420],
            maxShiftFraction: 0.45,
            margin: 8
        )
        XCTAssertEqual(dx, -18, accuracy: 0.001)

        // 若左半侧也被占满到贴边（0...420），左右候选都出屏或超限，应返回 0
        let blockedBothSides = MenuBarIconAvoidance.computeHorizontalShift(
            screenFrame: screen,
            centeredOriginX: centeredX,
            pillWidth: pillWidth,
            iconIntervals: [0...420],
            maxShiftFraction: 0.45,
            margin: 8
        )
        XCTAssertEqual(blockedBothSides, 0, accuracy: 0.001)
    }

    // MARK: - CGWindowList Extraction & Fullscreen Detection

    func testExtractMenuBarIconIntervalsFiltersLayerPidAndCoordinates() {
        // 主屏 1440x900，外接屏在其上方 (0, 900, 1920, 1080) -> maxY = 1980
        // 在 CG 坐标（主屏左上角为原点，Y 向下）中，外接屏顶边 CG Y = 900 - 1980 = -1080
        let externalFrame = CGRect(x: 0, y: 900, width: 1920, height: 1080)
        let externalVisible = CGRect(x: 0, y: 900, width: 1920, height: 1055)
        let ownPid: pid_t = 4242

        let windowInfo: [[String: Any]] = [
            // 有效外接屏状态栏图标
            [
                kCGWindowLayer as String: 25,
                kCGWindowOwnerPID as String: 1001,
                kCGWindowAlpha as String: 1.0,
                kCGWindowBounds as String: ["X": 940.0, "Y": -1080.0, "Width": 36.0, "Height": 25.0]
            ],
            // 自身进程应被排除
            [
                kCGWindowLayer as String: 25,
                kCGWindowOwnerPID as String: Int(ownPid),
                kCGWindowBounds as String: ["X": 900.0, "Y": -1080.0, "Width": 40.0, "Height": 25.0]
            ],
            // 主屏菜单栏图标（CG Y = 0 -> AppKit maxY = 900）不应计入外接屏
            [
                kCGWindowLayer as String: 25,
                kCGWindowOwnerPID as String: 1002,
                kCGWindowBounds as String: ["X": 800.0, "Y": 0.0, "Width": 30.0, "Height": 24.0]
            ],
            // layer 25 弹出的下拉菜单（高度远超菜单栏）应忽略
            [
                kCGWindowLayer as String: 25,
                kCGWindowOwnerPID as String: 1003,
                kCGWindowBounds as String: ["X": 1100.0, "Y": -1055.0, "Width": 240.0, "Height": 300.0]
            ],
            // layer 0 普通窗口应忽略
            [
                kCGWindowLayer as String: 0,
                kCGWindowOwnerPID as String: 1004,
                kCGWindowBounds as String: ["X": 500.0, "Y": -1080.0, "Width": 200.0, "Height": 25.0]
            ]
        ]

        let intervals = MenuBarIconAvoidance.extractMenuBarIconIntervals(
            from: windowInfo,
            screenFrame: externalFrame,
            visibleFrame: externalVisible,
            primaryScreenMaxY: 900,
            systemMenuBarThickness: 24,
            excludingPid: ownPid
        )
        XCTAssertEqual(intervals, [940...976])
    }

    func testFullscreenDetectorExcludesMaximizedDesktopAndSelfWindows() {
        let screenFrame = CGRect(x: 0, y: 0, width: 1728, height: 1117)
        let ownPid: pid_t = 9001

        // 1. 普通最大化窗口停在菜单栏下方（Y = 33, Height = 1084）以及 Finder Desktop / Dock / 自身窗口 -> false
        let nonFullscreenWindows: [[String: Any]] = [
            [
                kCGWindowLayer as String: 0,
                kCGWindowOwnerPID as String: 111,
                kCGWindowOwnerName as String: "Google Chrome",
                kCGWindowBounds as String: ["X": 0.0, "Y": 33.0, "Width": 1728.0, "Height": 1084.0]
            ],
            [
                kCGWindowLayer as String: 0,
                kCGWindowOwnerPID as String: 222,
                kCGWindowOwnerName as String: "Finder",
                kCGWindowName as String: "Desktop",
                kCGWindowBounds as String: ["X": 0.0, "Y": 0.0, "Width": 1728.0, "Height": 1117.0]
            ],
            [
                kCGWindowLayer as String: 0,
                kCGWindowOwnerPID as String: 333,
                kCGWindowOwnerName as String: "Dock",
                kCGWindowBounds as String: ["X": 0.0, "Y": 0.0, "Width": 1728.0, "Height": 1117.0]
            ],
            [
                kCGWindowLayer as String: 0,
                kCGWindowOwnerPID as String: Int(ownPid),
                kCGWindowOwnerName as String: "AgentPulseNotch",
                kCGWindowBounds as String: ["X": 0.0, "Y": 0.0, "Width": 1728.0, "Height": 1117.0]
            ]
        ]

        XCTAssertFalse(
            FullscreenAppDetector.containsFullscreenWindow(
                in: nonFullscreenWindows,
                screenFrame: screenFrame,
                primaryScreenMaxY: 1117,
                excludingPid: ownPid
            )
        )

        // 2. 第三方应用覆盖整屏（允许 <= 2pt 误差）-> true
        let fullscreenWindows: [[String: Any]] = nonFullscreenWindows + [
            [
                kCGWindowLayer as String: 0,
                kCGWindowOwnerPID as String: 444,
                kCGWindowOwnerName as String: "IINA",
                kCGWindowBounds as String: ["X": 0.0, "Y": 0.0, "Width": 1727.0, "Height": 1116.0]
            ]
        ]

        XCTAssertTrue(
            FullscreenAppDetector.containsFullscreenWindow(
                in: fullscreenWindows,
                screenFrame: screenFrame,
                primaryScreenMaxY: 1117,
                excludingPid: ownPid
            )
        )
    }

    func testFullscreenDetectorHandlesNotchDisplayNativeFullscreenWithoutFalsePositives() {
        // 16" MacBook Pro 内建刘海屏：frame=(-1728, -37, 1728, 1117), primaryMaxY=1080, safeTop=32
        let screenFrame = CGRect(x: -1728, y: -37, width: 1728, height: 1117)
        let primaryMaxY: CGFloat = 1080
        let ownPid: pid_t = 9001

        // 落在刘海下方（CG Y = 32, Height = 1085）的窗口
        let belowNotchWindow: [String: Any] = [
            kCGWindowLayer as String: 0,
            kCGWindowOwnerPID as String: 555,
            kCGWindowOwnerName as String: "Google Chrome",
            kCGWindowBounds as String: ["X": -1728.0, "Y": 32.0, "Width": 1728.0, "Height": 1085.0]
        ]
        let menubarWindow: [String: Any] = [
            kCGWindowLayer as String: 24,
            kCGWindowOwnerPID as String: 100,
            kCGWindowOwnerName as String: "Window Server",
            kCGWindowName as String: "Menubar",
            kCGWindowAlpha as String: 1.0,
            kCGWindowBounds as String: ["X": -1728.0, "Y": 0.0, "Width": 1728.0, "Height": 33.0]
        ]

        // 1. 普通桌面最大化窗口（有可见菜单栏且无 AX 权威确认）-> false
        XCTAssertFalse(
            FullscreenAppDetector.containsFullscreenWindow(
                in: [belowNotchWindow, menubarWindow],
                screenFrame: screenFrame,
                primaryScreenMaxY: primaryMaxY,
                excludingPid: ownPid,
                safeTopInset: 32,
                axFullscreenCheck: { _ in nil }
            )
        )

        // 2. 普通桌面最大化窗口（用户开启自动隐藏菜单栏，但 AXFullScreen 明确为 false）-> false
        XCTAssertFalse(
            FullscreenAppDetector.containsFullscreenWindow(
                in: [belowNotchWindow],
                screenFrame: screenFrame,
                primaryScreenMaxY: primaryMaxY,
                excludingPid: ownPid,
                safeTopInset: 32,
                axFullscreenCheck: { _ in false }
            )
        )

        // 3. 刘海屏原生全屏窗口（AXFullScreen == true，即使鼠标滑到顶部唤出菜单栏）-> true
        XCTAssertTrue(
            FullscreenAppDetector.containsFullscreenWindow(
                in: [belowNotchWindow, menubarWindow],
                screenFrame: screenFrame,
                primaryScreenMaxY: primaryMaxY,
                excludingPid: ownPid,
                safeTopInset: 32,
                axFullscreenCheck: { _ in true }
            )
        )

        // 4. 刘海屏原生全屏窗口（未授辅助功能权限，菜单栏已隐藏）-> true
        XCTAssertTrue(
            FullscreenAppDetector.containsFullscreenWindow(
                in: [belowNotchWindow],
                screenFrame: screenFrame,
                primaryScreenMaxY: primaryMaxY,
                excludingPid: ownPid,
                safeTopInset: 32,
                axFullscreenCheck: { _ in nil }
            )
        )
    }

    // MARK: - NotchGeometry.panelFrame Horizontal Offset & Clamping

    func testPhysicalNotchIgnoresHorizontalOffsetAcrossAllStates() {
        let screen = CGRect(x: 0, y: 0, width: 1728, height: 1117)
        let notchedMetrics = NotchMetrics(
            screenFrame: screen,
            hasNotch: true,
            notchWidth: 180,
            notchHeight: 33,
            collapsedSize: CGSize(width: 252, height: 33),
            expandedSize: NotchGeometry.expandedSize
        )
        XCTAssertTrue(notchedMetrics.hasPhysicalNotch)

        let baselineCollapsed = NotchGeometry.panelFrame(for: notchedMetrics, expanded: false)
        let shiftedCollapsed = NotchGeometry.panelFrame(for: notchedMetrics, expanded: false, horizontalOffset: 240)
        XCTAssertEqual(shiftedCollapsed, baselineCollapsed)

        let baselineExpanded = NotchGeometry.panelFrame(for: notchedMetrics, expanded: true)
        let shiftedExpanded = NotchGeometry.panelFrame(for: notchedMetrics, expanded: true, horizontalOffset: -240)
        XCTAssertEqual(shiftedExpanded, baselineExpanded)

        let baselinePeek = NotchGeometry.peekPanelFrame(for: notchedMetrics)
        let shiftedPeek = NotchGeometry.peekPanelFrame(for: notchedMetrics, horizontalOffset: 180)
        XCTAssertEqual(shiftedPeek, baselinePeek)
    }

    func testExternalScreenAppliesHorizontalOffsetAndClampsInsideScreenMargins() {
        let screen = CGRect(x: 1920, y: 0, width: 1920, height: 1080)
        let externalMetrics = NotchMetrics(
            screenFrame: screen,
            hasNotch: false,
            notchWidth: 180,
            notchHeight: 32,
            collapsedSize: CGSize(width: 252, height: 32),
            expandedSize: NotchGeometry.expandedSize
        )
        XCTAssertFalse(externalMetrics.hasPhysicalNotch)

        // 1. 合理偏移：精确按 offset 平移，且顶边紧贴 screen.maxY
        let collapsedBaseline = NotchGeometry.panelFrame(for: externalMetrics, expanded: false)
        let collapsedShifted = NotchGeometry.panelFrame(for: externalMetrics, expanded: false, horizontalOffset: 120)
        XCTAssertEqual(collapsedShifted.minX, collapsedBaseline.minX + 120, accuracy: 0.001)
        XCTAssertEqual(collapsedShifted.maxY, screen.maxY, accuracy: 0.001)

        // 展开态保持同中心偏移
        let expandedBaseline = NotchGeometry.panelFrame(for: externalMetrics, expanded: true)
        let expandedShifted = NotchGeometry.panelFrame(for: externalMetrics, expanded: true, horizontalOffset: 120)
        XCTAssertEqual(expandedShifted.minX, expandedBaseline.minX + 120, accuracy: 0.001)
        XCTAssertEqual(expandedShifted.maxY, screen.maxY, accuracy: 0.001)

        // 悬停热区同步跟踪偏移
        let collapsedHit = NotchGeometry.collapsedHitRect(for: externalMetrics, horizontalOffset: 120)
        XCTAssertEqual(collapsedHit.minX, collapsedShifted.minX, accuracy: 0.001)
        let expandedHit = NotchGeometry.expandedHoverRect(
            for: externalMetrics,
            expandedHeight: 300,
            cushion: 6,
            horizontalOffset: 120
        )
        XCTAssertEqual(expandedHit.minX, expandedShifted.minX + NotchGeometry.shadowMargin - 6, accuracy: 0.001)

        // 2. 极大正负偏移：安全钳位在 [screen.minX + 8, screen.maxX - width - 8]
        let clampedRightCollapsed = NotchGeometry.panelFrame(
            for: externalMetrics,
            expanded: false,
            horizontalOffset: 5000
        )
        XCTAssertEqual(
            clampedRightCollapsed.minX,
            screen.maxX - externalMetrics.collapsedSize.width - 8,
            accuracy: 0.001
        )

        let clampedLeftCollapsed = NotchGeometry.panelFrame(
            for: externalMetrics,
            expanded: false,
            horizontalOffset: -5000
        )
        XCTAssertEqual(clampedLeftCollapsed.minX, screen.minX + 8, accuracy: 0.001)

        let clampedRightExpanded = NotchGeometry.panelFrame(
            for: externalMetrics,
            expanded: true,
            horizontalOffset: 5000
        )
        let expandedPanelWidth = externalMetrics.expandedSize.width + NotchGeometry.shadowMargin * 2
        XCTAssertEqual(
            clampedRightExpanded.minX,
            screen.maxX - expandedPanelWidth - 8,
            accuracy: 0.001
        )
    }
}
