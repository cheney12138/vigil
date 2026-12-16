import SwiftUI
import Foundation
import AppKit

// ============================================================================
// WaveTopologyDrilldownView — 方案 C 岛内原地因果拓扑切面
//
// 设计原则：
// 1. 0 额外弹窗：完全渲染在 WaveCard 原卡片容器内部，由 `‹ 返回` 或 `Esc` 秒回主卡；
// 2. 双视图原地分段切换：
//    - `.tree` 紧凑树：每节点 1 行定高（~28–30pt）+ 连续竖干/圆角拐角 + 行尾 36pt 微占比条，
//      手风琴互斥（同一时间最多展开 1 个节点详情），内部滚动最大高度 ~268pt；
//    - `.dag` DAG 脉络：按 depth 分层横向贝塞尔连线 + 底部固定 1 张精简 Inspector 卡（高度不跳动）；
// 3. macOS 26 避坑：严禁 `.blur(` / `.compositingGroup()` / `.transition(.move(edge: .top))` /
//    `matchedGeometryEffect` / 系统 `Menu` / `.popover`；所有交互按钮均带 `.buttonStyle(.plain)` +
//    `.focusable(false)` + `.focusEffectDisabled()`。
// ============================================================================

enum TopologyDrilldownMode: String, Equatable, Sendable {
    case tree
    case dag
}

/// 紧凑树渲染项：普通节点或同父健康已完成叶子的折叠组。
enum TopologyTreeDisplayItem: Equatable, Identifiable, Sendable {
    case node(AgentTopologyNode, TopologyTreeLineSpec)
    case foldedCompletedGroup(
        id: String,
        parentId: String?,
        depth: Int,
        nodes: [AgentTopologyNode],
        lineSpec: TopologyTreeLineSpec
    )

    var id: String {
        switch self {
        case let .node(node, _):
            return node.id
        case let .foldedCompletedGroup(id, _, _, _, _):
            return id
        }
    }
}

/// 紧凑树每个节点行左侧分支线的纯几何描述。
struct TopologyTreeLineSpec: Equatable, Sendable {
    let nodeId: String
    let depth: Int
    let isLastSibling: Bool
    let continuingAncestorDepths: Set<Int>
    let isCriticalEdge: Bool

    /// 为拓扑节点列表计算父子连续竖干、祖先延续竖线与末节点收尾状态。
    static func computeTreeLineSpecs(for nodes: [AgentTopologyNode]) -> [TopologyTreeLineSpec] {
        guard !nodes.isEmpty else { return [] }

        var childrenByParent: [String: [String]] = [:]
        var nodeById: [String: AgentTopologyNode] = [:]
        for node in nodes {
            nodeById[node.id] = node
            let key = node.depth <= 0 ? "__top__" : (node.parentId ?? "__root__")
            childrenByParent[key, default: []].append(node.id)
        }

        return nodes.map { node in
            let normalizedDepth = max(0, node.depth)
            let siblingKey = normalizedDepth == 0 ? "__top__" : (node.parentId ?? "__root__")
            let siblings = childrenByParent[siblingKey] ?? []
            let isLastSibling = siblings.last == node.id

            var continuing: Set<Int> = []
            var visited: Set<String> = [node.id]
            var currentParentId = node.parentId
            while let parentId = currentParentId,
                  !visited.contains(parentId),
                  let parentNode = nodeById[parentId],
                  parentNode.depth > 0 {
                visited.insert(parentId)
                let parentSiblingKey = parentNode.parentId ?? "__root__"
                let parentSiblings = childrenByParent[parentSiblingKey] ?? []
                if parentSiblings.last != parentNode.id {
                    continuing.insert(parentNode.depth)
                }
                currentParentId = parentNode.parentId
            }

            return TopologyTreeLineSpec(
                nodeId: node.id,
                depth: normalizedDepth,
                isLastSibling: isLastSibling,
                continuingAncestorDepths: continuing,
                isCriticalEdge: normalizedDepth > 0 && node.attribution.isCriticalPath
            )
        }
    }
}

/// DAG 视图中单个节点的定位矩形（支持多个健康已完成叶子合并成的聚合卡）。
struct TopologyDagNodeFrame: Equatable, Sendable, Identifiable {
    let id: String
    let node: AgentTopologyNode
    let frame: CGRect
    let aggregatedHealthyNodes: [AgentTopologyNode]

    var isAggregatedGroup: Bool { !aggregatedHealthyNodes.isEmpty }

    init(
        id: String,
        node: AgentTopologyNode,
        frame: CGRect,
        aggregatedHealthyNodes: [AgentTopologyNode] = []
    ) {
        self.id = id
        self.node = node
        self.frame = frame
        self.aggregatedHealthyNodes = aggregatedHealthyNodes
    }
}

/// DAG 视图中父子节点间的三次贝塞尔连线描述。
struct TopologyDagEdge: Equatable, Sendable, Identifiable {
    var id: String { "\(fromNodeId)->\(toNodeId)" }
    let fromNodeId: String
    let toNodeId: String
    let startPoint: CGPoint
    let endPoint: CGPoint
    let controlPoint1: CGPoint
    let controlPoint2: CGPoint
    let isCriticalPath: Bool
    let childStatus: AgentTopologyNodeStatus
}

/// 横向 DAG 布局结果（节点坐标、贝塞尔控制点与画布尺寸）。
struct TopologyDagLayout: Equatable, Sendable {
    static let healthyLeafCollapseThreshold: Int = 5
    static let dagMaxScrollHeight: CGFloat = 268

    let nodes: [TopologyDagNodeFrame]
    let edges: [TopologyDagEdge]
    let contentSize: CGSize

    /// 按 depth 分层横向排列并计算节点矩形与三次贝塞尔控制点，同父健康已完成叶子超过阈值时自动聚合，保证任意层数节点互不重叠。
    static func computeDagLayout(
        for topology: AgentTopologyTree,
        availableWidth: CGFloat,
        healthyLeafCollapseThreshold: Int = TopologyDagLayout.healthyLeafCollapseThreshold,
        markedFalsePositiveIds: Set<String> = [],
        traceFeedbackLookup: ((String) -> String?)? = nil
    ) -> TopologyDagLayout {
        guard !topology.nodes.isEmpty else {
            return TopologyDagLayout(nodes: [], edges: [], contentSize: .zero)
        }

        let nodeById = Dictionary(topology.nodes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let parentNodeIds = Set(
            topology.nodes.compactMap { node -> String? in
                guard let parentId = node.parentId,
                      parentId != node.id,
                      nodeById[parentId] != nil else {
                    return nil
                }
                return parentId
            }
        )

        var healthyIndicesByParent: [String: [Int]] = [:]
        var healthyIndexSet: Set<Int> = []
        for (index, node) in topology.nodes.enumerated() {
            if TopologyNodeVisuals.isHealthyCompletedLeaf(
                node,
                parentNodeIds: parentNodeIds,
                markedFalsePositiveIds: markedFalsePositiveIds,
                traceFeedbackLookup: traceFeedbackLookup
            ) {
                let parentKey = node.parentId ?? "__root__"
                healthyIndicesByParent[parentKey, default: []].append(index)
                healthyIndexSet.insert(index)
            }
        }

        var collapsibleGroupsByFirstIndex: [Int: (parentKey: String, nodes: [AgentTopologyNode])] = [:]
        var skippedIndices: Set<Int> = []
        for (parentKey, indices) in healthyIndicesByParent where indices.count > healthyLeafCollapseThreshold {
            guard let firstIndex = indices.first else { continue }
            collapsibleGroupsByFirstIndex[firstIndex] = (
                parentKey: parentKey,
                nodes: indices.map { topology.nodes[$0] }
            )
            for idx in indices.dropFirst() {
                skippedIndices.insert(idx)
            }
        }

        struct DagDisplayEntry {
            let node: AgentTopologyNode
            let aggregatedHealthyNodes: [AgentTopologyNode]
        }

        var displayEntries: [DagDisplayEntry] = []
        displayEntries.reserveCapacity(topology.nodes.count)
        for (index, node) in topology.nodes.enumerated() {
            if skippedIndices.contains(index) {
                continue
            }
            if let group = collapsibleGroupsByFirstIndex[index] {
                let aggregatedNode = TopologyNodeVisuals.makeAggregatedHealthyNode(
                    id: "dag-healthy-group:\(group.parentKey)",
                    parentId: group.nodes[0].parentId,
                    depth: group.nodes[0].depth,
                    nodes: group.nodes,
                    title: "已完成 ×\(group.nodes.count)"
                )
                displayEntries.append(DagDisplayEntry(node: aggregatedNode, aggregatedHealthyNodes: group.nodes))
            } else {
                _ = healthyIndexSet.contains(index)
                displayEntries.append(DagDisplayEntry(node: node, aggregatedHealthyNodes: []))
            }
        }

        let effectiveWidth = max(320, availableWidth)
        var groupedByDepth: [Int: [DagDisplayEntry]] = [:]
        for entry in displayEntries {
            groupedByDepth[max(0, entry.node.depth), default: []].append(entry)
        }
        let sortedDepths = groupedByDepth.keys.sorted()
        let colCount = max(1, sortedDepths.count)

        let padX: CGFloat = 10
        let padY: CGFloat = 12
        let nodeH: CGFloat = 46
        let rowGap: CGFloat = 10

        let nodeW: CGFloat
        let colGap: CGFloat
        if colCount == 1 {
            nodeW = min(210, max(140, effectiveWidth - padX * 2))
            colGap = 0
        } else if colCount == 2 {
            colGap = max(28, min(46, effectiveWidth * 0.095))
            nodeW = min(186, max(132, (effectiveWidth - padX * 2 - colGap) / 2))
        } else {
            nodeW = 132
            colGap = 24
        }
        let colW = nodeW + colGap

        let maxRows = sortedDepths.map { groupedByDepth[$0]?.count ?? 0 }.max() ?? 1
        let contentHeight = max(124, CGFloat(maxRows) * nodeH + CGFloat(max(0, maxRows - 1)) * rowGap + padY * 2)
        let graphSpanWidth = CGFloat(max(0, colCount - 1)) * colW + nodeW
        let contentWidth = max(effectiveWidth, padX * 2 + graphSpanWidth)
        let startXOffset = max(padX, (contentWidth - graphSpanWidth) / 2)

        var nodeFrames: [TopologyDagNodeFrame] = []
        nodeFrames.reserveCapacity(displayEntries.count)
        var frameById: [String: CGRect] = [:]

        for (colIndex, depth) in sortedDepths.enumerated() {
            let list = groupedByDepth[depth] ?? []
            let columnHeight = CGFloat(list.count) * nodeH + CGFloat(max(0, list.count - 1)) * rowGap
            let startY = (contentHeight - columnHeight) / 2
            let x = startXOffset + CGFloat(colIndex) * colW

            for (rowIndex, entry) in list.enumerated() {
                let y = startY + CGFloat(rowIndex) * (nodeH + rowGap)
                let rect = CGRect(x: x, y: y, width: nodeW, height: nodeH)
                nodeFrames.append(
                    TopologyDagNodeFrame(
                        id: entry.node.id,
                        node: entry.node,
                        frame: rect,
                        aggregatedHealthyNodes: entry.aggregatedHealthyNodes
                    )
                )
                frameById[entry.node.id] = rect
            }
        }

        var childIndicesByParent: [String: [Int]] = [:]
        for (index, entry) in displayEntries.enumerated() {
            let node = entry.node
            guard let parentId = node.parentId,
                  parentId != node.id,
                  frameById[parentId] != nil,
                  frameById[node.id] != nil else {
                continue
            }
            childIndicesByParent[parentId, default: []].append(index)
        }

        var edges: [TopologyDagEdge] = []
        for (index, entry) in displayEntries.enumerated() {
            let node = entry.node
            guard let parentId = node.parentId,
                  parentId != node.id,
                  let parentRect = frameById[parentId],
                  let childRect = frameById[node.id] else {
                continue
            }
            let siblings = childIndicesByParent[parentId] ?? [index]
            let siblingRank = siblings.firstIndex(of: index) ?? 0
            let siblingCount = siblings.count
            let spreadStep: CGFloat = siblingCount > 1
                ? min(7.0, (parentRect.height * 0.46) / CGFloat(siblingCount - 1))
                : 0
            let startOffsetY = (CGFloat(siblingRank) - CGFloat(siblingCount - 1) / 2.0) * spreadStep
            let start = CGPoint(x: parentRect.maxX, y: parentRect.midY + startOffsetY)
            let end = CGPoint(x: childRect.minX, y: childRect.midY)
            let dx = max(16, (end.x - start.x) * 0.48)
            edges.append(
                TopologyDagEdge(
                    fromNodeId: parentId,
                    toNodeId: node.id,
                    startPoint: start,
                    endPoint: end,
                    controlPoint1: CGPoint(x: start.x + dx, y: start.y),
                    controlPoint2: CGPoint(x: end.x - dx, y: end.y),
                    isCriticalPath: node.attribution.isCriticalPath,
                    childStatus: node.status
                )
            )
        }

        return TopologyDagLayout(
            nodes: nodeFrames,
            edges: edges,
            contentSize: CGSize(width: contentWidth, height: contentHeight)
        )
    }
}

// MARK: - 连续树形分支连线

/// 用 SwiftUI Path 渲染父子连续竖干、祖先延续竖线与圆角 L/T 拐角（视觉缩进封顶 3 层）。
struct TopologyTreeBranchGuide: View {
    let spec: TopologyTreeLineSpec
    var criticalColor: Color = PulsePalette.sky
    var colWidth: CGFloat = 16
    var elbowY: CGFloat = 14

