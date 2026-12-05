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

    static let groupBorder = Color.white.opacity(0.08)
    static let rowDivider = Color.white.opacity(0.06)
    static let sectionDivider = Color.white.opacity(0.08)

    static let pageTitle = Color.white.opacity(0.96)
    static let pageSubtitle = Color.white.opacity(0.66)
    static let sectionTitle = Color.white.opacity(0.76)
    static let rowTitle = Color.white.opacity(0.95)
    static let rowDescription = Color.white.opacity(0.64)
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
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(VigilSettingsTheme.sectionTitle)
                .padding(.top, isFirst ? 18 : 22)
                .padding(.bottom, 8)
                .padding(.horizontal, 2)

            VStack(spacing: 0) {
                content()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(VigilSettingsTheme.groupBackground)
            )
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
            )
        }
    }
}

struct VigilSettingsDivider: View {
    var body: some View {
        Rectangle()
            .fill(VigilSettingsTheme.rowDivider)
            .frame(height: 1)
            .padding(.leading, 16)
    }
}

struct VigilSettingsRow<Control: View, Footer: View>: View {
    let title: String
    let description: String
    @ViewBuilder let control: () -> Control
    @ViewBuilder let footer: () -> Footer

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
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(description)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineSpacing(2.5)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                control()
                    .layoutPriority(1)
            }

            footer()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
    }
}

struct VigilSettingsStackedRow<TrailingHeader: View, Control: View, Footer: View>: View {
    let title: String
    let description: String
    @ViewBuilder let trailingHeader: () -> TrailingHeader
    @ViewBuilder let control: () -> Control
    @ViewBuilder let footer: () -> Footer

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
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                Spacer(minLength: 0)
                trailingHeader()
            }

            Text(description)
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineSpacing(2.5)
                .fixedSize(horizontal: false, vertical: true)

            control()

            footer()
        }
        .padding(.horizontal, 16)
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
                .shadow(color: .black.opacity(0.35), radius: 2, x: 0, y: 1)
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
    var expands: Bool = true
    let onSelect: (Option) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hoveredOption: Option?

    var body: some View {
        HStack(spacing: 2) {
            ForEach(options, id: \.self) { option in
                let isSelected = option == selection
                let isHovered = hoveredOption == option

                Button {
                    onSelect(option)
                } label: {
                    Text(titleForOption(option))
                        .font(.system(size: 12, weight: isSelected ? .semibold : .medium))
                        .foregroundStyle(
                            Color.white.opacity(isSelected ? 0.96 : (isHovered ? 0.85 : 0.64))
                        )
                        .lineLimit(1)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .frame(maxWidth: expands ? .infinity : nil)
                        .background {
                            if isSelected {
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.white.opacity(0.13))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            .stroke(Color.white.opacity(0.18), lineWidth: 1)
                                    )
                                    .shadow(color: .black.opacity(0.28), radius: 2, x: 0, y: 1)
                            } else if isHovered {
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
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
            RoundedRectangle(cornerRadius: 8.5, style: .continuous)
                .fill(Color.black.opacity(0.32))
                .overlay(
                    RoundedRectangle(cornerRadius: 8.5, style: .continuous)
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
    var iconRotationDegrees: Double = 0
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if let icon {
                    Image(systemName: icon)
                        .font(.system(size: 11.5, weight: .semibold))
                        .rotationEffect(.degrees(iconRotationDegrees))
                }
                Text(title)
                    .font(.system(size: 12, weight: .semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(foregroundColor)
            .padding(.horizontal, 12)
            .padding(.vertical, 6.5)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(backgroundColor)
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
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
                        .font(.system(size: 12, weight: .semibold))
                    Text("已恢复默认配置")
                        .font(.system(size: 12, weight: .semibold))
                }
                .foregroundStyle(PulsePalette.emerald)
                .padding(.horizontal, 12)
                .padding(.vertical, 6.5)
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

/// 语义状态胶囊徽标（例如「已开启」/「待开启」）。
struct VigilStatusBadge: View {
    let title: String
    let tint: Color

    var body: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(tint)
                .frame(width: 6, height: 6)
            Text(title)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(tint)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(
            Capsule(style: .continuous)
                .fill(tint.opacity(0.13))
                .overlay(
                    Capsule(style: .continuous)
                        .stroke(tint.opacity(0.28), lineWidth: 1)
                )
        )
        .fixedSize(horizontal: true, vertical: false)
    }
}
