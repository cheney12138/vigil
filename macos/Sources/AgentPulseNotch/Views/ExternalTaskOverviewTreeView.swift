import Foundation
import SwiftUI

// ============================================================================
// ExternalTaskOverviewTreeView — 父子外部任务「全部」页签单卡 OLED 树总览
//
// 设计原则：
// 1. 全卡仅 1 只 48pt 主玉守（Parent Header），告别多子单堆叠重复吉祥物与冗余大卡；
// 2. 内嵌 OLED 树画布复用 `TopologyOLED` / `TopologyTreeRailRow` / `TopologyRunningArcRing`
//    单通 100% 不透明实色树轨（零重叠、零嵌套纵向 ScrollView）；
// 3. 点击任意子任务行切换至该子单独立页签；存在 `parentWave` 时点击父任务抬头原地钻入
//    父任务完整 `WaveCard`，并可通过顶栏「‹ 返回父子总览」一键退回。
// ============================================================================

struct ExternalTaskOverviewChildRow: Equatable, Identifiable {
    let node: ExternalTaskNode
    let depth: Int
    let level: Int
    let matchedWave: WorkWave?
    let liveStatus: ExternalTaskNodeLiveStatus
    let isAlert: Bool
    let isRunning: Bool
    let isDone: Bool
    let railMeta: TopologyTreeRailRowMeta
    let elbowColor: Color

    var id: String { node.id }
}

struct ExternalTaskOverviewTreeModel: Equatable {
    let rootNode: ExternalTaskNode?
    let rootIdentifier: String?
    let rootTitle: String
    let parentWave: WorkWave?
    let children: [ExternalTaskOverviewChildRow]
    let runningCount: Int
    let alertCount: Int
    let doneCount: Int
    let isAllDone: Bool

