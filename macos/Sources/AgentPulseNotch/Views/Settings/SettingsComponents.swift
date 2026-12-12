import SwiftUI

// ============================================================================
// SettingsComponents — Vigil 独立设置窗口共享主题与物理弹簧控件原语
//
// 设计与渲染红线：
// 1. 全文件不使用 `.blur(...)` 与 `.compositingGroup()`；
// 2. 不使用渐变文字、emoji 图标或超过 1px 的彩色左边框；
// 3. 所有动效响应 `@Environment(\.accessibilityReduceMotion)`。
// ============================================================================

enum VigilSettingsTheme {
    static let sidebarBackground = Color(agentPulseHex: 0x0A0D12)
    static let contentBackground = Color(agentPulseHex: 0x10141C)
    static let groupBackground = Color(agentPulseHex: 0x161B25)
    static let schematicBackground = Color(agentPulseHex: 0x0D1119)
    /// 无边框内嵌色块底板，用于替代多层 `1px` 嵌套描边。
    static let insetSurface = Color.white.opacity(0.032)
    /// 代码 / 正则 / Diff 预览无边框暗底板。
    static let codeSurface = Color.black.opacity(0.24)

    static let groupBorder = Color.white.opacity(0.08)
    static let rowDivider = Color.white.opacity(0.06)
    static let sectionDivider = Color.white.opacity(0.08)

    static let pageTitle = Color.white.opacity(0.96)
    static let pageSubtitle = Color.white.opacity(0.58)
    /// 克制内敛的 macOS 分组眉标亮度（绝不与卡片主标题 0.96 抢焦点）。
    static let sectionTitle = Color.white.opacity(0.54)
    /// 卡片内部子分组眉标（如「我们怎么发现的」「病灶因果清单」）。
    static let subsectionTitle = Color.white.opacity(0.48)
    /// 卡片唯一第一焦点标题亮度。
    static let cardTitle = Color.white.opacity(0.96)
    static let rowTitle = Color.white.opacity(0.92)
    /// 折叠子行 / 从属条目标题亮度。
    static let rowTitleMuted = Color.white.opacity(0.80)
    /// 卡片核心副标题/痛点句（克制高于普通描述，严禁 >0.75 反超标题/分组头）。
    static let bodyEmphasis = Color.white.opacity(0.72)
    static let rowDescription = Color.white.opacity(0.60)
    static let metaText = Color.white.opacity(0.48)
    /// 规则列表行内正则的退后亮度（保留可核对性，但不与人话标题/标签抢焦点）。
    static let regexText = Color.white.opacity(0.38)

    static let contentMaxWidth: CGFloat = 780
    static let proseMaxWidth: CGFloat = 540
}

/// 统一整数 pt 字阶（四维拉开：字号 × 字重 × 亮度 × 留白；零 0.5pt 碎片，可读文案硬底线 11pt）。
enum VigilSettingsTypography {
    static let pageTitle = Font.system(size: 22, weight: .bold)
    static let pageSubtitle = Font.system(size: 13, weight: .regular)
    static let kpi = Font.system(size: 22, weight: .semibold, design: .rounded)
    static let kpiCompact = Font.system(size: 16, weight: .semibold, design: .monospaced)
    /// 卡片/策略/经验主标题：+3pt 拉开分组眉标与正文。
    static let cardTitle = Font.system(size: 15, weight: .semibold)
    static let rowTitle = Font.system(size: 13, weight: .medium)
    static let rowTitleStrong = Font.system(size: 13, weight: .semibold)
    /// macOS 分组结构眉标：12pt .semibold + 0.54 alpha + 上大下小留白（28/8）。
    static let sectionTitle = Font.system(size: 12, weight: .semibold)
    static let subsectionTitle = Font.system(size: 11, weight: .semibold)
    static let body = Font.system(size: 12, weight: .regular)
    static let bodyEmphasis = Font.system(size: 12, weight: .regular)
    static let control = Font.system(size: 12, weight: .medium)
    static let controlStrong = Font.system(size: 12, weight: .semibold)
    static let caption = Font.system(size: 11, weight: .regular)
    static let captionMedium = Font.system(size: 11, weight: .medium)
    static let captionStrong = Font.system(size: 11, weight: .semibold)
    static let code = Font.system(size: 11, weight: .regular, design: .monospaced)
    static let codeMedium = Font.system(size: 11, weight: .medium, design: .monospaced)
    static let bodyCode = Font.system(size: 12, weight: .regular, design: .monospaced)
}

