import Darwin
import Foundation
import XCTest

@testable import AgentPulseNotch

final class IpcSnapshotCoalescingTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    @MainActor
    private func makeIsolatedStore() -> PulseStore {
        let suiteName = "IpcSnapshotCoalescingTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-coalesce-\(UUID().uuidString).sock")
        return PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
    }

    func testCoalesceBurstLinesDropsSupersededSessionUpdatesAndPreservesUrgentFrames() {
        let s1Plain1 = Data(#"{"type":"session_update","session":{"sessionId":"s1","liveState":"thinking"},"ts":100}"#.utf8)
        let s1Ws1 = Data(#"{"type":"session_update","session":{"sessionId":"s1","liveState":"executing_tool"},"workspaces":[{"id":"w1"}],"ts":101}"#.utf8)
        let interaction = Data(#"{"type":"interaction_prompt","request":{"requestId":"req-1"},"ts":102}"#.utf8)
        let s2Plain = Data(#"{"type":"session_update","session":{"sessionId":"s2","liveState":"thinking"},"ts":103}"#.utf8)
        let s1Plain2 = Data(#"{"type":"session_update","session":{"sessionId":"s1","liveState":"thinking"},"ts":104}"#.utf8)
        let s1Ws2 = Data(#"{"type":"session_update","session":{"sessionId":"s1","liveState":"executing_tool"},"workspaces":[{"id":"w2"}],"ts":105}"#.utf8)
        let ack = Data(#"{"type":"ack","requestType":"ping","ok":true,"ts":106}"#.utf8)

        let out = PulseSocketClient.coalesceBurstLines([
            s1Plain1, s1Ws1, interaction, s2Plain, s1Plain2, s1Ws2, ack,
        ])

        // Dropped: s1Plain1 (superseded by s1Plain2/s1Ws2), s1Ws1 (superseded by s1Ws2), s1Plain2 (superseded by s1Ws2).
        // Kept: interaction, s2Plain, s1Ws2, ack.
        XCTAssertEqual(out, [interaction, s2Plain, s1Ws2, ack])
    }

    func testCoalesceBurstLinesKeepsEarlierWorkspacesWhenLaterUpdateOmitsIt() {
        let s1Ws = Data(#"{"type":"session_update","session":{"sessionId":"s1","liveState":"thinking"},"workspaces":[{"id":"w1"}],"ts":1}"#.utf8)
        let s1NoWs = Data(#"{"type":"session_update","session":{"sessionId":"s1","liveState":"executing_tool"},"ts":2}"#.utf8)

        let out = PulseSocketClient.coalesceBurstLines([s1Ws, s1NoWs])
        XCTAssertEqual(out, [s1Ws, s1NoWs])
    }

    func testStripTrailingTimestampIgnoresOnlyTrailingTsDigits() {
        let a = Data(#"{"type":"session_update","session":{"sessionId":"s1"},"ts":1700000000001}"#.utf8)
        let b = Data(#"{"type":"session_update","session":{"sessionId":"s1"},"ts":1700000000999}"#.utf8)
        let c = Data(#"{"type":"session_update","session":{"sessionId":"s2"},"ts":1700000000999}"#.utf8)
        let noTs = Data(#"{"type":"pong"}"#.utf8)

        XCTAssertEqual(
            PulseSocketClient.stripTrailingTimestamp(from: a),
            PulseSocketClient.stripTrailingTimestamp(from: b)
        )
        XCTAssertNotEqual(
            PulseSocketClient.stripTrailingTimestamp(from: a),
            PulseSocketClient.stripTrailingTimestamp(from: c)
        )
        XCTAssertEqual(PulseSocketClient.stripTrailingTimestamp(from: noTs), noTs)
    }

    func testSocketClientSkipsDuplicateSessionUpdateAndSnapshotFramesDifferingOnlyByTs() throws {
        let socketPath = "/tmp/ap-dedupe-\(UUID().uuidString.prefix(8)).sock"
        defer { Darwin.unlink(socketPath) }

        let serverFd = socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(serverFd, 0)
        defer { Darwin.close(serverFd) }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let pathBytes = Array(socketPath.utf8)
        let pathCapacity = MemoryLayout.size(ofValue: addr.sun_path)
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: pathCapacity) { dst in
                for (i, b) in pathBytes.enumerated() { dst[i] = CChar(bitPattern: b) }
                dst[pathBytes.count] = 0
            }
        }
        let bindOk = withUnsafeMutablePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(serverFd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        XCTAssertEqual(bindOk, 0)
        XCTAssertEqual(Darwin.listen(serverFd, 1), 0)

        let client = PulseSocketClient(socketPath: socketPath)
        let expectedFrames = expectation(description: "receive non-duplicate frames")
        expectedFrames.expectedFulfillmentCount = 3 // 1 snapshot + 1 session_update + 1 pong

        client.start(
            onMessage: { _ in
                expectedFrames.fulfill()
            },
            onStatusChange: { _ in }
        )
        defer { client.stop() }

        let connFd = Darwin.accept(serverFd, nil, nil)
        XCTAssertGreaterThanOrEqual(connFd, 0)
        defer { Darwin.close(connFd) }

        let lines = [
            #"{"type":"snapshot","sessions":[],"ts":100}"#,
            #"{"type":"snapshot","sessions":[],"ts":200}"#,
            #"{"type":"session_update","session":{"sessionId":"s1","agentType":"pi","cwd":"/tmp/r","liveState":"thinking","headline":"h","isActive":true,"lastActivityAt":1},"ts":300}"#,
            #"{"type":"session_update","session":{"sessionId":"s1","agentType":"pi","cwd":"/tmp/r","liveState":"thinking","headline":"h","isActive":true,"lastActivityAt":1},"ts":400}"#,
            #"{"type":"pong","ts":500}"#,
        ]
        // Send line-by-line with tiny delays so duplicate skip (not just burst coalescing) is exercised.
        for line in lines {
            let data = Data((line + "\n").utf8)
            data.withUnsafeBytes { raw in
                guard let base = raw.baseAddress else { return }
                _ = Darwin.write(connFd, base, raw.count)
            }
            usleep(25_000)
        }

        wait(for: [expectedFrames], timeout: 3.0)
        XCTAssertEqual(client.decodedFrameCountForTesting, 3)
        XCTAssertEqual(client.skippedDuplicateFrameCountForTesting, 2)
    }

    @MainActor
    func testApplySnapshotPreservesColdFieldsWhenOmitted() throws {
        let store = makeIsolatedStore()

        let fullJson = #"""
        {
          "type": "snapshot",
          "sessions": [],
          "agentSources": [
            {
              "id": "pi",
              "name": "Pi",
              "installed": true,
              "monitoringEnabled": true,
              "hookStatus": "installed",
              "activeSessionCount": 0,
              "isAutoSupported": true,
              "isSelectable": true
            }
          ],
          "commandSloConfig": {
            "sensitivity": "strict_deadlock_only",
            "overrides": {}
          },
          "ts": 1000
        }
        """#
        let incrementalJson = #"""
        {
          "type": "snapshot",
          "sessions": [],
          "ts": 2000
        }
        """#

        let decoder = JSONDecoder()
        let fullMsg = try decoder.decode(IpcServerMessage.self, from: Data(fullJson.utf8))
        let incMsg = try decoder.decode(IpcServerMessage.self, from: Data(incrementalJson.utf8))

        store.handle(fullMsg)
        XCTAssertEqual(store.agentSources.count, 1)
        XCTAssertEqual(store.agentSources.first?.id, "pi")
        XCTAssertEqual(store.commandSloSensitivity, .strictDeadlockOnly)

        store.handle(incMsg)
        XCTAssertEqual(store.agentSources.count, 1)
        XCTAssertEqual(store.agentSources.first?.id, "pi")
        XCTAssertEqual(store.commandSloSensitivity, .strictDeadlockOnly)
    }

    func testLossyArrayFastPathAndCorruptElementFallback() throws {
        let mixedJson = #"""
        {
          "type": "snapshot",
          "sessions": [
            {"sessionId":"ok-1","agentType":"pi","cwd":"/tmp/a","liveState":"idle","headline":"ok","isActive":true,"lastActivityAt":1},
            12345,
            {"sessionId":"ok-2","agentType":"codex","cwd":"/tmp/b","liveState":"thinking","headline":"ok2","isActive":true,"lastActivityAt":2}
          ],
          "workspaces": [
            {"id":"w1","cwd":"/tmp/a","projectName":"a"},
            12345
          ],
          "ts": 100
        }
        """#
        let msg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(mixedJson.utf8))
        guard case let .snapshot(sessions, workspaces, _, _, _, _, _, _, _, _, _, _, _, _, _) = msg else {
            return XCTFail("expected snapshot")
        }
        XCTAssertEqual(sessions.count, 2)
        XCTAssertEqual(workspaces?.count, 1)
    }
}
