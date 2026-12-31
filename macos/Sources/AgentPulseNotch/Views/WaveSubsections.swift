import SwiftUI
import Foundation
import AppKit

// ============================================================================
// WaveSubsections — WaveCard 内部的独立子区块视图
//   - PlanStepsSection: 结构化清单进度（v1.0）
//   - TimelineSection: 具象关键节点流程
//   - CodeChangesSection: 0-Token 代码级改动汇总
//   - SubtasksSection: 子任务 / Subagent 折叠区
//   - WaveConclusionSection: 交付结论 / AI 深度解读
//
// macOS 26 避坑：不使用 `.blur(...)` / `.compositingGroup()`；
// 内部 Logo 一律保持静止（isProcessing: false）。
// ============================================================================

/// 结构化任务清单进度（默认折叠，标题行直接展示当前进行中步骤）。
struct WavePlanStepsSection: View {
    let steps: [PlanStepItem]
    var checklistAudit: ChecklistCompletionAudit? = nil
    var isWaveRunning: Bool = true
    @Binding var isExpanded: Bool
    var onWaiveItem: ((String) -> Void)? = nil
    var embeddedInDrawer: Bool = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible

    var body: some View {
        let auditItems = checklistAudit?.items ?? []
        let hasAuditItems = !auditItems.isEmpty
        if hasAuditItems || !steps.isEmpty {
            let totalCount = hasAuditItems ? (checklistAudit?.highWaterTotal ?? auditItems.count) : steps.count
            let doneCount = hasAuditItems
                ? (checklistAudit?.resolvedCount ?? auditItems.filter(\.isResolved).count)
                : steps.filter(\.isDone).count
            let failedCount = hasAuditItems
                ? (checklistAudit?.failedCount ?? auditItems.filter(\.isFailed).count)
                : steps.filter(\.isFailed).count
            let droppedCount = hasAuditItems
                ? (checklistAudit?.droppedCount ?? auditItems.filter(\.isDropped).count)
                : 0
            let skippedCount = hasAuditItems
                ? (checklistAudit?.unconfirmedSkippedCount ?? auditItems.filter(\.isUnconfirmedSkipped).count)
                : steps.filter(\.isSkipped).count
            let unresolvedCount = hasAuditItems
                ? (checklistAudit?.unresolvedCount ?? max(0, totalCount - doneCount))
                : steps.filter { !$0.isDone }.count
            let pendingCount = max(0, unresolvedCount - failedCount - skippedCount - droppedCount)
            let allDone = unresolvedCount == 0
            let hasSettledIncomplete = !isWaveRunning && !allDone
            let inProgressTitle: String? = {
                guard isWaveRunning else { return nil }
                if hasAuditItems {
                    return auditItems.first(where: \.isInProgress)?.title
                }
                return steps.first(where: \.isInProgress)?.title
            }()
            let ratio = totalCount > 0 ? max(0.0, min(1.0, Double(doneCount) / Double(totalCount))) : 1.0
            let incompleteTint = failedCount > 0
                ? PulsePalette.coral
                : PulsePalette.amber

            if embeddedInDrawer {
                stepsContent(auditItems: auditItems, hasAuditItems: hasAuditItems)
            } else {
                SilkSectionRow(
                    isExpanded: isExpanded,
                    showTopDivider: false,
                    helpText: isExpanded ? "收起清单进度" : "展开清单进度",
                    onToggle: {
                        withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                            isExpanded.toggle()
                        }
                    }
                ) {
                    HStack(spacing: 5) {
                        Text("清单进度")
                            .font(allDone ? NotchTypography.rowPrimary : NotchTypography.sectionHeader)
                            .foregroundStyle(allDone ? Color.white.opacity(0.76) : Color.white.opacity(0.84))
                            .fixedSize()

                        Text("\(doneCount)/\(totalCount)")
                            .font(NotchTypography.microBadgeMonoStrong)
                            .monospacedDigit()
                            .foregroundStyle(hasSettledIncomplete ? incompleteTint : PulsePalette.metaText)
                            .fixedSize()

                        if allDone {
                            let waivedCount = checklistAudit?.waivedCount ?? 0
                            Text(waivedCount > 0 ? "· 已完成（含 \(waivedCount) 项已忽略）" : "· 已完成")
                                .font(NotchTypography.microBadge)
                                .foregroundStyle(PulsePalette.metaText)
                                .lineLimit(1)
                        } else {
                            ZStack(alignment: .leading) {
                                Capsule(style: .continuous)
                                    .fill(Color.white.opacity(0.10))
                                if ratio > 0 {
                                    Capsule(style: .continuous)
                                        .fill((hasSettledIncomplete ? incompleteTint : PulsePalette.sky).opacity(0.85))
                                        .frame(width: max(3, 40 * ratio))
                                }
                            }
                            .frame(width: 40, height: 3)

                            if hasSettledIncomplete {
                                let label: String = {
                                    if droppedCount > 0 && pendingCount > 0 {
                                        return "· \(pendingCount) 项未完，\(droppedCount) 项已删去"
                                    }
                                    if droppedCount > 0 { return "· \(droppedCount) 项已删去" }
                                    if failedCount > 0 { return "· \(failedCount) 项失败" }
                                    if pendingCount > 0 && skippedCount > 0 {
                                        return "· \(pendingCount) 项未完成，\(skippedCount) 项已跳过"
                                    }
                                    if pendingCount > 0 { return "· \(pendingCount) 项未完成" }
                                    return "· \(skippedCount) 项已跳过"
                                }()
                                Text(label)
                                    .font(NotchTypography.microBadgeMedium)
                                    .foregroundStyle(incompleteTint)
                                    .lineLimit(1)
                                    .fixedSize()
                            } else if let currentTitle = inProgressTitle {
                                Text("· 正在：\(currentTitle)")
                                    .font(NotchTypography.microBadgeMedium)
                                    .foregroundStyle(PulsePalette.bodyText)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                        }
                    }
                } content: {
                    stepsContent(auditItems: auditItems, hasAuditItems: hasAuditItems)
                }
            }
        }
    }

    @ViewBuilder
    private func stepsContent(auditItems: [ChecklistLedgerItemDTO], hasAuditItems: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if hasAuditItems {
                ForEach(auditItems) { item in
                    auditStepRow(item)
                }
            } else {
                ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                    planStepRow(step)
                }
            }
        }
    }

    private func auditStepRow(_ item: ChecklistLedgerItemDTO) -> some View {
        let isSettledUnresolved = !isWaveRunning && !item.isResolved
        let statusTag: (label: String, tint: Color)? = {
            if item.isWaived {
                return ("已忽略", PulsePalette.metaText)
            }
            if item.isDropped {
                return ("已删去", PulsePalette.metaText)
            }
            if item.isFailed {
                return ("失败", PulsePalette.coral)
            }
            if item.isUnconfirmedSkipped {
                return ("已跳过", PulsePalette.amber)
            }
            return nil
        }()

        return HStack(spacing: 6) {
            Group {
                if item.isDone || item.isWaived {
                    Circle()
                        .fill(PulsePalette.metaText)
                        .frame(width: 5, height: 5)
                } else if item.isInProgress && isWaveRunning {
                    TopologyPulseIndicator(
                        color: PulsePalette.sky,
                        coreDiameter: 5,
                        maxRingDiameter: 10,
                        motionMode: .runningPulse,
                        animated: drawerVisible && !reduceMotion
                    )
                } else if item.isFailed {
                    Circle()
                        .fill(PulsePalette.coral)
                        .frame(width: 5, height: 5)
                } else if item.isDropped {
                    Circle()
                        .fill(PulsePalette.amber.opacity(0.90))
                        .frame(width: 5, height: 5)
                } else if item.isUnconfirmedSkipped {
                    Image(systemName: "minus.circle")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(isSettledUnresolved ? PulsePalette.amber.opacity(0.90) : PulsePalette.secondaryText)
                } else if isSettledUnresolved {
                    Circle()
                        .stroke(PulsePalette.amber.opacity(0.90), lineWidth: 1.2)
                        .frame(width: 5.5, height: 5.5)
                } else {
                    Circle()
                        .stroke(PulsePalette.tertiaryText, lineWidth: 1)
                        .frame(width: 5, height: 5)
                }
            }
            .frame(width: 8, alignment: .center)

            Text(item.title)
                .font((item.isInProgress || isSettledUnresolved) ? NotchTypography.rowSecondaryStrong : NotchTypography.rowSecondary)
                .lineSpacing(2)
                .foregroundStyle(
                    item.isWaived
                        ? PulsePalette.metaText
                        : (item.isFailed
                            ? PulsePalette.coral
                            : (item.isDropped
                                ? PulsePalette.secondaryText
                                : (isSettledUnresolved
                                    ? PulsePalette.amber.opacity(0.90)
                                    : (item.isInProgress ? PulsePalette.bodyText : PulsePalette.secondaryText))))
                )
                .lineLimit(2)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)

            if let tag = statusTag {
                Text(tag.label)
                    .font(NotchTypography.microBadge)
                    .foregroundStyle(tag.tint)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 1)
                    .background(
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(tag.tint.opacity(0.14))
                    )
                    .fixedSize()
            }

            Spacer(minLength: 0)
        }
    }

    private func planStepRow(_ step: PlanStepItem) -> some View {
        let isSettledUnfinished = !isWaveRunning && !step.isDone && !step.isFailed
        return HStack(spacing: 6) {
            Group {
                if step.isDone {
                    Circle()
                        .fill(PulsePalette.metaText)
                        .frame(width: 5, height: 5)
                } else if step.isInProgress && isWaveRunning {
                    TopologyPulseIndicator(
                        color: PulsePalette.sky,
                        coreDiameter: 5,
                        maxRingDiameter: 10,
                        motionMode: .runningPulse,
                        animated: drawerVisible && !reduceMotion
                    )
                } else if step.isFailed {
                    Circle()
                        .fill(PulsePalette.coral)
                        .frame(width: 5, height: 5)
                } else if step.isSkipped {
                    Image(systemName: "minus.circle")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(isSettledUnfinished ? PulsePalette.amber.opacity(0.92) : PulsePalette.secondaryText)
                } else if isSettledUnfinished {
                    Circle()
                        .stroke(PulsePalette.amber.opacity(0.90), lineWidth: 1.2)
                        .frame(width: 5.5, height: 5.5)
                } else if step.isInProgress {
                    Circle()
                        .fill(PulsePalette.secondaryText)
                        .frame(width: 5, height: 5)
                } else {
                    Circle()
                        .stroke(PulsePalette.tertiaryText, lineWidth: 1)
                        .frame(width: 5, height: 5)
                }
            }
            .frame(width: 8, alignment: .center)

            Text(step.title)
                .font((step.isInProgress || isSettledUnfinished) ? NotchTypography.rowSecondaryStrong : NotchTypography.rowSecondary)
                .lineSpacing(2)
                .foregroundStyle(
                    step.isFailed
                        ? PulsePalette.coral
                        : (isSettledUnfinished
                            ? PulsePalette.amber.opacity(0.92)
                            : (step.isInProgress ? PulsePalette.bodyText : PulsePalette.secondaryText))
                )
                .lineLimit(2)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 0)
        }
    }
}

/// 具象关键节点流程（取代「探索 8 > 修改 12」彩虹条）。
struct WaveTimelineSection: View {
    let allSteps: [TurnTimelineStep]
    let isWaveRunning: Bool
    let waveStartedAtMs: Double
    let liveStepStartedAtMs: Double
    let sourceChanges: [FileChangeSummary]
    var isDrawerVisible: Bool = true
    var defaultCollapsedWhenSettled: Bool = true
    @Binding var isExpanded: Bool
    var embeddedInDrawer: Bool = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible

    private static let runningTimelineLimit = 3
    private static let finishedTimelineLimit = 3
    @State private var isRunningSectionExpanded = false

    static func defaultSectionExpanded(isWaveRunning: Bool, defaultCollapsedWhenSettled: Bool = true) -> Bool {
        if isWaveRunning {
            return false
        }
        return !defaultCollapsedWhenSettled
    }

    /// 折叠紧邻的同目标重复步骤：例如「阅读 foo.ts」紧接着「正在阅读 foo.ts」，
    /// 避免运行态时间线连续出现两行几乎相同的微操作噪音。
    static func deduplicatedSteps(_ steps: [TurnTimelineStep]) -> [TurnTimelineStep] {
        guard steps.count > 1 else { return steps }
        var result: [TurnTimelineStep] = []
        result.reserveCapacity(steps.count)
        for step in steps {
            if let last = result.last,
               last.kind == step.kind,
               last.isFailed == step.isFailed,
               canonicalTimelineKey(last.label) == canonicalTimelineKey(step.label),
               !canonicalTimelineKey(step.label).isEmpty {
                if step.isRunning && !last.isRunning {
                    result[result.count - 1] = step
                    continue
                }
                if !step.isRunning && !last.isRunning {
                    let mergedCount = (last.count ?? 1) + (step.count ?? 1)
                    result[result.count - 1] = TurnTimelineStep(
                        id: step.id,
                        ts: max(last.ts, step.ts),
                        kind: step.kind,
                        label: step.label,
                        detail: step.detail ?? last.detail,
                        status: step.status,
                        count: mergedCount,
                        durationMs: step.durationMs ?? last.durationMs
                    )
                    continue
                }
            }
            result.append(step)
        }
        return result
    }