    static func nonEmptyTrimmed(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// 去除冗余「执行：/处理：」前缀并压成单行，保留完整语义以充分利用 500pt 行宽。
    static func cleanDisplayTitle(_ rawTitle: String) -> String {
        var text = singleLinePrompt(rawTitle)
        for prefix in ["执行：", "执行:", "处理：", "处理:"] {
            if text.hasPrefix(prefix) {
                text = String(text.dropFirst(prefix.count))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                break
            }
        }
        return text
    }

    static func remoteStatusText(for node: ExternalTaskNode) -> String {
        let lower = node.status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        switch lower {
        case "in_review":
            return "待验收"
        case "in_progress", "running":
            return "进行中"
        default:
            if node.isCompleted { return "已关单" }
            if node.isInProgress { return "进行中" }
            return "待执行"
        }
    }

    static func waveMatchesRoot(
        _ wave: WorkWave,
        rootNode: ExternalTaskNode?,
        req: ExternalTaskContext
    ) -> Bool {
        if let rootNode {
            return ExternalTaskWaveMatcher.wave(wave, matches: rootNode)
        }
        let targetId = nonEmptyTrimmed(req.rootIssueId) ?? nonEmptyTrimmed(req.issueId)
        let targetIdent = nonEmptyTrimmed(req.rootIdentifier) ?? nonEmptyTrimmed(req.identifier)

        func contextMatches(_ ctx: ExternalTaskContext?) -> Bool {
            guard let ctx else { return false }
            if let targetId, let ctxId = nonEmptyTrimmed(ctx.issueId), ctxId == targetId {
                return true
            }
            if let targetIdent,
               let ctxIdent = nonEmptyTrimmed(ctx.identifier),
               ctxIdent.caseInsensitiveCompare(targetIdent) == .orderedSame {
                return true
            }
            return false
        }

        if let waveTask = wave.externalTask {
            return contextMatches(waveTask)
        }
        return wave.workers.contains { contextMatches($0.externalTask) }
    }

    static func parentWaveSubtitle(for wave: WorkWave) -> String? {
        if wave.isRunning {
            return readableWaveText(wave.currentStepLabel ?? "")
                ?? readableWaveText(wave.liveProgressNote ?? "")
                ?? wave.liveWorkerNarrative.flatMap { readableWaveText($0) }
                ?? readableWaveText(wave.summary)
                ?? "运行中"
        }
        if wave.health == .alert || wave.hasVisibleRedAlert() {
            return readableWaveText(wave.activeGuardrail?.reason ?? "")
                ?? readableWaveText(wave.stopAttribution?.reason ?? "")
                ?? readableWaveText(wave.deliveryReceipt?.summary ?? "")
                ?? readableWaveText(wave.summary)
                ?? "需要关注"
        }
        return readableWaveText(wave.deliveryReceipt?.summary ?? "")
            ?? readableWaveText(wave.summary)
            ?? "已完成"
    }

    static func childRowSubtitle(for row: ExternalTaskOverviewChildRow) -> String? {
        guard let wave = row.matchedWave else { return nil }
        if row.isAlert {
            return readableWaveText(wave.activeGuardrail?.reason ?? "")
                ?? readableWaveText(wave.activeAlertBanner ?? "")
                ?? readableWaveText(wave.stopAttribution?.reason ?? "")
                ?? readableWaveText(wave.deliveryReceipt?.summary ?? "")
                ?? readableWaveText(wave.summary)
                ?? "需要关注"
        }
        if row.isRunning {
            return readableWaveText(wave.currentStepLabel ?? "")
                ?? readableWaveText(wave.liveProgressNote ?? "")
                ?? wave.liveWorkerNarrative.flatMap { readableWaveText($0) }
                ?? readableWaveText(wave.summary)
        }
        if row.isDone {
            return readableWaveText(wave.deliveryReceipt?.summary ?? "")
                ?? readableWaveText(wave.summary)
                ?? (row.liveStatus == .completed ? "已关单" : "已完成")
        }
        return nil
    }

    static func contextRingPayload(for wave: WorkWave) -> (used: Int, window: Int, ratio: Double?)? {
        if let telemetry = wave.liveTelemetry,
           let latest = telemetry.latestContextTokens,
           let window = telemetry.contextWindowTokens,
           latest > 0, window > 0 {
            return (latest, window, telemetry.contextFillRatio)
        }
        if let hygiene = wave.sessionHygiene,
           let latest = hygiene.latestContextTokens,
           let window = hygiene.contextWindowTokens,
           latest > 0, window > 0 {
            return (latest, window, hygiene.contextFillRatio)
        }
        return nil
    }

    static func build(
        req: ExternalTaskContext,
        visibleTree: [ExternalTaskNode],
        focusedWaves: [WorkWave]
    ) -> ExternalTaskOverviewTreeModel {
        let rootNode = visibleTree.first { ExternalTaskRequirementStrip.isRootParentNode($0, req: req) }
        let rootIdentifier = nonEmptyTrimmed(rootNode?.identifier)
            ?? nonEmptyTrimmed(req.rootIdentifier)
            ?? nonEmptyTrimmed(req.identifier)
        let rootTitle: String = {
            if let title = nonEmptyTrimmed(rootNode?.title)
                ?? nonEmptyTrimmed(req.rootTitle)
                ?? nonEmptyTrimmed(req.title) {
                return cleanDisplayTitle(title)
            }
            let providerName = req.displayProviderName
            return providerName == "外部任务" ? "外部任务协作" : "\(providerName) 协作任务"
        }()

        let subIssueTabs = ExternalTaskRequirementStrip.subIssueNodes(from: visibleTree, req: req)

        // 父任务自身 wave：严格排除任何匹配子单的 wave，运行中优先、其余取最新一条。
        let parentCandidates = focusedWaves.filter { wave in
            let matchesAnySubIssue = subIssueTabs.contains { ExternalTaskWaveMatcher.wave(wave, matches: $0) }
            guard !matchesAnySubIssue else { return false }
            return waveMatchesRoot(wave, rootNode: rootNode, req: req)
        }
        let parentWave = parentCandidates.first(where: \.isRunning) ?? parentCandidates.first

        // 预先计算每个子单的状态与稳定原始索引，便于 DFS 兄弟排序。
        struct PreparedNode {
            let node: ExternalTaskNode
            let originalIndex: Int
            let matchedWave: WorkWave?
            let liveStatus: ExternalTaskNodeLiveStatus
            let isAlert: Bool
            let isRunning: Bool
            let isDone: Bool

            var sortBucket: Int {
                (isAlert || isRunning) ? 0 : 1
            }
        }

        var subIssueById: [String: PreparedNode] = [:]
        subIssueById.reserveCapacity(subIssueTabs.count)
        var preparedList: [PreparedNode] = []
        preparedList.reserveCapacity(subIssueTabs.count)

        for (index, node) in subIssueTabs.enumerated() {
            let matchingWaves = focusedWaves.filter { ExternalTaskWaveMatcher.wave($0, matches: node) }
            let matchedWave = matchingWaves.first(where: \.isRunning) ?? matchingWaves.first
            let liveStatus = ExternalTaskWaveMatcher.status(for: node, in: focusedWaves)
            let isRunning: Bool = {
                if matchedWave?.isRunning == true { return true }
                if case .running = liveStatus { return true }
                return false
            }()
            let isRunningAlert: Bool = {
                if case .running(let hasRedAlert, let hasWaitingUser, _) = liveStatus {
                    return hasRedAlert || hasWaitingUser
                }
                return false
            }()
            let isWaveAlert: Bool = {
                guard let wave = matchedWave else { return false }
                return wave.health == .alert || wave.hasVisibleRedAlert() || wave.hasWaitingUser
            }()
            let isAlert = isRunningAlert || isWaveAlert
            let isDone: Bool = {
                guard !isRunning && !isAlert else { return false }
                switch liveStatus {
                case .completed, .localDone:
                    return true
                case .running, .pending:
                    return false
                }
            }()

            let prepared = PreparedNode(
                node: node,
                originalIndex: index,
                matchedWave: matchedWave,
                liveStatus: liveStatus,
                isAlert: isAlert,
                isRunning: isRunning,
                isDone: isDone
            )
            preparedList.append(prepared)
            if subIssueById[node.id] == nil {
                subIssueById[node.id] = prepared
            }
        }

        // 建立子单内部父→子映射（未挂到其它子单的节点直接挂在根节点下 depth = 1）。
        var childrenByParent: [String: [PreparedNode]] = [:]
        var topLevel: [PreparedNode] = []
        for prepared in preparedList {
            if let parentId = nonEmptyTrimmed(prepared.node.parentIssueId),
               parentId != prepared.node.id,
               subIssueById[parentId] != nil {
                childrenByParent[parentId, default: []].append(prepared)
            } else {
                topLevel.append(prepared)
            }
        }

        func sortSiblings(_ items: [PreparedNode]) -> [PreparedNode] {
            items.sorted { lhs, rhs in
                if lhs.sortBucket != rhs.sortBucket {
                    return lhs.sortBucket < rhs.sortBucket
                }
                return lhs.originalIndex < rhs.originalIndex
            }
        }

        var ordered: [(prepared: PreparedNode, depth: Int)] = []
        ordered.reserveCapacity(preparedList.count)
        var visited = Set<String>()

        func dfs(_ item: PreparedNode, depth: Int) {
            guard visited.insert(item.node.id).inserted else { return }
            ordered.append((prepared: item, depth: depth))
            let nested = sortSiblings(childrenByParent[item.node.id] ?? [])
            for child in nested {
                dfs(child, depth: depth + 1)
            }
        }

        for item in sortSiblings(topLevel) {
            dfs(item, depth: 1)
        }
        // 环路兜底：保证所有可见子单均不丢失。
        for item in sortSiblings(preparedList) where !visited.contains(item.node.id) {
            dfs(item, depth: 1)
        }

        let levels = ordered.map { TopologyTreeRailGeometry.visualLevel(for: $0.depth) }
        let railMetas = TopologyTreeRailRowMeta.compute(forLevels: levels)

        let anyAlert = ordered.contains { $0.prepared.isAlert }
        let anyRunning = ordered.contains { $0.prepared.isRunning }
        let allDone = !ordered.isEmpty && ordered.allSatisfy { $0.prepared.isDone }

        var runningCount = 0
        var alertCount = 0
        var doneCount = 0

        let rows: [ExternalTaskOverviewChildRow] = zip(ordered, railMetas).map { entry, meta in
            let p = entry.prepared
            if p.isRunning { runningCount += 1 }
            if p.isAlert { alertCount += 1 }
            if p.isDone { doneCount += 1 }

            let elbowColor: Color
            if anyAlert {
                elbowColor = p.isAlert ? TopologyOLED.railAlert : TopologyOLED.railNeutral
            } else if anyRunning {
                elbowColor = p.isRunning ? TopologyOLED.railRunning : TopologyOLED.railNeutral
            } else if allDone {
                elbowColor = TopologyOLED.railAllDone
            } else {
                elbowColor = TopologyOLED.railNeutral
            }

            return ExternalTaskOverviewChildRow(
                node: p.node,
                depth: entry.depth,
                level: meta.level,
                matchedWave: p.matchedWave,
                liveStatus: p.liveStatus,
                isAlert: p.isAlert,
                isRunning: p.isRunning,
                isDone: p.isDone,
                railMeta: meta,
                elbowColor: elbowColor
            )
        }

        return ExternalTaskOverviewTreeModel(
            rootNode: rootNode,
            rootIdentifier: rootIdentifier,
            rootTitle: rootTitle,
            parentWave: parentWave,
            children: rows,
            runningCount: runningCount,
            alertCount: alertCount,
            doneCount: doneCount,
            isAllDone: allDone
        )
    }
}

struct ExternalTaskAllOverviewTreeCard: View {
    let store: PulseStore
    let workspace: WorkspaceSummary
    let req: ExternalTaskContext
    let visibleTree: [ExternalTaskNode]
    let focusedWaves: [WorkWave]
    let onSelectSubIssue: (String) -> Void
    let onInspectParentWave: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible
    @State private var isParentHeaderHovered = false
    @State private var hoveredChildId: String? = nil

