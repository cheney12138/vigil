import SwiftUI
import Foundation

// ============================================================================
// NotchSchemeAClusterView — Scheme A（无框融海 · 12 列 3:4:5 非对称网格）
//
// 设计要点：
// 1. 纯扁平哑光卡片（零硬描边 / 零模糊），以 `#141518` / `#1B1D22` / `#202229`
//    与 `#0E0F12` 展开抽屉建立自然明暗层级；
// 2. `SchemeAProportionalRowLayout` 按严格比例分配列宽，并统一整行高度；
// 3. 所有数值采用 SF Pro `.default` + `.monospacedDigit()`，杜绝跳动；
// 4. macOS 26 避坑：仅使用纯色 fill、opacity 过渡与 spring 动画。
// ============================================================================

/// Scheme A 遥测瓦片对应的展开检查面板标识。
enum SchemeAInspectorPanel: String, Equatable, Hashable {
    case plan
    case steps
    case files
}

/// 按权重比例分配横向宽度的自定义行布局，并确保同排所有瓦片等高。
struct SchemeAProportionalRowLayout: Layout {
    var weights: [CGFloat]
    var spacing: CGFloat = 8

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) -> CGSize {
        guard !subviews.isEmpty else { return .zero }
        let totalWidth: CGFloat = {
            if let proposed = proposal.width, proposed.isFinite {
                return max(0, proposed)
            }
            return 528
        }()
        let widths = columnWidths(for: totalWidth, count: subviews.count)
        var maxHeight: CGFloat = 0
        for (index, subview) in subviews.enumerated() {
            let size = subview.sizeThatFits(ProposedViewSize(width: widths[index], height: nil))
            maxHeight = max(maxHeight, size.height)
        }
        return CGSize(width: totalWidth, height: maxHeight)
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) {
        guard !subviews.isEmpty else { return }
        let widths = columnWidths(for: max(0, bounds.width), count: subviews.count)
        var x = bounds.minX
        for (index, subview) in subviews.enumerated() {
            let width = widths[index]
            subview.place(
                at: CGPoint(x: x, y: bounds.minY),
                anchor: .topLeading,
                proposal: ProposedViewSize(width: width, height: bounds.height)
            )
            x += width + spacing
        }
    }

    private func columnWidths(for totalWidth: CGFloat, count: Int) -> [CGFloat] {
        let totalSpacing = spacing * CGFloat(max(0, count - 1))
        let availableWidth = max(0, totalWidth - totalSpacing)
        let resolvedWeights = (0..<count).map { index -> CGFloat in
            guard index < weights.count else { return 1 }
            let weight = weights[index]
            return weight.isFinite && weight > 0 ? weight : 1
        }
        let weightSum = resolvedWeights.reduce(0, +)
        guard weightSum > 0 else {
            let equalWidth = availableWidth / CGFloat(count)
            return Array(repeating: equalWidth, count: count)
        }
        return resolvedWeights.map { availableWidth * ($0 / weightSum) }
    }
}

/// 顶栏身份条右侧的极简上下文占用环（无框无底，直接置于 `#000000` 刘海基底）。
struct SchemeAContextRingView: View {
    let usedTokens: Int
    let windowTokens: Int
    let ratio: Double?
    var helpText: String = "当前上下文窗口占用"
    var showsTokenRatio: Bool = false

    static func resolvedRatio(usedTokens: Int, windowTokens: Int, ratio: Double?) -> Double {
        if let ratio, ratio.isFinite {
            return min(max(ratio, 0), 1)
        }
        guard windowTokens > 0 else { return 0 }
        return min(max(Double(max(0, usedTokens)) / Double(windowTokens), 0), 1)
    }

    static func resolvedPercentage(usedTokens: Int, windowTokens: Int, ratio: Double?) -> Int {
        let pct = Int((resolvedRatio(usedTokens: usedTokens, windowTokens: windowTokens, ratio: ratio) * 100.0).rounded())
        return min(max(pct, 0), 100)
    }