enum VigilSettingsRadius {
    static let card: CGFloat = 12
    static let control: CGFloat = 8
    static let inset: CGFloat = 6
}

// MARK: - 布局容器原语

struct VigilSettingsSection<Content: View>: View {
    let title: String
    let isFirst: Bool
    @ViewBuilder let content: () -> Content

    init(_ title: String, isFirst: Bool = false, @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.isFirst = isFirst
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title)
                .font(VigilSettingsTypography.sectionTitle)
                .tracking(0.2)
                .foregroundStyle(VigilSettingsTheme.sectionTitle)
                .padding(.top, isFirst ? 16 : 28)
                .padding(.bottom, 8)
                .padding(.horizontal, 2)

            VStack(spacing: 0) {
                content()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                    .fill(VigilSettingsTheme.groupBackground)
            )
            .clipShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                    .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
            )
        }
    }
}

private struct VigilIsSubRowKey: EnvironmentKey {
    static let defaultValue: Bool = false
}

extension EnvironmentValues {
    var vigilIsSubRow: Bool {
        get { self[VigilIsSubRowKey.self] }
        set { self[VigilIsSubRowKey.self] = newValue }
    }
}

struct VigilSettingsDivider: View {
    @Environment(\.vigilIsSubRow) private var isSubRow

    var body: some View {
        Rectangle()
            .fill(VigilSettingsTheme.rowDivider)
            .frame(height: 1)
            .padding(.leading, isSubRow ? 28 : 16)
    }
}

struct VigilSettingsRow<Control: View, Footer: View>: View {
    let title: String
    let description: String
    @ViewBuilder let control: () -> Control
    @ViewBuilder let footer: () -> Footer

    @Environment(\.vigilIsSubRow) private var isSubRow

    init(
        title: String,
        description: String,
        @ViewBuilder control: @escaping () -> Control,
        @ViewBuilder footer: @escaping () -> Footer = { EmptyView() }
    ) {
        self.title = title
        self.description = description
        self.control = control
        self.footer = footer
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 18) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(title)
                        .font(isSubRow ? VigilSettingsTypography.control : VigilSettingsTypography.rowTitle)
                        .foregroundStyle(isSubRow ? VigilSettingsTheme.rowTitleMuted : VigilSettingsTheme.rowTitle)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(description)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: VigilSettingsTheme.proseMaxWidth, alignment: .leading)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                control()
                    .layoutPriority(1)
            }

            footer()
        }
        .padding(.leading, isSubRow ? 28 : 16)
        .padding(.trailing, 16)
        .padding(.vertical, 13)
    }
}

struct VigilSettingsStackedRow<TrailingHeader: View, Control: View, Footer: View>: View {
    let title: String
    let description: String
    @ViewBuilder let trailingHeader: () -> TrailingHeader
    @ViewBuilder let control: () -> Control
    @ViewBuilder let footer: () -> Footer

    @Environment(\.vigilIsSubRow) private var isSubRow

    init(
        title: String,
        description: String,
        @ViewBuilder trailingHeader: @escaping () -> TrailingHeader = { EmptyView() },
        @ViewBuilder control: @escaping () -> Control,
        @ViewBuilder footer: @escaping () -> Footer = { EmptyView() }
    ) {
        self.title = title
        self.description = description
        self.trailingHeader = trailingHeader
        self.control = control
        self.footer = footer
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 12) {
                Text(title)
                    .font(isSubRow ? VigilSettingsTypography.control : VigilSettingsTypography.rowTitle)
                    .foregroundStyle(isSubRow ? VigilSettingsTheme.rowTitleMuted : VigilSettingsTheme.rowTitle)
                Spacer(minLength: 0)
                trailingHeader()
            }