    private var model: ExternalTaskOverviewTreeModel {
        ExternalTaskOverviewTreeModel.build(
            req: req,
            visibleTree: visibleTree,
            focusedWaves: focusedWaves
        )
    }

    private func resolvedAgentType(for model: ExternalTaskOverviewTreeModel) -> String {
        if let agent = model.parentWave?.agentTypes
            .map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) })
            .first(where: { !$0.isEmpty }) {
            return agent
        }
        if let agent = workspace.agentTypes
            .map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) })
            .first(where: { !$0.isEmpty }) {
            return agent
        }
        for child in model.children {
            if let agent = child.matchedWave?.agentTypes
                .map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) })
                .first(where: { !$0.isEmpty }) {
                return agent
            }
        }
        return "pi"
    }

    var body: some View {
        let currentModel = model
        let isAnyActive = currentModel.parentWave?.isRunning == true || currentModel.runningCount > 0
        let shouldAnimate = drawerVisible && !reduceMotion

        VStack(alignment: .leading, spacing: 10) {
            parentHeader(for: currentModel, isProcessing: isAnyActive)

            oledChildrenTreeCanvas(for: currentModel, animated: shouldAnimate)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .background(Color.clear)
    }

    @ViewBuilder
    private func parentHeader(
        for model: ExternalTaskOverviewTreeModel,
        isProcessing: Bool
    ) -> some View {
        let canInspectParent = model.parentWave != nil
        let mascotMetrics = WaveCard.headerMascotMetrics(hasSecondaryHeaderContent: true)
        let headerBody = HStack(alignment: .center, spacing: 8) {
            Color.clear
                .frame(width: mascotMetrics.layoutWidth, height: mascotMetrics.layoutHeight)
                .overlay(alignment: .center) {
                    AgentLogoView(
                        agentType: resolvedAgentType(for: model),
                        isProcessing: isProcessing,
                        size: mascotMetrics.visualSize,
                        isVisible: drawerVisible
                    )
                    .offset(x: mascotMetrics.opticalOffsetX, y: mascotMetrics.opticalOffsetY)
                }
                .allowsHitTesting(false)

            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .center, spacing: 6) {
                    Text("父任务")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundStyle(PulsePalette.secondaryText)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(Color.white.opacity(0.07))
                        )
                        .fixedSize()

                    if let identifier = model.rootIdentifier {
                        Text(identifier)
                            .font(.system(size: 12, weight: .regular, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.secondaryText)
                            .fixedSize()
                    }

                    Text(model.rootTitle)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    Spacer(minLength: 6)

                    parentHeaderRightMeta(for: model)
                }

                parentHeaderSubtitle(for: model)
            }
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 2)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(canInspectParent && isParentHeaderHovered ? TopologyOLED.rowHoverFill : Color.clear)
        )
        .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))

        if canInspectParent {
            Button {
                onInspectParentWave()
            } label: {
                headerBody
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { hovering in
                withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                    isParentHeaderHovered = hovering
                }
            }
            .help("查看父任务完整执行记录与 Diff")
        } else {
            headerBody
        }
    }

    @ViewBuilder
    private func parentHeaderRightMeta(for model: ExternalTaskOverviewTreeModel) -> some View {
        if let parentWave = model.parentWave {
            HStack(alignment: .center, spacing: 6) {
                if parentWave.isRunning {
                    LiveElapsedText(
                        startedAtMs: parentWave.startedAt,
                        tint: PulsePalette.metaText,
                        prefix: "",
                        font: .system(size: 11.5, weight: .regular, design: .monospaced),
                        useClockFormat: true
                    )
                } else if let duration = parentWave.durationSeconds {
                    Text(clockDurationText(duration))
                        .font(.system(size: 11.5, weight: .regular, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .fixedSize()
                }

                if store.contextDisplayMode != .hidden,
                   let ring = ExternalTaskOverviewTreeModel.contextRingPayload(for: parentWave) {
                    SchemeAContextRingView(
                        usedTokens: ring.used,
                        windowTokens: ring.window,
                        ratio: ring.ratio,
                        showsTokenRatio: store.contextDisplayMode == .ringPercentTokens
                    )
                }

                Image(systemName: "chevron.right")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(PulsePalette.metaText.opacity(isParentHeaderHovered ? 0.95 : 0.6))
                    .frame(width: 10, height: 10)
            }
            .fixedSize(horizontal: true, vertical: false)
        } else if model.alertCount > 0 {
            Text("\(model.alertCount) 需关注")
                .font(.system(size: 11.5, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(TopologyOLED.alertAccent)
                .fixedSize()
        } else if model.runningCount > 0 {
            Text("\(model.runningCount) 运行中")
                .font(.system(size: 11.5, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(TopologyOLED.runningAccent)
                .fixedSize()
        } else if model.isAllDone {
            let allClosed = model.children.allSatisfy { $0.liveStatus == .completed }
            Text("\(model.doneCount)/\(model.children.count) \(allClosed ? "已关单" : "待验收")")
                .font(.system(size: 11.5, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(TopologyOLED.doneAccent)
                .fixedSize()
        } else {
            Text("\(model.children.count) 子任务")
                .font(.system(size: 11.5, weight: .regular))
                .monospacedDigit()
                .foregroundStyle(PulsePalette.metaText)
                .fixedSize()
        }
    }

    @ViewBuilder
    private func parentHeaderSubtitle(for model: ExternalTaskOverviewTreeModel) -> some View {
        if let parentWave = model.parentWave,
           let subtitle = ExternalTaskOverviewTreeModel.parentWaveSubtitle(for: parentWave) {
            HStack(alignment: .center, spacing: 5) {
                if parentWave.isRunning {
                    Circle()
                        .fill(PulsePalette.emerald)
                        .frame(width: 5, height: 5)
                } else if parentWave.health == .alert || parentWave.hasVisibleRedAlert() {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(TopologyOLED.alertAccent)
                } else {
                    Image(systemName: "checkmark")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(TopologyOLED.doneAccent)
                }

                Text(subtitle)
                    .font(.system(size: 11.5, weight: .regular))
                    .foregroundStyle(
                        parentWave.isRunning
                            ? PulsePalette.secondaryText
                            : ((parentWave.health == .alert || parentWave.hasVisibleRedAlert())
                                ? TopologyOLED.alertText
                                : PulsePalette.secondaryText)
                    )
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
        } else {
            let summary = ExternalTaskRequirementStrip.progressSummaryText(
                visibleTree: visibleTree,
                waves: focusedWaves
            )
            if !summary.isEmpty {
                Text(summary)
                    .font(.system(size: 11.5, weight: .regular))
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
        }
    }

    private func oledChildrenTreeCanvas(
        for model: ExternalTaskOverviewTreeModel,
        animated: Bool
    ) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(PulsePalette.metaText)
                    .frame(width: 14, height: 14)

                Text("包含 \(model.children.count) 个子任务")
                    .font(.system(size: 11.5, weight: .regular))
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)

                Spacer(minLength: 8)

                if model.runningCount > 0 {
                    Text("\(model.runningCount) 运行中")
                        .font(.system(size: 11.5, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(TopologyOLED.runningAccent)
                        .fixedSize()
                } else if model.alertCount > 0 {
                    Text("\(model.alertCount) 需关注")
                        .font(.system(size: 11.5, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(TopologyOLED.alertAccent)
                        .fixedSize()
                }
            }
            .padding(.bottom, 2)

            ForEach(Array(model.children.enumerated()), id: \.element.id) { index, item in
                TopologyTreeRailRow(
                    meta: item.railMeta,
                    topPadding: index == 0 ? 4 : 6,
                    elbowColor: item.elbowColor,
                    showDirectChildStub: item.railMeta.hasVisibleDirectChild && item.level < 3
                ) {
                    childRowButton(item, animated: animated)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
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

    private func childRowButton(
        _ item: ExternalTaskOverviewChildRow,
        animated: Bool
    ) -> some View {
        let isHovered = hoveredChildId == item.node.id
        let cleanTitle = ExternalTaskOverviewTreeModel.cleanDisplayTitle(item.node.title)
        let trimmedIdentifier = item.node.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        let subtitle = ExternalTaskOverviewTreeModel.childRowSubtitle(for: item)

        return Button {
            onSelectSubIssue(item.node.id)
        } label: {
            VStack(alignment: .leading, spacing: 1) {
                HStack(alignment: .center, spacing: 7) {
                    childStatusGlyph(for: item, animated: animated)
                        .frame(
                            width: TopologyTreeRailGeometry.glyphSize,
                            height: TopologyTreeRailGeometry.glyphSize
                        )

                    if !trimmedIdentifier.isEmpty {
                        Text(trimmedIdentifier)
                            .font(.system(size: 11.5, weight: .regular, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.secondaryText)
                            .fixedSize()
                    }

                    Text(cleanTitle.isEmpty ? trimmedIdentifier : cleanTitle)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    HStack(spacing: 5) {
                        childRightMeta(for: item)

                        Image(systemName: "chevron.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(PulsePalette.metaText.opacity(isHovered ? 0.95 : 0.6))
                            .frame(width: 10, height: 10)
                    }
                    .fixedSize(horizontal: true, vertical: false)
                }
                .frame(height: TopologyTreeRailGeometry.headerHeight)

                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.system(size: 11, weight: .regular))
                        .foregroundStyle(childSubtitleColor(for: item))
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .padding(.leading, 21)
                        .padding(.bottom, 2)
                }
            }
            .padding(.trailing, 4)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(isHovered ? TopologyOLED.rowHoverFill : Color.clear)
            )
            .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                hoveredChildId = hovering ? item.node.id : (hoveredChildId == item.node.id ? nil : hoveredChildId)
            }
        }
        .help("切换至子任务 \(trimmedIdentifier.isEmpty ? cleanTitle : trimmedIdentifier)")
    }

    @ViewBuilder
    private func childStatusGlyph(
        for item: ExternalTaskOverviewChildRow,
        animated: Bool
    ) -> some View {
        if item.isAlert {
            ZStack {
                Circle()
                    .fill(TopologyOLED.alertAccent.opacity(0.18))
                Image(systemName: "exclamationmark")
                    .font(.system(size: 8.5, weight: .bold))
                    .foregroundStyle(TopologyOLED.alertAccent)
            }
            .frame(width: 13.5, height: 13.5)
        } else if item.isRunning {
            TopologyRunningArcRing(animated: animated)
        } else if item.isDone {
            ZStack {
                Circle()
                    .fill(TopologyOLED.doneAccent.opacity(0.16))
                Image(systemName: "checkmark")
                    .font(.system(size: 8, weight: .bold))
                    .foregroundStyle(TopologyOLED.doneAccent)
            }
            .frame(width: 13.5, height: 13.5)
        } else {
            Circle()
                .strokeBorder(PulsePalette.metaText.opacity(0.55), lineWidth: 1.5)
                .frame(width: 12, height: 12)
        }
    }

    @ViewBuilder
    private func childRightMeta(for item: ExternalTaskOverviewChildRow) -> some View {
        if let wave = item.matchedWave {
            if wave.isRunning {
                LiveElapsedText(
                    startedAtMs: wave.startedAt,
                    tint: item.isAlert ? TopologyOLED.alertText : TopologyOLED.activeSubText,
                    prefix: "",
                    font: .system(size: 11.5, weight: .regular, design: .monospaced),
                    useClockFormat: true
                )
            } else if let duration = wave.durationSeconds {
                Text(clockDurationText(duration))
                    .font(.system(size: 11.5, weight: .regular, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(item.isAlert ? TopologyOLED.alertText : PulsePalette.metaText)
                    .fixedSize()
            } else {
                Text(item.liveStatus == .completed ? "已关单" : "待验收")
                    .font(.system(size: 11, weight: .regular))
                    .foregroundStyle(PulsePalette.metaText)
                    .fixedSize()
            }
        } else {
            Text(ExternalTaskOverviewTreeModel.remoteStatusText(for: item.node))
                .font(.system(size: 11, weight: .regular))
                .foregroundStyle(PulsePalette.metaText)
                .fixedSize()
        }
    }

    private func childSubtitleColor(for item: ExternalTaskOverviewChildRow) -> Color {
        if item.isAlert { return TopologyOLED.alertText }
        if item.isRunning { return TopologyOLED.activeSubText }
        if item.isDone { return TopologyOLED.doneText }
        return PulsePalette.metaText
    }
}
