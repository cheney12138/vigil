import SwiftUI

/// 24×24 归一化极简终端图标（`>_` 轮廓），用于 Bash / 命令 / 验证节点。
struct VigilTerminalSquareShape: Shape {
    func path(in rect: CGRect) -> Path {
        let scale = min(rect.width, rect.height) / 24.0
        guard scale > 0 else { return Path() }
        let dx = rect.minX + (rect.width - 24.0 * scale) * 0.5
        let dy = rect.minY + (rect.height - 24.0 * scale) * 0.5

        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: dx + x * scale, y: dy + y * scale)
        }

        var path = Path()
        path.addRoundedRect(
            in: CGRect(
                x: dx + 3.0 * scale,
                y: dy + 3.2 * scale,
                width: 18.0 * scale,
                height: 17.6 * scale
            ),
            cornerSize: CGSize(width: 3.2 * scale, height: 3.2 * scale)
        )

        // Chevron `>`
        path.move(to: p(7.2, 8.7))
        path.addLine(to: p(10.2, 11.3))
        path.addLine(to: p(7.2, 13.9))

        // Underscore `_`
        path.move(to: p(11.6, 15.1))
        path.addLine(to: p(16.5, 15.1))

        return path
    }
}

struct VigilBashIcon: View {
    var size: CGFloat = 13
    var color: Color = PulsePalette.emerald

    var body: some View {
        VigilTerminalSquareShape()
            .stroke(
                color,
                style: StrokeStyle(
                    lineWidth: max(1.05, size * (1.85 / 24.0)),
                    lineCap: .round,
                    lineJoin: .round
                )
            )
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// 24×24 归一化对称双半球大脑轮廓，用于思考 / 推理 / 规划节点。
struct VigilBrainShape: Shape {
    func path(in rect: CGRect) -> Path {
        let scale = min(rect.width, rect.height) / 24.0
        guard scale > 0 else { return Path() }
        let dx = rect.minX + (rect.width - 24.0 * scale) * 0.5
        let dy = rect.minY + (rect.height - 24.0 * scale) * 0.5

        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: dx + x * scale, y: dy + y * scale)
        }

        var path = Path()

        // Left hemisphere
        path.move(to: p(12, 5.4))
        path.addCurve(to: p(9.2, 3.4), control1: p(12, 3.9), control2: p(10.6, 3.1))
        path.addCurve(to: p(6.9, 6.5), control1: p(7.7, 3.7), control2: p(6.8, 5.0))
        path.addCurve(to: p(4.5, 10.1), control1: p(5.2, 6.8), control2: p(4.1, 8.4))
        path.addCurve(to: p(5.8, 11.9), control1: p(4.7, 10.9), control2: p(5.2, 11.5))
        path.addCurve(to: p(4.5, 15.8), control1: p(4.4, 12.6), control2: p(3.8, 14.3))
        path.addCurve(to: p(7.2, 17.6), control1: p(5.0, 16.9), control2: p(6.1, 17.5))
        path.addCurve(to: p(10.4, 20.1), control1: p(7.4, 19.3), control2: p(8.8, 20.4))
        path.addCurve(to: p(12, 18.3), control1: p(11.3, 19.9), control2: p(12, 19.2))

        // Right hemisphere (horizontal mirror: x -> 24 - x)
        path.move(to: p(12, 5.4))
        path.addCurve(to: p(14.8, 3.4), control1: p(12, 3.9), control2: p(13.4, 3.1))
        path.addCurve(to: p(17.1, 6.5), control1: p(16.3, 3.7), control2: p(17.2, 5.0))
        path.addCurve(to: p(19.5, 10.1), control1: p(18.8, 6.8), control2: p(19.9, 8.4))
        path.addCurve(to: p(18.2, 11.9), control1: p(19.3, 10.9), control2: p(18.8, 11.5))
        path.addCurve(to: p(19.5, 15.8), control1: p(19.6, 12.6), control2: p(20.2, 14.3))
        path.addCurve(to: p(16.8, 17.6), control1: p(19.0, 16.9), control2: p(17.9, 17.5))
        path.addCurve(to: p(13.6, 20.1), control1: p(16.6, 19.3), control2: p(15.2, 20.4))
        path.addCurve(to: p(12, 18.3), control1: p(12.7, 19.9), control2: p(12, 19.2))

        // Midline stem
        path.move(to: p(12, 5.4))
        path.addLine(to: p(12, 18.3))

        // Upward central chevron rib
        path.move(to: p(9.3, 13.1))
        path.addCurve(to: p(12, 10.2), control1: p(10.4, 12.5), control2: p(11.4, 11.6))
        path.addCurve(to: p(14.7, 13.1), control1: p(12.6, 11.6), control2: p(13.6, 12.5))

        return path
    }
}

