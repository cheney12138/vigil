import SwiftUI
import Foundation

// ============================================================================
// BtwSideAskStrip — 锚定在底部命令槽正上方的阅后即焚 /btw 旁路问答浮条
// ----------------------------------------------------------------------------
// 设计约束：
//   - 固定宽度适配 548pt 卡片内容区（580pt 灵动岛抽屉），零系统 .popover / Menu；
//   - 严禁 .blur( / .compositingGroup( / matchedGeometryEffect( / LazyVStack；
//   - 有界 ScrollView（maxHeight: 168），短答紧凑贴合、长答平滑内滚；
//   - 柔雾淡紫 PulsePalette.violet 标识「仅旁路」，与冰蓝纠偏/琥珀公开评论明确区分。
// ============================================================================

struct BtwSideAskStrip: View {
    let session: BtwWaveSessionState
    let canConvertToSteering: Bool
    var isAnimating: Bool = true
    let onDismiss: () -> Void
    let onCancel: () -> Void
    let onCopyAnswer: (String) -> Void
    let onCopyFallback: (String) -> Void
    let onOpenModelSettings: () -> Void
    let onRetry: (String) -> Void
    let onConvertToSteering: (String) -> Void
    let onFocusFollowUp: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var contentHeight: CGFloat = 0
    @State private var expandedTurnIds: Set<String> = []

    private static let maxBodyScrollHeight: CGFloat = 168