    private static func canonicalTimelineKey(_ label: String) -> String {
        var text = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if text.hasPrefix("正在") {
            text = String(text.dropFirst(2)).trimmingCharacters(in: .whitespacesAndNewlines)
        } else if text.hasPrefix("running ") {
            text = String(text.dropFirst(8)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return text
    }

    private var cleanedSteps: [TurnTimelineStep] {
        Self.deduplicatedSteps(allSteps)
    }

    private var visibleSteps: [TurnTimelineStep] {
        let steps = cleanedSteps
        guard !steps.isEmpty else { return [] }
        if isExpanded || !canExpand { return steps }
        let limit = isWaveRunning ? Self.runningTimelineLimit : Self.finishedTimelineLimit
        return Array(steps.suffix(limit))
    }

    /// 至少能真正折叠掉 2 个节点时才出现折叠按钮（只藏 1 个节点却多占 1 行按钮得不偿失）。
    private var canExpand: Bool {
        let limit = isWaveRunning ? Self.runningTimelineLimit : Self.finishedTimelineLimit
        return cleanedSteps.count > limit + 1
    }

    private var isSectionExpanded: Bool {
        if isWaveRunning {
            return isRunningSectionExpanded
        }
        if defaultCollapsedWhenSettled {
            return isExpanded
        }
        return true
    }

    static let collapsedRunningTitle = "运行中"

    /// 收起态运行行始终呈现「微 loading + 运行中」，实时动作与语义 SVG 只在顶部状态栏展示一次，
    /// 点击展开后再查看完整步骤与对应图标。
    static func shouldRenderCollapsedRunningLoadingRow(isWaveRunning: Bool, isSectionExpanded: Bool) -> Bool {
        isWaveRunning && !isSectionExpanded
    }

    private func collapsedRunningSpinnerTint(for step: TurnTimelineStep?) -> Color {
        guard let step else { return PulsePalette.emerald }
        if step.isFailed { return PulsePalette.coral }
        switch VigilStepGlyphKind.resolve(for: step) {
        case .brain: return PulsePalette.violet
        case .bash: return PulsePalette.emerald
        case .fileDiff: return PulsePalette.sky
        case .alert: return PulsePalette.warn
        case .subagent: return PulsePalette.sky
        }
    }

    private var hasActiveRunningStep: Bool {
        isWaveRunning && cleanedSteps.contains(where: \.isRunning)
    }

    var body: some View {
        let steps = cleanedSteps
        if !steps.isEmpty {
            let liveStep = steps.last(where: \.isRunning) ?? steps.last
            let isCollapsedRunning = isWaveRunning && !isSectionExpanded
            let isHealthySettled = !isWaveRunning && !steps.contains(where: \.isFailed)

            Group {
                if embeddedInDrawer {
                    timelineStepsContent(steps)
                } else {
                    SilkSectionRow(
                        isExpanded: isSectionExpanded,
                        showTopDivider: false,
                        helpText: isSectionExpanded
                            ? "收起执行步骤"
                            : (isCollapsedRunning ? "展开查看全部 \(steps.count) 个执行步骤" : "展开执行步骤"),
                        onToggle: {
                            toggleTimelineExpansion()
                        }
                    ) {
                        if Self.shouldRenderCollapsedRunningLoadingRow(
                            isWaveRunning: isWaveRunning,
                            isSectionExpanded: isSectionExpanded
                        ) {
                            HStack(alignment: .center, spacing: 6) {
                                SubtleStepLoadingSpinner(
                                    size: 11.5,
                                    tint: collapsedRunningSpinnerTint(for: liveStep),
                                    isAnimating: isDrawerVisible && drawerVisible && !reduceMotion
                                )

                                Text(Self.collapsedRunningTitle)
                                    .font(NotchTypography.sectionHeader)
                                    .foregroundStyle(Color.white.opacity(0.84))
                                    .fixedSize()
                                    .contentTransition(.opacity)
                            }
                        } else {
                            HStack(spacing: 5) {
                                Text("执行步骤")
                                    .font(isHealthySettled ? NotchTypography.rowPrimary : NotchTypography.sectionHeader)
                                    .foregroundStyle(isHealthySettled ? Color.white.opacity(0.76) : Color.white.opacity(0.84))
                                    .fixedSize()
                                    .contentTransition(.opacity)

                                Text("· \(steps.count) 步")
                                    .font(NotchTypography.rowSecondary)
                                    .monospacedDigit()
                                    .foregroundStyle(isHealthySettled ? PulsePalette.metaText : PulsePalette.secondaryText)
                                    .fixedSize()
                            }
                        }
                    } trailing: {
                        if isCollapsedRunning, let liveStep {
                            let startedAt = liveStep.ts > 0 ? liveStep.ts : liveStepStartedAtMs

                            HStack(alignment: .center, spacing: 4) {
                                if liveStep.isRunning, startedAt > 0 {
                                    LiveElapsedText(
                                        startedAtMs: startedAt,
                                        tint: PulsePalette.metaText,
                                        waveStartedAtMs: waveStartedAtMs > 0 ? waveStartedAtMs : nil,
                                        isPaused: !isDrawerVisible
                                    )
                                    Text("· \(steps.count) 步")
                                        .font(NotchTypography.microBadgeMono)
                                        .monospacedDigit()
                                        .foregroundStyle(PulsePalette.metaText)
                                        .fixedSize()
                                } else {
                                    Text("\(steps.count) 步")
                                        .font(NotchTypography.microBadgeMono)
                                        .monospacedDigit()
                                        .foregroundStyle(PulsePalette.metaText)
                                        .fixedSize()
                                }
                            }
                            .fixedSize()
                        }
                    } content: {
                        timelineStepsContent(steps)
                    }
                }
            }
            .onChange(of: isDrawerVisible) { _, visible in
                if !visible {
                    isRunningSectionExpanded = false
                }
            }
            .onDisappear {
                isRunningSectionExpanded = false
            }
        }
    }

    @ViewBuilder
    private func timelineStepsContent(_ steps: [TurnTimelineStep]) -> some View {
        let shownSteps = (defaultCollapsedWhenSettled && !isWaveRunning) ? steps : visibleSteps
        VStack(alignment: .leading, spacing: 5) {
            ForEach(shownSteps) { step in
                timelineRow(step)
            }
            if !(defaultCollapsedWhenSettled && !isWaveRunning) && canExpand {
                timelineToggle
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func toggleTimelineExpansion() {
        let toggleAction = {
            if isWaveRunning {
                isRunningSectionExpanded.toggle()
            } else {
                isExpanded.toggle()
            }
        }
        if reduceMotion {
            toggleAction()
        } else {
            withAnimation(NotchMotion.contentResize) {
                toggleAction()
            }
        }
    }

    @ViewBuilder
    private func stepGlyph(for step: TurnTimelineStep, size: CGFloat = 12.5) -> some View {
        let isRunningNow = isWaveRunning && step.isRunning
        switch VigilStepGlyphKind.resolve(for: step) {
        case .brain:
            VigilBrainIcon(
                size: size,
                color: step.isFailed
                    ? PulsePalette.coral
                    : (isRunningNow ? PulsePalette.violet : Color.white.opacity(0.46))
            )
        case .bash:
            VigilBashIcon(
                size: size,
                color: step.isFailed
                    ? PulsePalette.coral
                    : (isRunningNow ? PulsePalette.emerald : Color.white.opacity(0.46))
            )
        case .fileDiff:
            VigilFileDiffIcon(
                size: max(11.5, size - 0.5),
                color: step.isFailed
                    ? PulsePalette.coral
                    : (isRunningNow ? PulsePalette.sky : Color.white.opacity(0.46))
            )
        case .alert:
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(step.isFailed ? PulsePalette.coral : PulsePalette.warn)
        case .subagent:
            Circle()
                .fill(timelineTint(step))
                .frame(width: 5, height: 5)
        }
    }

    private func timelineRow(_ step: TurnTimelineStep) -> some View {
        let isRunningNow = isWaveRunning && step.isRunning
        let startedAt = step.ts > 0 ? step.ts : liveStepStartedAtMs
        let labelFont = isRunningNow ? NotchTypography.rowSecondaryStrong : NotchTypography.rowSecondary
        let labelColor: Color = isRunningNow
            ? PulsePalette.bodyText
            : (step.isFailed ? PulsePalette.coral.opacity(0.92) : PulsePalette.secondaryText)

        return VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .center, spacing: 6) {
                stepGlyph(for: step, size: 12.5)
                    .frame(width: 14, alignment: .center)

                HStack(alignment: .center, spacing: 5) {
                    Text(timelineLabel(step))
                        .font(labelFont)
                        .foregroundStyle(labelColor)
                        .lineLimit(1)
                        .truncationMode(.middle)

                    if let change = matchingChange(step) {
                        // +0 -0 一律不渲染：只展示真实存在的增删行。
                        if let added = LineDeltaText.added(change.addedLines) {
                            Text(added)
                                .font(NotchTypography.microBadgeMonoStrong)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.emerald)
                        }
                        if let removed = LineDeltaText.removed(change.removedLines) {
                            Text(removed)
                                .font(NotchTypography.microBadgeMonoStrong)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.coral)
                        }
                    }

                    if let times = repeatCount(step) {
                        Text("×\(times)")
                            .font(NotchTypography.microBadgeMonoStrong)
                            .monospacedDigit()
                            .foregroundStyle(step.isFailed ? PulsePalette.coral : PulsePalette.metaText)
                            .fixedSize()
                    }

                    Spacer(minLength: 8)

                    if isRunningNow, startedAt > 0 {
                        LiveElapsedText(
                            startedAtMs: startedAt,
                            tint: PulsePalette.metaText,
                            waveStartedAtMs: waveStartedAtMs > 0 ? waveStartedAtMs : nil,
                            isPaused: !isDrawerVisible || !isWaveRunning
                        )
                    }
                }
            }

            if let detail = timelineDetail(step) {
                Text(detail)
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(step.isFailed ? PulsePalette.coral.opacity(0.84) : PulsePalette.metaText)
                    .lineLimit(step.isFailed ? 2 : 1)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: step.isFailed)
                    .padding(.leading, 20)
                    .help(detail)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var timelineToggle: some View {
        let limit = isWaveRunning ? Self.runningTimelineLimit : Self.finishedTimelineLimit
        let hiddenCount = max(0, cleanedSteps.count - limit)
        return WaveSubDisclosureBar(
            title: isExpanded ? "收起更早节点" : "更早的 \(hiddenCount) 个节点",
            tint: PulsePalette.metaText,
            isExpanded: isExpanded
        ) {
            withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                isExpanded.toggle()
            }
        }
    }

    private func timelineTint(_ step: TurnTimelineStep) -> Color {
        if step.isFailed { return PulsePalette.coral }
        if step.isRunning { return PulsePalette.sky }
        if step.kind == "alert" { return PulsePalette.warn }
        return Color.white.opacity(0.36)
    }

    private func timelineLabel(_ step: TurnTimelineStep) -> String {
        let raw = readableWaveText(step.label) ?? readableWaveText(step.detail ?? "") ?? "执行中"
        // 若右侧已渲染彩色 `+N -M` 行数胶囊，剥掉后端 label 自带的 `(+a/-b)` 尾巴，避免一行出现两套行数。
        guard matchingChange(step) != nil else { return raw }
        return raw.replacingOccurrences(
            of: #"\s*\(\+\d+/-\d+\)\s*$"#,
            with: "",
            options: .regularExpression
        )
    }

    private func timelineDetail(_ step: TurnTimelineStep) -> String? {
        // 编辑节点优先亮出「改了哪些符号」，比再复读一遍文件路径有用。
        if let change = matchingChange(step), !change.symbols.isEmpty {
            return change.symbols.prefix(3).joined(separator: " · ")
        }
        guard let detail = readableWaveText(step.detail ?? "") else { return nil }
        if isDuplicateText(detail, of: timelineLabel(step)) { return nil }
        return detail
    }

    private func repeatCount(_ step: TurnTimelineStep) -> Int? {
        guard let count = step.count, count > 1 else { return nil }
        return count
    }

    private func matchingChange(_ step: TurnTimelineStep) -> FileChangeSummary? {
        guard step.kind == "edit" else { return nil }
        let haystack = step.label + " " + (step.detail ?? "")
        return sourceChanges.first { change in
            let name = change.path.split(separator: "/").last.map(String.init) ?? change.path
            guard !name.isEmpty else { return false }
            return haystack.contains(name)
        }
    }
}

/// 克制微 loading 圆弧（零 `.blur` / `.compositingGroup`，抽屉收起或减动效时完全不挂载 `TimelineView`）。
struct SubtleStepLoadingSpinner: View {
    var size: CGFloat = 11.5
    var lineWidth: CGFloat = 1.5
    var tint: Color = PulsePalette.violet
    var isAnimating: Bool = true

    var body: some View {
        if isAnimating {
            TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { context in
                let elapsed = context.date.timeIntervalSinceReferenceDate
                let degrees = (elapsed.truncatingRemainder(dividingBy: 1.05) / 1.05) * 360.0
                ring(rotation: .degrees(degrees))
            }
        } else {
            ring(rotation: .degrees(-90))
        }
    }

    private func ring(rotation: Angle) -> some View {
        ZStack {
            Circle()
                .stroke(Color.white.opacity(0.14), lineWidth: lineWidth)
            Circle()
                .trim(from: 0.0, to: 0.30)
                .stroke(
                    tint.opacity(0.85),
                    style: StrokeStyle(lineWidth: lineWidth, lineCap: .round)
                )
                .rotationEffect(rotation)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// 纯确定性 20/80 重点复核分桶器：把触达实质代码/配置风险的文件置顶，纯待验证文件独立分层，常规源码与数据/文档分离沉淀。
public enum SilentRiskReviewBucketer {
    public struct PartitionedChanges: Equatable {
        public let focusFiles: [FileChangeSummary]
        public let unverifiedFiles: [FileChangeSummary]
        public let routineFiles: [FileChangeSummary]
        public let nonCodeFiles: [FileChangeSummary]
        public let findingsByPath: [String: [SilentRiskFinding]]

        public init(
            focusFiles: [FileChangeSummary],
            unverifiedFiles: [FileChangeSummary] = [],
            routineFiles: [FileChangeSummary],
            nonCodeFiles: [FileChangeSummary] = [],
            findingsByPath: [String: [SilentRiskFinding]]
        ) {
            self.focusFiles = focusFiles
            self.unverifiedFiles = unverifiedFiles
            self.routineFiles = routineFiles
            self.nonCodeFiles = nonCodeFiles
            self.findingsByPath = findingsByPath
        }
    }

    public static func normalizePath(_ path: String) -> String {
        var normalized = path
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        while normalized.hasPrefix("./") {
            normalized.removeFirst(2)
        }
        return normalized
    }

    public static func partition(
        changes: [FileChangeSummary],
        report: SilentRiskReport?,
        verifiedPass: Bool = false
    ) -> PartitionedChanges {
        guard let report else {
            var routineFiles: [FileChangeSummary] = []
            var nonCodeFiles: [FileChangeSummary] = []
            for change in changes {
                if change.isDataOrDocCategory {
                    nonCodeFiles.append(change)
                } else {
                    routineFiles.append(change)
                }
            }
            return PartitionedChanges(
                focusFiles: [],
                unverifiedFiles: [],
                routineFiles: routineFiles,
                nonCodeFiles: nonCodeFiles,
                findingsByPath: [:]
            )
        }

        var groupedFindings: [String: [SilentRiskFinding]] = [:]
        for finding in report.findings {
            let norm = normalizePath(finding.filePath)
            guard !norm.isEmpty else { continue }
            groupedFindings[norm, default: []].append(finding)
        }
        for (path, items) in groupedFindings {
            groupedFindings[path] = items.sorted { lhs, rhs in
                if lhs.isHigh != rhs.isHigh {
                    return lhs.isHigh && !rhs.isHigh
                }
                if lhs.isUnverifiedOnlyCode != rhs.isUnverifiedOnlyCode {
                    return !lhs.isUnverifiedOnlyCode && rhs.isUnverifiedOnlyCode
                }
                return false
            }
        }

        var focusOrderIndex: [String: Int] = [:]
        for (index, rawPath) in report.focusReviewFiles.enumerated() {
            let norm = normalizePath(rawPath)
            guard !norm.isEmpty, focusOrderIndex[norm] == nil else { continue }
            focusOrderIndex[norm] = index
        }

        struct IndexedFocusEntry {
            let change: FileChangeSummary
            let order: Int
            let hasHigh: Bool
            let originalIndex: Int
        }

        func lookupPathMatch<T>(for normChangePath: String, in table: [String: T]) -> T? {
            if let exact = table[normChangePath] {
                return exact
            }
            let changeIsAbs = normChangePath.hasPrefix("/")
            var bestMatch: (keyLen: Int, value: T)?
            for (key, value) in table {
                let keyIsAbs = key.hasPrefix("/")
                let matched: Bool
                if changeIsAbs && !keyIsAbs {
                    matched = normChangePath.hasSuffix("/" + key)
                } else if !changeIsAbs && keyIsAbs {
                    matched = key.hasSuffix("/" + normChangePath)
                } else {
                    matched = false
                }
                if matched, bestMatch == nil || key.count > bestMatch!.keyLen {
                    bestMatch = (key.count, value)
                }
            }
            return bestMatch?.value
        }

        var focusEntries: [IndexedFocusEntry] = []
        var unverifiedFiles: [FileChangeSummary] = []
        var routineFiles: [FileChangeSummary] = []
        var nonCodeFiles: [FileChangeSummary] = []

        for (index, change) in changes.enumerated() {
            let norm = normalizePath(change.path)
            let fileFindings = lookupPathMatch(for: norm, in: groupedFindings) ?? []
            if !fileFindings.isEmpty && groupedFindings[norm] == nil {
                groupedFindings[norm] = fileFindings
            }
            let focusIndex = lookupPathMatch(for: norm, in: focusOrderIndex)
            let substantiveFindings = fileFindings.filter {
                !$0.isUnverifiedOnlyCode && !(verifiedPass && $0.isAdvisoryBuildConfigOnly)
            }
            let hasSubstantiveRisk = !substantiveFindings.isEmpty

            if hasSubstantiveRisk || (focusIndex != nil && fileFindings.isEmpty) {
                focusEntries.append(
                    IndexedFocusEntry(
                        change: change,
                        order: focusIndex ?? Int.max,
                        hasHigh: substantiveFindings.contains(where: \.isHigh),
                        originalIndex: index
                    )
                )
            } else if fileFindings.contains(where: \.isUnverifiedOnlyCode) && !change.isDataOrDocCategory {
                // 仅含「改动后未跑测试」且为源码/高影响配置 → 独立待验证分层
                unverifiedFiles.append(change)
            } else if change.isDataOrDocCategory {
                nonCodeFiles.append(change)
            } else {
                routineFiles.append(change)
            }
        }

        focusEntries.sort { lhs, rhs in
            if lhs.order != rhs.order {
                return lhs.order < rhs.order
            }
            if lhs.hasHigh != rhs.hasHigh {
                return lhs.hasHigh && !rhs.hasHigh
            }
            return lhs.originalIndex < rhs.originalIndex
        }

        return PartitionedChanges(
            focusFiles: focusEntries.map(\.change),
            unverifiedFiles: unverifiedFiles,
            routineFiles: routineFiles,
            nonCodeFiles: nonCodeFiles,
            findingsByPath: groupedFindings
        )
    }
}

/// 0-Token 代码级改动汇总（过滤噪音后；焦点卡默认展开前 3 个文件，支持 20/80 静默风险分桶与内联 Git Diff）。
struct WaveCodeChangesSection: View {
    let sourceChanges: [FileChangeSummary]
    let isFocusCard: Bool
    var isWaveRunning: Bool = false
    @Binding var overrideExpanded: Bool?
    @Binding var showAll: Bool
    var workspaceCwd: String = ""
    var selectedDiffPath: Binding<String?>? = nil
    var preferredAgentType: String? = nil
    var silentRisk: SilentRiskReport? = nil
    var isVerifiedDelivery: Bool = true
    var isVerifiedPass: Bool = false
    var isSandboxBlocked: Bool = false
    var suppressUnverifiedBadge: Bool = false
    var canRollbackFiles: Bool = false
    var isCheckpointBusy: Bool = false
    var onRollbackFile: ((String) -> Void)? = nil
    var onConfirmingFileRollbackChange: ((Bool) -> Void)? = nil
    var onOpenFile: ((URL) -> Void)? = nil
    var onOpenFileAtLine: ((URL, Int?) -> Void)? = nil
    var onFileOpened: ((String, String) -> Void)? = nil
    var onRequestRiskFix: (([SilentRiskFinding]) -> Void)? = nil
    var riskFixButtonLabel: String = "复制修复指令"
    var onPersistRiskAsRule: ((SilentRiskFinding) -> Void)? = nil
    var onOpenFileDiff: ((String) -> Void)? = nil
    var isDrawerSettledVisible: Bool? = nil
    var embeddedInDrawer: Bool = false

    @State private var internalSelectedDiffPath: String? = nil
    @State private var diffCache: [String: FileDiffPreview] = [:]
    @State private var loadingDiffPath: String? = nil
    @State private var hoveredPath: String? = nil
    @State private var confirmingRollbackPath: String? = nil
    @State private var unverifiedBucketExpanded: Bool = false
    @State private var routineBucketExpanded: Bool = false
    @State private var nonCodeBucketExpanded: Bool = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible

    private static let maxCodeChangeRows = 8
    private static let maxDiffLines = 80
    /// 焦点卡默认先亮的文件数（再多就收成一行「展开其余 M 个文件」）。
    private static let focusCodeChangePreview = 3

    private var trimmedCwd: String {
        workspaceCwd.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var canInspectDiff: Bool {
        !trimmedCwd.isEmpty
    }

    private var activeDiffPath: String? {
        selectedDiffPath?.wrappedValue ?? internalSelectedDiffPath
    }

    private func setActiveDiffPath(_ next: String?) {
        if let selectedDiffPath {
            selectedDiffPath.wrappedValue = next
        } else {
            internalSelectedDiffPath = next
        }
    }

    private var totalAddedLines: Int { sourceChanges.reduce(0) { $0 + max(0, $1.addedLines) } }
    private var totalRemovedLines: Int { sourceChanges.reduce(0) { $0 + max(0, $1.removedLines) } }

    /// 代码改动一律默认收起，需用户手动点击展开。
    static func defaultExpanded() -> Bool {
        false
    }

    private var isExpanded: Bool {
        overrideExpanded ?? Self.defaultExpanded()
    }

    private var partitionedChanges: SilentRiskReviewBucketer.PartitionedChanges {
        SilentRiskReviewBucketer.partition(
            changes: sourceChanges,
            report: silentRisk,
            verifiedPass: isVerifiedPass
        )
    }

    static func resolvedSectionTitle(for changes: [FileChangeSummary]) -> String {
        guard !changes.isEmpty else { return "代码改动" }
        let hasNonCode = changes.contains(where: \.isDataOrDocCategory)
        let hasHighConfig = changes.contains(where: \.isHighImpactConfigCategory)
        let hasSource = changes.contains { !$0.isDataOrDocCategory && !$0.isHighImpactConfigCategory }
        if !hasSource && !hasHighConfig && hasNonCode {
            return "数据与文档改动"
        }
        if !hasSource && hasHighConfig {
            return "配置与文件改动"
        }
        if hasNonCode && (hasSource || hasHighConfig) {
            return "代码与文件改动"
        }
        return "代码改动"
    }

    /// 焦点卡默认只亮前 3 个文件；点过「展开其余」后最多 8 个；历史卡一次最多 8 行。
    private var visibleCodeChanges: [FileChangeSummary] {
        let limit = isFocusCard && !showAll
            ? Self.focusCodeChangePreview
            : Self.maxCodeChangeRows
        return Array(sourceChanges.prefix(limit))
    }

    /// 焦点卡还有被收起来的文件（点一下就看得到更多）。
    private var canExpandRemainingChanges: Bool {
        isFocusCard
            && !showAll
            && sourceChanges.count > Self.focusCodeChangePreview
    }

    /// 判断路径是否属于外部任务编排器的瞬态回复/上下文产物（发完即删且不在 Git 仓库内）。
    nonisolated static func isEphemeralHarnessArtifactPath(_ path: String) -> Bool {
        let normalized = path
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
            .lowercased()
        guard !normalized.isEmpty else { return false }
        if normalized.hasPrefix(".agent_context/") || normalized.contains("/.agent_context/") {
            return true
        }
        let ephemeralNames = ["reply.md", "delivery.md", "issue_context.md", "save.json"]
        for name in ephemeralNames {
            if normalized == "workdir/\(name)"
                || normalized == "workspace/\(name)"
                || normalized.hasSuffix("/workdir/\(name)")
                || normalized.hasSuffix("/workspace/\(name)") {
                return true
            }
        }
        return false
    }

    /// 判断路径是否属于临时目录、编排器瞬态产物或空路径（此类文件不展示代码改动也不提供单文件回退）。
    nonisolated static func isTemporaryPath(_ path: String) -> Bool {
        let lowered = path.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lowered.isEmpty else { return true }
        if lowered.hasPrefix("/tmp")
            || lowered.contains("/tmp/")
            || lowered.hasPrefix("/private/tmp") {
            return true
        }
        return isEphemeralHarnessArtifactPath(lowered)
    }

    /// 判断单个改动文件是否满足展示单文件回退入口的资格。
    static func isFileRollbackEligible(
        path: String,
        canRollbackFiles: Bool,
        hasRollbackHandler: Bool
    ) -> Bool {
        guard canRollbackFiles, hasRollbackHandler else { return false }
        return !isTemporaryPath(path)
    }

    /// 判断当前是否允许实际触发单文件回退（在资格满足基础上排除忙碌态）。
    static func canTriggerFileRollback(
        path: String,
        canRollbackFiles: Bool,
        isCheckpointBusy: Bool,
        hasRollbackHandler: Bool
    ) -> Bool {
        !isCheckpointBusy && isFileRollbackEligible(
            path: path,
            canRollbackFiles: canRollbackFiles,
            hasRollbackHandler: hasRollbackHandler
        )
    }

    private func runAnimatedChange(_ updates: () -> Void) {
        withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
            updates()
        }
    }

    private func findings(for change: FileChangeSummary, in partitioned: SilentRiskReviewBucketer.PartitionedChanges) -> [SilentRiskFinding] {
        partitioned.findingsByPath[SilentRiskReviewBucketer.normalizePath(change.path)] ?? []
    }

    var body: some View {
        if !sourceChanges.isEmpty {
            let partitioned = partitionedChanges
            let hasStratifiedBuckets = !partitioned.focusFiles.isEmpty
                || !partitioned.unverifiedFiles.isEmpty
                || (!partitioned.routineFiles.isEmpty && !partitioned.nonCodeFiles.isEmpty)
            let hasBlockingRisk = silentRisk?.hasBlockingSubstantiveRisk(verifiedPass: isVerifiedPass) == true
            let isHealthySettled = !isWaveRunning
                && !hasBlockingRisk
                && !isSandboxBlocked
                && partitioned.focusFiles.isEmpty
                && partitioned.unverifiedFiles.isEmpty
            let sectionTitle = Self.resolvedSectionTitle(for: sourceChanges)

            Group {
                if embeddedInDrawer {
                    expandedChangesContent(
                        partitioned: partitioned,
                        hasStratifiedBuckets: hasStratifiedBuckets
                    )
                } else {
                    SilkSectionRow(
                        isExpanded: isExpanded,
                        helpText: isExpanded ? "收起\(sectionTitle)明细" : "展开\(sectionTitle)明细",
                        onToggle: {
                            runAnimatedChange {
                                let nextExpanded = !isExpanded
                                overrideExpanded = nextExpanded
                                if !nextExpanded {
                                    setActiveDiffPath(nil)
                                    confirmingRollbackPath = nil
                                }
                            }
                        }
                    ) {
                        HStack(alignment: .center, spacing: 5) {
                            Text(sectionTitle)
                                .font(isHealthySettled ? NotchTypography.rowPrimary : NotchTypography.sectionHeader)
                                .foregroundStyle(isHealthySettled ? Color.white.opacity(0.76) : Color.white.opacity(0.84))
                                .fixedSize()

                            Text("· \(sourceChanges.count) 文件")
                                .font(NotchTypography.rowSecondary)
                                .monospacedDigit()
                                .foregroundStyle(isHealthySettled ? PulsePalette.metaText : PulsePalette.secondaryText)
                                .fixedSize()

                            // 汇总行同样不摆 +0 / -0：没有增行就不亮绿，没有删行就不亮红。
                            if let added = LineDeltaText.added(totalAddedLines) {
                                Text(added)
                                    .font(NotchTypography.rowSecondaryMonoStrong)
                                    .monospacedDigit()
                                    .foregroundStyle(PulsePalette.emerald)
                            }
                            if let removed = LineDeltaText.removed(totalRemovedLines) {
                                Text(removed)
                                    .font(NotchTypography.rowSecondaryMonoStrong)
                                    .monospacedDigit()
                                    .foregroundStyle(PulsePalette.coral)
                            }
                            if let risk = silentRisk, (risk.hasFindings || !partitioned.focusFiles.isEmpty) {
                                silentRiskHeaderBadge(risk, partitioned: partitioned)
                            }
                        }
                    } content: {
                        expandedChangesContent(
                            partitioned: partitioned,
                            hasStratifiedBuckets: hasStratifiedBuckets
                        )
                    }
                }
            }
            .onChange(of: isDrawerSettledVisible ?? drawerVisible) { _, visible in
                if !visible {
                    unverifiedBucketExpanded = false
                    routineBucketExpanded = false
                    nonCodeBucketExpanded = false
                    setActiveDiffPath(nil)
                    confirmingRollbackPath = nil
                }
            }
            .onChange(of: canRollbackFiles) { _, canRollback in
                if !canRollback {
                    confirmingRollbackPath = nil
                }
            }
            .onChange(of: sourceChanges.map(\.path)) { _, paths in
                if let target = confirmingRollbackPath, !paths.contains(target) {
                    confirmingRollbackPath = nil
                }
            }
            .onChange(of: confirmingRollbackPath != nil) { _, active in
                onConfirmingFileRollbackChange?(active)
            }
            .onDisappear {
                onConfirmingFileRollbackChange?(false)
            }
            .task(id: activeDiffPath) {
                guard onOpenFileDiff == nil,
                      let targetPath = activeDiffPath,
                      canInspectDiff,
                      diffCache[targetPath] == nil else {
                    return
                }
                loadingDiffPath = targetPath
                let preview = await FileDiffReader.loadDiff(
                    cwd: trimmedCwd,
                    filePath: targetPath,
                    maxLines: Self.maxDiffLines
                )
                guard !Task.isCancelled else { return }
                diffCache[targetPath] = preview
                if loadingDiffPath == targetPath {
                    loadingDiffPath = nil
                }
            }
        }
    }

    @ViewBuilder
    private func expandedChangesContent(
        partitioned: SilentRiskReviewBucketer.PartitionedChanges,
        hasStratifiedBuckets: Bool
    ) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            if hasStratifiedBuckets {
                focusReviewBucketsView(partitioned)
            } else {
                ForEach(visibleCodeChanges) { change in
                    codeChangeEntry(change)
                }
                if canExpandRemainingChanges {
                    expandRemainingChangesButton(sourceChanges.count - Self.focusCodeChangePreview)
                } else if sourceChanges.count > Self.maxCodeChangeRows {
                    Text("另有 \(sourceChanges.count - Self.maxCodeChangeRows) 个文件未展开")
                        .font(NotchTypography.rowSecondaryRegular)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                }
            }
        }
    }

    private func isSandboxUnverifiedBucket(_ partitioned: SilentRiskReviewBucketer.PartitionedChanges) -> Bool {
        if isSandboxBlocked { return true }
        guard !partitioned.unverifiedFiles.isEmpty else { return false }
        let unverifiedFindings = partitioned.unverifiedFiles.flatMap { findings(for: $0, in: partitioned) }
        return !unverifiedFindings.isEmpty && unverifiedFindings.allSatisfy { $0.label == "沙箱待重跑" }
    }

    @ViewBuilder
    private func silentRiskHeaderBadge(
        _ risk: SilentRiskReport,
        partitioned: SilentRiskReviewBucketer.PartitionedChanges
    ) -> some View {
        let helpSummary = risk.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let isSandbox = isSandboxUnverifiedBucket(partitioned)
        let unverifiedNoun = isSandbox ? "沙箱受限未验证" : "未跑测试"

        if !partitioned.focusFiles.isEmpty {
            let hasFocusHigh = risk.hasHighRisk || partitioned.focusFiles.contains { change in
                findings(for: change, in: partitioned).contains(where: \.isHigh)
            }
            let tint = hasFocusHigh ? PulsePalette.coral : PulsePalette.warn

            HStack(spacing: 4) {
                Text("\(partitioned.focusFiles.count) 扫出隐患")
                    .font(NotchTypography.microBadge)
                    .monospacedDigit()
                    .foregroundStyle(tint)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        Capsule(style: .continuous)
                            .fill(tint.opacity(0.14))
                    )
                    .fixedSize()
                    .help(helpSummary.isEmpty ? "扫描出高风险代码隐患，建议确认" : helpSummary)

                if !partitioned.unverifiedFiles.isEmpty {
                    Text("· \(partitioned.unverifiedFiles.count) \(unverifiedNoun)")
                        .font(NotchTypography.microBadgeMedium)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .fixedSize()
                }
            }
        } else if !partitioned.unverifiedFiles.isEmpty && !suppressUnverifiedBadge {
            let tint = PulsePalette.warn

            Text("\(partitioned.unverifiedFiles.count) \(unverifiedNoun)")
                .font(NotchTypography.microBadge)
                .monospacedDigit()
                .foregroundStyle(tint)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(
                    Capsule(style: .continuous)
                        .fill(tint.opacity(0.11))
                )
                .fixedSize()
                .help(helpSummary.isEmpty ? "仅含改动后未跑测试的文件，未发现高风险隐患" : helpSummary)
        }
    }

    @ViewBuilder
    private func focusReviewBucketsView(_ partitioned: SilentRiskReviewBucketer.PartitionedChanges) -> some View {
        let isSandbox = isSandboxUnverifiedBucket(partitioned)
        let unverifiedTitle = isSandbox ? "沙箱受限未验证" : "改动后未跑测试"

        VStack(alignment: .leading, spacing: 4) {
            if !partitioned.focusFiles.isEmpty {
                let hasAnyHigh = partitioned.focusFiles.contains { change in
                    findings(for: change, in: partitioned).contains(where: \.isHigh)
                }
                let subheaderTint = (silentRisk?.hasHighRisk == true || hasAnyHigh) ? PulsePalette.coral : PulsePalette.warn
                let visibleFocusFiles = Array(partitioned.focusFiles.prefix(Self.maxCodeChangeRows))

                HStack(spacing: 5) {
                    Circle()
                        .fill(subheaderTint)
                        .frame(width: 5, height: 5)
                    Text("扫出隐患 · \(partitioned.focusFiles.count)")
                        .font(NotchTypography.rowSecondaryStrong)
                        .monospacedDigit()
                        .foregroundStyle(subheaderTint)
                    Spacer(minLength: 0)
                }
                .padding(.top, 2)

                ForEach(visibleFocusFiles) { change in
                    let fileFindings = findings(for: change, in: partitioned)
                    codeChangeEntry(change, findings: fileFindings, alwaysShowRowActions: true)
                }

                if partitioned.focusFiles.count > Self.maxCodeChangeRows {
                    Text("另有 \(partitioned.focusFiles.count - Self.maxCodeChangeRows) 个隐患文件未展开")
                        .font(NotchTypography.rowSecondaryRegular)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                }

                if !partitioned.unverifiedFiles.isEmpty {
                    WaveSubDisclosureBar(
                        title: "\(unverifiedTitle) · \(partitioned.unverifiedFiles.count) 个文件",
                        tint: PulsePalette.warn.opacity(0.9),
                        isExpanded: unverifiedBucketExpanded
                    ) {
                        runAnimatedChange {
                            unverifiedBucketExpanded.toggle()
                        }
                    }
                    .padding(.top, 2)

                    if unverifiedBucketExpanded {
                        let visibleUnverifiedFiles = Array(partitioned.unverifiedFiles.prefix(Self.maxCodeChangeRows))
                        ForEach(visibleUnverifiedFiles) { change in
                            let fileFindings = findings(for: change, in: partitioned)
                            codeChangeEntry(change, findings: fileFindings, showRiskTags: false)
                        }
                        if partitioned.unverifiedFiles.count > Self.maxCodeChangeRows {
                            Text("另有 \(partitioned.unverifiedFiles.count - Self.maxCodeChangeRows) 个待验证文件未展开")
                                .font(NotchTypography.rowSecondaryRegular)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.metaText)
                        }
                    }
                }
            } else if !partitioned.unverifiedFiles.isEmpty {
                let visibleUnverifiedFiles = Array(partitioned.unverifiedFiles.prefix(Self.maxCodeChangeRows))

                HStack(spacing: 5) {
                    Circle()
                        .fill(PulsePalette.warn)
                        .frame(width: 5, height: 5)
                    Text("\(unverifiedTitle) · \(partitioned.unverifiedFiles.count)")
                        .font(NotchTypography.rowSecondaryStrong)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.warn)
                    Spacer(minLength: 0)
                }
                .padding(.top, 2)

                ForEach(visibleUnverifiedFiles) { change in
                    let fileFindings = findings(for: change, in: partitioned)
                    codeChangeEntry(change, findings: fileFindings, showRiskTags: false)
                }

                if partitioned.unverifiedFiles.count > Self.maxCodeChangeRows {
                    Text("另有 \(partitioned.unverifiedFiles.count - Self.maxCodeChangeRows) 个待验证文件未展开")
                        .font(NotchTypography.rowSecondaryRegular)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                }
            }

            if !partitioned.routineFiles.isEmpty {
                let routineLabel = isVerifiedDelivery
                    ? "已通过测试 · \(partitioned.routineFiles.count) 个文件"
                    : "其他改动 · \(partitioned.routineFiles.count) 个文件"

                if partitioned.focusFiles.isEmpty && partitioned.unverifiedFiles.isEmpty {
                    let visibleRoutineFiles = Array(partitioned.routineFiles.prefix(Self.maxCodeChangeRows))
                    HStack(spacing: 5) {
                        Circle()
                            .fill(isVerifiedDelivery ? PulsePalette.emerald.opacity(0.8) : PulsePalette.metaText)
                            .frame(width: 5, height: 5)
                        Text(routineLabel)
                            .font(NotchTypography.rowSecondaryStrong)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.secondaryText)
                        Spacer(minLength: 0)
                    }
                    .padding(.top, 2)

                    ForEach(visibleRoutineFiles) { change in
                        codeChangeEntry(change)
                    }
                    if partitioned.routineFiles.count > Self.maxCodeChangeRows {
                        Text("另有 \(partitioned.routineFiles.count - Self.maxCodeChangeRows) 个常规文件未展开")
                            .font(NotchTypography.rowSecondaryRegular)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.metaText)
                    }
                } else {
                    WaveSubDisclosureBar(
                        title: routineLabel,
                        tint: PulsePalette.metaText,
                        isExpanded: routineBucketExpanded
                    ) {
                        runAnimatedChange {
                            routineBucketExpanded.toggle()
                        }
                    }
                    .padding(.top, 2)

                    if routineBucketExpanded {
                        let visibleRoutineFiles = Array(partitioned.routineFiles.prefix(Self.maxCodeChangeRows))
                        ForEach(visibleRoutineFiles) { change in
                            codeChangeEntry(change)
                        }
                        if partitioned.routineFiles.count > Self.maxCodeChangeRows {
                            Text("另有 \(partitioned.routineFiles.count - Self.maxCodeChangeRows) 个常规文件未展开")
                                .font(NotchTypography.rowSecondaryRegular)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.metaText)
                        }
                    }
                }
            }

            if !partitioned.nonCodeFiles.isEmpty {
                WaveSubDisclosureBar(
                    title: "数据与文档改动（无需编译验证）· \(partitioned.nonCodeFiles.count) 个文件",
                    tint: PulsePalette.metaText,
                    isExpanded: nonCodeBucketExpanded
                ) {
                    runAnimatedChange {
                        nonCodeBucketExpanded.toggle()
                    }
                }
                .padding(.top, 2)

                if nonCodeBucketExpanded {
                    let visibleNonCodeFiles = Array(partitioned.nonCodeFiles.prefix(Self.maxCodeChangeRows))
                    ForEach(visibleNonCodeFiles) { change in
                        codeChangeEntry(change)
                    }
                    if partitioned.nonCodeFiles.count > Self.maxCodeChangeRows {
                        Text("另有 \(partitioned.nonCodeFiles.count - Self.maxCodeChangeRows) 个数据/文档文件未展开")
                            .font(NotchTypography.rowSecondaryRegular)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.metaText)
                    }
                }
            }
        }
    }

    /// 焦点卡下方那行「展开其余 M 个文件」（最多放到 8 个）。
    private func expandRemainingChangesButton(_ remaining: Int) -> some View {
        WaveSubDisclosureBar(
            title: "其余 \(remaining) 个文件",
            tint: PulsePalette.metaText,
            isExpanded: false
        ) {
            runAnimatedChange {
                showAll = true
            }
        }
        .padding(.top, 2)
    }

    private func compactRiskTags(for findings: [SilentRiskFinding]) -> [SilentRiskFinding] {
        var seenLabels: Set<String> = []
        var result: [SilentRiskFinding] = []
        for finding in findings {
            let trimmed = finding.label.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !seenLabels.contains(trimmed) else { continue }
            seenLabels.insert(trimmed)
            result.append(finding)
            if result.count >= 2 { break }
        }
        return result
    }

    private func riskHelpText(for findings: [SilentRiskFinding]) -> String {
        findings.map { finding in
            let linePrefix = finding.line.map { "L\($0) " } ?? ""
            return "[\(finding.label)] \(linePrefix)\(finding.detail)"
        }.joined(separator: "\n")
    }

    @ViewBuilder
    private func codeChangeEntry(
        _ change: FileChangeSummary,
        findings: [SilentRiskFinding] = [],
        showRiskTags: Bool = true,
        alwaysShowRowActions: Bool = false
    ) -> some View {
        let canConfirmRollback = Self.isFileRollbackEligible(
            path: change.path,
            canRollbackFiles: canRollbackFiles,
            hasRollbackHandler: onRollbackFile != nil
        )
        VStack(alignment: .leading, spacing: 3) {
            codeChangeRow(
                change,
                findings: findings,
                showRiskTags: showRiskTags,
                alwaysShowRowActions: alwaysShowRowActions
            )
            if canConfirmRollback && confirmingRollbackPath == change.path {
                inlineRollbackConfirmStrip(for: change)
            }
            if onOpenFileDiff == nil && canInspectDiff && activeDiffPath == change.path {
                inlineDiffPanel(for: change, findings: findings)
            }
        }
    }

    private func codeChangeRow(
        _ change: FileChangeSummary,
        findings: [SilentRiskFinding] = [],
        showRiskTags: Bool = true,
        alwaysShowRowActions: Bool = false
    ) -> some View {
        let usesExternalDiffWindow = onOpenFileDiff != nil
        let isFileInspectable = canInspectDiff && FileDiffReader.isInspectableLocalChangePath(change.path, workspaceCwd: trimmedCwd)
        let isRowExpanded = !usesExternalDiffWindow && isFileInspectable && activeDiffPath == change.path
        let safeURL: URL? = usesExternalDiffWindow ? nil : existingFileURL(for: change.path)
        let isHovered = hoveredPath == change.path
        let showOpenButton = safeURL != nil && (isHovered || isRowExpanded)
        let isRollbackEligible = Self.isFileRollbackEligible(
            path: change.path,
            canRollbackFiles: canRollbackFiles,
            hasRollbackHandler: onRollbackFile != nil
        )
        let isConfirmingThisFile = isRollbackEligible && confirmingRollbackPath == change.path
        let showRollbackButton = isRollbackEligible && (isHovered || isConfirmingThisFile)
        let rollbackOpacity: Double = alwaysShowRowActions
            ? ((isHovered || isConfirmingThisFile) ? 1.0 : 0.45)
            : (showRollbackButton ? 0.92 : 0.0)
        let openOpacity: Double = alwaysShowRowActions
            ? ((isHovered || isRowExpanded) ? 1.0 : 0.45)
            : (showOpenButton ? 0.92 : 0.0)
        let riskTags = showRiskTags ? compactRiskTags(for: findings) : []
        let rowHelpText: String = {
            if !isFileInspectable && !trimmedCwd.isEmpty {
                return findings.isEmpty
                    ? "该文件已不存在且不在本地 Git 仓库内，无差异可查看"
                    : "\(riskHelpText(for: findings))\n该文件已不存在且不在本地 Git 仓库内，无差异可查看"
            }
            if usesExternalDiffWindow {
                return findings.isEmpty
                    ? "点击在独立窗口查看完整 Diff"
                    : "\(riskHelpText(for: findings))\n点击在独立窗口查看完整 Diff"
            }
            return findings.isEmpty ? change.path : riskHelpText(for: findings)
        }()

        return HStack(alignment: .center, spacing: 5) {
            Button {
                guard isFileInspectable else { return }
                if let onOpenFileDiff {
                    onOpenFileDiff(change.path)
                    return
                }
                let nextPath = isRowExpanded ? nil : change.path
                runAnimatedChange {
                    setActiveDiffPath(nextPath)
                }
            } label: {
                HStack(alignment: .center, spacing: 6) {
                    if isFileInspectable && !usesExternalDiffWindow {
                        Image(systemName: isRowExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(isRowExpanded ? PulsePalette.sky : PulsePalette.tertiaryText)
                            .frame(width: 10, alignment: .center)
                    }

                    Text(fileName(change.path))
                        .font(NotchTypography.rowPrimaryMono)
                        .foregroundStyle(
                            !isFileInspectable && !trimmedCwd.isEmpty
                                ? PulsePalette.metaText
                                : (isRowExpanded ? PulsePalette.primaryText : PulsePalette.bodyText)
                        )
                        .lineLimit(1)
                        .truncationMode(.middle)

                    // 纯符号改名 / 空改动时后端会下发 0/0：绝不渲染「+0 -0」这种假零。
                    if let added = LineDeltaText.added(change.addedLines) {
                        Text(added)
                            .font(NotchTypography.rowSecondaryMonoStrong)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.emerald)
                    }
                    if let removed = LineDeltaText.removed(change.removedLines) {
                        Text(removed)
                            .font(NotchTypography.rowSecondaryMonoStrong)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.coral)
                    }
                    ForEach(riskTags) { tag in
                        let tagTint = tag.isHigh ? PulsePalette.coral : PulsePalette.warn
                        Text(tag.label)
                            .font(NotchTypography.microBadge)
                            .foregroundStyle(tagTint)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(tagTint.opacity(0.14))
                            )
                            .fixedSize()
                    }
                    if !change.symbols.isEmpty {
                        Text(change.symbols.prefix(4).joined(separator: ", "))
                            .font(NotchTypography.rowSecondaryMono)
                            .foregroundStyle(PulsePalette.metaText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    Spacer(minLength: 0)
                    if !isFileInspectable && !trimmedCwd.isEmpty {
                        Text("已清理")
                            .font(NotchTypography.microBadge)
                            .foregroundStyle(PulsePalette.metaText)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1.5)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(Color.white.opacity(0.06))
                            )
                            .fixedSize()
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .disabled(!isFileInspectable)
            .help(rowHelpText)

            if isRollbackEligible {
                Button {
                    runAnimatedChange {
                        if confirmingRollbackPath == change.path {
                            confirmingRollbackPath = nil
                        } else {
                            confirmingRollbackPath = change.path
                        }
                    }
                } label: {
                    Group {
                        if isCheckpointBusy && isConfirmingThisFile {
                            ProgressView()
                                .controlSize(.mini)
                                .scaleEffect(0.55)
                        } else {
                            Image(systemName: "arrow.uturn.backward")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(isConfirmingThisFile ? PulsePalette.amber : (isHovered ? PulsePalette.amber : PulsePalette.secondaryText))
                        }
                    }
                    .frame(width: 22, height: 22)
                    .background(
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(isConfirmingThisFile ? PulsePalette.amber.opacity(0.16) : Color.clear)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .disabled(isCheckpointBusy)
                .opacity(rollbackOpacity)
                .allowsHitTesting((alwaysShowRowActions || showRollbackButton) && !isCheckpointBusy)
                .animation(reduceMotion ? nil : NotchMotion.hover, value: rollbackOpacity)
                .help("仅撤销此文件本轮改动")
            }

            if !usesExternalDiffWindow, let url = safeURL {
                Button {
                    openFile(url)
                } label: {
                    Image(systemName: "arrow.up.forward.square")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(isHovered ? PulsePalette.primaryText : PulsePalette.secondaryText)
                        .frame(width: 22, height: 22)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .opacity(openOpacity)
                .allowsHitTesting(alwaysShowRowActions || showOpenButton)
                .animation(reduceMotion ? nil : NotchMotion.hover, value: openOpacity)
                .help("在编辑器中打开完整文件")
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(isRowExpanded ? Color.white.opacity(0.065) : ((isHovered && isFileInspectable) ? Color.white.opacity(0.04) : Color.clear))
        )
        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        .padding(.leading, -6)
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
        .onHover { hovering in
            if hovering {
                hoveredPath = change.path
            } else if hoveredPath == change.path {
                hoveredPath = nil
            }
        }
    }

    private func inlineRollbackConfirmStrip(for change: FileChangeSummary) -> some View {
        let baseName = fileName(change.path.trimmingCharacters(in: .whitespacesAndNewlines))

        return HStack(alignment: .center, spacing: 6) {
            if isCheckpointBusy {
                ProgressView()
                    .controlSize(.mini)
                    .scaleEffect(0.6)
                    .frame(width: 11, height: 11)
            } else {
                Image(systemName: "arrow.uturn.backward.circle.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(PulsePalette.amber)
            }

            Text("撤销 \(baseName) 本轮改动？不影响其他修改")
                .font(NotchTypography.rowSecondary)
                .foregroundStyle(Color.white.opacity(0.9))
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                runAnimatedChange {
                    confirmingRollbackPath = nil
                }
            } label: {
                Text("取消")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .padding(.horizontal, 8)
                    .frame(height: 22)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.white.opacity(0.06))
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .fixedSize()
            }
            .buttonStyle(.plain)
            .disabled(isCheckpointBusy)

            Button {
                confirmingRollbackPath = nil
                onRollbackFile?(change.path)
            } label: {
                HStack(spacing: 3) {
                    if isCheckpointBusy {
                        ProgressView()
                            .controlSize(.mini)
                            .scaleEffect(0.55)
                            .frame(width: 9, height: 9)
                    }
                    Text("确认撤销")
                        .font(NotchTypography.rowSecondaryStrong)
                        .lineLimit(1)
                }
                .foregroundStyle(PulsePalette.amber)
                .padding(.horizontal, 8)
                .frame(height: 22)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(PulsePalette.amber.opacity(0.16))
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                .fixedSize()
            }
            .buttonStyle(.plain)
            .disabled(isCheckpointBusy)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(PulsePalette.silkElevatedFill)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(PulsePalette.amber.opacity(0.22), lineWidth: 0.5)
        )
    }

    @ViewBuilder
    private func inlineDiffPanel(for change: FileChangeSummary, findings: [SilentRiskFinding] = []) -> some View {
        let preview = diffCache[change.path]
        let isLoading = loadingDiffPath == change.path || preview == nil
        let riskSeverityByLine: [Int: Bool] = {
            var map: [Int: Bool] = [:]
            for finding in findings where !finding.isUnverifiedOnlyCode {
                guard let line = finding.line, line > 0 else { continue }
                map[line] = (map[line] ?? false) || finding.isHigh
            }
            return map
        }()

        VStack(alignment: .leading, spacing: 5) {
            if !findings.isEmpty {
                findingCalloutStrip(findings, changePath: change.path)
            }

            if isLoading {
                Text("正在读取 Git Diff…")
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 7)
            } else if let preview {
                if !preview.lines.isEmpty {
                    diffToolbar(for: preview, changePath: change.path)

                    let scrollHeight = min(
                        CGFloat(180),
                        max(CGFloat(24), CGFloat(preview.lines.count) * 14.5 + 6)
                    )
                    ScrollView([.vertical, .horizontal], showsIndicators: true) {
                        VStack(alignment: .leading, spacing: 1) {
                            ForEach(preview.lines) { line in
                                diffLineRow(line, riskSeverityByLine: riskSeverityByLine)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 3)
                    }
                    .frame(height: scrollHeight)
                    .padding(.bottom, 3)
                } else {
                    Text(preview.emptyReason ?? "暂无未提交的 Git 差异")
                        .font(NotchTypography.rowSecondaryRegular)
                        .lineSpacing(2)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 7)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(PulsePalette.silkInk.opacity(0.72))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(PulsePalette.hairline, lineWidth: 0.5)
        )
    }

    private func findingCalloutStrip(_ findings: [SilentRiskFinding], changePath: String) -> some View {
        let hasHigh = findings.contains(where: \.isHigh)
        let accentTint = hasHigh ? PulsePalette.coral : PulsePalette.warn
        let fileURL = existingFileURL(for: changePath)
        let substantiveFindings = findings.filter {
            !$0.isUnverifiedOnlyCode && !(isVerifiedPass && $0.isAdvisoryBuildConfigOnly)
        }
        let isCommentAction = riskFixButtonLabel.contains("发评论") || riskFixButtonLabel.contains("评论") || riskFixButtonLabel.contains("回评")

        return HStack(alignment: .top, spacing: 6) {
            VStack(alignment: .leading, spacing: 3) {
                ForEach(findings) { finding in
                    let rowTint = finding.isHigh ? PulsePalette.coral : PulsePalette.warn
                    let iconName = finding.isUnverifiedOnlyCode
                        ? (finding.label == "沙箱待重跑" ? "lock.shield.fill" : "clock.badge.questionmark")
                        : "exclamationmark.triangle.fill"
                    HStack(alignment: .top, spacing: 4) {
                        Image(systemName: iconName)
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(rowTint)
                            .padding(.top, 2)

                        HStack(alignment: .firstTextBaseline, spacing: 4) {
                            Text("\(finding.displayLabel) · \(finding.detail)")
                                .font(NotchTypography.rowSecondary)
                                .lineSpacing(2)
                                .foregroundStyle(PulsePalette.bodyText)
                                .fixedSize(horizontal: false, vertical: true)

                            if let line = finding.line, line > 0 {
                                if let fileURL {
                                    Button {
                                        openFile(fileURL, line: line)
                                    } label: {
                                        HStack(spacing: 2) {
                                            Text("L\(line)")
                                                .monospacedDigit()
                                            Image(systemName: "arrow.up.forward")
                                                .font(.system(size: 9, weight: .semibold))
                                        }
                                        .font(NotchTypography.microBadgeMonoStrong)
                                        .foregroundStyle(rowTint)
                                        .padding(.horizontal, 6)
                                        .frame(height: 22)
                                        .background(
                                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                .fill(rowTint.opacity(0.14))
                                        )
                                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                        .fixedSize()
                                    }
                                    .buttonStyle(.plain)
                                    .help("在编辑器中打开第 \(line) 行")
                                } else {
                                    Text("L\(line)")
                                        .font(NotchTypography.microBadgeMonoStrong)
                                        .monospacedDigit()
                                        .foregroundStyle(rowTint)
                                        .fixedSize()
                                }
                            }

                            if let onPersistRiskAsRule, !finding.isUnverifiedOnlyCode {
                                Button {
                                    onPersistRiskAsRule(finding)
                                } label: {
                                    Text("设为红线")
                                        .font(NotchTypography.microBadge)
                                        .foregroundStyle(PulsePalette.sky.opacity(0.90))
                                        .padding(.horizontal, 5)
                                        .frame(height: 20)
                                        .background(
                                            RoundedRectangle(cornerRadius: 5, style: .continuous)
                                                .fill(PulsePalette.sky.opacity(0.12))
                                        )
                                        .fixedSize()
                                }
                                .buttonStyle(.plain)
                                .focusable(false)
                                .focusEffectDisabled()
                                .help("将该条风险固化为当前项目的永久拦截规则")
                            }
                        }

                        Spacer(minLength: 0)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if !substantiveFindings.isEmpty, let onRequestRiskFix {
                Button {
                    onRequestRiskFix(substantiveFindings)
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: isCommentAction ? "arrow.uturn.forward" : "wrench.and.screwdriver")
                            .font(.system(size: 9, weight: .semibold))
                        Text(riskFixButtonLabel)
                            .font(NotchTypography.microBadge)
                            .lineLimit(1)
                    }
                    .foregroundStyle(accentTint)
                    .padding(.horizontal, 6)
                    .frame(height: 22)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(accentTint.opacity(0.14))
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .fixedSize()
                }
                .buttonStyle(.plain)
                .help(isCommentAction ? "带入该文件隐患说明并展开评论框，发送后将公开发表到外部任务工单并唤醒 AI 重跑" : "复制该文件代码隐患修复指令")
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(accentTint.opacity(0.09))
        .overlay(alignment: .leading) {
            Rectangle()
                .fill(accentTint)
                .frame(width: 2)
        }
    }

    private func diffToolbar(
        for preview: FileDiffPreview,
        changePath: String
    ) -> some View {
        HStack(alignment: .center, spacing: 6) {
            Text(preview.relativePath.isEmpty ? fileName(changePath) : preview.relativePath)
                .font(NotchTypography.microBadgeMono)
                .foregroundStyle(PulsePalette.secondaryText)
                .lineLimit(1)
                .truncationMode(.middle)

            if preview.isUntracked {
                Text("新文件")
                    .font(NotchTypography.microBadge)
                    .foregroundStyle(PulsePalette.emerald)
                    .fixedSize()
            }

            if let added = LineDeltaText.added(preview.addedCount) {
                Text(added)
                    .font(NotchTypography.microBadgeMonoStrong)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.emerald)
                    .fixedSize()
            }
            if let removed = LineDeltaText.removed(preview.removedCount) {
                Text(removed)
                    .font(NotchTypography.microBadgeMonoStrong)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.coral)
                    .fixedSize()
            }

            if preview.isTruncated {
                Text("· 仅前 \(Self.maxDiffLines) 行")
                    .font(NotchTypography.microBadgeMedium)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                    .fixedSize()
            }

            Spacer(minLength: 4)

            Button {
                refreshDiff(for: changePath)
            } label: {
                Text("刷新")
                    .font(NotchTypography.microBadgeMedium)
                    .foregroundStyle(PulsePalette.metaText)
            }
            .buttonStyle(.plain)
            .fixedSize()
        }
        .padding(.horizontal, 8)
        .padding(.top, 6)
    }

    private func diffLineRow(_ line: GitDiffLine, riskSeverityByLine: [Int: Bool] = [:]) -> some View {
        let textColor: Color = {
            switch line.kind {
            case .meta: return PulsePalette.sky.opacity(0.75)
            case .added: return PulsePalette.emerald
            case .removed: return PulsePalette.coral
            case .context: return PulsePalette.primaryText.opacity(0.72)
            }
        }()
        let baseBackground: Color = {
            switch line.kind {
            case .added: return PulsePalette.emerald.opacity(0.08)
            case .removed: return PulsePalette.coral.opacity(0.08)
            case .meta, .context: return Color.clear
            }
        }()
        let matchedRiskIsHigh: Bool? = {
            if let newLine = line.newLineNumber, let isHigh = riskSeverityByLine[newLine] {
                return isHigh
            }
            if let oldLine = line.oldLineNumber, let isHigh = riskSeverityByLine[oldLine] {
                return isHigh
            }
            return nil
        }()
        let riskTint: Color? = matchedRiskIsHigh.map { $0 ? PulsePalette.coral : PulsePalette.amber }
        let rowBackground = riskTint.map { $0.opacity(0.16) } ?? baseBackground
        let lineNumberText = line.kind == .meta ? "" : (line.displayLineNumber.map(String.init) ?? "")
        let gutterColor = riskTint ?? PulsePalette.metaText.opacity(0.72)

        return HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(lineNumberText)
                .font(NotchTypography.microBadgeMono)
                .monospacedDigit()
                .foregroundStyle(gutterColor)
                .frame(width: 32, alignment: .trailing)

            Text(line.text)
                .font(NotchTypography.rowSecondaryMono)
                .foregroundStyle(textColor)
                .fixedSize(horizontal: true, vertical: false)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(rowBackground)
        .overlay(alignment: .leading) {
            if let riskTint {
                Rectangle()
                    .fill(riskTint)
                    .frame(width: 2)
            }
        }
    }

    @MainActor
    private static var existingFileURLMemo: [String: (url: URL?, expiresAt: CFAbsoluteTime)] = [:]

    private func existingFileURL(for path: String) -> URL? {
        let key = "\(trimmedCwd)\0\(path)"
        let now = CFAbsoluteTimeGetCurrent()
        if let cached = Self.existingFileURLMemo[key], now < cached.expiresAt {
            return cached.url
        }
        let resolved: URL?
        if let target = FileDiffReader.resolveInspectableFileURL(cwd: trimmedCwd, filePath: path),
           FileManager.default.fileExists(atPath: target.url.path) {
            resolved = target.url
        } else {
            resolved = nil
        }
        if Self.existingFileURLMemo.count > 256 {
            Self.existingFileURLMemo.removeAll(keepingCapacity: true)
        }
        Self.existingFileURLMemo[key] = (resolved, now + 10.0)
        return resolved
    }

    private func openFile(_ url: URL, line: Int? = nil) {
        if let onOpenFileAtLine {
            onOpenFileAtLine(url, line)
        } else if line == nil, let onOpenFile {
            onOpenFile(url)
        } else if let appName = FileEditorLauncher.openFile(
            url,
            preferredAgentType: preferredAgentType,
            line: line
        ) {
            let label = (line ?? 0) > 0 ? "\(url.lastPathComponent):L\(line!)" : url.lastPathComponent
            onFileOpened?(label, appName)
        }
    }

    private func refreshDiff(for path: String) {
        guard canInspectDiff else { return }
        diffCache.removeValue(forKey: path)
        loadingDiffPath = path
        Task { @MainActor in
            let preview = await FileDiffReader.loadDiff(
                cwd: trimmedCwd,
                filePath: path,
                maxLines: Self.maxDiffLines
            )
            diffCache[path] = preview
            if loadingDiffPath == path {
                loadingDiffPath = nil
            }
        }
    }
}

/// 子任务 / Subagent / 多导联拓扑（统一折叠文件夹区）。
struct WaveSubtasksSection: View {
    let wave: WorkWave
    var conflictingSessionIds: Set<String> = []
    @Binding var overrideExpanded: Bool?
    var onCopyRemediation: ((String) -> Void)? = nil
    var traceDetailLookup: ((String) -> ImmuneTraceDetailDTO?)? = nil
    var traceLoadingLookup: ((String) -> Bool)? = nil
    var traceFeedbackLookup: ((String) -> String?)? = nil
    var onFetchTraceDetail: ((String) -> Void)? = nil
    var onSubmitTraceFeedback: ((String, String) -> Void)? = nil
    var onOpenTopologyDrilldown: ((String?) -> Void)? = nil
    var useSchemeAMatteTile: Bool = false
    @State private var hoveredDotNodeId: String? = nil
    @State private var isTopRowHovered = false
    @State private var copiedAnomalyPrompt = false
    @State private var copyAnomalyResetTask: Task<Void, Never>? = nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible

    struct SubtaskRow: Identifiable {
        let id: String
        let agentType: String
        let title: String
        let isRunning: Bool
        let isHardStalled: Bool
        let isSoftSlow: Bool
        let isAborted: Bool
        let isFailed: Bool
        let isConflicting: Bool
        let detail: String?

        var isActiveRunning: Bool { isRunning && !isHardStalled && !isSoftSlow }
        var isDone: Bool { !isRunning && !isHardStalled && !isSoftSlow }
    }

    struct SubtaskCounts: Equatable {
        let running: Int
        let hardStalled: Int
        let softSlow: Int
        let done: Int
    }

    static func summarizeRows(_ rows: [SubtaskRow]) -> SubtaskCounts {
        var running = 0
        var hardStalled = 0
        var softSlow = 0
        var done = 0
        for row in rows {
            if row.isHardStalled {
                hardStalled += 1
            } else if row.isSoftSlow {
                softSlow += 1
            } else if row.isRunning {
                running += 1
            } else {
                done += 1
            }
        }
        return SubtaskCounts(running: running, hardStalled: hardStalled, softSlow: softSlow, done: done)
    }

    /// 判断已结束的 worker 是否最终失败：
    /// 严禁用历史累计 `verifyFailCount > 0` 一刀切（TDD / 调试途中跑挂一次测试随后修好通过属于正常完成）。
    static func isWorkerFinalFailure(_ worker: WaveWorkerSummary) -> Bool {
        guard !worker.isRunning, worker.liveState != .stalled, worker.liveState != .aborted else {
            return false
        }
        if worker.evidenceLevel == .verifiedPass || worker.evidenceLevel == .runtimeProbed {
            return false
        }
        if worker.evidenceLevel == .failingLoop {
            return true
        }
        if let lastVerifyStep = worker.microSteps.last(where: { $0.verifyPassCount > 0 || $0.verifyFailCount > 0 }) {
            if lastVerifyStep.verifyPassCount > 0 && lastVerifyStep.verifyFailCount == 0 {
                return false
            }
            if lastVerifyStep.verifyFailCount > 0 && lastVerifyStep.verifyPassCount == 0 {
                return true
            }
        }
        return worker.verifyFailCount > 0 && worker.verifyPassCount == 0
    }

    /// 过滤并抵消已由真实 `WaveWorkerSummary` 表达的内置 subagent，
    /// 同时跳过兼容旧 daemon 缓冲期残余的孤立裸 UUID 状态轮询行。
    static func filteredSubagents(
        _ subagents: [SubagentActivity],
        against workers: [WaveWorkerSummary]
    ) -> [SubagentActivity] {
        guard !subagents.isEmpty else { return [] }

        let genericNames: Set<String> = ["并行子任务", "子任务"]
        let normalizedWorkers = workers.map { worker in
            (
                sessionId: worker.sessionId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                roleTitle: worker.roleTitle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            )
        }
        var consumedWorkers = [Bool](repeating: false, count: normalizedWorkers.count)

        var result: [SubagentActivity] = []
        result.reserveCapacity(subagents.count)

        for activity in subagents {
            let trimmedName = activity.name.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedSnippet = activity.taskSnippet.trimmingCharacters(in: .whitespacesAndNewlines)
            if isBareUUID(trimmedName),
               trimmedSnippet.isEmpty || trimmedSnippet.lowercased() == trimmedName.lowercased() {
                continue
            }

            if !normalizedWorkers.isEmpty {
                let normalizedId = activity.id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if let matchedIndex = normalizedWorkers.indices.first(where: { index in
                    !consumedWorkers[index] && subagentId(normalizedId, matchesWorkerSessionId: normalizedWorkers[index].sessionId)
                }) {
                    consumedWorkers[matchedIndex] = true
                    continue
                }

                let normalizedName = trimmedName.lowercased()
                if !normalizedName.isEmpty,
                   !genericNames.contains(normalizedName),
                   let matchedIndex = normalizedWorkers.indices.first(where: { index in
                       !consumedWorkers[index] && normalizedWorkers[index].roleTitle == normalizedName
                   }) {
                    consumedWorkers[matchedIndex] = true
                    continue
                }
            }

            result.append(activity)
        }

        return result
    }

    private static func isBareUUID(_ text: String) -> Bool {
        guard text.count == 36 else { return false }
        return UUID(uuidString: text) != nil
    }

    private static func subagentId(_ activityId: String, matchesWorkerSessionId workerSessionId: String) -> Bool {
        guard !activityId.isEmpty, !workerSessionId.isEmpty else { return false }
        if activityId == workerSessionId { return true }
        if activityId.count >= 8, workerSessionId.hasPrefix(activityId) { return true }
        if workerSessionId.count >= 8, activityId.hasPrefix(workerSessionId) { return true }
        return false
    }

    /// 统一承载：并行波次的 worker（AGY 派出的 hc Pi workers）+ 会话内置 subagent。
    static func buildSubtaskRows(
        for wave: WorkWave,
        conflictingSessionIds: Set<String> = []
    ) -> [SubtaskRow] {
        var rows: [SubtaskRow] = []

        // 只有真正的并行/编排波次才把 worker 列表展成「子任务」；
        // 串行单会话（single_turn）里 workers[0] 就是自己本身，绝不能把自己误报成「1 个子任务」。
        let workers: [WaveWorkerSummary]
        if wave.mode == .parallelWave {
            workers = wave.isOrchestrated ? wave.childWorkers : wave.workers
        } else {
            workers = []
        }
        for worker in workers {
            rows.append(
                SubtaskRow(
                    id: "worker-\(worker.sessionId)",
                    agentType: worker.agentType,
                    title: workerTitle(worker),
                    isRunning: worker.isRunning,
                    isHardStalled: worker.isHardStalled,
                    isSoftSlow: worker.isSoftSlow,
                    isAborted: !worker.isRunning && worker.liveState == .aborted,
                    isFailed: isWorkerFinalFailure(worker),
                    isConflicting: conflictingSessionIds.contains(worker.sessionId),
                    detail: workerProgress(worker)
                )
            )
        }

        let brandType = subagentBrandType(for: wave)
        for activity in filteredSubagents(wave.subagents ?? [], against: workers) {
            rows.append(
                SubtaskRow(
                    id: "subagent-\(activity.id)",
                    agentType: brandType,
                    title: readableWaveText(activity.name)
                        ?? readableWaveText(activity.taskSnippet)
                        ?? "子任务",
                    isRunning: activity.isRunning,
                    isHardStalled: false,
                    isSoftSlow: false,
                    isAborted: false,
                    isFailed: activity.isFailed,
                    isConflicting: false,
                    detail: readableWaveText(activity.detail ?? "")
                        ?? readableWaveText(activity.taskSnippet)
                )
            )
        }
        return rows
    }

    private var subtaskRows: [SubtaskRow] {
        Self.buildSubtaskRows(for: wave, conflictingSessionIds: conflictingSessionIds)
    }

    /// 内置 subagent 的品牌：优先跟随波次编排器或主会话自身品牌，再兜底 pi。
    private static func subagentBrandType(for wave: WorkWave) -> String {
        if let orchestrator = wave.orchestratorAgentType?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !orchestrator.isEmpty {
            return orchestrator
        }
        if let first = wave.agentTypes.first(where: {
            !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }) {
            return first
        }
        return "pi"
    }

    private var runningSubtaskCount: Int {
        subtaskRows.reduce(0) { $1.isActiveRunning ? $0 + 1 : $0 }
    }

    private var hardStalledSubtaskCount: Int {
        subtaskRows.reduce(0) { $1.isHardStalled ? $0 + 1 : $0 }
    }

    private var softSlowSubtaskCount: Int {
        subtaskRows.reduce(0) { $1.isSoftSlow ? $0 + 1 : $0 }
    }

    private var isExpanded: Bool {
        overrideExpanded ?? false
    }

    // MARK: - M6 Multi-Lead Topology Helpers

    struct TopologyBucketSummary: Equatable, Sendable {
        let anomalyCount: Int
        let runningCount: Int
        let doneCount: Int
    }

    static func shouldUseBucketSummary(for childCount: Int) -> Bool {
        childCount > 6
    }

    static func summarizeNodeBuckets(
        for nodes: [AgentTopologyNode],
        traceFeedbackLookup: ((String) -> String?)? = nil,
        waveIsRunning: Bool = true
    ) -> TopologyBucketSummary {
        var anomalyCount = 0
        var runningCount = 0
        var doneCount = 0

        for node in nodes {
            let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
                node,
                traceFeedbackLookup: traceFeedbackLookup
            )
            let isFinished = TopologyNodeVisuals.isNodeFinished(node, waveIsRunning: waveIsRunning)
            let hasAnomaly = !isFP && (
                node.status == .stalled
                    || node.status == .failed
                    || TopologyNodeVisuals.hasConflict(node)
                    || node.reconciliation.verdict == .unverifiedClaim
                    || node.reconciliation.verdict == .failingClaim
                    || (!isFinished && node.attribution.isBottleneck)
            )
            if hasAnomaly {
                anomalyCount += 1
            } else if !isFinished && (node.status == .running || node.status == .waitingUser || node.status == .slow) {
                runningCount += 1
            } else {
                doneCount += 1
            }
        }

        return TopologyBucketSummary(
            anomalyCount: anomalyCount,
            runningCount: runningCount,
            doneCount: doneCount
        )
    }

    static func activeTopology(for wave: WorkWave) -> AgentTopologyTree? {
        guard let topology = wave.topology, topology.nodes.count >= 2 else { return nil }
        return topology
    }

    /// 子任务区一律不自动展开（顶栏已展示运行数/完成数/异常胶囊），必须由用户手动点击展开。
    static func shouldAutoExpandTopology(_ topology: AgentTopologyTree, waveIsRunning: Bool) -> Bool {
        _ = topology
        _ = waveIsRunning
        return false
    }

    /// 少量直显折中：仅当波次运行中、无嵌套（maxDepth == 1）且子节点为 1~2 个时在主卡直接透出单行进度。
    static func shouldInlineSmallRunning(_ topology: AgentTopologyTree, waveIsRunning: Bool) -> Bool {
        guard waveIsRunning, topology.summary.maxDepth == 1 else { return false }
        let maxNodeDepth = topology.nodes.map(\.depth).max() ?? 0
        guard maxNodeDepth == 1 else { return false }
        let childNodes = topology.nodes.filter { $0.depth > 0 }
        return (1...2).contains(childNodes.count)
    }

    /// 按严格优先级提取唯一最高优异常节点（卡住/失败/撞车 > 未验真/校验失败 > 瓶颈/慢 > 待确认），全健康返回 nil。
    static func primaryAnomalyNode(in topology: AgentTopologyTree) -> AgentTopologyNode? {
        let candidates = topology.nodes.filter { $0.depth > 0 }
        if let severe = candidates.first(where: {
            $0.status == .stalled || $0.status == .failed || !($0.conflictingFiles ?? []).isEmpty
        }) {
            return severe
        }
        if let failing = candidates.first(where: { $0.reconciliation.verdict == .failingClaim }) {
            return failing
        }
        if let unverified = candidates.first(where: { $0.reconciliation.verdict == .unverifiedClaim }) {
            return unverified
        }
        if let bottleneck = candidates.first(where: { $0.attribution.isBottleneck || $0.status == .slow }) {
            return bottleneck
        }
        if let waiting = candidates.first(where: { $0.status == .waitingUser }) {
            return waiting
        }
        return nil
    }

    /// 格式化拓扑结构标（如 `1→2` / `1→4 嵌套`）。
    static func formatTopologyShapeTag(_ topology: AgentTopologyTree) -> String {
        let childCount = topology.nodes.filter { $0.depth > 0 }.count
        let count = childCount > 0 ? childCount : max(0, topology.nodes.count - 1)
        let maxDepth = max(topology.summary.maxDepth, topology.nodes.map(\.depth).max() ?? 0)
        return maxDepth >= 2 ? "1→\(count) 嵌套" : "1→\(count)"
    }

    static func shouldShowRemediationAction(for node: AgentTopologyNode) -> Bool {
        guard let prompt = node.remediationPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
              !prompt.isEmpty else {
            return false
        }
        if node.status == .stalled || node.status == .slow || node.status == .failed || node.status == .waitingUser {
            return true
        }
        if node.health != .healthy {
            return true
        }
        if node.reconciliation.verdict == .unverifiedClaim || node.reconciliation.verdict == .failingClaim {
            return true
        }
        if !(node.conflictingFiles ?? []).isEmpty || node.attribution.isBottleneck {
            return true
        }
        return false
    }

    static func topologyNodeHasWarning(_ node: AgentTopologyNode) -> Bool {
        if shouldShowRemediationAction(for: node) { return true }
        if node.status == .stalled || node.status == .failed || node.status == .waitingUser { return true }
        if node.reconciliation.verdict == .unverifiedClaim || node.reconciliation.verdict == .failingClaim {
            return true
        }
        if !(node.conflictingFiles ?? []).isEmpty { return true }
        if node.attribution.isBottleneck { return true }
        return false
    }

    static func formatCompactTopologyDuration(_ ms: Double) -> String {
        guard ms.isFinite, ms > 0 else { return "<1s" }
        if ms < 1000 { return "<1s" }
        let totalSeconds = Int((ms / 1000.0).rounded())
        if totalSeconds < 1 { return "<1s" }
        if totalSeconds < 60 { return "\(totalSeconds)s" }
        let minutes = totalSeconds / 60
        let seconds = totalSeconds % 60
        if minutes < 60 {
            return seconds > 0 ? "\(minutes)m \(seconds)s" : "\(minutes)m"
        }
        let hours = minutes / 60
        let remMinutes = minutes % 60
        return remMinutes > 0 ? "\(hours)h \(remMinutes)m" : "\(hours)h"
    }

    static func formatAttributionBadge(
        _ attribution: AgentTopologyNodeAttribution,
        depth: Int,
        isFinished: Bool = false
    ) -> String {
        var parts: [String] = [formatCompactTopologyDuration(attribution.elapsedMs)]
        if !isFinished, depth > 0, attribution.durationShare >= 0.15 {
            let pct = Int((min(1.0, max(0.0, attribution.durationShare)) * 100.0).rounded())
            parts.append("\(pct)%")
        }
        if isFinished, let cost = attribution.estimatedCostUsd, cost.isFinite, cost >= 0.01 {
            parts.append(String(format: cost >= 1.0 ? "$%.1f" : "$%.2f", cost))
        } else if !isFinished, let cost = attribution.estimatedCostUsd, cost.isFinite, cost >= 0.05 {
            parts.append(String(format: "$%.1f", cost))
        } else if let tokens = attribution.totalTokens, tokens >= 1000 {
            if tokens >= 1_000_000_000 {
                parts.append(String(format: "%.1fB", Double(tokens) / 1_000_000_000.0))
            } else if tokens >= 1_000_000 {
                parts.append(String(format: "%.1fM", Double(tokens) / 1_000_000.0))
            } else {
                parts.append("\(Int((Double(tokens) / 1000.0).rounded()))K")
            }
        }
        return parts.joined(separator: " · ")
    }

    private static func workerTitle(_ worker: WaveWorkerSummary) -> String {
        let role = readableWaveText(worker.roleTitle)
        let snippet = readableWaveText(worker.promptSnippet)

        // 当 promptSnippet 比被短截断的 roleTitle 更完整可读时，直接展示完整描述以利用整行宽度。
        if let snippet {
            if let role {
                let roleTrimmed = role.hasSuffix("…") ? String(role.dropLast()) : role
                if snippet.count > role.count + 2 &&
                    (role.hasSuffix("…") || snippet.hasPrefix(roleTrimmed) || role.contains("/Users/")) {
                    return snippet
                }
                return role
            }
            return snippet
        }
        if let role { return role }
        let suffix = String(worker.sessionId.suffix(4))
        return suffix.isEmpty ? "并行子任务" : "子任务 #\(suffix)"
    }

    private static func workerProgress(_ worker: WaveWorkerSummary) -> String? {
        if worker.liveState == .stalled,
           let stalled = readableWaveText(worker.stalledDetail ?? "") {
            return stalled
        }
        if let stage = readableWaveText(worker.stageTitle ?? "") { return stage }
        if let changed = readableWaveText(worker.whatChanged ?? "") { return changed }
        if !worker.touchedFiles.isEmpty { return "改动 \(worker.touchedFiles.count) 个文件" }
        return nil
    }

    var body: some View {
        if let topology = Self.activeTopology(for: wave) {
            topologyBody(topology)
        } else {
            flatSubtasksBody
        }
    }

    @ViewBuilder
    private func topologyBody(_ topology: AgentTopologyTree) -> some View {
        let childNodes = topology.nodes.filter { $0.depth > 0 }
        let displayDots = childNodes.isEmpty ? topology.nodes : childNodes
        let inlineSmall = Self.shouldInlineSmallRunning(topology, waveIsRunning: wave.isRunning)
        let rawAnomaly = (!wave.isRunning || inlineSmall) ? nil : Self.primaryAnomalyNode(in: topology)
        let activeAnomaly: AgentTopologyNode? = {
            guard let rawAnomaly else { return nil }
            let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
                rawAnomaly,
                traceFeedbackLookup: traceFeedbackLookup
            )
            return isFP ? nil : rawAnomaly
        }()
        let lineSpecs = TopologyTreeLineSpec.computeTreeLineSpecs(for: topology.nodes)
        let specById = Dictionary(uniqueKeysWithValues: lineSpecs.map { ($0.nodeId, $0) })
        let hoveredNode = hoveredDotNodeId.flatMap { id in displayDots.first(where: { $0.id == id }) }
        let shapeTag = Self.formatTopologyShapeTag(topology)

        Group {
            if useSchemeAMatteTile {
                VStack(alignment: .leading, spacing: 6) {
                    schemeATopologyHeader(
                        displayDots: displayDots,
                        activeAnomaly: activeAnomaly,
                        shapeTag: shapeTag
                    )
                    if inlineSmall {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(displayDots) { node in
                                schemeAInlineSubagentRow(node: node)
                            }
                        }
                    } else if wave.isRunning, let anomaly = activeAnomaly {
                        pinnedAnomalyRow(anomaly)
                    }
                    if onOpenTopologyDrilldown == nil && isExpanded {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(topology.nodes) { node in
                                WaveTopologyNodeRowView(
                                    node: node,
                                    isWaveRunning: wave.isRunning,
                                    onCopyRemediation: onCopyRemediation,
                                    traceDetailLookup: traceDetailLookup,
                                    traceLoadingLookup: traceLoadingLookup,
                                    traceFeedbackLookup: traceFeedbackLookup,
                                    onFetchTraceDetail: onFetchTraceDetail,
                                    onSubmitTraceFeedback: onSubmitTraceFeedback
                                )
                            }
                        }
                        .clipped()
                    }
                }
                .padding(.top, 9)
                .padding(.bottom, 8)
                .padding(.horizontal, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(PulsePalette.matteTile)
                )
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    topologyTopStrip(
                        topology: topology,
                        displayDots: displayDots,
                        inlineSmall: inlineSmall,
                        activeAnomaly: activeAnomaly,
                        hoveredNode: hoveredNode,
                        shapeTag: shapeTag
                    )

                    if inlineSmall {
                        SilkSpineChildContainer {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(displayDots) { node in
                                    inlineSmallRunningRow(node: node, spec: specById[node.id])
                                }
                            }
                        }
                    } else if wave.isRunning, let anomaly = activeAnomaly {
                        SilkSpineChildContainer {
                            pinnedAnomalyRow(anomaly)
                        }
                    }

                    if onOpenTopologyDrilldown == nil && isExpanded {
                        SilkSpineChildContainer {
                            VStack(alignment: .leading, spacing: 2) {
                                ForEach(topology.nodes) { node in
                                    WaveTopologyNodeRowView(
                                        node: node,
                                        isWaveRunning: wave.isRunning,
                                        onCopyRemediation: onCopyRemediation,
                                        traceDetailLookup: traceDetailLookup,
                                        traceLoadingLookup: traceLoadingLookup,
                                        traceFeedbackLookup: traceFeedbackLookup,
                                        onFetchTraceDetail: onFetchTraceDetail,
                                        onSubmitTraceFeedback: onSubmitTraceFeedback
                                    )
                                }
                            }
                        }
                        .clipped()
                    }
                }
            }
        }
        .onChange(of: drawerVisible) { _, visible in
            if !visible {
                hoveredDotNodeId = nil
            }
        }
        .onDisappear {
            copyAnomalyResetTask?.cancel()
            copyAnomalyResetTask = nil
        }
    }

    private func schemeATopologyHeader(
        displayDots: [AgentTopologyNode],
        activeAnomaly: AgentTopologyNode?,
        shapeTag: String
    ) -> some View {
        let runningCount = displayDots.filter {
            $0.status == .running || $0.status == .slow || $0.status == .waitingUser
        }.count
        let severeCount = displayDots.filter { node in
            let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
                node,
                traceFeedbackLookup: traceFeedbackLookup
            )
            return TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isFP)
        }.count
        let warningCount = displayDots.filter { node in
            let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
                node,
                traceFeedbackLookup: traceFeedbackLookup
            )
            return !TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isFP)
                && TopologyNodeVisuals.isWarning(node, markedFalsePositive: isFP, waveIsRunning: wave.isRunning)
        }.count
        let normalizedShapeTag = shapeTag
            .replacingOccurrences(of: " → ", with: "→")
            .replacingOccurrences(of: "→", with: " → ")

        return Button {
            triggerOpenDrilldown(focusNodeId: activeAnomaly?.id)
        } label: {
            HStack(alignment: .center, spacing: 6) {
                Text("子任务拓扑")
                    .font(NotchTypography.tileLabel)
                    .foregroundStyle(PulsePalette.metaText)
                    .fixedSize()

                Text(normalizedShapeTag)
                    .font(NotchTypography.tileLabel)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText.opacity(0.75))
                    .fixedSize()

                Spacer(minLength: 6)

                if severeCount > 0 {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(PulsePalette.coral)
                            .frame(width: 5.5, height: 5.5)
                        Text(schemeAAlertSummary(count: severeCount, anomaly: activeAnomaly, isSevere: true))
                            .font(NotchTypography.metricMetaStrong)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.coral)
                            .lineLimit(1)
                    }
                    .fixedSize()
                } else if warningCount > 0 {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(PulsePalette.amber)
                            .frame(width: 5.5, height: 5.5)
                        Text(schemeAAlertSummary(count: warningCount, anomaly: activeAnomaly, isSevere: false))
                            .font(NotchTypography.metricMetaStrong)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.amber)
                            .lineLimit(1)
                    }
                    .fixedSize()
                } else if runningCount > 0 {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(PulsePalette.sky)
                            .frame(width: 5.5, height: 5.5)
                        Text("\(runningCount) 运行中")
                            .font(NotchTypography.metricMetaStrong)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.sky)
                            .lineLimit(1)
                    }
                    .fixedSize()
                } else {
                    Text("全部完成")
                        .font(NotchTypography.metricMeta)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(1)
                        .fixedSize()
                }

                Image(systemName: "chevron.right")
                    .font(.system(size: 9.5, weight: .medium))
                    .foregroundStyle(isTopRowHovered ? PulsePalette.primaryText : PulsePalette.secondaryText.opacity(0.65))
                    .rotationEffect(.degrees((onOpenTopologyDrilldown == nil && isExpanded) ? 90 : 0))
                    .frame(width: 12, height: 12, alignment: .center)
                    .fixedSize()
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(isTopRowHovered ? Color.white.opacity(0.04) : Color.clear)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .padding(.horizontal, -6)
            .padding(.vertical, -2)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isTopRowHovered = hovering
            }
        }
        .help("在卡片内查看因果拓扑详情")
    }

    private func schemeAAlertSummary(count: Int, anomaly: AgentTopologyNode?, isSevere: Bool) -> String {
        if count == 1, let anomaly {
            if !(anomaly.conflictingFiles ?? []).isEmpty { return "1 冲突" }
            if anomaly.reconciliation.verdict == .failingClaim { return "1 校验失败" }
            if anomaly.status == .stalled || anomaly.status == .failed { return "1 卡住" }
            if anomaly.reconciliation.verdict == .unverifiedClaim { return "1 未验真" }
            if anomaly.attribution.isBottleneck || anomaly.status == .slow { return "有拖慢" }
            if anomaly.status == .waitingUser { return "待确认" }
        }
        return isSevere ? "\(count) 异常" : "\(count) 需留意"
    }

    private func schemeAInlineSubagentRow(node: AgentTopologyNode) -> some View {
        let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
            node,
            traceFeedbackLookup: traceFeedbackLookup
        )
        let isSevere = TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isFP)
        let isWarning = !isSevere && TopologyNodeVisuals.isWarning(
            node,
            markedFalsePositive: isFP,
            waveIsRunning: wave.isRunning
        )
        let isRunning = node.status == .running || node.status == .slow || node.status == .waitingUser
        let dotColor: Color = {
            if isSevere { return PulsePalette.coral }
            if isWarning { return PulsePalette.amber }
            if isRunning { return PulsePalette.sky }
            return PulsePalette.emerald
        }()
        let railTint: Color = {
            if isSevere { return PulsePalette.coral }
            if isWarning { return PulsePalette.amber }
            if isRunning { return PulsePalette.sky }
            return Color.white.opacity(0.34)
        }()
        let rawShare = min(1.0, max(0.0, node.attribution.durationShare))
        let clampedShare = (isRunning && rawShare <= 0) ? 0.28 : rawShare

        return SchemeASubagentTrackRow(
            label: readableWaveText(node.label) ?? node.label,
            reason: TopologyNodeVisuals.primaryReasonText(for: node),
            dotColor: dotColor,
            railTint: railTint,
            durationShare: clampedShare,
            durationText: clockDurationText(node.attribution.elapsedMs / 1000.0)
        ) {
            triggerOpenDrilldown(focusNodeId: node.id)
        }
    }

    private func topologyTopStrip(
        topology: AgentTopologyTree,
        displayDots: [AgentTopologyNode],
        inlineSmall: Bool,
        activeAnomaly: AgentTopologyNode?,
        hoveredNode: AgentTopologyNode?,
        shapeTag: String
    ) -> some View {
        let runningCount = displayDots.filter {
            $0.status == .running || $0.status == .slow || $0.status == .waitingUser
        }.count
        let hasNodeProblem = displayDots.contains { node in
            let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
                node,
                traceFeedbackLookup: traceFeedbackLookup
            )
            return TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isFP)
                || TopologyNodeVisuals.isWarning(node, markedFalsePositive: isFP, waveIsRunning: wave.isRunning)
        }
        let isHealthySettled = !wave.isRunning
            && activeAnomaly == nil
            && runningCount == 0
            && !hasNodeProblem

        return ZStack {
            Button {
                triggerOpenDrilldown(focusNodeId: activeAnomaly?.id)
            } label: {
                Color.clear
                    .frame(maxWidth: .infinity, minHeight: 26)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { hovering in
                withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                    isTopRowHovered = hovering
                }
            }
            .help("在卡片内查看因果拓扑详情")

            HStack(alignment: .center, spacing: 6) {
                Text("子任务拓扑")
                    .font(isHealthySettled ? NotchTypography.rowPrimary : NotchTypography.sectionHeader)
                    .foregroundStyle(isHealthySettled ? Color.white.opacity(0.76) : PulsePalette.primaryText)
                    .fixedSize()

                Text(shapeTag)
                    .font(NotchTypography.microBadgeMono)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                    .fixedSize()

                if Self.shouldUseBucketSummary(for: displayDots.count) {
                    bucketSummaryStrip(nodes: displayDots, activeAnomaly: activeAnomaly)
                } else {
                    miniDotStrip(nodes: displayDots)
                }

                Group {
                    if let hovered = hoveredNode {
                        let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
                            hovered,
                            traceFeedbackLookup: traceFeedbackLookup
                        )
                        let isFinishedNode = TopologyNodeVisuals.isNodeFinished(hovered, waveIsRunning: wave.isRunning)
                        let statusText = TopologyNodeVisuals.shortStatusLabel(for: hovered, markedFalsePositive: isFP, waveIsRunning: wave.isRunning)
                        let statusColor = TopologyNodeVisuals.accentColor(for: hovered, markedFalsePositive: isFP, waveIsRunning: wave.isRunning)
                        let elapsed = Self.formatCompactTopologyDuration(hovered.attribution.elapsedMs)
                        let pct = Int((min(1.0, max(0.0, hovered.attribution.durationShare)) * 100.0).rounded())
                        HStack(spacing: 4) {
                            Text(statusText)
                                .font(NotchTypography.microBadgeBold)
                                .foregroundStyle(statusColor)
                                .fixedSize()
                            Text(readableWaveText(hovered.label) ?? hovered.label)
                                .font(NotchTypography.rowSecondaryStrong)
                                .foregroundStyle(PulsePalette.primaryText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Text(isFinishedNode ? "· \(elapsed)" : "· \(elapsed) (\(pct)%)")
                                .font(NotchTypography.microBadgeMono)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.secondaryText)
                                .fixedSize()
                        }
                    } else if let anomaly = activeAnomaly {
                        topologySummaryAnomalyPill(for: anomaly)
                    } else if wave.isRunning {
                        let doneCount = displayDots.filter { $0.status == .done }.count
                        let liveLabel: String = {
                            if runningCount > 0 && doneCount > 0 {
                                return "\(runningCount) 运行 · \(doneCount) 完成"
                            }
                            if runningCount > 0 {
                                return "\(runningCount) 运行中"
                            }
                            return "子任务已完成"
                        }()
                        Text(liveLabel)
                            .font(NotchTypography.rowSecondary)
                            .monospacedDigit()
                            .foregroundStyle(runningCount > 0 ? PulsePalette.sky : PulsePalette.metaText)
                            .lineLimit(1)
                    } else {
                        let settledSummary = Self.summarizeNodeBuckets(
                            for: displayDots,
                            traceFeedbackLookup: traceFeedbackLookup,
                            waveIsRunning: false
                        )
                        if settledSummary.anomalyCount > 0 {
                            if !Self.shouldUseBucketSummary(for: displayDots.count) {
                                Text("\(settledSummary.anomalyCount) 项异常")
                                    .font(NotchTypography.rowSecondary)
                                    .foregroundStyle(PulsePalette.coral)
                                    .lineLimit(1)
                            }
                        } else {
                            Text("全部已完成")
                                .font(NotchTypography.rowSecondary)
                                .foregroundStyle(PulsePalette.metaText)
                                .lineLimit(1)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .allowsHitTesting(false)

                Image(systemName: "chevron.right")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(isTopRowHovered ? PulsePalette.primaryText : PulsePalette.secondaryText)
                    .rotationEffect(.degrees((onOpenTopologyDrilldown == nil && isExpanded) ? 90 : 0))
                    .frame(width: 14, height: 14, alignment: .center)
                    .fixedSize()
                    .allowsHitTesting(false)
            }
        }
        .padding(.vertical, 6)
        .padding(.horizontal, 8)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(isTopRowHovered ? PulsePalette.silkSubFillHover : Color.clear)
        )
        .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .padding(.horizontal, -8)
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isTopRowHovered)
    }

    private func bucketSummaryStrip(
        nodes: [AgentTopologyNode],
        activeAnomaly: AgentTopologyNode?
    ) -> some View {
        let summary = Self.summarizeNodeBuckets(
            for: nodes,
            traceFeedbackLookup: traceFeedbackLookup,
            waveIsRunning: wave.isRunning
        )
        let hasSevereAnomaly = nodes.contains { node in
            let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
                node,
                traceFeedbackLookup: traceFeedbackLookup
            )
            return TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isFP)
        }
        let anomalyTint = hasSevereAnomaly ? PulsePalette.coral : PulsePalette.amber
        let runningFocusId = nodes.first(where: {
            $0.status == .running || $0.status == .waitingUser || $0.status == .slow
        })?.id ?? activeAnomaly?.id

        return HStack(spacing: 4) {
            if summary.anomalyCount > 0 {
                bucketSummaryCapsule(
                    count: summary.anomalyCount,
                    label: "异常",
                    tint: anomalyTint,
                    focusNodeId: activeAnomaly?.id
                )
            }
            if summary.runningCount > 0 {
                bucketSummaryCapsule(
                    count: summary.runningCount,
                    label: "运行",
                    tint: PulsePalette.sky,
                    focusNodeId: runningFocusId
                )
            }
            if summary.doneCount > 0 {
                let doneTint = (!wave.isRunning && summary.anomalyCount == 0 && summary.runningCount == 0)
                    ? PulsePalette.metaText
                    : PulsePalette.mutedSage.opacity(0.75)
                bucketSummaryCapsule(
                    count: summary.doneCount,
                    label: "完成",
                    tint: doneTint,
                    focusNodeId: activeAnomaly?.id
                )
            }
        }
        .fixedSize()
    }

    private func bucketSummaryCapsule(
        count: Int,
        label: String,
        tint: Color,
        focusNodeId: String?
    ) -> some View {
        Button {
            triggerOpenDrilldown(focusNodeId: focusNodeId)
        } label: {
            HStack(spacing: 3) {
                Circle()
                    .fill(tint)
                    .frame(width: 5, height: 5)
                Text("\(count) \(label)")
                    .font(NotchTypography.microBadgeMono)
                    .monospacedDigit()
                    .foregroundStyle(tint)
            }
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(
                Capsule(style: .continuous)
                    .fill(tint.opacity(0.13))
            )
            .contentShape(Capsule(style: .continuous))
            .fixedSize()
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    private func miniDotStrip(nodes: [AgentTopologyNode]) -> some View {
        let visibleNodes = Array(nodes.prefix(10))
        let overflowCount = max(0, nodes.count - visibleNodes.count)
        let shouldAnimatePulse = drawerVisible && !reduceMotion

        return miniDotStripContent(
            visibleNodes: visibleNodes,
            overflowCount: overflowCount,
            animated: shouldAnimatePulse
        )
        .fixedSize()
    }

    private func miniDotStripContent(
        visibleNodes: [AgentTopologyNode],
        overflowCount: Int,
        animated: Bool
    ) -> some View {
        HStack(spacing: 3) {
            ForEach(Array(visibleNodes.enumerated()), id: \.element.id) { index, node in
                let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
                    node,
                    traceFeedbackLookup: traceFeedbackLookup
                )
                let isSettledHealthyDot = (!wave.isRunning || node.status == .done)
                    && !TopologyNodeVisuals.isSevereAlert(node, markedFalsePositive: isFP)
                    && !TopologyNodeVisuals.isWarning(node, markedFalsePositive: isFP, waveIsRunning: wave.isRunning)
                let dotColor = isSettledHealthyDot
                    ? PulsePalette.mutedSage.opacity(0.65)
                    : TopologyNodeVisuals.accentColor(for: node, markedFalsePositive: isFP, waveIsRunning: wave.isRunning)
                let motion = TopologyNodeVisuals.motionMode(for: node, markedFalsePositive: isFP, waveIsRunning: wave.isRunning)
                let statusText = TopologyNodeVisuals.shortStatusLabel(for: node, markedFalsePositive: isFP, waveIsRunning: wave.isRunning)
                let isDotHovered = hoveredDotNodeId == node.id

                Button {
                    triggerOpenDrilldown(focusNodeId: node.id)
                } label: {
                    ZStack {
                        if isDotHovered {
                            Circle()
                                .fill(dotColor.opacity(0.16))
                                .frame(width: 14, height: 14)
                        }
                        TopologyPulseIndicator(
                            color: dotColor,
                            coreDiameter: motion == .urgentAlertPulse ? 6.0 : 5.5,
                            maxRingDiameter: 12.5,
                            motionMode: motion,
                            animated: animated,
                            phaseOffset: Double(index) * 0.27,
                            hollow: node.status == .aborted
                        )
                        .scaleEffect(isDotHovered && !reduceMotion ? 1.14 : 1.0)
                    }
                    .frame(width: 14, height: 16)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .onHover { hovering in
                    withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                        if hovering {
                            hoveredDotNodeId = node.id
                        } else if hoveredDotNodeId == node.id {
                            hoveredDotNodeId = nil
                        }
                    }
                }
                .help("\(statusText) · \(readableWaveText(node.label) ?? node.label) · \(Self.formatCompactTopologyDuration(node.attribution.elapsedMs))")
            }

            if overflowCount > 0 {
                Text("+\(overflowCount)")
                    .font(NotchTypography.microBadgeMono)
                    .foregroundStyle(PulsePalette.metaText)
                    .padding(.leading, 2)
            }
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 2)
        .background {
            if visibleNodes.count > 1 {
                Rectangle()
                    .fill(Color.white.opacity(0.10))
                    .frame(height: 1)
                    .padding(.horizontal, 10)
            }
        }
    }

    @ViewBuilder
    private func topologySummaryAnomalyPill(for node: AgentTopologyNode) -> some View {
        if !(node.conflictingFiles ?? []).isEmpty {
            topologyHeaderPill("1 冲突", tint: PulsePalette.coral)
        } else if node.reconciliation.verdict == .failingClaim {
            topologyHeaderPill("1 校验失败", tint: PulsePalette.coral)
        } else if node.status == .stalled || node.status == .failed {
            topologyHeaderPill("1 卡住", tint: PulsePalette.coral)
        } else if node.reconciliation.verdict == .unverifiedClaim {
            topologyHeaderPill("1 未验真", tint: PulsePalette.amber)
        } else if node.attribution.isBottleneck || node.status == .slow {
            topologyHeaderPill("有拖慢", tint: PulsePalette.amber)
        } else {
            topologyHeaderPill("待确认", tint: PulsePalette.amber)
        }
    }

    private func inlineSmallRunningRow(node: AgentTopologyNode, spec: TopologyTreeLineSpec?) -> some View {
        let isFP = TopologyNodeVisuals.isMarkedFalsePositive(
            node,
            traceFeedbackLookup: traceFeedbackLookup
        )
        let barColor = node.attribution.isCriticalPath
            ? TopologyNodeVisuals.criticalBranchColor(for: node, markedFalsePositive: isFP)
            : Color.white.opacity(0.35)
        let shareClamped = min(1.0, max(0.0, node.attribution.durationShare))
        let reason = TopologyNodeVisuals.primaryReasonText(for: node)

        return Button {
            triggerOpenDrilldown(focusNodeId: node.id)
        } label: {
            HStack(alignment: .center, spacing: 5) {
                if let spec, spec.depth > 0 {
                    TopologyTreeBranchGuide(
                        spec: spec,
                        criticalColor: TopologyNodeVisuals.criticalBranchColor(for: node, markedFalsePositive: isFP),
                        elbowY: 14
                    )
                    .frame(height: 28)
                }

                TopologyNodeVisuals.statusGlyph(for: node, markedFalsePositive: isFP)

                VStack(alignment: .leading, spacing: 1.5) {
                    Text(readableWaveText(node.label) ?? node.label)
                        .font(NotchTypography.rowPrimary)
                        .foregroundStyle(PulsePalette.bodyText)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if let reason {
                        Text(reason)
                            .font(NotchTypography.rowSecondaryRegular)
                            .foregroundStyle(PulsePalette.metaText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .help(reason)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Spacer(minLength: 4)

                HStack(spacing: 6) {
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

                    Text(Self.formatCompactTopologyDuration(node.attribution.elapsedMs))
                        .font(NotchTypography.microBadgeMono)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.secondaryText)
                        .frame(minWidth: 34, alignment: .trailing)
                }
                .fixedSize()
            }
            .padding(.vertical, reason == nil ? 0 : 2)
            .frame(minHeight: 26)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    private func pinnedAnomalyRow(_ node: AgentTopologyNode) -> some View {
        let accent = TopologyNodeVisuals.accentColor(for: node)
        let reason = TopologyNodeVisuals.primaryReasonText(for: node)
        let showCopy = Self.shouldShowRemediationAction(for: node)
        let prompt = node.remediationPrompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        return HStack(alignment: .center, spacing: 8) {
            Button {
                triggerOpenDrilldown(focusNodeId: node.id)
            } label: {
                HStack(alignment: .center, spacing: 8) {
                    RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                        .fill(accent)
                        .frame(width: 3, height: 24)

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 5) {
                            Text(readableWaveText(node.label) ?? node.label)
                                .font(NotchTypography.rowPrimaryStrong)
                                .foregroundStyle(PulsePalette.primaryText)
                                .lineLimit(1)
                                .truncationMode(.tail)

                            TopologyNodeVisuals.statusPills(for: node)
                        }

                        if let reason {
                            Text(reason)
                                .font(NotchTypography.rowSecondaryRegular)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            if showCopy, !prompt.isEmpty {
                Button {
                    triggerCopyAnomalyPrompt(prompt)
                } label: {
                    HStack(spacing: 3) {
                        if copiedAnomalyPrompt {
                            Image(systemName: "checkmark")
                                .font(.system(size: 9, weight: .semibold))
                        }
                        Text(copiedAnomalyPrompt ? "已复制" : "复制纠偏")
                            .font(NotchTypography.microBadgeMedium)
                    }
                    .foregroundStyle(copiedAnomalyPrompt ? PulsePalette.emerald : PulsePalette.amber)
                    .padding(.horizontal, 8)
                    .frame(height: 22)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill((copiedAnomalyPrompt ? PulsePalette.emerald : PulsePalette.amber).opacity(0.18))
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .fixedSize()
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .help("复制纠偏指令，贴给主控精准处理")
            }
        }
        .padding(.vertical, 3)
    }

    private func triggerOpenDrilldown(focusNodeId: String?) {
        if let onOpenTopologyDrilldown {
            onOpenTopologyDrilldown(focusNodeId)
        } else {
            withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                overrideExpanded = !isExpanded
            }
        }
    }

    private func triggerCopyAnomalyPrompt(_ prompt: String) {
        if let onCopyRemediation {
            onCopyRemediation(prompt)
        } else {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(prompt, forType: .string)
        }
        copiedAnomalyPrompt = true
        copyAnomalyResetTask?.cancel()
        copyAnomalyResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            guard !Task.isCancelled else { return }
            copiedAnomalyPrompt = false
        }
    }

    private func topologyHeaderPill(_ text: String, tint: Color) -> some View {
        Text(text)
            .font(NotchTypography.microBadgeBold)
            .foregroundStyle(tint)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(
                Capsule(style: .continuous)
                    .fill(tint.opacity(0.14))
            )
            .fixedSize()
    }

    @ViewBuilder
    private var flatSubtasksBody: some View {
        let rows = subtaskRows
        if !rows.isEmpty {
            let counts = Self.summarizeRows(rows)
            let doneCount = counts.done
            let isHealthySettled = !wave.isRunning
                && counts.hardStalled == 0
                && counts.softSlow == 0
                && counts.running == 0

            if useSchemeAMatteTile {
                VStack(alignment: .leading, spacing: 8) {
                    Button {
                        withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                            overrideExpanded = !isExpanded
                        }
                    } label: {
                        HStack(alignment: .center, spacing: 6) {
                            Text("子任务")
                                .font(NotchTypography.tileLabel)
                                .foregroundStyle(PulsePalette.metaText)
                                .fixedSize()

                            Spacer(minLength: 6)

                            if counts.hardStalled > 0 {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(PulsePalette.coral)
                                        .frame(width: 5.5, height: 5.5)
                                    Text("\(counts.hardStalled) 疑似卡住")
                                        .font(NotchTypography.metricMetaStrong)
                                        .monospacedDigit()
                                        .foregroundStyle(PulsePalette.coral)
                                        .lineLimit(1)
                                }
                                .fixedSize()
                            } else if counts.softSlow > 0 {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(PulsePalette.amber)
                                        .frame(width: 5.5, height: 5.5)
                                    Text("\(counts.softSlow) 耗时偏长")
                                        .font(NotchTypography.metricMetaStrong)
                                        .monospacedDigit()
                                        .foregroundStyle(PulsePalette.amber)
                                        .lineLimit(1)
                                }
                                .fixedSize()
                            } else if counts.running > 0 {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(PulsePalette.sky)
                                        .frame(width: 5.5, height: 5.5)
                                    Text("\(counts.running) 运行中")
                                        .font(NotchTypography.metricMetaStrong)
                                        .monospacedDigit()
                                        .foregroundStyle(PulsePalette.sky)
                                        .lineLimit(1)
                                }
                                .fixedSize()
                            } else {
                                Text("全部完成 · \(doneCount)")
                                    .font(NotchTypography.metricMeta)
                                    .monospacedDigit()
                                    .foregroundStyle(PulsePalette.secondaryText)
                                    .lineLimit(1)
                                    .fixedSize()
                            }

                            Image(systemName: "chevron.right")
                                .font(.system(size: 9.5, weight: .medium))
                                .foregroundStyle(isTopRowHovered ? PulsePalette.primaryText : PulsePalette.secondaryText.opacity(0.65))
                                .rotationEffect(.degrees(isExpanded ? 90 : 0))
                                .frame(width: 12, height: 12, alignment: .center)
                                .fixedSize()
                        }
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(isTopRowHovered ? Color.white.opacity(0.04) : Color.clear)
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .padding(.horizontal, -6)
                        .padding(.vertical, -2)
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .onHover { hovering in
                        withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                            isTopRowHovered = hovering
                        }
                    }
                    .help(isExpanded ? "收起子任务列表" : "展开子任务列表")

                    if isExpanded || counts.running > 0 || counts.hardStalled > 0 || counts.softSlow > 0 {
                        VStack(spacing: 3) {
                            ForEach(rows) { row in
                                WaveSubtaskRowView(row: row)
                            }
                        }
                    }
                }
                .padding(.top, 11)
                .padding(.bottom, 10)
                .padding(.horizontal, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(PulsePalette.matteTile)
                )
            } else {
                SilkSectionRow(
                    isExpanded: isExpanded,
                    helpText: isExpanded ? "收起子任务列表" : "展开子任务列表",
                    onToggle: {
                        withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                            overrideExpanded = !isExpanded
                        }
                    }
                ) {
                    HStack(spacing: 5) {
                        Text("子任务")
                            .font(isHealthySettled ? NotchTypography.rowPrimary : NotchTypography.sectionHeader)
                            .foregroundStyle(isHealthySettled ? Color.white.opacity(0.76) : Color.white.opacity(0.84))
                            .fixedSize()

                        if counts.hardStalled > 0 {
                            Text("· \(counts.hardStalled) 疑似卡住 · \(doneCount)/\(rows.count) 完成")
                                .font(NotchTypography.rowSecondaryStrong)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.coral)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        } else if counts.softSlow > 0 {
                            Text("· \(counts.softSlow) 耗时偏长")
                                .font(NotchTypography.rowSecondaryStrong)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.amber)
                                .fixedSize()

                            if counts.running > 0 {
                                Text("· \(counts.running) 运行中")
                                    .font(NotchTypography.rowSecondaryStrong)
                                    .monospacedDigit()
                                    .foregroundStyle(PulsePalette.sky)
                                    .fixedSize()
                            }

                            if doneCount > 0 {
                                Text("· \(doneCount)/\(rows.count) 完成")
                                    .font(NotchTypography.rowSecondary)
                                    .monospacedDigit()
                                    .foregroundStyle(PulsePalette.secondaryText)
                                    .fixedSize()
                            }
                        } else if counts.running > 0 {
                            Text("· \(counts.running) 运行中")
                                .font(NotchTypography.rowSecondaryStrong)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.sky)
                                .fixedSize()

                            if doneCount > 0 {
                                Text("· \(doneCount)/\(rows.count) 完成")
                                    .font(NotchTypography.rowSecondary)
                                    .monospacedDigit()
                                    .foregroundStyle(PulsePalette.secondaryText)
                                    .fixedSize()
                            }
                        } else {
                            Text("· \(doneCount) 已完成")
                                .font(NotchTypography.rowSecondary)
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.metaText)
                                .fixedSize()
                        }
                    }
                } content: {
                    VStack(spacing: 3) {
                        ForEach(rows) { row in
                            WaveSubtaskRowView(row: row)
                        }
                    }
                }
            }
        }
    }
}

