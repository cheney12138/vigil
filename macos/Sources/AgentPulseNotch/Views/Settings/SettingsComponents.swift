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
    /// 浮层弹窗（Popover）抬升底色，与卡片 `#161B25` 拉开明确层次避免融底。
    static let popoverBackground = Color(agentPulseHex: 0x1E2534)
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
    /// 清晰明确的中文区块主标题亮度（高于卡片内行标题，避免主次倒挂）。
    static let sectionTitle = Color.white.opacity(0.92)
    /// 卡片内部子分组与小字段眉标（保持 >=4.5:1 清晰可读但不抢主标题焦点）。
    static let subsectionTitle = Color.white.opacity(0.58)
    /// 卡片唯一第一焦点标题亮度。
    static let cardTitle = Color.white.opacity(0.96)
    /// 卡片内设置行标题亮度（略低于区块标题 0.92，形成清晰阶梯）。
    static let rowTitle = Color.white.opacity(0.86)
    /// 折叠子行 / 从属条目标题亮度。
    static let rowTitleMuted = Color.white.opacity(0.76)
    /// 卡片核心副标题/痛点句（克制高于普通描述，严禁 >0.75 反超标题/分组头）。
    static let bodyEmphasis = Color.white.opacity(0.72)
    static let rowDescription = Color.white.opacity(0.58)
    static let metaText = Color.white.opacity(0.50)
    /// 规则列表行内正则的退后亮度（保留可核对性，但不与人话标题/标签抢焦点）。
    static let regexText = Color.white.opacity(0.48)

    static let sidebarWidth: CGFloat = 208
    static let contentMaxWidth: CGFloat = 1120
    static let proseMaxWidth: CGFloat = 600
}

/// 全设置窗口统一动效 Token（取代 14 套散落 spring / easeOut 参数）。
enum VigilSettingsMotion {
    static let hover: Animation = .easeOut(duration: 0.14)
    static let press: Animation = .spring(response: 0.18, dampingFraction: 0.84)
    static let toggle: Animation = .spring(response: 0.22, dampingFraction: 0.82)
    static let stateChange: Animation = .spring(response: 0.24, dampingFraction: 0.86)
}

/// 全设置窗口统一数值与时间格式器（归一 4 套并行 Token / 时间格式）。
enum VigilSettingsFormat {
    static func tokens(_ value: Int, approximate: Bool = false) -> String {
        let count = max(0, value)
        let prefix = approximate ? "~" : ""
        if count >= 1_000_000_000 {
            return String(format: "%@%.1fB tok", prefix, Double(count) / 1_000_000_000.0)
        }
        if count >= 1_000_000 {
            return String(format: "%@%.1fM tok", prefix, Double(count) / 1_000_000.0)
        }
        if count >= 1_000 {
            return String(format: "%@%.1fk tok", prefix, Double(count) / 1_000.0)
        }
        return "\(prefix)\(count) tok"
    }

    static func shortDateTime(_ epochMs: Int64) -> String {
        guard epochMs > 0 else { return "--" }
        return shortDateTime(Date(timeIntervalSince1970: TimeInterval(epochMs) / 1000.0))
    }

    static func shortDateTime(_ date: Date) -> String {
        let components = Calendar.current.dateComponents([.month, .day, .hour, .minute], from: date)
        guard let month = components.month,
              let day = components.day,
              let hour = components.hour,
              let minute = components.minute else {
            return "--"
        }
        return String(format: "%02d-%02d %02d:%02d", month, day, hour, minute)
    }
}

private struct VigilInputSurfaceModifier: ViewModifier {
    let isFocused: Bool
    let cornerRadius: CGFloat

    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(Color.black.opacity(0.28))
                    .overlay(
                        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                            .stroke(Color.white.opacity(isFocused ? 0.26 : 0.10), lineWidth: 1)
                    )
            )
    }
}

