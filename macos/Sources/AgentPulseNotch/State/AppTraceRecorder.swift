import Foundation
import os

// ============================================================================
// AppTraceRecorder — 轻量级「黑匣子执行 Trace」记录器
// ----------------------------------------------------------------------------
// 将 macOS 端核心生命周期、Socket 连接诊断与用户主动操作异步落盘到
// `~/Library/Logs/AgentPulse/app-trace.jsonl`（与 daemon-trace.jsonl 同 schema），
// 并在关键事件同步转发到统一日志（os.Logger）以便 Console.app 检索。
//
// 严格遵循：
// - 串行 utility 队列异步写盘，绝不阻塞 MainActor / UI 线程；
// - 完全 fail-safe，任何磁盘/编码异常均静默兜底，绝不崩溃；
// - 单文件上限 2MB，自动轮转至 `app-trace.1.jsonl`（总计 ≤ 4MB）。
// ============================================================================

public final class AppTraceRecorder: Sendable {

    public static let shared = AppTraceRecorder()

    private static let maxFileBytes: UInt64 = 2 * 1024 * 1024
    private static let sourceTag = "app"
    private static let osLogEvents: Set<String> = [
        "app_launch",
        "socket_disconnected",
        "socket_decode_error",
        "system_wake_reconnect",
    ]

    private let queue = DispatchQueue(label: "com.agentpulse.app-trace", qos: .utility)
    // Owned exclusively by serial `queue`.
    private let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        return encoder
    }()
    private let logger = Logger(subsystem: "com.agentpulse.notch", category: "trace")
    private let directoryURL: URL
    private let logFileURL: URL
    private let rotatedLogFileURL: URL
    private let pid: Int32
    private let suppressWrites: Bool

    private static var isRunningUnderXCTest: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || NSClassFromString("XCTestCase") != nil
    }

    public init(directoryURL: URL? = nil) {
        let resolvedDir = directoryURL
            ?? FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Logs/Vigil", isDirectory: true)
        self.directoryURL = resolvedDir
        self.logFileURL = resolvedDir.appendingPathComponent("app-trace.jsonl", isDirectory: false)
        self.rotatedLogFileURL = resolvedDir.appendingPathComponent("app-trace.1.jsonl", isDirectory: false)
        self.pid = ProcessInfo.processInfo.processIdentifier
        self.suppressWrites = (directoryURL == nil) && Self.isRunningUnderXCTest
    }

    /// 异步记录一条 Trace 事件（线程安全，可从任意 Actor/线程调用）。
    public func record(_ event: String, data: [String: String] = [:]) {
        guard !suppressWrites else { return }
        let now = Date()
        let ts = Int64(now.timeIntervalSince1970 * 1000)
        let iso = now.ISO8601Format(Date.ISO8601FormatStyle(includingFractionalSeconds: true))

        if Self.osLogEvents.contains(event) {
            let detail = Self.formatLogDetail(data)
            if event == "socket_decode_error" || event == "socket_disconnected" {
                logger.error("[\(event, privacy: .public)] \(detail, privacy: .public)")
            } else {
                logger.notice("[\(event, privacy: .public)] \(detail, privacy: .public)")
            }
        }

        let entry = TraceLine(
            ts: ts,
            iso: iso,
            pid: pid,
            source: Self.sourceTag,
            event: event,
            data: data
        )

        queue.async { [self] in
            self.writeEntry(entry)
        }
    }

    // MARK: - Private

    private func writeEntry(_ entry: TraceLine) {
        do {
            var lineData = try encoder.encode(entry)
            lineData.append(0x0A)

            let fileManager = FileManager.default
            if !fileManager.fileExists(atPath: directoryURL.path) {
                try fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)
            }

            rotateIfNeeded(fileManager: fileManager, incomingBytes: UInt64(lineData.count))

            if !fileManager.fileExists(atPath: logFileURL.path) {
                try lineData.write(to: logFileURL)
            } else {
                let handle = try FileHandle(forWritingTo: logFileURL)
                defer { try? handle.close() }
                try handle.seekToEnd()
                try handle.write(contentsOf: lineData)
            }
        } catch {
            // Fail-safe: 诊断日志写入失败绝不影响主流程或引发崩溃。
        }
    }

    private func rotateIfNeeded(fileManager: FileManager, incomingBytes: UInt64) {
        guard fileManager.fileExists(atPath: logFileURL.path),
              let attrs = try? fileManager.attributesOfItem(atPath: logFileURL.path),
              let currentSize = (attrs[.size] as? NSNumber)?.uint64Value
        else {
            return
        }

        let exceedsLimit = currentSize >= Self.maxFileBytes
            || (currentSize > 0 && currentSize &+ incomingBytes > Self.maxFileBytes)
        guard exceedsLimit else { return }

        if fileManager.fileExists(atPath: rotatedLogFileURL.path) {
            try? fileManager.removeItem(at: rotatedLogFileURL)
        }
        try? fileManager.moveItem(at: logFileURL, to: rotatedLogFileURL)
    }

    private static func formatLogDetail(_ data: [String: String]) -> String {
        guard !data.isEmpty else { return "-" }
        return data
            .sorted(by: { $0.key < $1.key })
            .map { "\($0.key)=\($0.value)" }
            .joined(separator: " ")
    }
}

// MARK: - JSON Line Schema

private struct TraceLine: Encodable, Sendable {
    let ts: Int64
    let iso: String
    let pid: Int32
    let source: String
    let event: String
    let data: [String: String]

    private struct DynamicCodingKey: CodingKey {
        let stringValue: String
        let intValue: Int?

        init?(stringValue: String) {
            self.stringValue = stringValue
            self.intValue = nil
        }

        init?(intValue: Int) {
            return nil
        }
    }

    private static let reservedKeys: Set<String> = ["ts", "iso", "pid", "source", "event"]

    func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: DynamicCodingKey.self)

        func encodeField<T: Encodable>(_ value: T, key: String) throws {
            guard let codingKey = DynamicCodingKey(stringValue: key) else { return }
            try container.encode(value, forKey: codingKey)
        }

        try encodeField(ts, key: "ts")
        try encodeField(iso, key: "iso")
        try encodeField(pid, key: "pid")
        try encodeField(source, key: "source")
        try encodeField(event, key: "event")

        for (key, value) in data.sorted(by: { $0.key < $1.key }) {
            guard !Self.reservedKeys.contains(key) else { continue }
            try encodeField(value, key: key)
        }
    }
}
