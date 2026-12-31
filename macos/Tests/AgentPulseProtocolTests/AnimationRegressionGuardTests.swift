import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class AnimationRegressionGuardTests: XCTestCase {

    // MARK: - Path & Source Helpers

    private static func macosPackageRoot() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AgentPulseProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
    }

    private static func sourcesRoot() -> URL {
        macosPackageRoot().appendingPathComponent("Sources/AgentPulseNotch", isDirectory: true)
    }

    private static func allSwiftSourceFiles() throws -> [(relativePath: String, url: URL, source: String)] {
        let root = sourcesRoot()
        let fm = FileManager.default
        let enumerator = try XCTUnwrap(
            fm.enumerator(
                at: root,
                includingPropertiesForKeys: [.isRegularFileKey],
                options: [.skipsHiddenFiles]
            )
        )
        var results: [(String, URL, String)] = []
        for case let fileURL as URL in enumerator {
            guard fileURL.pathExtension == "swift" else { continue }
            let relativePath = fileURL.path.replacingOccurrences(of: root.path + "/", with: "")
            let source = try String(contentsOf: fileURL, encoding: .utf8)
            results.append((relativePath, fileURL, source))
        }
        results.sort { $0.0 < $1.0 }
        return results
    }

    /// 剥离 Swift 单行 `//` 与嵌套块注释 `/* ... */`，同时保留换行与字符串字面量（含 `#"... "#` / `"""..."""`），
    /// 保证行号与原文件 1:1 对齐且字符串中的 `//`（如 URL、正则）不会被误截断。
    private static func stripSwiftComments(from source: String) -> String {
        let chars = Array(source)
        let count = chars.count
        var out: [Character] = []
        out.reserveCapacity(count)

        enum StringMode {
            case none
            case singleLine(pounds: Int)
            case multiLine(pounds: Int)
        }

        func countConsecutive(_ ch: Character, from idx: Int) -> Int {
            var j = idx
            while j < count && chars[j] == ch {
                j += 1
            }
            return j - idx
        }

        var i = 0
        var blockDepth = 0
        var stringMode: StringMode = .none

        while i < count {
            if blockDepth > 0 {
                if i + 1 < count && chars[i] == "/" && chars[i + 1] == "*" {
                    blockDepth += 1
                    i += 2
                    continue
                }
                if i + 1 < count && chars[i] == "*" && chars[i + 1] == "/" {
                    blockDepth -= 1
                    i += 2
                    continue
                }
                if chars[i] == "\n" {
                    out.append("\n")
                }
                i += 1
                continue
            }

            switch stringMode {
            case .none:
                if i + 1 < count && chars[i] == "/" && chars[i + 1] == "/" {
                    i += 2
                    while i < count && chars[i] != "\n" {
                        i += 1
                    }
                    continue
                }
                if i + 1 < count && chars[i] == "/" && chars[i + 1] == "*" {
                    blockDepth = 1
                    i += 2
                    continue
                }
                if chars[i] == "#" {
                    let pounds = countConsecutive("#", from: i)
                    let afterPounds = i + pounds
                    if afterPounds < count && chars[afterPounds] == "\"" {
                        let quotes = countConsecutive("\"", from: afterPounds)
                        if quotes >= 3 {
                            for k in i..<(afterPounds + 3) { out.append(chars[k]) }
                            i = afterPounds + 3
                            stringMode = .multiLine(pounds: pounds)
                            continue
                        } else {
                            for k in i..<(afterPounds + 1) { out.append(chars[k]) }
                            i = afterPounds + 1
                            stringMode = .singleLine(pounds: pounds)
                            continue
                        }
                    }
                }
                if chars[i] == "\"" {
                    let quotes = countConsecutive("\"", from: i)
                    if quotes >= 3 {
                        out.append("\""); out.append("\""); out.append("\"")
                        i += 3
                        stringMode = .multiLine(pounds: 0)
                        continue
                    } else {
                        out.append("\"")
                        i += 1
                        stringMode = .singleLine(pounds: 0)
                        continue
                    }
                }
                out.append(chars[i])
                i += 1

            case .singleLine(let pounds):
                let ch = chars[i]
                out.append(ch)
                if ch == "\n" {
                    stringMode = .none
                    i += 1
                    continue
                }
                if ch == "\\" {
                    let afterSlashPounds = countConsecutive("#", from: i + 1)
                    if afterSlashPounds == pounds && i + 1 + pounds < count {
                        for k in (i + 1)...(i + 1 + pounds) {
                            out.append(chars[k])
                        }
                        i += 2 + pounds
                        continue
                    }
                    i += 1
                    continue
                }
                if ch == "\"" {
                    if pounds == 0 {
                        stringMode = .none
                        i += 1
                        continue
                    }
                    let closingPounds = countConsecutive("#", from: i + 1)
                    if closingPounds >= pounds {
                        for k in (i + 1)..<(i + 1 + pounds) {
                            out.append(chars[k])
                        }
                        i += 1 + pounds
                        stringMode = .none
                        continue
                    }
                }
                i += 1

            case .multiLine(let pounds):
                let ch = chars[i]
                out.append(ch)
                if ch == "\\" {
                    let afterSlashPounds = countConsecutive("#", from: i + 1)
                    if afterSlashPounds == pounds && i + 1 + pounds < count {
                        for k in (i + 1)...(i + 1 + pounds) {
                            out.append(chars[k])
                        }
                        i += 2 + pounds
                        continue
                    }
                    i += 1
                    continue
                }
                if ch == "\"" && countConsecutive("\"", from: i) >= 3 {
                    let afterQuotes = i + 3
                    if pounds == 0 {
                        out.append("\""); out.append("\"")
                        i = afterQuotes
                        stringMode = .none
                        continue
                    }
                    let closingPounds = countConsecutive("#", from: afterQuotes)
                    if closingPounds >= pounds {
                        out.append("\""); out.append("\"")
                        for k in afterQuotes..<(afterQuotes + pounds) {
                            out.append(chars[k])
                        }
                        i = afterQuotes + pounds
                        stringMode = .none
                        continue
                    }
                }
                i += 1
            }
        }

        return String(out)
    }

    private struct TimelineViewCall {
        let line: Int
        let argument: String
    }

    /// 提取源码中所有 `TimelineView(...)` 调用括号内的完整参数体（支持多行缩进排版）。
    private static func extractTimelineViewCalls(in strippedSource: String) -> [TimelineViewCall] {
        let chars = Array(strippedSource)
        let keyword = Array("TimelineView")
        let count = chars.count
        var results: [TimelineViewCall] = []

        func isIdentChar(_ ch: Character) -> Bool {
            ch.isLetter || ch.isNumber || ch == "_"
        }

        var line = 1
        var i = 0
        while i + keyword.count < count {
            if chars[i] == "\n" {
                line += 1
                i += 1
                continue
            }
            let prevOk = i == 0 || !isIdentChar(chars[i - 1])
            if prevOk && Array(chars[i..<(i + keyword.count)]) == keyword {
                var j = i + keyword.count
                while j < count && (chars[j].isWhitespace || chars[j].isNewline) {
                    j += 1
                }
                if j < count && chars[j] == "(" {
                    var depth = 0
                    var k = j
                    var inString = false
                    var escaped = false
                    while k < count {
                        let ch = chars[k]
                        if inString {
                            if escaped {
                                escaped = false
                            } else if ch == "\\" {
                                escaped = true
                            } else if ch == "\"" {
                                inString = false
                            }
                        } else {
                            if ch == "\"" {
                                inString = true
                            } else if ch == "(" {
                                depth += 1
                            } else if ch == ")" {
                                depth -= 1
                                if depth == 0 {
                                    let arg = String(chars[(j + 1)..<k])
                                    results.append(TimelineViewCall(line: line, argument: arg))
                                    break
                                }
                            }
                        }
                        k += 1
                    }
                    i = k + 1
                    continue
                }
            }
            i += 1
        }
        return results
    }

    /// 提取指定符号定义起始位置之后首个 `{ ... }` 函数体文本（用于定点结构守卫）。
    private static func extractBraceBlock(startingAfter marker: String, in strippedSource: String) -> String? {
        guard let markerRange = strippedSource.range(of: marker) else { return nil }
        guard let openBrace = strippedSource[markerRange.upperBound...].firstIndex(of: "{") else {
            return nil
        }
        var depth = 0
        var inString = false
        var escaped = false
        var idx = openBrace
        while idx < strippedSource.endIndex {
            let ch = strippedSource[idx]
            if inString {
                if escaped {
                    escaped = false
                } else if ch == "\\" {
                    escaped = true
                } else if ch == "\"" {
                    inString = false
                }
            } else {
                if ch == "\"" {
                    inString = true
                } else if ch == "{" {
                    depth += 1
                } else if ch == "}" {
                    depth -= 1
                    if depth == 0 {
                        return String(strippedSource[openBrace...idx])
                    }
                }
            }
            idx = strippedSource.index(after: idx)
        }
        return nil
    }

    @MainActor
    private func makeIsolatedStore() -> (store: PulseStore, defaults: UserDefaults, suiteName: String) {
        let suiteName = "AnimationRegressionGuardTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let socketPath = "/tmp/vigil-anim-guard-\(UUID().uuidString).sock"
        let client = PulseSocketClient(socketPath: socketPath)
        let store = PulseStore(
            socketPath: socketPath,
            client: client,
            userDefaults: defaults
        )
        return (store, defaults, suiteName)
    }

    private var testNotchMetrics: NotchMetrics {
        NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1512, height: 982),
            hasNotch: true,
            notchWidth: 180,
            notchHeight: 32,
            collapsedSize: CGSize(width: 252, height: 32),
            expandedSize: CGSize(width: 610, height: 540)
        )
    }

    private func makeSampleCompletionPeek() -> PulseStore.CompletionPeekState {
        PulseStore.CompletionPeekState(
            id: "peek-guard-1",
            workspaceId: "ws-guard-1",
            externalTaskId: nil,
            agentType: "codex",
            title: "agentBuild",
            subtitle: "改 2 文件 · 校验通过",
            completedCount: 1,
            remainingBusyCount: 0,
            tone: .success,
            hasCodeChanges: true,
            cwd: "/tmp/agentBuild",
            sessionId: "sess-guard-1",
            projectName: "agentBuild"
        )
    }

    private func makeMandatoryApprovalRequest(id: String = "req-mandatory-1") -> InteractionRequest {
        let nowMs = Date().timeIntervalSince1970 * 1000
        return InteractionRequest(
            requestId: id,
            kind: .permission,
            agentType: "codex",
            sessionId: "sess-guard-1",
            cwd: "/tmp/agentBuild",
            projectName: "agentBuild",
            toolName: "Bash",
            createdAt: nowMs - 1_000,
            expiresAt: nowMs + 60_000,
            command: "git push origin main",
            reason: "强制审批唤醒测试",
            presentationMode: .policyGate
        )
    }

    // MARK: - Gate 1: 全仓 SwiftUI & 窗口动效静态红线扫描

    func testGate1StaticAnimationAndWindowHygieneAcrossAllNotchSources() throws {
        let files = try Self.allSwiftSourceFiles()
        XCTAssertGreaterThan(files.count, 20, "应覆盖 Sources/AgentPulseNotch 全部 Swift 源文件")

        var bareTimelineViolations: [String] = []
        var pausedTimelineViolations: [String] = []
        var bannedModifierViolations: [String] = []
        var popoverControllerViolations: [String] = []
        var appDelegateViolations: [String] = []

        let bannedModifiers = [".compositingGroup(", "matchedGeometryEffect(", ".blur(", ".transition(.move(edge: .top))"]
        var sawPopoverController = false
        var sawAppDelegate = false

        for file in files {
            let stripped = Self.stripSwiftComments(from: file.source)

            // 1 & 2: 禁止裸 TimelineView(.animation) 与 TimelineView(..., paused:)
            for call in Self.extractTimelineViewCalls(in: stripped) {
                if call.argument.contains(".animation") && !call.argument.contains("minimumInterval:") {
                    bareTimelineViolations.append("\(file.relativePath):\(call.line)")
                }
                if call.argument.contains("paused:") {
                    pausedTimelineViolations.append("\(file.relativePath):\(call.line)")
                }
            }

            // 5: 全仓禁止 .compositingGroup( / matchedGeometryEffect( / .blur(
            let lines = stripped.components(separatedBy: .newlines)
            for (index, line) in lines.enumerated() {
                for modifier in bannedModifiers where line.contains(modifier) {
                    bannedModifierViolations.append("\(file.relativePath):\(index + 1) -> \(modifier)")
                }
            }

            // 3: StatusBarPopoverController 禁止主线程 CADisplayLink / setFrameOrigin / invalidateShadow
            if file.relativePath == "Window/StatusBarPopoverController.swift" {
                sawPopoverController = true
                for forbidden in ["CADisplayLink", "setFrameOrigin", "invalidateShadow"] {
                    for (index, line) in lines.enumerated() where line.contains(forbidden) {
                        popoverControllerViolations.append("\(file.relativePath):\(index + 1) -> \(forbidden)")
                    }
                }
            }

            // 4: AppDelegate 状态栏按钮禁止 .leftMouseDown，必须使用 .leftMouseUp
            if file.relativePath == "App/AppDelegate.swift" {
                sawAppDelegate = true
                for (index, line) in lines.enumerated() where line.contains(".leftMouseDown") {
                    appDelegateViolations.append("\(file.relativePath):\(index + 1) -> .leftMouseDown")
                }
                if !stripped.contains(".leftMouseUp") {
                    appDelegateViolations.append("\(file.relativePath) -> 缺少 .leftMouseUp")
                }
            }
        }

        XCTAssertTrue(sawPopoverController, "未找到 Window/StatusBarPopoverController.swift")
        XCTAssertTrue(sawAppDelegate, "未找到 App/AppDelegate.swift")
        XCTAssertTrue(
            bareTimelineViolations.isEmpty,
            "禁止裸 TimelineView(.animation)（必须显式带 minimumInterval:）：\(bareTimelineViolations)"
        )
        XCTAssertTrue(
            pausedTimelineViolations.isEmpty,
            "禁止 TimelineView 使用 paused: 参数（必须通过 if 分支卸载）：\(pausedTimelineViolations)"
        )
        XCTAssertTrue(
            popoverControllerViolations.isEmpty,
            "StatusBarPopoverController 禁止 CADisplayLink / setFrameOrigin / invalidateShadow：\(popoverControllerViolations)"
        )
        XCTAssertTrue(
            appDelegateViolations.isEmpty,
            "AppDelegate 状态栏按钮必须使用 .leftMouseUp 且禁止 .leftMouseDown：\(appDelegateViolations)"
        )
        XCTAssertTrue(
            bannedModifierViolations.isEmpty,
            "全仓禁止 .compositingGroup( / matchedGeometryEffect( / .blur(：\(bannedModifierViolations)"
        )
    }

    // MARK: - Gate 2: 灵动岛几何居中与顶边贴死契约测试

    func testGate2NotchShapeInterpolationRemainsHorizontallyCenteredAndTopAnchored() {
        let canvasWidth: CGFloat = 646
        let progressSamples: [CGFloat] = [0.0, 0.05, 0.25, 0.5, 0.85, 1.0]

        var previousWidth: CGFloat = 0
        var previousHeight: CGFloat = 0

        for progress in progressSamples {
            let width = 252.0 + (610.0 - 252.0) * progress
            let height = 32.0 + (420.0 - 32.0) * progress
            let topEarWidth = NotchShape.collapsedEarWidth
                + (NotchShape.expandedEarWidth - NotchShape.collapsedEarWidth) * progress
            let bottomRadius = NotchShape.collapsedCornerRadius
                + (NotchShape.expandedCornerRadius - NotchShape.collapsedCornerRadius) * progress

            let rect = CGRect(
                x: (canvasWidth - width) / 2.0,
                y: 0,
                width: width,
                height: height
            )
            let shape = NotchShape(topEarWidth: topEarWidth, bottomRadius: bottomRadius)
            let bounds = shape.path(in: rect).boundingRect

            XCTAssertEqual(
                bounds.midX,
                rect.midX,
                accuracy: 0.5,
                "progress=\(progress) 时 NotchShape 水平中心发生偏移"
            )
            XCTAssertEqual(
                bounds.minY,
                0,
                accuracy: 0.5,
                "progress=\(progress) 时 NotchShape 顶边未紧贴 y = 0"
            )
            XCTAssertEqual(bounds.width, width, accuracy: 0.5, "progress=\(progress) 宽度插值漂移")
            XCTAssertEqual(bounds.height, height, accuracy: 0.5, "progress=\(progress) 高度插值漂移")

            let rimShape = NotchBottomRimShape(topEarWidth: topEarWidth, bottomRadius: bottomRadius)
            let rimBounds = rimShape.path(in: rect).boundingRect
            XCTAssertEqual(
                rimBounds.midX,
                rect.midX,
                accuracy: 0.5,
                "progress=\(progress) 时 NotchBottomRimShape 水平不对称"
            )

            XCTAssertGreaterThanOrEqual(bounds.width, previousWidth)
            XCTAssertGreaterThanOrEqual(bounds.height, previousHeight)
            previousWidth = bounds.width
            previousHeight = bounds.height
        }
    }

    @MainActor
    func testGate2NotchRootViewTwoPhaseTransitionsInHostingView() {
        let normalTransform = NotchRootView.dndRetractTransform(retracted: false, reduceMotion: false)
        XCTAssertEqual(normalTransform.offsetY, 0, accuracy: 0.0001)
        XCTAssertEqual(normalTransform.scaleX, 1.0, accuracy: 0.0001)
        XCTAssertEqual(normalTransform.scaleY, 1.0, accuracy: 0.0001)
        XCTAssertEqual(normalTransform.opacity, 1.0, accuracy: 0.0001)

        let canvasSize = CGSize(width: 646, height: 558)
        let metrics = testNotchMetrics

        // 1. collapsed -> expanded 两阶段跳变
        do {
            let (store, defaults, suiteName) = makeIsolatedStore()
            defer { defaults.removePersistentDomain(forName: suiteName) }

            let root = NotchRootView(store: store, metrics: metrics, onToggleExpanded: {})
                .frame(width: canvasSize.width, height: canvasSize.height, alignment: .top)
                .environment(\.colorScheme, .dark)
            let host = NSHostingView(rootView: root)
            host.frame = NSRect(origin: .zero, size: canvasSize)
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.size, canvasSize)

            // Phase 1: 窗口已扩至 646x558，先标记展开意图，visualExpanded 仍为 false
            store.isExpanded = true
            store.isAnimatingExpansion = true
            store.visualExpanded = false
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.size, canvasSize)

            // Phase 2: 下一帧 visualExpanded 翻转 + 测高回写
            store.visualExpanded = true
            store.desiredExpandedHeight = 360
            host.layoutSubtreeIfNeeded()
            store.isAnimatingExpansion = false
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.size, canvasSize)
            XCTAssertEqual(host.bounds.size, canvasSize)
        }

        // 2. peeking -> expanded 两阶段跳变
        do {
            let (store, defaults, suiteName) = makeIsolatedStore()
            defer { defaults.removePersistentDomain(forName: suiteName) }

            store.completionPeek = makeSampleCompletionPeek()
            store.visualPeek = true
            let root = NotchRootView(store: store, metrics: metrics, onToggleExpanded: {})
                .frame(width: canvasSize.width, height: canvasSize.height, alignment: .top)
                .environment(\.colorScheme, .dark)
            let host = NSHostingView(rootView: root)
            host.frame = NSRect(origin: .zero, size: canvasSize)
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.size, canvasSize)

            store.isExpanded = true
            store.isAnimatingExpansion = true
            host.layoutSubtreeIfNeeded()

            store.visualExpanded = true
            store.visualPeek = false
            store.completionPeek = nil
            store.desiredExpandedHeight = 320
            host.layoutSubtreeIfNeeded()

            store.isAnimatingExpansion = false
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.size, canvasSize)
            XCTAssertEqual(host.bounds.size, canvasSize)
        }

        // 3. dndRetracted -> expanded(强制审批唤醒) 两阶段跳变
        do {
            let (store, defaults, suiteName) = makeIsolatedStore()
            defer { defaults.removePersistentDomain(forName: suiteName) }

            store.setDoNotDisturbEnabled(true)
            store.visualDndRetracted = true
            let root = NotchRootView(store: store, metrics: metrics, onToggleExpanded: {})
                .frame(width: canvasSize.width, height: canvasSize.height, alignment: .top)
                .environment(\.colorScheme, .dark)
            let host = NSHostingView(rootView: root)
            host.frame = NSRect(origin: .zero, size: canvasSize)
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.size, canvasSize)

            store.pendingInteractions = [makeMandatoryApprovalRequest()]
            store.isExpanded = true
            store.isAnimatingExpansion = true
            store.visualDndRetracted = false
            host.layoutSubtreeIfNeeded()

            store.visualExpanded = true
            store.desiredExpandedHeight = 380
            host.layoutSubtreeIfNeeded()

            store.isAnimatingExpansion = false
            host.layoutSubtreeIfNeeded()
            XCTAssertEqual(host.frame.size, canvasSize)
            XCTAssertEqual(host.bounds.size, canvasSize)
        }
    }

    // MARK: - Gate 3: 空闲态与免打扰状态机退化测试

    func testGate3NotchRootViewIdleUnmountAndPeekCleanupStructureGuards() throws {
        let rootViewURL = Self.sourcesRoot().appendingPathComponent("Views/NotchRootView.swift")
        let source = try String(contentsOf: rootViewURL, encoding: .utf8)
        let stripped = Self.stripSwiftComments(from: source)

        // 1. displayedPeek 必须有置空路径，防止 CompletionPeekBarView 在 opacity: 0 下永久驻留空跑定时器
        let hasDisplayedPeekReset = stripped.range(
            of: #"displayedPeek\s*=\s*nil"#,
            options: .regularExpression
        ) != nil
        XCTAssertTrue(
            hasDisplayedPeekReset,
            "NotchRootView 必须在微展收回落稳后将 displayedPeek 置为 nil"
        )

        // 2. ExpandedDrawerView( 必须受条件分支保护（在展开或动画期才挂载，严禁折叠空闲态常驻 ViewGraph）
        let drawerCallRange = try XCTUnwrap(
            stripped.range(of: "ExpandedDrawerView("),
            "NotchRootView 中未找到 ExpandedDrawerView( 调用"
        )
        let drawerContentHeader = stripped.range(of: "private func drawerContent(")
            ?? stripped.range(of: "func drawerContent(")
        let searchStart = drawerContentHeader?.lowerBound ?? stripped.startIndex
        let prefixSlice = String(stripped[searchStart..<drawerCallRange.lowerBound])

        // 向前回溯所有未闭合的 `{`，提取每个直接包裹 ExpandedDrawerView( 的块头部语句（支持多行 if 条件）
        var enclosingHeaders: [String] = []
        var braceBalance = 0
        var idx = prefixSlice.endIndex
        while idx > prefixSlice.startIndex {
            idx = prefixSlice.index(before: idx)
            let ch = prefixSlice[idx]
            if ch == "}" {
                braceBalance += 1
            } else if ch == "{" {
                if braceBalance == 0 {
                    var headerStart = prefixSlice.startIndex
                    var scan = idx
                    while scan > prefixSlice.startIndex {
                        scan = prefixSlice.index(before: scan)
                        let sCh = prefixSlice[scan]
                        if sCh == "{" || sCh == "}" || sCh == ";" {
                            headerStart = prefixSlice.index(after: scan)
                            break
                        }
                    }
                    let header = prefixSlice[headerStart..<idx].trimmingCharacters(in: .whitespacesAndNewlines)
                    enclosingHeaders.append(header)
                } else {
                    braceBalance -= 1
                }
            }
        }
        let hasConditionalMountGuard = enclosingHeaders.contains { header in
            header.range(
                of: #"(?s)\bif\b.*(?:expanded|isExpanded|isAnimatingExpansion)"#,
                options: .regularExpression
            ) != nil
        }
        XCTAssertTrue(
            hasConditionalMountGuard,
            "ExpandedDrawerView( 必须受展开/动画期 if 条件分支保护，严禁折叠空闲态无条件常驻（当前包裹块：\(enclosingHeaders)）"
        )

        // 3. CompletionPeekBarView 必须显式传递 vigilDrawerVisible 环境值
        let peekCallRange = try XCTUnwrap(
            stripped.range(of: "CompletionPeekBarView("),
            "NotchRootView 中未找到 CompletionPeekBarView( 调用"
        )
        let peekSuffixWindow = String(
            stripped[peekCallRange.lowerBound..<stripped.index(
                peekCallRange.lowerBound,
                offsetBy: min(1600, stripped.distance(from: peekCallRange.lowerBound, to: stripped.endIndex))
            )]
        )
        XCTAssertTrue(
            peekSuffixWindow.contains(".environment(\\.vigilDrawerVisible"),
            "CompletionPeekBarView 必须显式传递 \\.vigilDrawerVisible，禁止继承默认 true 导致隐藏态动画泄漏"
        )
    }

    func testGate3NotchPanelControllerDndAndFullscreenStateMachineInvariants() throws {
        // 1. 纯函数不变量守卫
        XCTAssertEqual(NotchPanelController.dndHideSettlementDelayNanoseconds(reduceMotion: false), 220_000_000)
        XCTAssertEqual(NotchPanelController.dndHideSettlementDelayNanoseconds(reduceMotion: true), 135_000_000)
        XCTAssertLessThan(
            NotchPanelController.dndHideSettlementDelayNanoseconds(reduceMotion: true),
            NotchPanelController.dndHideSettlementDelayNanoseconds(reduceMotion: false)
        )

        XCTAssertTrue(
            NotchPanelController.shouldAnimateDndWake(
                wasHiddenForDnd: true,
                wasVisuallyRetracted: false,
                isFullscreenHidden: false
            )
        )
        XCTAssertTrue(
            NotchPanelController.shouldAnimateDndWake(
                wasHiddenForDnd: false,
                wasVisuallyRetracted: true,
                isFullscreenHidden: false
            )
        )
        XCTAssertFalse(
            NotchPanelController.shouldAnimateDndWake(
                wasHiddenForDnd: false,
                wasVisuallyRetracted: false,
                isFullscreenHidden: false
            )
        )
        XCTAssertFalse(
            NotchPanelController.shouldAnimateDndWake(
                wasHiddenForDnd: true,
                wasVisuallyRetracted: true,
                isFullscreenHidden: true
            )
        )

        XCTAssertFalse(
            NotchPanelController.shouldDeferFullscreenVisibilitySync(
                isTransitioningToCollapsed: false,
                isCollapseAnimationInFlight: false
            )
        )
        XCTAssertTrue(
            NotchPanelController.shouldDeferFullscreenVisibilitySync(
                isTransitioningToCollapsed: true,
                isCollapseAnimationInFlight: false
            )
        )
        XCTAssertTrue(
            NotchPanelController.shouldDeferFullscreenVisibilitySync(
                isTransitioningToCollapsed: false,
                isCollapseAnimationInFlight: true
            )
        )
        XCTAssertTrue(
            NotchPanelController.shouldDeferFullscreenVisibilitySync(
                isTransitioningToCollapsed: true,
                isCollapseAnimationInFlight: true
            )
        )

        XCTAssertFalse(
            NotchPanelController.shouldDeferKeyWindowRelease(
                isTransitioningToCollapsed: false,
                isCollapseAnimationInFlight: false
            )
        )
        XCTAssertTrue(
            NotchPanelController.shouldDeferKeyWindowRelease(
                isTransitioningToCollapsed: true,
                isCollapseAnimationInFlight: false
            )
        )
        XCTAssertTrue(
            NotchPanelController.shouldDeferKeyWindowRelease(
                isTransitioningToCollapsed: false,
                isCollapseAnimationInFlight: true
            )
        )

        XCTAssertFalse(NotchPanelController.shouldRunFullscreenProbe(now: 10.0, lastProbeTime: 9.0, force: false))
        XCTAssertTrue(NotchPanelController.shouldRunFullscreenProbe(now: 10.0, lastProbeTime: 9.0, force: true))
        XCTAssertTrue(NotchPanelController.shouldRunFullscreenProbe(now: 12.0, lastProbeTime: 9.5, force: false))

        // 2. NotchPanelController 源码结构守卫：下屏复位与遮挡态跨屏/快捷键一致性
        let controllerURL = Self.sourcesRoot().appendingPathComponent("Window/NotchPanelController.swift")
        let source = try String(contentsOf: controllerURL, encoding: .utf8)
        let stripped = Self.stripSwiftComments(from: source)

        let hideBody = try XCTUnwrap(
            Self.extractBraceBlock(startingAfter: "func hide()", in: stripped),
            "未找到 NotchPanelController.hide()"
        )
        XCTAssertTrue(
            hideBody.contains("store.visualExpanded = false"),
            "hide() 必须复位 store.visualExpanded = false"
        )
        XCTAssertTrue(
            hideBody.contains("observedPresentation = nil"),
            "hide() 必须复位 observedPresentation = nil"
        )

        let followMouseBody = try XCTUnwrap(
            Self.extractBraceBlock(startingAfter: "func followMouseScreenIfNeeded()", in: stripped),
            "未找到 NotchPanelController.followMouseScreenIfNeeded()"
        )
        XCTAssertTrue(
            followMouseBody.contains("isHiddenByOverlayPolicy"),
            "followMouseScreenIfNeeded() 必须守卫 !isHiddenByOverlayPolicy，禁止免打扰/全屏隐藏期跨屏重建"
        )

        let tabShortcutBody = try XCTUnwrap(
            Self.extractBraceBlock(startingAfter: "func handleExpandedTabShortcut(", in: stripped),
            "未找到 NotchPanelController.handleExpandedTabShortcut("
        )
        XCTAssertTrue(
            tabShortcutBody.contains("isHiddenByOverlayPolicy"),
            "handleExpandedTabShortcut 必须使用 isHiddenByOverlayPolicy，禁止仅判 isHiddenForFullscreen"
        )
    }

    func testGate3CollapsedPillIdleStateDropsStaleAlertsToStillDot() {
        XCTAssertEqual(
            CollapsedPillView.resolvedDotMotionStyle(
                isConnected: true,
                isAlerting: false,
                isWaitingUser: false,
                isWatching: true,
                isBusy: false,
                hasActiveFileConflict: false
            ),
            .still
        )
        XCTAssertEqual(
            CollapsedPillView.resolvedDotMotionStyle(
                isConnected: true,
                isAlerting: true,
                isWaitingUser: false,
                isWatching: false,
                isBusy: false,
                hasActiveFileConflict: false
            ),
            .still
        )
        XCTAssertEqual(
            CollapsedPillView.resolvedDotMotionStyle(
                isConnected: true,
                isAlerting: false,
                isWaitingUser: false,
                isWatching: false,
                isBusy: true,
                hasActiveFileConflict: false
            ),
            .calmBreath
        )
        XCTAssertEqual(
            CollapsedPillView.resolvedDotMotionStyle(
                isConnected: true,
                isAlerting: false,
                isWaitingUser: true,
                isWatching: false,
                isBusy: false,
                hasActiveFileConflict: false
            ),
            .urgentBreath
        )
        XCTAssertEqual(
            CollapsedPillView.resolvedDotMotionStyle(
                isConnected: true,
                isAlerting: true,
                isWaitingUser: false,
                isWatching: false,
                isBusy: true,
                hasActiveFileConflict: false
            ),
            .bounce
        )
        XCTAssertEqual(
            CollapsedPillView.resolvedDotMotionStyle(
                isConnected: true,
                isAlerting: false,
                isWaitingUser: false,
                isWatching: false,
                isBusy: false,
                hasActiveFileConflict: true
            ),
            .bounce
        )
    }

    // MARK: - Gate 4: 展开态内嵌缩放与外壳动画同步守卫

    func testGate4ExpandedDrawerResizeSyncGuards() throws {
        // 1. NotchRootView 必须在已展开态内部 resize 时同步使用 NotchMotion.contentResize，禁止硬写 .animation(nil, value: drawerHeight)
        let rootSource = Self.stripSwiftComments(
            from: try String(
                contentsOf: Self.sourcesRoot().appendingPathComponent("Views/NotchRootView.swift"),
                encoding: .utf8
            )
        )
        XCTAssertFalse(
            rootSource.contains(".animation(nil, value: drawerHeight)"),
            "NotchRootView 禁止硬写 .animation(nil, value: drawerHeight)，否则内层底栏会在 0ms 瞬跳留黑底"
        )
        XCTAssertTrue(
            rootSource.contains(".animation(drawerHeightAnimation, value: drawerHeight)"),
            "NotchRootView 必须使用 drawerHeightAnimation 同步驱动 ExpandedDrawerView 高度"
        )
        XCTAssertTrue(
            rootSource.contains("!store.isAnimatingExpansion") && rootSource.contains("NotchMotion.contentResize"),
            "drawerHeightAnimation 必须在开合动画期保持 nil，在已展开态内部缩放期同步 NotchMotion.contentResize"
        )

        // 2. 仍保留的有界垂直 ScrollView（BtwSideAskStrip）必须首测直赋、后续缩放走 NotchMotion.contentResize 且显式 .clipped()
        let boundedScrollChecks: [(file: String, stateVar: String)] = [
            ("Views/BtwSideAskStrip.swift", "contentHeight"),
        ]
        for check in boundedScrollChecks {
            let src = Self.stripSwiftComments(
                from: try String(
                    contentsOf: Self.sourcesRoot().appendingPathComponent(check.file),
                    encoding: .utf8
                )
            )
            XCTAssertTrue(
                src.contains("if \(check.stateVar) <= 0"),
                "\(check.file) 必须在首次测高（\(check.stateVar) <= 0）时直赋以避免从 0 弹跳"
            )
            XCTAssertTrue(
                src.contains("withAnimation(reduceMotion ? nil : NotchMotion.contentResize)"),
                "\(check.file) 必须在后续高度变化时使用 NotchMotion.contentResize"
            )
            XCTAssertTrue(
                src.contains(".clipped()"),
                "\(check.file) 有界 ScrollView 必须添加 .clipped()"
            )
        }

        // 2b. 已移除嵌套垂直 ScrollView 的三大容器：防滚轮吞噬与树状连线漂移回归守卫
        let unnestedScrollFiles = [
            "Views/WaveTopologyDrilldownView.swift",
            "Views/NotchSchemeAClusterView.swift",
            "Views/WaveCardView.swift",
        ]
        for file in unnestedScrollFiles {
            let src = Self.stripSwiftComments(
                from: try String(
                    contentsOf: Self.sourcesRoot().appendingPathComponent(file),
                    encoding: .utf8
                )
            )
            XCTAssertTrue(
                src.contains(".clipped()"),
                "\(file) 必须保留 .clipped() 以确保展开/收起过渡边缘利落"
            )
            XCTAssertFalse(
                src.contains("ScrollView(.vertical"),
                "\(file) 严禁重新引入嵌套 ScrollView(.vertical，以免吞噬外层灵动岛滚轮事件"
            )
            if file == "Views/WaveTopologyDrilldownView.swift" {
                for forbidden in ["TopologyRailAnchorKey", "anchorPreference", "backgroundPreferenceValue"] {
                    XCTAssertFalse(
                        src.contains(forbidden),
                        "\(file) 严禁回退使用 \(forbidden) 全局坐标覆盖层绘制拓扑树连线，避免滚动/缩放时漂移"
                    )
                }
            }
        }

        // 3. 折叠详情卡/抽屉必须使用快速退场过渡（0.05s），避免收起时文本残影重叠下一行
        for file in ["Views/WaveTopologyDrilldownView.swift", "Views/NotchSchemeAClusterView.swift"] {
            let src = Self.stripSwiftComments(
                from: try String(
                    contentsOf: Self.sourcesRoot().appendingPathComponent(file),
                    encoding: .utf8
                )
            )
            XCTAssertTrue(
                src.contains("removal: .opacity.animation(.easeOut(duration: 0.05))"),
                "\(file) 必须为可折叠详情区配置 0.05s 快速淡出过渡"
            )
        }

        // 4. ExpandedDrawerView 必须仅在达到 maxExpandedHeight 上限时显示「下滑查看更多」提示
        //    （通过独立叶视图 DrawerBottomFadeOverlay 隔离 store.desiredExpandedHeight 订阅，避免高度变化触发整树二次重绘）
        let drawerSource = Self.stripSwiftComments(
            from: try String(
                contentsOf: Self.sourcesRoot().appendingPathComponent("Views/ExpandedDrawerView.swift"),
                encoding: .utf8
            )
        )
        XCTAssertTrue(
            drawerSource.contains("DrawerBottomFadeOverlay("),
            "DrawerVerticalScrollContainer 必须通过 DrawerBottomFadeOverlay 承载底部渐变与「下滑查看更多」"
        )
        XCTAssertTrue(
            drawerSource.contains("let showBottomCue = canScrollDown\n            && store.desiredExpandedHeight >= NotchGeometry.maxExpandedHeight - 2"),
            "DrawerBottomFadeOverlay 必须用 desiredExpandedHeight >= maxExpandedHeight - 2 抑制高度增长瞬态闪烁的「下滑查看更多」"
        )
    }

    func testGate4PeekToExpandedSymmetricMorphGuards() throws {
        let controllerSource = Self.stripSwiftComments(
            from: try String(
                contentsOf: Self.sourcesRoot().appendingPathComponent("Window/NotchPanelController.swift"),
                encoding: .utf8
            )
        )
        // 1. 悬停微展顶栏展开时不得提前 dismissCompletionPeek() 导致闪回折叠态
        XCTAssertFalse(
            controllerSource.contains("if stillPeeking {\n                        self.store.dismissCompletionPeek()\n                    }"),
            "evaluateHoverAt 展开微展态前禁止提前调用 dismissCompletionPeek()"
        )
        // 2. case .expanded 必须保留 wasPeeking 时的 visualPeek，并在 CATransaction 内强制重绘后于 revealItem 原子切换
        XCTAssertTrue(
            controllerSource.contains("let wasPeeking = (previous == .peeking) || store.visualPeek || store.completionPeek != nil"),
            "handlePresentationChange(.expanded) 必须跟踪 wasPeeking"
        )
        XCTAssertTrue(
            controllerSource.contains("if !wasPeeking {\n                store.visualPeek = false\n            }"),
            "handlePresentationChange(.expanded) 在 wasPeeking 时必须保持 visualPeek 为 true 直至下一帧原子切换"
        )
        XCTAssertTrue(
            controllerSource.contains("CATransaction.setDisableActions(true)")
                && controllerSource.contains("applyPanelFrame(for: .expanded, forceDisplay: wasPeeking || previous != .expanded)")
                && controllerSource.contains("panel.displayIfNeeded()"),
            "从微展/折叠态扩容 NSPanel 必须在 disabled-actions CATransaction 内同步 display 以避免向左漂移"
        )
        XCTAssertTrue(
            controllerSource.contains("self.store.visualExpanded = true\n                    self.store.visualPeek = false"),
            "revealItem 必须在同一 tick 原子翻转 visualExpanded = true 与 visualPeek = false"
        )

        // 3. NotchRootView 在 displayedPeek 存活期间必须维持 peeking 状态，且淡出时保持 peekSize 宽度不回缩至 220pt
        let rootSource = Self.stripSwiftComments(
            from: try String(
                contentsOf: Self.sourcesRoot().appendingPathComponent("Views/NotchRootView.swift"),
                encoding: .utf8
            )
        )
        XCTAssertTrue(
            rootSource.contains("let peeking = !expanded && store.visualPeek && (store.completionPeek != nil || displayedPeek != nil)"),
            "NotchRootView 必须在 store.completionPeek 清空但 displayedPeek 仍存活且 visualPeek 为 true 时维持 peeking"
        )
        XCTAssertTrue(
            rootSource.contains(".animation(reduceMotion ? nil : .easeOut(duration: 0.08), value: peeking)")
                && rootSource.contains(".frame(width: peekSize.width, height: peekSize.height, alignment: .top)"),
            "CompletionPeekBarView 退场期间必须保持 peekSize 尺寸并以 80ms easeOut 淡出，不得瞬缩到折叠宽度"
        )
    }

    func testCollapseDefersVisualExpandedOutsideButtonActionAndSettingsDelaysForSmoothCollapse() throws {
        // 1. 源码守卫：NotchPanelController 在屏收起（.collapsed 与 .expanded -> .peeking）必须通过 DispatchQueue.main.async 延后 1 tick 翻转 visualExpanded，
        // 避免 macOS 26 上被点击的 SwiftUI Button 在 mouseUp 事务内抢跑 `.offset(y: -6)` 并丢失圆角底色。
        let controllerSource = Self.stripSwiftComments(
            from: try String(
                contentsOf: Self.sourcesRoot().appendingPathComponent("Window/NotchPanelController.swift"),
                encoding: .utf8
            )
        )
        XCTAssertTrue(
            controllerSource.contains("let collapseVisualItem = DispatchWorkItem")
                && controllerSource.contains("DispatchQueue.main.async(execute: collapseVisualItem)"),
            "case .collapsed 在屏收起必须通过 collapseVisualItem 延后 1 tick 翻转 visualExpanded = false"
        )
        XCTAssertTrue(
            controllerSource.contains("let collapseToPeekItem = DispatchWorkItem")
                && controllerSource.contains("DispatchQueue.main.async(execute: collapseToPeekItem)"),
            "case .peeking 从展开态直缩必须通过 collapseToPeekItem 延后 1 tick 翻转 visualExpanded = false"
        )

        // 2. AppDelegate 跳转待审沉淀规则时必须直传 `.pendingReview` 并在抽屉收起动画期让出平滑时间窗口。
        let appDelegateSource = Self.stripSwiftComments(
            from: try String(
                contentsOf: Self.sourcesRoot().appendingPathComponent("App/AppDelegate.swift"),
                encoding: .utf8
            )
        )
        XCTAssertTrue(
            appDelegateSource.contains("rulesCleanupFilter: .pendingReview"),
            "vigilOpenExperienceWorkshop 打开设置窗必须直传 rulesCleanupFilter: .pendingReview，避免首帧闪切 .activeRules"
        )
        XCTAssertEqual(
            AppDelegate.experienceWorkshopOpenDelayNanoseconds(isDrawerCollapseInFlight: true, reduceMotion: false),
            180_000_000,
            "抽屉收起动画进行中且未开启减少动态效果时应等待 180ms 再同步构建设置窗"
        )
        XCTAssertEqual(
            AppDelegate.experienceWorkshopOpenDelayNanoseconds(isDrawerCollapseInFlight: true, reduceMotion: true),
            0,
            "减少动态效果开启时不得额外等待"
        )
        XCTAssertEqual(
            AppDelegate.experienceWorkshopOpenDelayNanoseconds(isDrawerCollapseInFlight: false, reduceMotion: false),
            0,
            "抽屉未在收起中时应立即打开设置窗"
        )
    }

    @MainActor
    func testAsyncDeferredCollapseKeepsClickedBadgeAlignedWithSiblingHeaderControls() {
        struct HeaderBadgeCollapseFixture: View {
            @Bindable var store: PulseStore
            let onBadgeClick: () -> Void
            @State private var isHovered = true

            var body: some View {
                let expanded = store.visualExpanded
                ZStack(alignment: .top) {
                    if expanded || store.isExpanded || store.isAnimatingExpansion {
                        VStack(spacing: 0) {
                            HStack(alignment: .center, spacing: 4) {
                                Text("清已结束")
                                    .font(NotchTypography.rowSecondary)
                                    .frame(height: 24)
                                Button(action: onBadgeClick) {
                                    HStack(spacing: 5) {
                                        Circle().fill(PulsePalette.sky).frame(width: 5, height: 5)
                                        Text("3")
                                            .font(NotchTypography.microBadge)
                                            .monospacedDigit()
                                            .lineLimit(1)
                                    }
                                    .padding(.horizontal, 8)
                                    .frame(height: 24)
                                    .background(
                                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                                            .fill(PulsePalette.sky.opacity(isHovered ? 0.16 : 0.10))
                                    )
                                    .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                                    .fixedSize()
                                }
                                .buttonStyle(.plain)
                                .focusable(false)
                                .focusEffectDisabled()
                                .onHover { isHovered = $0 }
                                .animation(NotchMotion.hover, value: isHovered)

                                Image(systemName: "chevron.up")
                                    .font(.system(size: 11, weight: .medium))
                                    .frame(width: 26, height: 26)
                            }
                            .frame(height: 28)
                            Spacer()
                        }
                        .padding(.top, 12)
                        .frame(width: 240, height: 120, alignment: .top)
                        .offset(y: expanded ? 0 : -6)
                        .scaleEffect(expanded ? 1 : 0.988, anchor: .top)
                        .animation(expanded ? NotchMotion.panelExpand : NotchMotion.panelCollapse, value: expanded)
                        .opacity(expanded ? 1 : 0)
                        .animation(expanded ? NotchMotion.panelExpand : NotchMotion.drawerCollapseFade, value: expanded)
                        .allowsHitTesting(expanded && store.isExpanded)
                    }
                }
                .frame(width: 240, height: 120, alignment: .top)
            }
        }

        let store = PulseStore()
        store.setExpanded(true)
        store.visualExpanded = true

        let panel = NSPanel(
            contentRect: NSRect(x: -5000, y: -5000, width: 240, height: 120),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        let hosting = NSHostingView(
            rootView: HeaderBadgeCollapseFixture(store: store) {
                store.setExpanded(false)
                store.isAnimatingExpansion = true
                DispatchQueue.main.async {
                    store.visualExpanded = false
                }
            }
        )
        hosting.frame = NSRect(x: 0, y: 0, width: 240, height: 120)
        panel.contentView = hosting
        panel.orderBack(nil)
        defer { panel.orderOut(nil) }
        hosting.layoutSubtreeIfNeeded()
        panel.displayIfNeeded()

        func findLayerY(in root: CALayer, width: CGFloat, height: CGFloat, requireBg: Bool = false) -> CGFloat? {
            if abs(root.frame.width - width) < 2.0,
               abs(root.frame.height - height) < 2.0,
               (!requireBg || root.backgroundColor != nil) {
                return root.frame.origin.y
            }
            for sub in root.sublayers ?? [] {
                if let found = findLayerY(in: sub, width: width, height: height, requireBg: requireBg) {
                    return found
                }
            }
            return nil
        }

        guard let rootLayer = hosting.layer,
              let dotBefore = findLayerY(in: rootLayer, width: 5, height: 5, requireBg: true),
              let pillBefore = findLayerY(in: rootLayer, width: 32.5, height: 24, requireBg: true) else {
            XCTFail("未能定位角标初始 CALayer")
            return
        }

        // 查找角标胶囊中心并合成 mouseDown + mouseUp
        func findPillCenter(in root: CALayer) -> CGPoint? {
            if abs(root.frame.width - 32.5) < 2.0, abs(root.frame.height - 24.0) < 2.0, root.backgroundColor != nil {
                return CGPoint(x: root.frame.midX, y: root.frame.midY)
            }
            for sub in root.sublayers ?? [] {
                if let found = findPillCenter(in: sub) { return found }
            }
            return nil
        }
        guard let pillCenterFlipped = findPillCenter(in: rootLayer) else {
            XCTFail("未能定位角标胶囊中心")
            return
        }
        let clickPt = NSPoint(x: pillCenterFlipped.x, y: 120 - pillCenterFlipped.y)
        let down = NSEvent.mouseEvent(
            with: .leftMouseDown,
            location: clickPt,
            modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: panel.windowNumber,
            context: nil,
            eventNumber: 1,
            clickCount: 1,
            pressure: 1
        )!
        let up = NSEvent.mouseEvent(
            with: .leftMouseUp,
            location: clickPt,
            modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime + 0.02,
            windowNumber: panel.windowNumber,
            context: nil,
            eventNumber: 2,
            clickCount: 1,
            pressure: 0
        )!
        panel.sendEvent(down)
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.008))
        panel.sendEvent(up)
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.012))

        XCTAssertFalse(store.isExpanded, "点击角标应触发收起")
        XCTAssertFalse(store.visualExpanded, "下一 tick 应翻转 visualExpanded = false")
        if let dotAfter = findLayerY(in: rootLayer, width: 5, height: 5, requireBg: true),
           let pillAfter = findLayerY(in: rootLayer, width: 32.5, height: 24, requireBg: true) {
            let dotDelta = dotAfter - dotBefore
            let pillDelta = pillAfter - pillBefore
            XCTAssertGreaterThan(dotDelta, -4.5, "角标蓝点不得在首帧抢跑到 -6pt 终态（实测 Δ=\(dotDelta)）")
            XCTAssertLessThan(abs(dotDelta - pillDelta), 0.5, "角标蓝点与圆角底色胶囊必须同步位移，不得分离（dot Δ=\(dotDelta), pill Δ=\(pillDelta)）")
        }
    }

    func testOrganicSoundwaveSamplerProducesBoundedNonRepeatingTrajectories() {
        struct SeededRNG: RandomNumberGenerator {
            var state: UInt64
            mutating func next() -> UInt64 {
                state = state &* 6364136223846793005 &+ 1442695040888963407
                return state
            }
        }

        var sampler = OrganicSoundwaveSampler()
        var rng = SeededRNG(state: 0x5EED_C0DE_1234_5678)
        var prevLevels = sampler.levels
        var signatures: [Int] = []
        var intervals: Set<Int> = []

        for _ in 0..<24 {
            let step = sampler.nextStep(energetic: true, using: &rng)
            XCTAssertEqual(step.levels.count, OrganicSoundwaveSampler.barCount)
            for value in step.levels {
                XCTAssertGreaterThanOrEqual(value, OrganicSoundwaveSampler.minLevel)
                XCTAssertLessThanOrEqual(value, OrganicSoundwaveSampler.maxLevel)
            }
            let maxDelta = zip(prevLevels, step.levels).map { abs($0 - $1) }.max() ?? 0
            XCTAssertGreaterThan(maxDelta, 0.05, "每一拍必须产生可见位移，禁止卡死静止")
            let sig = OrganicSoundwaveSampler.quantizedSignature(step.levels)
            if let lastSig = signatures.last {
                XCTAssertNotEqual(sig, lastSig, "相邻拍不得重复完全相同的音浪轮廓")
            }
            signatures.append(sig)
            intervals.insert(step.intervalMs)
            prevLevels = step.levels
        }

        XCTAssertGreaterThanOrEqual(Set(signatures).count, 16, "24 拍内应具备高多样性的非重复音浪轨迹")
        XCTAssertGreaterThanOrEqual(intervals.count, 8, "节拍间隔应随机抖动而非机械等间隔")
    }

    @MainActor
    func testOrganicSoundwaveUsesCoreAnimationAndStopsOnDetach() throws {
        // 1) 源码守卫：严禁回退为 SwiftUI LinearGradient + withAnimation(.spring(...)) 驱动（会引爆 FluidSpringAnimation / ResolvedGradientVector）。
        let pillURL = Self.sourcesRoot().appendingPathComponent("Views/CollapsedPillView.swift")
        let source = try String(contentsOf: pillURL, encoding: .utf8)
        let marker = "struct OrganicSoundwaveView: View {"
        let start = try XCTUnwrap(source.range(of: marker), "未找到 OrganicSoundwaveView 定义")
        let tail = String(source[start.lowerBound...])
        XCTAssertTrue(tail.contains("OrganicSoundwaveRepresentable"), "OrganicSoundwaveView 必须桥接纯 CoreAnimation 视图")
        XCTAssertTrue(tail.contains("CASpringAnimation"), "音浪动画必须使用 CASpringAnimation 在渲染服务插值")
        XCTAssertFalse(tail.contains("LinearGradient("), "OrganicSoundwaveView 不得逐帧插值 SwiftUI LinearGradient")
        XCTAssertFalse(tail.contains("withAnimation(.spring("), "OrganicSoundwaveView 不得用 SwiftUI spring 驱动逐帧动画")
        XCTAssertFalse(tail.contains("TimelineView("), "OrganicSoundwaveView 不得包含 TimelineView")

        // 2) 运行态生命周期守卫：挂窗启动、隐藏/离窗立即取消调度器
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 80, height: 40),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        let soundwave = OrganicSoundwaveNSView(
            frame: NSRect(x: 0, y: 0, width: OrganicSoundwaveView.totalWidth, height: OrganicSoundwaveView.maxBarHeight)
        )
        window.contentView?.addSubview(soundwave)
        defer { soundwave.removeFromSuperview() }

        soundwave.apply(color: PulsePalette.emerald, shouldAnimate: true, energetic: false)
        XCTAssertTrue(soundwave.isSchedulerActive, "可见运行态应激活音浪 CoreAnimation 调度")
        XCTAssertEqual(soundwave.layer?.sublayers?.count, OrganicSoundwaveSampler.barCount)

        soundwave.apply(color: PulsePalette.emerald, shouldAnimate: false, energetic: false)
        XCTAssertFalse(soundwave.isSchedulerActive, "关闭动画后应立即取消调度")

        soundwave.apply(color: PulsePalette.emerald, shouldAnimate: true, energetic: true)
        XCTAssertTrue(soundwave.isSchedulerActive)
        soundwave.viewWillMove(toWindow: nil)
        XCTAssertFalse(soundwave.isSchedulerActive, "脱离窗口时必须立即取消调度防泄漏")
    }
}