struct VigilBrainIcon: View {
    var size: CGFloat = 13
    var color: Color = PulsePalette.violet

    var body: some View {
        VigilBrainShape()
            .stroke(
                color,
                style: StrokeStyle(
                    lineWidth: max(1.05, size * (1.85 / 24.0)),
                    lineCap: .round,
                    lineJoin: .round
                )
            )
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// 24×24 归一化折角文档差异图标（带 `+` / `-`），用于文件编辑与代码交付摘要。
struct VigilFileDiffShape: Shape {
    func path(in rect: CGRect) -> Path {
        let scale = min(rect.width, rect.height) / 24.0
        guard scale > 0 else { return Path() }
        let dx = rect.minX + (rect.width - 24.0 * scale) * 0.5
        let dy = rect.minY + (rect.height - 24.0 * scale) * 0.5

        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: dx + x * scale, y: dy + y * scale)
        }

        let cornerRadius = 2.2 * scale
        var path = Path()

        // Outer folded-corner document contour around (5, 3.5)..(19, 20.5)
        path.move(to: p(7.2, 3.5))
        path.addLine(to: p(14.5, 3.5))
        path.addLine(to: p(19.0, 8.0))
        path.addLine(to: p(19.0, 18.3))
        path.addArc(tangent1End: p(19.0, 20.5), tangent2End: p(16.8, 20.5), radius: cornerRadius)
        path.addLine(to: p(7.2, 20.5))
        path.addArc(tangent1End: p(5.0, 20.5), tangent2End: p(5.0, 18.3), radius: cornerRadius)
        path.addLine(to: p(5.0, 5.7))
        path.addArc(tangent1End: p(5.0, 3.5), tangent2End: p(7.2, 3.5), radius: cornerRadius)
        path.closeSubpath()

        // Fold corner lines
        path.move(to: p(14.5, 3.5))
        path.addLine(to: p(14.5, 8.0))
        path.addLine(to: p(19.0, 8.0))

        // Plus mark
        path.move(to: p(9.5, 13.0))
        path.addLine(to: p(14.5, 13.0))
        path.move(to: p(12.0, 10.5))
        path.addLine(to: p(12.0, 15.5))

        // Minus mark
        path.move(to: p(9.5, 17.5))
        path.addLine(to: p(14.5, 17.5))

        return path
    }
}

struct VigilFileDiffIcon: View {
    var size: CGFloat = 12.5
    var color: Color = PulsePalette.bodyText

    var body: some View {
        VigilFileDiffShape()
            .stroke(
                color,
                style: StrokeStyle(
                    lineWidth: max(1.05, size * (1.85 / 24.0)),
                    lineCap: .round,
                    lineJoin: .round
                )
            )
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// 时间线步骤语义图标分类器（纯确定性，无任何阈值裁决）。
enum VigilStepGlyphKind: Equatable, Sendable {
    case brain
    case bash
    case fileDiff
    case alert
    case subagent

    private static let thinkingKeywords = ["思考", "推理", "规划", "复核", "分析"]
    private static let explicitCommandCues = [
        "运行", "执行", "编译", "测试", "构建",
        "npx", "npm", "pnpm", "yarn", "git ",
        "swift ", "mvn", "cargo", "pytest", "python",
        "bash", "sh ", "curl",
    ]

    static func looksLikeThinkingLabel(_ label: String) -> Bool {
        let lower = label.lowercased()
        let hasThinkingKeyword = thinkingKeywords.contains { lower.contains($0) }
        guard hasThinkingKeyword else { return false }
        return !explicitCommandCues.contains { lower.contains($0) }
    }

    static func resolve(for step: TurnTimelineStep) -> VigilStepGlyphKind {
        let kind = step.kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if kind == "alert" { return .alert }
        if kind == "thinking" { return .brain }
        if kind == "edit" { return .fileDiff }
        if kind == "subagent" { return .subagent }
        if kind == "command" || kind == "verify" {
            return looksLikeThinkingLabel(step.label) ? .brain : .bash
        }
        if looksLikeThinkingLabel(step.label) { return .brain }
        let lowerLabel = step.label.lowercased()
        if lowerLabel.contains("修改") || lowerLabel.contains("编辑") || lowerLabel.contains("写入") {
            return .fileDiff
        }
        return .bash
    }
}