private struct SchemeASubagentTrackRow: View {
    let label: String
    let reason: String?
    let dotColor: Color
    let railTint: Color
    let durationShare: Double
    let durationText: String
    let onTap: () -> Void
    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let clampedShare = min(1.0, max(0.0, durationShare))

        Button(action: onTap) {
            HStack(alignment: .center, spacing: 6) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 5.5, height: 5.5)

                Text(label)
                    .font(NotchTypography.subagentCode)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)

                if let reason, !reason.isEmpty {
                    Text(reason)
                        .font(NotchTypography.subagentDetail)
                        .foregroundStyle(PulsePalette.metaText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Spacer(minLength: 8)

                HStack(spacing: 8) {
                    ZStack(alignment: .leading) {
                        Capsule(style: .continuous)
                            .fill(Color.white.opacity(0.10))
                        Capsule(style: .continuous)
                            .fill(railTint)
                            .frame(width: max(4, 68 * clampedShare))
                    }
                    .frame(width: 68, height: 3)

                    Text(durationText)
                        .font(.system(size: 12, weight: .regular))
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.secondaryText)
                        .frame(minWidth: 34, alignment: .trailing)
                }
                .fixedSize()
            }
            .frame(height: 22)
            .padding(.horizontal, 6)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(isHovered ? Color.white.opacity(0.05) : Color.clear)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .padding(.horizontal, -6)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
    }
}

