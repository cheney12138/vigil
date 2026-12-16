import Darwin
import Foundation
import Observation

// ============================================================================
// VigilResourceMonitor — 零空闲开销的 Vigil 系统资源（内存 + CPU）采样器
//
// 技术约束：
// - 直接通过 Darwin `proc_pid_rusage(pid, RUSAGE_INFO_V4, ...)` 读取内核态账本：
//   - `ri_phys_footprint`：与 macOS 活动监视器“内存”列一致的物理内存占用；
//   - `ri_user_time + ri_system_time`：通过 `mach_timebase_info` 换算为纳秒，兼容 arm64 / x86_64；
// - 严禁派生 `ps` / `top` 子进程；
// - 仅在菜单栏面板打开期间采样，关闭即刻停止并清空增量基线。
// ============================================================================

public enum VigilResourceLoadLevel: Equatable, Sendable {
    case light
    case moderate
    case heavy
}

public struct ProcessResourceSample: Equatable, Sendable {
    public let pid: pid_t
    public let memoryBytes: UInt64
    public let cpuPercent: Double

    public init(pid: pid_t, memoryBytes: UInt64, cpuPercent: Double) {
        self.pid = pid
        self.memoryBytes = memoryBytes
        self.cpuPercent = max(0, cpuPercent)
    }
}

public struct RawProcessUsageSample: Equatable, Sendable {
    public let pid: pid_t
    public let memoryBytes: UInt64
    public let cpuTimeNs: UInt64

    public init(pid: pid_t, memoryBytes: UInt64, cpuTimeNs: UInt64) {
        self.pid = pid
        self.memoryBytes = memoryBytes
        self.cpuTimeNs = cpuTimeNs
    }
}

public struct VigilResourceSnapshot: Equatable, Sendable {
    public let app: ProcessResourceSample
    public let daemon: ProcessResourceSample?
    public let hasCpuSample: Bool
    public let sampledAt: Date

    public init(
        app: ProcessResourceSample,
        daemon: ProcessResourceSample?,
        hasCpuSample: Bool,
        sampledAt: Date = Date()
    ) {
        self.app = app
        self.daemon = daemon
        self.hasCpuSample = hasCpuSample
        self.sampledAt = sampledAt
    }

    public var totalMemoryBytes: UInt64 {
        app.memoryBytes + (daemon?.memoryBytes ?? 0)
    }

    public var totalCpuPercent: Double {
        app.cpuPercent + (daemon?.cpuPercent ?? 0)
    }

    public var loadLevel: VigilResourceLoadLevel {
        let memMb = totalMemoryBytes
        if (!hasCpuSample || totalCpuPercent < 15.0) && memMb < 450 * 1_048_576 {
            return .light
        }
        if (!hasCpuSample || totalCpuPercent < 40.0) && memMb < 800 * 1_048_576 {
            return .moderate
        }
        return .heavy
    }

    public var statusLabel: String {
        switch loadLevel {
        case .light:
            return "后台轻载"
        case .moderate:
            return "运行平稳"
        case .heavy:
            return "负载偏高"
        }
    }

    public static func formatMemory(_ bytes: UInt64) -> String {
        if bytes == 0 {
            return "0 MB"
        }
        if bytes < 1_073_741_824 {
            let mb = max(1, Int((Double(bytes) / 1_048_576.0).rounded()))
            return "\(mb) MB"
        }
        return String(
            format: "%.1f GB",
            locale: Locale(identifier: "en_US_POSIX"),
            Double(bytes) / 1_073_741_824.0
        )
    }

    public static func formatCpu(_ percent: Double, hasSample: Bool = true) -> String {
        guard hasSample else {
            return "—"
        }
        let clamped = max(0, percent)
        if clamped < 0.05 {
            return "0.0%"
        }
        if clamped < 10.0 {
            return String(format: "%.1f%%", locale: Locale(identifier: "en_US_POSIX"), clamped)
        }
        return String(format: "%.0f%%", locale: Locale(identifier: "en_US_POSIX"), clamped)
    }
}

@MainActor
@Observable
public final class VigilResourceMonitor {
    public var snapshot: VigilResourceSnapshot?
    public private(set) var isSampling: Bool = false

    @ObservationIgnored private let sampler: @Sendable (pid_t) -> RawProcessUsageSample?
    @ObservationIgnored private let nowNsProvider: @Sendable () -> UInt64
    @ObservationIgnored private var previousRawByPid: [pid_t: RawProcessUsageSample] = [:]
    @ObservationIgnored private var previousWallNs: UInt64?
    @ObservationIgnored nonisolated(unsafe) private var samplingTask: Task<Void, Never>?

