import AppKit
import CoreGraphics
import Foundation
import Metal
import QuartzCore
import SwiftUI

// ============================================================================
// OpticalEyesMetalRenderer — Vigil 光学眼眸运行时 Metal 渲染管线与透明 CAMetalLayer 宿主
//
// 架构优势：
//   - 通过 MTLCreateSystemDefaultDevice()?.makeLibrary(source:options:) 运行时编译 MSL，
//     零 Xcode MetalToolchain 组件依赖，Vigil.app 与 swift test 双端 100% 真实 Apple GPU 渲染。
//   - 完整承载全部 9 款 v1.0 FROZEN SDF 与双光学引擎（微光扫描线 / 高密度点阵）。
//   - 透明 CAMetalLayer（isOpaque = false, bgra8Unorm, clear=(0,0,0,0)）预乘 Alpha 输出。
//   - 仅当 uniforms 或 drawableSize/缩放变化时提交 GPU 命令，0 Hz 静态态零 GPU/CPU 开销。
// ============================================================================

// MARK: - Swift <-> Metal 16 字节对齐 Uniform 结构（128 字节）

public struct OpticalEyesUniforms: Equatable, Sendable {
    public var sizeSpecEng: SIMD4<Float> // widthPt, heightPt, specimenId, engineMode
    public var emoMisc: SIMD4<Float>     // emotionId, dpr, timeSec, blink
    public var lidA: SIMD4<Float>        // topL, topR, botL, botR
    public var lidB: SIMD4<Float>        // slopeL, slopeR, botArc, pupilScale
    public var lidC: SIMD4<Float>        // pupilShiftX, slit, dim, reserved
    public var gaze: SIMD4<Float>        // gazeX, gazeY, 0, 0
    public var tintA: SIMD4<Float>       // r1, g1, b1, tintMix
    public var tintB: SIMD4<Float>       // r2, g2, b2, sleepMix

    public init(
        sizeSpecEng: SIMD4<Float>,
        emoMisc: SIMD4<Float>,
        lidA: SIMD4<Float>,
        lidB: SIMD4<Float>,
        lidC: SIMD4<Float>,
        gaze: SIMD4<Float>,
        tintA: SIMD4<Float> = .zero,
        tintB: SIMD4<Float> = .zero
    ) {
        self.sizeSpecEng = sizeSpecEng
        self.emoMisc = emoMisc
        self.lidA = lidA
        self.lidB = lidB
        self.lidC = lidC
        self.gaze = gaze
        self.tintA = tintA
        self.tintB = tintB
    }

    public static func make(
        widthPt: Float,
        heightPt: Float,
        specimen: OpticalEyeSpecimen,
        emotion: OpticalEyeEmotion,
        engine: OpticalEyeRenderEngine,
        dpr: Float,
        timeSec: Float,
        blink: Float,
        pose: OpticalEyeLidPose,
        gazeX: Float,
        gazeY: Float,
        tint: OpticalEyeTintPose? = nil
    ) -> OpticalEyesUniforms {
        let resolvedTint = tint ?? emotion.tintPose
        return OpticalEyesUniforms(
            sizeSpecEng: SIMD4<Float>(
                widthPt,
                heightPt,
                Float(specimen.rawValue),
                engine.shaderModeValue
            ),
            emoMisc: SIMD4<Float>(
                Float(emotion.rawValue),
                max(dpr, 1.0),
                timeSec,
                blink
            ),
            lidA: SIMD4<Float>(pose.topL, pose.topR, pose.botL, pose.botR),
            lidB: SIMD4<Float>(pose.slopeL, pose.slopeR, pose.botArc, pose.pupilScale),
            lidC: SIMD4<Float>(pose.pupilShiftX, pose.slit, pose.dim, 0.0),
            gaze: SIMD4<Float>(gazeX, gazeY, 0.0, 0.0),
            tintA: SIMD4<Float>(resolvedTint.r1, resolvedTint.g1, resolvedTint.b1, resolvedTint.tintMix),
            tintB: SIMD4<Float>(resolvedTint.r2, resolvedTint.g2, resolvedTint.b2, resolvedTint.sleepMix)
        )
    }
}

// MARK: - 单例运行时 Metal 管线

public final class OpticalEyesMetalPipeline: @unchecked Sendable {
    public static let shared = OpticalEyesMetalPipeline()

    public let device: MTLDevice?
    public let commandQueue: MTLCommandQueue?
    public let pipelineState: MTLRenderPipelineState?
    public let isReady: Bool
    public let compileErrorDescription: String?

    private init() {
        guard let device = MTLCreateSystemDefaultDevice() else {
            self.device = nil
            self.commandQueue = nil
            self.pipelineState = nil
            self.isReady = false
            self.compileErrorDescription = "No Metal-capable GPU device available."
            return
        }
        guard let commandQueue = device.makeCommandQueue() else {
            self.device = device
            self.commandQueue = nil
            self.pipelineState = nil
            self.isReady = false
            self.compileErrorDescription = "Failed to create MTLCommandQueue."
            return
        }

        do {
            let library = try device.makeLibrary(source: Self.shaderSource, options: nil)
            guard let vertexFunction = library.makeFunction(name: "opticalEyesVertex"),
                  let fragmentFunction = library.makeFunction(name: "opticalEyesFragment") else {
                self.device = device
                self.commandQueue = commandQueue
                self.pipelineState = nil
                self.isReady = false
                self.compileErrorDescription = "Missing opticalEyesVertex or opticalEyesFragment entry function."
                return
            }

            let descriptor = MTLRenderPipelineDescriptor()
            descriptor.label = "Vigil.OpticalEyes.Pipeline"
            descriptor.vertexFunction = vertexFunction
            descriptor.fragmentFunction = fragmentFunction
            descriptor.colorAttachments[0].pixelFormat = .bgra8Unorm
            descriptor.colorAttachments[0].isBlendingEnabled = false

            let pipelineState = try device.makeRenderPipelineState(descriptor: descriptor)
            self.device = device
            self.commandQueue = commandQueue
            self.pipelineState = pipelineState
            self.isReady = true
            self.compileErrorDescription = nil
        } catch {
            self.device = device
            self.commandQueue = commandQueue
            self.pipelineState = nil
            self.isReady = false
            self.compileErrorDescription = String(describing: error)
        }
    }

    /// 离屏真实 GPU 渲染并统计 alpha > 16 的点亮像素数量（供 XCTest 验证全部 9 款眼眸与双引擎）。
    public func countLitPixelsOffscreen(
        specimen: OpticalEyeSpecimen,
        emotion: OpticalEyeEmotion,
        engine: OpticalEyeRenderEngine,
        width: Int = 64,
        height: Int = 40
    ) -> Int {
        guard isReady,
              let device,
              let commandQueue,
              let pipelineState,
              width > 0,
              height > 0 else {
            return 0
        }

        let textureDesc = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm,
            width: width,
            height: height,
            mipmapped: false
        )
        textureDesc.usage = [.renderTarget, .shaderRead]
        textureDesc.storageMode = .shared
        guard let texture = device.makeTexture(descriptor: textureDesc),
              let commandBuffer = commandQueue.makeCommandBuffer() else {
            return 0
        }

        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = texture
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].storeAction = .store
        pass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)

        guard let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: pass) else {
            return 0
        }

        var uniforms = OpticalEyesUniforms.make(
            widthPt: Float(width),
            heightPt: Float(height),
            specimen: specimen,
            emotion: emotion,
            engine: engine,
            dpr: 1.0,
            timeSec: 1.0,
            blink: 0.0,
            pose: emotion.lidPose,
            gazeX: 0.0,
            gazeY: 0.0
        )

        encoder.setRenderPipelineState(pipelineState)
        encoder.setFragmentBytes(&uniforms, length: MemoryLayout<OpticalEyesUniforms>.stride, index: 0)
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
        encoder.endEncoding()

        commandBuffer.commit()
        commandBuffer.waitUntilCompleted()
        guard commandBuffer.status == .completed else {
            return 0
        }

        let bytesPerRow = width * 4
        var pixels = [UInt8](repeating: 0, count: bytesPerRow * height)
        texture.getBytes(
            &pixels,
            bytesPerRow: bytesPerRow,
            from: MTLRegionMake2D(0, 0, width, height),
            mipmapLevel: 0
        )

        var litCount = 0
        var idx = 3
        let count = pixels.count
        while idx < count {
            if pixels[idx] > 16 {
                litCount += 1
            }
            idx += 4
        }
        return litCount
    }

    /// 离屏真实 Apple Metal GPU 渲染并返回预乘 BGRA CGImage（供静态截图与品牌资产 1:1 导出）。
    public func renderOffscreenCGImage(
        uniforms rawUniforms: OpticalEyesUniforms,
        pixelWidth: Int,
        pixelHeight: Int
    ) -> CGImage? {
        guard isReady,
              let device,
              let commandQueue,
              let pipelineState,
              pixelWidth > 0,
              pixelHeight > 0 else {
            return nil
        }

        let textureDesc = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm,
            width: pixelWidth,
            height: pixelHeight,
            mipmapped: false
        )
        textureDesc.usage = [.renderTarget, .shaderRead]
        textureDesc.storageMode = .shared
        guard let texture = device.makeTexture(descriptor: textureDesc),
              let commandBuffer = commandQueue.makeCommandBuffer() else {
            return nil
        }

        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = texture
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].storeAction = .store
        pass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)

        guard let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: pass) else {
            return nil
        }

        var uniforms = rawUniforms
        let cssW = max(rawUniforms.sizeSpecEng.x, 1.0)
        uniforms.emoMisc.y = Float(pixelWidth) / cssW

        encoder.setRenderPipelineState(pipelineState)
        encoder.setFragmentBytes(&uniforms, length: MemoryLayout<OpticalEyesUniforms>.stride, index: 0)
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
        encoder.endEncoding()

        commandBuffer.commit()
        commandBuffer.waitUntilCompleted()
        guard commandBuffer.status == .completed else {
            return nil
        }

        let bytesPerRow = pixelWidth * 4
        var pixels = [UInt8](repeating: 0, count: bytesPerRow * pixelHeight)
        texture.getBytes(
            &pixels,
            bytesPerRow: bytesPerRow,
            from: MTLRegionMake2D(0, 0, pixelWidth, pixelHeight),
            mipmapLevel: 0
        )

        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo(
            rawValue: CGImageAlphaInfo.premultipliedFirst.rawValue
                | CGBitmapInfo.byteOrder32Little.rawValue
        )
        guard let provider = CGDataProvider(data: Data(pixels) as CFData) else {
            return nil
        }

        return CGImage(
            width: pixelWidth,
            height: pixelHeight,
            bitsPerComponent: 8,
            bitsPerPixel: 32,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo,
            provider: provider,
            decode: nil,
            shouldInterpolate: true,
            intent: .defaultIntent
        )
    }

    // MARK: - 内嵌完整 MSL 源码（v1.0 FROZEN — 9 款眼眸 SDF + 双光学引擎）

    private static let shaderSource = #"""
#include <metal_stdlib>

using namespace metal;

struct OpticalEyesUniforms {
    float4 sizeSpecEng; // widthPt, heightPt, specimenId, engineMode
    float4 emoMisc;     // emotionId, dpr, timeSec, blink
    float4 lidA;        // topL, topR, botL, botR
    float4 lidB;        // slopeL, slopeR, botArc, pupilScale
    float4 lidC;        // pupilShiftX, slit, dim, reserved
    float4 gaze;        // gazeX, gazeY, 0, 0
    float4 tintA;       // r1, g1, b1, tintMix
    float4 tintB;       // r2, g2, b2, sleepMix
};