    static func formattedTokenRatio(usedTokens: Int, windowTokens: Int) -> String {
        let usedText = WaveTelemetryFormatter.compactWindowTokenCount(usedTokens)
        let windowText = WaveTelemetryFormatter.compactWindowTokenCount(windowTokens)
        if usedText.hasSuffix("K"), windowText.hasSuffix("K") {
            return "\(usedText.dropLast())/\(windowText)"
        }
        return "\(usedText)/\(windowText)"
    }

    private var clampedRatio: Double {
        Self.resolvedRatio(usedTokens: usedTokens, windowTokens: windowTokens, ratio: ratio)
    }

    private var percentage: Int {
        Self.resolvedPercentage(usedTokens: usedTokens, windowTokens: windowTokens, ratio: ratio)
    }

    private var tokenRatioText: String {
        Self.formattedTokenRatio(usedTokens: usedTokens, windowTokens: windowTokens)
    }

    private var ringTint: Color {
        if clampedRatio >= 0.90 { return PulsePalette.coral }
        if clampedRatio >= 0.75 { return PulsePalette.amber }
        return Color.white.opacity(0.62)
    }

    private var percentageTint: Color {
        if percentage >= 90 { return PulsePalette.coral }
        if percentage >= 75 { return PulsePalette.amber }
        return Color(agentPulseHex: 0xCCD1DC)
    }

    private var resolvedHelpText: String {
        let trimmed = helpText.trimmingCharacters(in: .whitespacesAndNewlines)
        let detail = "\(percentage)%（\(tokenRatioText)）"
        return trimmed.isEmpty ? detail : "\(trimmed) · \(detail)"
    }