            Text(description)
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: VigilSettingsTheme.proseMaxWidth, alignment: .leading)

            control()

            footer()
        }
        .padding(.leading, isSubRow ? 28 : 16)
        .padding(.trailing, 16)
        .padding(.vertical, 13)
    }
}

struct VigilCollapsibleSubRow<Content: View>: View {
    let isVisible: Bool
    @ViewBuilder let content: () -> Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: 0) {
            if isVisible {
                VStack(spacing: 0) {
                    VigilSettingsDivider()
                    content()
                        .environment(\.vigilIsSubRow, true)
                }
            }
        }
        .clipped()
    }
}

// MARK: - 自定义物理弹簧拨杆开关

struct VigilAnimatedToggle: View {
    let isOn: Bool
    let accessibilityTitle: String
    var isDisabled: Bool = false
    let onToggle: (Bool) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button {
            guard !isDisabled else { return }
            onToggle(!isOn)
        } label: {
            EmptyView()
        }
        .buttonStyle(
            VigilToggleButtonStyle(
                isOn: isOn,
                isHovered: isHovered,
                isDisabled: isDisabled,
                reduceMotion: reduceMotion
            )
        )
        .disabled(isDisabled)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityTitle)
        .accessibilityValue(isOn ? "已开启" : "已关闭")
        .accessibilityAddTraits(.isButton)
    }
}

private struct VigilToggleButtonStyle: ButtonStyle {
    let isOn: Bool
    let isHovered: Bool
    let isDisabled: Bool
    let reduceMotion: Bool

    private let trackWidth: CGFloat = 42
    private let trackHeight: CGFloat = 24
    private let thumbBaseDiameter: CGFloat = 18
    private let thumbPressedWidth: CGFloat = 21

    func makeBody(configuration: Configuration) -> some View {
        let thumbWidth = (configuration.isPressed && !reduceMotion)
            ? thumbPressedWidth
            : thumbBaseDiameter
        let trackFill: Color = {
            if isOn {
                return isHovered ? PulsePalette.emerald : PulsePalette.emerald.opacity(0.92)
            }
            return Color.white.opacity(isHovered ? 0.20 : 0.14)
        }()
        let borderColor = Color.white.opacity(isOn ? 0.18 : (isHovered ? 0.16 : 0.10))

        ZStack(alignment: isOn ? .trailing : .leading) {
            Capsule(style: .continuous)
                .fill(trackFill)
                .frame(width: trackWidth, height: trackHeight)
                .overlay(
                    Capsule(style: .continuous)
                        .stroke(borderColor, lineWidth: 1)
                )

            Capsule(style: .continuous)
                .fill(Color.white.opacity(isDisabled ? 0.68 : 0.98))
                .frame(width: thumbWidth, height: thumbBaseDiameter)
                .padding(.horizontal, 3)
        }
        .opacity(isDisabled ? 0.55 : 1.0)
        .contentShape(Capsule(style: .continuous))
        .animation(
            reduceMotion
                ? .easeOut(duration: 0.12)
                : .spring(response: 0.24, dampingFraction: 0.74),
            value: isOn
        )
        .animation(
            reduceMotion
                ? .easeOut(duration: 0.10)
                : .spring(response: 0.20, dampingFraction: 0.78),
            value: configuration.isPressed
        )
        .animation(.easeOut(duration: 0.14), value: isHovered)
    }
}

// MARK: - 滑动胶囊分段器

struct VigilSegmentedPicker<Option: Hashable>: View {
    let options: [Option]
    let selection: Option
    let titleForOption: (Option) -> String
    var badgeForOption: ((Option) -> String?)? = nil
    var badgeTintForOption: ((Option) -> Color)? = nil
    var expands: Bool = true
    let onSelect: (Option) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hoveredOption: Option?