extension View {
    func vigilInputSurface(
        isFocused: Bool = false,
        cornerRadius: CGFloat = VigilSettingsRadius.control
    ) -> some View {
        modifier(VigilInputSurfaceModifier(isFocused: isFocused, cornerRadius: cornerRadius))
    }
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
    /// 中文分组主标题：14pt .semibold + 0.92 亮白 + 上大下小留白（28/10），明确压住 13pt 行标题。
    static let sectionTitle = Font.system(size: 14, weight: .semibold)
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

// MARK: - 页面头部模板与布局容器原语

struct SettingsPageHeader<Banner: View>: View {
    let title: String
    let subtitle: String?
    private let hasBanner: Bool
    @ViewBuilder let banner: () -> Banner

    init(
        title: String,
        subtitle: String? = nil,
        @ViewBuilder banner: @escaping () -> Banner
    ) {
        self.title = title
        self.subtitle = subtitle
        self.hasBanner = true
        self.banner = banner
    }

    fileprivate init(
        title: String,
        subtitle: String?,
        hasBanner: Bool,
        @ViewBuilder banner: @escaping () -> Banner
    ) {
        self.title = title
        self.subtitle = subtitle
        self.hasBanner = hasBanner
        self.banner = banner
    }

    private var trimmedSubtitle: String? {
        guard let subtitle else { return nil }
        let trimmed = subtitle.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let trimmedSubtitle {
                Text(title)
                    .font(VigilSettingsTypography.pageTitle)
                    .foregroundStyle(VigilSettingsTheme.pageTitle)

                Text(trimmedSubtitle)
                    .font(VigilSettingsTypography.pageSubtitle)
                    .foregroundStyle(VigilSettingsTheme.pageSubtitle)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: VigilSettingsTheme.proseMaxWidth, alignment: .leading)
                    .padding(.top, 6)
                    .padding(.bottom, hasBanner ? 18 : 8)
            } else {
                Text(title)
                    .font(VigilSettingsTypography.pageTitle)
                    .foregroundStyle(VigilSettingsTheme.pageTitle)
                    .padding(.bottom, hasBanner ? 14 : 6)
            }

            if hasBanner {
                banner()
                    .padding(.bottom, 4)
            }
        }
    }
}

extension SettingsPageHeader where Banner == EmptyView {
    init(title: String, subtitle: String? = nil) {
        self.init(title: title, subtitle: subtitle, hasBanner: false) {
            EmptyView()
        }
    }
}

struct VigilSettingsSection<Content: View>: View {
    let title: String
    let summary: String?
    let isFirst: Bool
    @ViewBuilder let content: () -> Content

    init(
        _ title: String,
        summary: String? = nil,
        isFirst: Bool = false,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.title = title
        self.summary = summary
        self.isFirst = isFirst
        self.content = content
    }

    var body: some View {
        let trimmedSummary = summary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        return VStack(alignment: .leading, spacing: 0) {
            if !trimmedSummary.isEmpty {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(title)
                        .font(VigilSettingsTypography.sectionTitle)
                        .foregroundStyle(VigilSettingsTheme.sectionTitle)

                    Spacer(minLength: 8)

                    Text(trimmedSummary)
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                }
                .padding(.top, isFirst ? 20 : 28)
                .padding(.bottom, 10)
                .padding(.horizontal, 2)
            } else {
                Text(title)
                    .font(VigilSettingsTypography.sectionTitle)
                    .foregroundStyle(VigilSettingsTheme.sectionTitle)
                    .padding(.top, isFirst ? 20 : 28)
                    .padding(.bottom, 10)
                    .padding(.horizontal, 2)
            }

            VStack(spacing: 0) {
                content()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                    .fill(VigilSettingsTheme.groupBackground)
            )
            .overlay(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                    .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
            )
        }
    }
}