    var body: some View {
        HStack(alignment: .center, spacing: 5) {
            ZStack {
                Circle()
                    .stroke(Color.white.opacity(0.14), lineWidth: 1.8)
                Circle()
                    .trim(from: 0, to: clampedRatio)
                    .stroke(ringTint, style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
            .frame(width: 12, height: 12)

            Text("\(percentage)%")
                .font(.system(size: 12, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(percentageTint)

            if showsTokenRatio {
                Text(tokenRatioText)
                    .font(.system(size: 11, weight: .regular))
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
            }
        }
        .fixedSize()
        .help(resolvedHelpText)
    }
}

// MARK: - Summary Models

/// 计划瓦片摘要数据。
struct SchemeAPlanTileSummary: Equatable {
    let doneCount: Int
    let totalCount: Int
    let statusText: String
    let statusTint: Color
    let hasWarningHighlight: Bool

    init(
        doneCount: Int,
        totalCount: Int,
        statusText: String,
        statusTint: Color,
        hasWarningHighlight: Bool = false
    ) {
        self.doneCount = doneCount
        self.totalCount = totalCount
        self.statusText = statusText
        self.statusTint = statusTint
        self.hasWarningHighlight = hasWarningHighlight
    }
}

/// 执行步骤瓦片摘要数据。
struct SchemeAStepsTileSummary: Equatable {
    let stepCount: Int
    let isWaveRunning: Bool
    let liveStepStartedAtMs: Double?
    let waveStartedAtMs: Double
    let isDrawerVisible: Bool
    let settledStatusText: String
}

/// 文件改动瓦片摘要数据。
struct SchemeAFilesTileSummary: Equatable {
    let fileCount: Int
    let addedLines: Int
    let removedLines: Int
    let title: String
    let hasRiskIndicator: Bool
    let riskTint: Color

    init(
        fileCount: Int,
        addedLines: Int,
        removedLines: Int,
        title: String = "文件改动",
        hasRiskIndicator: Bool = false,
        riskTint: Color = PulsePalette.amber
    ) {
        self.fileCount = fileCount
        self.addedLines = addedLines
        self.removedLines = removedLines
        self.title = title
        self.hasRiskIndicator = hasRiskIndicator
        self.riskTint = riskTint
    }
}

// MARK: - Telemetry Tiles Row & Inline Inspector Drawer

private enum SchemeALineDeltaFormatter {
    private static let lock = NSLock()
    private static let groupedLineDeltaFormatter: NumberFormatter = {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.numberStyle = .decimal
        formatter.usesGroupingSeparator = true
        formatter.maximumFractionDigits = 0
        return formatter
    }()

    static func format(_ count: Int) -> String {
        lock.lock()
        defer { lock.unlock() }
        return groupedLineDeltaFormatter.string(from: NSNumber(value: count)) ?? String(count)
    }
}

/// Scheme A C-v3 12 列非对称（3 : 3.5 : 5.5）单行 36pt 哑光分段遥测条 + 单例内联检查抽屉。
struct SchemeATelemetryTilesRow<PlanDrawer: View, StepsDrawer: View, FilesDrawer: View>: View {
    let plan: SchemeAPlanTileSummary?
    let steps: SchemeAStepsTileSummary?
    let files: SchemeAFilesTileSummary?
    @Binding var activePanel: SchemeAInspectorPanel?
    let onTogglePanel: (SchemeAInspectorPanel) -> Void
    let onOpenFullWaveDiff: (() -> Void)?
    @ViewBuilder let planDrawer: () -> PlanDrawer
    @ViewBuilder let stepsDrawer: () -> StepsDrawer
    @ViewBuilder let filesDrawer: () -> FilesDrawer

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(
        plan: SchemeAPlanTileSummary?,
        steps: SchemeAStepsTileSummary?,
        files: SchemeAFilesTileSummary?,
        activePanel: Binding<SchemeAInspectorPanel?>,
        onTogglePanel: @escaping (SchemeAInspectorPanel) -> Void,
        onOpenFullWaveDiff: (() -> Void)? = nil,
        @ViewBuilder planDrawer: @escaping () -> PlanDrawer,
        @ViewBuilder stepsDrawer: @escaping () -> StepsDrawer,
        @ViewBuilder filesDrawer: @escaping () -> FilesDrawer
    ) {
        self.plan = plan
        self.steps = steps
        self.files = files
        self._activePanel = activePanel
        self.onTogglePanel = onTogglePanel
        self.onOpenFullWaveDiff = onOpenFullWaveDiff
        self.planDrawer = planDrawer
        self.stepsDrawer = stepsDrawer
        self.filesDrawer = filesDrawer
    }

    static func columnWeights(hasPlan: Bool, hasSteps: Bool, hasFiles: Bool) -> [CGFloat] {
        switch (hasPlan, hasSteps, hasFiles) {
        case (true, true, true):
            return [3, 3.5, 5.5]
        case (false, true, true), (true, false, true), (true, true, false):
            return [5, 7]
        case (true, false, false), (false, true, false), (false, false, true):
            return [12]
        case (false, false, false):
            return []
        }
    }

    /// 整数千分位增删行数格式化；`count <= 0` 返回 `nil`（绝不渲染 `+0` / `-0`）。
    static func formatGroupedLineDelta(_ count: Int, prefix: String) -> String? {
        guard count > 0 else { return nil }
        let formatted = SchemeALineDeltaFormatter.format(count)
        return "\(prefix)\(formatted)"
    }

    private var weights: [CGFloat] {
        Self.columnWeights(
            hasPlan: plan != nil,
            hasSteps: steps != nil,
            hasFiles: files != nil
        )
    }

    private var resolvedActivePanel: SchemeAInspectorPanel? {
        guard let active = activePanel else { return nil }
        switch active {
        case .plan: return plan != nil ? .plan : nil
        case .steps: return steps != nil ? .steps : nil
        case .files: return files != nil ? .files : nil
        }
    }

    private var visiblePanels: [SchemeAInspectorPanel] {
        var result: [SchemeAInspectorPanel] = []
        if plan != nil { result.append(.plan) }
        if steps != nil { result.append(.steps) }
        if files != nil { result.append(.files) }
        return result
    }

    private func showsLeadingDivider(for panel: SchemeAInspectorPanel) -> Bool {
        guard let index = visiblePanels.firstIndex(of: panel), index > 0 else {
            return false
        }
        let previousPanel = visiblePanels[index - 1]
        return resolvedActivePanel != panel && resolvedActivePanel != previousPanel
    }

    var body: some View {
        if !weights.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                SchemeAProportionalRowLayout(weights: weights, spacing: 0) {
                    if let plan {
                        SchemeASegmentButton(
                            panel: .plan,
                            isOpen: resolvedActivePanel == .plan,
                            showsLeadingDivider: showsLeadingDivider(for: .plan),
                            onTap: { onTogglePanel(.plan) }
                        ) { labelTint in
                            planSegmentBody(plan, labelTint: labelTint)
                        }
                    }

                    if let steps {
                        SchemeASegmentButton(
                            panel: .steps,
                            isOpen: resolvedActivePanel == .steps,
                            showsLeadingDivider: showsLeadingDivider(for: .steps),
                            onTap: { onTogglePanel(.steps) }
                        ) { labelTint in
                            stepsSegmentBody(steps, labelTint: labelTint)
                        }
                    }

                    if let files {
                        SchemeASegmentButton(
                            panel: .files,
                            isOpen: resolvedActivePanel == .files,
                            showsLeadingDivider: showsLeadingDivider(for: .files),
                            onTap: { onTogglePanel(.files) }
                        ) { labelTint in
                            filesSegmentBody(files, labelTint: labelTint)
                        }
                    }
                }
                .frame(height: 36)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(PulsePalette.matteTile)
                )
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(PulsePalette.hairline, lineWidth: 0.5)
                )

                if let active = resolvedActivePanel {
                    SchemeABoundedDrawerScrollContainer(maxHeight: 184) {
                        inspectorDrawer(for: active)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(PulsePalette.matteDrawer)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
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
        }
    }

    @ViewBuilder
    private func planSegmentBody(_ summary: SchemeAPlanTileSummary, labelTint: Color) -> some View {
        HStack(alignment: .center, spacing: 6) {
            HStack(alignment: .center, spacing: 4) {
                Text("清单")
                    .font(.system(size: 11, weight: .regular))
                    .foregroundStyle(labelTint)
                    .lineLimit(1)

                if summary.hasWarningHighlight {
                    Circle()
                        .fill(summary.statusTint)
                        .frame(width: 5, height: 5)
                }
            }

            Spacer(minLength: 4)

            HStack(alignment: .firstTextBaseline, spacing: 0) {
                Text("\(summary.doneCount)")
                    .font(.system(size: 12, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
                Text("/\(summary.totalCount)")
                    .font(.system(size: 11.5, weight: .regular))
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                    .lineLimit(1)
            }
            .fixedSize(horizontal: true, vertical: false)
        }
    }

    @ViewBuilder
    private func stepsSegmentBody(_ summary: SchemeAStepsTileSummary, labelTint: Color) -> some View {
        HStack(alignment: .center, spacing: 6) {
            Text("执行步骤")
                .font(.system(size: 11, weight: .regular))
                .foregroundStyle(labelTint)
                .lineLimit(1)

            Spacer(minLength: 4)

            Text("\(summary.stepCount) 步")
                .font(.system(size: 12, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(PulsePalette.primaryText)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
        }
    }

    @ViewBuilder
    private func filesSegmentBody(_ summary: SchemeAFilesTileSummary, labelTint: Color) -> some View {
        let addedText = Self.formatGroupedLineDelta(summary.addedLines, prefix: "+")
        let removedText = Self.formatGroupedLineDelta(summary.removedLines, prefix: "-")

        HStack(alignment: .center, spacing: 6) {
            HStack(alignment: .center, spacing: 4) {
                Text(summary.title)
                    .font(.system(size: 11, weight: .regular))
                    .foregroundStyle(labelTint)
                    .lineLimit(1)

                if summary.hasRiskIndicator {
                    Circle()
                        .fill(summary.riskTint)
                        .frame(width: 5, height: 5)
                }
            }

            Spacer(minLength: 4)

            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text("\(summary.fileCount) 文件")
                    .font(.system(size: 11.5, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)

                if addedText != nil || removedText != nil {
                    Text("·")
                        .font(.system(size: 11, weight: .regular))
                        .foregroundStyle(PulsePalette.tertiaryText)
                        .lineLimit(1)

                    if let addedText {
                        Text(addedText)
                            .font(.system(size: 11.5, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.emerald)
                            .lineLimit(1)
                    }

                    if let removedText {
                        Text(removedText)
                            .font(.system(size: 11.5, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.coral)
                            .lineLimit(1)
                    }
                }
            }
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
        }
    }

    @ViewBuilder
    private func inspectorDrawer(for panel: SchemeAInspectorPanel) -> some View {
        switch panel {
        case .plan:
            planDrawer()
        case .steps:
            stepsDrawer()
        case .files:
            if let files {
                VStack(alignment: .leading, spacing: 8) {
                    filesDrawerHeader(files)
                    filesDrawer()
                }
            } else {
                filesDrawer()
            }
        }
    }

    @ViewBuilder
    private func filesDrawerHeader(_ summary: SchemeAFilesTileSummary) -> some View {
        let addedText = Self.formatGroupedLineDelta(summary.addedLines, prefix: "+")
        let removedText = Self.formatGroupedLineDelta(summary.removedLines, prefix: "-")

        HStack(alignment: .center, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(summary.title) · \(summary.fileCount) 文件")
                    .font(.system(size: 11, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                    .lineLimit(1)

                if let addedText {
                    Text(addedText)
                        .font(.system(size: 11, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.emerald)
                        .lineLimit(1)
                }

                if let removedText {
                    Text(removedText)
                        .font(.system(size: 11, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.coral)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            if let onOpenFullWaveDiff {
                VigilDiffActionButton(
                    title: "看 Diff",
                    helpText: "在独立只读窗口查看本轮完整代码改动",
                    action: onOpenFullWaveDiff
                )
            }

            SchemeADrawerCollapseButton {
                onTogglePanel(.files)
            }
        }
    }
}

/// 展开检查抽屉容器：不再嵌套纵向 ScrollView 或截断 maxHeight，由外层单通 DrawerVerticalScrollContainer 统一承载滚动，避免滚轮被困死。
private struct SchemeABoundedDrawerScrollContainer<Content: View>: View {
    let maxHeight: CGFloat
    @ViewBuilder let content: () -> Content

    var body: some View {
        content()
            .frame(maxWidth: .infinity, alignment: .leading)
            .clipped()
    }
}

/// 文件改动抽屉头部轻量收起按钮。
private struct SchemeADrawerCollapseButton: View {
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Text("收起")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(isHovered ? PulsePalette.primaryText : PulsePalette.secondaryText)
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, 4)
                .padding(.vertical, 2)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            if reduceMotion {
                isHovered = hovering
            } else {
                withAnimation(NotchMotion.hover) {
                    isHovered = hovering
                }
            }
        }
    }
}

/// C-v3 单行 36pt 哑光分段按钮（零描边，hover / active 仅靠色阶变化表达）。
private struct SchemeASegmentButton<BodyContent: View>: View {
    let panel: SchemeAInspectorPanel
    let isOpen: Bool
    let showsLeadingDivider: Bool
    let onTap: () -> Void
    @ViewBuilder let bodyContent: (Color) -> BodyContent

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    private var surfaceFill: Color {
        if isOpen { return PulsePalette.matteTileActive }
        if isHovered { return PulsePalette.matteTileHover }
        return Color.clear
    }

    private var labelTint: Color {
        (isOpen || isHovered) ? PulsePalette.secondaryText : PulsePalette.metaText
    }

    var body: some View {
        Button(action: onTap) {
            bodyContent(labelTint)
                .padding(.horizontal, 11)
                .frame(maxWidth: .infinity, minHeight: 36, maxHeight: 36, alignment: .center)
                .background(surfaceFill)
                .overlay(alignment: .leading) {
                    if showsLeadingDivider {
                        Rectangle()
                            .fill(Color(agentPulseHex: 0xE2EAF8).opacity(0.08))
                            .frame(width: 1, height: 18)
                    }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .accessibilityAddTraits(isOpen ? .isSelected : [])
        .onHover { hovering in
            if reduceMotion {
                isHovered = hovering
            } else {
                withAnimation(NotchMotion.hover) {
                    isHovered = hovering
                }
            }
        }
    }
}