private struct WaveTopologyNodeRowView: View {
    let node: AgentTopologyNode
    var isWaveRunning: Bool = true
    var onCopyRemediation: ((String) -> Void)?
    var traceDetailLookup: ((String) -> ImmuneTraceDetailDTO?)?
    var traceLoadingLookup: ((String) -> Bool)?
    var traceFeedbackLookup: ((String) -> String?)?
    var onFetchTraceDetail: ((String) -> Void)?
    var onSubmitTraceFeedback: ((String, String) -> Void)?

    @State private var isHovered = false
    @State private var copiedRemediation = false
    @State private var copyResetTask: Task<Void, Never>?
    @State private var isEvidenceExpanded = false
    @State private var localFalsePositiveSubmitted = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilDrawerVisible) private var drawerVisible

    private var isFinishedNode: Bool {
        node.status == .done || !isWaveRunning
    }

    private var trimmedTraceId: String? {
        guard let raw = node.reconciliation.traceId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    private var trimmedRemediationPrompt: String? {
        guard !isFinishedNode,
              WaveSubtasksSection.shouldShowRemediationAction(for: node),
              let raw = node.remediationPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    private var hasProblem: Bool {
        !isFinishedNode && WaveSubtasksSection.topologyNodeHasWarning(node)
    }

    private var secondaryReasonText: String? {
        let candidates = [
            node.stalledDetail,
            node.attribution.bottleneckReason,
            node.reconciliation.summary,
        ]
        for candidate in candidates {
            if let text = readableWaveText(candidate ?? ""), !text.isEmpty {
                return text
            }
        }
        return nil
    }

    private var showSecondaryLine: Bool {
        hasProblem || isEvidenceExpanded || trimmedTraceId != nil
    }

    var body: some View {
        let clampedDepth = min(max(0, node.depth), 3)
        let indentWidth = CGFloat(clampedDepth) * 14
        let hasConflicts = !(node.conflictingFiles ?? []).isEmpty

        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .center, spacing: 6) {
                if clampedDepth > 0 {
                    treeBranchGuide(depth: clampedDepth)
                        .frame(width: indentWidth, height: 14)
                }

                statusGlyph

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
                    .font(node.depth == 0 ? NotchTypography.rowPrimaryStrong : NotchTypography.rowPrimary)
                    .foregroundStyle(node.depth == 0 ? PulsePalette.primaryText : PulsePalette.bodyText)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 4) {
                    if !isFinishedNode && node.attribution.isBottleneck {
                        microPill("拖慢整体", tint: PulsePalette.amber)
                    }
                    if hasConflicts {
                        microPill("撞车", tint: PulsePalette.coral)
                    }
                    if node.reconciliation.verdict == .unverifiedClaim {
                        microPill("未验真", tint: PulsePalette.amber)
                    } else if node.reconciliation.verdict == .failingClaim {
                        microPill("校验失败", tint: PulsePalette.coral)
                    } else if node.reconciliation.verifiedByOrchestrator == true {
                        microPill("主控已验", tint: PulsePalette.emerald, subtle: true)
                    }

                    Text(WaveSubtasksSection.formatAttributionBadge(node.attribution, depth: node.depth, isFinished: isFinishedNode))
                        .font(NotchTypography.microBadgeMono)
                        .monospacedDigit()
                        .foregroundStyle(node.attribution.isCriticalPath ? PulsePalette.secondaryText : PulsePalette.metaText)
                        .fixedSize()
                }
                .fixedSize(horizontal: true, vertical: false)
            }

            if showSecondaryLine {
                HStack(alignment: .center, spacing: 6) {
                    if let reason = secondaryReasonText {
                        Text(reason)
                            .font(NotchTypography.rowSecondaryRegular)
                            .foregroundStyle(node.status == .stalled || node.reconciliation.verdict == .failingClaim ? PulsePalette.coral.opacity(0.92) : PulsePalette.secondaryText)
                            .lineLimit(isEvidenceExpanded ? nil : 2)
                            .truncationMode(.tail)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .help(reason)
                    } else {
                        Spacer(minLength: 0)
                    }

                    HStack(spacing: 5) {
                        if let prompt = trimmedRemediationPrompt {
                            Button {
                                triggerCopyRemediation(prompt)
                            } label: {
                                HStack(spacing: 3) {
                                    if copiedRemediation {
                                        Image(systemName: "checkmark")
                                            .font(.system(size: 9, weight: .semibold))
                                    }
                                    Text(copiedRemediation ? "已复制" : "复制纠偏")
                                        .font(NotchTypography.microBadgeMedium)
                                }
                                .foregroundStyle(copiedRemediation ? PulsePalette.emerald : PulsePalette.amber)
                                .padding(.horizontal, 6)
                                .frame(height: 22)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill((copiedRemediation ? PulsePalette.emerald : PulsePalette.amber).opacity(0.14))
                                )
                                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                .fixedSize()
                            }
                            .buttonStyle(.plain)
                            .focusable(false)
                            .focusEffectDisabled()
                            .help("复制纠偏指令，贴给主控精准处理")
                        }

                        if let traceId = trimmedTraceId {
                            Button {
                                let nextExpanded = !isEvidenceExpanded
                                withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                    isEvidenceExpanded = nextExpanded
                                }
                                if nextExpanded, traceDetailLookup?(traceId) == nil {
                                    onFetchTraceDetail?(traceId)
                                }
                            } label: {
                                HStack(spacing: 3) {
                                    Image(systemName: isEvidenceExpanded ? "chevron.up" : "doc.text.magnifyingglass")
                                        .font(.system(size: 9, weight: .medium))
                                    Text("依据")
                                        .font(NotchTypography.microBadgeMedium)
                                }
                                .foregroundStyle(isEvidenceExpanded ? PulsePalette.bodyText : PulsePalette.metaText)
                                .padding(.horizontal, 6)
                                .frame(height: 22)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill(Color.white.opacity(isEvidenceExpanded ? 0.08 : 0.04))
                                )
                                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                .fixedSize()
                            }
                            .buttonStyle(.plain)
                            .focusable(false)
                            .focusEffectDisabled()
                            .help("查看判定依据，支持标为误报")
                        }
                    }
                    .fixedSize(horizontal: true, vertical: false)
                }
                .padding(.leading, indentWidth + (clampedDepth > 0 ? 18 : 12))
            }

            if isEvidenceExpanded, let traceId = trimmedTraceId {
                traceEvidenceDrawer(traceId: traceId)
                    .padding(.leading, indentWidth + (clampedDepth > 0 ? 18 : 12))
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color.white.opacity(isHovered ? 0.05 : 0.0))
        )
        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        .padding(.leading, -6)
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
        .onChange(of: drawerVisible) { _, visible in
            if !visible {
                isEvidenceExpanded = false
            }
        }
        .onDisappear {
            copyResetTask?.cancel()
            copyResetTask = nil
        }
    }

    @ViewBuilder
    private var statusGlyph: some View {
        switch node.status {
        case .stalled:
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 9, weight: .bold))
                .foregroundStyle(PulsePalette.coral)
                .frame(width: 10, alignment: .center)
        case .slow:
            Image(systemName: "hourglass")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(PulsePalette.amber)
                .frame(width: 10, alignment: .center)
        case .waitingUser:
            Image(systemName: "person.crop.circle.badge.questionmark")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(PulsePalette.amber)
                .frame(width: 10, alignment: .center)
        case .running:
            StatusDot(color: PulsePalette.sky, size: 5, glowing: false)
                .frame(width: 10, alignment: .center)
        case .failed:
            Image(systemName: "xmark.circle.fill")
                .font(.system(size: 9, weight: .bold))
                .foregroundStyle(PulsePalette.coral)
                .frame(width: 10, alignment: .center)
        case .aborted:
            Image(systemName: "stop.circle")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(PulsePalette.metaText)
                .frame(width: 10, alignment: .center)
        case .done:
            Image(systemName: "checkmark")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(node.attribution.isCriticalPath ? PulsePalette.emerald.opacity(0.85) : PulsePalette.metaText)
                .frame(width: 10, alignment: .center)
        }
    }

    private func treeBranchGuide(depth: Int) -> some View {
        let guideX = CGFloat(depth - 1) * 14 + 5
        return ZStack(alignment: .topLeading) {
            Rectangle()
                .fill(Color.white.opacity(0.16))
                .frame(width: 1, height: 8)
                .offset(x: guideX, y: 0)
            Rectangle()
                .fill(Color.white.opacity(0.16))
                .frame(width: 7, height: 1)
                .offset(x: guideX, y: 7)
        }
        .allowsHitTesting(false)
    }

    private func microPill(_ text: String, tint: Color, subtle: Bool = false) -> some View {
        Text(text)
            .font(subtle ? NotchTypography.microBadgeMedium : NotchTypography.microBadgeBold)
            .foregroundStyle(subtle ? PulsePalette.secondaryText : tint)
            .padding(.horizontal, 4)
            .padding(.vertical, 1)
            .background(
                Capsule(style: .continuous)
                    .fill(subtle ? Color.white.opacity(0.05) : tint.opacity(0.15))
            )
            .fixedSize()
    }

    @ViewBuilder
    private func traceEvidenceDrawer(traceId: String) -> some View {
        let detail = traceDetailLookup?(traceId)
        let isLoading = traceLoadingLookup?(traceId) ?? false
        let currentFeedback = traceFeedbackLookup?(traceId)
            ?? detail?.userFeedback
            ?? (localFalsePositiveSubmitted ? "false_positive" : "none")
        let isMarkedFalsePositive = currentFeedback == "false_positive" || localFalsePositiveSubmitted

        VStack(alignment: .leading, spacing: 4) {
            Rectangle()
                .fill(PulsePalette.hairline)
                .frame(height: 0.5)

            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    if let detail {
                        let ruleIdText = detail.ruleId.trimmingCharacters(in: .whitespacesAndNewlines)
                        let summaryText = detail.evidence.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !ruleIdText.isEmpty || !summaryText.isEmpty {
                            HStack(alignment: .firstTextBaseline, spacing: 4) {
                                if !ruleIdText.isEmpty {
                                    Text(ruleIdText)
                                        .font(NotchTypography.microBadgeMono)
                                        .foregroundStyle(PulsePalette.secondaryText)
                                        .fixedSize()
                                }
                                if !summaryText.isEmpty {
                                    Text(summaryText)
                                        .font(NotchTypography.rowSecondaryRegular)
                                        .lineSpacing(2)
                                        .foregroundStyle(PulsePalette.secondaryText)
                                        .lineLimit(nil)
                                        .fixedSize(horizontal: false, vertical: true)
                                        .help(summaryText)
                                }
                            }
                        }

                        let metricsLine = Self.formatTraceEvidenceMeta(detail.evidence)
                        if !metricsLine.isEmpty {
                            Text(metricsLine)
                                .font(NotchTypography.microBadgeMono)
                                .monospacedDigit()
                                .lineSpacing(2)
                                .foregroundStyle(PulsePalette.metaText)
                                .lineLimit(nil)
                                .fixedSize(horizontal: false, vertical: true)
                                .help(metricsLine)
                        }
                    } else if isLoading {
                        Text("正在读取判定依据…")
                            .font(NotchTypography.rowSecondaryRegular)
                            .foregroundStyle(PulsePalette.metaText)
                    } else {
                        let fallbackSummary = node.reconciliation.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                        let fallbackText = fallbackSummary.isEmpty ? "暂无更多证据详情" : fallbackSummary
                        Text(fallbackText)
                            .font(NotchTypography.rowSecondaryRegular)
                            .lineSpacing(2)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .lineLimit(nil)
                            .fixedSize(horizontal: false, vertical: true)
                            .help(fallbackText)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Button {
                    localFalsePositiveSubmitted = true
                    onSubmitTraceFeedback?(traceId, "false_positive")
                } label: {
                    Text(isMarkedFalsePositive ? "已标误报" : "标为误报")
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(isMarkedFalsePositive ? PulsePalette.mutedSage : PulsePalette.secondaryText)
                        .padding(.horizontal, 6)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(isMarkedFalsePositive ? PulsePalette.mutedSage.opacity(0.14) : Color.white.opacity(0.06))
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .fixedSize()
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .disabled(isMarkedFalsePositive)
                .help(isMarkedFalsePositive ? "已标记为误报，将用于调优规则" : "认为本次判定不准确时，标为误报")
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 5)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color.white.opacity(0.03))
        )
    }

    private static func formatTraceEvidenceMeta(_ evidence: ImmuneTraceEvidenceDTO) -> String {
        var segments: [String] = []
        if let metrics = evidence.metrics, !metrics.isEmpty {
            let pairs = metrics.keys.sorted().prefix(3).compactMap { key -> String? in
                guard let val = metrics[key] else { return nil }
                return "\(key)=\(val.displayString)"
            }
            if !pairs.isEmpty {
                segments.append(pairs.joined(separator: " · "))
            }
        }
        if let files = evidence.affectedFiles, !files.isEmpty {
            let names = files.prefix(3).map { URL(fileURLWithPath: $0).lastPathComponent }
            segments.append(names.joined(separator: ", "))
        }
        return segments.joined(separator: " · ")
    }

    private func triggerCopyRemediation(_ prompt: String) {
        if let onCopyRemediation {
            onCopyRemediation(prompt)
        } else {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(prompt, forType: .string)
        }
        copiedRemediation = true
        copyResetTask?.cancel()
        copyResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            guard !Task.isCancelled else { return }
            copiedRemediation = false
        }
    }
}

