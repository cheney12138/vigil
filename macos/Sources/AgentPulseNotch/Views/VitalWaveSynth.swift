import Foundation

// ============================================================================
// VitalWaveSynth — C^2 连续五次样条与心电复合波共享数学合成器
//
// 供灵动岛实时生命体征示波器（VigilPulseMonitorView / WaveInlinePulseMonitorView）
// 与设置页「关于」Hero 心电扫频图谱（SettingsSchematics）共同复用，保证零重复实现。
// ============================================================================

enum VitalWaveSynth {
    /// SplitMix64 确定性 64 位整数混洗（零内存分配）。
    static func splitMix64(_ state: UInt64) -> UInt64 {
        var z = state &+ 0x9E3779B97F4A7C15
        z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
        z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
        return z ^ (z >> 31)
    }

    /// 将 64 位无符号哈希均匀映射到 [0.0, 1.0)。
    static func hashUnit01(_ input: UInt64) -> Double {
        Double(splitMix64(input) >> 11) * (1.0 / 9007199254740992.0)
    }

    /// 一维 C^2 连续五次样条值噪声 [-1.0, 1.0]，用于平滑相位与包络调制。
    static func smoothNoise1D(_ x: Double, seed: UInt64) -> Double {
        let floorX = floor(x)
        let i0 = Int64(floorX)
        let i1 = i0 &+ 1
        let f = x - floorX
        let fade = f * f * f * (f * (f * 6.0 - 15.0) + 10.0)
        let v0 = hashUnit01(UInt64(bitPattern: i0) &+ seed) * 2.0 - 1.0
        let v1 = hashUnit01(UInt64(bitPattern: i1) &+ seed) * 2.0 - 1.0
        return v0 + (v1 - v0) * fade
    }

    /// 正负交替随机峰谷样条波：每一拍自动跨基线正负起伏，C^2 平滑零跳变。
    static func lobeWave1D(_ x: Double, seed: UInt64) -> Double {
        let floorX = floor(x)
        let i0 = Int64(floorX)
        let i1 = i0 &+ 1
        let f = x - floorX
        let fade = f * f * f * (f * (f * 6.0 - 15.0) + 10.0)
        let sign0: Double = (i0 & 1 == 0) ? 1.0 : -1.0
        let sign1: Double = -sign0
        let v0 = sign0 * (0.28 + 0.72 * hashUnit01(UInt64(bitPattern: i0) &+ seed))
        let v1 = sign1 * (0.28 + 0.72 * hashUnit01(UInt64(bitPattern: i1) &+ seed))
        return v0 + (v1 - v0) * fade
    }

    /// 锐利 QRS 心电复合波（P-Q-R-S-T），每拍峰值带轻微随机呼吸调制。
    static func ecgComplex(_ x: Double, seed: UInt64) -> Double {
        let beat = Int64(floor(x))
        let u = x - Double(beat)
        let beatAmp = 0.86 + 0.22 * hashUnit01(UInt64(bitPattern: beat) &+ seed)

        let pWave = 0.16 * exp(-pow((u - 0.18) / 0.046, 2))
        let qDip = -0.22 * exp(-pow((u - 0.34) / 0.017, 2))
        let rPeak = 1.00 * exp(-pow((u - 0.39) / 0.016, 2))
        let sDip = -0.36 * exp(-pow((u - 0.44) / 0.019, 2))
        let tWave = 0.24 * exp(-pow((u - 0.65) / 0.068, 2))
        return (pWave + qDip + rPeak + sDip + tWave) * beatAmp
    }

    /// 双峰警戒心跳/停滞脉冲（高张力紧凑双 R 峰，辨识度极高）。
    static func alertPulseComplex(_ x: Double, seed: UInt64) -> Double {
        let beat = Int64(floor(x))
        let u = x - Double(beat)
        let beatAmp = 0.90 + 0.16 * hashUnit01(UInt64(bitPattern: beat) &+ seed)

        let r1 = 1.00 * exp(-pow((u - 0.28) / 0.020, 2))
        let s1 = -0.44 * exp(-pow((u - 0.33) / 0.020, 2))
        let r2 = 0.72 * exp(-pow((u - 0.45) / 0.022, 2))
        let s2 = -0.28 * exp(-pow((u - 0.50) / 0.022, 2))
        let tremor = 0.09 * smoothNoise1D(x * 7.5, seed: seed &+ 31)
        return (r1 + s1 + r2 + s2 + tremor) * beatAmp
    }
}
