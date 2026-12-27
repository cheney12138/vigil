import Darwin
import Foundation

// ============================================================================
// PulseSocketClient — POSIX Unix Domain Socket NDJSON client
// ----------------------------------------------------------------------------
// Deliberately NOT Network.framework: the daemon speaks AF_UNIX SOCK_STREAM with
// newline-delimited JSON. Raw Darwin sockets keep the dependency surface at zero
// and let us control SO_NOSIGPIPE (a closed daemon must never kill the notch app
// with SIGPIPE).
//
// Threading model: a single serial dispatch queue owns every piece of mutable
// socket state (`fileDescriptor`, read source, receive buffer). Public API may be
// called from any thread; it hops onto that queue. Handlers are invoked *on the
// socket queue*, so consumers must hop to the main actor themselves.
// ============================================================================

public final class PulseSocketClient: @unchecked Sendable {

    // MARK: - Constants

    private static let environmentSocketPathKey = "AGENT_PULSE_SOCKET_PATH"
    private static let reconnectDelay: TimeInterval = 1.5
    private static let sendTimeoutSeconds: Int = 2
    private static let maxLineBytes = 16 * 1024 * 1024
    private static let readChunkSize = 64 * 1024

    // MARK: - Public state

    public let socketPath: String

    // MARK: - Socket-owned state (serial queue only)

    private let queue = DispatchQueue(label: "com.agentpulse.notch.ipc", qos: .utility)
    private let decoder = JSONDecoder()
    private let encoderLock = NSLock()
    private let encoder = JSONEncoder()

    private var fileDescriptor: Int32 = -1
    private var readSource: DispatchSourceRead?
    private var receiveBuffer = Data()
    private var receiveScanOffset: Int = 0
    private var scratch = [UInt8](repeating: 0, count: PulseSocketClient.readChunkSize)

    private var messageHandler: (@Sendable (IpcServerMessage) -> Void)?
    private var statusHandler: (@Sendable (Bool) -> Void)?

    private var lastReportedStatus: Bool?
    private var pendingReconnect = false
    private var reconnectGeneration: UInt64 = 0
    private var isStopped = true
    private let peerPidLock = NSLock()
    private var _connectedPeerPid: pid_t?
    internal var onSendForTesting: (@Sendable (IpcClientMessage) -> Void)?
    internal var onSendRawJsonForTesting: (@Sendable (String) -> Void)?

    /// 当前已连接的 Unix Socket 对端（Vigil 后台守护进程）PID；未连接时为 nil。
    public var connectedPeerPid: pid_t? {
        peerPidLock.lock()
        defer { peerPidLock.unlock() }
        return _connectedPeerPid
    }

    // MARK: - Lifecycle

    public init(socketPath: String = PulseSocketClient.defaultSocketPath()) {
        self.socketPath = socketPath
    }

    deinit {
        let source = readSource
        readSource = nil
        let fd = fileDescriptor
        fileDescriptor = -1
        if let source {
            source.cancel()
        } else if fd >= 0 {
            Darwin.close(fd)
        }
    }

