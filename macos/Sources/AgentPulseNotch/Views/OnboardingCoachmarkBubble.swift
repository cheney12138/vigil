import SwiftUI
import AppKit

// ============================================================================
// OnboardingCoachmarkBubble — 首次展开 3 步微型暗色气泡引导
//
// macOS 26 避坑：全文件不使用 `.blur(...)` 与 `.compositingGroup()`；
// 使用单路径 `CoachmarkBubbleShape` 绘制无缝带尖角暗色卡片 + 描边 + 柔和阴影。
// ============================================================================

enum CoachmarkPointerEdge: Equatable {
    case none
    case topLeading(inset: CGFloat)
    case topTrailing(inset: CGFloat)

    var pointerHeight: CGFloat {
        switch self {
        case .none: return 0
        case .topLeading, .topTrailing: return 6
        }
    }
}

private struct CoachmarkBubbleShape: Shape {
    var cornerRadius: CGFloat = 10
    var pointerEdge: CoachmarkPointerEdge
    var pointerWidth: CGFloat = 12

    func path(in rect: CGRect) -> Path {
        guard rect.width > 2, rect.height > 2 else {
            return Path(rect)
        }

        let pointerH = pointerEdge.pointerHeight
        guard pointerH > 0 else {
            return RoundedRectangle(cornerRadius: cornerRadius, style: .continuous).path(in: rect)
        }

        let bodyTop = rect.minY + pointerH
        let bodyHeight = max(rect.height - pointerH, 2)
        let r = min(cornerRadius, rect.width / 2, bodyHeight / 2)
        let halfW = min(pointerWidth / 2, max(0, (rect.width - r * 2) / 2))
        let k: CGFloat = 0.5523

        let rawTipX: CGFloat
        switch pointerEdge {
        case .none:
            rawTipX = rect.midX
        case .topLeading(let inset):
            rawTipX = rect.minX + inset
        case .topTrailing(let inset):
            rawTipX = rect.maxX - inset
        }
        let minTipX = rect.minX + r + halfW + 2
        let maxTipX = rect.maxX - r - halfW - 2
        let tipX = min(max(rawTipX, minTipX), max(minTipX, maxTipX))

        var path = Path()
        path.move(to: CGPoint(x: rect.minX + r, y: bodyTop))

        // 顶部边缘 + 向上尖角
        path.addLine(to: CGPoint(x: tipX - halfW, y: bodyTop))
        path.addLine(to: CGPoint(x: tipX - 1.2, y: rect.minY + 1.2))
        path.addQuadCurve(
            to: CGPoint(x: tipX + 1.2, y: rect.minY + 1.2),
            control: CGPoint(x: tipX, y: rect.minY)
        )
        path.addLine(to: CGPoint(x: tipX + halfW, y: bodyTop))
        path.addLine(to: CGPoint(x: rect.maxX - r, y: bodyTop))

        // 右上角
        path.addCurve(
            to: CGPoint(x: rect.maxX, y: bodyTop + r),
            control1: CGPoint(x: rect.maxX - r * (1 - k), y: bodyTop),
            control2: CGPoint(x: rect.maxX, y: bodyTop + r * (1 - k))
        )

        // 右侧边 + 右下角
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - r))
        path.addCurve(
            to: CGPoint(x: rect.maxX - r, y: rect.maxY),
            control1: CGPoint(x: rect.maxX, y: rect.maxY - r * (1 - k)),
            control2: CGPoint(x: rect.maxX - r * (1 - k), y: rect.maxY)
        )

        // 底部边 + 左下角
        path.addLine(to: CGPoint(x: rect.minX + r, y: rect.maxY))
        path.addCurve(
            to: CGPoint(x: rect.minX, y: rect.maxY - r),
            control1: CGPoint(x: rect.minX + r * (1 - k), y: rect.maxY),
            control2: CGPoint(x: rect.minX, y: rect.maxY - r * (1 - k))
        )

        // 左侧边 + 左上角
        path.addLine(to: CGPoint(x: rect.minX, y: bodyTop + r))
        path.addCurve(
            to: CGPoint(x: rect.minX + r, y: bodyTop),
            control1: CGPoint(x: rect.minX, y: bodyTop + r * (1 - k)),
            control2: CGPoint(x: rect.minX + r * (1 - k), y: bodyTop)
        )

        path.closeSubpath()
        return path
    }
}

struct OnboardingCoachmarkBubble: View {
    let step: OnboardingGuideStep
    var pointerEdge: CoachmarkPointerEdge = .none
    let onSkip: () -> Void
    let onNext: () -> Void