    private nonisolated static let machTimebase: mach_timebase_info_data_t = {
        var timebase = mach_timebase_info_data_t()
        let result = mach_timebase_info(&timebase)
        if result != KERN_SUCCESS || timebase.denom == 0 {
            return mach_timebase_info_data_t(numer: 1, denom: 1)
        }
        return timebase
    }()

    public init(
        sampler: @escaping @Sendable (pid_t) -> RawProcessUsageSample? = { VigilResourceMonitor.readProcessUsage(pid: $0) },
        nowNsProvider: @escaping @Sendable () -> UInt64 = { DispatchTime.now().uptimeNanoseconds }
    ) {
        self.sampler = sampler
        self.nowNsProvider = nowNsProvider
    }

    deinit {
        samplingTask?.cancel()
    }

    public nonisolated static func readProcessUsage(pid: pid_t) -> RawProcessUsageSample? {
        guard pid > 0 else { return nil }

        var info = rusage_info_v4()
        let result = withUnsafeMutablePointer(to: &info) { ptr -> Int32 in
            ptr.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { rusagePtr in
                proc_pid_rusage(pid, RUSAGE_INFO_V4, rusagePtr)
            }
        }
        guard result == 0 else { return nil }

        let totalTicks = Double(info.ri_user_time) + Double(info.ri_system_time)
        let cpuNs = UInt64((totalTicks * Double(machTimebase.numer) / Double(machTimebase.denom)).rounded())
        return RawProcessUsageSample(
            pid: pid,
            memoryBytes: info.ri_phys_footprint,
            cpuTimeNs: cpuNs
        )
    }

    public func sampleOnce(
        appPid: pid_t = ProcessInfo.processInfo.processIdentifier,
        daemonPid: pid_t?
    ) {
        let nowNs = nowNsProvider()
        let wallDeltaNs: UInt64? = previousWallNs.flatMap { prev in
            nowNs > prev ? (nowNs - prev) : nil
        }

        let rawApp = sampler(appPid) ?? RawProcessUsageSample(pid: appPid, memoryBytes: 0, cpuTimeNs: 0)
        let rawDaemon: RawProcessUsageSample? = daemonPid.flatMap { pid in
            pid > 0 ? sampler(pid) : nil
        }

        let appCpu = computeCpuPercent(for: rawApp, wallDeltaNs: wallDeltaNs)
        let daemonCpu = rawDaemon.map { computeCpuPercent(for: $0, wallDeltaNs: wallDeltaNs) }

        var nextRawByPid: [pid_t: RawProcessUsageSample] = [rawApp.pid: rawApp]
        if let rawDaemon {
            nextRawByPid[rawDaemon.pid] = rawDaemon
        }
        previousRawByPid = nextRawByPid
        previousWallNs = nowNs

        let appSample = ProcessResourceSample(
            pid: rawApp.pid,
            memoryBytes: rawApp.memoryBytes,
            cpuPercent: appCpu.percent
        )
        let daemonSample = rawDaemon.map { raw in
            ProcessResourceSample(
                pid: raw.pid,
                memoryBytes: raw.memoryBytes,
                cpuPercent: daemonCpu?.percent ?? 0
            )
        }
        let hasCpuSample = appCpu.hasDelta || (daemonCpu?.hasDelta ?? false)

        snapshot = VigilResourceSnapshot(
            app: appSample,
            daemon: daemonSample,
            hasCpuSample: hasCpuSample,
            sampledAt: Date()
        )
    }

    public func startSampling(daemonPidProvider: @escaping @MainActor () -> pid_t?) {
        samplingTask?.cancel()
        samplingTask = nil
        previousRawByPid.removeAll()
        previousWallNs = nil
        isSampling = true

        sampleOnce(daemonPid: daemonPidProvider())

        samplingTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(420))
            } catch {
                return
            }

            while !Task.isCancelled {
                guard let self, self.isSampling else { return }
                self.sampleOnce(daemonPid: daemonPidProvider())
                do {
                    try await Task.sleep(for: .milliseconds(1500))
                } catch {
                    return
                }
            }
        }
    }

    public func stopSampling() {
        samplingTask?.cancel()
        samplingTask = nil
        isSampling = false
        previousRawByPid.removeAll()
        previousWallNs = nil
    }

    private func computeCpuPercent(
        for raw: RawProcessUsageSample,
        wallDeltaNs: UInt64?
    ) -> (percent: Double, hasDelta: Bool) {
        guard let wallDeltaNs,
              wallDeltaNs > 0,
              let previous = previousRawByPid[raw.pid],
              raw.cpuTimeNs >= previous.cpuTimeNs else {
            return (0, false)
        }
        let cpuDeltaNs = raw.cpuTimeNs - previous.cpuTimeNs
        let percent = (Double(cpuDeltaNs) / Double(wallDeltaNs)) * 100.0
        return (max(0, percent), true)
    }
}
