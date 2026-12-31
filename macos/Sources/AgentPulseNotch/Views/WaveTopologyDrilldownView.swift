import SwiftUI
import Foundation
import AppKit

// ============================================================================
// WaveTopologyDrilldownView — 极简 OLED 岛内原地因果拓扑切面
//
// 设计原则：
// 1. 0 额外弹窗：完全渲染在 WaveCard 原卡片容器内部，由 `‹` 返回按钮或 `Esc` 秒回主卡；
// 2. 零重叠单通实色树轨：使用 100% 不透明色单次描边绘制（杜绝半透明节点叠深），
//    混合运行态仅高亮当前执行分支及至其活跃子步骤的连续路径，告警态仅高亮告警分支；
// 3. 零徽章噪声 & 状态驱动渐进折叠：运行中自动展开 1–3 条真实子步骤，已收口/告警自动收起为
//    1 行结论；点击可展开完整轨迹与轻量操作按钮（依据 / 标为误报 / 复制纠偏）；
// 4. macOS 26 避坑：严禁 `.blur(` / `.compositingGroup()` / `.transition(.move(edge: .top))` /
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
    static let dagMaxScrollHeight: CGFloat = 268

    let nodes: [TopologyDagNodeFrame]
    let edges: [TopologyDagEdge]
    let contentSize: CGSize

    /// 按 depth 分层横向排列并计算节点矩形与三次贝塞尔控制点。
    /// DAG 视图始终 1:1 完整展开所有真实节点与边，绝不合并/折叠兄弟节点，并按 DFS 父序分组以减少连线交叉。
    static func computeDagLayout(
        for topology: AgentTopologyTree,
        availableWidth: CGFloat,
        healthyLeafCollapseThreshold: Int = 0,
        markedFalsePositiveIds: Set<String> = [],
        traceFeedbackLookup: ((String) -> String?)? = nil
    ) -> TopologyDagLayout {
        _ = healthyLeafCollapseThreshold
        _ = markedFalsePositiveIds
        _ = traceFeedbackLookup

        guard !topology.nodes.isEmpty else {
            return TopologyDagLayout(nodes: [], edges: [], contentSize: .zero)
        }

        let nodeById = Dictionary(topology.nodes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var rawChildrenByParent: [String: [AgentTopologyNode]] = [:]
        var roots: [AgentTopologyNode] = []
        for node in topology.nodes {
            if let parentId = node.parentId,
               parentId != node.id,
               nodeById[parentId] != nil {
                rawChildrenByParent[parentId, default: []].append(node)
            } else {
                roots.append(node)
            }
        }

        // 计算确定性 DFS 前序排名，保证同父兄弟在各 depth 列内紧邻且顺序跟随父节点，避免多父/嵌套 DAG 无谓交叉。
        var dfsOrderById: [String: Int] = [:]
        dfsOrderById.reserveCapacity(topology.nodes.count)
        var nextOrder = 0
        func assignDfsOrder(_ node: AgentTopologyNode) {
            guard dfsOrderById[node.id] == nil else { return }
            dfsOrderById[node.id] = nextOrder
            nextOrder += 1
            for child in rawChildrenByParent[node.id] ?? [] {
                assignDfsOrder(child)
            }
        }
        for root in roots {
            assignDfsOrder(root)
        }
        // 兜底覆盖任何环状未访问节点，确保 topology.nodes 100% 出现。
        for node in topology.nodes where dfsOrderById[node.id] == nil {
            assignDfsOrder(node)
        }

        let effectiveWidth = max(320, availableWidth)
        var groupedByDepth: [Int: [AgentTopologyNode]] = [:]
        for node in topology.nodes {
            groupedByDepth[max(0, node.depth), default: []].append(node)
        }
        let sortedDepths = groupedByDepth.keys.sorted()
        for depth in sortedDepths {
            groupedByDepth[depth]?.sort { lhs, rhs in
                (dfsOrderById[lhs.id] ?? Int.max) < (dfsOrderById[rhs.id] ?? Int.max)
            }
        }

        let colCount = max(1, sortedDepths.count)
        let maxRows = sortedDepths.map { groupedByDepth[$0]?.count ?? 0 }.max() ?? 1

        let padX: CGFloat = 12
        let padY: CGFloat
        let nodeH: CGFloat
        let rowGap: CGFloat
        if maxRows >= 6 {
            nodeH = 34
            rowGap = 6
            padY = 10
        } else if maxRows >= 4 {
            nodeH = 36
            rowGap = 7
            padY = 11
        } else if maxRows <= 2 {
            nodeH = 40
            rowGap = 12
            padY = 14
        } else {
            nodeH = 38
            rowGap = 9
            padY = 12
        }
        let innerWidth = max(296, effectiveWidth - padX * 2)

        let colGap: CGFloat
        let colWidths: [CGFloat]
        if colCount == 1 {
            colGap = 0
            colWidths = [min(300, max(180, innerWidth * 0.62))]
        } else if colCount == 2 {
            colGap = max(36, min(56, innerWidth * 0.11))
            let usable = max(260, innerWidth - colGap)
            let leftW = min(188, max(136, floor(usable * 0.37)))
            let rightW = max(156, usable - leftW)
            colWidths = [leftW, rightW]
        } else {
            colGap = colCount == 3 ? max(24, min(36, floor(innerWidth * 0.065))) : 24
            let totalGaps = CGFloat(colCount - 1) * colGap
            let fitWidth = floor((innerWidth - totalGaps) / CGFloat(colCount))
            let uniformWidth = fitWidth >= 124 ? fitWidth : 132
            colWidths = Array(repeating: uniformWidth, count: colCount)
        }

        let contentHeight = max(124, CGFloat(maxRows) * nodeH + CGFloat(max(0, maxRows - 1)) * rowGap + padY * 2)
        let graphSpanWidth = colWidths.reduce(0, +) + CGFloat(max(0, colCount - 1)) * colGap
        let contentWidth = max(effectiveWidth, padX * 2 + graphSpanWidth)
        let startXOffset = colCount == 1
            ? max(padX, (contentWidth - graphSpanWidth) / 2)
            : max(padX, floor((contentWidth - graphSpanWidth) / 2))

        var colOriginX: [CGFloat] = []
        colOriginX.reserveCapacity(colCount)
        var cursorX = startXOffset
        for idx in 0..<colCount {
            colOriginX.append(cursorX)
            cursorX += colWidths[idx] + colGap
        }

        var nodeFrames: [TopologyDagNodeFrame] = []
        nodeFrames.reserveCapacity(topology.nodes.count)
        var frameById: [String: CGRect] = [:]

        for (colIndex, depth) in sortedDepths.enumerated() {
            let list = groupedByDepth[depth] ?? []
            let columnHeight = CGFloat(list.count) * nodeH + CGFloat(max(0, list.count - 1)) * rowGap
            let startY = (contentHeight - columnHeight) / 2
            let x = colOriginX[colIndex]
            let width = colWidths[colIndex]

            for (rowIndex, node) in list.enumerated() {
                let y = startY + CGFloat(rowIndex) * (nodeH + rowGap)
                let rect = CGRect(x: x, y: y, width: width, height: nodeH)
                nodeFrames.append(
                    TopologyDagNodeFrame(
                        id: node.id,
                        node: node,
                        frame: rect,
                        aggregatedHealthyNodes: []
                    )
                )
                frameById[node.id] = rect
            }
        }

        // 按子节点最终 vertical 位置（midY）排序同父扇出端口，保证父节点右侧起连线互不交叉。
        var childIdsByParent: [String: [String]] = [:]
        for frame in nodeFrames {
            let node = frame.node
            guard let parentId = node.parentId,
                  parentId != node.id,
                  frameById[parentId] != nil,
                  frameById[node.id] != nil else {
                continue
            }
            childIdsByParent[parentId, default: []].append(node.id)
        }
        for parentId in childIdsByParent.keys {
            childIdsByParent[parentId]?.sort { lhsId, rhsId in
                let lhsY = frameById[lhsId]?.midY ?? 0
                let rhsY = frameById[rhsId]?.midY ?? 0
                if lhsY != rhsY { return lhsY < rhsY }
                return (dfsOrderById[lhsId] ?? Int.max) < (dfsOrderById[rhsId] ?? Int.max)
            }
        }

        var edges: [TopologyDagEdge] = []
        edges.reserveCapacity(max(0, nodeFrames.count - 1))
        for frame in nodeFrames {
            let node = frame.node
            guard let parentId = node.parentId,
                  parentId != node.id,
                  let parentRect = frameById[parentId],
                  let childRect = frameById[node.id] else {
                continue
            }
            let siblings = childIdsByParent[parentId] ?? [node.id]
            let siblingRank = siblings.firstIndex(of: node.id) ?? 0
            let siblingCount = siblings.count
            let spreadStep: CGFloat = siblingCount > 1
                ? min(7.0, (parentRect.height * 0.58) / CGFloat(siblingCount - 1))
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

    static func isNodeFinished(_ node: AgentTopologyNode, waveIsRunning: Bool) -> Bool {
        node.status == .done || !waveIsRunning
    }

    static func isSevereAlert(_ node: AgentTopologyNode, markedFalsePositive: Bool = false) -> Bool {
        guard !markedFalsePositive else { return false }
        return node.status == .stalled
            || node.status == .failed
            || hasConflict(node)
            || node.reconciliation.verdict == .failingClaim
            || node.health == .alert
    }

    static func isWarning(_ node: AgentTopologyNode, markedFalsePositive: Bool = false, waveIsRunning: Bool = true) -> Bool {
        guard !markedFalsePositive else { return false }
        let isFinished = isNodeFinished(node, waveIsRunning: waveIsRunning)
        if isFinished {
            return node.reconciliation.verdict == .unverifiedClaim
                || (node.health == .watch && !node.attribution.isBottleneck && node.status != .slow && node.status != .done)
        }
        return node.attribution.isBottleneck
            || node.status == .slow
            || node.status == .waitingUser
            || node.reconciliation.verdict == .unverifiedClaim
            || node.health == .watch
    }

    static func accentColor(for node: AgentTopologyNode, markedFalsePositive: Bool = false, waveIsRunning: Bool = true) -> Color {
        if isSevereAlert(node, markedFalsePositive: markedFalsePositive) {
            return PulsePalette.coral
        }
        if isWarning(node, markedFalsePositive: markedFalsePositive, waveIsRunning: waveIsRunning) {
            return PulsePalette.amber
        }
        if node.status == .running && waveIsRunning {
            return PulsePalette.sky
        }
        if node.status == .aborted {
            return PulsePalette.metaText
        }
        return PulsePalette.emerald
    }

    static func motionMode(for node: AgentTopologyNode, markedFalsePositive: Bool = false, waveIsRunning: Bool = true) -> NodeMotionMode {
        if isNodeFinished(node, waveIsRunning: waveIsRunning) {
            return .still
        }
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

    static func shortStatusLabel(for node: AgentTopologyNode, markedFalsePositive: Bool = false, waveIsRunning: Bool = true) -> String {
        let isFinished = isNodeFinished(node, waveIsRunning: waveIsRunning)
        if isSevereAlert(node, markedFalsePositive: markedFalsePositive) {
            if hasConflict(node) { return "撞车" }
            if node.status == .stalled { return "卡住" }
            if node.reconciliation.verdict == .failingClaim { return "校验失败" }
            return "失败"
        }
        if !markedFalsePositive {
            if !isFinished && node.status == .waitingUser { return "待确认" }
            if !isFinished && node.status == .slow { return "变慢" }
            if node.reconciliation.verdict == .unverifiedClaim { return "未验真" }
            if !isFinished && node.attribution.isBottleneck { return "拖慢" }
        }
        switch node.status {
        case .running:
            return waveIsRunning ? "运行中" : "已完成"
        case .aborted:
            return "已中止"
        case .done:
            return "已完成"
        case .stalled:
            return "已标误报"
        case .failed:
            return "失败"
        case .slow:
            return isFinished ? "已完成" : "变慢"
        case .waitingUser:
            return isFinished ? "已完成" : "待确认"
        }
    }

    static func criticalBranchColor(for node: AgentTopologyNode, markedFalsePositive: Bool = false, waveIsRunning: Bool = true) -> Color {
        if isSevereAlert(node, markedFalsePositive: markedFalsePositive) {
            return PulsePalette.coral
        }
        if isWarning(node, markedFalsePositive: markedFalsePositive, waveIsRunning: waveIsRunning) {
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

    /// 计算整张 DAG 中应流动的边集合（支持深层子树活跃向上因果传播 + 主控汇总验真期保活）。
    static func computeFlowingEdgeState(
        for topology: AgentTopologyTree,
        edges: [TopologyDagEdge],
        waveIsRunning: Bool,
        localFalsePositiveNodeIds: Set<String> = [],
        traceFeedbackLookup: ((String) -> String?)? = nil
    ) -> (flowingEdgeIds: Set<String>, synthesisEdgeIds: Set<String>) {
        guard !edges.isEmpty else { return ([], []) }

        let nodeById = Dictionary(topology.nodes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var activeSubtreeNodeIds: Set<String> = []

        for node in topology.nodes {
            let isFP = isMarkedFalsePositive(
                node,
                localFalsePositiveNodeIds: localFalsePositiveNodeIds,
                traceFeedbackLookup: traceFeedbackLookup
            )
            let isDirectlyActive = node.status == .running
                || node.status == .slow
                || node.status == .waitingUser
                || (!isFP && (node.status == .stalled || hasConflict(node)))
            guard isDirectlyActive else { continue }

            var currentId: String? = node.id
            var visited: Set<String> = []
            while let cid = currentId, visited.insert(cid).inserted {
                activeSubtreeNodeIds.insert(cid)
                currentId = nodeById[cid]?.parentId
            }
        }

        var flowingEdgeIds: Set<String> = []
        for edge in edges {
            if activeSubtreeNodeIds.contains(edge.toNodeId) {
                flowingEdgeIds.insert(edge.id)
            } else if nodeById[edge.toNodeId] == nil,
                      shouldFlowEdge(edge, childNode: nil) {
                flowingEdgeIds.insert(edge.id)
            }
        }

        var synthesisEdgeIds: Set<String> = []
        let rootNode = nodeById[topology.rootNodeId] ?? topology.nodes.first(where: { $0.depth == 0 })
        if flowingEdgeIds.isEmpty, waveIsRunning, let rootNode, rootNode.status == .running {
            let rootEdges = edges.filter { $0.fromNodeId == rootNode.id }
            let criticalRootEdges = rootEdges.filter(\.isCriticalPath)
            if !criticalRootEdges.isEmpty {
                for edge in criticalRootEdges {
                    synthesisEdgeIds.insert(edge.id)
                    flowingEdgeIds.insert(edge.id)
                }
            } else if let recentEdge = rootEdges.max(by: { lhs, rhs in
                let leftTs = nodeById[lhs.toNodeId].map { $0.endedAt ?? $0.startedAt } ?? 0
                let rightTs = nodeById[rhs.toNodeId].map { $0.endedAt ?? $0.startedAt } ?? 0
                return leftTs < rightTs
            }) {
                synthesisEdgeIds.insert(recentEdge.id)
                flowingEdgeIds.insert(recentEdge.id)
            }
        }

        return (flowingEdgeIds, synthesisEdgeIds)
    }

    /// 返回从主控（根）到目标节点的有序因果边链路。
    static func causalPathEdges(
        to targetNodeId: String?,
        in edges: [TopologyDagEdge]
    ) -> [TopologyDagEdge] {
        guard let targetNodeId else { return [] }
        var incomingByTarget: [String: TopologyDagEdge] = [:]
        incomingByTarget.reserveCapacity(edges.count)
        for edge in edges where incomingByTarget[edge.toNodeId] == nil {
            incomingByTarget[edge.toNodeId] = edge
        }

        var reversedPath: [TopologyDagEdge] = []
        var currentId = targetNodeId
        var visited: Set<String> = []
        while visited.insert(currentId).inserted, let edge = incomingByTarget[currentId] {
            reversedPath.append(edge)
            currentId = edge.fromNodeId
        }
        return reversedPath.reversed()
    }

    /// 客户端兜底标题区分：若同父级兄弟节点 label 完全相同，结合 taskSnippet 剥离公共前缀后的差异段展示。
    static func displayLabel(for node: AgentTopologyNode, in nodes: [AgentTopologyNode]) -> String {
        let baseLabel = readableWaveText(node.label) ?? node.label
        let collidingSiblings = nodes.filter { sibling in
            sibling.id != node.id
                && sibling.parentId == node.parentId
                && (readableWaveText(sibling.label) ?? sibling.label) == baseLabel
        }
        guard !collidingSiblings.isEmpty else { return baseLabel }

        func cleanSnippet(_ target: AgentTopologyNode) -> String? {
            guard let raw = target.taskSnippet else { return nil }
            let text = (readableWaveText(raw) ?? raw).trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? nil : text
        }

        guard let mySnippet = cleanSnippet(node) else { return baseLabel }
        let otherSnippets = collidingSiblings.compactMap(cleanSnippet)
        guard !otherSnippets.isEmpty else {
            return baseLabel.count <= 8 ? "\(baseLabel) · \(mySnippet)" : mySnippet
        }

        var prefixChars = Array(mySnippet)
        for other in otherSnippets {
            let otherChars = Array(other)
            let commonCount = zip(prefixChars, otherChars).prefix(while: { $0 == $1 }).count
            if commonCount < prefixChars.count {
                prefixChars = Array(prefixChars.prefix(commonCount))
            }
            if prefixChars.isEmpty { break }
        }

        func isAsciiAlnum(_ ch: Character) -> Bool {
            guard let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { return false }
            return (scalar.value >= 48 && scalar.value <= 57)
                || (scalar.value >= 65 && scalar.value <= 90)
                || (scalar.value >= 97 && scalar.value <= 122)
        }

        if let lastPrefixChar = prefixChars.last, isAsciiAlnum(lastPrefixChar) {
            let allSnippets = [mySnippet] + otherSnippets
            let cutsMidWord = allSnippets.contains { snippet in
                let chars = Array(snippet)
                return chars.count > prefixChars.count && isAsciiAlnum(chars[prefixChars.count])
            }
            if cutsMidWord {
                while let tail = prefixChars.last, isAsciiAlnum(tail) {
                    prefixChars.removeLast()
                }
            }
        }

        let commonPrefix = String(prefixChars)
        let rawSuffix = mySnippet.hasPrefix(commonPrefix)
            ? String(mySnippet.dropFirst(commonPrefix.count))
            : mySnippet
        let trimSet = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ":：-—·•,，.。;；、!！?？"))
        let trimmedSuffix = rawSuffix.trimmingCharacters(in: trimSet)
        let diff = trimmedSuffix.isEmpty ? mySnippet : trimmedSuffix

        if diff.hasPrefix(baseLabel) {
            return diff
        }
        if baseLabel.count <= 8 {
            return "\(baseLabel) · \(diff)"
        }
        if diff.count >= 4 {
            return diff
        }
        return "\(baseLabel.prefix(6))… · \(diff)"
    }

    /// Inspector 顶栏去重指标串联（耗时 · 占比 · Token · 费用，每项最多展示一次）。
    static func formatInspectorMetrics(_ attribution: AgentTopologyNodeAttribution, depth: Int) -> String {
        var parts: [String] = [WaveSubtasksSection.formatCompactTopologyDuration(attribution.elapsedMs)]
        if depth > 0, attribution.durationShare >= 0.15 {
            let pct = Int((min(1.0, max(0.0, attribution.durationShare)) * 100.0).rounded())
            parts.append("\(pct)%")
        }
        if let tokens = attribution.totalTokens, tokens >= 1000 {
            if tokens >= 1_000_000_000 {
                parts.append(String(format: "%.1fB", Double(tokens) / 1_000_000_000.0))
            } else if tokens >= 1_000_000 {
                parts.append(String(format: "%.1fM", Double(tokens) / 1_000_000.0))
            } else {
                parts.append("\(Int((Double(tokens) / 1000.0).rounded()))K")
            }
        }
        if let cost = attribution.estimatedCostUsd, cost.isFinite, cost >= 0.05 {
            parts.append(String(format: "$%.1f", cost))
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
        if totalTokens >= 1_000_000_000 {
            parts.append(String(format: "%.1fB", Double(totalTokens) / 1_000_000_000.0))
        } else if totalTokens >= 1_000_000 {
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
            if tokens >= 1_000_000_000 {
                parts.append(String(format: "%.1fB", Double(tokens) / 1_000_000_000.0))
            } else if tokens >= 1_000_000 {
                parts.append(String(format: "%.1fM", Double(tokens) / 1_000_000.0))
            } else {
                parts.append("\(Int((Double(tokens) / 1000.0).rounded()))K")
            }
        }
        if let cost = attribution.estimatedCostUsd, cost.isFinite, cost >= 0.05 {
            parts.append(String(format: "$%.1f", cost))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    @ViewBuilder
    static func statusGlyph(
        for node: AgentTopologyNode,
        markedFalsePositive: Bool = false,
        animated: Bool = false,
        phaseOffset: Double = 0,
        waveIsRunning: Bool = true
    ) -> some View {
        let isFinished = isNodeFinished(node, waveIsRunning: waveIsRunning)
        let motion = motionMode(for: node, markedFalsePositive: markedFalsePositive, waveIsRunning: waveIsRunning)
        if !markedFalsePositive && (node.status == .stalled || node.status == .failed || node.reconciliation.verdict == .failingClaim || hasConflict(node) || node.health == .alert) {
            TopologyPulseIndicator(
                color: PulsePalette.coral,
                coreDiameter: 5.5,
                maxRingDiameter: 11.5,
                motionMode: motion,
                animated: animated && !isFinished,
                phaseOffset: phaseOffset,
                hollow: false
            )
            .frame(width: 10, height: 10, alignment: .center)
        } else if !markedFalsePositive && !isFinished && (node.status == .slow || node.status == .waitingUser || node.reconciliation.verdict == .unverifiedClaim || node.health == .watch) {
            TopologyPulseIndicator(
                color: PulsePalette.amber,
                coreDiameter: 5.5,
                maxRingDiameter: 11,
                motionMode: motion,
                animated: animated,
                phaseOffset: phaseOffset,
                hollow: false
            )
            .frame(width: 10, height: 10, alignment: .center)
        } else if node.status == .running && waveIsRunning {
            TopologyPulseIndicator(
                color: PulsePalette.sky,
                coreDiameter: 5.5,
                maxRingDiameter: 11.5,
                motionMode: .runningPulse,
                animated: animated,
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
                animated: false,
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
    static func statusPills(
        for node: AgentTopologyNode,
        markedFalsePositive: Bool = false,
        waveIsRunning: Bool = true
    ) -> some View {
        let isFinished = isNodeFinished(node, waveIsRunning: waveIsRunning)
        if markedFalsePositive {
            pill("已标误报", tint: PulsePalette.secondaryText, background: Color.white.opacity(0.08))
        } else {
            HStack(spacing: 4) {
                if !isFinished && node.attribution.isBottleneck {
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

    /// 已完成节点详情内的中性占比说明（仅在 ≥ 2 个兄弟分支时展示，避免在行尾挂误导进度条）。
    static func siblingDurationShareDetail(
        for node: AgentTopologyNode,
        in nodes: [AgentTopologyNode],
        waveIsRunning: Bool
    ) -> String? {
        guard isNodeFinished(node, waveIsRunning: waveIsRunning),
              node.depth > 0,
              node.attribution.durationShare >= 0.15 else {
            return nil
        }
        let siblings = nodes.filter { $0.depth > 0 && $0.parentId == node.parentId }
        guard siblings.count >= 2 else { return nil }
        let pct = Int((min(1.0, max(0.0, node.attribution.durationShare)) * 100.0).rounded())
        let longest = siblings.max(by: { $0.attribution.elapsedMs < $1.attribution.elapsedMs })
        if longest?.id == node.id {
            return "耗时占比 \(pct)%（最长分支）"
        }
        return "耗时占比 \(pct)%"
    }

    /// 将占比精炼并入 Inspector 顶栏右侧指标串（如 `2m 56s · 1.5M` → `2m 56s · 占 33% · 1.5M`），消除孤立的「耗时占比」单行。
    static func compactInspectorMetricBadge(
        baseMetric: String,
        shareDetail: String?
    ) -> String {
        guard let shareDetail,
              let range = shareDetail.range(of: #"\d+%"#, options: .regularExpression) else {
            return baseMetric
        }
        let shareToken = "占 \(shareDetail[range])"
        let trimmedBase = baseMetric.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedBase.isEmpty else { return shareToken }
        let parts = trimmedBase
            .components(separatedBy: " · ")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if parts.count >= 2 {
            var merged = [parts[0], shareToken]
            merged.append(contentsOf: parts.dropFirst())
            return merged.joined(separator: " · ")
        }
        return "\(trimmedBase) · \(shareToken)"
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

/// 纯 Core Animation 硬件驱动的雷达波纹环：按最大直径一次成图，仅驱动 GPU
/// `scaleEffect` + `opacity`（零 SwiftUI 帧级 body 重建、零 layout 重排、支持 ProMotion 满帧）；
/// 外层在不可见或减弱动态效果时直接卸载本视图，保证隐藏态 0 后台开销。
private struct TopologyHardwarePulseRing: View {
    let color: Color
    let coreDiameter: CGFloat
    let maxRingDiameter: CGFloat
    let period: Double
    let peakOpacity: Double
    let lineWidth: CGFloat
    let phaseOffset: Double

    @State private var expanded = false

    private var startScale: CGFloat {
        guard maxRingDiameter > 0 else { return 0.45 }
        return max(0.35, min(0.9, coreDiameter / maxRingDiameter))
    }

    var body: some View {
        Circle()
            .stroke(color, lineWidth: lineWidth)
            .frame(width: maxRingDiameter, height: maxRingDiameter)
            .scaleEffect(expanded ? 1.0 : startScale)
            .opacity(expanded ? 0.0 : peakOpacity)
            .task(id: period) {
                expanded = false
                let normalizedOffset = phaseOffset.truncatingRemainder(dividingBy: 1.0)
                let delaySeconds = max(0, normalizedOffset < 0 ? normalizedOffset + 1.0 : normalizedOffset) * period
                if delaySeconds > 0.015 {
                    try? await Task.sleep(nanoseconds: UInt64(delaySeconds * 1_000_000_000))
                }
                guard !Task.isCancelled else { return }
                withAnimation(.easeOut(duration: period).repeatForever(autoreverses: false)) {
                    expanded = true
                }
            }
            .onDisappear {
                expanded = false
            }
    }
}

/// 单点遥测状态原语：已完成态完全静止，仅运行中与告警态输出克制的雷达波纹环；
/// 外部按可见性与减弱动态效果统一门控 `animated`（`false` 时彻底卸载动画环，零开销）。
struct TopologyPulseIndicator: View {
    let color: Color
    var coreDiameter: CGFloat = 5.5
    var maxRingDiameter: CGFloat = 12
    var motionMode: TopologyNodeVisuals.NodeMotionMode = .still
    var animated: Bool = false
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
        ZStack {
            if animated, period > 0 {
                TopologyHardwarePulseRing(
                    color: color,
                    coreDiameter: coreDiameter,
                    maxRingDiameter: maxRingDiameter,
                    period: period,
                    peakOpacity: motionMode == .urgentAlertPulse ? 0.78 : 0.62,
                    lineWidth: motionMode == .urgentAlertPulse ? 1.25 : 1.0,
                    phaseOffset: phaseOffset
                )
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
                Circle()
                    .fill(color)
                    .frame(width: coreDiameter, height: coreDiameter)
            }
        }
        .frame(width: maxRingDiameter, height: maxRingDiameter)
        .allowsHitTesting(false)
    }
}

// MARK: - 岛内原地极简 OLED 因果拓扑切面主视图

enum TopologyOLED {
    static let canvasBg = Color(agentPulseHex: 0x0D0F13)
    static let canvasBorder = Color.white.opacity(0.07)
    static let backBtnFill = Color.white.opacity(0.07)
    static let backBtnHover = Color.white.opacity(0.11)

    // 100% 不透明树轨实色（严格杜绝半透明交汇处叠深）
    static let railNeutral = Color(agentPulseHex: 0x262B35)
    static let railRunning = Color(agentPulseHex: 0x6F7CE6)
    static let railAlert = Color(agentPulseHex: 0xC95367)
    static let railAllDone = Color(agentPulseHex: 0x2B7A5A)

    static let runningAccent = Color(agentPulseHex: 0x818CF8)
    static let doneAccent = Color(agentPulseHex: 0x34D399)
    static let doneText = Color(agentPulseHex: 0x6EE7B7)
    static let alertAccent = Color(agentPulseHex: 0xFB7185)
    static let alertText = Color(agentPulseHex: 0xFDA4AF)
    static let activeSubText = Color(agentPulseHex: 0xDCE1EB)

    static let rowHoverFill = Color.white.opacity(0.035)
    static let rowExpandedFill = Color.white.opacity(0.045)
}

private enum TopologyWaveMood: Equatable {
    case allDone
    case running
    case alert
}

private enum TopologyRailHighlight: Equatable {
    case none
    case allDone
    case running
    case alert
}

private enum TopologySubStepTone: Equatable {
    case neutral
    case active
    case done
    case alert
}

private struct TopologySubStepItem: Equatable, Identifiable {
    let id: String
    let iconName: String
    let text: String
    let tone: TopologySubStepTone
}

// MARK: - 零测高每行结构化树轨组件（纯 SwiftUI Shape，物理附着于每行视图树，零漂移）

enum TopologyTreeRailGeometry {
    static let levelStep: CGFloat = 24
    static let glyphSize: CGFloat = 14
    static let headerHeight: CGFloat = 24
    static let headerGlyphMidY: CGFloat = headerHeight / 2
    static let elbowEndGap: CGFloat = 3
    static let maxElbowRadius: CGFloat = 8.0
    static let lineWidth: CGFloat = 1.5
    static let subStepSpineX: CGFloat = 7
    static let subStepContentIndent: CGFloat = 22
    static let subStepTopPadding: CGFloat = 4
    static let subStepRowHeight: CGFloat = 18
    static let subStepMaxRadius: CGFloat = 6.0

    static func visualLevel(for depth: Int) -> Int {
        min(max(1, depth), 3)
    }

    static func trunkX(forLevel level: Int) -> CGFloat {
        let clamped = min(max(1, level), 3)
        return 7 + CGFloat(clamped - 1) * levelStep
    }

    static func contentIndent(forLevel level: Int) -> CGFloat {
        let clamped = min(max(1, level), 3)
        return CGFloat(clamped) * levelStep
    }
}

struct TopologyTreeRailRowMeta: Equatable {
    let level: Int
    let isLastSibling: Bool
    let continuingAncestorLevels: Set<Int>
    let hasVisibleDirectChild: Bool

    static func compute(forLevels levels: [Int]) -> [TopologyTreeRailRowMeta] {
        levels.enumerated().map { index, rawLevel in
            let level = min(max(1, rawLevel), 3)

            var isLastSibling = true
            for j in (index + 1)..<levels.count {
                let nextLevel = min(max(1, levels[j]), 3)
                if nextLevel < level {
                    isLastSibling = true
                    break
                }
                if nextLevel == level {
                    isLastSibling = false
                    break
                }
            }

            var continuingAncestors: Set<Int> = []
            if level > 1 {
                for ancestor in 1..<level {
                    for j in (index + 1)..<levels.count {
                        let nextLevel = min(max(1, levels[j]), 3)
                        if nextLevel < ancestor {
                            break
                        }
                        if nextLevel == ancestor {
                            continuingAncestors.insert(ancestor)
                            break
                        }
                    }
                }
            }

            let hasVisibleDirectChild: Bool = {
                guard index + 1 < levels.count else { return false }
                let nextLevel = min(max(1, levels[index + 1]), 3)
                return nextLevel > level
            }()

            return TopologyTreeRailRowMeta(
                level: level,
                isLastSibling: isLastSibling,
                continuingAncestorLevels: continuingAncestors,
                hasVisibleDirectChild: hasVisibleDirectChild
            )
        }
    }
}

private struct TopologyTreeNeutralTrunkShape: Shape {
    let level: Int
    let topPadding: CGFloat
    let isLastSibling: Bool
    let continuingAncestorLevels: Set<Int>
    let showDirectChildStub: Bool

    func path(in rect: CGRect) -> Path {
        var path = Path()
        let currentX = TopologyTreeRailGeometry.trunkX(forLevel: level)
        let indent = TopologyTreeRailGeometry.contentIndent(forLevel: level)
        let endX = max(currentX + 2, indent - TopologyTreeRailGeometry.elbowEndGap)
        let r = min(TopologyTreeRailGeometry.maxElbowRadius, max(0, (endX - currentX) * 0.55))
        let elbowY = topPadding + TopologyTreeRailGeometry.headerGlyphMidY

        if level > 1 {
            for ancestor in 1..<level where continuingAncestorLevels.contains(ancestor) {
                let ax = TopologyTreeRailGeometry.trunkX(forLevel: ancestor)
                path.move(to: CGPoint(x: ax, y: 0))
                path.addLine(to: CGPoint(x: ax, y: rect.height))
            }
        }

        if isLastSibling {
            let stopY = elbowY - r
            if stopY > 0 {
                path.move(to: CGPoint(x: currentX, y: 0))
                path.addLine(to: CGPoint(x: currentX, y: stopY))
            }
        } else {
            path.move(to: CGPoint(x: currentX, y: 0))
            path.addLine(to: CGPoint(x: currentX, y: rect.height))
        }

        if showDirectChildStub && level < 3 {
            let childTrunkX = TopologyTreeRailGeometry.trunkX(forLevel: level + 1)
            let stubStartY = elbowY + 9
            if rect.height > stubStartY {
                path.move(to: CGPoint(x: childTrunkX, y: stubStartY))
                path.addLine(to: CGPoint(x: childTrunkX, y: rect.height))
            }
        }

        return path
    }
}

private struct TopologyTreeElbowShape: Shape {
    let level: Int
    let topPadding: CGFloat

    func path(in rect: CGRect) -> Path {
        var path = Path()
        let trunkX = TopologyTreeRailGeometry.trunkX(forLevel: level)
        let indent = TopologyTreeRailGeometry.contentIndent(forLevel: level)
        let endX = max(trunkX + 2, indent - TopologyTreeRailGeometry.elbowEndGap)
        let r = min(TopologyTreeRailGeometry.maxElbowRadius, max(0, (endX - trunkX) * 0.55))
        let elbowY = topPadding + TopologyTreeRailGeometry.headerGlyphMidY

        path.move(to: CGPoint(x: trunkX, y: elbowY - r))
        path.addQuadCurve(
            to: CGPoint(x: trunkX + r, y: elbowY),
            control: CGPoint(x: trunkX, y: elbowY)
        )
        path.addLine(to: CGPoint(x: endX, y: elbowY))
        return path
    }
}

/// 每行结构化树轨包裹容器：将 `topPadding` 与 `contentIndent` 内置在行内部，
/// 使相邻行的垂直树干在 y=0/height 处无缝咬合（0.00px 漂移与断口）。
struct TopologyTreeRailRow<Content: View>: View {
    let meta: TopologyTreeRailRowMeta
    let topPadding: CGFloat
    let elbowColor: Color
    let showDirectChildStub: Bool
    @ViewBuilder let content: () -> Content

    var body: some View {
        let indent = TopologyTreeRailGeometry.contentIndent(forLevel: meta.level)
        content()
            .padding(.top, topPadding)
            .padding(.leading, indent)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(alignment: .topLeading) {
                ZStack(alignment: .topLeading) {
                    TopologyTreeNeutralTrunkShape(
                        level: meta.level,
                        topPadding: topPadding,
                        isLastSibling: meta.isLastSibling,
                        continuingAncestorLevels: meta.continuingAncestorLevels,
                        showDirectChildStub: showDirectChildStub
                    )
                    .stroke(
                        TopologyOLED.railNeutral,
                        style: StrokeStyle(
                            lineWidth: TopologyTreeRailGeometry.lineWidth,
                            lineCap: .butt,
                            lineJoin: .round
                        )
                    )

                    TopologyTreeElbowShape(
                        level: meta.level,
                        topPadding: topPadding
                    )
                    .stroke(
                        elbowColor,
                        style: StrokeStyle(
                            lineWidth: TopologyTreeRailGeometry.lineWidth,
                            lineCap: .round,
                            lineJoin: .round
                        )
                    )
                }
                .allowsHitTesting(false)
            }
    }
}

private enum TopologySubStepRailMode: Equatable {
    case neutral
    case aboveActive(Color)
    case active(Color)
}

private struct TopologySubStepNeutralShape: Shape {
    let topPadding: CGFloat
    let rowHeight: CGFloat
    let spineX: CGFloat
    let contentIndent: CGFloat
    let isLast: Bool
    let mode: TopologySubStepRailMode

    func path(in rect: CGRect) -> Path {
        var path = Path()
        let endX = max(spineX + 2, contentIndent - TopologyTreeRailGeometry.elbowEndGap)
        let r = min(TopologyTreeRailGeometry.subStepMaxRadius, max(0, (endX - spineX) * 0.55))
        let elbowY = topPadding + rowHeight / 2

        func addElbow() {
            path.move(to: CGPoint(x: spineX, y: elbowY - r))
            path.addQuadCurve(
                to: CGPoint(x: spineX + r, y: elbowY),
                control: CGPoint(x: spineX, y: elbowY)
            )
            path.addLine(to: CGPoint(x: endX, y: elbowY))
        }

        switch mode {
        case .aboveActive:
            addElbow()
        case .active:
            if !isLast, rect.height > elbowY {
                path.move(to: CGPoint(x: spineX, y: elbowY))
                path.addLine(to: CGPoint(x: spineX, y: rect.height))
            }
        case .neutral:
            if isLast {
                let stopY = elbowY - r
                if stopY > 0 {
                    path.move(to: CGPoint(x: spineX, y: 0))
                    path.addLine(to: CGPoint(x: spineX, y: stopY))
                }
            } else {
                path.move(to: CGPoint(x: spineX, y: 0))
                path.addLine(to: CGPoint(x: spineX, y: rect.height))
            }
            addElbow()
        }

        return path
    }
}

private struct TopologySubStepHighlightShape: Shape {
    let topPadding: CGFloat
    let rowHeight: CGFloat
    let spineX: CGFloat
    let contentIndent: CGFloat
    let mode: TopologySubStepRailMode

    func path(in rect: CGRect) -> Path {
        var path = Path()
        let endX = max(spineX + 2, contentIndent - TopologyTreeRailGeometry.elbowEndGap)
        let r = min(TopologyTreeRailGeometry.subStepMaxRadius, max(0, (endX - spineX) * 0.55))
        let elbowY = topPadding + rowHeight / 2

        switch mode {
        case .aboveActive:
            path.move(to: CGPoint(x: spineX, y: 0))
            path.addLine(to: CGPoint(x: spineX, y: rect.height))
        case .active:
            let stopY = max(0, elbowY - r)
            path.move(to: CGPoint(x: spineX, y: 0))
            if stopY > 0 {
                path.addLine(to: CGPoint(x: spineX, y: stopY))
            }
            path.addQuadCurve(
                to: CGPoint(x: spineX + r, y: elbowY),
                control: CGPoint(x: spineX, y: elbowY)
            )
            path.addLine(to: CGPoint(x: endX, y: elbowY))
        case .neutral:
            break
        }

        return path
    }
}

private struct TopologyVerticalSpineShape: Shape {
    let x: CGFloat
    var startY: CGFloat = 0

    func path(in rect: CGRect) -> Path {
        var path = Path()
        guard rect.height > startY else { return path }
        path.move(to: CGPoint(x: x, y: startY))
        path.addLine(to: CGPoint(x: x, y: rect.height))
        return path
    }
}

private struct TopologySubStepRailRow<Content: View>: View {
    let topPadding: CGFloat
    let rowHeight: CGFloat
    let spineX: CGFloat
    let contentIndent: CGFloat
    let isLast: Bool
    let mode: TopologySubStepRailMode
    @ViewBuilder let content: () -> Content

    private var highlightColor: Color? {
        switch mode {
        case .neutral:
            return nil
        case let .aboveActive(color), let .active(color):
            return color
        }
    }

    var body: some View {
        content()
            .frame(minHeight: rowHeight, alignment: .top)
            .padding(.top, topPadding)
            .padding(.leading, contentIndent)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(alignment: .topLeading) {
                ZStack(alignment: .topLeading) {
                    TopologySubStepNeutralShape(
                        topPadding: topPadding,
                        rowHeight: rowHeight,
                        spineX: spineX,
                        contentIndent: contentIndent,
                        isLast: isLast,
                        mode: mode
                    )
                    .stroke(
                        TopologyOLED.railNeutral,
                        style: StrokeStyle(
                            lineWidth: TopologyTreeRailGeometry.lineWidth,
                            lineCap: .round,
                            lineJoin: .round
                        )
                    )

                    if let highlightColor {
                        TopologySubStepHighlightShape(
                            topPadding: topPadding,
                            rowHeight: rowHeight,
                            spineX: spineX,
                            contentIndent: contentIndent,
                            mode: mode
                        )
                        .stroke(
                            highlightColor,
                            style: StrokeStyle(
                                lineWidth: TopologyTreeRailGeometry.lineWidth,
                                lineCap: .round,
                                lineJoin: .round
                            )
                        )
                    }
                }
                .allowsHitTesting(false)
            }
    }
}

/// 14pt 极简运行态旋转弧环（无 TimelineView，隐藏或减弱动态效果时退化为静止弧环）。
struct TopologyRunningArcRing: View {
    let animated: Bool
    @State private var spinning = false

    var body: some View {
        ZStack {
            Circle()
                .stroke(TopologyOLED.runningAccent.opacity(0.22), lineWidth: 1.75)

            Circle()
                .trim(from: 0, to: 0.28)
                .stroke(
                    TopologyOLED.runningAccent,
                    style: StrokeStyle(lineWidth: 1.75, lineCap: .round)
                )
                .rotationEffect(.degrees(animated ? (spinning ? 360 : 0) : -60))
                .task(id: animated) {
                    guard animated else {
                        spinning = false
                        return
                    }
                    spinning = false
                    await Task.yield()
                    guard !Task.isCancelled else { return }
                    withAnimation(.linear(duration: 0.95).repeatForever(autoreverses: false)) {
                        spinning = true
                    }
                }
                .onDisappear {
                    spinning = false
                }
        }
        .frame(width: 13.5, height: 13.5)
        .allowsHitTesting(false)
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
    var onOpenNodeDiff: ((String) -> Void)? = nil
    var onJumpToHost: (() -> Void)? = nil
    var traceDetailLookup: ((String) -> ImmuneTraceDetailDTO?)? = nil
    var traceLoadingLookup: ((String) -> Bool)? = nil
    var traceFeedbackLookup: ((String) -> String?)? = nil
    var onFetchTraceDetail: ((String) -> Void)? = nil
    var onSubmitTraceFeedback: ((String, String) -> Void)? = nil

    static let dagMaxScrollHeight: CGFloat = TopologyDagLayout.dagMaxScrollHeight

    @State private var mode: TopologyDrilldownMode
    @State private var expandedNodeId: String?
    @State private var selectedDagNodeId: String?
    @State private var showAllCompletedInTree = false
    @State private var dagContainerWidth: CGFloat = 468
    @State private var expandedEvidenceNodeIds: Set<String> = []
    @State private var expandedFilesNodeIds: Set<String> = []
    @State private var localFalsePositiveNodeIds: Set<String> = []
    @State private var copiedNodeId: String? = nil
    @State private var copyResetTask: Task<Void, Never>? = nil
    @State private var isBackHovered = false
    @State private var hoveredRowNodeId: String? = nil
    @State private var escKeyMonitor: Any? = nil
    @State private var traceProgress: CGFloat = 0
    @State private var tracePulseTrigger: Int = 0

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible

    init(
        topology: AgentTopologyTree,
        waveIsRunning: Bool = false,
        initialFocusNodeId: String? = nil,
        initialMode: TopologyDrilldownMode = .tree,
        onBack: @escaping () -> Void,
        onCopyRemediation: ((String) -> Void)? = nil,
        onOpenNodeDiff: ((String) -> Void)? = nil,
        onJumpToHost: (() -> Void)? = nil,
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
        self.onOpenNodeDiff = onOpenNodeDiff
        self.onJumpToHost = onJumpToHost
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
        _expandedNodeId = State(initialValue: initialFocusNodeId)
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

    private var childNodes: [AgentTopologyNode] {
        let explicit = topology.nodes.filter { $0.depth > 0 }
        if !explicit.isEmpty { return explicit }
        return topology.nodes.filter { $0.id != topology.rootNodeId }
    }

    private var rootNode: AgentTopologyNode? {
        topology.nodes.first(where: { $0.id == topology.rootNodeId })
            ?? topology.nodes.first(where: { $0.depth == 0 })
            ?? topology.nodes.first
    }

    private func isNodeMarkedFP(_ node: AgentTopologyNode) -> Bool {
        TopologyNodeVisuals.isMarkedFalsePositive(
            node,
            localFalsePositiveNodeIds: localFalsePositiveNodeIds,
            traceFeedbackLookup: traceFeedbackLookup
        )
    }

    private func isNodeAlert(_ node: AgentTopologyNode) -> Bool {
        TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isNodeMarkedFP(node))
    }

    private func isNodeActivelyRunning(_ node: AgentTopologyNode) -> Bool {
        guard waveIsRunning, !isNodeAlert(node) else { return false }
        return node.status == .running || node.status == .slow || node.status == .waitingUser
    }

    private var statusCounts: (done: Int, running: Int, alert: Int) {
        var done = 0
        var running = 0
        var alert = 0
        for node in childNodes {
            if isNodeAlert(node) {
                alert += 1
            } else if isNodeActivelyRunning(node) {
                running += 1
            } else {
                done += 1
            }
        }
        return (done, running, alert)
    }

    private var waveMood: TopologyWaveMood {
        let counts = statusCounts
        if counts.alert > 0 { return .alert }
        if counts.running > 0 { return .running }
        return .allDone
    }

    /// 严格高亮集合：
    /// - 告警态：仅告警节点亮珊瑚红 `#C95367`；
    /// - 运行态：仅当前主执行节点亮靛蓝 `#6F7CE6`（其它完成分支保持中性灰 `#262B35`）；
    /// - 全部完成态：所有子分支采用柔和翡翠绿 `#2B7A5A` 圆角拐角。
    private var primaryRunningHighlightId: String? {
        guard waveMood == .running else { return nil }
        let running = childNodes.filter { isNodeActivelyRunning($0) }
        guard !running.isEmpty else { return nil }
        if let critical = running.first(where: { $0.attribution.isCriticalPath }) {
            return critical.id
        }
        return running.max(by: { $0.startedAt < $1.startedAt })?.id ?? running.first?.id
    }

    private func railHighlight(for node: AgentTopologyNode) -> TopologyRailHighlight {
        switch waveMood {
        case .alert:
            return isNodeAlert(node) ? .alert : .none
        case .running:
            return node.id == primaryRunningHighlightId ? .running : .none
        case .allDone:
            return .allDone
        }
    }

    private var headerTitleText: String {
        hasNesting ? "因果拓扑 · 1→\(childCount)" : "并行协作执行"
    }

    private var headerSubtitleText: String {
        let counts = statusCounts
        let total = childNodes.count
        if counts.alert > 0 {
            var parts: [String] = []
            if counts.done > 0 { parts.append("\(counts.done) 完成") }
            if counts.running > 0 { parts.append("\(counts.running) 运行中") }
            parts.append("\(counts.alert) 项需处理")
            return parts.joined(separator: " · ")
        }
        if counts.running > 0 {
            var parts: [String] = []
            if counts.done > 0 { parts.append("\(counts.done) 已完成") }
            parts.append("\(counts.running) 运行中")
            return parts.joined(separator: " · ")
        }
        return "\(max(total, 1)) 个子任务已全部完成"
    }

    private var headerStatusPillSpec: (text: String, tint: Color, fill: Color) {
        let counts = statusCounts
        switch waveMood {
        case .alert:
            return (
                "\(counts.alert) 项需处理",
                TopologyOLED.alertAccent,
                TopologyOLED.alertAccent.opacity(0.14)
            )
        case .running:
            return (
                "\(counts.running) 运行中",
                TopologyOLED.runningAccent,
                TopologyOLED.runningAccent.opacity(0.14)
            )
        case .allDone:
            return (
                "全部完成",
                TopologyOLED.doneAccent,
                TopologyOLED.doneAccent.opacity(0.13)
            )
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            topHeaderBar

            if mode == .tree {
                compactTreeBody
                    .transition(.opacity)
            } else {
                dagGraphBody
                    .transition(.opacity)
            }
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

    // MARK: - 1. 极简顶栏（‹ 图标 + 标题/实时摘要 + 单状态胶囊）

    private var topHeaderBar: some View {
        let pill = headerStatusPillSpec
        return HStack(alignment: .center, spacing: 10) {
            Button(action: onBack) {
                Image(systemName: "chevron.left")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(isBackHovered ? PulsePalette.primaryText : PulsePalette.bodyText)
                    .frame(width: 26, height: 26)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(isBackHovered ? TopologyOLED.backBtnHover : TopologyOLED.backBtnFill)
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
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

            VStack(alignment: .leading, spacing: 1) {
                Text(headerTitleText)
                    .font(.system(size: 13, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)

                Text(headerSubtitleText)
                    .font(.system(size: 11, weight: .regular))
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 6) {
                if waveMood == .alert {
                    Button {
                        focusNextAlertNode()
                    } label: {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(pill.tint)
                                .frame(width: 5.5, height: 5.5)
                            Text(pill.text)
                                .font(.system(size: 11, weight: .medium))
                                .monospacedDigit()
                                .foregroundStyle(pill.tint)
                                .fixedSize()
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Capsule(style: .continuous).fill(pill.fill))
                        .contentShape(Capsule(style: .continuous))
                        .fixedSize()
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("点击定位并展开待处理的异常子任务")
                } else {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(pill.tint)
                            .frame(width: 5.5, height: 5.5)
                        Text(pill.text)
                            .font(.system(size: 11, weight: .medium))
                            .monospacedDigit()
                            .foregroundStyle(pill.tint)
                            .fixedSize()
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Capsule(style: .continuous).fill(pill.fill))
                    .fixedSize()
                }

                segmentedModeSwitcher
            }
        }
    }

    private var segmentedModeSwitcher: some View {
        HStack(spacing: 1) {
            modeSegmentButton(title: "树", targetMode: .tree)
            modeSegmentButton(title: "DAG", targetMode: .dag)
        }
        .padding(2)
        .background(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(Color.white.opacity(0.04))
        )
        .fixedSize()
    }

    private func modeSegmentButton(title: String, targetMode: TopologyDrilldownMode) -> some View {
        let isActive = mode == targetMode
        return Button {
            withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                mode = targetMode
            }
            if targetMode == .dag, let node = selectedDagNode {
                prefetchTraceDetailIfNeeded(for: node.id)
            }
        } label: {
            Text(title)
                .font(.system(size: 10, weight: isActive ? .semibold : .regular))
                .foregroundStyle(isActive ? PulsePalette.bodyText : PulsePalette.metaText)
                .padding(.horizontal, 6)
                .padding(.vertical, 2.5)
                .background(
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .fill(isActive ? Color.white.opacity(0.09) : Color.clear)
                )
                .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    // MARK: - 2. 内嵌 OLED 树画布（单通不透明实色弧形树轨 + 零徽章噪声 + 渐进折叠）

    private var compactTreeBody: some View {
        let items = treeDisplayState.items
        let shouldAnimatePulse = drawerVisible && !reduceMotion

        // 不再嵌套纵向 ScrollView：由外层单通 DrawerVerticalScrollContainer 统一承载滚动，
        // 每行树轨均由纯 SwiftUI Shape 物理附着在行内视图树中，零漂移、零滚轮困死。
        return oledTreeCanvasContent(items: items, animated: shouldAnimatePulse)
            .frame(maxWidth: .infinity, alignment: .leading)
            .clipped()
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(TopologyOLED.canvasBg)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(TopologyOLED.canvasBorder, lineWidth: 1)
            )
    }

    private func railColor(for highlight: TopologyRailHighlight) -> Color {
        switch highlight {
        case .none:
            return TopologyOLED.railNeutral
        case .allDone:
            return TopologyOLED.railAllDone
        case .running:
            return TopologyOLED.railRunning
        case .alert:
            return TopologyOLED.railAlert
        }
    }

    private func oledTreeCanvasContent(items: [TopologyTreeDisplayItem], animated: Bool) -> some View {
        let rootId = rootNode?.id
        let childItems = items.filter { item in
            if case let .node(node, _) = item {
                return node.id != rootId && node.depth > 0
            }
            return true
        }
        let childLevels = childItems.map { item -> Int in
            switch item {
            case let .node(_, spec):
                return TopologyTreeRailGeometry.visualLevel(for: max(1, spec.depth))
            case let .foldedCompletedGroup(_, _, _, _, spec):
                return TopologyTreeRailGeometry.visualLevel(for: max(1, spec.depth))
            }
        }
        let railMetas = TopologyTreeRailRowMeta.compute(forLevels: childLevels)
        let foldableCount = collapsedFoldableCount
        let displayedChildrenCount = childItems.reduce(0) { acc, item in
            switch item {
            case .node:
                return acc + 1
            case let .foldedCompletedGroup(_, _, _, nodes, _):
                return acc + nodes.count
            }
        }

        return VStack(alignment: .leading, spacing: 0) {
            if let root = rootNode {
                oledRootIntentRow(root: root)
                oledSplitRow(splitCount: max(childCount, displayedChildrenCount))
            }

            ForEach(Array(childItems.enumerated()), id: \.element.id) { index, item in
                let topPadding: CGFloat = index == 0 ? 4 : 6
                let meta = railMetas[index]
                switch item {
                case let .node(node, _):
                    let isRunning = isNodeActivelyRunning(node)
                    let isExpanded = expandedNodeId == node.id
                    let showsSubSteps = isRunning || isExpanded
                    let highlight = railHighlight(for: node)
                    TopologyTreeRailRow(
                        meta: meta,
                        topPadding: topPadding,
                        elbowColor: railColor(for: highlight),
                        showDirectChildStub: meta.hasVisibleDirectChild && !showsSubSteps && meta.level < 3
                    ) {
                        oledTreeNodeRow(
                            node: node,
                            animated: animated,
                            continuesToDirectChild: meta.hasVisibleDirectChild && meta.level < 3
                        )
                    }

                case let .foldedCompletedGroup(_, _, _, nodes, _):
                    let highlight: TopologyRailHighlight = waveMood == .allDone ? .allDone : .none
                    TopologyTreeRailRow(
                        meta: meta,
                        topPadding: topPadding,
                        elbowColor: railColor(for: highlight),
                        showDirectChildStub: false
                    ) {
                        oledFoldedCompletedRow(nodes: nodes)
                    }
                }
            }

            if showAllCompletedInTree && foldableCount > 0 {
                Button {
                    withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                        showAllCompletedInTree = false
                    }
                } label: {
                    Text("收起已完成 \(foldableCount) 项")
                        .font(.system(size: 11, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .padding(.leading, TopologyTreeRailGeometry.contentIndent(forLevel: 1))
                        .padding(.top, 8)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private func oledRootIntentRow(root: AgentTopologyNode) -> some View {
        let title = readableWaveText(root.label) ?? root.label
        return HStack(alignment: .center, spacing: 8) {
            ZStack {
                Circle()
                    .fill(PulsePalette.secondaryText)
                    .frame(width: 7, height: 7)
            }
            .frame(width: TopologyTreeRailGeometry.glyphSize, height: TopologyTreeRailGeometry.glyphSize)

            Text(title)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(PulsePalette.primaryText)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(height: 20)
    }

    private func oledSplitRow(splitCount: Int) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Image(systemName: "arrow.triangle.branch")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(PulsePalette.metaText)
                .frame(width: TopologyTreeRailGeometry.glyphSize, height: TopologyTreeRailGeometry.glyphSize)

            Text("拆分为 \(splitCount) 个并行子任务")
                .font(.system(size: 11.5, weight: .regular))
                .monospacedDigit()
                .foregroundStyle(PulsePalette.metaText)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(height: 18)
        .padding(.top, 5)
        .padding(.bottom, 2)
    }

    private func oledTreeNodeRow(
        node: AgentTopologyNode,
        animated: Bool,
        continuesToDirectChild: Bool
    ) -> some View {
        let isAlert = isNodeAlert(node)
        let isRunning = isNodeActivelyRunning(node)
        let isMarkedFP = isNodeMarkedFP(node)
        let isExpanded = expandedNodeId == node.id
        let isRowHovered = hoveredRowNodeId == node.id
        let highlight = railHighlight(for: node)
        let subSteps = deriveRealSubSteps(for: node, isAlert: isAlert, isRunning: isRunning)
        let showsSubSteps = isRunning || isExpanded
        let activeSubIdx: Int? = showsSubSteps && !subSteps.isEmpty
            ? (isRunning || isAlert ? (subSteps.lastIndex(where: { $0.tone == .alert || $0.tone == .active }) ?? subSteps.count - 1) : nil)
            : nil
        let activeHighlightColor: Color? = {
            guard activeSubIdx != nil else { return nil }
            if highlight == .alert { return TopologyOLED.railAlert }
            if highlight == .running { return TopologyOLED.railRunning }
            return nil
        }()
        let conclusion = !showsSubSteps ? deriveConclusionLine(for: node, isAlert: isAlert, isMarkedFP: isMarkedFP) : nil
        let displayTitle = TopologyNodeVisuals.displayLabel(for: node, in: topology.nodes)
        let durationText = WaveSubtasksSection.formatCompactTopologyDuration(node.attribution.elapsedMs)
        let hasInteractiveDetails = !subSteps.isEmpty
            || TopologyNodeVisuals.trimmedTraceId(for: node) != nil
            || (!isMarkedFP && WaveSubtasksSection.shouldShowRemediationAction(for: node))

        return VStack(alignment: .leading, spacing: 0) {
            Button {
                guard hasInteractiveDetails || !isRunning else { return }
                let willExpand = expandedNodeId != node.id
                withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                    expandedNodeId = willExpand ? node.id : nil
                }
                if willExpand {
                    prefetchTraceDetailIfNeeded(for: node.id)
                }
            } label: {
                HStack(alignment: .center, spacing: 8) {
                    oledStatusGlyph(
                        node: node,
                        isAlert: isAlert,
                        isRunning: isRunning,
                        animated: animated
                    )
                    .frame(width: TopologyTreeRailGeometry.glyphSize, height: TopologyTreeRailGeometry.glyphSize)

                    Text(displayTitle)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    HStack(spacing: 5) {
                        Text(durationText)
                            .font(.system(size: 11.5, weight: .regular, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(isRunning && highlight == .running ? TopologyOLED.activeSubText : PulsePalette.metaText)
                            .fixedSize()

                        if !isRunning && hasInteractiveDetails {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 9.5, weight: .semibold))
                                .foregroundStyle(PulsePalette.metaText.opacity(isRowHovered || isExpanded ? 0.95 : 0.65))
                                .rotationEffect(.degrees(isExpanded ? 90 : 0))
                                .frame(width: 10, height: 10)
                        }
                    }
                    .fixedSize(horizontal: true, vertical: false)
                }
                .padding(.trailing, 4)
                .frame(height: TopologyTreeRailGeometry.headerHeight)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(isExpanded ? TopologyOLED.rowExpandedFill : (isRowHovered && !isRunning ? TopologyOLED.rowHoverFill : Color.clear))
                )
                .background(alignment: .topLeading) {
                    if showsSubSteps && (!subSteps.isEmpty || continuesToDirectChild) {
                        TopologyVerticalSpineShape(
                            x: TopologyTreeRailGeometry.subStepSpineX,
                            startY: TopologyTreeRailGeometry.headerGlyphMidY + 9
                        )
                        .stroke(
                            activeHighlightColor ?? TopologyOLED.railNeutral,
                            style: StrokeStyle(
                                lineWidth: TopologyTreeRailGeometry.lineWidth,
                                lineCap: .butt,
                                lineJoin: .round
                            )
                        )
                        .allowsHitTesting(false)
                    }
                }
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

            if let conclusion {
                HStack(alignment: isExpanded ? .top : .center, spacing: 5) {
                    Image(systemName: conclusion.iconName)
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(conclusion.color)
                        .frame(width: 11, height: 11)
                        .padding(.top, isExpanded ? 2 : 0)

                    Text(conclusion.text)
                        .font(.system(size: 11.5, weight: .regular))
                        .foregroundStyle(conclusion.color)
                        .lineLimit(isExpanded ? 4 : 1)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: isExpanded)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.leading, TopologyTreeRailGeometry.subStepContentIndent)
                .padding(.top, 1)
                .padding(.bottom, 1)
                .help(conclusion.text)
            }

            if showsSubSteps {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(subSteps.enumerated()), id: \.element.id) { stepIdx, step in
                        let isActiveTarget = activeSubIdx == stepIdx
                        let railMode: TopologySubStepRailMode = {
                            guard let activeIdx = activeSubIdx, let activeColor = activeHighlightColor else {
                                return .neutral
                            }
                            if stepIdx < activeIdx {
                                return .aboveActive(activeColor)
                            }
                            if stepIdx == activeIdx {
                                return .active(activeColor)
                            }
                            return .neutral
                        }()
                        let stepColor: Color = {
                            if step.tone == .alert { return TopologyOLED.alertText }
                            if step.tone == .active && isActiveTarget { return TopologyOLED.activeSubText }
                            if step.tone == .done && isExpanded { return TopologyOLED.doneText }
                            return PulsePalette.metaText
                        }()
                        let iconColor: Color = {
                            if step.tone == .alert { return TopologyOLED.alertAccent }
                            if step.tone == .active && isActiveTarget { return TopologyOLED.runningAccent }
                            if step.tone == .done && isExpanded { return TopologyOLED.doneAccent }
                            return PulsePalette.metaText
                        }()

                        TopologySubStepRailRow(
                            topPadding: TopologyTreeRailGeometry.subStepTopPadding,
                            rowHeight: TopologyTreeRailGeometry.subStepRowHeight,
                            spineX: TopologyTreeRailGeometry.subStepSpineX,
                            contentIndent: TopologyTreeRailGeometry.subStepContentIndent,
                            isLast: stepIdx == subSteps.count - 1 && !continuesToDirectChild,
                            mode: railMode
                        ) {
                            HStack(alignment: isExpanded ? .top : .center, spacing: 6) {
                                Image(systemName: step.iconName)
                                    .font(.system(size: 10.5, weight: isActiveTarget ? .medium : .regular))
                                    .foregroundStyle(iconColor)
                                    .frame(width: 13, height: 13)
                                    .padding(.top, isExpanded ? 2 : 0)

                                Text(step.text)
                                    .font(.system(size: 11.5, weight: isActiveTarget && step.tone == .active ? .medium : .regular))
                                    .foregroundStyle(stepColor)
                                    .lineLimit(isExpanded ? 4 : 1)
                                    .truncationMode(.tail)
                                    .fixedSize(horizontal: false, vertical: isExpanded)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .help(step.text)
                            }
                        }
                    }

                    if isExpanded {
                        compactNodeInlineActions(node: node, isMarkedFP: isMarkedFP)
                            .padding(.leading, TopologyTreeRailGeometry.subStepContentIndent)
                            .padding(.top, 4)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(alignment: .topLeading) {
                                if continuesToDirectChild {
                                    TopologyVerticalSpineShape(x: TopologyTreeRailGeometry.subStepSpineX)
                                        .stroke(
                                            TopologyOLED.railNeutral,
                                            style: StrokeStyle(
                                                lineWidth: TopologyTreeRailGeometry.lineWidth,
                                                lineCap: .butt,
                                                lineJoin: .round
                                            )
                                        )
                                        .allowsHitTesting(false)
                                }
                            }
                    }
                }
                .padding(.bottom, 2)
                .background(alignment: .topLeading) {
                    if continuesToDirectChild && subSteps.isEmpty && !isExpanded {
                        TopologyVerticalSpineShape(x: TopologyTreeRailGeometry.subStepSpineX)
                            .stroke(
                                TopologyOLED.railNeutral,
                                style: StrokeStyle(
                                    lineWidth: TopologyTreeRailGeometry.lineWidth,
                                    lineCap: .butt,
                                    lineJoin: .round
                                )
                            )
                            .allowsHitTesting(false)
                    } else if continuesToDirectChild {
                        // 补齐底部 2pt padding 衔接间隙，确保子步骤/操作区下方直连 child 树干无断口
                        VStack(spacing: 0) {
                            Color.clear
                            TopologyVerticalSpineShape(x: TopologyTreeRailGeometry.subStepSpineX)
                                .stroke(
                                    TopologyOLED.railNeutral,
                                    style: StrokeStyle(
                                        lineWidth: TopologyTreeRailGeometry.lineWidth,
                                        lineCap: .butt,
                                        lineJoin: .round
                                    )
                                )
                                .frame(height: 2)
                        }
                        .allowsHitTesting(false)
                    }
                }
                .clipped()
                .transition(
                    reduceMotion
                        ? .identity
                        : .asymmetric(
                            insertion: .opacity.animation(.easeOut(duration: 0.16)),
                            removal: .opacity.animation(.easeOut(duration: 0.05))
                        )
                )
            }
        }
        .clipped()
    }

    private func oledFoldedCompletedRow(
        nodes: [AgentTopologyNode]
    ) -> some View {
        let summarySubtitle = TopologyNodeVisuals.formatAggregatedSummarySubtitle(for: nodes)

        return Button {
            withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                showAllCompletedInTree = true
            }
        } label: {
            HStack(alignment: .center, spacing: 8) {
                ZStack {
                    Circle()
                        .fill(TopologyOLED.doneAccent.opacity(0.85))
                        .frame(width: TopologyTreeRailGeometry.glyphSize, height: TopologyTreeRailGeometry.glyphSize)
                    Image(systemName: "checkmark")
                        .font(.system(size: 7.5, weight: .bold))
                        .foregroundStyle(TopologyOLED.canvasBg)
                }
                .frame(width: TopologyTreeRailGeometry.glyphSize, height: TopologyTreeRailGeometry.glyphSize)

                Text("展开全部 \(nodes.count) 项已完成子任务")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if !summarySubtitle.isEmpty {
                    Text(summarySubtitle)
                        .font(.system(size: 11, weight: .regular, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .fixedSize()
                }
            }
            .padding(.trailing, 4)
            .frame(height: TopologyTreeRailGeometry.headerHeight)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(Color.white.opacity(0.025))
            )
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    @ViewBuilder
    private func oledStatusGlyph(
        node: AgentTopologyNode,
        isAlert: Bool,
        isRunning: Bool,
        animated: Bool
    ) -> some View {
        if isAlert {
            ZStack {
                Circle()
                    .fill(TopologyOLED.alertAccent)
                    .frame(width: 14, height: 14)
                Image(systemName: "exclamationmark")
                    .font(.system(size: 8, weight: .heavy))
                    .foregroundStyle(TopologyOLED.canvasBg)
            }
        } else if isRunning {
            TopologyRunningArcRing(animated: animated)
        } else if node.status == .aborted {
            Circle()
                .stroke(PulsePalette.metaText, lineWidth: 1.35)
                .frame(width: 12, height: 12)
        } else {
            ZStack {
                Circle()
                    .fill(TopologyOLED.doneAccent)
                    .frame(width: 14, height: 14)
                Image(systemName: "checkmark")
                    .font(.system(size: 7.5, weight: .heavy))
                    .foregroundStyle(TopologyOLED.canvasBg)
            }
        }
    }

    /// 为任意「需处理」节点解析一键处理动作（不再因 `!isFinished` 误杀已结束失败/未验真节点）。
    static func resolvedRemediationAction(
        for node: AgentTopologyNode,
        isMarkedFP: Bool,
        waveIsRunning: Bool
    ) -> (prompt: String, label: String)? {
        guard !isMarkedFP else { return nil }
        let isFinished = TopologyNodeVisuals.isNodeFinished(node, waveIsRunning: waveIsRunning)
        let isAlert = TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: false)
        let shouldShow = WaveSubtasksSection.shouldShowRemediationAction(for: node) || isAlert
        guard shouldShow else { return nil }

        let backendPrompt = node.remediationPrompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let resolvedPrompt: String
        if !backendPrompt.isEmpty {
            resolvedPrompt = backendPrompt
        } else {
            let reason = node.reconciliation.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            let files = node.touchedFiles
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .prefix(4)
                .map { URL(fileURLWithPath: $0).lastPathComponent }
                .joined(separator: "、")
            let filePart = files.isEmpty ? "" : "（涉及文件：\(files)）"
            let reasonPart = reason.isEmpty ? "存在异常需处理" : reason
            resolvedPrompt = "请主控 Agent 针对子任务「\(node.label)」执行定向处理：\(reasonPart)\(filePart)。请排查原因修复并重新验证通过。"
        }
        let label = isFinished ? "复制修复指令" : "复制纠偏"
        return (resolvedPrompt, label)
    }

    private func focusNextAlertNode() {
        let alerts = childNodes.filter { isNodeAlert($0) }
        guard !alerts.isEmpty else { return }
        let currentId = mode == .tree ? expandedNodeId : selectedDagNodeId
        let nextNode: AgentTopologyNode
        if let currentId,
           let idx = alerts.firstIndex(where: { $0.id == currentId }),
           alerts.count > 1 {
            nextNode = alerts[(idx + 1) % alerts.count]
        } else {
            nextNode = alerts[0]
        }
        withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
            if mode == .tree {
                expandedNodeId = nextNode.id
            } else {
                selectedDagNodeId = nextNode.id
            }
        }
        prefetchTraceDetailIfNeeded(for: nextNode.id)
    }

    private func firstInspectableFilePath(for node: AgentTopologyNode) -> String? {
        let candidates = (node.conflictingFiles ?? []) + node.touchedFiles
        for raw in candidates {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return trimmed
            }
        }
        return nil
    }

    @ViewBuilder
    private func compactNodeInlineActions(node: AgentTopologyNode, isMarkedFP: Bool) -> some View {
        let traceId = TopologyNodeVisuals.trimmedTraceId(for: node)
        let remediation = Self.resolvedRemediationAction(
            for: node,
            isMarkedFP: isMarkedFP,
            waveIsRunning: waveIsRunning
        )
        let isAlert = TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isMarkedFP)
        let diffFilePath = isAlert ? firstInspectableFilePath(for: node) : nil
        let isEvidenceOpen = expandedEvidenceNodeIds.contains(node.id)

        if isEvidenceOpen, let traceId {
            traceEvidenceBlock(node: node, traceId: traceId, isMarkedFP: isMarkedFP)
                .padding(.top, 2)
        }

        if remediation != nil || (diffFilePath != nil && onOpenNodeDiff != nil) || (isAlert && onJumpToHost != nil) || traceId != nil {
            HStack(spacing: 6) {
                if let remediation {
                    copyRemediationButton(nodeId: node.id, prompt: remediation.prompt, label: remediation.label)
                }
                if let diffFilePath, let onOpenNodeDiff {
                    openNodeDiffButton(filePath: diffFilePath, action: onOpenNodeDiff)
                }
                if isAlert, let onJumpToHost {
                    jumpToHostActionButton(action: onJumpToHost)
                }
                if let traceId {
                    evidenceToggleButton(nodeId: node.id, traceId: traceId, isOpen: isEvidenceOpen)
                    if !isMarkedFP {
                        markFalsePositiveButton(nodeId: node.id, traceId: traceId)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.top, 3)
        }
    }

    // MARK: - 确定性真实子步骤与结论派生（严禁编造虚构文案）

    private func conciseBasenames(_ paths: [String], maxCount: Int = 2) -> String {
        var names: [String] = []
        var seen: Set<String> = []
        for path in paths {
            let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            let base = URL(fileURLWithPath: trimmed).lastPathComponent
            let display = base.isEmpty ? trimmed : base
            if seen.insert(display).inserted {
                names.append(display)
            }
        }
        if names.isEmpty { return "" }
        let shown = names.prefix(maxCount).joined(separator: ", ")
        return names.count > maxCount ? "\(shown) 等 \(names.count) 个文件" : shown
    }

    private func deriveConclusionLine(
        for node: AgentTopologyNode,
        isAlert: Bool,
        isMarkedFP: Bool
    ) -> (iconName: String, text: String, color: Color)? {
        if isAlert {
            if let stalled = readableWaveText(node.stalledDetail ?? ""), !stalled.isEmpty {
                return ("exclamationmark.circle", stalled, TopologyOLED.alertText)
            }
            if let conflicts = node.conflictingFiles, !conflicts.isEmpty {
                return ("exclamationmark.circle", "文件撞车：\(conciseBasenames(conflicts))", TopologyOLED.alertText)
            }
            if let summary = readableWaveText(node.reconciliation.summary), !summary.isEmpty {
                return ("exclamationmark.circle", summary, TopologyOLED.alertText)
            }
            if let bottleneck = readableWaveText(node.attribution.bottleneckReason ?? ""), !bottleneck.isEmpty {
                return ("exclamationmark.circle", bottleneck, TopologyOLED.alertText)
            }
            return ("exclamationmark.circle", "存在异常需处理", TopologyOLED.alertText)
        }

        if isMarkedFP {
            return ("checkmark", "已标为误报", PulsePalette.mutedSage)
        }
        if node.status == .aborted {
            return ("minus.circle", "已中止", PulsePalette.metaText)
        }
        if let summary = readableWaveText(node.reconciliation.summary), !summary.isEmpty {
            return ("checkmark", summary, TopologyOLED.doneText)
        }
        if node.reconciliation.mutatedSourceFiles > 0 {
            return ("checkmark", "已改动 \(node.reconciliation.mutatedSourceFiles) 个源码文件", TopologyOLED.doneText)
        }
        if !node.touchedFiles.isEmpty {
            return ("checkmark", "涉及 \(conciseBasenames(node.touchedFiles))", TopologyOLED.doneText)
        }
        return ("checkmark", "已完成", TopologyOLED.doneText)
    }

    private func deriveRealSubSteps(
        for node: AgentTopologyNode,
        isAlert: Bool,
        isRunning: Bool
    ) -> [TopologySubStepItem] {
        var steps: [TopologySubStepItem] = []
        let baseTitle = readableWaveText(node.label) ?? node.label

        if let snippet = readableWaveText(node.taskSnippet ?? ""),
           !snippet.isEmpty,
           snippet != baseTitle {
            steps.append(
                TopologySubStepItem(
                    id: "\(node.id)-snippet",
                    iconName: "magnifyingglass",
                    text: snippet,
                    tone: .neutral
                )
            )
        }

        if !node.touchedFiles.isEmpty {
            let names = conciseBasenames(node.touchedFiles)
            let isMutating = node.phase == .mutating || node.reconciliation.mutatedSourceFiles > 0
            steps.append(
                TopologySubStepItem(
                    id: "\(node.id)-files",
                    iconName: isMutating ? "chevron.left.forwardslash.chevron.right" : "doc.text",
                    text: "\(isMutating ? "改动" : "涉及") \(names)",
                    tone: isRunning && node.phase == .mutating ? .active : .neutral
                )
            )
        }

        if let conflicts = node.conflictingFiles, !conflicts.isEmpty {
            steps.append(
                TopologySubStepItem(
                    id: "\(node.id)-conflict",
                    iconName: "exclamationmark.circle",
                    text: "文件撞车：\(conciseBasenames(conflicts))",
                    tone: .alert
                )
            )
        }

        if isAlert {
            let alertText = readableWaveText(node.stalledDetail ?? "")
                ?? readableWaveText(node.reconciliation.summary)
                ?? readableWaveText(node.attribution.bottleneckReason ?? "")
                ?? "需处理异常"
            if !alertText.isEmpty && !steps.contains(where: { $0.text == alertText }) {
                steps.append(
                    TopologySubStepItem(
                        id: "\(node.id)-alert",
                        iconName: "exclamationmark.circle",
                        text: alertText,
                        tone: .alert
                    )
                )
            }
        } else if isRunning {
            let activeIcon: String
            let activeText: String
            switch node.phase {
            case .verifying:
                activeIcon = "checkmark.square"
                activeText = "正在执行校验"
            case .mutating:
                activeIcon = "chevron.left.forwardslash.chevron.right"
                activeText = node.touchedFiles.isEmpty ? "正在修改源码" : "继续修改 \(conciseBasenames(node.touchedFiles, maxCount: 1))"
            case .recovering:
                activeIcon = "exclamationmark.circle"
                activeText = "正在排查异常并重试"
            case .exploring:
                activeIcon = "magnifyingglass"
                activeText = "正在探索上下文"
            }
            if !steps.contains(where: { $0.text == activeText }) {
                steps.append(
                    TopologySubStepItem(
                        id: "\(node.id)-active",
                        iconName: activeIcon,
                        text: activeText,
                        tone: .active
                    )
                )
            } else if let idx = steps.lastIndex(where: { $0.text == activeText }) {
                steps[idx] = TopologySubStepItem(
                    id: steps[idx].id,
                    iconName: activeIcon,
                    text: activeText,
                    tone: .active
                )
            }
        } else {
            let summaryText = readableWaveText(node.reconciliation.summary)
            if let summaryText, !summaryText.isEmpty, !steps.contains(where: { $0.text == summaryText }) {
                steps.append(
                    TopologySubStepItem(
                        id: "\(node.id)-verify",
                        iconName: "checkmark.square",
                        text: summaryText,
                        tone: .done
                    )
                )
            } else if node.reconciliation.verifyPassCount > 0 {
                steps.append(
                    TopologySubStepItem(
                        id: "\(node.id)-verify-count",
                        iconName: "checkmark.square",
                        text: "验证通过（\(node.reconciliation.verifyPassCount) 项）",
                        tone: .done
                    )
                )
            }
        }

        if steps.count > 3 {
            let first = steps.first!
            let tail = Array(steps.suffix(2))
            return [first] + tail
        }
        return steps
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
        let flowState = TopologyNodeVisuals.computeFlowingEdgeState(
            for: topology,
            edges: layout.edges,
            waveIsRunning: waveIsRunning,
            localFalsePositiveNodeIds: localFalsePositiveNodeIds,
            traceFeedbackLookup: traceFeedbackLookup
        )
        let shouldAnimateEdges = drawerVisible && !reduceMotion && !flowState.flowingEdgeIds.isEmpty
        let shouldAnimatePulse = drawerVisible && !reduceMotion
        let causalEdges = TopologyNodeVisuals.causalPathEdges(to: activeFrame?.id, in: layout.edges)
        let causalEdgeIds = Set(causalEdges.map(\.id))
        let causalPulseColor: Color = {
            guard let activeNode = activeFrame?.node, !(activeFrame?.isAggregatedGroup ?? false) else {
                return PulsePalette.sky
            }
            let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
                activeNode,
                localFalsePositiveNodeIds: localFalsePositiveNodeIds,
                traceFeedbackLookup: traceFeedbackLookup
            )
            if TopologyNodeVisuals.isSevereAlert(activeNode, markedFalsePositive: isFP) {
                return PulsePalette.coral
            }
            if TopologyNodeVisuals.isWarning(activeNode, markedFalsePositive: isFP) {
                return PulsePalette.amber
            }
            return PulsePalette.sky
        }()

        let overflowsVertically = layout.contentSize.height > canvasHeight + 1
        let overflowsHorizontally = layout.contentSize.width > dagContainerWidth + 1
        let showsScrollIndicators = overflowsVertically || overflowsHorizontally

        return VStack(alignment: .leading, spacing: 8) {
            ZStack(alignment: .topLeading) {
                Color.clear
                    .frame(height: 0)
                    .background(
                        GeometryReader { proxy in
                            Color.clear.preference(key: TopologyDagWidthKey.self, value: proxy.size.width)
                        }
                    )

                ScrollView([.horizontal, .vertical], showsIndicators: showsScrollIndicators) {
                    dagGraphContent(
                        layout: layout,
                        activeFrame: activeFrame,
                        nodeById: nodeById,
                        flowingEdgeIds: flowState.flowingEdgeIds,
                        synthesisEdgeIds: flowState.synthesisEdgeIds,
                        selectedCausalEdgeIds: causalEdgeIds,
                        causalPathEdges: causalEdges,
                        causalPulseColor: causalPulseColor,
                        animateEdges: shouldAnimateEdges,
                        animatePulse: shouldAnimatePulse
                    )
                    .frame(width: layout.contentSize.width, height: layout.contentSize.height)
                }
                .frame(height: canvasHeight)
                .overlay(alignment: .bottom) {
                    if overflowsVertically {
                        LinearGradient(
                            colors: [
                                PulsePalette.island.opacity(0),
                                PulsePalette.island.opacity(0.9),
                            ],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .frame(height: 22)
                        .allowsHitTesting(false)
                    }
                }
            }
            .onPreferenceChange(TopologyDagWidthKey.self) { width in
                guard width > 0, abs(width - dagContainerWidth) >= 1 else { return }
                dagContainerWidth = width
            }
            .onAppear {
                if !shouldAnimateEdges && drawerVisible && !reduceMotion && !causalEdges.isEmpty {
                    tracePulseTrigger += 1
                }
            }
            .onChange(of: selectedDagNodeId) { _, _ in
                if !shouldAnimateEdges && drawerVisible && !reduceMotion {
                    tracePulseTrigger += 1
                }
            }
            .task(id: tracePulseTrigger) {
                guard tracePulseTrigger > 0, drawerVisible, !reduceMotion, !shouldAnimateEdges else {
                    traceProgress = 0
                    return
                }
                traceProgress = 0
                await Task.yield()
                guard !Task.isCancelled else { return }
                withAnimation(.easeOut(duration: 0.62)) {
                    traceProgress = 1
                }
            }

            if let activeFrame {
                dagBottomInspectorCard(frame: activeFrame)
            }
        }
    }

    private func dagGraphContent(
        layout: TopologyDagLayout,
        activeFrame: TopologyDagNodeFrame?,
        nodeById: [String: AgentTopologyNode],
        flowingEdgeIds: Set<String>,
        synthesisEdgeIds: Set<String>,
        selectedCausalEdgeIds: Set<String>,
        causalPathEdges: [TopologyDagEdge],
        causalPulseColor: Color,
        animateEdges: Bool,
        animatePulse: Bool
    ) -> some View {
        ZStack(alignment: .topLeading) {
            Group {
                if animateEdges {
                    TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { timeline in
                        dagEdgesCanvas(
                            edges: layout.edges,
                            nodeById: nodeById,
                            flowingEdgeIds: flowingEdgeIds,
                            synthesisEdgeIds: synthesisEdgeIds,
                            selectedCausalEdgeIds: selectedCausalEdgeIds,
                            time: timeline.date.timeIntervalSinceReferenceDate
                        )
                    }
                } else {
                    dagEdgesCanvas(
                        edges: layout.edges,
                        nodeById: nodeById,
                        flowingEdgeIds: flowingEdgeIds,
                        synthesisEdgeIds: synthesisEdgeIds,
                        selectedCausalEdgeIds: selectedCausalEdgeIds,
                        time: nil
                    )
                }
            }
            .frame(width: layout.contentSize.width, height: layout.contentSize.height)
            .allowsHitTesting(false)

            if !animateEdges, drawerVisible, !reduceMotion, !causalPathEdges.isEmpty {
                DagCausalTracePulseOverlay(
                    pathEdges: causalPathEdges,
                    color: causalPulseColor,
                    progress: traceProgress
                )
                .frame(width: layout.contentSize.width, height: layout.contentSize.height)
                .allowsHitTesting(false)
            }

            ForEach(Array(layout.nodes.enumerated()), id: \.element.id) { index, item in
                dagNodeCard(
                    item: item,
                    isSelected: activeFrame?.id == item.id,
                    animated: animatePulse,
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
        flowingEdgeIds: Set<String>,
        synthesisEdgeIds: Set<String>,
        selectedCausalEdgeIds: Set<String>,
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
                let isFlowing = flowingEdgeIds.contains(edge.id)
                let isSynthesisOnly = synthesisEdgeIds.contains(edge.id)
                let isSelectedCausal = selectedCausalEdgeIds.contains(edge.id)

                let baseColor: Color = {
                    if isSevere {
                        return PulsePalette.coral.opacity(isSelectedCausal ? 0.92 : 0.68)
                    }
                    if isWarn {
                        return PulsePalette.amber.opacity(isSelectedCausal ? 0.88 : 0.62)
                    }
                    if isSelectedCausal {
                        return PulsePalette.sky.opacity(0.72)
                    }
                    if edge.isCriticalPath {
                        return PulsePalette.sky.opacity(0.30)
                    }
                    if isFlowing {
                        return PulsePalette.sky.opacity(0.28)
                    }
                    return Color.white.opacity(0.14)
                }()

                var curve = Path()
                curve.move(to: edge.startPoint)
                curve.addCurve(to: edge.endPoint, control1: edge.controlPoint1, control2: edge.controlPoint2)

                let lineWidth: CGFloat = (edge.isCriticalPath || isSelectedCausal) ? 1.05 : 0.85
                context.stroke(
                    curve,
                    with: .color(baseColor),
                    style: StrokeStyle(lineWidth: lineWidth, lineCap: .round)
                )

                // 运行态光纤信号微粒：仅渲染 1 颗 2.5pt 匀速微光信号粒子（配极细淡微芯）
                if isFlowing, let time {
                    let particleColor: Color = {
                        if isSevere { return PulsePalette.coral }
                        if isWarn { return PulsePalette.amber }
                        return PulsePalette.sky
                    }()
                    let travelPeriod: Double = isSynthesisOnly ? 2.6 : (isSevere ? 1.25 : (isWarn ? 2.1 : 1.65))
                    let rawProgress = ((time / travelPeriod) + Double(index) * 0.31).truncatingRemainder(dividingBy: 1.0)
                    let headT = CGFloat(rawProgress < 0 ? rawProgress + 1.0 : rawProgress)
                    let edgeFade = min(1.0, min(headT / 0.14, (1.0 - headT) / 0.14))

                    let headPt = TopologyNodeVisuals.cubicBezierPoint(
                        t: headT,
                        start: edge.startPoint,
                        control1: edge.controlPoint1,
                        control2: edge.controlPoint2,
                        end: edge.endPoint
                    )
                    let headRect = CGRect(x: headPt.x - 1.25, y: headPt.y - 1.25, width: 2.5, height: 2.5)
                    let peakAlpha = isSynthesisOnly ? 0.62 : 0.92
                    context.fill(
                        Path(ellipseIn: headRect),
                        with: .color(particleColor.opacity(peakAlpha * Double(edgeFade)))
                    )
                    let coreRect = CGRect(x: headPt.x - 0.55, y: headPt.y - 0.55, width: 1.1, height: 1.1)
                    context.fill(
                        Path(ellipseIn: coreRect),
                        with: .color(Color.white.opacity((isSynthesisOnly ? 0.45 : 0.68) * Double(edgeFade)))
                    )
                }

                // 起止端口精密锚点（2.0pt）
                let portOpacity = isSelectedCausal ? 0.85 : (isFlowing ? 0.65 : (edge.isCriticalPath ? 0.45 : 0.25))
                let portBaseColor: Color = {
                    if isSevere { return PulsePalette.coral }
                    if isWarn { return PulsePalette.amber }
                    if isSelectedCausal || edge.isCriticalPath || isFlowing { return PulsePalette.sky }
                    return Color.white
                }()
                let startPort = CGRect(x: edge.startPoint.x - 1.0, y: edge.startPoint.y - 1.0, width: 2.0, height: 2.0)
                let endPort = CGRect(x: edge.endPoint.x - 1.0, y: edge.endPoint.y - 1.0, width: 2.0, height: 2.0)
                context.fill(Path(ellipseIn: startPort), with: .color(portBaseColor.opacity(portOpacity)))
                context.fill(Path(ellipseIn: endPort), with: .color(portBaseColor.opacity(portOpacity)))
            }
        }
    }

    private func dagNodeCard(
        item: TopologyDagNodeFrame,
        isSelected: Bool,
        animated: Bool = false,
        phaseOffset: Double = 0
    ) -> some View {
        let node = item.node
        let isAggregated = item.isAggregatedGroup
        let isMarkedFP = !isAggregated && TopologyNodeVisuals.isMarkedFalsePositive(
            node,
            localFalsePositiveNodeIds: localFalsePositiveNodeIds,
            traceFeedbackLookup: traceFeedbackLookup
        )
        let isFinished = isAggregated || TopologyNodeVisuals.isNodeFinished(node, waveIsRunning: waveIsRunning)
        let accent = isAggregated
            ? PulsePalette.mutedSage
            : TopologyNodeVisuals.accentColor(for: node, markedFalsePositive: isMarkedFP, waveIsRunning: waveIsRunning)
        let motion = isAggregated
            ? .still
            : TopologyNodeVisuals.motionMode(for: node, markedFalsePositive: isMarkedFP, waveIsRunning: waveIsRunning)
        let isSevere = !isAggregated && TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isMarkedFP)
        let isWarn = !isAggregated && TopologyNodeVisuals.isWarning(node, markedFalsePositive: isMarkedFP, waveIsRunning: waveIsRunning)
        let hasWarning = isSevere || isWarn
        let isHealthyDone = isAggregated || (node.status == .done && !isSevere) || (!waveIsRunning && node.status != .aborted && !hasWarning)
        let borderColor: Color = isSelected
            ? PulsePalette.sky.opacity(0.45)
            : (hasWarning ? accent.opacity(0.42) : Color.white.opacity(0.07))
        let fillColor: Color = isSelected
            ? Color(agentPulseHex: 0xEBF2FF).opacity(0.075)
            : Color(agentPulseHex: 0xEBF2FF).opacity(0.03)
        let displayTitle = isAggregated
            ? (readableWaveText(node.label) ?? node.label)
            : TopologyNodeVisuals.displayLabel(for: node, in: topology.nodes)
        let subtitleText: String = {
            if isAggregated {
                return TopologyNodeVisuals.formatAggregatedSummarySubtitle(for: item.aggregatedHealthyNodes)
            }
            if isFinished {
                return WaveSubtasksSection.formatAttributionBadge(node.attribution, depth: node.depth, isFinished: true)
            }
            let durationText = WaveSubtasksSection.formatCompactTopologyDuration(node.attribution.elapsedMs)
            let sharePct = Int((min(1.0, max(0.0, node.attribution.durationShare)) * 100.0).rounded())
            return node.depth > 0 ? "\(durationText) · \(sharePct)%" : durationText
        }()

        let isCompactHeight = item.frame.height <= 36

        return Button {
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                selectedDagNodeId = item.id
            }
            if !isAggregated {
                prefetchTraceDetailIfNeeded(for: node.id)
            }
        } label: {
            VStack(alignment: .leading, spacing: isCompactHeight ? 2 : 3) {
                HStack(spacing: 5) {
                    if isHealthyDone {
                        Image(systemName: "checkmark")
                            .font(.system(size: 8.5, weight: .semibold))
                            .foregroundStyle(isAggregated ? PulsePalette.mutedSage : PulsePalette.emerald.opacity(0.88))
                            .frame(width: 9, height: 9, alignment: .center)
                    } else {
                        TopologyPulseIndicator(
                            color: accent,
                            coreDiameter: 5.5,
                            maxRingDiameter: 11,
                            motionMode: motion,
                            animated: animated,
                            phaseOffset: phaseOffset,
                            hollow: !isAggregated && node.status == .aborted
                        )
                        .frame(width: 9, height: 9, alignment: .center)
                    }

                    Text(displayTitle)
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
            .padding(.vertical, isCompactHeight ? 4 : 5)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .background(fillColor)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(borderColor, lineWidth: isSelected ? 0.75 : 0.5)
            )
            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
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
                .fill(PulsePalette.silkSubFill)
        )
    }

    private func dagBottomInspectorCard(node: AgentTopologyNode) -> some View {
        let isFinished = TopologyNodeVisuals.isNodeFinished(node, waveIsRunning: waveIsRunning)
        let isMarkedFP = TopologyNodeVisuals.isMarkedFalsePositive(
            node,
            localFalsePositiveNodeIds: localFalsePositiveNodeIds,
            traceFeedbackLookup: traceFeedbackLookup
        )
        let accent = TopologyNodeVisuals.accentColor(for: node, markedFalsePositive: isMarkedFP, waveIsRunning: waveIsRunning)
        let traceId = TopologyNodeVisuals.trimmedTraceId(for: node)
        let remediation = Self.resolvedRemediationAction(
            for: node,
            isMarkedFP: isMarkedFP,
            waveIsRunning: waveIsRunning
        )
        let isAlert = TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isMarkedFP)
        let diffFilePath = isAlert ? firstInspectableFilePath(for: node) : nil
        let reason = TopologyNodeVisuals.primaryReasonText(for: node) ?? "运行正常"
        let allFiles = formatUniqueFileNames(node)
        let filesExpanded = expandedFilesNodeIds.contains(node.id)
        let shareDetail = TopologyNodeVisuals.siblingDurationShareDetail(
            for: node,
            in: topology.nodes,
            waveIsRunning: waveIsRunning
        )
        let isEvidenceOpen = expandedEvidenceNodeIds.contains(node.id)
        let rawMetricBadge = isFinished
            ? WaveSubtasksSection.formatAttributionBadge(node.attribution, depth: node.depth, isFinished: true)
            : TopologyNodeVisuals.formatInspectorMetrics(node.attribution, depth: node.depth)
        let metricBadge = TopologyNodeVisuals.compactInspectorMetricBadge(
            baseMetric: rawMetricBadge,
            shareDetail: shareDetail
        )
        let hasFooterActions = traceId != nil
            || remediation != nil
            || (diffFilePath != nil && onOpenNodeDiff != nil)
            || (isAlert && onJumpToHost != nil)
        let showsFooterRow = !allFiles.isEmpty || hasFooterActions
        let isAttentionState = TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isMarkedFP)
            || TopologyNodeVisuals.isWarning(node, markedFalsePositive: isMarkedFP, waveIsRunning: waveIsRunning)

        return VStack(alignment: .leading, spacing: 7) {
            // 1. 顶栏：节点名 + 状态胶囊 | 合并后的紧凑指标（含耗时占比）
            HStack(alignment: .center, spacing: 6) {
                Circle()
                    .fill(accent)
                    .frame(width: 6, height: 6)

                Text(TopologyNodeVisuals.displayLabel(for: node, in: topology.nodes))
                    .font(NotchTypography.rowPrimaryStrong)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)

                TopologyNodeVisuals.statusPills(for: node, markedFalsePositive: isMarkedFP, waveIsRunning: waveIsRunning)

                Spacer(minLength: 6)

                if !metricBadge.isEmpty {
                    Text(metricBadge)
                        .font(NotchTypography.microBadgeMono)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .lineLimit(1)
                        .fixedSize()
                        .help(shareDetail ?? rawMetricBadge)
                }
            }

            // 2. 主结论 / 诊断说明
            Text(reason)
                .font(NotchTypography.rowSecondaryRegular)
                .foregroundStyle(isAttentionState ? PulsePalette.bodyText.opacity(0.88) : PulsePalette.secondaryText)
                .lineLimit(4)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)
                .help(reason)

            // 3. 底栏：左改动文件胶囊 + 右侧操作按钮同行对齐（彻底消灭左下角大块留白与拦腰截碎的 3 文件平铺）
            if showsFooterRow {
                HStack(alignment: .center, spacing: 8) {
                    if allFiles.count == 1, let onlyFile = allFiles.first {
                        HStack(spacing: 4) {
                            Image(systemName: "doc.text")
                                .font(.system(size: 9, weight: .medium))
                            Text(onlyFile)
                                .font(NotchTypography.microBadgeMono)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .foregroundStyle(PulsePalette.metaText)
                        .help(onlyFile)
                    } else if allFiles.count >= 2 {
                        Button {
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                if filesExpanded {
                                    expandedFilesNodeIds.remove(node.id)
                                } else {
                                    expandedFilesNodeIds.insert(node.id)
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "doc.text")
                                    .font(.system(size: 9, weight: .medium))
                                Text("改动 \(allFiles.count) 个文件")
                                    .font(NotchTypography.microBadgeMedium)
                                    .monospacedDigit()
                                Image(systemName: filesExpanded ? "chevron.up" : "chevron.down")
                                    .font(.system(size: 8, weight: .semibold))
                            }
                            .foregroundStyle(filesExpanded ? PulsePalette.primaryText : PulsePalette.secondaryText)
                            .padding(.horizontal, 7)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.white.opacity(filesExpanded ? 0.10 : 0.05))
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .fixedSize()
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help(allFiles.joined(separator: "\n"))
                    }

                    Spacer(minLength: 4)

                    if let traceId {
                        evidenceToggleButton(nodeId: node.id, traceId: traceId, isOpen: isEvidenceOpen)
                        if !isMarkedFP {
                            markFalsePositiveButton(nodeId: node.id, traceId: traceId)
                        }
                    }

                    if let diffFilePath, let onOpenNodeDiff {
                        openNodeDiffButton(filePath: diffFilePath, action: onOpenNodeDiff)
                    }

                    if isAlert, let onJumpToHost {
                        jumpToHostActionButton(action: onJumpToHost)
                    }

                    if let remediation {
                        copyRemediationButton(nodeId: node.id, prompt: remediation.prompt, label: remediation.label)
                    }
                }
            }

            // 4. 按需展开：完整改动文件列表（每行 1 文件，绝不拦腰截碎）
            if filesExpanded && allFiles.count >= 2 {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(allFiles, id: \.self) { fileName in
                        HStack(spacing: 5) {
                            Image(systemName: "doc.text")
                                .font(.system(size: 8.5, weight: .regular))
                                .foregroundStyle(PulsePalette.metaText)
                            Text(fileName)
                                .font(NotchTypography.microBadgeMono)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .textSelection(.enabled)
                        }
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.white.opacity(0.03))
                )
            }

            if isEvidenceOpen, let traceId {
                traceEvidenceBlock(node: node, traceId: traceId, isMarkedFP: isMarkedFP)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(PulsePalette.silkSubFill)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Color.white.opacity(0.07), lineWidth: 0.5)
        )
    }

    // MARK: - 4. 依据抽屉、误报与复制纠偏按钮

    @ViewBuilder
    private func traceEvidenceBlock(node: AgentTopologyNode, traceId: String, isMarkedFP: Bool) -> some View {
        let detail = traceDetailLookup?(traceId)
        let isLoading = traceLoadingLookup?(traceId) ?? false

        VStack(alignment: .leading, spacing: 3) {
            if let detail {
                let ruleText = detail.ruleId.trimmingCharacters(in: .whitespacesAndNewlines)
                let summaryText = detail.evidence.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                if !ruleText.isEmpty || !summaryText.isEmpty {
                    let combinedText = [ruleText, summaryText].filter { !$0.isEmpty }.joined(separator: " · ")
                    Text(combinedText)
                        .font(NotchTypography.rowSecondaryRegular)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(nil)
                        .fixedSize(horizontal: false, vertical: true)
                        .help(combinedText)
                }
                if let files = detail.evidence.affectedFiles, !files.isEmpty {
                    let names = files.map { URL(fileURLWithPath: $0).lastPathComponent }
                    let evidenceFilesKey = "evidence:\(node.id)"
                    let isFilesExpanded = expandedFilesNodeIds.contains(evidenceFilesKey)
                    let shownNames = isFilesExpanded ? names : Array(names.prefix(3))
                    let suffix = (!isFilesExpanded && names.count > 3) ? " 等 \(names.count) 项" : (isFilesExpanded && names.count > 3 ? "（收起）" : "")
                    let text = "涉及：\(shownNames.joined(separator: ", "))\(suffix)"
                    if names.count > 3 {
                        Button {
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                if isFilesExpanded {
                                    expandedFilesNodeIds.remove(evidenceFilesKey)
                                } else {
                                    expandedFilesNodeIds.insert(evidenceFilesKey)
                                }
                            }
                        } label: {
                            Text(text)
                                .font(NotchTypography.microBadgeMono)
                                .foregroundStyle(PulsePalette.metaText)
                                .lineLimit(isFilesExpanded ? nil : 1)
                                .fixedSize(horizontal: false, vertical: isFilesExpanded)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help(files.joined(separator: "\n"))
                    } else {
                        Text(text)
                            .font(NotchTypography.microBadgeMono)
                            .foregroundStyle(PulsePalette.metaText)
                            .lineLimit(nil)
                            .fixedSize(horizontal: false, vertical: true)
                            .help(files.joined(separator: "\n"))
                    }
                }
            } else if isLoading {
                Text("正在读取判定依据…")
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(PulsePalette.metaText)
            } else {
                let fallback = node.reconciliation.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                let fallbackText = fallback.isEmpty ? "暂无更多证据详情" : fallback
                Text(fallbackText)
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
                    .help(fallbackText)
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
            Text(isOpen ? "收起依据" : "依据")
                .font(NotchTypography.microBadgeMedium)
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
                // 保持当前选中节点与依据状态不蒸发，原地刷新为“已标误报”。
                expandedEvidenceNodeIds.insert(nodeId)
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
            Text(isCopied ? "已复制" : label)
                .font(NotchTypography.microBadgeMedium)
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
        .help("复制定向修复指令，粘贴给主控 AI 处理此子任务异常")
    }

    private func openNodeDiffButton(filePath: String, action: @escaping (String) -> Void) -> some View {
        Button {
            action(filePath)
        } label: {
            Text("看 Diff")
                .font(NotchTypography.microBadgeMedium)
                .foregroundStyle(PulsePalette.bodyText)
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
        .help("打开只读 Diff 审阅窗查看该子任务改动的文件")
    }

    private func jumpToHostActionButton(action: @escaping () -> Void) -> some View {
        Button {
            action()
        } label: {
            HStack(spacing: 3) {
                Text("去窗口")
                    .font(NotchTypography.microBadgeMedium)
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 8, weight: .semibold))
            }
            .foregroundStyle(PulsePalette.bodyText)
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
        .help("切回对应的 Agent 宿主窗口继续处理")
    }

    // MARK: - Helpers

    private func formatUniqueFileNames(_ node: AgentTopologyNode) -> [String] {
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
        return uniqueNames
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

/// 静态/已完成态单次因果寻迹微光粒子叠加层：仅在 `0 < progress < 1` 动画期间绘制 1 颗 `2.5pt` 粒子，
/// 动画结束（`progress == 0` 或 `1`）立即退化为 `EmptyView()`，实现 0 常驻 CPU。
private struct DagCausalTracePulseOverlay: View, Animatable {
    let pathEdges: [TopologyDagEdge]
    let color: Color
    var progress: CGFloat

    var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    var body: some View {
        if progress > 0.001, progress < 0.999, !pathEdges.isEmpty {
            Canvas { context, _ in
                let totalSegments = CGFloat(pathEdges.count)
                let scaled = progress * totalSegments
                let segIndex = min(pathEdges.count - 1, max(0, Int(floor(scaled))))
                let localT = scaled - CGFloat(segIndex)
                let edge = pathEdges[segIndex]
                let pt = TopologyNodeVisuals.cubicBezierPoint(
                    t: localT,
                    start: edge.startPoint,
                    control1: edge.controlPoint1,
                    control2: edge.controlPoint2,
                    end: edge.endPoint
                )
                let edgeFade = min(1.0, min(progress / 0.10, (1.0 - progress) / 0.10))
                let headRect = CGRect(x: pt.x - 1.25, y: pt.y - 1.25, width: 2.5, height: 2.5)
                context.fill(
                    Path(ellipseIn: headRect),
                    with: .color(color.opacity(0.92 * Double(edgeFade)))
                )
                let coreRect = CGRect(x: pt.x - 0.55, y: pt.y - 0.55, width: 1.1, height: 1.1)
                context.fill(
                    Path(ellipseIn: coreRect),
                    with: .color(Color.white.opacity(0.68 * Double(edgeFade)))
                )
            }
        }
    }
}