/// 统一渐进式默认折叠收纳区块（零外层高度弹簧、仅局部箭头旋转与悬停动效）。
struct VigilCollapsibleSection<Content: View>: View {
    let title: String
    let summary: String?
    let badge: String?
    let badgeTint: Color
    let isFirst: Bool
    let topPadding: CGFloat?
    private let externalExpanded: Binding<Bool>?
    @ViewBuilder let content: () -> Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var internalExpanded: Bool

    init(
        _ title: String,
        summary: String? = nil,
        badge: String? = nil,
        badgeTint: Color = Color.white.opacity(0.76),
        isFirst: Bool = false,
        topPadding: CGFloat? = nil,
        defaultExpanded: Bool = false,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.title = title
        self.summary = summary
        self.badge = badge
        self.badgeTint = badgeTint
        self.isFirst = isFirst
        self.topPadding = topPadding
        self.externalExpanded = nil
        self._internalExpanded = State(initialValue: defaultExpanded)
        self.content = content
    }

    init(
        _ title: String,
        summary: String? = nil,
        badge: String? = nil,
        badgeTint: Color = Color.white.opacity(0.76),
        isFirst: Bool = false,
        topPadding: CGFloat? = nil,
        isExpanded: Binding<Bool>,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.title = title
        self.summary = summary
        self.badge = badge
        self.badgeTint = badgeTint
        self.isFirst = isFirst
        self.topPadding = topPadding
        self.externalExpanded = isExpanded
        self._internalExpanded = State(initialValue: isExpanded.wrappedValue)
        self.content = content
    }

    private var effectiveExpanded: Bool {
        externalExpanded?.wrappedValue ?? internalExpanded
    }

