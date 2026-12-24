import SwiftUI

// ============================================================================
// SilentBarView — 自由浮窗模式折叠态静默长条（352 × 34pt OLED 胶囊）
//
// 职责：
//   - 与 CollapsedPillView 共享 CollapsedStatusSnapshot，保持状态灯/动效/文案零漂移
//   - 整个空白区承载 WindowShadeDragRegionView（拖动 > 4pt 移窗，双击或单击展开）
//   - 中槽按优先级展示：① 非自动展开时的可点审批胶囊 ② 内联 completionPeek ③ 一行状态摘要
//   - 零 height 变更、零外溢横幅、零 .blur / .compositingGroup()
// ============================================================================

struct SilentBarView: View {
    let store: PulseStore
    let onExpand: () -> Void
    var onDragStarted: (() -> Void)? = nil
    let onDragEnded: () -> Void
    var drawsChrome: Bool = true

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    private var status: CollapsedStatusSnapshot {
        CollapsedStatusSnapshot.resolve(for: store)
    }

    private var hasAlivePendingApproval: Bool {
        store.pendingInteractions.contains { !$0.isExpired() }
    }

    private var showsApprovalPill: Bool {
        hasAlivePendingApproval && !store.autoExpandOnApproval
    }

    private var activeCompletionPeek: PulseStore.CompletionPeekState? {
        guard store.completionPeekEnabled else { return nil }
        return store.completionPeek
    }

    private var barShape: RoundedRectangle {
        RoundedRectangle(cornerRadius: FloatingWindowGeometry.cornerRadiusBar, style: .continuous)
    }

    private var borderColor: Color {
        if showsApprovalPill {
            return PulsePalette.amber.opacity(0.45)
        }
        if status.isAlerting {
            return PulsePalette.coral.opacity(0.38)
        }
        if isHovered {
            return Color(agentPulseHex: 0xE2EAF8).opacity(0.14)
        }
        return PulsePalette.silkShellBorder
    }

    private var expandHelpText: String {
        store.floatingBarExpandGesture == .singleClick
            ? "展开浮窗（单击长条亦可展开）"
            : "展开浮窗（双击长条亦可展开）"
    }

    var body: some View {
        HStack(spacing: 8) {
            leftStatusCluster
                .allowsHitTesting(false)

            middleSlot
                .frame(maxWidth: .infinity, alignment: .leading)

            rightControlCluster
        }
        .padding(.horizontal, 10)
        .frame(
            idealWidth: FloatingWindowGeometry.silentBarWidth,
            maxWidth: .infinity,
            minHeight: FloatingWindowGeometry.silentBarHeight,
            maxHeight: FloatingWindowGeometry.silentBarHeight,
            alignment: .center
        )
        .background {
            ZStack {
                if drawsChrome {
                    barShape.fill(PulsePalette.island)
                }
                WindowShadeDragRegionView(
                    triggerOnSingleClick: store.floatingBarExpandGesture == .singleClick,
                    onTrigger: onExpand,
                    onDragStarted: onDragStarted,
                    onDragEnded: onDragEnded
                )
            }
            .clipShape(barShape)
        }
        .overlay {
            if drawsChrome {
                barShape
                    .stroke(borderColor, lineWidth: 1)
                    .allowsHitTesting(false)
            }
        }
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
    }

    // MARK: - Left

    private var leftStatusCluster: some View {
        HStack(spacing: 6) {
            BreathingDot(
                color: status.pulseColor,
                diameter: 7,
                animated: !store.visualDndRetracted && status.dotMotionStyle != .still,
                motionStyle: status.dotMotionStyle
            )

            if let workspaceName = status.activeWorkspace?.projectName,
               !workspaceName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(workspaceName)
                    .font(NotchTypography.rowSecondaryStrong)
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: 96, alignment: .leading)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(
                        Capsule(style: .continuous)
                            .fill(PulsePalette.matteTabActive)
                    )
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    // MARK: - Middle

    @ViewBuilder
    private var middleSlot: some View {
        if showsApprovalPill {
            Button(action: onExpand) {
                HStack(spacing: 4) {
                    Circle()
                        .fill(PulsePalette.amber)
                        .frame(width: 5, height: 5)
                    Text("待审批 · 点击处理")
                        .font(NotchTypography.rowSecondaryStrong)
                        .lineLimit(1)
                }
                .foregroundStyle(PulsePalette.amber)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(
                    Capsule(style: .continuous)
                        .fill(PulsePalette.amber.opacity(0.14))
                )
                .overlay(
                    Capsule(style: .continuous)
                        .stroke(PulsePalette.amber.opacity(0.36), lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .help("有待处理的审批请求，点击展开浮窗")
        } else if let peek = activeCompletionPeek {
            Text(inlinePeekText(for: peek))
                .font(NotchTypography.rowPrimary)
                .foregroundStyle(inlinePeekColor(for: peek.tone))
                .lineLimit(1)
                .truncationMode(.tail)
                .allowsHitTesting(false)
        } else {
            Text(status.statusSummaryText)
                .font(NotchTypography.rowPrimary)
                .foregroundStyle(status.isAlerting ? PulsePalette.coral : PulsePalette.secondaryText)
                .lineLimit(1)
                .truncationMode(.tail)
                .allowsHitTesting(false)
        }
    }

    private func inlinePeekText(for peek: PulseStore.CompletionPeekState) -> String {
        let project = peek.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = peek.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let subtitle = peek.subtitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let summary = !subtitle.isEmpty ? subtitle : title
        if !project.isEmpty && !summary.isEmpty {
            return "\(project) · \(summary)"
        }
        if !summary.isEmpty {
            return summary
        }
        return project.isEmpty ? status.statusSummaryText : project
    }

    private func inlinePeekColor(for tone: PulseStore.CompletionPeekTone) -> Color {
        switch tone {
        case .success:
            return PulsePalette.emerald
        case .warn:
            return PulsePalette.warn
        case .failed:
            return PulsePalette.coral
        }
    }

    // MARK: - Right

    private var rightControlCluster: some View {
        HStack(spacing: 2) {
            Image(systemName: "line.3.horizontal")
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(PulsePalette.metaText)
                .opacity(isHovered ? 0.72 : 0)
                .frame(width: 14, height: 14)
                .allowsHitTesting(false)

            SilentBarExpandButton(helpText: expandHelpText, action: onExpand)
        }
        .fixedSize(horizontal: true, vertical: false)
    }
}

private struct SilentBarExpandButton: View {
    let helpText: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: "chevron.down")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(isHovered ? PulsePalette.primaryText : PulsePalette.metaText)
                .frame(width: 22, height: 22)
                .background(
                    Circle()
                        .fill(isHovered ? Color.white.opacity(0.08) : Color.clear)
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(reduceMotion ? nil : NotchMotion.hover, value: isHovered)
        .help(helpText)
        .accessibilityLabel(helpText)
    }
}