    static let maxVisualDepth: Int = 3
    /// 竖干水平锚点与根节点状态点中心对齐（6pt 行内距 + 5pt 图标半宽 = 11pt）。
    static let rootTrunkX: CGFloat = 11

    static func clampedVisualDepth(for depth: Int) -> Int {
        min(max(0, depth), maxVisualDepth)
    }

    static func guideWidth(for depth: Int, colWidth: CGFloat = 16) -> CGFloat {
        let clampedDepth = clampedVisualDepth(for: depth)
        guard clampedDepth > 0 else { return 0 }
        return rootTrunkX + CGFloat(clampedDepth - 1) * colWidth + 13
    }

    var body: some View {
        let clampedDepth = Self.clampedVisualDepth(for: spec.depth)
        if clampedDepth > 0 {
            let width = Self.guideWidth(for: clampedDepth, colWidth: colWidth)
            let edgeColor = spec.isCriticalEdge ? criticalColor : Color.white.opacity(0.22)
            let edgeWidth: CGFloat = spec.isCriticalEdge ? 1.5 : 1.15

            ZStack {
                AncestorContinuingLinesShape(spec: spec, clampedDepth: clampedDepth, colWidth: colWidth)
                    .stroke(Color.white.opacity(0.18), style: StrokeStyle(lineWidth: 1.15))

                CurrentTrunkContinuationShape(spec: spec, clampedDepth: clampedDepth, colWidth: colWidth, elbowY: elbowY)
                    .stroke(Color.white.opacity(0.22), style: StrokeStyle(lineWidth: 1.15))

                BranchElbowShape(clampedDepth: clampedDepth, colWidth: colWidth, elbowY: elbowY)
                    .stroke(edgeColor, style: StrokeStyle(lineWidth: edgeWidth, lineCap: .round, lineJoin: .round))
            }
            .frame(width: width)
            .allowsHitTesting(false)
        }
    }
}

private struct AncestorContinuingLinesShape: Shape {
    let spec: TopologyTreeLineSpec
    let clampedDepth: Int
    let colWidth: CGFloat

    func path(in rect: CGRect) -> Path {
        var path = Path()
        guard clampedDepth > 1 else { return path }
        for d in 1..<clampedDepth where spec.continuingAncestorDepths.contains(d) {
            let x = TopologyTreeBranchGuide.rootTrunkX + CGFloat(d - 1) * colWidth
            path.move(to: CGPoint(x: x, y: 0))
            path.addLine(to: CGPoint(x: x, y: rect.height))
        }
        return path
    }
}

private struct CurrentTrunkContinuationShape: Shape {
    let spec: TopologyTreeLineSpec
    let clampedDepth: Int
    let colWidth: CGFloat
    let elbowY: CGFloat

    func path(in rect: CGRect) -> Path {
        var path = Path()
        guard clampedDepth > 0, !spec.isLastSibling else { return path }
        let x = TopologyTreeBranchGuide.rootTrunkX + CGFloat(clampedDepth - 1) * colWidth
        let startY = spec.isCriticalEdge ? min(elbowY, rect.height) : 0
        guard startY < rect.height else { return path }
        path.move(to: CGPoint(x: x, y: startY))
        path.addLine(to: CGPoint(x: x, y: rect.height))
        return path
    }
}

private struct BranchElbowShape: Shape {
    let clampedDepth: Int
    let colWidth: CGFloat
    let elbowY: CGFloat

    func path(in rect: CGRect) -> Path {
        var path = Path()
        guard clampedDepth > 0 else { return path }
        let x = TopologyTreeBranchGuide.rootTrunkX + CGFloat(clampedDepth - 1) * colWidth
        let targetY = min(elbowY, rect.height)
        let cornerRadius: CGFloat = min(4.5, max(0, targetY))
        path.move(to: CGPoint(x: x, y: 0))
        path.addLine(to: CGPoint(x: x, y: max(0, targetY - cornerRadius)))
        path.addQuadCurve(
            to: CGPoint(x: x + cornerRadius, y: targetY),
            control: CGPoint(x: x, y: targetY)
        )
        path.addLine(to: CGPoint(x: x + 10, y: targetY))
        return path
    }
}

// MARK: - 共享拓扑语义配色与微件

enum TopologyNodeVisuals {
    static func isMarkedFalsePositive(
        _ node: AgentTopologyNode,
        localFalsePositiveNodeIds: Set<String> = [],
        traceFeedbackLookup: ((String) -> String?)? = nil
    ) -> Bool {
        if localFalsePositiveNodeIds.contains(node.id) {
            return true
        }
        if let traceId = trimmedTraceId(for: node),
           traceFeedbackLookup?(traceId) == "false_positive" {
            return true
        }
        return false
    }

    static func hasConflict(_ node: AgentTopologyNode) -> Bool {
        !(node.conflictingFiles ?? []).isEmpty
    }