    private var trimmedSummary: String? {
        guard let summary else { return nil }
        let trimmed = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private var trimmedBadge: String? {
        guard let badge else { return nil }
        let trimmed = badge.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func toggleExpanded() {
        if let externalExpanded {
            externalExpanded.wrappedValue.toggle()
        } else {
            internalExpanded.toggle()
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(spacing: 0) {
                VigilCollapsibleHeaderButton(
                    title: title,
                    summary: trimmedSummary,
                    badge: trimmedBadge,
                    badgeTint: badgeTint,
                    isExpanded: effectiveExpanded,
                    reduceMotion: reduceMotion,
                    action: toggleExpanded
                )

                if effectiveExpanded {
                    VigilSettingsDivider()
                    VStack(spacing: 0) {
                        content()
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                    .fill(VigilSettingsTheme.groupBackground)
            )
            .overlay(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                    .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
            )
        }
        .padding(.top, topPadding ?? (isFirst ? 16 : 20))
    }
}

/// 隔离折叠区标题栏悬停状态，避免鼠标划过已展开区标题时重绘大体积 `content()`。
private struct VigilCollapsibleHeaderButton: View {
    let title: String
    let summary: String?
    let badge: String?
    let badgeTint: Color
    let isExpanded: Bool
    let reduceMotion: Bool
    let action: () -> Void

    @State private var isHovered: Bool = false

    var body: some View {
        Button(action: action) {
            HStack(alignment: .center, spacing: 10) {
                HStack(alignment: .center, spacing: 8) {
                    Text(title)
                        .font(VigilSettingsTypography.sectionTitle)
                        .foregroundStyle(VigilSettingsTheme.sectionTitle)
                        .lineLimit(1)

                    if let badge {
                        VigilSoftTag(title: badge, tint: badgeTint, fillOpacity: 0.14)
                    }
                }

                Spacer(minLength: 8)

                if !isExpanded, let summary {
                    Text(summary)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Image(systemName: "chevron.down")
                    .font(VigilSettingsTypography.captionStrong)
                    .rotationEffect(.degrees(isExpanded ? 180 : 0))
                    .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isExpanded)
                    .foregroundStyle(
                        isExpanded
                            ? Color.white.opacity(isHovered ? 0.90 : 0.66)
                            : Color.white.opacity(isHovered ? 0.96 : 0.78)
                    )
                    .frame(width: 24, height: 24)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .fill(
                                Color.white.opacity(
                                    isExpanded
                                        ? (isHovered ? 0.08 : 0.04)
                                        : (isHovered ? 0.12 : 0.065)
                                )
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .stroke(
                                        Color.white.opacity(
                                            isExpanded
                                                ? (isHovered ? 0.15 : 0.07)
                                                : (isHovered ? 0.20 : 0.10)
                                        ),
                                        lineWidth: 1
                                    )
                            )
                    )
                    .fixedSize()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .background(
                UnevenRoundedRectangle(
                    topLeadingRadius: VigilSettingsRadius.card,
                    bottomLeadingRadius: isExpanded ? 0 : VigilSettingsRadius.card,
                    bottomTrailingRadius: isExpanded ? 0 : VigilSettingsRadius.card,
                    topTrailingRadius: VigilSettingsRadius.card,
                    style: .continuous
                )
                .fill(Color.white.opacity(isHovered ? 0.04 : 0.0))
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { isHovered = $0 }
        .accessibilityElement(children: .combine)
        .accessibilityValue(isExpanded ? "已展开" : "已收起")
        .accessibilityAddTraits(.isButton)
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
    let description: String?
    let tooltip: String?
    @ViewBuilder let control: () -> Control
    @ViewBuilder let footer: () -> Footer

    @Environment(\.vigilIsSubRow) private var isSubRow

    init(
        title: String,
        description: String? = nil,
        tooltip: String? = nil,
        @ViewBuilder control: @escaping () -> Control,
        @ViewBuilder footer: @escaping () -> Footer = { EmptyView() }
    ) {
        self.title = title
        self.description = description
        self.tooltip = tooltip
        self.control = control
        self.footer = footer
    }

    private var trimmedDescription: String? {
        guard let description else { return nil }
        let trimmed = description.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private var trimmedTooltip: String? {
        guard let tooltip else { return nil }
        let trimmed = tooltip.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    @ViewBuilder
    private var labelColumn: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let trimmedTooltip {
                HStack(alignment: .center, spacing: 5) {
                    Text(title)
                        .font(isSubRow ? VigilSettingsTypography.control : VigilSettingsTypography.rowTitle)
                        .foregroundStyle(isSubRow ? VigilSettingsTheme.rowTitleMuted : VigilSettingsTheme.rowTitle)
                        .fixedSize(horizontal: false, vertical: true)
                    VigilSettingsInfoTipButton(text: trimmedTooltip)
                }
            } else {
                Text(title)
                    .font(isSubRow ? VigilSettingsTypography.control : VigilSettingsTypography.rowTitle)
                    .foregroundStyle(isSubRow ? VigilSettingsTheme.rowTitleMuted : VigilSettingsTheme.rowTitle)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let trimmedDescription {
                Text(trimmedDescription)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: VigilSettingsTheme.proseMaxWidth, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 16) {
                labelColumn

                control()
                    .layoutPriority(1)
            }

            footer()
        }
        .padding(.leading, isSubRow ? 28 : 16)
        .padding(.trailing, 16)
        .padding(.vertical, trimmedDescription == nil ? 10 : 12)
    }
}

struct VigilSettingsStackedRow<TrailingHeader: View, Control: View, Footer: View>: View {
    let title: String
    let description: String?
    let tooltip: String?
    @ViewBuilder let trailingHeader: () -> TrailingHeader
    @ViewBuilder let control: () -> Control
    @ViewBuilder let footer: () -> Footer

    @Environment(\.vigilIsSubRow) private var isSubRow

    init(
        title: String,
        description: String? = nil,
        tooltip: String? = nil,
        @ViewBuilder trailingHeader: @escaping () -> TrailingHeader = { EmptyView() },
        @ViewBuilder control: @escaping () -> Control,
        @ViewBuilder footer: @escaping () -> Footer = { EmptyView() }
    ) {
        self.title = title
        self.description = description
        self.tooltip = tooltip
        self.trailingHeader = trailingHeader
        self.control = control
        self.footer = footer
    }

    private var trimmedDescription: String? {
        guard let description else { return nil }
        let trimmed = description.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private var trimmedTooltip: String? {
        guard let tooltip else { return nil }
        let trimmed = tooltip.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    @ViewBuilder
    private var titleLabel: some View {
        if let trimmedTooltip {
            HStack(alignment: .center, spacing: 5) {
                Text(title)
                    .font(isSubRow ? VigilSettingsTypography.control : VigilSettingsTypography.rowTitle)
                    .foregroundStyle(isSubRow ? VigilSettingsTheme.rowTitleMuted : VigilSettingsTheme.rowTitle)
                VigilSettingsInfoTipButton(text: trimmedTooltip)
            }
        } else {
            Text(title)
                .font(isSubRow ? VigilSettingsTypography.control : VigilSettingsTypography.rowTitle)
                .foregroundStyle(isSubRow ? VigilSettingsTheme.rowTitleMuted : VigilSettingsTheme.rowTitle)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: trimmedDescription == nil ? 10 : 12) {
            HStack(alignment: .center, spacing: 12) {
                titleLabel
                Spacer(minLength: 0)
                trailingHeader()
            }

            if let trimmedDescription {
                Text(trimmedDescription)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: VigilSettingsTheme.proseMaxWidth, alignment: .leading)
            }

            control()

            footer()
        }
        .padding(.leading, isSubRow ? 28 : 16)
        .padding(.trailing, 16)
        .padding(.vertical, 12)
    }
}

/// 可悬停、可点击的设置项说明浮层触发器：替代在滚动设置页里无反应的静态 `.help` 图标。
struct VigilSettingsInfoTipButton: View {
    let text: String
    var compact: Bool = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false
    @State private var isPopoverPresented = false
    @State private var isPinnedByClick = false
    @State private var hoverTask: Task<Void, Never>?

    var body: some View {
        Button {
            hoverTask?.cancel()
            hoverTask = nil
            if isPopoverPresented && isPinnedByClick {
                isPinnedByClick = false
                isPopoverPresented = false
            } else {
                isPinnedByClick = true
                isPopoverPresented = true
            }
        } label: {
            Image(systemName: isPopoverPresented ? "info.circle.fill" : "info.circle")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(Color.white.opacity(isHovered || isPopoverPresented ? 0.88 : 0.42))
                .frame(width: compact ? 15 : 18, height: compact ? 15 : 18)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .accessibilityLabel("查看说明")
        .accessibilityHint(text)
        .onHover { hovering in
            isHovered = hovering
            hoverTask?.cancel()
            hoverTask = nil
            if hovering {
                guard !isPopoverPresented else { return }
                hoverTask = Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 240_000_000)
                    guard !Task.isCancelled, isHovered else { return }
                    isPopoverPresented = true
                }
            } else if !isPinnedByClick {
                hoverTask = Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 140_000_000)
                    guard !Task.isCancelled, !isHovered, !isPinnedByClick else { return }
                    isPopoverPresented = false
                }
            }
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isHovered)
        .popover(
            isPresented: Binding(
                get: { isPopoverPresented },
                set: { next in
                    isPopoverPresented = next
                    if !next {
                        isPinnedByClick = false
                    }
                }
            ),
            arrowEdge: .top
        ) {
            Text(text)
                .font(VigilSettingsTypography.body)
                .foregroundStyle(Color.white.opacity(0.88))
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 260, alignment: .leading)
                .padding(12)
                .background(VigilSettingsTheme.popoverBackground)
        }
        .onDisappear {
            hoverTask?.cancel()
            hoverTask = nil
        }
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

/// 统一 L2 卡片内按需展开行：默认收起，点击无外层高度动画（macOS ScrollView 稳定红线）。
struct VigilDisclosureRow<Content: View>: View {
    let title: String
    let summary: String
    let summaryTint: Color
    let defaultExpanded: Bool
    private let externalExpanded: Binding<Bool>?
    @ViewBuilder let content: () -> Content

    @State private var internalExpanded: Bool
    @State private var isHovered: Bool = false

    init(
        title: String,
        summary: String,
        summaryTint: Color = VigilSettingsTheme.rowDescription,
        defaultExpanded: Bool = false,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.title = title
        self.summary = summary
        self.summaryTint = summaryTint
        self.defaultExpanded = defaultExpanded
        self.externalExpanded = nil
        self._internalExpanded = State(initialValue: defaultExpanded)
        self.content = content
    }

    init(
        title: String,
        summary: String,
        summaryTint: Color = VigilSettingsTheme.rowDescription,
        isExpanded: Binding<Bool>,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.title = title
        self.summary = summary
        self.summaryTint = summaryTint
        self.defaultExpanded = isExpanded.wrappedValue
        self.externalExpanded = isExpanded
        self._internalExpanded = State(initialValue: isExpanded.wrappedValue)
        self.content = content
    }

    private var effectiveExpanded: Bool {
        externalExpanded?.wrappedValue ?? internalExpanded
    }

    private func toggleExpanded() {
        if let externalExpanded {
            externalExpanded.wrappedValue.toggle()
        } else {
            internalExpanded.toggle()
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: toggleExpanded) {
                HStack(alignment: .center, spacing: 12) {
                    Text(title)
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)

                    Spacer(minLength: 8)

                    if !summary.isEmpty {
                        Text(summary)
                            .font(VigilSettingsTypography.captionMedium)
                            .monospacedDigit()
                            .foregroundStyle(summaryTint)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    Image(systemName: effectiveExpanded ? "chevron.down" : "chevron.right")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(Color.white.opacity(isHovered ? 0.86 : 0.48))
                        .frame(width: 14, alignment: .center)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .background(Color.white.opacity(isHovered ? 0.032 : 0.0))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .onHover { isHovered = $0 }
            .accessibilityElement(children: .combine)
            .accessibilityValue(effectiveExpanded ? "已展开" : "已收起")
            .accessibilityAddTraits(.isButton)

            if effectiveExpanded {
                VigilSettingsDivider()
                VStack(alignment: .leading, spacing: 0) {
                    content()
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(VigilSettingsTheme.insetSurface)
            }
        }
    }
}

// MARK: - 自定义物理弹簧拨杆开关

enum VigilToggleSize: Sendable {
    case regular
    case compact
}

struct VigilAnimatedToggle: View {
    let isOn: Bool
    let accessibilityTitle: String
    var isDisabled: Bool = false
    var size: VigilToggleSize = .regular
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
                size: size,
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
    let size: VigilToggleSize
    let reduceMotion: Bool

    private var trackWidth: CGFloat { size == .compact ? 30 : 42 }
    private var trackHeight: CGFloat { size == .compact ? 17 : 24 }
    private var thumbBaseDiameter: CGFloat { size == .compact ? 13 : 18 }
    private var thumbPressedWidth: CGFloat { size == .compact ? 15 : 21 }
    private var horizontalPadding: CGFloat { size == .compact ? 2 : 3 }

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
                .padding(.horizontal, horizontalPadding)
        }
        .opacity(isDisabled ? 0.55 : 1.0)
        .contentShape(Capsule(style: .continuous))
        .animation(
            reduceMotion
                ? .easeOut(duration: 0.12)
                : VigilSettingsMotion.toggle,
            value: isOn
        )
        .animation(
            reduceMotion
                ? .easeOut(duration: 0.10)
                : VigilSettingsMotion.press,
            value: configuration.isPressed
        )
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
                                .font(VigilSettingsTypography.captionStrong)
                                .monospacedDigit()
                                .foregroundStyle(isSelected ? PulsePalette.primaryText : badgeTint)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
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
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .frame(maxWidth: expands ? .infinity : nil)
                    .background {
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .fill(Color.white.opacity(isSelected ? 0.14 : (isHovered ? 0.05 : 0.0)))
                            .overlay(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .stroke(Color.white.opacity(isSelected ? 0.20 : 0.0), lineWidth: 1)
                            )
                    }
                    .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isHovered)
                    .animation(reduceMotion ? nil : VigilSettingsMotion.stateChange, value: isSelected)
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
        .padding(2)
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
                reduceMotion ? nil : .spring(response: 0.18, dampingFraction: 0.82),
                value: configuration.isPressed
            )
    }
}

struct VigilSubtlePressButtonStyle: ButtonStyle {
    let reduceMotion: Bool

    init(reduceMotion: Bool = false) {
        self.reduceMotion = reduceMotion
    }

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.98 : 1.0)
            .animation(
                reduceMotion ? nil : VigilSettingsMotion.press,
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
    var hoverEnabled: Bool = true
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    var body: some View {
        let baseButton = Button(action: action) {
            HStack(spacing: compact ? 4 : 6) {
                if let icon {
                    Image(systemName: icon)
                        .font(VigilSettingsTypography.captionStrong)
                        .rotationEffect(.degrees(iconRotationDegrees))
                }
                Text(title)
                    .font(compact ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.controlStrong)
                    .lineLimit(1)
            }
            .foregroundStyle(foregroundColor)
            .padding(.horizontal, compact ? 8 : 12)
            .padding(.vertical, compact ? 4 : 8)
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

        if hoverEnabled {
            baseButton.onHover { hovering in
                isHovered = hovering
            }
        } else {
            baseButton
        }
    }

    private var foregroundColor: Color {
        switch tone {
        case .primary:
            return Color(agentPulseHex: 0x0B0D12)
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
            return Color.white.opacity(isHovered ? 1.0 : 0.92)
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
            return Color.white.opacity(isHovered ? 0.28 : 0.16)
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
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(PulsePalette.emerald.opacity(0.14))
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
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
        HStack(spacing: 6) {
            Circle()
                .fill(tint)
                .frame(width: 6, height: 6)
            Text(title)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(tint)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 2)
        .frame(minHeight: 20)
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
        .padding(.horizontal, 8)
        .padding(.vertical, 2)
        .frame(minHeight: 20)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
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
    var icon: String? = nil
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
                } else if let icon {
                    Image(systemName: icon)
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(Color.white.opacity(isSelected ? 0.88 : 0.50))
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
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(
                        Color.white.opacity(isSelected ? 0.14 : (isHovered ? 0.08 : 0.04))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(Color.white.opacity(isSelected ? 0.24 : 0.0), lineWidth: 1)
                    )
            )
        }
        .buttonStyle(VigilSegmentPressStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { isHovered = $0 }
    }
}

/// 列表行尾无框轻量操作链接（替代重复出现的带边框「打开源文件」按钮墙）。
struct VigilGhostLinkButton: View {
    let title: String
    var icon: String? = "arrow.up.right.square"
    var trailingIcon: String? = nil
    var tint: Color? = nil
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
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
                if let trailingIcon {
                    Image(systemName: trailingIcon)
                        .font(VigilSettingsTypography.captionMedium)
                }
            }
            .foregroundStyle(
                tint?.opacity(isHovered ? 1.0 : 0.82)
                    ?? Color.white.opacity(isHovered ? 0.94 : 0.56)
            )
            .padding(.horizontal, 8)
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
    }
}

/// 统一折叠展开链接（替代各页重复定义的 DisclosureLink 与 Unicode ▴/▾）。
struct VigilDisclosureLink: View {
    let title: String
    let isExpanded: Bool
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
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
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isExpanded)
    }
}