    var body: some View {
        HStack(spacing: 2) {
            ForEach(options, id: \.self) { option in
                let isSelected = option == selection
                let isHovered = hoveredOption == option
                let badge = badgeForOption?(option)
                let badgeTint = badgeTintForOption?(option) ?? PulsePalette.sky

                Button {
                    onSelect(option)
                } label: {
                    HStack(spacing: 5) {
                        Text(titleForOption(option))
                            .font(isSelected ? VigilSettingsTypography.controlStrong : VigilSettingsTypography.control)
                            .foregroundStyle(
                                Color.white.opacity(isSelected ? 0.96 : (isHovered ? 0.85 : 0.62))
                            )
                            .lineLimit(1)

                        if let badge, !badge.isEmpty {
                            Text(badge)
                                .font(.system(size: 10, weight: .semibold))
                                .monospacedDigit()
                                .foregroundStyle(isSelected ? PulsePalette.primaryText : badgeTint)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(
                                    Capsule(style: .continuous)
                                        .fill(badgeTint.opacity(isSelected ? 0.30 : 0.16))
                                )
                                .overlay(
                                    Capsule(style: .continuous)
                                        .strokeBorder(badgeTint.opacity(isSelected ? 0.45 : 0.28), lineWidth: 0.5)
                                )
                                .fixedSize()
                        }
                    }
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .frame(maxWidth: expands ? .infinity : nil)
                    .background {
                        if isSelected {
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(Color.white.opacity(0.14))
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(Color.white.opacity(0.20), lineWidth: 1)
                                )
                        } else if isHovered {
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(Color.white.opacity(0.05))
                        }
                    }
                }
                .buttonStyle(VigilSegmentPressStyle(reduceMotion: reduceMotion))
                .focusable(false)
                .focusEffectDisabled()
                .onHover { hovering in
                    hoveredOption = hovering ? option : (hoveredOption == option ? nil : hoveredOption)
                }
                .accessibilityValue(isSelected ? "已选中" : "")
            }
        }
        .padding(3)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(Color.black.opacity(0.30))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(Color.white.opacity(0.08), lineWidth: 1)
                )
        )
    }
}

private struct VigilSegmentPressStyle: ButtonStyle {
    let reduceMotion: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.97 : 1.0)
            .animation(
                reduceMotion ? .none : .spring(response: 0.18, dampingFraction: 0.82),
                value: configuration.isPressed
            )
    }
}

// MARK: - 交互操作按钮与两步恢复默认控件

enum VigilButtonTone {
    case primary
    case neutral
    case accent
    case emerald
    case destructive
}

struct VigilActionButton: View {
    let title: String
    var icon: String? = nil
    var tone: VigilButtonTone = .neutral
    var compact: Bool = false
    var iconRotationDegrees: Double = 0
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: compact ? 5 : 6) {
                if let icon {
                    Image(systemName: icon)
                        .font(compact ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.captionStrong)
                        .rotationEffect(.degrees(iconRotationDegrees))
                }
                Text(title)
                    .font(compact ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.controlStrong)
                    .lineLimit(1)
            }
            .foregroundStyle(foregroundColor)
            .padding(.horizontal, compact ? 9 : 12)
            .padding(.vertical, compact ? 5 : 7)
            .background(
                RoundedRectangle(cornerRadius: compact ? VigilSettingsRadius.inset : VigilSettingsRadius.control, style: .continuous)
                    .fill(backgroundColor)
                    .overlay(
                        RoundedRectangle(cornerRadius: compact ? VigilSettingsRadius.inset : VigilSettingsRadius.control, style: .continuous)
                            .stroke(borderColor, lineWidth: 1)
                    )
            )
        }
        .buttonStyle(VigilActionPressStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(.easeOut(duration: 0.14), value: isHovered)
    }

    private var foregroundColor: Color {
        switch tone {
        case .primary:
            return Color(agentPulseHex: 0x071018)
        case .neutral:
            return Color.white.opacity(isHovered ? 0.96 : 0.88)
        case .accent:
            return PulsePalette.sky
        case .emerald:
            return PulsePalette.emerald
        case .destructive:
            return PulsePalette.coral
        }
    }

    private var backgroundColor: Color {
        switch tone {
        case .primary:
            return PulsePalette.sky.opacity(isHovered ? 1.0 : 0.92)
        case .neutral:
            return Color.white.opacity(isHovered ? 0.12 : 0.07)
        case .accent:
            return PulsePalette.sky.opacity(isHovered ? 0.20 : 0.13)
        case .emerald:
            return PulsePalette.emerald.opacity(isHovered ? 0.20 : 0.14)
        case .destructive:
            return PulsePalette.coral.opacity(isHovered ? 0.20 : 0.12)
        }
    }

    private var borderColor: Color {
        switch tone {
        case .primary:
            return Color.white.opacity(isHovered ? 0.30 : 0.16)
        case .neutral:
            return Color.white.opacity(isHovered ? 0.20 : 0.12)
        case .accent:
            return PulsePalette.sky.opacity(isHovered ? 0.45 : 0.30)
        case .emerald:
            return PulsePalette.emerald.opacity(isHovered ? 0.48 : 0.32)
        case .destructive:
            return PulsePalette.coral.opacity(isHovered ? 0.56 : 0.36)
        }
    }
}