struct VertexOut {
    float4 position [[position]];
};

namespace vigil_eyes {

struct EyeSample {
    float lum;
    float3 rgb;
    float backingAlpha;
    float3 backingRgb;
};

struct SpecimenPalette {
    float3 c1;
    float3 c2;
    float3 rightC;
};

inline float clamp01(float v) {
    return clamp(v, 0.0f, 1.0f);
}

inline float smoothstep01(float e0, float e1, float x) {
    float denom = e1 - e0;
    if (abs(denom) < 1e-6f) {
        return x >= e1 ? 1.0f : 0.0f;
    }
    float t = clamp((x - e0) / denom, 0.0f, 1.0f);
    return t * t * (3.0f - 2.0f * t);
}

inline float3 hexRGB(uint hex) {
    float r = float((hex >> 16) & 0xFFu) / 255.0f;
    float g = float((hex >> 8) & 0xFFu) / 255.0f;
    float b = float(hex & 0xFFu) / 255.0f;
    return float3(r, g, b);
}

inline float safePow(float x, float y) {
    return pow(max(x, 1e-6f), y);
}

inline float sdRoundRect(float x, float y, float bx, float by, float r) {
    float qx = abs(x) - bx + r;
    float qy = abs(y) - by + r;
    return length(float2(max(qx, 0.0f), max(qy, 0.0f))) + min(max(qx, qy), 0.0f) - r;
}

inline float distSeg(float x, float y, float ax, float ay, float bx, float by) {
    float pax = x - ax;
    float pay = y - ay;
    float bax = bx - ax;
    float bay = by - ay;
    float h = clamp01((pax * bax + pay * bay) / (bax * bax + bay * bay + 1e-6f));
    return length(float2(pax - bax * h, pay - bay * h));
}

inline float sdHexFlat(float x, float y, float r) {
    const float kx = -0.866025404f;
    const float ky = 0.5f;
    const float kz = 0.577350269f;
    float px = abs(x);
    float py = abs(y);
    float d = 2.0f * min(kx * px + ky * py, 0.0f);
    px -= d * kx;
    py -= d * ky;
    px -= clamp(px, -kz * r, kz * r);
    py -= r;
    return length(float2(px, py)) * (py < 0.0f ? -1.0f : 1.0f);
}

inline float sdHexPointy(float x, float y, float r) {
    return sdHexFlat(y, x, r);
}

inline float smax(float a, float b, float k) {
    float h = max(k - abs(a - b), 0.0f) / k;
    return max(a, b) + h * h * k * 0.25f;
}

inline SpecimenPalette getSpecimenColors(int spec, float4 tintA, float4 tintB) {
    SpecimenPalette nativePal;
    switch (spec) {
        case 0: { // copilot
            float3 c1 = hexRGB(0x6E8BFFu);
            nativePal = { c1, hexRGB(0xE6EEF9u), c1 };
            break;
        }
        case 1: { // claude-code
            float3 c1 = hexRGB(0xDF7D5Cu);
            nativePal = { c1, hexRGB(0xFAD4C2u), c1 };
            break;
        }
        case 2: { // codex
            nativePal = { hexRGB(0xFCFCFAu), hexRGB(0x7A8291u), hexRGB(0x7A8291u) };
            break;
        }
        case 3: { // antigravity
            float3 c1 = hexRGB(0x389EFFu);
            nativePal = { c1, hexRGB(0xFFCE34u), c1 };
            break;
        }
        case 4: { // pi
            nativePal = { hexRGB(0xF09082u), hexRGB(0x4D9ABFu), hexRGB(0x4D9ABFu) };
            break;
        }
        case 5: { // workbuddy
            float3 c1 = hexRGB(0x10D4A2u);
            nativePal = { c1, hexRGB(0xE4FFF7u), c1 };
            break;
        }
        case 6: { // dsh (DeepSeek)
            float3 c1 = hexRGB(0x4D6BFEu);
            nativePal = { c1, hexRGB(0x96B0FFu), c1 };
            break;
        }
        case 7: { // vigil-prime
            float3 c1 = hexRGB(0xEDF1F7u);
            nativePal = { c1, hexRGB(0xE7635Bu), c1 };
            break;
        }
        case 8: { // vigil-lynx
            float3 c1 = hexRGB(0xE2AA50u);
            nativePal = { c1, hexRGB(0xF6E2B8u), c1 };
            break;
        }
        default: {
            float3 c1 = hexRGB(0xEDF1F7u);
            nativePal = { c1, hexRGB(0xE7635Bu), c1 };
            break;
        }
    }

    float tMix = clamp01(tintA.w);
    return {
        mix(nativePal.c1, tintA.xyz, tMix),
        mix(nativePal.c2, tintB.xyz, tMix),
        mix(nativePal.rightC, tintA.xyz, tMix)
    };
}

inline float3 evalSymmetricAurora(float mx, float my, float phaseShift) {
    float ang = atan2(my, mx);
    float u = fract((ang + M_PI_F) / (2.0f * M_PI_F) + phaseShift);
    float3 cB = float3(56.0f, 158.0f, 255.0f) / 255.0f;
    float3 cY = float3(255.0f, 206.0f, 52.0f) / 255.0f;
    float3 cG = float3(46.0f, 224.0f, 128.0f) / 255.0f;
    float3 cR = float3(255.0f, 92.0f, 84.0f) / 255.0f;
    if (u < 0.25f) return mix(cB, cY, u / 0.25f);
    if (u < 0.50f) return mix(cY, cG, (u - 0.25f) / 0.25f);
    if (u < 0.75f) return mix(cG, cR, (u - 0.50f) / 0.25f);
    return mix(cR, cB, (u - 0.75f) / 0.25f);
}

inline float evalCopilotGoggleSd(float x, float y, float inset) {
    float halfW = 0.78f - inset;
    float topY = -0.34f + 0.08f * (x * x) + inset;
    float u = x / 0.215f;
    float g = exp(-(u * u));
    float noseRise = 0.265f * g;
    float dNoseDx = -0.265f * g * (2.0f * x / (0.215f * 0.215f));
    float slopeNorm = length(float2(1.0f, dNoseDx * 0.75f));
    float tOuter = max(0.0f, abs(x) - 0.42f) / 0.38f;
    float outerTaper = 0.13f * (tOuter * tOuter);
    float botY = 0.34f - noseRise - outerTaper - inset * slopeNorm;
    float midY = (topY + botY) * 0.5f;
    float halfH = max(0.025f, (botY - topY) * 0.5f);
    float cornerR = min(halfH * 0.88f, max(0.055f, 0.21f - inset * 0.55f));
    return sdRoundRect(x, y - midY, halfW, halfH, cornerR);
}

inline EyeSample sampleWholeFace(
    float nx,
    float ny,
    int spec,
    int emo,
    float4 lidA,   // topL, topR, botL, botR
    float4 lidB,   // slopeL, slopeR, botArc, pupilScale
    float4 lidC,   // pupilShiftX, slit, dim, blink
    float4 tintA,  // r1, g1, b1, tintMix
    float4 tintB,  // r2, g2, b2, sleepMix
    float gx,
    float gy,
    float timeSec,
    float cssW
) {
    SpecimenPalette pal = getSpecimenColors(spec, tintA, tintB);
    float3 rgb1 = pal.c1;
    float3 rgb2 = pal.c2;
    float3 white = float3(248.0f, 250.0f, 255.0f) / 255.0f;
    float tintMix = clamp01(tintA.w);
    float sleepMix = clamp01(tintB.w);

    float topL = lidA.x, topR = lidA.y, botL = lidA.z, botR = lidA.w;
    float slopeL = lidB.x, slopeR = lidB.y, botArc = lidB.z, pupilScale = lidB.w;
    float pupilShiftX = lidC.x, slit = lidC.y, dim = lidC.z, blink = lidC.w;

    EyeSample empty = { 0.0f, rgb1, 0.0f, float3(0.0f) };

    // ------------------------------------------------------------------------
    // 0: COPILOT — 一体式全景滑雪护目镜 + 倒 U 鼻梁凹弧 + 电光蓝双竖瞳
    // ------------------------------------------------------------------------
    if (spec == 0) {
        float ax = abs(nx);
        float side = nx < 0.0f ? -1.0f : 1.0f;

        float dOuter = evalCopilotGoggleSd(nx, ny, 0.0f);
        float dInner = evalCopilotGoggleSd(nx, ny, 0.084f);
        float dLug = sdRoundRect(ax - 0.805f, ny + 0.02f, 0.036f, 0.068f, 0.028f);
        float goggleShell = min(dOuter, dLug);

        float rimMask = (1.0f - smoothstep01(-0.018f, 0.018f, goggleShell)) * smoothstep01(-0.018f, 0.018f, dInner);
        float insideGlass = 1.0f - smoothstep01(-0.016f, 0.016f, dInner);
        float diagDist = abs((nx * 0.65f + ny) - 0.08f);
        float diagDist2 = abs((nx * 0.65f + ny) + 0.22f);
        float glassSheen = insideGlass * (
            0.075f
            + (1.0f - smoothstep01(0.03f, 0.11f, diagDist)) * 0.12f
            + (1.0f - smoothstep01(0.015f, 0.055f, diagDist2)) * 0.07f
        );

        float ex = (nx - side * 0.34f) / 0.20f;
        float ey = (ny + 0.01f) / 0.20f;
        float blinkCut = blink * 0.94f;
        float baseTop = side < 0.0f ? topL : topR;
        float topSlope = -(side < 0.0f ? slopeL : slopeR) * side;
        float sleepCurve = botArc < -0.05f ? 0.16f * (1.0f - ex * ex) : 0.0f;
        float upperLine = -1.0f + max(baseTop, blinkCut) * 1.80f + ex * topSlope + sleepCurve;
        float baseBot = side < 0.0f ? botL : botR;
        float lowerLine = 1.0f - baseBot * 1.6f;
        if (botArc > 0.01f) lowerLine -= botArc * (1.28f - 0.85f * ex * ex);
        else if (botArc < -0.01f) lowerLine += 0.22f * (1.0f - ex * ex);

        float topM = smoothstep01(upperLine - 0.12f, upperLine + 0.12f, ey);
        float botM = smoothstep01(lowerLine + 0.12f, lowerLine - 0.12f, ey);
        float pillX = ex - (gx * 0.26f + pupilShiftX * 0.65f);
        float pillY = ey - gy * 0.18f;
        float pillSd = sdRoundRect(pillX, pillY, 0.34f, 0.78f, 0.32f);
        float eyeMask = (1.0f - smoothstep01(-0.07f, 0.07f, pillSd)) * topM * botM * insideGlass;

        float rimShade = 0.70f + 0.24f * clamp01((-ny + 0.35f) / 0.70f);
        float frameLum = max(rimMask * rimShade, glassSheen) * mix(0.96f, 0.45f, sleepMix);
        float eyeLum = eyeMask * dim;

        float cavityAlpha = insideGlass * mix(0.84f, 0.68f, sleepMix);
        float3 cavityRgb = float3(0.020f, 0.028f, 0.055f);

        if (eyeLum >= frameLum && eyeLum > 0.02f) {
            return { clamp01(eyeLum), mix(rgb1, white, 0.30f), cavityAlpha, cavityRgb };
        }
        if (frameLum > 0.02f) {
            bool isRim = rimMask > 0.25f;
            float3 baseFrameRgb = mix(rgb2, rgb1, tintMix * 0.55f);
            return { clamp01(frameLum), isRim ? baseFrameRgb : mix(rgb1, white, 0.45f), cavityAlpha, cavityRgb };
        }
        return { 0.0f, rgb1, cavityAlpha, cavityRgb };
    }

    // ------------------------------------------------------------------------
    // 1: CLAUDE CODE — 暖陶超椭圆 p=2.5 + 眉心疏朗 6 芒星印
    // ------------------------------------------------------------------------
    if (spec == 1) {
        float side = nx < 0.0f ? -1.0f : 1.0f;
        float ex = (nx - side * 0.36f) / 0.27f;
        float ey = (ny - 0.08f) / 0.34f;

        float blinkCut = blink * 0.94f;
        float baseTop = side < 0.0f ? topL : topR;
        float topSlope = -(side < 0.0f ? slopeL : slopeR) * side;
        float sleepCurve = botArc < -0.05f ? 0.16f * (1.0f - ex * ex) : 0.0f;
        float upperLine = -1.0f + max(baseTop, blinkCut) * 1.80f + ex * topSlope + sleepCurve;
        float baseBot = side < 0.0f ? botL : botR;
        float lowerLine = 1.0f - baseBot * 1.6f;
        if (botArc > 0.01f) lowerLine -= botArc * (1.28f - 0.85f * ex * ex);
        else if (botArc < -0.01f) lowerLine += 0.22f * (1.0f - ex * ex);

        float topM = smoothstep01(upperLine - 0.10f, upperLine + 0.10f, ey);
        float botM = smoothstep01(lowerLine + 0.10f, lowerLine - 0.10f, ey);
        float tiltY = ey + ex * side * 0.06f;
        float dEye = safePow(safePow(abs(ex * 1.04f), 2.5f) + safePow(abs(tiltY * 0.96f), 2.5f), 1.0f / 2.5f);
        float eyeShape = (1.0f - smoothstep01(0.82f, 0.97f, dEye)) * topM * botM;

        float px = ex - (gx * 0.24f + pupilShiftX);
        float py = ey - gy * 0.20f;
        float pr = length(float2(px, py));
        float eyeMod = 1.0f - (1.0f - smoothstep01(0.20f, 0.34f, pr)) * 0.34f * pupilScale;
        float meniscus = 0.86f + 0.18f * (1.0f - clamp01(length(float2(ex * 0.6f, (ey + 0.22f) * 0.8f))));
        float eyeLum = clamp01(eyeShape * eyeMod * meniscus * dim);
        float3 eyeRgb = mix(rgb1, rgb2, max(0.0f, (1.0f - dEye) * 0.42f));

        // 眉心疏朗 6 芒星印（60° 间隔防扫描线糊团，缩略点阵补强星核避免偶数列吃空）
        float compact = 1.0f - smoothstep01(40.0f, 80.0f, cssW);
        float sx = nx - gx * 0.014f;
        float sy = ny + 0.300f - gy * 0.012f;
        float sr = length(float2(sx, sy));
        float crestLum = 0.0f;
        if (sr < 0.19f) {
            float rot = emo == 1 ? timeSec * 0.85f : 0.0f;
            float hubR = mix(0.024f, 0.046f, compact);
            float m = 1.0f - smoothstep01(hubR * 0.72f, hubR * 1.25f, sr);
            float rayHalfW = mix(0.0125f, 0.025f, compact);
            for (int k = 0; k < 6; k++) {
                float a = float(k) * (M_PI_F / 3.0f) + (M_PI_F / 6.0f) + rot;
                float rLen = (k % 3 == 1) ? mix(0.118f, 0.132f, compact) : mix(0.104f, 0.118f, compact);
                float dSeg = distSeg(sx, sy, 0.0f, 0.0f, cos(a) * rLen, sin(a) * rLen);
                float rayM = 1.0f - smoothstep01(rayHalfW * 0.60f, rayHalfW * 1.40f, dSeg);
                m = max(m, rayM);
            }
            crestLum = clamp01(m * mix(0.96f, 0.30f, sleepMix) * dim);
        }

        if (crestLum >= eyeLum && crestLum > 0.02f) {
            float coreBoost = 0.28f + 0.36f * (1.0f - smoothstep01(0.0f, 0.09f, sr));
            return { crestLum, mix(rgb2, white, coreBoost), 0.0f, float3(0.0f) };
        }
        if (eyeLum > 0.02f) {
            return { eyeLum, eyeRgb, 0.0f, float3(0.0f) };
        }
        return empty;
    }

    // ------------------------------------------------------------------------
    // 2: CODEX — B1 莫比乌斯双折瓷环 + 10:30 倾斜 12° 柔光箱眼神光
    // ------------------------------------------------------------------------
    if (spec == 2) {
        float side = nx < 0.0f ? -1.0f : 1.0f;

        float ex = (nx - side * 0.40f) / 0.295f;
        float ey = ny / 0.325f;

        float blinkCut = blink * 0.94f;
        float baseTop = side < 0.0f ? topL : topR;
        float topSlope = -(side < 0.0f ? slopeL : slopeR) * side;
        float sleepCurve = botArc < -0.05f ? 0.16f * (1.0f - ex * ex) : 0.0f;
        float upperLine = -1.0f + max(baseTop, blinkCut) * 1.80f + ex * topSlope + sleepCurve;
        float baseBot = side < 0.0f ? botL : botR;
        float lowerLine = 1.0f - baseBot * 1.6f;
        if (botArc > 0.01f) lowerLine -= botArc * (1.28f - 0.85f * ex * ex);
        else if (botArc < -0.01f) lowerLine += 0.22f * (1.0f - ex * ex);
        float lidMask = smoothstep01(upperLine - 0.10f, upperLine + 0.10f, ey)
                      * smoothstep01(lowerLine + 0.10f, lowerLine - 0.10f, ey);
        if (lidMask <= 0.002f) {
            return { 0.0f, float3(242.0f, 244.0f, 247.0f) / 255.0f, 0.0f, float3(0.0f) };
        }

        float dOut = sdHexPointy(ex, ey, 0.78f) - 0.11f;
        float outMask = 1.0f - smoothstep01(-0.04f, 0.045f, dOut);
        if (outMask <= 0.002f) {
            return { 0.0f, float3(242.0f, 244.0f, 247.0f) / 255.0f, 0.0f, float3(0.0f) };
        }

        float pupilR = emo == 2 ? 0.342f : (emo == 3 ? 0.350f : 0.380f);
        float cx = ex - (gx * 0.19f + pupilShiftX * 0.57f);
        float cy = ey - gy * 0.15f;
        float dIn = sdHexPointy(cx, cy, pupilR) - 0.05f;
        float insideWell = 1.0f - smoothstep01(-0.04f, 0.045f, dIn);
        float ringMask = outMask * smoothstep01(-0.04f, 0.045f, dIn);

        // 2 道 180° 精确切线缝
        float rVert = (pupilR + 0.05f) / 0.8660254f;
        float dSlit1 = distSeg(cx, cy, 0.0f, -rVert, -0.95f, -rVert - 0.548f);
        float dSlit2 = distSeg(cx, cy, 0.0f,  rVert,  0.95f,  rVert + 0.548f);
        float dSlit = min(dSlit1, dSlit2);
        float lodSlit = smoothstep01(26.0f, 44.0f, cssW);
        float slitHalfW = cssW >= 90.0f ? 0.082f : 0.090f;
        float splitMask = 1.0f - (1.0f - smoothstep01(slitHalfW - 0.030f, slitHalfW + 0.030f, dSlit)) * lodSlit;

        // 严格绑定切线方程的莫比乌斯上下叠压明度
        float dLine = cx * 0.5f - cy * 0.8660254f;
        float halfVert = rVert * 0.5f;
        bool isRightRibbon = cy < -halfVert ? (dLine > 0.8660254f * rVert)
                           : cy >  halfVert ? (dLine > -0.8660254f * rVert)
                           : (cx >= 0.0f);
        float ribbonProgress = isRightRibbon
            ? clamp01(0.5f + (cy * 0.72f + cx * 0.18f))
            : clamp01(0.5f - (cy * 0.72f + cx * 0.18f));
        float workPulse = emo == 1
            ? 0.095f * sin(timeSec * 3.1f - ribbonProgress * 3.14f)
            : 0.0f;
        float underShadow = smoothstep01(0.12f, 0.90f, ribbonProgress);

        float3 porcelainHi   = float3(252.0f, 252.0f, 250.0f) / 255.0f;
        float3 porcelainMid  = float3(224.0f, 229.0f, 237.0f) / 255.0f;
        float3 porcelainTuck = float3(122.0f, 130.0f, 145.0f) / 255.0f;

        float3 nativeRingRgb = mix(porcelainHi, porcelainMid, clamp01(underShadow * 0.84f));
        nativeRingRgb = mix(nativeRingRgb, porcelainTuck, clamp01(underShadow * underShadow * 0.94f));
        float3 semanticRingRgb = mix(tintA.xyz, tintB.xyz, clamp01(1.0f - underShadow * 0.72f));
        float3 ringRgb = mix(nativeRingRgb, semanticRingRgb, tintMix);
        float ringLum = clamp01(ringMask * splitMask * clamp01(0.99f - underShadow * 0.40f + workPulse));

        // 10:30 倾斜 12° 柔光箱主眼神光 + 右下微回响点
        float wellLum = 0.0f;
        float3 wellRgb = mix(porcelainHi, mix(tintB.xyz, white, 0.72f), tintMix);
        if (insideWell > 0.01f && pupilScale > 0.02f) {
            float gxDeep = ex - (gx * 0.25f + pupilShiftX * 0.72f);
            float gyDeep = ey - gy * 0.20f;
            float sx0 = gxDeep + 0.13f;
            float sy0 = gyDeep + 0.13f;
            const float gCos = 0.978f;
            const float gSin = 0.208f;
            float gxR = sx0 * gCos - sy0 * gSin;
            float gyR = sx0 * gSin + sy0 * gCos;
            float dGlint = sdRoundRect(gxR, gyR, 0.088f, 0.140f, 0.052f);
            float mainGlint = (1.0f - smoothstep01(-0.025f, 0.032f, dGlint)) * smoothstep01(26.0f, 42.0f, cssW);
            float secDot = (1.0f - smoothstep01(0.032f, 0.070f, length(float2(gxDeep - 0.13f, gyDeep - 0.13f))))
                         * smoothstep01(50.0f, 74.0f, cssW) * 0.52f;
            wellLum = max(mainGlint * 0.98f, secDot * 0.85f) * insideWell * pupilScale;
        }

        float wellBackingAlpha = insideWell * lidMask * mix(0.90f, 0.65f, sleepMix);
        float3 wellBackingRgb = float3(0.012f, 0.015f, 0.024f);

        if (wellLum >= ringLum && wellLum > 0.01f) {
            return { clamp01(wellLum * lidMask * dim), wellRgb, wellBackingAlpha, wellBackingRgb };
        }
        if (ringLum > 0.01f) {
            return { clamp01(ringLum * lidMask * dim), ringRgb, wellBackingAlpha, wellBackingRgb };
        }
        return { 0.0f, porcelainMid, wellBackingAlpha, wellBackingRgb };
    }

    // ------------------------------------------------------------------------
    // 3: ANTIGRAVITY — S3 无鼻桥曜石极光星镜 (CSG smax 闭合裁切 + 纯白 ✦ 星瞳)
    // ------------------------------------------------------------------------
    if (spec == 3) {
        float side = nx < 0.0f ? -1.0f : 1.0f;

        float ex = (nx - side * 0.395f) / 0.312f;
        float ox = ex * side;
        float ey = ny / 0.260f;

        float blinkCut = blink * 0.94f;
        float baseTop = side < 0.0f ? topL : topR;
        float topSlope = -(side < 0.0f ? slopeL : slopeR) * side;
        float sleepCurve = botArc < -0.05f ? 0.16f * (1.0f - ex * ex) : 0.0f;
        float upperLine = -0.96f + max(baseTop, blinkCut) * 1.62f + ex * topSlope + sleepCurve;
        float baseBot = side < 0.0f ? botL : botR;
        float lowerLine = 0.98f - baseBot * 1.50f;
        if (botArc > 0.01f) lowerLine -= botArc * (1.22f - 0.82f * ex * ex);
        else if (botArc < -0.01f) lowerLine += 0.20f * (1.0f - ex * ex);

        float taper = max(0.0f, ey + 0.18f) * 0.15f;
        float gxShape = ox / (1.0f - taper);
        float gyShape = ey + 0.045f * ox;
        float cr = gyShape < 0.0f ? 0.22f : 0.52f;
        float dLensRaw = sdRoundRect(gxShape, gyShape, 0.88f, 0.84f, cr);
        float dVisTop = smax(dLensRaw, upperLine - ey, 0.12f);
        float dVisible = smax(dVisTop, ey - lowerLine, 0.12f);
        float insideLens = 1.0f - smoothstep01(-0.04f, 0.04f, dVisible);

        const float rimThick = 0.195f;
        float rimMask = smoothstep01(-rimThick - 0.04f, -rimThick + 0.03f, dVisible) * insideLens;
        float innerMask = (1.0f - smoothstep01(-rimThick - 0.02f, -rimThick + 0.05f, dVisible)) * insideLens;

        float px = ex - (gx * 0.30f + pupilShiftX * 0.72f);
        float py = ey - gy * 0.22f;
        float starRot = emo == 1 ? sin(timeSec * 2.2f + side * 0.35f) * 0.16f : 0.0f;
        float sCos = cos(starRot);
        float sSin = sin(starRot);
        float spx = px * sCos - py * sSin;
        float spy = px * sSin + py * sCos;
        float starBreath = emo == 1 ? (1.0f + 0.11f * sin(timeSec * 3.4f)) : 1.0f;
        float starR = 0.42f * starBreath;
        float dStar = safePow(abs(spx) / starR, 0.70f) + safePow(abs(spy) / starR, 0.70f);
        float starCore = (1.0f - smoothstep01(0.72f, 1.02f, dStar)) * innerMask * pupilScale;

        float sweepShift = emo == 1 ? sin(timeSec * 1.45f) * 0.48f : 0.0f;
        float diagP = (ex * 0.74f + ey * 0.67f) - gx * 0.18f - sweepShift;
        float band = (1.0f - smoothstep01(0.08f, 0.28f, abs(diagP + 0.36f))) * (emo == 1 ? 0.28f : 0.22f);
        float tintFloor = 0.09f + 0.09f * clamp01((-ey + 0.55f) * 0.75f);
        float slashLum = (tintFloor + band) * innerMask;

        float3 pureWhite = float3(252.0f, 253.0f, 255.0f) / 255.0f;
        float sleepGain = mix(1.0f, 0.42f, sleepMix);
        float auroraPhase = emo == 1 ? (timeSec * 0.24f) : 0.0f;
        float3 rimSpectrum = evalSymmetricAurora(ox, ey, auroraPhase);

        float rimBreath = emo == 1 ? (0.94f + 0.06f * sin(timeSec * 2.6f - ox * 1.2f)) : 1.0f;
        float rimLum = clamp01(rimMask * (0.94f + 0.06f * clamp01(-ey)) * rimBreath * sleepGain * dim);
        float starLum = clamp01(starCore * 0.99f * dim);
        float glassLum = clamp01(slashLum * sleepGain * dim);

        float lensBackingAlpha = innerMask * mix(0.90f, 0.70f, sleepMix);
        float3 lensBackingRgb = float3(0.015f, 0.020f, 0.036f);

        float maxL = max(starLum, max(rimLum, glassLum));
        if (maxL <= 0.01f) {
            return { 0.0f, pureWhite, lensBackingAlpha, lensBackingRgb };
        }

        float3 nativeRgb;
        if (starLum >= rimLum && starLum >= glassLum) {
            nativeRgb = pureWhite;
        } else if (rimLum >= glassLum) {
            nativeRgb = mix(pureWhite, rimSpectrum, 0.68f);
        } else {
            nativeRgb = mix(float3(120.0f, 148.0f, 200.0f) / 255.0f, rimSpectrum, 0.62f);
        }
        float3 semanticRgb = starLum >= rimLum ? white : mix(tintA.xyz, tintB.xyz, 0.55f);
        return { maxL, mix(nativeRgb, semanticRgb, tintMix), lensBackingAlpha, lensBackingRgb };
    }

    // ------------------------------------------------------------------------
    // 4: PI — 左珊瑚 + 右海蓝异色包豪斯超椭圆 p=3.8 + 眉心暖金微方点
    // ------------------------------------------------------------------------
    if (spec == 4) {
        float side = nx < 0.0f ? -1.0f : 1.0f;
        float3 coral = mix(hexRGB(0xF09082u), tintA.xyz, tintMix);
        float3 ocean = mix(hexRGB(0x4D9ABFu), tintA.xyz, tintMix);
        float3 gold  = mix(hexRGB(0xF1BE58u), tintB.xyz, tintMix);

        float ex = (nx - side * 0.36f) / 0.27f;
        float ey = (ny - 0.07f) / 0.31f;

        float blinkCut = blink * 0.94f;
        float baseTop = side < 0.0f ? topL : topR;
        float topSlope = -(side < 0.0f ? slopeL : slopeR) * side;
        float sleepCurve = botArc < -0.05f ? 0.16f * (1.0f - ex * ex) : 0.0f;
        float upperLine = -1.0f + max(baseTop, blinkCut) * 1.80f + ex * topSlope + sleepCurve;
        float baseBot = side < 0.0f ? botL : botR;
        float lowerLine = 1.0f - baseBot * 1.6f;
        if (botArc > 0.01f) lowerLine -= botArc * (1.28f - 0.85f * ex * ex);
        else if (botArc < -0.01f) lowerLine += 0.22f * (1.0f - ex * ex);

        float topM = smoothstep01(upperLine - 0.10f, upperLine + 0.10f, ey);
        float botM = smoothstep01(lowerLine + 0.10f, lowerLine - 0.10f, ey);
        float dEye = safePow(safePow(abs(ex * 1.02f), 3.8f) + safePow(abs(ey * 1.02f), 3.8f), 1.0f / 3.8f);
        float eyeShape = (1.0f - smoothstep01(0.82f, 0.96f, dEye)) * topM * botM;

        float px = ex - (gx * 0.24f + pupilShiftX);
        float py = ey - gy * 0.20f;
        float pd = max(abs(px), abs(py));
        float eyeMod = 1.0f - (1.0f - smoothstep01(0.18f, 0.30f, pd)) * 0.42f * pupilScale;
        float meniscus = 0.86f + 0.18f * (1.0f - clamp01(length(float2(ex * 0.6f, (ey + 0.22f) * 0.8f))));
        float eyeLum = clamp01(eyeShape * eyeMod * meniscus * dim);
        float3 baseCol = side < 0.0f ? coral : ocean;
        float3 eyeRgb = mix(baseCol, white, max(0.0f, (1.0f - dEye) * 0.26f));

        float goldPulse = emo == 1 ? (0.86f + 0.14f * sin(timeSec * 3.2f)) : 1.0f;
        float goldSd = sdRoundRect(nx, ny + 0.32f, 0.068f, 0.068f, 0.022f);
        float goldLum = (1.0f - smoothstep01(-0.018f, 0.018f, goldSd)) * mix(0.95f, 0.30f, sleepMix) * goldPulse;

        if (goldLum >= eyeLum && goldLum > 0.02f) {
            return { clamp01(goldLum), mix(gold, white, 0.22f), 0.0f, float3(0.0f) };
        }
        if (eyeLum > 0.02f) {
            return { eyeLum, eyeRgb, 0.0f, float3(0.0f) };
        }
        return empty;
    }

    // ------------------------------------------------------------------------
    // 5: WORKBUDDY — W1 外倾 11.5° 双色机能猫耳 + 微挑薄荷眼廓 + 垂直微狭缝核
    // ------------------------------------------------------------------------
    if (spec == 5) {
        float ax = abs(nx);
        float side = nx < 0.0f ? -1.0f : 1.0f;

        const float ea = 0.20f;
        const float eca = cos(ea);
        const float esa = sin(ea);
        float edx = ax - 0.47f;
        float edy = ny + 0.33f;
        float exL = edx * eca + edy * esa;
        float eyL = -edx * esa + edy * eca;
        float dEarTop = (-0.165f + sqrt(max(exL * exL + 0.0020f, 0.0f)) * 1.28f) - eyL;
        float dEarBot = eyL - (0.088f - 0.14f * exL * exL);
        float earOuterMask = smoothstep01(0.022f, -0.022f, max(dEarTop, dEarBot));
        float dInnerTop = (-0.082f + sqrt(max(exL * exL + 0.0014f, 0.0f)) * 1.42f) - eyL;
        float dInnerBot = eyL - (0.050f - 0.10f * exL * exL);
        float earInnerMask = smoothstep01(0.018f, -0.018f, max(dInnerTop, dInnerBot));
        float earLum = earOuterMask * (1.0f - earInnerMask * 0.62f) * mix(0.88f, 0.35f, sleepMix);
        float3 earRgb = earInnerMask > 0.35f ? rgb1 : mix(rgb1, rgb2, 0.32f);

        float ex = (nx - side * 0.36f) / 0.275f;
        float ey = (ny - 0.09f) / 0.265f;

        float blinkCut = blink * 0.94f;
        float baseTop = side < 0.0f ? topL : topR;
        float topSlope = -(side < 0.0f ? slopeL : slopeR) * side;
        float sleepCurve = botArc < -0.05f ? 0.16f * (1.0f - ex * ex) : 0.0f;
        float upperLine = -1.0f + max(baseTop, blinkCut) * 1.80f + ex * topSlope + sleepCurve;
        float baseBot = side < 0.0f ? botL : botR;
        float lowerLine = 1.0f - baseBot * 1.6f;
        if (botArc > 0.01f) lowerLine -= botArc * (1.28f - 0.85f * ex * ex);
        else if (botArc < -0.01f) lowerLine += 0.22f * (1.0f - ex * ex);

        float topM = smoothstep01(upperLine - 0.10f, upperLine + 0.10f, ey);
        float botM = smoothstep01(lowerLine + 0.10f, lowerLine - 0.10f, ey);

        float ox = ex * side;
        float wingLift = ox > 0.0f ? ox * ox * 0.30f : 0.0f;
        float catY = ey + wingLift;
        float dCatEye = safePow(
            safePow(abs(ex * 0.96f), 2.5f) + safePow(abs(catY * (1.06f - 0.10f * clamp01(ox))), 2.5f),
            1.0f / 2.5f
        );
        float eyeShape = (1.0f - smoothstep01(0.82f, 0.96f, dCatEye)) * topM * botM;

        float px = ex - (gx * 0.24f + pupilShiftX);
        float py = catY - gy * 0.18f;
        float slitW = 0.13f - slit * 0.05f;
        float slitM = (1.0f - smoothstep01(slitW, slitW + 0.11f, abs(px)))
                    * (1.0f - smoothstep01(0.38f, 0.62f, abs(py)));
        float eyeMod = 1.0f - slitM * 0.56f * pupilScale;

        float meniscus = 0.86f + 0.18f * (1.0f - clamp01(length(float2(ex * 0.58f, (ey + 0.22f) * 0.80f))));
        float eyeLum = clamp01(eyeShape * eyeMod * meniscus * dim);
        float3 eyeRgb = mix(rgb1, rgb2, clamp01(0.28f + (1.0f - dCatEye) * 0.42f));

        if (eyeLum >= earLum && eyeLum > 0.01f) {
            return { eyeLum, eyeRgb, 0.0f, float3(0.0f) };
        }
        if (earLum > 0.01f) {
            return { clamp01(earLum), earRgb, 0.0f, float3(0.0f) };
        }
        return empty;
    }

    return empty;
}

inline EyeSample sampleSingleEye(
    float lx,
    float ly,
    float side,
    int spec,
    int emo,
    float4 lidA,
    float4 lidB,
    float4 lidC,
    float4 tintA,
    float4 tintB,
    float gx,
    float gy
) {
    SpecimenPalette pal = getSpecimenColors(spec, tintA, tintB);
    float3 rgb1 = side < 0.0f ? pal.c1 : pal.rightC;
    float3 rgb2 = pal.c2;
    float3 white = float3(248.0f, 250.0f, 255.0f) / 255.0f;

    float topL = lidA.x, topR = lidA.y, botL = lidA.z, botR = lidA.w;
    float slopeL = lidB.x, slopeR = lidB.y, botArc = lidB.z, pupilScale = lidB.w;
    float pupilShiftX = lidC.x, slit = lidC.y, dim = lidC.z, blink = lidC.w;

    float baseTop = side < 0.0f ? topL : topR;
    // DeepSeek (6) 在 IDLE/WORKING 保留 0.16 沉思微垂上睑
    if (spec == 6 && (emo == 0 || emo == 1)) {
        baseTop = max(baseTop, 0.16f);
    }

    float blinkCut = blink * 0.94f;
    float topSlope = -(side < 0.0f ? slopeL : slopeR) * side;
    float sleepCurve = botArc < -0.05f ? 0.16f * (1.0f - lx * lx) : 0.0f;
    float upperLine = -1.0f + max(baseTop, blinkCut) * 1.80f + lx * topSlope + sleepCurve;

    float baseBot = side < 0.0f ? botL : botR;
    float lowerLine = 1.0f - baseBot * 1.6f;
    if (botArc > 0.01f) {
        lowerLine -= botArc * (1.28f - 0.85f * lx * lx);
    } else if (botArc < -0.01f) {
        lowerLine += 0.22f * (1.0f - lx * lx);
    }

    float topMask = smoothstep01(upperLine - 0.10f, upperLine + 0.10f, ly);
    float botMask = smoothstep01(lowerLine + 0.10f, lowerLine - 0.10f, ly);
    float lidMask = topMask * botMask;
    if (lidMask <= 0.002f) {
        return { 0.0f, rgb1, 0.0f, float3(0.0f) };
    }

    float shapeMask = 0.0f;
    float internalMod = 1.0f;
    float3 col = rgb1;
    float px = lx - (gx * 0.24f + pupilShiftX);
    float py = ly - gy * 0.20f;

    if (spec == 6) {
        // 6: DEEPSEEK — 蓝鲸尾鳍上扬 + 微笑腹弧 + 冷白眼点
        float ox = lx * side;
        float flukeLift = ox > 0.15f ? (ox - 0.15f) * (ox - 0.15f) * 0.95f : 0.0f;
        float wy = ly + flukeLift - 0.08f * (1.0f - lx * lx);
        float bodyD = length(float2(lx * 0.92f, wy * (1.16f - 0.18f * clamp01(ox))));
        float tailNotch = (ox > 0.68f && abs(wy + 0.06f) < 0.16f)
            ? smoothstep01(0.68f, 0.86f, ox) * 0.45f
            : 0.0f;
        shapeMask = clamp01((1.0f - smoothstep01(0.80f, 0.96f, bodyD)) - tailNotch);
        float bellyGlow = smoothstep01(0.18f, 0.60f, wy) * (1.0f - smoothstep01(0.45f, 0.85f, abs(lx)));
        col = mix(rgb1, rgb2, clamp01(bellyGlow * 0.70f));
        float pr = length(float2(px + side * 0.12f, py + 0.05f));
        float glint = (1.0f - smoothstep01(0.13f, 0.24f, pr)) * pupilScale;
        col = mix(col, white, clamp01(glint * 0.85f));
    } else if (spec == 7) {
        // 7: VIGIL PRIME — 纯白超椭圆 p=2.4
        float tiltY = ly + lx * side * 0.08f;
        float d = safePow(safePow(abs(lx * 1.02f), 2.4f) + safePow(abs(tiltY * 1.04f), 2.4f), 1.0f / 2.4f);
        shapeMask = 1.0f - smoothstep01(0.82f, 0.97f, d);
        float pr = length(float2(px, py));
        internalMod = 1.0f - (1.0f - smoothstep01(0.22f, 0.34f, pr)) * 0.35f * pupilScale;
        col = mix(rgb1, white, max(0.0f, (1.0f - d) * 0.45f));
    } else {
        // 8: VIGIL LYNX — 斜切上扬琥珀光眸 + 动态垂直狭缝瞳核
        float tiltY = ly - lx * side * 0.22f;
        float d = length(float2(lx * 0.96f, tiltY * 1.15f));
        shapeMask = 1.0f - smoothstep01(0.82f, 0.97f, d);
        float slitWidth = 0.16f - slit * 0.08f;
        float slitMask = (1.0f - smoothstep01(slitWidth, slitWidth + 0.10f, abs(px)))
                       * (1.0f - smoothstep01(0.46f, 0.68f, abs(py)));
        internalMod = 1.0f - slitMask * 0.72f * pupilScale;
        col = mix(rgb1, rgb2, max(0.0f, (1.0f - d) * 0.35f));
    }

    float meniscus = 0.86f + 0.18f * (1.0f - clamp01(length(float2(lx * 0.6f, (ly + 0.22f) * 0.8f))));
    float lum = clamp01(shapeMask * lidMask * internalMod * meniscus * dim);
    return { lum, col, 0.0f, float3(0.0f) };
}

inline half4 compositeOverBacking(float3 fgRgb, float fgAlpha, float3 bgRgb, float bgAlpha) {
    float aFg = clamp01(fgAlpha);
    float aBg = clamp01(bgAlpha);
    float outA = aFg + aBg * (1.0f - aFg);
    if (outA <= 0.0005f) {
        return half4(0.0h);
    }
    float3 outPremul = clamp(fgRgb * aFg + bgRgb * aBg * (1.0f - aFg), 0.0f, 1.0f);
    return half4(half3(outPremul), half(clamp01(outA)));
}

inline float3 primeDotColor(float4 tintA) {
    return mix(hexRGB(0xE7635Bu), tintA.xyz, clamp01(tintA.w));
}

inline half4 renderOpticalEyes(
    float2 position,
    float2 size,
    float specimenId,
    float engineMode,
    float emotionId,
    float4 lidA,       // topL, topR, botL, botR
    float4 lidB,       // slopeL, slopeR, botArc, pupilScale
    float4 lidC,       // pupilShiftX, slit, dim, blink
    float4 gazeTime,   // gazeX, gazeY, timeSec, dpr
    float4 tintA,      // r1, g1, b1, tintMix
    float4 tintB       // r2, g2, b2, sleepMix
) {
    float cssW = max(size.x, 1.0f);
    float cssH = max(size.y, 1.0f);
    if (position.x < 0.0f || position.x > cssW || position.y < 0.0f || position.y > cssH) {
        return half4(0.0h);
    }

    int spec = int(round(specimenId));
    int emo = int(round(emotionId));
    bool isDotMatrix = engineMode >= 0.5f;
    bool isWholeFace = (spec >= 0 && spec <= 5);
    float sleepMix = clamp01(tintB.w);

    float gx = gazeTime.x;
    float gy = gazeTime.y;
    float timeSec = gazeTime.z;
    float dpr = max(gazeTime.w, 1.0f);

    float cy = cssH * 0.52f;
    float gap = cssW * 0.13f;
    float faceScale = min(cssW * 0.56f, cssH * 0.98f);

    if (!isDotMatrix) {
        // --------------------------------------------------------------------
        // 引擎 A：微光扫描线（自适应条纹步距 + WORKING 微光扫描波动）
        // --------------------------------------------------------------------
        float eyeW = cssW * 0.36f;
        float eyeH = cssH * 0.65f;
        float leftCx = cssW * 0.5f - gap * 0.5f - eyeW * 0.5f;
        float rightCx = cssW * 0.5f + gap * 0.5f + eyeW * 0.5f;

        EyeSample s = { 0.0f, float3(1.0f), 0.0f, float3(0.0f) };
        if (isWholeFace) {
            float ny = (position.y - cy) / faceScale;
            float nx = (position.x - cssW * 0.5f) / faceScale;
            if (ny >= -0.66f && ny <= 0.66f && nx >= -1.05f && nx <= 1.05f) {
                s = sampleWholeFace(nx, ny, spec, emo, lidA, lidB, lidC, tintA, tintB, gx, gy, timeSec, cssW);
            }
        } else {
            float ly = (position.y - cy) / (eyeH * 0.5f);
            float side = position.x < cssW * 0.5f ? -1.0f : 1.0f;
            float cx = side < 0.0f ? leftCx : rightCx;
            float lx = (position.x - cx) / (eyeW * 0.5f);
            if (ly >= -1.35f && ly <= 1.35f && lx >= -1.45f && lx <= 1.45f) {
                s = sampleSingleEye(lx, ly, side, spec, emo, lidA, lidB, lidC, tintA, tintB, gx, gy);
            }
        }

        // 自适应条纹步距：<=24pt 约 1.8~2.2pt (9~11 条)，96pt 约 3.05pt
        float pitchPt;
        if (cssH >= 72.0f) {
            pitchPt = 3.05f;
        } else if (cssH >= 32.0f) {
            pitchPt = 2.40f;
        } else if (cssH > 24.0f) {
            pitchPt = 2.10f;
        } else {
            pitchPt = clamp(cssH / 10.5f, 1.8f, 2.2f);
        }

        float phase = fract(position.y / pitchPt);
        float fw = clamp(0.45f / max(1.0f, pitchPt * dpr), 0.025f, 0.09f);
        float barMask = smoothstep01(0.0f, fw * 1.4f, phase)
                      * (1.0f - smoothstep01(0.68f - fw, 0.68f + fw, phase));
        float scanFactor = mix(0.22f, 1.0f, barMask);

        if (emo == 1) {
            float wave = 0.5f + 0.5f * sin(position.y * 0.28f - timeSec * 5.2f);
            scanFactor *= (0.90f + 0.16f * wave);
        }

        float fgAlpha = s.lum > 0.01f ? clamp01(s.lum * scanFactor) : 0.0f;
        half4 outColor = compositeOverBacking(s.rgb, fgAlpha, s.backingRgb, s.backingAlpha);

        // Vigil Prime (7) 眉心朱砂守心点（独立矢量圆，保证任何缩放下圆润不断裂）
        if (spec == 7) {
            float dotR = max(1.6f, cssH * 0.034f);
            float aa = max(0.35f, 0.70f / dpr);
            float dist = length(float2(position.x - cssW * 0.5f, position.y - (cy - eyeH * 0.62f)));
            float dotMask = 1.0f - smoothstep01(dotR - aa, dotR + aa, dist);
            if (dotMask > 0.005f) {
                float dotAlpha = dotMask * mix(0.92f, 0.25f, sleepMix);
                float3 dotRgb = primeDotColor(tintA);
                float outA = dotAlpha + float(outColor.a) * (1.0f - dotAlpha);
                float3 outPremul = clamp(dotRgb * dotAlpha + float3(outColor.rgb) * (1.0f - dotAlpha), 0.0f, 1.0f);
                outColor = half4(half3(outPremul), half(clamp01(outA)));
            }
        }

        return outColor;
    }

    // ------------------------------------------------------------------------
    // 引擎 B：高密度点阵（自适应 LED 网格圆点）
    // ------------------------------------------------------------------------
    // 全档位统一使用与设置页 30×17 同奇偶、同纵横比的偶数列精密网格，确保小尺寸下造型 1:1 忠实微缩：
    //   - >=120pt（设置页 168×96）：30×17 原生高密度；
    //   - >=48pt（卡片/三联舞台）：26×15；
    //   - <48pt（灵动岛 36×21 / 悬浮条 36×23）：22×13，精准保留 2×2 眉心方点、圆角轮廓、双眼暗隙与 2×2 瞳孔空洞。
    float cols;
    float rows;
    float fillW;
    float fillH;
    if (cssW >= 120.0f) {
        cols = 30.0f;
        rows = 17.0f;
        fillW = 0.88f;
        fillH = 0.80f;
    } else if (cssW >= 48.0f) {
        cols = 26.0f;
        rows = 15.0f;
        fillW = 0.90f;
        fillH = 0.84f;
    } else {
        cols = 22.0f;
        rows = 13.0f;
        fillW = 0.92f;
        fillH = 0.86f;
    }
    float compactMix = 1.0f - smoothstep01(38.0f, 84.0f, cssW);
    float cellX = (cssW * fillW) / cols;
    float cellY = (cssH * fillH) / rows;
    float gridLeft = (cssW - cols * cellX) * 0.5f;
    float gridTop = (cssH - rows * cellY) * 0.5f;
    float maxR = min(cellX, cellY) * 0.42f;

    float col = floor((position.x - gridLeft) / cellX);
    float row = floor((position.y - gridTop) / cellY);
    if (col < 0.0f || col >= cols || row < 0.0f || row >= rows) {
        return half4(0.0h);
    }

    float cxCell = gridLeft + (col + 0.5f) * cellX;
    float cyCell = gridTop + (row + 0.5f) * cellY;

    float eyeW = cssW * 0.37f;
    float eyeH = cssH * 0.66f;
    float leftCx = cssW * 0.5f - gap * 0.5f - eyeW * 0.5f;
    float rightCx = cssW * 0.5f + gap * 0.5f + eyeW * 0.5f;

    float side = cxCell < cssW * 0.5f ? -1.0f : 1.0f;
    float eyeCx = side < 0.0f ? leftCx : rightCx;
    float lx = (cxCell - eyeCx) / (eyeW * 0.5f);
    float ly = (cyCell - cy) / (eyeH * 0.5f);

    EyeSample s;
    if (isWholeFace) {
        float nx = (cxCell - cssW * 0.5f) / faceScale;
        float ny = (cyCell - cy) / faceScale;
        s = sampleWholeFace(nx, ny, spec, emo, lidA, lidB, lidC, tintA, tintB, gx, gy, timeSec, cssW);
    } else {
        s = sampleSingleEye(lx, ly, side, spec, emo, lidA, lidB, lidC, tintA, tintB, gx, gy);
    }

    if (spec == 7) {
        float dotHitDist = length(float2(cxCell - cssW * 0.5f, cyCell - (cy - eyeH * 0.62f)));
        if (dotHitDist < max(cellX * 0.72f, cssH * 0.032f)) {
            s.lum = mix(0.96f, 0.25f, sleepMix);
            s.rgb = primeDotColor(tintA);
        }
    }

    // 镜腔内部在点阵模式下也保留连续深邃暗底，避免在 #11151F 上透出灰底
    float continuousBackingAlpha = 0.0f;
    float3 continuousBackingRgb = float3(0.0f);
    if (spec == 0 || spec == 2 || spec == 3) {
        float nxP = (position.x - cssW * 0.5f) / faceScale;
        float nyP = (position.y - cy) / faceScale;
        EyeSample pSample = sampleWholeFace(nxP, nyP, spec, emo, lidA, lidB, lidC, tintA, tintB, gx, gy, timeSec, cssW);
        continuousBackingAlpha = pSample.backingAlpha;
        continuousBackingRgb = pSample.backingRgb;
    }

    float dist = length(position - float2(cxCell, cyCell));
    // 紧凑点阵下 AA 羽化严禁超过点半径的 34%，既保持 LED 圆点饱满，又防止相邻圆点糊成一片
    float aa = min(maxR * 0.34f, max(0.18f, 0.45f / dpr));

    float lum = s.lum;
    if (emo == 1 && lum > 0.04f) {
        float stepTick = floor(timeSec / 0.11f);
        float h = fract(sin((row * 31.0f + col * 17.0f + stepTick * 0.7f) * 12.9898f) * 43758.5453f);
        if (h > 0.88f) {
            lum *= 0.74f;
        }
    }

    float fgAlpha = 0.0f;
    float3 fgRgb = s.rgb;
    if (lum > 0.04f) {
        float clampedLum = clamp01(lum);
        // 紧凑尺寸温和增强瞳孔暗区与圆角肩部的对比度，同时保留 Codex 瓷环暗侧细节；
        // 大尺寸（>=84pt）compactMix = 0 保持原生线性响应不变
        float shapedLum = pow(clampedLum, mix(1.0f, 1.45f, compactMix));
        float radFloor = mix(0.36f, 0.28f, compactMix);
        float rad = maxR * (radFloor + (1.0f - radFloor) * shapedLum);
        float dotMask = 1.0f - smoothstep01(rad - aa, rad + aa, dist);
        float alphaFloor = mix(0.25f, 0.18f, compactMix);
        fgAlpha = (alphaFloor + (1.0f - alphaFloor) * shapedLum) * dotMask;
    } else if (cssW >= 80.0f && length(float2(lx * 0.85f, ly * 0.95f)) < 1.05f) {
        float rad = maxR * 0.34f;
        float dotMask = 1.0f - smoothstep01(rad - aa, rad + aa, dist);
        fgAlpha = 0.035f * dotMask;
        fgRgb = float3(1.0f);
    }

    return compositeOverBacking(fgRgb, fgAlpha, continuousBackingRgb, continuousBackingAlpha);
}

} // namespace vigil_eyes