private struct WaveSubtaskRowView: View {
    let row: WaveSubtasksSection.SubtaskRow
    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let tooltipText: String = {
            if let detail = row.detail, !detail.isEmpty, !isDuplicateText(detail, of: row.title) {
                return "\(row.title)\n\(detail)"
            }
            return row.title
        }()

        HStack(spacing: 8) {
            Text(row.title)
                .font(NotchTypography.rowPrimary)
                .foregroundStyle(PulsePalette.bodyText)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 5) {
                if row.isConflicting {
                    Text("撞车")
                        .font(NotchTypography.microBadgeBold)
                        .foregroundStyle(PulsePalette.coral)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 1)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.coral.opacity(0.15))
                        )
                        .fixedSize()
                }

                HStack(spacing: 3) {
                    if row.isHardStalled {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 9, weight: .bold))
                    } else if row.isSoftSlow {
                        Image(systemName: "hourglass")
                            .font(.system(size: 9, weight: .semibold))
                    } else if row.isRunning {
                        StatusDot(color: PulsePalette.sky, size: 5, glowing: false)
                    } else if row.isAborted {
                        Image(systemName: "stop.circle")
                            .font(.system(size: 9, weight: .semibold))
                    } else {
                        Image(systemName: row.isFailed ? "xmark.circle.fill" : "checkmark")
                            .font(.system(size: 9, weight: row.isFailed ? .bold : .semibold))
                    }
                    Text(
                        row.isHardStalled
                            ? "疑似卡住"
                            : (row.isSoftSlow
                                ? "耗时偏长"
                                : (row.isRunning
                                    ? "运行中"
                                    : (row.isAborted ? "已中断" : (row.isFailed ? "失败" : "完成"))))
                    )
                    .font(NotchTypography.microBadge)
                }
                .foregroundStyle(
                    row.isHardStalled
                        ? PulsePalette.coral
                        : (row.isSoftSlow
                            ? PulsePalette.amber
                            : (row.isRunning
                                ? PulsePalette.sky
                                : (row.isAborted
                                    ? PulsePalette.metaText
                                    : (row.isFailed ? PulsePalette.coral : PulsePalette.metaText))))
                )
                .help(row.isSoftSlow ? (row.detail ?? "耗时偏长 · 工具会在超时后自动回收") : tooltipText)
                .fixedSize()
            }
            .fixedSize(horizontal: true, vertical: false)
        }
        .help(tooltipText)
        .padding(.horizontal, 6)
        .padding(.vertical, 3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color.white.opacity(isHovered ? 0.05 : 0.0))
        )
        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        .padding(.leading, -6)
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
    }
}