private struct VigilActionPressStyle: ButtonStyle {
    let reduceMotion: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.96 : 1.0)
            .animation(
                reduceMotion ? .none : .spring(response: 0.18, dampingFraction: 0.80),
                value: configuration.isPressed
            )
    }
}

/// 行内两步弹簧重置控件（禁止系统模态 Alert）。
struct VigilTwoStepResetControl: View {
    let onConfirmReset: () -> Void

    private enum Phase: Equatable {
        case idle
        case confirming
        case completed
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var phase: Phase = .idle
    @State private var autoCancelTask: Task<Void, Never>?

    var body: some View {
        HStack(spacing: 8) {
            switch phase {
            case .idle:
                VigilActionButton(
                    title: "恢复默认设置",
                    icon: "arrow.counterclockwise",
                    tone: .neutral
                ) {
                    enterConfirmingPhase()
                }
                .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.96)))

            case .confirming:
                HStack(spacing: 8) {
                    VigilActionButton(
                        title: "取消",
                        tone: .neutral
                    ) {
                        cancelConfirmingPhase()
                    }
                    VigilActionButton(
                        title: "确认恢复默认",
                        icon: "exclamationmark.arrow.circlepath",
                        tone: .destructive
                    ) {
                        performReset()
                    }
                }
                .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.95)))

            case .completed:
                HStack(spacing: 5) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(VigilSettingsTypography.controlStrong)
                    Text("已恢复默认配置")
                        .font(VigilSettingsTypography.controlStrong)
                }
                .foregroundStyle(PulsePalette.emerald)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(PulsePalette.emerald.opacity(0.14))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(PulsePalette.emerald.opacity(0.32), lineWidth: 1)
                        )
                )
                .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.96)))
            }
        }
        .animation(
            reduceMotion
                ? .easeOut(duration: 0.14)
                : .spring(response: 0.25, dampingFraction: 0.82),
            value: phase
        )
        .onDisappear {
            autoCancelTask?.cancel()
            autoCancelTask = nil
        }
    }

    private func enterConfirmingPhase() {
        autoCancelTask?.cancel()
        phase = .confirming
        autoCancelTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 3_500_000_000)
            guard !Task.isCancelled, phase == .confirming else { return }
            phase = .idle
        }
    }

    private func cancelConfirmingPhase() {
        autoCancelTask?.cancel()
        autoCancelTask = nil
        phase = .idle
    }

    private func performReset() {
        autoCancelTask?.cancel()
        onConfirmReset()
        phase = .completed
        autoCancelTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled, phase == .completed else { return }
            phase = .idle
        }
    }
}

/// 语义状态胶囊徽标（无外框柔底色 + 统一中英文光学高度）。
struct VigilStatusBadge: View {
    let title: String
    let tint: Color