vertex VertexOut opticalEyesVertex(uint vid [[vertex_id]]) {
    float2 positions[3] = {
        float2(-1.0f, -1.0f),
        float2( 3.0f, -1.0f),
        float2(-1.0f,  3.0f)
    };
    VertexOut out;
    out.position = float4(positions[vid], 0.0f, 1.0f);
    return out;
}

fragment half4 opticalEyesFragment(
    VertexOut in [[stage_in]],
    constant OpticalEyesUniforms& u [[buffer(0)]]
) {
    float cssW = max(u.sizeSpecEng.x, 1.0f);
    float cssH = max(u.sizeSpecEng.y, 1.0f);
    float dpr = max(u.emoMisc.y, 1.0f);
    float2 position = in.position.xy / dpr;
    float4 lidCWithBlink = float4(u.lidC.x, u.lidC.y, u.lidC.z, u.emoMisc.w);
    float4 gazeTime = float4(u.gaze.x, u.gaze.y, u.emoMisc.z, dpr);
    return vigil_eyes::renderOpticalEyes(
        position,
        float2(cssW, cssH),
        u.sizeSpecEng.z,
        u.sizeSpecEng.w,
        u.emoMisc.x,
        u.lidA,
        u.lidB,
        lidCWithBlink,
        gazeTime,
        u.tintA,
        u.tintB
    );
}
"""#
}

// MARK: - 动画状态机与不可变渲染配置

final class OpticalEyesAnimatorBox {
    var currentLid: OpticalEyeLidPose
    var currentTint: OpticalEyeTintPose
    var currentGaze: CGPoint = .zero
    var lastFrameTime: TimeInterval?

    var microSaccadeTarget: CGPoint = .zero
    var nextMicroSaccadeTime: TimeInterval = 0

    init(initialEmotion: OpticalEyeEmotion) {
        self.currentLid = initialEmotion.lidPose
        self.currentTint = initialEmotion.tintPose
    }

    struct FrameState {
        let pose: OpticalEyeLidPose
        let tint: OpticalEyeTintPose
        let gaze: CGPoint
        let timeSec: TimeInterval
        let isSettled: Bool
    }

    func needsTransition(to emotion: OpticalEyeEmotion) -> Bool {
        !currentLid.isApproximatelyEqual(to: emotion.lidPose, tolerance: 0.002)
            || !currentTint.isApproximatelyEqual(to: emotion.tintPose, tolerance: 0.004)
    }

    func desiredGaze(
        for emotion: OpticalEyeEmotion,
        targetGazeOverride: CGPoint?,
        pointerActive: Bool
    ) -> CGPoint {
        if emotion == .happy {
            return .zero
        } else if let override = targetGazeOverride, pointerActive {
            return override
        } else if emotion == .working {
            return microSaccadeTarget
        } else if emotion == .waiting {
            return CGPoint(x: 0, y: -0.35)
        } else {
            return .zero
        }
    }

    func needsGazeSettle(
        for emotion: OpticalEyeEmotion,
        targetGazeOverride: CGPoint?,
        pointerActive: Bool
    ) -> Bool {
        let desired = desiredGaze(
            for: emotion,
            targetGazeOverride: targetGazeOverride,
            pointerActive: pointerActive
        )
        return abs(currentGaze.x - desired.x) >= 0.004
            || abs(currentGaze.y - desired.y) >= 0.004
    }

    func step(
        now: TimeInterval,
        emotion: OpticalEyeEmotion,
        targetGazeOverride: CGPoint?,
        pointerActive: Bool,
        blinkValue: Float,
        reduceMotion: Bool
    ) -> FrameState {
        let targetLid = emotion.lidPose
        let targetTint = emotion.tintPose

        if reduceMotion {
            currentLid = targetLid
            currentTint = targetTint
            currentGaze = targetGazeOverride ?? .zero
            lastFrameTime = now
            return FrameState(pose: targetLid, tint: targetTint, gaze: currentGaze, timeSec: now, isSettled: true)
        }

        let rawDt = lastFrameTime.map { now - $0 } ?? (1.0 / 60.0)
        let dt = max(0.0, min(0.05, rawDt))
        lastFrameTime = now

        let morphFactor = Float(1.0 - exp(-7.5 * dt))
        currentLid = currentLid.lerped(toward: targetLid, factor: morphFactor)
        currentTint = currentTint.lerped(toward: targetTint, factor: morphFactor)

        let desiredGaze: CGPoint
        if emotion == .happy {
            desiredGaze = .zero
        } else if let override = targetGazeOverride, pointerActive {
            desiredGaze = override
        } else if emotion == .working {
            if now >= nextMicroSaccadeTime {
                // 不规则「读代码 / 思考」眼神扫视：幅度需在 36×21pt 折叠眼眸下肉眼清晰可见，
                // 避免连续停在原地或机械左右摆动
                let prevX = Double(microSaccadeTarget.x)
                var nextX = Double.random(in: -0.66...0.66)
                if abs(nextX - prevX) < 0.34 {
                    nextX = prevX >= 0
                        ? Double.random(in: -0.66 ... -0.22)
                        : Double.random(in: 0.22...0.66)
                }
                let nextY = Double.random(in: -0.28...0.24)
                microSaccadeTarget = CGPoint(x: nextX, y: nextY)
                // 大多数为 0.65~1.55s 灵动扫视，小概率停顿 1.8~2.4s 模拟短暂凝神思考
                let holdPause = Double.random(in: 0...1) < 0.22
                nextMicroSaccadeTime = now + (holdPause
                    ? Double.random(in: 1.8...2.4)
                    : Double.random(in: 0.65...1.55))
            }
            desiredGaze = microSaccadeTarget
        } else if emotion == .waiting {
            desiredGaze = CGPoint(x: 0, y: -0.35)
        } else {
            desiredGaze = .zero
        }

        let gazeSpeed = emotion == .working ? 13.5 : 10.0
        let gazeFactor = CGFloat(1.0 - exp(-gazeSpeed * dt))
        currentGaze = CGPoint(
            x: currentGaze.x + (desiredGaze.x - currentGaze.x) * gazeFactor,
            y: currentGaze.y + (desiredGaze.y - currentGaze.y) * gazeFactor
        )

        let lidSettled = currentLid.isApproximatelyEqual(to: targetLid, tolerance: 0.002)
        let tintSettled = currentTint.isApproximatelyEqual(to: targetTint, tolerance: 0.004)
        let gazeSettled = abs(currentGaze.x - desiredGaze.x) < 0.004
            && abs(currentGaze.y - desiredGaze.y) < 0.004
        let isSettled = lidSettled && tintSettled && gazeSettled && blinkValue <= 0.001

        if lidSettled {
            currentLid = targetLid
        }
        if tintSettled {
            currentTint = targetTint
        }
        if gazeSettled {
            currentGaze = desiredGaze
        }

        return FrameState(
            pose: currentLid,
            tint: currentTint,
            gaze: currentGaze,
            timeSec: now,
            isSettled: isSettled
        )
    }

    func snapStatic(emotion: OpticalEyeEmotion) -> FrameState {
        let targetLid = emotion.lidPose
        let targetTint = emotion.tintPose
        currentLid = targetLid
        currentTint = targetTint
        microSaccadeTarget = .zero
        if emotion == .waiting {
            currentGaze = CGPoint(x: 0, y: -0.35)
        } else {
            currentGaze = .zero
        }
        lastFrameTime = nil
        return FrameState(pose: targetLid, tint: targetTint, gaze: currentGaze, timeSec: 0, isSettled: true)
    }
}

struct OpticalEyesRenderConfig: Equatable, Sendable {
    let specimen: OpticalEyeSpecimen
    let emotion: OpticalEyeEmotion
    let engine: OpticalEyeRenderEngine
    let width: CGFloat
    let height: CGFloat
    let displayScale: CGFloat
    let isVisible: Bool
    let drawerVisible: Bool
    let reduceMotion: Bool
    let gazeEnabled: Bool
    let pointerActive: Bool
    let blinkPhaseOffset: TimeInterval
}

// MARK: - 弱引用 CADisplayLink 代理（防止 target 强引用形成循环）

private final class WeakDisplayLinkProxy: NSObject {
    weak var owner: OpticalEyesMetalNSView?

    init(owner: OpticalEyesMetalNSView) {
        self.owner = owner
        super.init()
    }

    @objc func handleDisplayLink(_ link: CADisplayLink) {
        MainActor.assumeIsolated {
            owner?.displayLinkTick(link)
        }
    }
}

// MARK: - 透明 CAMetalLayer 宿主视图（原生 CADisplayLink 驱动，零 SwiftUI body/layout 开销）

final class OpticalEyesMetalNSView: NSView {
    private static let blinkDuration: TimeInterval = 0.18
    private static let doubleBlinkGap: TimeInterval = 0.13

    private var config: OpticalEyesRenderConfig?
    private weak var gazeTracker: OpticalEyesGazeTracker?
    private var animator: OpticalEyesAnimatorBox?

    private var metalDisplayLink: CADisplayLink?
    private var displayLinkProxy: WeakDisplayLinkProxy?
    private var activeCadenceInterval: TimeInterval?
    private var lastStepTimestamp: TimeInterval?
    private var forceNextTick: Bool = false

    private var pendingBlinkWorkItem: DispatchWorkItem?
    private var isBlinkActive: Bool = false
    private var blinkStartUptime: TimeInterval = 0
    private var pendingDoubleBlink: Bool = false
    private var scheduledBlinkKey: String?

    private var latestUniforms: OpticalEyesUniforms?
    private var lastRenderedUniforms: OpticalEyesUniforms?
    private var lastDrawableSize: CGSize = .zero

    var currentUniformsForSnapshot: OpticalEyesUniforms? { latestUniforms }

    /// 当前是否挂载活跃的 CADisplayLink（0 Hz 静止/隐藏/ReduceMotion 态为 false）。
    var isDisplayLinkActive: Bool { metalDisplayLink != nil }

    /// 当前 DisplayLink 锁定的软件帧间隔（nil 表示 0 Hz）。
    var currentCadenceInterval: TimeInterval? { activeCadenceInterval }

    override var wantsUpdateLayer: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layerContentsRedrawPolicy = .never
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        metalDisplayLink?.invalidate()
        pendingBlinkWorkItem?.cancel()
    }

    override func makeBackingLayer() -> CALayer {
        let metalLayer = CAMetalLayer()
        metalLayer.device = OpticalEyesMetalPipeline.shared.device
        metalLayer.pixelFormat = .bgra8Unorm
        metalLayer.isOpaque = false
        metalLayer.framebufferOnly = true
        metalLayer.backgroundColor = CGColor.clear
        metalLayer.presentsWithTransaction = false
        metalLayer.displaySyncEnabled = false
        metalLayer.maximumDrawableCount = 2
        return metalLayer
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        nil
    }

    override func layout() {
        super.layout()
        renderFrameIfNeeded(force: false)
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        super.viewWillMove(toWindow: newWindow)
        if newWindow == nil {
            stopDisplayLink()
            cancelBlink()
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil {
            renderFrameIfNeeded(force: true)
            updateDisplayLinkState()
            rescheduleBlinkIfNeeded()
        } else {
            stopDisplayLink()
            cancelBlink()
        }
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        if window != nil {
            renderFrameIfNeeded(force: true)
        }
    }

    /// 供离屏/兼容路径直接推入预计算 Uniforms。
    func update(uniforms: OpticalEyesUniforms) {
        latestUniforms = uniforms
        renderFrameIfNeeded(force: false)
    }

    /// 应用不可变渲染配置与弱引用视线追踪器；仅在必要时启动/切换 CADisplayLink。
    func apply(config newConfig: OpticalEyesRenderConfig, gazeTracker newTracker: OpticalEyesGazeTracker?) {
        let previousConfig = self.config
        self.config = newConfig
        self.gazeTracker = newConfig.gazeEnabled ? newTracker : nil

        if animator == nil {
            animator = OpticalEyesAnimatorBox(initialEmotion: newConfig.emotion)
        }
        guard let animator else { return }

        let isEffectivelyVisible = newConfig.isVisible && newConfig.drawerVisible

        // 首次配置：立即同步静态帧，保证 ImageRenderer / 截图测试首帧即可读取完整 Uniforms
        if previousConfig == nil {
            let staticFrame = animator.snapStatic(emotion: newConfig.emotion)
            latestUniforms = makeUniforms(
                config: newConfig,
                pose: staticFrame.pose,
                tint: staticFrame.tint,
                gaze: staticFrame.gaze,
                blink: 0,
                timeSec: staticFrame.timeSec
            )
            if isEffectivelyVisible {
                renderFrameIfNeeded(force: false)
            }
            updateDisplayLinkState()
            rescheduleBlinkIfNeeded()
            return
        }

        let geometryOrStyleChanged = previousConfig?.specimen != newConfig.specimen
            || previousConfig?.engine != newConfig.engine
            || previousConfig?.width != newConfig.width
            || previousConfig?.height != newConfig.height
            || previousConfig?.displayScale != newConfig.displayScale
        let emotionChanged = previousConfig?.emotion != newConfig.emotion
        let visibilityChanged = previousConfig?.isVisible != newConfig.isVisible
            || previousConfig?.drawerVisible != newConfig.drawerVisible
        let reduceMotionChanged = previousConfig?.reduceMotion != newConfig.reduceMotion
        let pointerChanged = previousConfig?.pointerActive != newConfig.pointerActive

        if !isEffectivelyVisible {
            cancelBlink()
            stopDisplayLink()
            if geometryOrStyleChanged || emotionChanged || visibilityChanged {
                let staticFrame = animator.snapStatic(emotion: newConfig.emotion)
                latestUniforms = makeUniforms(
                    config: newConfig,
                    pose: staticFrame.pose,
                    tint: staticFrame.tint,
                    gaze: staticFrame.gaze,
                    blink: 0,
                    timeSec: staticFrame.timeSec
                )
            }
            return
        }

        if newConfig.reduceMotion {
            cancelBlink()
            stopDisplayLink()
            if geometryOrStyleChanged || emotionChanged || visibilityChanged || reduceMotionChanged || pointerChanged {
                let staticFrame = animator.snapStatic(emotion: newConfig.emotion)
                latestUniforms = makeUniforms(
                    config: newConfig,
                    pose: staticFrame.pose,
                    tint: staticFrame.tint,
                    gaze: staticFrame.gaze,
                    blink: 0,
                    timeSec: staticFrame.timeSec
                )
                renderFrameIfNeeded(force: false)
            }
            return
        }

        if emotionChanged || pointerChanged || visibilityChanged || reduceMotionChanged {
            forceNextTick = true
        }

        // 先刷新眨眼调度状态，确保切换至 .verified/.sleep/.happy/.suspicious 时立即取消进行中的眨眼再评估帧率
        rescheduleBlinkIfNeeded()

        let targetInterval = desiredCadenceInterval(for: newConfig)
        if targetInterval == nil {
            let staticFrame = animator.snapStatic(emotion: newConfig.emotion)
            latestUniforms = makeUniforms(
                config: newConfig,
                pose: staticFrame.pose,
                tint: staticFrame.tint,
                gaze: staticFrame.gaze,
                blink: 0,
                timeSec: staticFrame.timeSec
            )
            renderFrameIfNeeded(force: false)
            stopDisplayLink()
        } else {
            if geometryOrStyleChanged || (visibilityChanged && window != nil) {
                latestUniforms = makeUniforms(
                    config: newConfig,
                    pose: animator.currentLid,
                    tint: animator.currentTint,
                    gaze: animator.currentGaze,
                    blink: currentBlinkValue(at: ProcessInfo.processInfo.systemUptime),
                    timeSec: animator.lastFrameTime ?? 0
                )
                renderFrameIfNeeded(force: false)
            }
            updateDisplayLinkState()
        }
    }

    // MARK: - CADisplayLink 调度与软件帧间隔限速

    static func preferredFrameRateRange(for interval: TimeInterval) -> CAFrameRateRange {
        if interval <= 1.0 / 60.0 {
            return CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        } else if interval <= 1.0 / 25.0 {
            return CAFrameRateRange(minimum: 20, maximum: 30, preferred: 30)
        } else {
            return CAFrameRateRange(minimum: 10, maximum: 15, preferred: 12)
        }
    }

    static func isCompactPill(width: CGFloat, height: CGFloat) -> Bool {
        width <= 48 && height <= 28
    }

    static func effectiveShaderTime(
        timeSec: TimeInterval,
        emotion: OpticalEyeEmotion,
        engine: OpticalEyeRenderEngine,
        quantizeDotMatrixTime: Bool
    ) -> Float {
        guard emotion == .working else {
            return 0
        }
        var wrapped = timeSec.truncatingRemainder(dividingBy: 3600.0)
        if quantizeDotMatrixTime && engine == .dotMatrix {
            // 与 Metal 片元着色器 `floor(timeSec / 0.11f)` 完全对齐，消除空帧 GPU 提交。
            wrapped = floor(wrapped / 0.11) * 0.11
        }
        return Float(wrapped)
    }

    func effectiveCadenceInterval(for config: OpticalEyesRenderConfig) -> TimeInterval? {
        desiredCadenceInterval(for: config)
    }

    private func desiredCadenceInterval(for config: OpticalEyesRenderConfig) -> TimeInterval? {
        guard config.isVisible, config.drawerVisible, !config.reduceMotion else {
            return nil
        }
        let targetGaze = config.gazeEnabled ? gazeTracker?.targetGaze : nil
        let needsTransition = animator?.needsTransition(to: config.emotion) ?? false
        let gazeSettling = animator?.needsGazeSettle(
            for: config.emotion,
            targetGazeOverride: targetGaze,
            pointerActive: config.pointerActive
        ) ?? false
        let isCompactPill = Self.isCompactPill(width: config.width, height: config.height)
        // 36×21 紧凑刘海眼眸无鼠标追踪需求：微扫视/眨眼最高控制在 30 Hz，避免 120 Hz 空转与 drawable 等待抖动。
        let highRateGaze = gazeSettling && (!isCompactPill || config.pointerActive)
        let isTransient = needsTransition || isBlinkActive || config.pointerActive || highRateGaze

        // 着色器仅在 .working (emo == 1) 消费 timeSec；.alert / .waiting 稳态无逐帧像素变化，直接停表至 0 Hz。
        if !isTransient && (config.emotion == .alert || config.emotion == .waiting) {
            return nil
        }

        guard let interval = OpticalEyesCadencePolicy.frameInterval(
            emotion: config.emotion,
            engine: config.engine,
            isVisible: config.isVisible,
            drawerVisible: config.drawerVisible,
            reduceMotion: config.reduceMotion,
            isTransientActive: isTransient
        ) else {
            return nil
        }
        if isCompactPill && !config.pointerActive {
            return max(interval, 1.0 / 30.0)
        }
        return interval
    }

    private func updateDisplayLinkState() {
        guard window != nil,
              let config,
              let interval = desiredCadenceInterval(for: config) else {
            stopDisplayLink()
            return
        }

        if let existing = metalDisplayLink {
            if let active = activeCadenceInterval, abs(active - interval) > 0.0005 {
                existing.preferredFrameRateRange = Self.preferredFrameRateRange(for: interval)
                activeCadenceInterval = interval
            }
            return
        }

        let proxy = WeakDisplayLinkProxy(owner: self)
        let link = displayLink(target: proxy, selector: #selector(WeakDisplayLinkProxy.handleDisplayLink(_:)))
        link.preferredFrameRateRange = Self.preferredFrameRateRange(for: interval)
        link.add(to: .main, forMode: .common)
        displayLinkProxy = proxy
        metalDisplayLink = link
        activeCadenceInterval = interval
        lastStepTimestamp = nil
        forceNextTick = true
    }

    private func stopDisplayLink() {
        metalDisplayLink?.invalidate()
        metalDisplayLink = nil
        displayLinkProxy = nil
        activeCadenceInterval = nil
        lastStepTimestamp = nil
        forceNextTick = false
    }

    fileprivate func displayLinkTick(_ link: CADisplayLink) {
        guard window != nil,
              let config,
              let animator,
              config.isVisible,
              config.drawerVisible,
              !config.reduceMotion else {
            stopDisplayLink()
            return
        }

        let now = ProcessInfo.processInfo.systemUptime
        var blinkJustFinished = false
        let blinkValue: Float
        if isBlinkActive {
            let elapsed = now - blinkStartUptime
            if elapsed >= Self.blinkDuration {
                blinkValue = 0
                isBlinkActive = false
                blinkJustFinished = true
                if pendingDoubleBlink {
                    pendingDoubleBlink = false
                    scheduleSingleBlink(after: Self.doubleBlinkGap, isSecondOfDouble: true)
                } else {
                    scheduleNextBlink(isInitial: false)
                }
            } else {
                let phase = Float(max(0, elapsed) / Self.blinkDuration)
                blinkValue = sin(phase * .pi)
            }
        } else {
            blinkValue = 0
        }

        let targetInterval = activeCadenceInterval ?? desiredCadenceInterval(for: config) ?? (1.0 / 30.0)
        // ProMotion 120Hz 屏幕上严格执行软件限速，避免 30Hz/12Hz 稳态被过提交至 120Hz
        if !forceNextTick, !blinkJustFinished, let last = lastStepTimestamp, now - last < targetInterval * 0.85 {
            return
        }
        forceNextTick = false
        lastStepTimestamp = now

        let frame = animator.step(
            now: now,
            emotion: config.emotion,
            targetGazeOverride: config.gazeEnabled ? gazeTracker?.targetGaze : nil,
            pointerActive: config.pointerActive,
            blinkValue: blinkValue,
            reduceMotion: config.reduceMotion
        )
        let isTransientMotion = isBlinkActive
            || config.pointerActive
            || animator.needsTransition(to: config.emotion)
            || animator.needsGazeSettle(
                for: config.emotion,
                targetGazeOverride: config.gazeEnabled ? gazeTracker?.targetGaze : nil,
                pointerActive: config.pointerActive
            )
        latestUniforms = makeUniforms(
            config: config,
            pose: frame.pose,
            tint: frame.tint,
            gaze: frame.gaze,
            blink: blinkValue,
            timeSec: frame.timeSec,
            quantizeDotMatrixTime: !isTransientMotion
        )
        renderFrameIfNeeded(force: false)

        // 收敛或眨眼落稳当帧立即降频 / 停止 DisplayLink，绝不等固定定时器
        if frame.isSettled || blinkJustFinished {
            updateDisplayLinkState()
        }
    }

    // MARK: - 纯时间戳自然眨眼调度（零 Task.sleep 8ms 轮询）

    private func currentBlinkValue(at now: TimeInterval) -> Float {
        guard isBlinkActive else { return 0 }
        let elapsed = now - blinkStartUptime
        guard elapsed >= 0, elapsed < Self.blinkDuration else { return 0 }
        return sin(Float(elapsed / Self.blinkDuration) * .pi)
    }

    private func shouldBlink(for config: OpticalEyesRenderConfig) -> Bool {
        guard window != nil,
              config.isVisible,
              config.drawerVisible,
              !config.reduceMotion else {
            return false
        }
        return config.emotion == .idle || config.emotion == .working || config.emotion == .waiting
    }

    private func rescheduleBlinkIfNeeded() {
        guard let config, shouldBlink(for: config) else {
            cancelBlink()
            return
        }
        let key = "\(config.emotion.rawValue)-\(config.isVisible)-\(config.drawerVisible)-\(config.reduceMotion)-\(config.blinkPhaseOffset)"
        if key == scheduledBlinkKey {
            return
        }
        cancelBlink()
        scheduledBlinkKey = key
        scheduleNextBlink(isInitial: true)
    }

    private func scheduleNextBlink(isInitial: Bool) {
        guard let config, shouldBlink(for: config) else {
            cancelBlink()
            return
        }
        let delay: TimeInterval = isInitial
            ? max(0.35, 2.6 + config.blinkPhaseOffset)
            : (2.6 + Double.random(in: 0...2.8))
        scheduleSingleBlink(after: delay, isSecondOfDouble: false)
    }

    private func scheduleSingleBlink(after delay: TimeInterval, isSecondOfDouble: Bool) {
        pendingBlinkWorkItem?.cancel()
        let workItem = DispatchWorkItem { [weak self] in
            self?.beginBlink(isSecondOfDouble: isSecondOfDouble)
        }
        pendingBlinkWorkItem = workItem
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: workItem)
    }

    private func beginBlink(isSecondOfDouble: Bool) {
        pendingBlinkWorkItem = nil
        guard let config, shouldBlink(for: config) else {
            cancelBlink()
            return
        }
        pendingDoubleBlink = !isSecondOfDouble && Double.random(in: 0...1) < 0.24
        blinkStartUptime = ProcessInfo.processInfo.systemUptime
        isBlinkActive = true
        lastStepTimestamp = nil
        forceNextTick = true
        updateDisplayLinkState()
    }

    private func cancelBlink() {
        pendingBlinkWorkItem?.cancel()
        pendingBlinkWorkItem = nil
        scheduledBlinkKey = nil
        pendingDoubleBlink = false
        if isBlinkActive {
            isBlinkActive = false
            blinkStartUptime = 0
        }
    }

    // MARK: - Uniform 构建与按需 GPU 提交

    private func makeUniforms(
        config: OpticalEyesRenderConfig,
        pose: OpticalEyeLidPose,
        tint: OpticalEyeTintPose,
        gaze: CGPoint,
        blink: Float,
        timeSec: TimeInterval,
        quantizeDotMatrixTime: Bool = false
    ) -> OpticalEyesUniforms {
        let shaderTime = Self.effectiveShaderTime(
            timeSec: timeSec,
            emotion: config.emotion,
            engine: config.engine,
            quantizeDotMatrixTime: quantizeDotMatrixTime
        )
        return OpticalEyesUniforms.make(
            widthPt: Float(config.width),
            heightPt: Float(config.height),
            specimen: config.specimen,
            emotion: config.emotion,
            engine: config.engine,
            dpr: Float(max(config.displayScale, 1)),
            timeSec: shaderTime,
            blink: blink,
            pose: pose,
            gazeX: Float(gaze.x),
            gazeY: Float(gaze.y),
            tint: tint
        )
    }

    private func renderFrameIfNeeded(force: Bool) {
        let pipeline = OpticalEyesMetalPipeline.shared
        guard pipeline.isReady,
              let commandQueue = pipeline.commandQueue,
              let pipelineState = pipeline.pipelineState,
              let metalLayer = layer as? CAMetalLayer,
              let window,
              bounds.width >= 1,
              bounds.height >= 1,
              let rawUniforms = latestUniforms else {
            return
        }

        let scale = max(window.backingScaleFactor, 1.0)
        if metalLayer.contentsScale != scale {
            metalLayer.contentsScale = scale
        }

        let drawableSize = CGSize(
            width: max(1.0, (bounds.width * scale).rounded()),
            height: max(1.0, (bounds.height * scale).rounded())
        )
        let sizeChanged = (drawableSize != lastDrawableSize)
        if sizeChanged {
            metalLayer.drawableSize = drawableSize
        }

        var effectiveUniforms = rawUniforms
        effectiveUniforms.emoMisc.y = Float(scale)

        if !force && !sizeChanged && effectiveUniforms == lastRenderedUniforms {
            return
        }

        guard let drawable = metalLayer.nextDrawable(),
              let commandBuffer = commandQueue.makeCommandBuffer() else {
            return
        }

        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = drawable.texture
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].storeAction = .store
        pass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)

        guard let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: pass) else {
            return
        }

        encoder.setRenderPipelineState(pipelineState)
        encoder.setFragmentBytes(
            &effectiveUniforms,
            length: MemoryLayout<OpticalEyesUniforms>.stride,
            index: 0
        )
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
        encoder.endEncoding()

        commandBuffer.present(drawable)
        commandBuffer.commit()

        lastRenderedUniforms = effectiveUniforms
        lastDrawableSize = drawableSize
    }
}

// MARK: - SwiftUI Representable 桥接（持久化单一 CAMetalLayer，切帧率零重建）

struct OpticalEyesMetalRepresentable: NSViewRepresentable {
    let config: OpticalEyesRenderConfig
    let gazeTracker: OpticalEyesGazeTracker?

    func makeNSView(context: Context) -> OpticalEyesMetalNSView {
        let view = OpticalEyesMetalNSView(frame: .zero)
        view.apply(config: config, gazeTracker: gazeTracker)
        return view
    }

    func updateNSView(_ nsView: OpticalEyesMetalNSView, context: Context) {
        nsView.apply(config: config, gazeTracker: gazeTracker)
    }
}