    @State private var isNextHovered = false
    @State private var isSkipHovered = false

    private static let surfaceFill = Color(agentPulseHex: 0x161C28)

    private var bubbleShape: CoachmarkBubbleShape {
        CoachmarkBubbleShape(cornerRadius: 10, pointerEdge: pointerEdge)
    }

    private var nextButtonTitle: String {
        step.isLast
            ? "我知道了 (\(step.stepNumber)/\(step.totalSteps))"
            : "下一步 (\(step.stepNumber)/\(step.totalSteps))"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            // 标题行：图标 + 粗体短标题 + 步骤进度点
            HStack(alignment: .center, spacing: 6) {
                Image(systemName: step.icon)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(PulsePalette.sky)
                    .frame(width: 18, height: 18)
                    .background(
                        Circle()
                            .fill(PulsePalette.sky.opacity(0.16))
                    )

                Text(step.title)
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)

                Spacer(minLength: 6)

                HStack(spacing: 3.5) {
                    ForEach(OnboardingGuideStep.allCases) { item in
                        Circle()
                            .fill(
                                item == step
                                    ? PulsePalette.sky
                                    : Color.white.opacity(item.rawValue < step.rawValue ? 0.42 : 0.16)
                            )
                            .frame(width: 4.5, height: 4.5)
                    }
                }
            }

            if step == .keyboardShortcuts {
                shortcutKeycapRow
            }

            Text(step.message)
                .font(.system(size: 10.5, weight: .regular))
                .foregroundStyle(PulsePalette.bodyText)
                .lineSpacing(2)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)

            // 底部动作栏：左跳过 + 右主色胶囊
            HStack(alignment: .center, spacing: 8) {
                Button(action: onSkip) {
                    Text("跳过")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(
                            isSkipHovered
                                ? PulsePalette.primaryText
                                : PulsePalette.secondaryText
                        )
                        .padding(.vertical, 2)
                        .padding(.horizontal, 2)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .onHover { hovering in
                    withAnimation(.easeOut(duration: 0.12)) {
                        isSkipHovered = hovering
                    }
                    if hovering {
                        NSCursor.pointingHand.set()
                    } else {
                        NSCursor.arrow.set()
                    }
                }

                Spacer(minLength: 0)

                Button(action: onNext) {
                    Text(nextButtonTitle)
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(Color(agentPulseHex: 0x0A1018))
                        .padding(.horizontal, 11)
                        .padding(.vertical, 4.5)
                        .background(
                            Capsule(style: .continuous)
                                .fill(isNextHovered ? PulsePalette.sky : PulsePalette.sky.opacity(0.88))
                        )
                        .contentShape(Capsule(style: .continuous))
                }
                .buttonStyle(.plain)
                .onHover { hovering in
                    withAnimation(.easeOut(duration: 0.12)) {
                        isNextHovered = hovering
                    }
                    if hovering {
                        NSCursor.pointingHand.set()
                    } else {
                        NSCursor.arrow.set()
                    }
                }
            }
            .padding(.top, 1)
        }
        .padding(.top, 10 + pointerEdge.pointerHeight)
        .padding(.bottom, 10)
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            bubbleShape
                .fill(Self.surfaceFill)
                .shadow(color: .black.opacity(0.45), radius: 10, y: 4)
        )
        .overlay(
            bubbleShape
                .stroke(PulsePalette.sky.opacity(0.42), lineWidth: 1)
        )
        .onDisappear {
            if isNextHovered || isSkipHovered {
                isNextHovered = false
                isSkipHovered = false
                NSCursor.arrow.set()
            }
        }
    }

    private var shortcutKeycapRow: some View {
        HStack(spacing: 6) {
            shortcutPill(keys: "⌘⇧V", label: "呼出/收起")
            shortcutPill(keys: "⌘⇧A / D", label: "批准/拒绝")
            shortcutPill(keys: "⌘⇧J", label: "回窗口")
            Spacer(minLength: 0)
        }
    }

    private func shortcutPill(keys: String, label: String) -> some View {
        HStack(spacing: 4) {
            Text(keys)
                .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(PulsePalette.sky)
                .padding(.horizontal, 5)
                .padding(.vertical, 2)
                .background(
                    RoundedRectangle(cornerRadius: 4.5, style: .continuous)
                        .fill(PulsePalette.sky.opacity(0.14))
                )
            Text(label)
                .font(.system(size: 9.5, weight: .medium))
                .foregroundStyle(PulsePalette.secondaryText)
        }
    }
}
