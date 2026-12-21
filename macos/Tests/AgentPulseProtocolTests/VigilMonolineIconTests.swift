import AppKit
import CoreGraphics
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class VigilMonolineIconTests: XCTestCase {

    func testStepGlyphKindResolution() {
        let thinkingStep = TurnTimelineStep(
            id: "step-thinking",
            ts: 1,
            kind: "thinking",
            label: "思考下一步实现",
            status: "running"
        )
        XCTAssertEqual(VigilStepGlyphKind.resolve(for: thinkingStep), .brain)

        let commandStep = TurnTimelineStep(
            id: "step-command",
            ts: 2,
            kind: "command",
            label: "swift test",
            status: "ok"
        )
        XCTAssertEqual(VigilStepGlyphKind.resolve(for: commandStep), .bash)

        let verifyStep = TurnTimelineStep(
            id: "step-verify",
            ts: 3,
            kind: "verify",
            label: "npm run typecheck",
            status: "ok"
        )
        XCTAssertEqual(VigilStepGlyphKind.resolve(for: verifyStep), .bash)

        let editStep = TurnTimelineStep(
            id: "step-edit",
            ts: 4,
            kind: "edit",
            label: "编辑 WaveCardView.swift",
            status: "ok"
        )
        XCTAssertEqual(VigilStepGlyphKind.resolve(for: editStep), .fileDiff)

        let alertStep = TurnTimelineStep(
            id: "step-alert",
            ts: 5,
            kind: "alert",
            label: "检测到编译告警",
            status: "fail"
        )
        XCTAssertEqual(VigilStepGlyphKind.resolve(for: alertStep), .alert)

        let subagentStep = TurnTimelineStep(
            id: "step-subagent",
            ts: 6,
            kind: "subagent",
            label: "派发子任务",
            status: "running"
        )
        XCTAssertEqual(VigilStepGlyphKind.resolve(for: subagentStep), .subagent)

        let thinkingLabeledCommand = TurnTimelineStep(
            id: "step-thinking-cmd",
            ts: 7,
            kind: "command",
            label: "分析模块依赖边界",
            status: "running"
        )
        XCTAssertEqual(VigilStepGlyphKind.resolve(for: thinkingLabeledCommand), .brain)

        let realCommandWithAnalyzeWord = TurnTimelineStep(
            id: "step-python-analyze",
            ts: 8,
            kind: "command",
            label: "执行 python3 analyze.py --分析依赖",
            status: "ok"
        )
        XCTAssertEqual(VigilStepGlyphKind.resolve(for: realCommandWithAnalyzeWord), .bash)

        let customEditFallback = TurnTimelineStep(
            id: "step-custom-edit",
            ts: 9,
            kind: "unknown",
            label: "修改配置文件",
            status: "ok"
        )
        XCTAssertEqual(VigilStepGlyphKind.resolve(for: customEditFallback), .fileDiff)
    }

    func testExternalTaskSubIssueLeadingIndicatorSuppressesIdleDots() {
        XCTAssertFalse(ExternalTaskRequirementStrip.showsLeadingIndicator(for: .localDone))
        XCTAssertFalse(ExternalTaskRequirementStrip.showsLeadingIndicator(for: .pending))
        XCTAssertTrue(
            ExternalTaskRequirementStrip.showsLeadingIndicator(
                for: .running(hasRedAlert: false, hasWaitingUser: false, hasWatchAlert: false)
            )
        )
        XCTAssertTrue(
            ExternalTaskRequirementStrip.showsLeadingIndicator(
                for: .running(hasRedAlert: true, hasWaitingUser: false, hasWatchAlert: false)
            )
        )
        XCTAssertTrue(ExternalTaskRequirementStrip.showsLeadingIndicator(for: .completed))
    }

    func testDeliveryReceiptLeadingGlyphReplacesNeutralDotWithFileDiff() {
        XCTAssertEqual(
            DeliveryReceiptStrip.resolveLeadingGlyphKind(
                receipt: nil,
                hasHighSilentRisk: false,
                hasSubstantiveSilentRisk: false,
                isRiskyDelivery: false
            ),
            .fileDiff
        )

        let verifiedPassReceipt = DeliveryReceipt(
            verdict: "verified_pass",
            summary: "swift test 通过",
            mutatedSourceFiles: 2
        )
        XCTAssertEqual(
            DeliveryReceiptStrip.resolveLeadingGlyphKind(
                receipt: verifiedPassReceipt,
                hasHighSilentRisk: false,
                hasSubstantiveSilentRisk: false,
                isRiskyDelivery: false
            ),
            .checkmark
        )

        let unverifiedReceipt = DeliveryReceipt(
            verdict: "unverified_mutation",
            summary: "修改了 1 个文件但未跑校验",
            mutatedSourceFiles: 1
        )
        XCTAssertEqual(
            DeliveryReceiptStrip.resolveLeadingGlyphKind(
                receipt: unverifiedReceipt,
                hasHighSilentRisk: false,
                hasSubstantiveSilentRisk: false,
                isRiskyDelivery: true
            ),
            .warning
        )

        let failingExitReceipt = DeliveryReceipt(
            verdict: "failing_exit",
            summary: "swift test 失败",
            mutatedSourceFiles: 1
        )
        XCTAssertEqual(
            DeliveryReceiptStrip.resolveLeadingGlyphKind(
                receipt: failingExitReceipt,
                hasHighSilentRisk: false,
                hasSubstantiveSilentRisk: false,
                isRiskyDelivery: true
            ),
            .warning
        )

        XCTAssertEqual(
            DeliveryReceiptStrip.resolveLeadingGlyphKind(
                receipt: verifiedPassReceipt,
                hasHighSilentRisk: true,
                hasSubstantiveSilentRisk: true,
                isRiskyDelivery: true
            ),
            .warning
        )
    }

    @MainActor
    func testMonolineVectorIconsRenderOffscreenWithNonEmptyPixels() throws {
        for size in [CGFloat(13), CGFloat(38)] {
            try assertRendersNonEmptyPixels(
                VigilBashIcon(size: size, color: PulsePalette.emerald),
                label: "VigilBashIcon@\(Int(size))"
            )
            try assertRendersNonEmptyPixels(
                VigilBrainIcon(size: size, color: PulsePalette.violet),
                label: "VigilBrainIcon@\(Int(size))"
            )
            try assertRendersNonEmptyPixels(
                VigilFileDiffIcon(size: size, color: PulsePalette.bodyText),
                label: "VigilFileDiffIcon@\(Int(size))"
            )
        }
    }

    @MainActor
    private func assertRendersNonEmptyPixels<V: View>(_ view: V, label: String) throws {
        let renderer = ImageRenderer(content: view.environment(\.colorScheme, .dark))
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage, "\(label) 应能离屏渲染生成 CGImage")
        let nonZeroAlphaCount = countNonZeroAlphaPixels(in: cgImage)
        XCTAssertGreaterThan(nonZeroAlphaCount, 0, "\(label) 应至少绘制出可见非透明像素")
    }

    private func countNonZeroAlphaPixels(in image: CGImage) -> Int {
        let width = image.width
        let height = image.height
        guard width > 0, height > 0 else { return 0 }

        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue

        guard let context = CGContext(
            data: &pixels,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return 0
        }

        context.clear(CGRect(x: 0, y: 0, width: width, height: height))
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))

        var count = 0
        for index in stride(from: 3, to: pixels.count, by: 4) {
            if pixels[index] > 0 {
                count += 1
            }
        }
        return count
    }
}