    private struct BtwContentHeightKey: PreferenceKey {
        static var defaultValue: CGFloat = 0
        static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
            value = max(value, nextValue())
        }
    }

    static func formattedSourceLabel(_ source: String?) -> String? {
        guard let trimmed = source?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        switch trimmed {
        case "pi-models-json":
            return "Pi 自动发现"
        case "claude-settings", "claude:settings":
            return "Claude 配置"
        case "codex-config":
            return "Codex 配置"
        case "cc-switch":
            return "cc-switch"
        case "env":
            return "环境变量"
        case "vigil-config":
            return "自定义模型"
        default:
            return trimmed
        }
    }

    static func formattedOriginBadge(source: String?, modelLabel: String?) -> String? {
        let sourceText = formattedSourceLabel(source)
        let modelText = modelLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmptyModel = (modelText?.isEmpty == false) ? modelText : nil
        switch (sourceText, nonEmptyModel) {
        case let (s?, m?):
            return "\(s) · \(m)"
        case let (s?, nil):
            return s
        case let (nil, m?):
            return m
        case (nil, nil):
            return nil
        }
    }

    static func inlineMarkdownText(_ raw: String) -> Text {
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace
        )
        if let parsed = try? AttributedString(markdown: raw, options: options) {
            return Text(parsed)
        }
        return Text(raw)
    }

    private var headerQuestionText: String {
        let current = session.currentQuestion.trimmingCharacters(in: .whitespacesAndNewlines)
        if !current.isEmpty { return current }
        return session.turns.last?.question.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    private var latestDoneAnswer: String {
        if let last = session.turns.last, !last.answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return last.answer
        }
        return session.streamingAnswer
    }

    private var latestDoneQuestion: String {
        if let last = session.turns.last, !last.question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return last.question
        }
        return session.currentQuestion
    }

    private var originBadge: String? {
        Self.formattedOriginBadge(
            source: session.source,
            modelLabel: session.modelLabel ?? session.turns.last?.modelLabel
        )
    }

    private var shouldShowSettingsActionOnFailure: Bool {
        session.errorCode == "auth_failed" || session.errorCode == "quota_or_upstream"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            metaHeaderRow

            boundedBodyScrollView

            footerActionRow
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(PulsePalette.silkSubFill)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(PulsePalette.violet.opacity(0.28), lineWidth: 0.75)
        )
    }

    // MARK: - Top Meta Bar

    private var metaHeaderRow: some View {
        HStack(alignment: .center, spacing: 5) {
            Circle()
                .fill(PulsePalette.violet)
                .frame(width: 5, height: 5)

            Text("仅旁路")
                .font(NotchTypography.microBadge)
                .foregroundStyle(PulsePalette.violet)
                .fixedSize()

            if !headerQuestionText.isEmpty {
                Text(headerQuestionText)
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Spacer(minLength: 4)
            }

            if let originBadge {
                Text(originBadge)
                    .font(NotchTypography.microBadgeMedium)
                    .foregroundStyle(PulsePalette.metaText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: 168, alignment: .trailing)
            }

            if session.redactedCount > 0 {
                Text("已脱敏 \(session.redactedCount) 处")
                    .font(NotchTypography.microBadgeMedium)
                    .foregroundStyle(PulsePalette.warn.opacity(0.92))
                    .fixedSize()
            }

            if session.turns.count > 1 {
                Text("\(session.turns.count)/\(PulseStore.maxBtwHistoryTurns)")
                    .font(NotchTypography.microBadgeMono)
                    .monospacedDigit()
                    .foregroundStyle(PulsePalette.metaText)
                    .fixedSize()
            }

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(PulsePalette.secondaryText)
                    .frame(width: 18, height: 18)
                    .contentShape(Rectangle())
            }
            .buttonStyle(TactileActionButtonStyle())
            .focusable(false)
            .focusEffectDisabled()
            .help("关闭旁路问答浮条（阅后即焚）")
        }
    }

    // MARK: - Bounded ScrollView Body

    private var boundedBodyScrollView: some View {
        ScrollView(.vertical, showsIndicators: contentHeight > Self.maxBodyScrollHeight + 1) {
            bodyContent
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    GeometryReader { proxy in
                        Color.clear.preference(key: BtwContentHeightKey.self, value: proxy.size.height)
                    }
                )
        }
        .frame(height: contentHeight > 0 ? min(contentHeight, Self.maxBodyScrollHeight) : nil)
        .frame(maxHeight: Self.maxBodyScrollHeight)
        .clipped()
        .onPreferenceChange(BtwContentHeightKey.self) { height in
            guard height > 0, abs(height - contentHeight) >= 0.5 else { return }
            if contentHeight <= 0 {
                contentHeight = height
            } else {
                withAnimation(reduceMotion ? nil : NotchMotion.contentResize) {
                    contentHeight = height
                }
            }
        }
    }

    @ViewBuilder
    private var bodyContent: some View {
        switch session.phase {
        case .idle:
            if !session.turns.isEmpty {
                turnsListContent(priorTurns: Array(session.turns.dropLast()), latestTurn: session.turns.last)
            }

        case .asking:
            VStack(alignment: .leading, spacing: 6) {
                if !session.turns.isEmpty {
                    compactPriorTurnsView(session.turns)
                }
                HStack(spacing: 6) {
                    SubtleStepLoadingSpinner(
                        size: 11,
                        lineWidth: 1.5,
                        tint: PulsePalette.violet,
                        isAnimating: isAnimating
                    )
                    Text("正在整理当前波次摘要并回答…")
                        .font(NotchTypography.rowSecondary)
                        .foregroundStyle(PulsePalette.secondaryText)
                }
                .padding(.vertical, 2)
            }

        case .streaming:
            VStack(alignment: .leading, spacing: 6) {
                if !session.turns.isEmpty {
                    compactPriorTurnsView(session.turns)
                }
                if session.streamingAnswer.isEmpty {
                    HStack(spacing: 6) {
                        SubtleStepLoadingSpinner(
                            size: 11,
                            lineWidth: 1.5,
                            tint: PulsePalette.violet,
                            isAnimating: isAnimating
                        )
                        Text("正在生成回答…")
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(PulsePalette.secondaryText)
                    }
                    .padding(.vertical, 2)
                } else {
                    VStack(alignment: .leading, spacing: 4) {
                        Self.inlineMarkdownText(session.streamingAnswer)
                            .font(NotchTypography.rowPrimaryRegular)
                            .foregroundStyle(PulsePalette.primaryText)
                            .lineSpacing(3)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        HStack(spacing: 5) {
                            SubtleStepLoadingSpinner(
                                size: 9,
                                lineWidth: 1.3,
                                tint: PulsePalette.violet,
                                isAnimating: isAnimating
                            )
                            Text("正在输出…")
                                .font(NotchTypography.microBadgeMedium)
                                .foregroundStyle(PulsePalette.violet.opacity(0.85))
                        }
                    }
                }
            }

        case .done:
            if !session.turns.isEmpty {
                turnsListContent(priorTurns: Array(session.turns.dropLast()), latestTurn: session.turns.last)
            } else if !session.streamingAnswer.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Self.inlineMarkdownText(session.streamingAnswer)
                        .font(NotchTypography.rowPrimaryRegular)
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineSpacing(3)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    if let note = session.userMessage?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !note.isEmpty {
                        Text(note)
                            .font(NotchTypography.microBadgeMedium)
                            .foregroundStyle(PulsePalette.metaText)
                    }
                }
            }

        case .fallback:
            VStack(alignment: .leading, spacing: 7) {
                Text(session.userMessage ?? "未检测到可用模型凭证，已打包当前波次上下文")
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineSpacing(2)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 6) {
                    if let fallbackPrompt = session.fallbackPrompt,
                       !fallbackPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Button {
                            onCopyFallback(fallbackPrompt)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "doc.on.doc")
                                    .font(.system(size: 9, weight: .semibold))
                                Text("一键复制带上下文提问")
                                    .font(NotchTypography.microBadgeMedium)
                            }
                            .foregroundStyle(PulsePalette.primaryText)
                            .padding(.horizontal, 9)
                            .frame(height: 24)
                            .background(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .fill(PulsePalette.violet.opacity(0.20))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .strokeBorder(PulsePalette.violet.opacity(0.32), lineWidth: 0.5)
                            )
                            .fixedSize()
                        }
                        .buttonStyle(TactileActionButtonStyle())
                        .focusable(false)
                        .focusEffectDisabled()
                    }

                    Button(action: onOpenModelSettings) {
                        Text("前往模型设置 ↗")
                            .font(NotchTypography.microBadgeMedium)
                            .foregroundStyle(PulsePalette.secondaryText)
                            .padding(.horizontal, 9)
                            .frame(height: 24)
                            .background(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .fill(Color.white.opacity(0.07))
                            )
                            .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }

        case .failed:
            VStack(alignment: .leading, spacing: 7) {
                Text(session.userMessage ?? "旁路提问失败，请稍后重试")
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(PulsePalette.coral.opacity(0.92))
                    .lineSpacing(2)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 6) {
                    if !session.currentQuestion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Button {
                            onRetry(session.currentQuestion)
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "arrow.clockwise")
                                    .font(.system(size: 9, weight: .semibold))
                                Text("重试")
                                    .font(NotchTypography.microBadgeMedium)
                            }
                            .foregroundStyle(PulsePalette.primaryText)
                            .padding(.horizontal, 9)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(PulsePalette.violet.opacity(0.20))
                            )
                            .fixedSize()
                        }
                        .buttonStyle(TactileActionButtonStyle())
                        .focusable(false)
                        .focusEffectDisabled()
                    }

                    if let fallbackPrompt = session.fallbackPrompt,
                       !fallbackPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Button {
                            onCopyFallback(fallbackPrompt)
                        } label: {
                            Text("复制上下文提问")
                                .font(NotchTypography.microBadgeMedium)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .padding(.horizontal, 8)
                                .frame(height: 22)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill(Color.white.opacity(0.07))
                                )
                                .fixedSize()
                        }
                        .buttonStyle(TactileActionButtonStyle())
                        .focusable(false)
                        .focusEffectDisabled()
                    }

                    if shouldShowSettingsActionOnFailure {
                        Button(action: onOpenModelSettings) {
                            Text("前往模型设置 ↗")
                                .font(NotchTypography.microBadgeMedium)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .padding(.horizontal, 8)
                                .frame(height: 22)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill(Color.white.opacity(0.07))
                                )
                                .fixedSize()
                        }
                        .buttonStyle(TactileActionButtonStyle())
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func turnsListContent(
        priorTurns: [BtwEphemeralTurnDTO],
        latestTurn: BtwEphemeralTurnDTO?
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if !priorTurns.isEmpty {
                compactPriorTurnsView(priorTurns)
                Hairline()
            }

            if let latestTurn {
                Self.inlineMarkdownText(latestTurn.answer)
                    .font(NotchTypography.rowPrimaryRegular)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    @ViewBuilder
    private func compactPriorTurnsView(_ turns: [BtwEphemeralTurnDTO]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(turns) { turn in
                let isExpanded = expandedTurnIds.contains(turn.id)
                let canExpand = turn.question.count > 28
                    || turn.answer.count > 64
                    || turn.answer.contains("\n")

                VStack(alignment: .leading, spacing: 2) {
                    if canExpand {
                        Button {
                            if isExpanded {
                                expandedTurnIds.remove(turn.id)
                            } else {
                                expandedTurnIds.insert(turn.id)
                            }
                        } label: {
                            HStack(alignment: .firstTextBaseline, spacing: 4) {
                                Text("问：\(turn.question)")
                                    .font(NotchTypography.microBadgeMedium)
                                    .foregroundStyle(PulsePalette.metaText)
                                    .lineLimit(isExpanded ? nil : 1)
                                    .truncationMode(.tail)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)

                                Text(isExpanded ? "收起 ⌃" : "展开 ⌄")
                                    .font(NotchTypography.microBadge)
                                    .foregroundStyle(PulsePalette.violet.opacity(0.85))
                                    .fixedSize()
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help(isExpanded ? "收起这条历史问答" : "点击展开完整问题与回答")
                    } else {
                        Text("问：\(turn.question)")
                            .font(NotchTypography.microBadgeMedium)
                            .foregroundStyle(PulsePalette.metaText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .help(turn.question)
                    }

                    Text(turn.answer)
                        .font(NotchTypography.rowSecondaryRegular)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(isExpanded ? nil : 2)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                .padding(.leading, 6)
                .overlay(alignment: .leading) {
                    Rectangle()
                        .fill(PulsePalette.violet.opacity(0.28))
                        .frame(width: 1.5)
                }
            }
        }
    }

    // MARK: - Bottom Action Row

    @ViewBuilder
    private var footerActionRow: some View {
        if session.isInFlight {
            HStack(spacing: 6) {
                Spacer(minLength: 4)
                Button(action: onCancel) {
                    Text("停止")
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.white.opacity(0.08))
                        )
                        .fixedSize()
                }
                .buttonStyle(TactileActionButtonStyle())
                .focusable(false)
                .focusEffectDisabled()
            }
        } else if session.phase == .done {
            let answer = latestDoneAnswer.trimmingCharacters(in: .whitespacesAndNewlines)
            if !answer.isEmpty {
                HStack(spacing: 6) {
                    Button {
                        onCopyAnswer(latestDoneAnswer)
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "doc.on.doc")
                                .font(.system(size: 8.5, weight: .semibold))
                            Text("复制")
                                .font(NotchTypography.microBadgeMedium)
                        }
                        .foregroundStyle(PulsePalette.secondaryText)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.white.opacity(0.07))
                        )
                        .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()

                    if canConvertToSteering {
                        Button {
                            onConvertToSteering(latestDoneQuestion)
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "arrow.turn.down.right")
                                    .font(.system(size: 8.5, weight: .semibold))
                                Text("转成纠偏指令")
                                    .font(NotchTypography.microBadgeMedium)
                            }
                            .foregroundStyle(PulsePalette.sky)
                            .padding(.horizontal, 8)
                            .frame(height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(PulsePalette.sky.opacity(0.12))
                            )
                            .fixedSize()
                        }
                        .buttonStyle(TactileActionButtonStyle())
                        .focusable(false)
                        .focusEffectDisabled()
                        .help("仅预填到底部纠偏输入框，不会自动发送")
                    }

                    Spacer(minLength: 4)

                    Button(action: onFocusFollowUp) {
                        HStack(spacing: 3) {
                            Image(systemName: "sparkles")
                                .font(.system(size: 8.5, weight: .semibold))
                            Text("继续追问")
                                .font(NotchTypography.microBadgeMedium)
                        }
                        .foregroundStyle(PulsePalette.violet)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(PulsePalette.violet.opacity(0.14))
                        )
                        .fixedSize()
                    }
                    .buttonStyle(TactileActionButtonStyle())
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
        }
    }
}