    var body: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(tint)
                .frame(width: 5.5, height: 5.5)
            Text(title)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(tint)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .frame(minHeight: 21)
        .background(
            Capsule(style: .continuous)
                .fill(tint.opacity(0.14))
        )
        .fixedSize(horizontal: true, vertical: false)
    }
}

/// 无外框语义柔底标签（解决中英文胶囊光学高度不一与 1px 描边过密问题）。
struct VigilSoftTag: View {
    let title: String
    var tint: Color = Color.white.opacity(0.76)
    var fillOpacity: Double = 0.08
    var icon: String? = nil

    var body: some View {
        HStack(spacing: 4) {
            if let icon {
                Image(systemName: icon)
                    .font(VigilSettingsTypography.captionMedium)
            }
            Text(title)
                .font(VigilSettingsTypography.captionMedium)
                .lineLimit(1)
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .frame(minHeight: 20)
        .background(
            Capsule(style: .continuous)
                .fill(tint.opacity(fillOpacity))
        )
        .fixedSize(horizontal: true, vertical: false)
    }
}

/// 全设置窗口唯一统一的筛选胶囊原语（取代 4 套互相打架的选中态）。
struct VigilFilterPill: View {
    let title: String
    var count: Int? = nil
    var dotColor: Color? = nil
    let isSelected: Bool
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let dotColor {
                    Circle()
                        .fill(dotColor.opacity(isSelected ? 1.0 : 0.72))
                        .frame(width: 6, height: 6)
                }
                Text(title)
                    .font(isSelected ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.captionMedium)
                    .lineLimit(1)
                if let count {
                    Text("\(count)")
                        .font(isSelected ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(Color.white.opacity(isSelected ? 0.78 : 0.44))
                }
            }
            .foregroundStyle(
                Color.white.opacity(isSelected ? 0.96 : (isHovered ? 0.86 : 0.62))
            )
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .frame(minHeight: 24)
            .background(
                Capsule(style: .continuous)
                    .fill(
                        Color.white.opacity(isSelected ? 0.14 : (isHovered ? 0.08 : 0.04))
                    )
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(Color.white.opacity(isSelected ? 0.24 : 0.0), lineWidth: 1)
                    )
            )
        }
        .buttonStyle(VigilSegmentPressStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { isHovered = $0 }
        .animation(.easeOut(duration: 0.12), value: isHovered)
    }
}

/// 列表行尾无框轻量操作链接（替代重复出现的带边框「打开源文件」按钮墙）。
struct VigilGhostLinkButton: View {
    let title: String
    var icon: String? = "arrow.up.right.square"
    var tint: Color? = nil
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                if let icon {
                    Image(systemName: icon)
                        .font(VigilSettingsTypography.captionMedium)
                }
                Text(title)
                    .font(VigilSettingsTypography.captionMedium)
                    .lineLimit(1)
            }
            .foregroundStyle(
                tint?.opacity(isHovered ? 1.0 : 0.82)
                    ?? Color.white.opacity(isHovered ? 0.94 : 0.56)
            )
            .padding(.horizontal, 7)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(Color.white.opacity(isHovered ? 0.07 : 0.0))
            )
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { isHovered = $0 }
        .animation(.easeOut(duration: 0.12), value: isHovered)
    }
}

/// 统一折叠展开链接（替代各页重复定义的 DisclosureLink 与 Unicode ▴/▾）。
struct VigilDisclosureLink: View {
    let title: String
    let isExpanded: Bool
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Text(title)
                    .font(VigilSettingsTypography.captionMedium)
                    .lineLimit(1)
                Image(systemName: "chevron.right")
                    .font(VigilSettingsTypography.captionMedium)
                    .rotationEffect(.degrees(isExpanded ? 90 : 0))
            }
            .foregroundStyle(Color.white.opacity(isHovered ? 0.86 : 0.54))
            .padding(.horizontal, 4)
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { isHovered = $0 }
        .animation(.easeOut(duration: 0.14), value: isExpanded)
        .animation(.easeOut(duration: 0.12), value: isHovered)
    }
}
