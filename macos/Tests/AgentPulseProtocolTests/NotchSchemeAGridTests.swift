import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class NotchSchemeAGridTests: XCTestCase {

    private typealias EmptyTilesRow = SchemeATelemetryTilesRow<EmptyView, EmptyView, EmptyView>

    // MARK: - 1. 12 列 3:3.5:5.5 权重与优雅降级

    func testColumnWeightsAllocateExact345AndGracefulDegradation() {
        let allThree = EmptyTilesRow.columnWeights(hasPlan: true, hasSteps: true, hasFiles: true)
        XCTAssertEqual(allThree, [3, 3.5, 5.5])
        XCTAssertEqual(allThree.reduce(0, +), 12)

        let twoTileCombos: [(Bool, Bool, Bool)] = [
            (false, true, true),
            (true, false, true),
            (true, true, false),
        ]
        for (hasPlan, hasSteps, hasFiles) in twoTileCombos {
            let weights = EmptyTilesRow.columnWeights(
                hasPlan: hasPlan,
                hasSteps: hasSteps,
                hasFiles: hasFiles
            )
            XCTAssertEqual(weights, [5, 7])
            XCTAssertEqual(weights.reduce(0, +), 12)
        }

        let oneTileCombos: [(Bool, Bool, Bool)] = [
            (true, false, false),
            (false, true, false),
            (false, false, true),
        ]
        for (hasPlan, hasSteps, hasFiles) in oneTileCombos {
            let weights = EmptyTilesRow.columnWeights(
                hasPlan: hasPlan,
                hasSteps: hasSteps,
                hasFiles: hasFiles
            )
            XCTAssertEqual(weights, [12])
            XCTAssertEqual(weights.reduce(0, +), 12)
        }

        XCTAssertEqual(
            EmptyTilesRow.columnWeights(hasPlan: false, hasSteps: false, hasFiles: false),
            []
        )
    }

    // MARK: - 2. 上下文占用环格式化与百分比计算

    func testContextRingFormattingAndThresholdCalculations() {
        XCTAssertEqual(
            SchemeAContextRingView.formattedTokenRatio(usedTokens: 387_000, windowTokens: 512_000),
            "387/512K"
        )
        XCTAssertEqual(
            SchemeAContextRingView.formattedTokenRatio(usedTokens: 128_000, windowTokens: 1_000_000),
            "128K/1M"
        )
        XCTAssertEqual(
            SchemeAContextRingView.resolvedPercentage(usedTokens: 387_000, windowTokens: 512_000, ratio: nil),
            76
        )
        XCTAssertEqual(
            SchemeAContextRingView.resolvedPercentage(usedTokens: 387_000, windowTokens: 512_000, ratio: 0.91),
            91
        )
        XCTAssertEqual(
            SchemeAContextRingView.resolvedPercentage(usedTokens: 0, windowTokens: 0, ratio: nil),
            0
        )
    }

    // MARK: - 3. 千分位增删行数与统一时钟格式

    func testGroupedLineDeltaFormattingAndUnifiedClockDuration() {
        XCTAssertEqual(EmptyTilesRow.formatGroupedLineDelta(1308, prefix: "+"), "+1,308")
        XCTAssertNil(EmptyTilesRow.formatGroupedLineDelta(0, prefix: "+"))
        XCTAssertEqual(EmptyTilesRow.formatGroupedLineDelta(162, prefix: "-"), "-162")

        XCTAssertEqual(clockDurationText(1), "0:01")
        XCTAssertEqual(clockDurationText(43), "0:43")
        XCTAssertEqual(clockDurationText(215), "3:35")
        XCTAssertEqual(clockDurationText(3792), "1:03:12")

        XCTAssertEqual(
            WaveConclusionSection.cleanReplySummary("原因查清楚了。回答你的问题：沙箱里压根没有用你的身份登录。## 这次和上次是两回事 | | 上次 | 这次 | |---|---|"),
            "原因查清楚了。回答你的问题：沙箱里压根没有用你的身份登录。"
        )
    }

    // MARK: - 4. macOS 26 禁用修饰符零容忍门禁

    func testSchemeANewViewSourcesContainZeroMacOS26ForbiddenModifiers() throws {
        let sourceURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AgentPulseProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
            .appendingPathComponent("Sources/AgentPulseNotch/Views/NotchSchemeAClusterView.swift")

        let rawSource = try String(contentsOf: sourceURL, encoding: .utf8)
        let strippedCode = rawSource
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { line -> String in
                guard let commentRange = line.range(of: "//") else {
                    return String(line)
                }
                return String(line[..<commentRange.lowerBound])
            }
            .joined(separator: "\n")

        let forbiddenTokens = [
            ".blur(",
            ".compositingGroup(",
            "matchedGeometryEffect",
            ".transition(.move(edge: .top))",
            ".popover(",
            "Menu(",
        ]
        for token in forbiddenTokens {
            XCTAssertFalse(
                strippedCode.contains(token),
                "NotchSchemeAClusterView.swift 不得包含 macOS 26 禁用修饰符: \(token)"
            )
        }
    }

    // MARK: - 5. 528pt 宽度离屏渲染验证（折叠态 + 文件抽屉展开态 + 上下文环）

    @MainActor
    func testSchemeAClusterAndExpandedDrawerOffscreenRenderAt580pt() {
        let width: CGFloat = 528
        let planSummary = SchemeAPlanTileSummary(
            doneCount: 4,
            totalCount: 5,
            statusText: "运行中",
            statusTint: PulsePalette.emerald
        )
        let stepsSummary = SchemeAStepsTileSummary(
            stepCount: 14,
            isWaveRunning: false,
            liveStepStartedAtMs: nil,
            waveStartedAtMs: 1_759_260_000_000,
            isDrawerVisible: true,
            settledStatusText: "已完成"
        )
        let filesSummary = SchemeAFilesTileSummary(
            fileCount: 7,
            addedLines: 1308,
            removedLines: 162,
            hasRiskIndicator: true
        )

        let collapsedRow = SchemeATelemetryTilesRow(
            plan: planSummary,
            steps: stepsSummary,
            files: filesSummary,
            activePanel: .constant(nil),
            onTogglePanel: { _ in },
            planDrawer: { Text("Plan inspector") },
            stepsDrawer: { Text("Steps inspector") },
            filesDrawer: { Text("Files inspector") }
        )
        .frame(width: width)
        .environment(\.colorScheme, .dark)

        let collapsedHost = NSHostingView(rootView: collapsedRow)
        collapsedHost.frame = NSRect(x: 0, y: 0, width: width, height: 120)
        collapsedHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(collapsedHost.frame.width, width)
        XCTAssertGreaterThan(collapsedHost.fittingSize.height, 0)

        let expandedFilesRow = SchemeATelemetryTilesRow(
            plan: planSummary,
            steps: stepsSummary,
            files: filesSummary,
            activePanel: .constant(.files),
            onTogglePanel: { _ in },
            planDrawer: { Text("Plan inspector") },
            stepsDrawer: { Text("Steps inspector") },
            filesDrawer: {
                VStack(alignment: .leading, spacing: 4) {
                    Text("ExpandedDrawerView.swift")
                    Text("NotchSchemeAClusterView.swift")
                }
            }
        )
        .frame(width: width)
        .environment(\.colorScheme, .dark)

        let expandedHost = NSHostingView(rootView: expandedFilesRow)
        expandedHost.frame = NSRect(x: 0, y: 0, width: width, height: 220)
        expandedHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(expandedHost.frame.width, width)
        XCTAssertGreaterThan(expandedHost.fittingSize.height, 0)

        let contextRing = SchemeAContextRingView(
            usedTokens: 387_000,
            windowTokens: 512_000,
            ratio: nil
        )
        XCTAssertFalse(contextRing.showsTokenRatio, "默认上下文环应仅显示百分比，不显示 token 比例")

        let ringHost = NSHostingView(
            rootView: contextRing
                .frame(width: width, alignment: .trailing)
                .environment(\.colorScheme, .dark)
        )
        ringHost.frame = NSRect(x: 0, y: 0, width: width, height: 40)
        ringHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(ringHost.frame.width, width)
        XCTAssertGreaterThan(ringHost.fittingSize.height, 0)

        let contextRingWithTokens = SchemeAContextRingView(
            usedTokens: 387_000,
            windowTokens: 512_000,
            ratio: nil,
            showsTokenRatio: true
        )
        XCTAssertTrue(contextRingWithTokens.showsTokenRatio)

        let ringWithTokensHost = NSHostingView(
            rootView: contextRingWithTokens
                .frame(width: width, alignment: .trailing)
                .environment(\.colorScheme, .dark)
        )
        ringWithTokensHost.frame = NSRect(x: 0, y: 0, width: width, height: 40)
        ringWithTokensHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(ringWithTokensHost.frame.width, width)
        XCTAssertGreaterThan(ringWithTokensHost.fittingSize.width, 0)
        XCTAssertGreaterThan(ringWithTokensHost.fittingSize.height, 0)

        // 默认百分比态应比显示 token 比例态更紧凑
        let compactRingHost = NSHostingView(rootView: contextRing.environment(\.colorScheme, .dark))
        let expandedRingHost = NSHostingView(rootView: contextRingWithTokens.environment(\.colorScheme, .dark))
        compactRingHost.layoutSubtreeIfNeeded()
        expandedRingHost.layoutSubtreeIfNeeded()
        XCTAssertLessThan(
            compactRingHost.fittingSize.width,
            expandedRingHost.fittingSize.width,
            "隐藏 token 比例时上下文环宽度应更紧凑"
        )
    }

    @MainActor
    func testCompactSingleRowHeightAndFilesDrawerFullWaveDiffAction() {
        let width: CGFloat = 548
        let planSummary = SchemeAPlanTileSummary(
            doneCount: 3,
            totalCount: 5,
            statusText: "运行中",
            statusTint: PulsePalette.amber,
            hasWarningHighlight: true
        )
        let stepsSummary = SchemeAStepsTileSummary(
            stepCount: 14,
            isWaveRunning: true,
            liveStepStartedAtMs: 1_759_260_000_000,
            waveStartedAtMs: 1_759_260_000_000,
            isDrawerVisible: true,
            settledStatusText: "已完成"
        )
        let filesSummary = SchemeAFilesTileSummary(
            fileCount: 7,
            addedLines: 1248,
            removedLines: 386,
            hasRiskIndicator: true
        )

        let collapsedRow = SchemeATelemetryTilesRow(
            plan: planSummary,
            steps: stepsSummary,
            files: filesSummary,
            activePanel: .constant(nil),
            onTogglePanel: { _ in },
            planDrawer: { Text("Plan inspector") },
            stepsDrawer: { Text("Steps inspector") },
            filesDrawer: { Text("Files inspector") }
        )
        .frame(width: width)
        .environment(\.colorScheme, .dark)

        let collapsedHost = NSHostingView(rootView: collapsedRow)
        collapsedHost.frame = NSRect(x: 0, y: 0, width: width, height: 80)
        collapsedHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(collapsedHost.fittingSize.height, 0)
        XCTAssertLessThanOrEqual(
            collapsedHost.fittingSize.height,
            48,
            "折叠态单行分段遥测条高度应保持紧凑（<= 48pt）"
        )

        var diffActionOpened = false
        let expandedWithDiff = SchemeATelemetryTilesRow(
            plan: planSummary,
            steps: stepsSummary,
            files: filesSummary,
            activePanel: .constant(.files),
            onTogglePanel: { _ in },
            onOpenFullWaveDiff: { diffActionOpened = true },
            planDrawer: { Text("Plan inspector") },
            stepsDrawer: { Text("Steps inspector") },
            filesDrawer: {
                VStack(alignment: .leading, spacing: 4) {
                    Text("NotchSchemeAClusterView.swift")
                    Text("WaveSubsections.swift")
                }
            }
        )
        .frame(width: width)
        .environment(\.colorScheme, .dark)

        let expandedHost = NSHostingView(rootView: expandedWithDiff)
        expandedHost.frame = NSRect(x: 0, y: 0, width: width, height: 220)
        expandedHost.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(expandedHost.fittingSize.height, collapsedHost.fittingSize.height)
        XCTAssertFalse(diffActionOpened)
    }

    @MainActor
    func testFullSchemeAExpandedDrawerOffscreenRenderAndOptionalSnapshot() throws {
        let suiteName = "com.agentpulse.tests.schemeA.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let store = PulseStore(userDefaults: defaults)
        store.isExpanded = true
        store.visualExpanded = true
        store.isConnected = true

        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let startedAtMs = nowMs - 215_000
        let stepStartedAtMs = nowMs - 1_000

        let waveJSON = """
        {
          "id": "wave-glance-scheme-a",
          "mode": "parallel_wave",
          "isOrchestrated": true,
          "orchestratorAgentType": "antigravity",
          "title": "",
          "userPrompt": "导出画册风展示图并做视觉 QA",
          "isRunning": true,
          "startedAt": \(startedAtMs),
          "currentStepStartedAt": \(stepStartedAtMs),
          "agentTypes": ["antigravity"],
          "primarySessionId": "sess-glance-main",
          "health": "healthy",
          "evidenceLevel": "static_only",
          "liveProgressNote": "等待 4 张画册风展示图的视觉 QA 审查报告，修完所有细节瑕疵后立刻更新 README.md",
          "steeringCapabilities": {
            "canSoftInject": true,
            "canHardBrake": true
          },
          "liveTelemetry": {
            "inputTokens": 387000,
            "outputTokens": 12400,
            "totalTokens": 399400,
            "llmCalls": 9,
            "latestContextTokens": 387000,
            "contextWindowTokens": 512000,
            "contextFillRatio": 0.7558
          },
          "planSteps": [
            {"title": "导出 4 张 2x 画册风展示图", "status": "done"},
            {"title": "核对 README 中英排版锚点", "status": "done"},
            {"title": "派发只读视觉 QA 子任务审查细节", "status": "done"},
            {"title": "预备 README.md 图片引用参数", "status": "done"},
            {"title": "校验静态资源路径与 Git 忽略规则", "status": "done"}
          ],
          "timeline": [
            {"id": "s1", "ts": \(startedAtMs + 10_000), "kind": "read", "label": "读取仓库视觉规范与 README 结构", "status": "done"},
            {"id": "s2", "ts": \(startedAtMs + 45_000), "kind": "command", "label": "批量渲染 4 张画册风预览卡片", "status": "done"},
            {"id": "s3", "ts": \(startedAtMs + 110_000), "kind": "edit", "label": "写入 docs/gallery 索引与 README 草稿", "status": "done"},
            {"id": "s4", "ts": \(startedAtMs + 160_000), "kind": "subagent", "label": "启动 research 子任务执行视觉 QA 审查", "status": "done"},
            {"id": "s5", "ts": \(stepStartedAtMs), "kind": "thinking", "label": "等待视觉 QA 报告并规划最终修订", "status": "running"}
          ],
          "codeChanges": [
            {"path": "README.md", "addedLines": 842, "removedLines": 0},
            {"path": "docs/showcase-gallery.md", "addedLines": 466, "removedLines": 0}
          ],
          "workers": [
            {
              "sessionId": "sess-glance-main",
              "agentType": "antigravity",
              "role": "orchestrator",
              "roleTitle": "主控",
              "liveState": "thinking",
              "isRunning": true,
              "health": "healthy",
              "evidenceLevel": "static_only"
            },
            {
              "sessionId": "sess-glance-research",
              "agentType": "antigravity",
              "role": "worker",
              "roleTitle": "research",
              "liveState": "thinking",
              "isRunning": true,
              "health": "healthy",
              "evidenceLevel": "static_only"
            }
          ],
          "topology": {
            "summary": {
              "totalNodes": 2,
              "maxDepth": 1,
              "runningCount": 2,
              "completedCount": 0,
              "alertCount": 0,
              "bottleneckNodeId": null,
              "criticalPathIds": ["node-root", "node-research"]
            },
            "nodes": [
              {
                "id": "node-root",
                "sessionId": "sess-glance-main",
                "parentId": null,
                "depth": 0,
                "label": "main",
                "role": "orchestrator",
                "status": "running",
                "attribution": {
                  "elapsedMs": 215000,
                  "durationShare": 1.0,
                  "isCriticalPath": true
                }
              },
              {
                "id": "node-research",
                "sessionId": "sess-glance-research",
                "parentId": "node-root",
                "depth": 1,
                "label": "research",
                "role": "worker",
                "status": "running",
                "currentAction": "视觉 QA 审查 · 4 张展示图",
                "attribution": {
                  "elapsedMs": 43000,
                  "durationShare": 0.34,
                  "isCriticalPath": true
                }
              }
            ]
          }
        }
        """

        let decoder = JSONDecoder()
        let wave = try decoder.decode(WorkWave.self, from: Data(waveJSON.utf8))
        let wsGlance = WorkspaceSummary(
            id: "ws-glance",
            projectName: "glance",
            cwd: "/Users/qianyuchen/work/glance",
            agentTypes: ["antigravity"],
            primarySessionId: "sess-glance-main",
            isBusy: true,
            waves: [wave]
        )
        let wsAgentBuild = WorkspaceSummary(
            id: "ws-agentbuild",
            projectName: "agentBuild",
            cwd: "/Users/qianyuchen/work/agentBuild",
            agentTypes: ["claude-code"],
            primarySessionId: "sess-ab",
            isBusy: true,
            waves: [wave]
        )
        let wsTra = WorkspaceSummary(
            id: "ws-tra",
            projectName: "TRA-2125",
            cwd: "/Users/qianyuchen/work/TRA-2125",
            agentTypes: ["codex"],
            primarySessionId: "sess-tra",
            isBusy: false,
            waves: []
        )

        store.applySnapshot(sessions: [], workspaces: [wsGlance, wsAgentBuild, wsTra])
        store.toggleWorkspacePin("ws-glance")
        store.toggleWorkspacePin("ws-tra")
        store.toastMessage = nil
        store.selectWorkspace("ws-glance")

        let metrics = NotchMetrics(
            screenFrame: CGRect(x: 0, y: 0, width: 1512, height: 982),
            hasNotch: true,
            notchWidth: 180,
            notchHeight: 32,
            collapsedSize: CGSize(width: 252, height: 32),
            expandedSize: NotchGeometry.expandedSize
        )

        let notchShape = NotchShape(
            topEarWidth: NotchShape.expandedEarWidth,
            bottomRadius: NotchShape.expandedCornerRadius
        )
        let drawerWidth = NotchGeometry.expandedSize.width
        let drawerHeight: CGFloat = 390

        let stage = ZStack(alignment: .top) {
            Color(agentPulseHex: 0x0E131D)
            ZStack(alignment: .top) {
                notchShape.fill(PulsePalette.island)
                ExpandedDrawerView(store: store, metrics: metrics, onCollapse: {})
                    .frame(width: drawerWidth, height: drawerHeight, alignment: .top)
                    .clipShape(notchShape)
                notchShape.stroke(Color.white.opacity(0.06), lineWidth: 1)
            }
            .frame(width: drawerWidth, height: drawerHeight, alignment: .top)
            .padding(.horizontal, 24)
            .padding(.bottom, 24)
        }
        .frame(width: drawerWidth + 48, height: drawerHeight + 24, alignment: .top)
        .environment(store)
        .environment(\.colorScheme, .dark)

        let host = NSHostingView(rootView: stage)
        let size = NSSize(width: drawerWidth + 48, height: drawerHeight + 24)
        host.frame = NSRect(origin: .zero, size: size)
        host.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(host.fittingSize.height, 0)

        if let outPath = ProcessInfo.processInfo.environment["VIGIL_SCHEME_A_SNAPSHOT_PATH"],
           !outPath.isEmpty {
            let rep = try XCTUnwrap(
                NSBitmapImageRep(
                    bitmapDataPlanes: nil,
                    pixelsWide: Int(size.width * 2),
                    pixelsHigh: Int(size.height * 2),
                    bitsPerSample: 8,
                    samplesPerPixel: 4,
                    hasAlpha: true,
                    isPlanar: false,
                    colorSpaceName: .deviceRGB,
                    bytesPerRow: 0,
                    bitsPerPixel: 0
                )
            )
            rep.size = size
            host.cacheDisplay(in: host.bounds, to: rep)
            let png = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: outPath), options: .atomic)
        }
    }

    // MARK: - 6. 展开聚焦期 tab 稳定性防抖（Bug #2）

    private func makeTestWave(
        id: String,
        primarySessionId: String,
        externalTaskIdentifier: String? = nil,
        externalTaskIssueId: String? = nil
    ) throws -> WorkWave {
        let externalTaskJSON: String
        if let externalTaskIssueId {
            let identifierField: String
            if let externalTaskIdentifier {
                identifierField = "\"identifier\": \"\(externalTaskIdentifier)\","
            } else {
                identifierField = ""
            }
            externalTaskJSON = """
            "externalTask": {
              \(identifierField)
              "issueId": "\(externalTaskIssueId)"
            },
            """
        } else {
            externalTaskJSON = ""
        }
        let json = """
        {
          "id": "\(id)",
          "mode": "single_turn",
          "isOrchestrated": false,
          "title": "",
          "userPrompt": "test",
          "isRunning": true,
          "startedAt": 1759260000000,
          "agentTypes": ["antigravity"],
          "primarySessionId": "\(primarySessionId)",
          "health": "healthy",
          "evidenceLevel": "static_only",
          \(externalTaskJSON)
          "workers": []
        }
        """
        return try JSONDecoder().decode(WorkWave.self, from: Data(json.utf8))
    }

    func testStableWaveCardSlotIdsRemainConstantAcrossSingleCardTransitions() throws {
        let transitioningIds = [
            "wave:single:s1:latest",
            "wave:single:s1:turn-1",
            "wave:orchestrated:s1:turn-1",
            "wave:single:s1:turn-2",
            "wave:parallel:s1+s2",
        ]
        let slotIds = try transitioningIds.map { waveId in
            let wave = try makeTestWave(id: waveId, primarySessionId: "s1")
            return ExpandedDrawerView.stableWaveCardSlotIds(
                for: [wave],
                workspaceId: "ws-1",
                externalTaskId: nil
            )
        }
        for ids in slotIds {
            XCTAssertEqual(ids, ["ws-1::all::primary"])
        }

        let scopedWave = try makeTestWave(id: "wave:single:s1:turn-3", primarySessionId: "s1")
        XCTAssertEqual(
            ExpandedDrawerView.stableWaveCardSlotIds(
                for: [scopedWave],
                workspaceId: "ws-1",
                externalTaskId: "issue-42"
            ),
            ["ws-1::issue-42::primary"]
        )
    }

    func testStableWaveCardSlotIdsForMultiWavesUseStableUniqueKeys() throws {
        let waveA1 = try makeTestWave(
            id: "wave:single:s1:latest",
            primarySessionId: "sess-a",
            externalTaskIdentifier: "TRA-101",
            externalTaskIssueId: "issue-101"
        )
        let waveA2 = try makeTestWave(
            id: "wave:single:s1:turn-2",
            primarySessionId: "sess-a",
            externalTaskIdentifier: "TRA-101",
            externalTaskIssueId: "issue-101"
        )
        let waveB = try makeTestWave(
            id: "wave:single:s2:latest",
            primarySessionId: "sess-b",
            externalTaskIdentifier: nil,
            externalTaskIssueId: "issue-202"
        )
        let waveC1 = try makeTestWave(id: "wave:single:s3:turn-1", primarySessionId: "sess-shared")
        let waveC2 = try makeTestWave(id: "wave:single:s3:turn-2", primarySessionId: "sess-shared")
        let waveEmpty = try makeTestWave(id: "wave:single:s4:turn-1", primarySessionId: "   ")

        let firstPass = ExpandedDrawerView.stableWaveCardSlotIds(
            for: [waveA1, waveB, waveC1, waveC2, waveEmpty],
            workspaceId: "ws-multi",
            externalTaskId: nil
        )
        XCTAssertEqual(firstPass, [
            "ws-multi::all::tra-101",
            "ws-multi::all::issue-202",
            "ws-multi::all::sess-shared",
            "ws-multi::all::sess-shared#1",
            "ws-multi::all::slot-4",
        ])
        XCTAssertEqual(Set(firstPass).count, firstPass.count, "多波次槽位 ID 必须严格唯一")

        let waveC1Updated = try makeTestWave(id: "wave:orchestrated:s3:turn-9", primarySessionId: "sess-shared")
        let waveC2Updated = try makeTestWave(id: "wave:parallel:s3+s5", primarySessionId: "sess-shared")
        let secondPass = ExpandedDrawerView.stableWaveCardSlotIds(
            for: [waveA2, waveB, waveC1Updated, waveC2Updated, waveEmpty],
            workspaceId: "ws-multi",
            externalTaskId: nil
        )
        XCTAssertEqual(secondPass, firstPass, "wave.id 变更时多波次槽位 ID 应保持不变")
    }

    func testShouldResetDisclosuresOnWaveChangeOnlyWhenCollapsed() {
        XCTAssertFalse(
            WaveCard.shouldResetDisclosuresOnWaveChange(isExpanded: true, visualExpanded: true)
        )
        XCTAssertFalse(
            WaveCard.shouldResetDisclosuresOnWaveChange(isExpanded: true, visualExpanded: false)
        )
        XCTAssertFalse(
            WaveCard.shouldResetDisclosuresOnWaveChange(isExpanded: false, visualExpanded: true)
        )
        XCTAssertTrue(
            WaveCard.shouldResetDisclosuresOnWaveChange(isExpanded: false, visualExpanded: false)
        )
    }

    func testExpandedDrawerUsesStableSlotIdsAndClearsSchemeAPanelOnCollapse() throws {
        let drawerURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AgentPulseProtocolTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
            .appendingPathComponent("Sources/AgentPulseNotch/Views/ExpandedDrawerView.swift")
        let rawSource = try String(contentsOf: drawerURL, encoding: .utf8)

        XCTAssertFalse(
            rawSource.contains("ForEach(Array(primaryWaves.enumerated()), id: \\.element.id)"),
            "ExpandedDrawerView 不得再使用易变的 wave.id 作为 primaryWaves 的 ForEach 身份"
        )
        XCTAssertTrue(rawSource.contains("ForEach(keyedPrimaryWaves, id: \\.slotId)"))
        XCTAssertTrue(rawSource.contains("schemeAPanelSlotStore.resetAll()"))
        XCTAssertTrue(rawSource.contains("externalActiveSchemeAPanel: schemeAPanelBinding(for: item.slotId)"))
        XCTAssertTrue(rawSource.contains("externalActiveSchemeAPanel: schemeAPanelBinding(for: \"\\(workspace.id)::parent\")"))
        XCTAssertFalse(
            rawSource.contains("isAtMaxHeightCap: store.desiredExpandedHeight"),
            "ExpandedDrawerView.body 不得直接读取 store.desiredExpandedHeight，应下沉到 DrawerBottomFadeOverlay 叶子视图"
        )
    }

    @MainActor
    func testSchemeAPanelSlotStoreStabilityAndIsolationAndReset() {
        let slotStore = SchemeAPanelSlotStore()
        let primarySlot = slotStore.slotState(for: "ws-1::all::primary")
        let siblingSlot = slotStore.slotState(for: "ws-1::all::sibling")

        // 模拟展开态内 wave.id 抖动后重新获取相同槽位：必须返回同一对象实例且保留用户已点开的面板
        primarySlot.activePanel = .plan
        let samePrimarySlot = slotStore.slotState(for: "ws-1::all::primary")
        XCTAssertTrue(primarySlot === samePrimarySlot)
        XCTAssertEqual(samePrimarySlot.activePanel, .plan)
        XCTAssertNil(siblingSlot.activePanel)

        // 兄弟槽位独立变更不得影响主槽位
        siblingSlot.activePanel = .files
        XCTAssertEqual(primarySlot.activePanel, .plan)
        XCTAssertEqual(siblingSlot.activePanel, .files)
        XCTAssertEqual(slotStore.cachedSlotCount, 2)

        // 收起 / 切换工作区 / 切换子单时清空所有槽位，同时让仍持有引用的视图立刻观察到 nil
        slotStore.resetAll()
        XCTAssertNil(primarySlot.activePanel)
        XCTAssertNil(siblingSlot.activePanel)
        XCTAssertEqual(slotStore.cachedSlotCount, 0)
    }
}