    static func trimmedTraceId(for node: AgentTopologyNode) -> String? {
        guard let raw = node.reconciliation.traceId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    enum NodeMotionMode: Equatable, Sendable {
        case still
        case runningPulse
        case warningPulse
        case urgentAlertPulse
    }

    static func isSevereAlert(_ node: AgentTopologyNode, markedFalsePositive: Bool = false) -> Bool {
        guard !markedFalsePositive else { return false }
        return node.status == .stalled
            || node.status == .failed
            || hasConflict(node)
            || node.reconciliation.verdict == .failingClaim
            || node.health == .alert
    }

    static func isWarning(_ node: AgentTopologyNode, markedFalsePositive: Bool = false) -> Bool {
        guard !markedFalsePositive else { return false }
        return node.attribution.isBottleneck
            || node.status == .slow
            || node.status == .waitingUser
            || node.reconciliation.verdict == .unverifiedClaim
            || node.health == .watch
    }

    static func accentColor(for node: AgentTopologyNode, markedFalsePositive: Bool = false) -> Color {
        if isSevereAlert(node, markedFalsePositive: markedFalsePositive) {
            return PulsePalette.coral
        }
        if isWarning(node, markedFalsePositive: markedFalsePositive) {
            return PulsePalette.amber
        }
        if node.status == .running {
            return PulsePalette.sky
        }
        if node.status == .aborted {
            return PulsePalette.metaText
        }
        return PulsePalette.emerald
    }

    static func motionMode(for node: AgentTopologyNode, markedFalsePositive: Bool = false) -> NodeMotionMode {
        if isSevereAlert(node, markedFalsePositive: markedFalsePositive) {
            return .urgentAlertPulse
        }
        if node.status == .running {
            return .runningPulse
        }
        if !markedFalsePositive && (node.status == .slow || node.status == .waitingUser) {
            return .warningPulse
        }
        return .still
    }

    static func shortStatusLabel(for node: AgentTopologyNode, markedFalsePositive: Bool = false) -> String {
        if isSevereAlert(node, markedFalsePositive: markedFalsePositive) {
            if hasConflict(node) { return "撞车" }
            if node.status == .stalled { return "卡住" }
            if node.reconciliation.verdict == .failingClaim { return "校验失败" }
            return "失败"
        }
        if !markedFalsePositive {
            if node.status == .waitingUser { return "待确认" }
            if node.status == .slow { return "变慢" }
            if node.reconciliation.verdict == .unverifiedClaim { return "未验真" }
            if node.attribution.isBottleneck { return "拖慢" }
        }
        switch node.status {
        case .running:
            return "运行中"
        case .aborted:
            return "已中止"
        case .done:
            return "已完成"
        case .stalled:
            return "已标误报"
        case .failed:
            return "失败"
        case .slow:
            return "变慢"
        case .waitingUser:
            return "待确认"
        }
    }

    static func criticalBranchColor(for node: AgentTopologyNode, markedFalsePositive: Bool = false) -> Color {
        if isSevereAlert(node, markedFalsePositive: markedFalsePositive) {
            return PulsePalette.coral
        }
        if isWarning(node, markedFalsePositive: markedFalsePositive) {
            return PulsePalette.amber
        }
        return PulsePalette.sky
    }

    /// 计算三次贝塞尔曲线上 `t ∈ [0, 1]` 处的点位，供 DAG 流动信号光点沿边轨迹精确滑动。
    static func cubicBezierPoint(
        t rawT: CGFloat,
        start: CGPoint,
        control1: CGPoint,
        control2: CGPoint,
        end: CGPoint
    ) -> CGPoint {
        let t = min(1, max(0, rawT))
        let u = 1 - t
        let uu = u * u
        let tt = t * t
        let uuu = uu * u
        let ttt = tt * t
        let x = uuu * start.x
            + 3 * uu * t * control1.x
            + 3 * u * tt * control2.x
            + ttt * end.x
        let y = uuu * start.y
            + 3 * uu * t * control1.y
            + 3 * u * tt * control2.y
            + ttt * end.y
        return CGPoint(x: x, y: y)
    }

    /// 判断一条 DAG 边是否应启用实时流动信号动效。
    static func shouldFlowEdge(
        _ edge: TopologyDagEdge,
        childNode: AgentTopologyNode?,
        markedFalsePositive: Bool = false
    ) -> Bool {
        if edge.childStatus == .running || edge.childStatus == .slow || edge.childStatus == .waitingUser {
            return true
        }
        if let childNode,
           !markedFalsePositive,
           (childNode.status == .stalled || hasConflict(childNode)) {
            return true
        }
        return false
    }

    /// Inspector 顶栏去重指标串联（耗时 · 占比 · Token · 费用，每项最多展示一次）。
    static func formatInspectorMetrics(_ attribution: AgentTopologyNodeAttribution, depth: Int) -> String {
        var parts: [String] = [WaveSubtasksSection.formatCompactTopologyDuration(attribution.elapsedMs)]
        if depth > 0, attribution.durationShare >= 0.15 {
            let pct = Int((min(1.0, max(0.0, attribution.durationShare)) * 100.0).rounded())
            parts.append("\(pct)%")
        }
        if let tokens = attribution.totalTokens, tokens >= 1000 {
            if tokens >= 1_000_000 {
                parts.append(String(format: "%.1fM", Double(tokens) / 1_000_000.0))
            } else {
                parts.append("\(Int((Double(tokens) / 1000.0).rounded()))K")
            }
        }
        if let cost = attribution.estimatedCostUsd, cost.isFinite, cost >= 0.01 {
            parts.append(String(format: "$%.2f", cost))
        }
        return parts.joined(separator: " · ")
    }

    static func roleBadgeText(for node: AgentTopologyNode) -> String {
        if node.kind == .orchestrator || node.depth == 0 {
            return "主控"
        }
        if node.depth >= 2 || node.kind == .inSessionSubagent {
            return "嵌套"
        }
        return "并行"
    }

    static func depthBadgeText(for depth: Int) -> String? {
        depth >= 4 ? "L\(depth)" : nil
    }

    static func isHealthyCompletedLeaf(
        _ node: AgentTopologyNode,
        parentNodeIds: Set<String>,
        markedFalsePositiveIds: Set<String> = [],
        traceFeedbackLookup: ((String) -> String?)? = nil
    ) -> Bool {
        guard node.depth > 0,
              !parentNodeIds.contains(node.id),
              node.status == .done,
              !node.attribution.isCriticalPath else {
            return false
        }
        let isFP = isMarkedFalsePositive(
            node,
            localFalsePositiveNodeIds: markedFalsePositiveIds,
            traceFeedbackLookup: traceFeedbackLookup
        )
        if isFP {
            return true
        }
        return node.health == .healthy
            && !isSevereAlert(node, markedFalsePositive: false)
            && !isWarning(node, markedFalsePositive: false)
    }

    static func makeAggregatedHealthyNode(
        id: String,
        parentId: String?,
        depth: Int,
        nodes: [AgentTopologyNode],
        title: String
    ) -> AgentTopologyNode {
        let totalTokens = nodes.compactMap(\.attribution.totalTokens).reduce(0, +)
        let maxElapsed = nodes.map(\.attribution.elapsedMs).max() ?? 0
        let maxShare = nodes.map(\.attribution.durationShare).max() ?? 0
        let first = nodes.first
        return AgentTopologyNode(
            id: id,
            parentId: parentId,
            depth: max(1, depth),
            kind: first?.kind ?? .worker,
            agentType: first?.agentType ?? "pi",
            label: title,
            status: .done,
            phase: .verifying,
            health: .healthy,
            startedAt: nodes.map(\.startedAt).min() ?? 0,
            endedAt: nodes.compactMap(\.endedAt).max(),
            attribution: AgentTopologyNodeAttribution(
                elapsedMs: maxElapsed,
                durationShare: maxShare,
                totalTokens: totalTokens > 0 ? totalTokens : nil,
                isCriticalPath: false,
                isBottleneck: false
            ),
            reconciliation: SubagentReconciliationReport(
                verdict: .verifiedPass,
                summary: "共 \(nodes.count) 个健康子节点已完成",
                claimedCompleted: true
            )
        )
    }

    static func formatAggregatedSummarySubtitle(for nodes: [AgentTopologyNode]) -> String {
        guard !nodes.isEmpty else { return "" }
        let minMs = nodes.map(\.attribution.elapsedMs).min() ?? 0
        let maxMs = nodes.map(\.attribution.elapsedMs).max() ?? 0
        let minText = WaveSubtasksSection.formatCompactTopologyDuration(minMs)
        let maxText = WaveSubtasksSection.formatCompactTopologyDuration(maxMs)
        var parts: [String] = [minText == maxText ? minText : "\(minText)–\(maxText)"]

        let totalTokens = nodes.compactMap(\.attribution.totalTokens).reduce(0, +)
        if totalTokens >= 1_000_000 {
            parts.append(String(format: "%.1fM", Double(totalTokens) / 1_000_000.0))
        } else if totalTokens >= 1000 {
            parts.append("\(Int((Double(totalTokens) / 1000.0).rounded()))K")
        }
        return parts.joined(separator: " · ")
    }

    static func primaryReasonText(for node: AgentTopologyNode) -> String? {
        let candidates = [
            node.stalledDetail,
            node.attribution.bottleneckReason,
            node.reconciliation.summary,
            node.taskSnippet,
        ]
        for candidate in candidates {
            if let text = readableWaveText(candidate ?? ""), !text.isEmpty {
                return text
            }
        }
        return nil
    }

    static func formatTokenAndCost(_ attribution: AgentTopologyNodeAttribution) -> String? {
        var parts: [String] = []
        if let tokens = attribution.totalTokens, tokens >= 1000 {
            if tokens >= 1_000_000 {
                parts.append(String(format: "%.1fM", Double(tokens) / 1_000_000.0))
            } else {
                parts.append("\(Int((Double(tokens) / 1000.0).rounded()))K")
            }
        }
        if let cost = attribution.estimatedCostUsd, cost.isFinite, cost >= 0.01 {
            parts.append(String(format: "$%.2f", cost))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    @ViewBuilder
    static func statusGlyph(
        for node: AgentTopologyNode,
        markedFalsePositive: Bool = false,
        pulseTime: TimeInterval? = nil,
        phaseOffset: Double = 0
    ) -> some View {
        let motion = motionMode(for: node, markedFalsePositive: markedFalsePositive)
        if !markedFalsePositive && (node.status == .stalled || node.status == .failed || node.reconciliation.verdict == .failingClaim || hasConflict(node) || node.health == .alert) {
            TopologyPulseIndicator(
                color: PulsePalette.coral,
                coreDiameter: 5.5,
                maxRingDiameter: 11.5,
                motionMode: motion,
                time: pulseTime,
                phaseOffset: phaseOffset,
                hollow: false
            )
            .frame(width: 10, height: 10, alignment: .center)
        } else if !markedFalsePositive && (node.status == .slow || node.status == .waitingUser || node.reconciliation.verdict == .unverifiedClaim || node.health == .watch) {
            TopologyPulseIndicator(
                color: PulsePalette.amber,
                coreDiameter: 5.5,
                maxRingDiameter: 11,
                motionMode: motion,
                time: pulseTime,
                phaseOffset: phaseOffset,
                hollow: false
            )
            .frame(width: 10, height: 10, alignment: .center)
        } else if node.status == .running {
            TopologyPulseIndicator(
                color: PulsePalette.sky,
                coreDiameter: 5.5,
                maxRingDiameter: 11.5,
                motionMode: .runningPulse,
                time: pulseTime,
                phaseOffset: phaseOffset,
                hollow: false
            )
            .frame(width: 10, height: 10, alignment: .center)
        } else if node.status == .aborted {
            TopologyPulseIndicator(
                color: PulsePalette.metaText,
                coreDiameter: 5.5,
                maxRingDiameter: 9,
                motionMode: .still,
                time: nil,
                phaseOffset: 0,
                hollow: true
            )
            .frame(width: 10, height: 10, alignment: .center)
        } else {
            Image(systemName: "checkmark")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(PulsePalette.emerald.opacity(0.88))
                .frame(width: 10, alignment: .center)
        }
    }

    @ViewBuilder
    static func statusPills(for node: AgentTopologyNode, markedFalsePositive: Bool = false) -> some View {
        if markedFalsePositive {
            pill("已标误报", tint: PulsePalette.secondaryText, background: Color.white.opacity(0.08))
        } else {
            HStack(spacing: 4) {
                if node.attribution.isBottleneck {
                    pill("拖慢", tint: PulsePalette.amber, background: PulsePalette.amber.opacity(0.16))
                }
                if hasConflict(node) {
                    pill("撞车", tint: PulsePalette.coral, background: PulsePalette.coral.opacity(0.16))
                }
                if node.reconciliation.verdict == .unverifiedClaim {
                    pill("未验真", tint: PulsePalette.amber, background: PulsePalette.amber.opacity(0.16))
                } else if node.reconciliation.verdict == .failingClaim {
                    pill("校验失败", tint: PulsePalette.coral, background: PulsePalette.coral.opacity(0.16))
                } else if node.reconciliation.verifiedByOrchestrator == true {
                    pill("主控已验", tint: PulsePalette.mutedSage, background: PulsePalette.emerald.opacity(0.12))
                }
            }
        }
    }

    private static func pill(_ text: String, tint: Color, background: Color) -> some View {
        Text(text)
            .font(NotchTypography.microBadgeBold)
            .foregroundStyle(tint)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Capsule(style: .continuous).fill(background))
            .fixedSize()
    }
}

// MARK: - 精密仪器风格实时脉冲状态点（零 .blur / 零霓虹光晕）

/// 单点遥测状态原语：已完成态完全静止，仅运行中与告警态输出克制的雷达波纹环；
/// 外部按可见性与减弱动态效果统一门控 `time`（传 `nil` 时零动画开销）。
struct TopologyPulseIndicator: View {
    let color: Color
    var coreDiameter: CGFloat = 5.5
    var maxRingDiameter: CGFloat = 12
    var motionMode: TopologyNodeVisuals.NodeMotionMode = .still
    var time: TimeInterval? = nil
    var phaseOffset: Double = 0
    var hollow: Bool = false

    private var period: Double {
        switch motionMode {
        case .urgentAlertPulse:
            return 1.15
        case .runningPulse:
            return 1.75
        case .warningPulse:
            return 2.2
        case .still:
            return 0
        }
    }

    var body: some View {
        let cycle = period > 0 ? time.map { (($0 / period) + phaseOffset).truncatingRemainder(dividingBy: 1.0) } : nil
        let progress = cycle.map { $0 < 0 ? $0 + 1.0 : $0 }

        ZStack {
            if let progress {
                let eased = 1.0 - pow(1.0 - progress, 2.2)
                let ringDiameter = coreDiameter + (maxRingDiameter - coreDiameter) * CGFloat(eased)
                let ringOpacity = (motionMode == .urgentAlertPulse ? 0.78 : 0.62) * (1.0 - progress)
                Circle()
                    .stroke(color.opacity(ringOpacity), lineWidth: motionMode == .urgentAlertPulse ? 1.25 : 1.0)
                    .frame(width: ringDiameter, height: ringDiameter)
            } else if motionMode == .urgentAlertPulse {
                Circle()
                    .stroke(color.opacity(0.42), lineWidth: 1.0)
                    .frame(width: coreDiameter + 3.5, height: coreDiameter + 3.5)
            }

            if hollow {
                Circle()
                    .stroke(color, lineWidth: 1.2)
                    .frame(width: coreDiameter, height: coreDiameter)
            } else {
                let coreScale: CGFloat = {
                    guard let progress else { return 1.0 }
                    let pulseWave = sin(progress * .pi)
                    return 1.0 + CGFloat(pulseWave) * (motionMode == .urgentAlertPulse ? 0.14 : 0.08)
                }()
                Circle()
                    .fill(color)
                    .frame(width: coreDiameter, height: coreDiameter)
                    .scaleEffect(coreScale)
            }
        }
        .frame(width: maxRingDiameter, height: maxRingDiameter)
        .allowsHitTesting(false)
    }
}

// MARK: - 岛内原地因果拓扑切面主视图

private struct TopologyTreeContentHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

private struct TopologyDagWidthKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

struct WaveTopologyDrilldownView: View {
    let topology: AgentTopologyTree
    var waveIsRunning: Bool = false
    var initialFocusNodeId: String? = nil
    var initialMode: TopologyDrilldownMode = .tree
    let onBack: () -> Void
    var onCopyRemediation: ((String) -> Void)? = nil
    var traceDetailLookup: ((String) -> ImmuneTraceDetailDTO?)? = nil
    var traceLoadingLookup: ((String) -> Bool)? = nil
    var traceFeedbackLookup: ((String) -> String?)? = nil
    var onFetchTraceDetail: ((String) -> Void)? = nil
    var onSubmitTraceFeedback: ((String, String) -> Void)? = nil

    static let dagMaxScrollHeight: CGFloat = TopologyDagLayout.dagMaxScrollHeight
    private static let treeMaxScrollHeight: CGFloat = 268

    @State private var mode: TopologyDrilldownMode
    @State private var expandedNodeId: String?
    @State private var selectedDagNodeId: String?
    @State private var showAllCompletedInTree = false
    @State private var treeContentHeight: CGFloat = 0
    @State private var dagContainerWidth: CGFloat = 468
    @State private var expandedEvidenceNodeIds: Set<String> = []
    @State private var localFalsePositiveNodeIds: Set<String> = []
    @State private var copiedNodeId: String? = nil
    @State private var copyResetTask: Task<Void, Never>? = nil
    @State private var isBackHovered = false
    @State private var hoveredRowNodeId: String? = nil
    @State private var escKeyMonitor: Any? = nil

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible

    init(
        topology: AgentTopologyTree,
        waveIsRunning: Bool = false,
        initialFocusNodeId: String? = nil,
        initialMode: TopologyDrilldownMode = .tree,
        onBack: @escaping () -> Void,
        onCopyRemediation: ((String) -> Void)? = nil,
        traceDetailLookup: ((String) -> ImmuneTraceDetailDTO?)? = nil,
        traceLoadingLookup: ((String) -> Bool)? = nil,
        traceFeedbackLookup: ((String) -> String?)? = nil,
        onFetchTraceDetail: ((String) -> Void)? = nil,
        onSubmitTraceFeedback: ((String, String) -> Void)? = nil
    ) {
        self.topology = topology
        self.waveIsRunning = waveIsRunning
        self.initialFocusNodeId = initialFocusNodeId
        self.initialMode = initialMode
        self.onBack = onBack
        self.onCopyRemediation = onCopyRemediation
        self.traceDetailLookup = traceDetailLookup
        self.traceLoadingLookup = traceLoadingLookup
        self.traceFeedbackLookup = traceFeedbackLookup
        self.onFetchTraceDetail = onFetchTraceDetail
        self.onSubmitTraceFeedback = onSubmitTraceFeedback

        let fallbackAnomalyId = WaveSubtasksSection.primaryAnomalyNode(in: topology)?.id
        let fallbackDagId = initialFocusNodeId
            ?? fallbackAnomalyId
            ?? topology.nodes.first(where: { $0.depth > 0 })?.id
            ?? topology.nodes.first?.id
        _mode = State(initialValue: initialMode)
        _expandedNodeId = State(initialValue: initialFocusNodeId ?? fallbackAnomalyId)
        _selectedDagNodeId = State(initialValue: fallbackDagId)
    }

    private var childCount: Int {
        let count = topology.nodes.filter { $0.depth > 0 }.count
        return count > 0 ? count : max(0, topology.nodes.count - 1)
    }

    private var hasNesting: Bool {
        max(topology.summary.maxDepth, topology.nodes.map(\.depth).max() ?? 0) >= 2
    }

    private var treeDisplayState: (items: [TopologyTreeDisplayItem], foldedNodeCount: Int) {
        Self.buildTreeDisplayItems(
            for: topology,
            showAllCompleted: showAllCompletedInTree,
            markedFalsePositiveIds: localFalsePositiveNodeIds,
            traceFeedbackLookup: traceFeedbackLookup
        )
    }

    private var collapsedFoldableCount: Int {
        Self.buildTreeDisplayItems(
            for: topology,
            showAllCompleted: false,
            markedFalsePositiveIds: localFalsePositiveNodeIds,
            traceFeedbackLookup: traceFeedbackLookup
        ).foldedNodeCount
    }

    /// 紧凑树展示投影：超过阈值时保留根节点、全部运行中/异常/关键路径/非叶子父节点，
    /// 将同父健康已完成叶子（>= 2 个）折叠为 1 行并把例外与运行分支优先排在折叠行前。
    static func buildTreeDisplayItems(
        for topology: AgentTopologyTree,
        showAllCompleted: Bool,
        collapseThreshold: Int = 6,
        markedFalsePositiveIds: Set<String> = [],
        traceFeedbackLookup: ((String) -> String?)? = nil
    ) -> (items: [TopologyTreeDisplayItem], foldedNodeCount: Int) {
        guard !topology.nodes.isEmpty else {
            return ([], 0)
        }

        let explicitChildren = topology.nodes.filter { $0.depth > 0 }.count
        let totalChildCount = explicitChildren > 0 ? explicitChildren : max(0, topology.nodes.count - 1)
        if totalChildCount <= collapseThreshold || showAllCompleted {
            let specs = TopologyTreeLineSpec.computeTreeLineSpecs(for: topology.nodes)
            return (zip(topology.nodes, specs).map { .node($0, $1) }, 0)
        }

        let nodeById = Dictionary(topology.nodes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var childrenByParent: [String: [AgentTopologyNode]] = [:]
        var parentNodeIds: Set<String> = []
        var roots: [AgentTopologyNode] = []

        for node in topology.nodes {
            if node.depth > 0,
               let parentId = node.parentId,
               parentId != node.id,
               nodeById[parentId] != nil {
                childrenByParent[parentId, default: []].append(node)
                parentNodeIds.insert(parentId)
            } else {
                roots.append(node)
            }
        }

        enum PendingTreeEntry {
            case real(AgentTopologyNode)
            case folded(id: String, parentId: String?, depth: Int, nodes: [AgentTopologyNode])
        }

        var entries: [PendingTreeEntry] = []
        entries.reserveCapacity(topology.nodes.count)
        var visitedIds: Set<String> = []
        var foldedNodeCount = 0

        func priorityRank(for node: AgentTopologyNode) -> Int {
            let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
                node,
                localFalsePositiveNodeIds: markedFalsePositiveIds,
                traceFeedbackLookup: traceFeedbackLookup
            )
            if TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isFP) {
                return 0
            }
            if TopologyNodeVisuals.isWarning(node, markedFalsePositive: isFP) {
                return 1
            }
            if node.status == .running {
                return 2
            }
            return 3
        }

        func appendSubtree(of node: AgentTopologyNode) {
            guard visitedIds.insert(node.id).inserted else { return }
            entries.append(.real(node))

            let directChildren = childrenByParent[node.id] ?? []
            guard !directChildren.isEmpty else { return }

            var nonFoldable: [AgentTopologyNode] = []
            var healthyLeaves: [AgentTopologyNode] = []
            for child in directChildren {
                if TopologyNodeVisuals.isHealthyCompletedLeaf(
                    child,
                    parentNodeIds: parentNodeIds,
                    markedFalsePositiveIds: markedFalsePositiveIds,
                    traceFeedbackLookup: traceFeedbackLookup
                ) {
                    healthyLeaves.append(child)
                } else {
                    nonFoldable.append(child)
                }
            }

            let orderedNonFoldable = nonFoldable
                .enumerated()
                .sorted { lhs, rhs in
                    let leftRank = priorityRank(for: lhs.element)
                    let rightRank = priorityRank(for: rhs.element)
                    if leftRank != rightRank {
                        return leftRank < rightRank
                    }
                    return lhs.offset < rhs.offset
                }
                .map(\.element)

            for child in orderedNonFoldable {
                appendSubtree(of: child)
            }

            if healthyLeaves.count >= 2 {
                for leaf in healthyLeaves {
                    visitedIds.insert(leaf.id)
                }
                foldedNodeCount += healthyLeaves.count
                entries.append(
                    .folded(
                        id: "folded:\(node.id)",
                        parentId: node.id,
                        depth: healthyLeaves[0].depth,
                        nodes: healthyLeaves
                    )
                )
            } else if let singleLeaf = healthyLeaves.first {
                appendSubtree(of: singleLeaf)
            }
        }

        for root in roots {
            appendSubtree(of: root)
        }
        for node in topology.nodes where !visitedIds.contains(node.id) {
            appendSubtree(of: node)
        }

        let syntheticNodes: [AgentTopologyNode] = entries.map { entry in
            switch entry {
            case let .real(node):
                return node
            case let .folded(id, parentId, depth, nodes):
                return TopologyNodeVisuals.makeAggregatedHealthyNode(
                    id: id,
                    parentId: parentId,
                    depth: depth,
                    nodes: nodes,
                    title: "已收口 \(nodes.count) 项"
                )
            }
        }

        let specs = TopologyTreeLineSpec.computeTreeLineSpecs(for: syntheticNodes)
        let items: [TopologyTreeDisplayItem] = zip(entries, specs).map { entry, spec in
            switch entry {
            case let .real(node):
                return .node(node, spec)
            case let .folded(id, parentId, depth, nodes):
                return .foldedCompletedGroup(
                    id: id,
                    parentId: parentId,
                    depth: depth,
                    nodes: nodes,
                    lineSpec: spec
                )
            }
        }
        return (items, foldedNodeCount)
    }

    private var selectedDagNode: AgentTopologyNode? {
        if let selectedDagNodeId,
           let matched = topology.nodes.first(where: { $0.id == selectedDagNodeId }) {
            return matched
        }
        return WaveSubtasksSection.primaryAnomalyNode(in: topology)
            ?? topology.nodes.first(where: { $0.depth > 0 })
            ?? topology.nodes.first
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            topHeaderBar

            if mode == .tree {
                compactTreeBody
            } else {
                dagGraphBody
            }

            legendFooter
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onExitCommand(perform: onBack)
        .onAppear {
            prefetchTraceDetailIfNeeded(for: expandedNodeId)
            installEscMonitorIfNeeded()
        }
        .onDisappear {
            removeEscMonitor()
            copyResetTask?.cancel()
            copyResetTask = nil
        }
        .onChange(of: drawerVisible) { _, visible in
            if !visible {
                removeEscMonitor()
            } else {
                installEscMonitorIfNeeded()
            }
        }
        .onChange(of: initialFocusNodeId) { _, focusId in
            if let focusId {
                expandedNodeId = focusId
                selectedDagNodeId = focusId
                prefetchTraceDetailIfNeeded(for: focusId)
            }
        }
    }

    // MARK: - 1. 顶栏（‹ 返回 + 因果拓扑 · 1→N + 原地分段切换）

    private var topHeaderBar: some View {
        HStack(alignment: .center, spacing: 8) {
            Button(action: onBack) {
                HStack(spacing: 3) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 10, weight: .semibold))
                    Text("返回")
                        .font(NotchTypography.rowPrimary)
                }
                .foregroundStyle(isBackHovered ? PulsePalette.primaryText : PulsePalette.bodyText)
                .padding(.horizontal, 7)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Color.white.opacity(isBackHovered ? 0.13 : 0.07))
                )
                .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                .fixedSize()
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { hovering in
                withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                    isBackHovered = hovering
                }
            }
            .help("返回任务卡主视图 (Esc)")

            HStack(spacing: 5) {
                Text("因果拓扑 · 1→\(childCount)")
                    .font(NotchTypography.compactTitle)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)

                if hasNesting {
                    Text("嵌套")
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(PulsePalette.sky)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.sky.opacity(0.14))
                        )
                        .fixedSize()
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            segmentedModeSwitcher
        }
        .padding(.bottom, 8)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(PulsePalette.hairline)
                .frame(height: 0.5)
        }
    }

    private var segmentedModeSwitcher: some View {
        HStack(spacing: 2) {
            modeSegmentButton(title: "紧凑树", targetMode: .tree)
            modeSegmentButton(title: "DAG 脉络", targetMode: .dag)
        }
        .padding(2)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Color.white.opacity(0.06))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(PulsePalette.hairline, lineWidth: 0.5)
        )
        .fixedSize()
    }

    private func modeSegmentButton(title: String, targetMode: TopologyDrilldownMode) -> some View {
        let isActive = mode == targetMode
        return Button {
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                mode = targetMode
            }
            if targetMode == .dag, let node = selectedDagNode {
                prefetchTraceDetailIfNeeded(for: node.id)
            }
        } label: {
            Text(title)
                .font(isActive ? NotchTypography.rowSecondaryStrong : NotchTypography.rowSecondary)
                .foregroundStyle(isActive ? PulsePalette.primaryText : PulsePalette.secondaryText)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(isActive ? Color.white.opacity(0.14) : Color.clear)
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    // MARK: - 2. 紧凑树（手风琴互斥，定高 28–30pt 单行，最高 ~268pt 内滚）

    private var hasAnimatedTreeNode: Bool {
        topology.nodes.contains { node in
            let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
                node,
                localFalsePositiveNodeIds: localFalsePositiveNodeIds,
                traceFeedbackLookup: traceFeedbackLookup
            )
            return TopologyNodeVisuals.motionMode(for: node, markedFalsePositive: isFP) != .still
        }
    }

    private var compactTreeBody: some View {
        let items = treeDisplayState.items
        let shouldAnimateTree = drawerVisible && !reduceMotion && hasAnimatedTreeNode

        return ScrollView(.vertical, showsIndicators: treeContentHeight > Self.treeMaxScrollHeight) {
            Group {
                if shouldAnimateTree {
                    TimelineView(.animation(minimumInterval: 1.0 / 24.0)) { timeline in
                        compactTreeStack(items: items, pulseTime: timeline.date.timeIntervalSinceReferenceDate)
                    }
                } else {
                    compactTreeStack(items: items, pulseTime: nil)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                GeometryReader { proxy in
                    Color.clear.preference(key: TopologyTreeContentHeightKey.self, value: proxy.size.height)
                }
            )
        }
        .frame(height: treeContentHeight > 0 ? min(treeContentHeight, Self.treeMaxScrollHeight) : nil)
        .frame(maxHeight: Self.treeMaxScrollHeight)
        .onPreferenceChange(TopologyTreeContentHeightKey.self) { height in
            guard height > 0, abs(height - treeContentHeight) >= 0.5 else { return }
            treeContentHeight = height
        }
    }

    private func compactTreeStack(items: [TopologyTreeDisplayItem], pulseTime: TimeInterval?) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                switch item {
                case let .node(node, spec):
                    compactTreeNodeBlock(
                        node: node,
                        spec: spec,
                        pulseTime: pulseTime,
                        phaseOffset: Double(index) * 0.23
                    )
                case let .foldedCompletedGroup(_, _, _, nodes, spec):
                    compactFoldedCompletedRow(nodes: nodes, spec: spec)
                }
            }
        }
    }

    private func compactFoldedCompletedRow(nodes: [AgentTopologyNode], spec: TopologyTreeLineSpec) -> some View {
        let guideWidth = TopologyTreeBranchGuide.guideWidth(for: spec.depth)
        let summarySubtitle = TopologyNodeVisuals.formatAggregatedSummarySubtitle(for: nodes)

        return Button {
            withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                showAllCompletedInTree = true
            }
        } label: {
            HStack(alignment: .center, spacing: 5) {
                Image(systemName: "checkmark")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(PulsePalette.mutedSage)
                    .frame(width: 10, alignment: .center)

                Text("已收口 \(nodes.count) 项 · 点击展开")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if !summarySubtitle.isEmpty {
                    Text(summarySubtitle)
                        .font(NotchTypography.microBadgeMono)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .fixedSize()
                }
            }
            .padding(.horizontal, 6)
            .frame(minHeight: 28, maxHeight: 30)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(Color.white.opacity(0.03))
            )
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .padding(.leading, guideWidth)
        .background(alignment: .topLeading) {
            if spec.depth > 0 {
                TopologyTreeBranchGuide(spec: spec, criticalColor: PulsePalette.mutedSage, elbowY: 14)
            }
        }
    }

    private func compactTreeNodeBlock(
        node: AgentTopologyNode,
        spec: TopologyTreeLineSpec,
        pulseTime: TimeInterval? = nil,
        phaseOffset: Double = 0
    ) -> some View {
        let isExpanded = expandedNodeId == node.id
        let isMarkedFP = TopologyNodeVisuals.isMarkedFalsePositive(
            node,
            localFalsePositiveNodeIds: localFalsePositiveNodeIds,
            traceFeedbackLookup: traceFeedbackLookup
        )
        let criticalColor = TopologyNodeVisuals.criticalBranchColor(for: node, markedFalsePositive: isMarkedFP)
        let barColor = TopologyNodeVisuals.accentColor(for: node, markedFalsePositive: isMarkedFP)
        let guideWidth = TopologyTreeBranchGuide.guideWidth(for: spec.depth)
        let shareClamped = min(1.0, max(0.0, node.attribution.durationShare))
        let isRowHovered = hoveredRowNodeId == node.id

        return VStack(alignment: .leading, spacing: 0) {
            Button {
                let willExpand = expandedNodeId != node.id
                withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                    expandedNodeId = willExpand ? node.id : nil
                }
                if willExpand {
                    prefetchTraceDetailIfNeeded(for: node.id)
                }
            } label: {
                HStack(alignment: .center, spacing: 5) {
                    TopologyNodeVisuals.statusGlyph(
                        for: node,
                        markedFalsePositive: isMarkedFP,
                        pulseTime: pulseTime,
                        phaseOffset: phaseOffset
                    )

                    Text(TopologyNodeVisuals.roleBadgeText(for: node))
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(spec.depth == 0 ? PulsePalette.sky : PulsePalette.secondaryText)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(spec.depth == 0 ? PulsePalette.sky.opacity(0.15) : Color.white.opacity(0.06))
                        )
                        .fixedSize()

                    if let depthBadge = TopologyNodeVisuals.depthBadgeText(for: node.depth) {
                        Text(depthBadge)
                            .font(NotchTypography.microBadgeMono)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.sky)
                            .padding(.horizontal, 4)
                            .padding(.vertical, 1)
                            .background(
                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                    .fill(PulsePalette.sky.opacity(0.14))
                            )
                            .fixedSize()
                    }

                    Text(readableWaveText(node.label) ?? node.label)
                        .font(spec.depth == 0 ? NotchTypography.rowPrimaryStrong : NotchTypography.rowPrimary)
                        .foregroundStyle(spec.depth == 0 ? PulsePalette.primaryText : PulsePalette.bodyText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    HStack(spacing: 5) {
                        TopologyNodeVisuals.statusPills(for: node, markedFalsePositive: isMarkedFP)

                        if spec.depth > 0 {
                            ZStack(alignment: .leading) {
                                Capsule(style: .continuous)
                                    .fill(Color.white.opacity(0.08))
                                if shareClamped > 0 {
                                    Capsule(style: .continuous)
                                        .fill(barColor)
                                        .frame(width: max(2, 36 * shareClamped))
                                }
                            }
                            .frame(width: 36, height: 3)
                        }

                        Text(WaveSubtasksSection.formatAttributionBadge(node.attribution, depth: spec.depth))
                            .font(NotchTypography.microBadgeMono)
                            .monospacedDigit()
                            .foregroundStyle(node.attribution.isCriticalPath ? PulsePalette.bodyText : PulsePalette.metaText)
                            .fixedSize()
                    }
                    .fixedSize(horizontal: true, vertical: false)
                }
                .padding(.horizontal, 6)
                .frame(minHeight: 28, maxHeight: 30)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Color.white.opacity(isExpanded ? 0.08 : (isRowHovered ? 0.05 : 0.0)))
                )
                .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { hovering in
                withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                    if hovering {
                        hoveredRowNodeId = node.id
                    } else if hoveredRowNodeId == node.id {
                        hoveredRowNodeId = nil
                    }
                }
            }

            if isExpanded {
                compactNodeDetailCard(node: node, isMarkedFP: isMarkedFP)
                    .padding(.top, 4)
                    .padding(.bottom, 6)
                    .padding(.leading, 4)
            }
        }
        .padding(.leading, guideWidth)
        .background(alignment: .topLeading) {
            if spec.depth > 0 {
                TopologyTreeBranchGuide(spec: spec, criticalColor: criticalColor, elbowY: 14)
            }
        }
    }

    @ViewBuilder
    private func compactNodeDetailCard(node: AgentTopologyNode, isMarkedFP: Bool) -> some View {
        let traceId = TopologyNodeVisuals.trimmedTraceId(for: node)
        let hasRemediation = !isMarkedFP && WaveSubtasksSection.shouldShowRemediationAction(for: node)
        let prompt = node.remediationPrompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let reason = TopologyNodeVisuals.primaryReasonText(for: node)
        let tokenCost = TopologyNodeVisuals.formatTokenAndCost(node.attribution)
        let filesSummary = formatFilesLine(node)
        let isEvidenceOpen = expandedEvidenceNodeIds.contains(node.id)

        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 8) {
                Text(reason ?? "执行正常")
                    .font(NotchTypography.rowSecondaryRegular)
                    .lineSpacing(2)
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if let tokenCost {
                    Text(tokenCost)
                        .font(NotchTypography.microBadgeMono)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .fixedSize()
                }
            }

            if let filesSummary {
                Text("文件：\(filesSummary)")
                    .font(NotchTypography.microBadgeMono)
                    .foregroundStyle(PulsePalette.metaText)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            if isEvidenceOpen, let traceId {
                traceEvidenceBlock(node: node, traceId: traceId, isMarkedFP: isMarkedFP)
            }

            if traceId != nil || (hasRemediation && !prompt.isEmpty) {
                HStack(spacing: 6) {
                    Spacer(minLength: 0)

                    if let traceId {
                        evidenceToggleButton(nodeId: node.id, traceId: traceId, isOpen: isEvidenceOpen)
                        if !isMarkedFP {
                            markFalsePositiveButton(nodeId: node.id, traceId: traceId)
                        }
                    }

                    if hasRemediation && !prompt.isEmpty {
                        copyRemediationButton(nodeId: node.id, prompt: prompt, label: "复制纠偏")
                    }
                }
            }
        }
        .padding(8)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(Color.black.opacity(0.42))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .stroke(PulsePalette.hairline, lineWidth: 0.5)
        )
    }

    // MARK: - 3. DAG 脉络（横向层级贝塞尔 + 垂直封顶 268pt + 底部固定 1 张 Inspector 卡）

    private func resolveSelectedDagFrame(in layout: TopologyDagLayout) -> TopologyDagNodeFrame? {
        if let selectedDagNodeId {
            if let direct = layout.nodes.first(where: { $0.id == selectedDagNodeId }) {
                return direct
            }
            if let grouped = layout.nodes.first(where: { frame in
                frame.aggregatedHealthyNodes.contains(where: { $0.id == selectedDagNodeId })
            }) {
                return grouped
            }
        }
        if let anomalyId = WaveSubtasksSection.primaryAnomalyNode(in: topology)?.id,
           let anomalyFrame = layout.nodes.first(where: { $0.id == anomalyId }) {
            return anomalyFrame
        }
        return layout.nodes.first(where: { $0.node.depth > 0 }) ?? layout.nodes.first
    }

    private var dagGraphBody: some View {
        let layout = TopologyDagLayout.computeDagLayout(
            for: topology,
            availableWidth: dagContainerWidth,
            markedFalsePositiveIds: localFalsePositiveNodeIds,
            traceFeedbackLookup: traceFeedbackLookup
        )
        let activeFrame = resolveSelectedDagFrame(in: layout)
        let canvasHeight = min(layout.contentSize.height, Self.dagMaxScrollHeight)
        let nodeById = Dictionary(topology.nodes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let hasAnimatedEdge = layout.edges.contains { edge in
            let child = nodeById[edge.toNodeId]
            let isFP = child.map {
                TopologyNodeVisuals.isMarkedFalsePositive(
                    $0,
                    localFalsePositiveNodeIds: localFalsePositiveNodeIds,
                    traceFeedbackLookup: traceFeedbackLookup
                )
            } ?? false
            return TopologyNodeVisuals.shouldFlowEdge(edge, childNode: child, markedFalsePositive: isFP)
        }
        let hasAnimatedNode = layout.nodes.contains { item in
            guard !item.isAggregatedGroup else { return false }
            let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
                item.node,
                localFalsePositiveNodeIds: localFalsePositiveNodeIds,
                traceFeedbackLookup: traceFeedbackLookup
            )
            return TopologyNodeVisuals.motionMode(for: item.node, markedFalsePositive: isFP) != .still
        }
        let shouldAnimateDag = drawerVisible && !reduceMotion && (hasAnimatedEdge || hasAnimatedNode)

        return VStack(alignment: .leading, spacing: 8) {
            ZStack(alignment: .topLeading) {
                Color.clear
                    .frame(height: 0)
                    .background(
                        GeometryReader { proxy in
                            Color.clear.preference(key: TopologyDagWidthKey.self, value: proxy.size.width)
                        }
                    )

                ScrollView([.horizontal, .vertical], showsIndicators: false) {
                    Group {
                        if shouldAnimateDag {
                            TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { timeline in
                                dagGraphContent(
                                    layout: layout,
                                    activeFrame: activeFrame,
                                    nodeById: nodeById,
                                    time: timeline.date.timeIntervalSinceReferenceDate
                                )
                            }
                        } else {
                            dagGraphContent(
                                layout: layout,
                                activeFrame: activeFrame,
                                nodeById: nodeById,
                                time: nil
                            )
                        }
                    }
                    .frame(width: layout.contentSize.width, height: layout.contentSize.height)
                }
                .frame(height: canvasHeight)
            }
            .onPreferenceChange(TopologyDagWidthKey.self) { width in
                guard width > 0, abs(width - dagContainerWidth) >= 1 else { return }
                dagContainerWidth = width
            }
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(Color.black.opacity(0.45))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(PulsePalette.hairline, lineWidth: 0.5)
            )

            if let activeFrame {
                dagBottomInspectorCard(frame: activeFrame)
            }
        }
    }

    private func dagGraphContent(
        layout: TopologyDagLayout,
        activeFrame: TopologyDagNodeFrame?,
        nodeById: [String: AgentTopologyNode],
        time: TimeInterval?
    ) -> some View {
        ZStack(alignment: .topLeading) {
            dagEdgesCanvas(
                edges: layout.edges,
                nodeById: nodeById,
                selectedNodeId: activeFrame?.id,
                time: time
            )
            .frame(width: layout.contentSize.width, height: layout.contentSize.height)
            .allowsHitTesting(false)

            ForEach(Array(layout.nodes.enumerated()), id: \.element.id) { index, item in
                dagNodeCard(
                    item: item,
                    isSelected: activeFrame?.id == item.id,
                    pulseTime: time,
                    phaseOffset: Double(index) * 0.27
                )
                .frame(width: item.frame.width, height: item.frame.height)
                .position(x: item.frame.midX, y: item.frame.midY)
            }
        }
    }

    private func dagEdgesCanvas(
        edges: [TopologyDagEdge],
        nodeById: [String: AgentTopologyNode],
        selectedNodeId: String?,
        time: TimeInterval?
    ) -> some View {
        Canvas { context, _ in
            for (index, edge) in edges.enumerated() {
                let childNode = nodeById[edge.toNodeId]
                let isMarkedFP = childNode.map {
                    TopologyNodeVisuals.isMarkedFalsePositive(
                        $0,
                        localFalsePositiveNodeIds: localFalsePositiveNodeIds,
                        traceFeedbackLookup: traceFeedbackLookup
                    )
                } ?? false
                let isSevere = childNode.map {
                    TopologyNodeVisuals.isSevereAlert($0, markedFalsePositive: isMarkedFP)
                } ?? (edge.childStatus == .failed || edge.childStatus == .stalled)
                let isWarn = childNode.map {
                    TopologyNodeVisuals.isWarning($0, markedFalsePositive: isMarkedFP)
                } ?? (edge.childStatus == .slow || edge.childStatus == .waitingUser)
                let isFlowing = TopologyNodeVisuals.shouldFlowEdge(
                    edge,
                    childNode: childNode,
                    markedFalsePositive: isMarkedFP
                )
                let isHighlighted = selectedNodeId == edge.toNodeId || selectedNodeId == edge.fromNodeId

                let baseColor: Color = {
                    if isSevere {
                        return PulsePalette.coral
                    }
                    if isWarn {
                        return PulsePalette.amber
                    }
                    if edge.childStatus == .running {
                        return PulsePalette.sky
                    }
                    if edge.isCriticalPath {
                        return PulsePalette.emerald.opacity(0.65)
                    }
                    return Color.white.opacity(isHighlighted ? 0.34 : 0.20)
                }()

                var curve = Path()
                curve.move(to: edge.startPoint)
                curve.addCurve(to: edge.endPoint, control1: edge.controlPoint1, control2: edge.controlPoint2)

                if isFlowing {
                    // 1) 柔和底层导轨，保证拓扑路径始终连续可读
                    context.stroke(
                        curve,
                        with: .color(baseColor.opacity(edge.isCriticalPath ? 0.28 : 0.20)),
                        style: StrokeStyle(lineWidth: edge.isCriticalPath ? 1.5 : 1.2, lineCap: .round)
                    )

                    // 2) 流动虚线信号流（dashPhase 随时间稳定推进，从父节点流向子节点）
                    let dashSpeed: Double = isSevere ? 32.0 : (isWarn ? 16.0 : 24.0)
                    let dashPhase: CGFloat = time.map { -CGFloat(($0 * dashSpeed).truncatingRemainder(dividingBy: 15.0)) } ?? 0
                    context.stroke(
                        curve,
                        with: .color(baseColor.opacity(edge.isCriticalPath ? 0.90 : 0.72)),
                        style: StrokeStyle(
                            lineWidth: edge.isCriticalPath ? 1.8 : 1.35,
                            lineCap: .round,
                            dash: [6, 9],
                            dashPhase: dashPhase
                        )
                    )

                    // 3) 沿三次贝塞尔路径滑动的脉冲信号粒子（带极淡拖尾，零模糊光晕）
                    if let time {
                        let travelPeriod: Double = isSevere ? 1.15 : (isWarn ? 2.1 : 1.55)
                        let rawProgress = ((time / travelPeriod) + Double(index) * 0.31).truncatingRemainder(dividingBy: 1.0)
                        let headT = CGFloat(rawProgress < 0 ? rawProgress + 1.0 : rawProgress)
                        let edgeFade = min(1.0, min(headT / 0.14, (1.0 - headT) / 0.14))

                        let tailT = max(0, headT - 0.065)
                        let tailPt = TopologyNodeVisuals.cubicBezierPoint(
                            t: tailT,
                            start: edge.startPoint,
                            control1: edge.controlPoint1,
                            control2: edge.controlPoint2,
                            end: edge.endPoint
                        )
                        let tailRect = CGRect(x: tailPt.x - 1.3, y: tailPt.y - 1.3, width: 2.6, height: 2.6)
                        context.fill(
                            Path(ellipseIn: tailRect),
                            with: .color(baseColor.opacity(0.42 * Double(edgeFade)))
                        )

                        let headPt = TopologyNodeVisuals.cubicBezierPoint(
                            t: headT,
                            start: edge.startPoint,
                            control1: edge.controlPoint1,
                            control2: edge.controlPoint2,
                            end: edge.endPoint
                        )
                        let headRect = CGRect(x: headPt.x - 2.0, y: headPt.y - 2.0, width: 4.0, height: 4.0)
                        context.fill(
                            Path(ellipseIn: headRect),
                            with: .color(baseColor.opacity(0.96 * Double(edgeFade)))
                        )
                    }
                } else {
                    context.stroke(
                        curve,
                        with: .color(baseColor),
                        style: StrokeStyle(
                            lineWidth: edge.isCriticalPath ? 1.55 : 1.15,
                            lineCap: .round
                        )
                    )
                }

                // 4) 起止端口精密锚点，让连线干脆贴合卡片边缘
                let portOpacity = isFlowing ? 0.85 : (isHighlighted ? 0.55 : 0.35)
                let startPort = CGRect(x: edge.startPoint.x - 1.75, y: edge.startPoint.y - 1.75, width: 3.5, height: 3.5)
                let endPort = CGRect(x: edge.endPoint.x - 1.75, y: edge.endPoint.y - 1.75, width: 3.5, height: 3.5)
                context.fill(Path(ellipseIn: startPort), with: .color(baseColor.opacity(portOpacity)))
                context.fill(Path(ellipseIn: endPort), with: .color(baseColor.opacity(portOpacity)))
            }
        }
    }

    private func dagNodeCard(
        item: TopologyDagNodeFrame,
        isSelected: Bool,
        pulseTime: TimeInterval? = nil,
        phaseOffset: Double = 0
    ) -> some View {
        let node = item.node
        let isAggregated = item.isAggregatedGroup
        let isMarkedFP = !isAggregated && TopologyNodeVisuals.isMarkedFalsePositive(
            node,
            localFalsePositiveNodeIds: localFalsePositiveNodeIds,
            traceFeedbackLookup: traceFeedbackLookup
        )
        let accent = isAggregated
            ? PulsePalette.emerald
            : TopologyNodeVisuals.accentColor(for: node, markedFalsePositive: isMarkedFP)
        let motion = isAggregated
            ? .still
            : TopologyNodeVisuals.motionMode(for: node, markedFalsePositive: isMarkedFP)
        let hasWarning = !isAggregated && (
            TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isMarkedFP)
                || TopologyNodeVisuals.isWarning(node, markedFalsePositive: isMarkedFP)
        )
        let borderColor: Color = isSelected
            ? PulsePalette.sky
            : (hasWarning ? accent.opacity(0.75) : Color.white.opacity(0.12))
        let fillColor: Color = isSelected
            ? PulsePalette.sky.opacity(0.12)
            : Color.white.opacity(0.045)
        let subtitleText: String = {
            if isAggregated {
                return TopologyNodeVisuals.formatAggregatedSummarySubtitle(for: item.aggregatedHealthyNodes)
            }
            let durationText = WaveSubtasksSection.formatCompactTopologyDuration(node.attribution.elapsedMs)
            let sharePct = Int((min(1.0, max(0.0, node.attribution.durationShare)) * 100.0).rounded())
            return node.depth > 0 ? "\(durationText) · \(sharePct)%" : durationText
        }()

        return Button {
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                selectedDagNodeId = item.id
            }
            if !isAggregated {
                prefetchTraceDetailIfNeeded(for: node.id)
            }
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 5) {
                    TopologyPulseIndicator(
                        color: accent,
                        coreDiameter: 5.5,
                        maxRingDiameter: 11,
                        motionMode: motion,
                        time: pulseTime,
                        phaseOffset: phaseOffset,
                        hollow: !isAggregated && node.status == .aborted
                    )
                    .frame(width: 9, height: 9, alignment: .center)

                    Text(readableWaveText(node.label) ?? node.label)
                        .font(NotchTypography.rowPrimaryStrong)
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Text(subtitleText)
                    .font(NotchTypography.rowSecondaryMono)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(1)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(fillColor)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .stroke(borderColor, lineWidth: isSelected ? 1.5 : 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    @ViewBuilder
    private func dagBottomInspectorCard(frame: TopologyDagNodeFrame) -> some View {
        if frame.isAggregatedGroup {
            dagAggregatedGroupInspectorCard(nodes: frame.aggregatedHealthyNodes)
        } else {
            dagBottomInspectorCard(node: frame.node)
        }
    }

    private func dagAggregatedGroupInspectorCard(nodes: [AgentTopologyNode]) -> some View {
        let previewNodes = Array(nodes.prefix(5))
        let summarySubtitle = TopologyNodeVisuals.formatAggregatedSummarySubtitle(for: nodes)

        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .center, spacing: 6) {
                Circle()
                    .fill(PulsePalette.emerald)
                    .frame(width: 6, height: 6)

                Text("已完成 ×\(nodes.count)")
                    .font(NotchTypography.rowPrimaryStrong)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)

                Spacer(minLength: 6)

                if !summarySubtitle.isEmpty {
                    Text(summarySubtitle)
                        .font(NotchTypography.microBadgeMono)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .lineLimit(1)
                        .fixedSize()
                }
            }

            VStack(alignment: .leading, spacing: 3) {
                ForEach(previewNodes) { child in
                    HStack(alignment: .center, spacing: 6) {
                        Image(systemName: "checkmark")
                            .font(.system(size: 8.5, weight: .semibold))
                            .foregroundStyle(PulsePalette.mutedSage)
                            .frame(width: 10, alignment: .center)

                        Text(readableWaveText(child.label) ?? child.label)
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.bodyText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        Text(WaveSubtasksSection.formatCompactTopologyDuration(child.attribution.elapsedMs))
                            .font(NotchTypography.microBadgeMono)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.metaText)
                            .fixedSize()
                    }
                }
            }

            if nodes.count > 5 {
                Text("等共 \(nodes.count) 项")
                    .font(NotchTypography.microBadge)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.white.opacity(0.035))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(PulsePalette.hairline, lineWidth: 0.5)
        )
    }

    private func dagBottomInspectorCard(node: AgentTopologyNode) -> some View {
        let isMarkedFP = TopologyNodeVisuals.isMarkedFalsePositive(
            node,
            localFalsePositiveNodeIds: localFalsePositiveNodeIds,
            traceFeedbackLookup: traceFeedbackLookup
        )
        let accent = TopologyNodeVisuals.accentColor(for: node, markedFalsePositive: isMarkedFP)
        let traceId = TopologyNodeVisuals.trimmedTraceId(for: node)
        let hasRemediation = !isMarkedFP && WaveSubtasksSection.shouldShowRemediationAction(for: node)
        let prompt = node.remediationPrompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let reason = TopologyNodeVisuals.primaryReasonText(for: node) ?? "运行正常"
        let filesSummary = formatFilesLine(node)
        let isEvidenceOpen = expandedEvidenceNodeIds.contains(node.id)
        let metricBadge = TopologyNodeVisuals.formatInspectorMetrics(node.attribution, depth: node.depth)

        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .center, spacing: 6) {
                Circle()
                    .fill(accent)
                    .frame(width: 6, height: 6)

                Text(readableWaveText(node.label) ?? node.label)
                    .font(NotchTypography.rowPrimaryStrong)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)

                TopologyNodeVisuals.statusPills(for: node, markedFalsePositive: isMarkedFP)

                Spacer(minLength: 6)

                Text(metricBadge)
                    .font(NotchTypography.microBadgeMono)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                    .lineLimit(1)
                    .fixedSize()
            }

            Text(reason)
                .font(NotchTypography.rowSecondaryRegular)
                .foregroundStyle(PulsePalette.secondaryText)
                .lineLimit(2)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)

            if let filesSummary {
                Text("改动：\(filesSummary)")
                    .font(NotchTypography.microBadgeMono)
                    .foregroundStyle(PulsePalette.metaText)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            if isEvidenceOpen, let traceId {
                traceEvidenceBlock(node: node, traceId: traceId, isMarkedFP: isMarkedFP)
            }

            if traceId != nil || (hasRemediation && !prompt.isEmpty) {
                HStack(spacing: 6) {
                    Spacer(minLength: 0)

                    if let traceId {
                        evidenceToggleButton(nodeId: node.id, traceId: traceId, isOpen: isEvidenceOpen)
                        if !isMarkedFP {
                            markFalsePositiveButton(nodeId: node.id, traceId: traceId)
                        }
                    }

                    if hasRemediation && !prompt.isEmpty {
                        copyRemediationButton(nodeId: node.id, prompt: prompt, label: "复制纠偏")
                    }
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.white.opacity(0.035))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(PulsePalette.hairline, lineWidth: 0.5)
        )
    }

    // MARK: - 4. 极简图例底栏

    private var legendFooter: some View {
        let foldableCount = collapsedFoldableCount
        return HStack(spacing: 10) {
            HStack(spacing: 4) {
                RoundedRectangle(cornerRadius: 1, style: .continuous)
                    .fill(PulsePalette.sky)
                    .frame(width: 10, height: 2)
                Text("关键路径")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.metaText)
            }

            HStack(spacing: 4) {
                RoundedRectangle(cornerRadius: 1, style: .continuous)
                    .fill(PulsePalette.amber)
                    .frame(width: 10, height: 2)
                Text("瓶颈·待复核")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.metaText)
            }

            HStack(spacing: 4) {
                RoundedRectangle(cornerRadius: 1, style: .continuous)
                    .fill(PulsePalette.coral)
                    .frame(width: 10, height: 2)
                Text("撞车·卡住")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.metaText)
            }

            Spacer(minLength: 4)

            if mode == .tree && foldableCount > 0 {
                Button {
                    withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                        showAllCompletedInTree.toggle()
                    }
                } label: {
                    Text(showAllCompletedInTree ? "折叠已完成" : "展开全部 \(foldableCount) 项")
                        .font(NotchTypography.microBadgeMedium)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.sky)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.sky.opacity(0.12))
                        )
                        .contentShape(Capsule(style: .continuous))
                        .fixedSize()
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
            } else {
                Text(mode == .tree ? "点击单行查详情 · Esc 返回" : "点击节点切换详情 · Esc 返回")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.tertiaryText)
                    .lineLimit(1)
            }
        }
        .padding(.top, 6)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(PulsePalette.hairline)
                .frame(height: 0.5)
        }
    }

    // MARK: - 5. 依据抽屉、误报与复制纠偏按钮

    @ViewBuilder
    private func traceEvidenceBlock(node: AgentTopologyNode, traceId: String, isMarkedFP: Bool) -> some View {
        let detail = traceDetailLookup?(traceId)
        let isLoading = traceLoadingLookup?(traceId) ?? false

        VStack(alignment: .leading, spacing: 3) {
            if let detail {
                let ruleText = detail.ruleId.trimmingCharacters(in: .whitespacesAndNewlines)
                let summaryText = detail.evidence.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                if !ruleText.isEmpty || !summaryText.isEmpty {
                    Text([ruleText, summaryText].filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(NotchTypography.rowSecondaryRegular)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let files = detail.evidence.affectedFiles, !files.isEmpty {
                    let names = files.prefix(3).map { URL(fileURLWithPath: $0).lastPathComponent }
                    Text("涉及：\(names.joined(separator: ", "))")
                        .font(NotchTypography.microBadgeMono)
                        .foregroundStyle(PulsePalette.metaText)
                        .lineLimit(1)
                }
            } else if isLoading {
                Text("正在读取判定依据…")
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(PulsePalette.metaText)
            } else {
                let fallback = node.reconciliation.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                Text(fallback.isEmpty ? "暂无更多证据详情" : fallback)
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(2)
            }

            if isMarkedFP {
                Text("已标记为误报")
                    .font(NotchTypography.microBadgeMedium)
                    .foregroundStyle(PulsePalette.mutedSage)
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color.white.opacity(0.03))
        )
    }

    private func evidenceToggleButton(nodeId: String, traceId: String, isOpen: Bool) -> some View {
        Button {
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                if isOpen {
                    expandedEvidenceNodeIds.remove(nodeId)
                } else {
                    expandedEvidenceNodeIds.insert(nodeId)
                }
            }
            if !isOpen, traceDetailLookup?(traceId) == nil {
                onFetchTraceDetail?(traceId)
            }
        } label: {
            HStack(spacing: 3) {
                Image(systemName: isOpen ? "chevron.up" : "doc.text.magnifyingglass")
                    .font(.system(size: 9, weight: .medium))
                Text("依据")
                    .font(NotchTypography.microBadgeMedium)
            }
            .foregroundStyle(isOpen ? PulsePalette.primaryText : PulsePalette.secondaryText)
            .padding(.horizontal, 7)
            .frame(height: 22)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(isOpen ? 0.10 : 0.06))
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    private func markFalsePositiveButton(nodeId: String, traceId: String) -> some View {
        Button {
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                localFalsePositiveNodeIds.insert(nodeId)
                expandedEvidenceNodeIds.remove(nodeId)
            }
            onSubmitTraceFeedback?(traceId, "false_positive")
        } label: {
            Text("标为误报")
                .font(NotchTypography.microBadgeMedium)
                .foregroundStyle(PulsePalette.secondaryText)
                .padding(.horizontal, 7)
                .frame(height: 22)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.white.opacity(0.07))
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    private func copyRemediationButton(nodeId: String, prompt: String, label: String) -> some View {
        let isCopied = copiedNodeId == nodeId
        return Button {
            triggerCopyRemediation(nodeId: nodeId, prompt: prompt)
        } label: {
            HStack(spacing: 3) {
                Image(systemName: isCopied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 9, weight: .semibold))
                Text(isCopied ? "已复制" : label)
                    .font(NotchTypography.microBadgeMedium)
            }
            .foregroundStyle(isCopied ? PulsePalette.emerald : PulsePalette.amber)
            .padding(.horizontal, 8)
            .frame(height: 22)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill((isCopied ? PulsePalette.emerald : PulsePalette.amber).opacity(0.18))
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    // MARK: - Helpers

    private func formatFilesLine(_ node: AgentTopologyNode) -> String? {
        let files = (node.conflictingFiles ?? []).isEmpty ? node.touchedFiles : (node.conflictingFiles ?? []) + node.touchedFiles
        var uniqueNames: [String] = []
        var seen: Set<String> = []
        for path in files {
            let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            let name = URL(fileURLWithPath: trimmed).lastPathComponent
            let display = name.isEmpty ? trimmed : name
            if seen.insert(display).inserted {
                uniqueNames.append(display)
            }
        }
        guard !uniqueNames.isEmpty else { return nil }
        let prefix = uniqueNames.prefix(3).joined(separator: " · ")
        if uniqueNames.count > 3 {
            return "\(prefix) 等 \(uniqueNames.count) 项"
        }
        return prefix
    }

    private func prefetchTraceDetailIfNeeded(for nodeId: String?) {
        guard let nodeId,
              let node = topology.nodes.first(where: { $0.id == nodeId }),
              let traceId = TopologyNodeVisuals.trimmedTraceId(for: node),
              traceDetailLookup?(traceId) == nil else {
            return
        }
        onFetchTraceDetail?(traceId)
    }

    private func triggerCopyRemediation(nodeId: String, prompt: String) {
        if let onCopyRemediation {
            onCopyRemediation(prompt)
        } else {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(prompt, forType: .string)
        }
        copiedNodeId = nodeId
        copyResetTask?.cancel()
        copyResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            guard !Task.isCancelled else { return }
            if copiedNodeId == nodeId {
                copiedNodeId = nil
            }
        }
    }

    private func installEscMonitorIfNeeded() {
        guard escKeyMonitor == nil else { return }
        escKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { event in
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            guard flags.isEmpty, event.keyCode == 53 else { return event }
            let isEditingText = event.window?.firstResponder is NSTextView || event.window?.firstResponder is NSTextField
            guard !isEditingText else { return event }
            MainActor.assumeIsolated {
                onBack()
            }
            return nil
        }
    }

    private func removeEscMonitor() {
        if let escKeyMonitor {
            NSEvent.removeMonitor(escKeyMonitor)
            self.escKeyMonitor = nil
        }
    }
}