/// 交付结论（0-Token 确定性摘要）。
struct WaveConclusionSection: View {
    let wave: WorkWave
    let promptText: String?
    let activeDeliveryReceipt: DeliveryReceipt?
    var suppressDeliveryLine: Bool = false
    var isStalled: Bool = false
    var isSchemeAQuotedReply: Bool = false
    var onCopyInlineToken: ((String) -> Void)? = nil

    /// 清理结束态回复里残留的 Markdown 二级标题 / 表格分隔符噪音（如 `## ... |---|---|`），保留干净人话结论。
    static func cleanReplySummary(_ raw: String) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return text }

        let structuralMarkers = ["## ", "### ", "|---", "| ---", "```"]
        for marker in structuralMarkers {
            if let range = text.range(of: marker), range.lowerBound > text.startIndex {
                let prefix = String(text[..<range.lowerBound])
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if prefix.count >= 8 {
                    text = prefix
                }
            }
        }

        while text.hasPrefix("#") {
            text = String(text.dropFirst()).trimmingCharacters(in: .whitespaces)
        }
        let quotePairs: [(String, String)] = [("“", "”"), ("\"", "\""), ("「", "」")]
        for (open, close) in quotePairs {
            if text.hasPrefix(open) && text.hasSuffix(close) && text.count > open.count + close.count {
                text = String(text.dropFirst(open.count).dropLast(close.count))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return text
    }

    var body: some View {
        let prompt = promptText ?? ""
        let summary = readableWaveText(wave.summary).map(Self.cleanReplySummary)
        let hasSubtasks = (wave.topology?.nodes.count ?? 0) >= 2
            || wave.mode == .parallelWave
            || !(wave.subagents ?? []).isEmpty

        if !wave.isRunning,
           !isStalled,
           !suppressDeliveryLine,
           activeDeliveryReceipt == nil,
           let summary,
           !summary.isEmpty,
           !isDuplicateText(summary, of: prompt) {
            let isRedundantSubtaskSummary = hasSubtasks
                && (summary.contains("子任务并行") || summary.contains("子任务已完成"))
            // 0-Token 模式的交付结论：一行干净的交付摘要，绝不复读用户提问或上方已列出的子任务计数。
            if !isRedundantSubtaskSummary {
                deliveryLine(summary)
            }
        }
    }

    @ViewBuilder
    private func deliveryLine(_ text: String) -> some View {
        if let onCopyInlineToken {
            InlineCopyableText(
                text: text,
                baseFont: isSchemeAQuotedReply ? NotchTypography.subagentDetail : NotchTypography.rowSecondary,
                baseColor: isSchemeAQuotedReply ? Color(agentPulseHex: 0xC8CDD6) : PulsePalette.secondaryText,
                monoFont: .system(size: isSchemeAQuotedReply ? 12 : 11, weight: .medium, design: .monospaced),
                tokenColor: PulsePalette.sky,
                nsBaseFont: isSchemeAQuotedReply
                    ? NSFont.systemFont(ofSize: 12, weight: .regular)
                    : NSFont.systemFont(ofSize: 10, weight: .medium),
                nsMonoFont: NSFont.monospacedSystemFont(ofSize: isSchemeAQuotedReply ? 12 : 11, weight: .medium),
                lineLimit: isSchemeAQuotedReply ? 3 : 2,
                lineSpacing: 3.0,
                includeQuotes: isSchemeAQuotedReply,
                onCopyToken: onCopyInlineToken
            )
        } else if isSchemeAQuotedReply {
            let endsWithEllipsis = text.hasSuffix("…") || text.hasSuffix("...")
            let openQuote = Text("“")
                .font(.system(size: 12, weight: .regular, design: .serif))
                .foregroundColor(Color.white.opacity(0.36))
            let bodyText = Text(text)
                .font(NotchTypography.subagentDetail)
                .foregroundColor(Color(agentPulseHex: 0xC8CDD6))
            let closeQuote = Text(endsWithEllipsis ? "" : "”")
                .font(.system(size: 12, weight: .regular, design: .serif))
                .foregroundColor(Color.white.opacity(0.36))
            (openQuote + bodyText + closeQuote)
                .lineSpacing(3.0)
                .lineLimit(2)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            Text(text)
                .font(NotchTypography.rowPrimary)
                .foregroundStyle(PulsePalette.bodyText)
                .lineSpacing(2)
                .lineLimit(2)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

// MARK: - 统一轻盈手风琴与次级折叠栏

/// 展开子行统一容器：`12pt` 左缩进 + 左侧 `1px` `hairline` 竖向导引线（无实心灰盒）。
private struct SilkSpineChildContainer<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        content()
            .padding(.leading, 12)
            .padding(.top, 4)
            .padding(.bottom, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .leading) {
                Rectangle()
                    .fill(PulsePalette.hairline)
                    .frame(width: 1)
                    .padding(.vertical, 4)
            }
    }
}

/// 统一无框可展开行头原语（清单进度 / 代码改动 / 执行步骤 / 子任务共用单一左轴线 `x = 0` 与 `trailing = 0`）。
private struct SilkSectionRow<Header: View, Trailing: View, Content: View>: View {
    let isExpanded: Bool
    var showTopDivider: Bool = false
    var helpText: String? = nil
    let onToggle: () -> Void
    @ViewBuilder let header: () -> Header
    @ViewBuilder let trailing: () -> Trailing
    @ViewBuilder let content: () -> Content

    @State private var isHeaderHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(
        isExpanded: Bool,
        showTopDivider: Bool = false,
        helpText: String? = nil,
        onToggle: @escaping () -> Void,
        @ViewBuilder header: @escaping () -> Header,
        @ViewBuilder trailing: @escaping () -> Trailing,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.isExpanded = isExpanded
        self.showTopDivider = showTopDivider
        self.helpText = helpText
        self.onToggle = onToggle
        self.header = header
        self.trailing = trailing
        self.content = content
    }

    init(
        isExpanded: Bool,
        showTopDivider: Bool = false,
        helpText: String? = nil,
        onToggle: @escaping () -> Void,
        @ViewBuilder header: @escaping () -> Header,
        @ViewBuilder content: @escaping () -> Content
    ) where Trailing == EmptyView {
        self.init(
            isExpanded: isExpanded,
            showTopDivider: showTopDivider,
            helpText: helpText,
            onToggle: onToggle,
            header: header,
            trailing: { EmptyView() },
            content: content
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if showTopDivider {
                Hairline()
                    .padding(.bottom, 4)
            }

            Button(action: onToggle) {
                HStack(alignment: .center, spacing: 6) {
                    header()
                        .frame(maxWidth: .infinity, alignment: .leading)

                    trailing()

                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(isHeaderHovered ? PulsePalette.primaryText : PulsePalette.secondaryText)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                        .frame(width: 14, height: 14, alignment: .center)
                        .fixedSize()
                }
                .padding(.vertical, 4)
                .padding(.horizontal, 8)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(isHeaderHovered ? PulsePalette.silkSubFillHover : Color.clear)
                )
                .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .padding(.horizontal, -8)
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { hovering in
                withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                    isHeaderHovered = hovering
                }
            }
            .help(helpText ?? (isExpanded ? "点击收起" : "点击展开"))

            if isExpanded {
                SilkSpineChildContainer {
                    content()
                }
                .transition(.opacity)
                .clipped()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// 次级轻量折叠行（更早时间线节点 / 改动文件分桶 / 展开其余文件），内联紧跟文字箭头，常态无框仅悬停胶囊微亮。
private struct WaveSubDisclosureBar: View {
    var icon: String? = nil
    let title: String
    var tint: Color = PulsePalette.metaText
    let isExpanded: Bool
    let onToggle: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 6, style: .continuous)

        Button(action: onToggle) {
            HStack(alignment: .center, spacing: 4) {
                if let icon, !icon.isEmpty {
                    Image(systemName: icon)
                        .font(.system(size: 9, weight: .semibold))
                }

                Text(title)
                    .font(NotchTypography.rowSecondary)
                    .monospacedDigit()
                    .lineLimit(1)
                    .truncationMode(.tail)

                Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
            }
            .foregroundStyle(isHovered ? PulsePalette.bodyText : tint)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(
                shape.fill(Color.white.opacity(isHovered ? 0.06 : 0.0))
            )
            .contentShape(shape)
            .fixedSize(horizontal: false, vertical: true)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .padding(.leading, -6)
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
    }
}