    public static func defaultSocketPath() -> String {
        if let raw = ProcessInfo.processInfo.environment[environmentSocketPathKey] {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return trimmed
            }
        }
        return "/tmp/agent-pulse-\(getuid()).sock"
    }

    // MARK: - Public API

    /// Begins connecting (and keeps retrying every 1.5s until `stop()`).
    ///
    /// Handlers are invoked on the internal serial socket queue, in wire order.
    public func start(
        onMessage: @escaping @Sendable (IpcServerMessage) -> Void,
        onStatusChange: @escaping @Sendable (Bool) -> Void
    ) {
        queue.async { [weak self] in
            guard let self else { return }
            self.messageHandler = onMessage
            self.statusHandler = onStatusChange
            if self.isStopped {
                self.isStopped = false
                self.lastReportedStatus = nil
                self.connect()
            } else if self.fileDescriptor < 0 && !self.pendingReconnect {
                self.connect()
            }
        }
    }

    /// Encodes `message` as one NDJSON line and writes it. Silently ignored when
    /// not connected (and never throws).
    ///
    /// v0.9: `.interactionResponse`（权限 allow/deny、问答 answer、fallback_native）
    /// 与 Phase 4 `.clientFocusState` / `.harnessWorkshopRefresh` 走同一条编码路径 ——
    /// `IpcClientMessage` 的编码器已把它序列化成对应 NDJSON 行，与 `src/ports/live.ts` 一致。
    public func send(_ message: IpcClientMessage) {
        onSendForTesting?(message)
        guard let payload = wireData(for: message) else { return }
        if let line = String(data: payload.dropLast(), encoding: .utf8) {
            onSendRawJsonForTesting?(line)
        }
        queue.async { [weak self] in
            guard let self, self.fileDescriptor >= 0 else { return }
            if !self.writeData(payload) {
                self.handleDisconnect(reason: "write_failed")
            }
        }
    }

    public func sendWorkspaceDisplayConfig(
        idleRetentionMinutes: Int,
        maxWorkspaces: Int,
        pinnedWorkspaceIds: [String] = []
    ) {
        sendRawEncodable(
            WorkspaceDisplayConfigPayload(
                idleRetentionMinutes: idleRetentionMinutes,
                maxWorkspaces: maxWorkspaces,
                pinnedWorkspaceIds: pinnedWorkspaceIds
            )
        )
    }

    public func sendClearCompletedWorkspaces() {
        sendRawEncodable(ClearCompletedWorkspacesPayload())
    }

    public func sendRuntimeGuardrailConfig(enabled: Bool) {
        sendRawEncodable(RuntimeGuardrailConfigPayload(enabled: enabled))
    }

    public func sendApprovalAuditRefresh() {
        send(.approvalAuditRefresh)
    }

    public func sendRevokeAlwaysAllowRule(sessionId: String?, ruleKey: String?, clearAll: Bool) {
        send(.revokeAlwaysAllowRule(sessionId: sessionId, ruleKey: ruleKey, clearAll: clearAll))
    }

    private func sendRawEncodable<T: Encodable>(_ message: T) {
        guard var payload = encodeJSON(message) else { return }
        if let line = String(data: payload, encoding: .utf8) {
            onSendRawJsonForTesting?(line)
        }
        payload.append(0x0A)
        queue.async { [weak self] in
            guard let self, self.fileDescriptor >= 0 else { return }
            if !self.writeData(payload) {
                self.handleDisconnect(reason: "write_failed")
            }
        }
    }

    private func encodeJSON<T: Encodable>(_ value: T) -> Data? {
        encoderLock.lock()
        defer { encoderLock.unlock() }
        return try? encoder.encode(value)
    }

    /// Cancels reconnects, tears the socket down and drops handlers.
    public func stop() {
        queue.async { [weak self] in
            guard let self else { return }
            self.isStopped = true
            self.pendingReconnect = false
            self.reconnectGeneration &+= 1
            self.teardownConnection()
            self.reportStatus(false)
            self.messageHandler = nil
            self.statusHandler = nil
        }
    }

    /// Immediately recovers the IPC socket or verifies an existing connection after wake.
    ///
    /// - When disconnected (`fileDescriptor < 0`), cancels any pending backoff timer and
    ///   connects immediately without waiting for the 1.5s retry delay.
    /// - When connected (`fileDescriptor >= 0`), probes the socket by sending `.getSnapshot`;
    ///   if writing fails (half-open/stale socket after sleep), immediately tears down and
    ///   schedules a clean reconnect.
    public func reconnectOrPing() {
        queue.async { [weak self] in
            guard let self, !self.isStopped else { return }
            if self.fileDescriptor < 0 {
                self.pendingReconnect = false
                self.reconnectGeneration &+= 1
                self.connect()
            } else if let payload = self.wireData(for: .getSnapshot),
                      !self.writeData(payload) {
                self.handleDisconnect(reason: "wake_ping_write_failed")
            }
        }
    }

    // MARK: - Connection

    private func connect() {
        guard !isStopped else { return }
        teardownConnection()
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            scheduleReconnect()
            return
        }

        // A daemon that dies mid-write must not raise SIGPIPE and take us down.
        var noSigPipe: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

        guard connectToDaemon(fd) else {
            Darwin.close(fd)
            scheduleReconnect()
            return
        }

        // Bound blocking socket writes (e.g., full kernel buffer / stalled daemon)
        // so writeData never stalls the serial IPC dispatch queue indefinitely.
        var sendTimeout = timeval(tv_sec: Self.sendTimeoutSeconds, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &sendTimeout, socklen_t(MemoryLayout<timeval>.size))

        fileDescriptor = fd
        updateConnectedPeerPid(from: fd)
        receiveBuffer.removeAll(keepingCapacity: true)
        receiveScanOffset = 0
        startReadSource(fd)

        AppTraceRecorder.shared.record("socket_connected", data: ["path": socketPath])
        reportStatus(true)
        if let payload = wireData(for: .subscribe) {
            if !writeData(payload) {
                handleDisconnect(reason: "subscribe_write_failed")
            }
        }
    }

    private func connectToDaemon(_ fd: Int32) -> Bool {
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)

        let pathBytes = Array(socketPath.utf8)
        let pathCapacity = MemoryLayout.size(ofValue: address.sun_path)
        guard !pathBytes.isEmpty, pathBytes.count < pathCapacity else { return false }

        withUnsafeMutablePointer(to: &address.sun_path) { pathPointer in
            pathPointer.withMemoryRebound(to: CChar.self, capacity: pathCapacity) { destination in
                for (index, byte) in pathBytes.enumerated() {
                    destination[index] = CChar(bitPattern: byte)
                }
                destination[pathBytes.count] = 0
            }
        }

        let result = withUnsafeMutablePointer(to: &address) { addressPointer -> Int32 in
            addressPointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { socketAddress in
                Darwin.connect(fd, socketAddress, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        return result == 0
    }

    private func updateConnectedPeerPid(from fd: Int32) {
        var peerPid: pid_t = 0
        var peerPidLen = socklen_t(MemoryLayout<pid_t>.size)
        // macOS AF_UNIX: SOL_LOCAL = 0, LOCAL_PEERPID = 0x002
        let resolved: pid_t?
        if getsockopt(fd, Int32(SOL_LOCAL), Int32(LOCAL_PEERPID), &peerPid, &peerPidLen) == 0,
           peerPid > 0 {
            resolved = peerPid
        } else {
            resolved = nil
        }
        peerPidLock.lock()
        _connectedPeerPid = resolved
        peerPidLock.unlock()
    }

    private func clearConnectedPeerPid() {
        peerPidLock.lock()
        _connectedPeerPid = nil
        peerPidLock.unlock()
    }

    private func startReadSource(_ fd: Int32) {
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in
            self?.receiveAvailable()
        }
        source.setCancelHandler {
            Darwin.close(fd)
        }
        readSource = source
        source.resume()
    }

    private func teardownConnection() {
        clearConnectedPeerPid()
        let source = readSource
        readSource = nil
        let fd = fileDescriptor
        fileDescriptor = -1
        receiveBuffer.removeAll(keepingCapacity: true)
        receiveScanOffset = 0
        if let source {
            // Close `fd` only in `source`'s cancel handler after GCD guarantees no more callbacks.
            source.cancel()
        } else if fd >= 0 {
            Darwin.close(fd)
        }
    }

    private func handleDisconnect(reason: String) {
        guard !isStopped else { return }
        AppTraceRecorder.shared.record("socket_disconnected", data: ["reason": reason])
        teardownConnection()
        reportStatus(false)
        scheduleReconnect()
    }

    private func scheduleReconnect() {
        guard !isStopped, !pendingReconnect else { return }
        pendingReconnect = true
        reconnectGeneration &+= 1
        let generation = reconnectGeneration
        queue.asyncAfter(deadline: .now() + Self.reconnectDelay) { [weak self] in
            guard let self, self.reconnectGeneration == generation else { return }
            self.pendingReconnect = false
            guard !self.isStopped else { return }
            self.connect()
        }
    }

    private func reportStatus(_ connected: Bool) {
        guard lastReportedStatus != connected else { return }
        lastReportedStatus = connected
        statusHandler?(connected)
    }

    // MARK: - Reading

    /// 使用 POSIX `memchr` 从指定 0-based 偏移扫描换行符（`0x0A`），兼容任意 `startIndex` 的 `Data` 切片。
    internal static func findNewlineOffset(in data: Data, startingAt offset: Int) -> Int? {
        guard offset >= 0, offset < data.count else { return nil }
        return data.withUnsafeBytes { raw -> Int? in
            guard let base = raw.baseAddress else { return nil }
            let remaining = data.count - offset
            guard let hit = Darwin.memchr(base.advanced(by: offset), Int32(0x0A), remaining) else {
                return nil
            }
            return base.distance(to: UnsafeRawPointer(hit))
        }
    }

    private func receiveAvailable() {
        guard fileDescriptor >= 0 else { return }

        let count = scratch.withUnsafeMutableBytes { raw -> Int in
            guard let base = raw.baseAddress else { return 0 }
            return Darwin.read(fileDescriptor, base, raw.count)
        }

        if count > 0 {
            receiveBuffer.append(contentsOf: scratch[0..<count])
            drainBufferedLines()
            return
        }
        if count == 0 {
            // Peer closed.
            handleDisconnect(reason: "peer_closed")
            return
        }
        let readErrno = errno
        if readErrno == EAGAIN || readErrno == EINTR {
            return
        }
        handleDisconnect(reason: "read_error_\(readErrno)")
    }

    private func drainBufferedLines() {
        let baseIndex = receiveBuffer.startIndex
        var consumedOffset = 0
        var linesToEmit: [Data] = []

        while let newlineOffset = Self.findNewlineOffset(
            in: receiveBuffer,
            startingAt: max(consumedOffset, receiveScanOffset)
        ) {
            let lineStart = baseIndex + consumedOffset
            let lineEnd = baseIndex + newlineOffset
            linesToEmit.append(Data(receiveBuffer[lineStart..<lineEnd]))
            consumedOffset = newlineOffset + 1
            receiveScanOffset = consumedOffset
        }

        if consumedOffset > 0 {
            receiveBuffer.removeSubrange(baseIndex..<(baseIndex + consumedOffset))
        }
        receiveScanOffset = receiveBuffer.count

        // Unterminated garbage larger than the frame budget: drop it instead of
        // letting the buffer grow without bound (OOM guard).
        if receiveBuffer.count > Self.maxLineBytes {
            receiveBuffer.removeAll(keepingCapacity: true)
            receiveScanOffset = 0
        }

        for line in linesToEmit {
            emit(line: line)
        }
    }

    private func emit(line rawLine: Data) {
        var line = rawLine
        if line.last == 0x0D {
            line.removeLast()
        }
        guard !line.isEmpty, line.count <= Self.maxLineBytes else { return }
        do {
            let message = try decoder.decode(IpcServerMessage.self, from: line)
            messageHandler?(message)
        } catch {
            // Unknown/garbled frame: skip it, keep the connection alive.
            AppTraceRecorder.shared.record(
                "socket_decode_error",
                data: ["error": String(error.localizedDescription.prefix(200))]
            )
        }
    }

    // MARK: - Writing

    private func writeData(_ data: Data) -> Bool {
        guard fileDescriptor >= 0 else { return false }
        let fd = fileDescriptor
        return data.withUnsafeBytes { raw -> Bool in
            guard let base = raw.baseAddress else { return true }
            var offset = 0
            while offset < raw.count {
                let written = Darwin.write(fd, base.advanced(by: offset), raw.count - offset)
                if written > 0 {
                    offset += written
                    continue
                }
                if written < 0 {
                    let writeErrno = errno
                    if writeErrno == EINTR {
                        continue
                    }
                    if writeErrno == EAGAIN || writeErrno == EWOULDBLOCK {
                        AppTraceRecorder.shared.record(
                            "socket_write_timeout",
                            data: ["errno": "\(writeErrno)"]
                        )
                        return false
                    }
                }
                return false
            }
            return true
        }
    }

    private func wireData(for message: IpcClientMessage) -> Data? {
        guard var data = encodeJSON(message) else { return nil }
        data.append(0x0A)
        return data
    }
}

private struct WorkspaceDisplayConfigPayload: Encodable {
    let type: String
    let idleRetentionMinutes: Int
    let maxWorkspaces: Int
    let pinnedWorkspaceIds: [String]

    init(idleRetentionMinutes: Int, maxWorkspaces: Int, pinnedWorkspaceIds: [String] = []) {
        self.type = "workspace_display_config"
        self.idleRetentionMinutes = idleRetentionMinutes
        self.maxWorkspaces = maxWorkspaces
        self.pinnedWorkspaceIds = pinnedWorkspaceIds
    }
}

private struct ClearCompletedWorkspacesPayload: Encodable {
    let type: String

    init() {
        self.type = "clear_completed_workspaces"
    }
}

private struct RuntimeGuardrailConfigPayload: Encodable {
    let type: String
    let enabled: Bool

    init(enabled: Bool) {
        self.type = "runtime_guardrail_config"
        self.enabled = enabled
    }
}
