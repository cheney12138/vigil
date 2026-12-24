import Foundation
import XCTest

@testable import AgentPulseNotch

@MainActor
final class BtwProtocolAndStoreTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        super.tearDown()
    }

    private final class SentMessageRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var messages: [IpcClientMessage] = []
        private var rawLines: [String] = []

        func append(_ msg: IpcClientMessage) {
            lock.lock()
            messages.append(msg)
            lock.unlock()
        }

        func appendRaw(_ line: String) {
            lock.lock()
            rawLines.append(line)
            lock.unlock()
        }

        func snapshotMessages() -> [IpcClientMessage] {
            lock.lock()
            defer { lock.unlock() }
            return messages
        }

        func snapshotRawLines() -> [String] {
            lock.lock()
            defer { lock.unlock() }
            return rawLines
        }

        func reset() {
            lock.lock()
            messages.removeAll()
            rawLines.removeAll()
            lock.unlock()
        }
    }

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "BtwProtocolAndStoreTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func makeStore(connected: Bool = true) -> (store: PulseStore, recorder: SentMessageRecorder) {
        let client = PulseSocketClient(socketPath: "/tmp/nonexistent-btw-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        client.onSendRawJsonForTesting = { line in
            recorder.appendRaw(line)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        if connected {
            store.handleConnectionStatusChanged(true)
            recorder.reset()
        }
        return (store, recorder)
    }

    private func decodeJsonObject(_ raw: String) throws -> [String: Any] {
        let data = try XCTUnwrap(raw.data(using: .utf8))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    private func lastBtwAskRequestId(in recorder: SentMessageRecorder) -> String? {
        for line in recorder.snapshotRawLines().reversed() {
            guard let json = try? decodeJsonObject(line),
                  json["type"] as? String == "btw_ask",
                  let reqId = json["requestId"] as? String else {
                continue
            }
            return reqId
        }
        return nil
    }

    // MARK: - 1. Wire Protocol Encode / Decode Tests

    func testBtwAskAndCancelEncodingRoundTrip() throws {
        let history = [
            BtwEphemeralTurnDTO(
                question: "它在改哪个文件？",
                answer: "正在修改 src/domain/btw-context.ts",
                createdAt: 1_765_000_000_123,
                modelLabel: "deepseek-chat"
            )
        ]
        let askData = try JSONEncoder().encode(
            IpcClientMessage.btwAsk(
                requestId: "btw-req-1",
                waveId: "wave-42",
                sessionId: "sess-99",
                question: "测试跑过了吗？",
                history: history
            )
        )
        let askJson = try XCTUnwrap(JSONSerialization.jsonObject(with: askData) as? [String: Any])
        XCTAssertEqual(askJson["type"] as? String, "btw_ask")
        XCTAssertEqual(askJson["requestId"] as? String, "btw-req-1")
        XCTAssertEqual(askJson["waveId"] as? String, "wave-42")
        XCTAssertEqual(askJson["sessionId"] as? String, "sess-99")
        XCTAssertEqual(askJson["question"] as? String, "测试跑过了吗？")
        let encodedHistory = try XCTUnwrap(askJson["history"] as? [[String: Any]])
        XCTAssertEqual(encodedHistory.count, 1)
        XCTAssertEqual(encodedHistory[0]["question"] as? String, "它在改哪个文件？")
        XCTAssertEqual(encodedHistory[0]["answer"] as? String, "正在修改 src/domain/btw-context.ts")
        XCTAssertEqual((encodedHistory[0]["createdAt"] as? NSNumber)?.int64Value, 1_765_000_000_123)
        XCTAssertEqual(encodedHistory[0]["modelLabel"] as? String, "deepseek-chat")

        let askNoHistoryData = try JSONEncoder().encode(
            IpcClientMessage.btwAsk(
                requestId: "btw-req-2",
                waveId: "wave-42",
                sessionId: "sess-99",
                question: "当前报错是什么？"
            )
        )
        let askNoHistoryJson = try XCTUnwrap(JSONSerialization.jsonObject(with: askNoHistoryData) as? [String: Any])
        XCTAssertNil(askNoHistoryJson["history"])

        let cancelData = try JSONEncoder().encode(
            IpcClientMessage.btwAskCancel(requestId: "btw-req-1", waveId: "wave-42")
        )
        let cancelJson = try XCTUnwrap(JSONSerialization.jsonObject(with: cancelData) as? [String: Any])
        XCTAssertEqual(cancelJson["type"] as? String, "btw_ask_cancel")
        XCTAssertEqual(cancelJson["requestId"] as? String, "btw-req-1")
        XCTAssertEqual(cancelJson["waveId"] as? String, "wave-42")

        let cancelNoWaveData = try JSONEncoder().encode(
            IpcClientMessage.btwAskCancel(requestId: "btw-req-3")
        )
        let cancelNoWaveJson = try XCTUnwrap(JSONSerialization.jsonObject(with: cancelNoWaveData) as? [String: Any])
        XCTAssertEqual(cancelNoWaveJson["type"] as? String, "btw_ask_cancel")
        XCTAssertEqual(cancelNoWaveJson["requestId"] as? String, "btw-req-3")
        XCTAssertNil(cancelNoWaveJson["waveId"])
    }

    func testBtwChunkAndResultDecodingIncludingMissingOptionals() throws {
        let chunkJson = """
        {"type":"btw_ask_chunk","requestId":"btw-1","waveId":"wave-1","seq":2,"delta":"你好"}
        """
        let chunk = try JSONDecoder().decode(IpcServerMessage.self, from: Data(chunkJson.utf8))
        XCTAssertEqual(
            chunk,
            .btwAskChunk(requestId: "btw-1", waveId: "wave-1", seq: 2, delta: "你好")
        )

        let fullResultJson = """
        {
          "type": "btw_ask_result",
          "requestId": "btw-1",
          "waveId": "wave-1",
          "ok": true,
          "answer": "已完成单测。",
          "channel": "http_direct",
          "modelLabel": "deepseek-chat",
          "source": "pi_auto",
          "latencyMs": 420.5,
          "usage": { "promptTokens": 800, "completionTokens": 60, "cacheHitTokens": 200 },
          "redactedCount": 1
        }
        """
        let fullMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(fullResultJson.utf8))
        guard case let .btwAskResult(dto) = fullMsg else {
            return XCTFail("Expected btwAskResult")
        }
        XCTAssertEqual(dto.requestId, "btw-1")
        XCTAssertEqual(dto.waveId, "wave-1")
        XCTAssertTrue(dto.ok)
        XCTAssertEqual(dto.answer, "已完成单测。")
        XCTAssertEqual(dto.channel, "http_direct")
        XCTAssertEqual(dto.modelLabel, "deepseek-chat")
        XCTAssertEqual(dto.source, "pi_auto")
        XCTAssertEqual(dto.latencyMs, 420)
        XCTAssertEqual(dto.usage, BtwAskUsageDTO(promptTokens: 800, completionTokens: 60, cacheHitTokens: 200))
        XCTAssertEqual(dto.redactedCount, 1)
        XCTAssertNil(dto.errorCode)
        XCTAssertNil(dto.userMessage)
        XCTAssertNil(dto.fallbackPrompt)

        let minimalResultJson = """
        {"type":"btw_ask_result","requestId":"btw-2","waveId":"wave-2","ok":false}
        """
        let minimalMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(minimalResultJson.utf8))
        guard case let .btwAskResult(minDto) = minimalMsg else {
            return XCTFail("Expected btwAskResult")
        }
        XCTAssertEqual(minDto.requestId, "btw-2")
        XCTAssertEqual(minDto.waveId, "wave-2")
        XCTAssertFalse(minDto.ok)
        XCTAssertNil(minDto.answer)
        XCTAssertNil(minDto.usage)

        let turnFloatJson = """
        {"question":"Q","answer":"A","createdAt":1765000000999.0}
        """
        let turn = try JSONDecoder().decode(BtwEphemeralTurnDTO.self, from: Data(turnFloatJson.utf8))
        XCTAssertEqual(turn.createdAt, 1_765_000_000_999)
        XCTAssertNil(turn.modelLabel)
    }

    // MARK: - 2. PulseStore State Machine Tests

    func testStreamingFlowIgnoresStaleAndOutOfOrderChunks() throws {
        let (store, recorder) = makeStore(connected: true)

        store.submitBtwAsk(waveId: "w-1", sessionId: "s-1", question: "  当前进度？  ")
        let reqId = try XCTUnwrap(lastBtwAskRequestId(in: recorder))

        let initial = try XCTUnwrap(store.btwSession(for: "w-1"))
        XCTAssertEqual(initial.phase, .asking)
        XCTAssertTrue(initial.isInFlight)
        XCTAssertTrue(initial.isVisible)
        XCTAssertEqual(initial.currentQuestion, "当前进度？")
        XCTAssertTrue(store.activeReadingOverlayIds.contains("btw-w-1"))
        XCTAssertTrue(store.hasActiveReadingOverlay)

        // Stale requestId chunk must be ignored
        store.handle(.btwAskChunk(requestId: "stale-req", waveId: "w-1", seq: 1, delta: "BAD"))
        XCTAssertEqual(store.btwSession(for: "w-1")?.streamingAnswer, "")
        XCTAssertEqual(store.btwSession(for: "w-1")?.phase, .asking)

        // Ordered chunk seq 2 -> streaming
        store.handle(.btwAskChunk(requestId: reqId, waveId: "w-1", seq: 2, delta: "正在"))
        XCTAssertEqual(store.btwSession(for: "w-1")?.phase, .streaming)
        XCTAssertEqual(store.btwSession(for: "w-1")?.streamingAnswer, "正在")

        // Out-of-order seq 1 and duplicate seq 2 must be ignored
        store.handle(.btwAskChunk(requestId: reqId, waveId: "w-1", seq: 1, delta: "OLD"))
        store.handle(.btwAskChunk(requestId: reqId, waveId: "w-1", seq: 2, delta: "DUP"))
        XCTAssertEqual(store.btwSession(for: "w-1")?.streamingAnswer, "正在")

        // seq 3 appended
        store.handle(.btwAskChunk(requestId: reqId, waveId: "w-1", seq: 3, delta: "跑测试"))
        XCTAssertEqual(store.btwSession(for: "w-1")?.streamingAnswer, "正在跑测试")

        // Stale result must be ignored
        store.handle(.btwAskResult(BtwAskResultDTO(requestId: "stale-req", waveId: "w-1", ok: true, answer: "WRONG")))
        XCTAssertEqual(store.btwSession(for: "w-1")?.phase, .streaming)

        // Terminal success result
        store.handle(.btwAskResult(BtwAskResultDTO(
            requestId: reqId,
            waveId: "w-1",
            ok: true,
            answer: "正在跑测试，已完成 2/3。",
            channel: "http_direct",
            modelLabel: "claude-haiku",
            source: "claude:settings",
            latencyMs: 310,
            usage: BtwAskUsageDTO(promptTokens: 500, completionTokens: 40),
            redactedCount: 2
        )))

        let done = try XCTUnwrap(store.btwSession(for: "w-1"))
        XCTAssertEqual(done.phase, .done)
        XCTAssertFalse(done.isInFlight)
        XCTAssertNil(done.activeRequestId)
        XCTAssertEqual(done.streamingAnswer, "正在跑测试，已完成 2/3。")
        XCTAssertEqual(done.turns.count, 1)
        XCTAssertEqual(done.turns[0].question, "当前进度？")
        XCTAssertEqual(done.turns[0].answer, "正在跑测试，已完成 2/3。")
        XCTAssertEqual(done.turns[0].modelLabel, "claude-haiku")
        XCTAssertEqual(done.source, "claude:settings")
        XCTAssertEqual(done.latencyMs, 310)
        XCTAssertEqual(done.redactedCount, 2)
        XCTAssertFalse(store.activeReadingOverlayIds.contains("btw-w-1"))
        XCTAssertFalse(store.hasActiveReadingOverlay)
    }

    func testFourthFollowUpCapsTurnsAtThree() throws {
        let (store, recorder) = makeStore(connected: true)

        for i in 1...4 {
            store.submitBtwAsk(waveId: "w-cap", sessionId: "s-cap", question: "Q\(i)")
            let reqId = try XCTUnwrap(lastBtwAskRequestId(in: recorder))
            store.handle(.btwAskResult(BtwAskResultDTO(
                requestId: reqId,
                waveId: "w-cap",
                ok: true,
                answer: "A\(i)",
                modelLabel: "flash"
            )))
        }

        let state = try XCTUnwrap(store.btwSession(for: "w-cap"))
        XCTAssertEqual(state.turns.map(\.question), ["Q2", "Q3", "Q4"])
        XCTAssertEqual(state.turns.map(\.answer), ["A2", "A3", "A4"])

        // 5th ask should include only latest 3 turns in wire history
        store.submitBtwAsk(waveId: "w-cap", sessionId: "s-cap", question: "Q5")
        let lastAskJson = try decodeJsonObject(try XCTUnwrap(recorder.snapshotRawLines().last))
        let sentHistory = try XCTUnwrap(lastAskJson["history"] as? [[String: Any]])
        XCTAssertEqual(sentHistory.compactMap { $0["question"] as? String }, ["Q2", "Q3", "Q4"])
    }

    func testConcurrentSubmitAutoCancelsPriorRequest() throws {
        let (store, recorder) = makeStore(connected: true)

        store.submitBtwAsk(waveId: "w-dup", sessionId: "s-dup", question: "First")
        let firstReqId = try XCTUnwrap(lastBtwAskRequestId(in: recorder))

        store.submitBtwAsk(waveId: "w-dup", sessionId: "s-dup", question: "Second")
        let lines = try recorder.snapshotRawLines().map { try decodeJsonObject($0) }
        XCTAssertEqual(lines.count, 3)
        XCTAssertEqual(lines[0]["type"] as? String, "btw_ask")
        XCTAssertEqual(lines[1]["type"] as? String, "btw_ask_cancel")
        XCTAssertEqual(lines[1]["requestId"] as? String, firstReqId)
        XCTAssertEqual(lines[1]["waveId"] as? String, "w-dup")
        XCTAssertEqual(lines[2]["type"] as? String, "btw_ask")
        XCTAssertEqual(lines[2]["question"] as? String, "Second")

        // Prior chunk ignored
        store.handle(.btwAskChunk(requestId: firstReqId, waveId: "w-dup", seq: 1, delta: "STALE"))
        XCTAssertEqual(store.btwSession(for: "w-dup")?.streamingAnswer, "")
    }

    func testNoCredentialsSetsFallbackAndPreservesPrompt() throws {
        let (store, recorder) = makeStore(connected: true)
        store.submitBtwAsk(waveId: "w-fb", sessionId: "s-fb", question: "总结现状")
        let reqId = try XCTUnwrap(lastBtwAskRequestId(in: recorder))

        store.handle(.btwAskResult(BtwAskResultDTO(
            requestId: reqId,
            waveId: "w-fb",
            ok: false,
            errorCode: "no_credentials",
            userMessage: "未检测到可用模型凭证，已打包当前波次上下文",
            fallbackPrompt: "【脱敏上下文】...",
            redactedCount: 3
        )))

        let state = try XCTUnwrap(store.btwSession(for: "w-fb"))
        XCTAssertEqual(state.phase, .fallback)
        XCTAssertEqual(state.errorCode, "no_credentials")
        XCTAssertEqual(state.fallbackPrompt, "【脱敏上下文】...")
        XCTAssertEqual(state.redactedCount, 3)
        XCTAssertFalse(store.activeReadingOverlayIds.contains("btw-w-fb"))
        XCTAssertFalse(store.hasActiveReadingOverlay)
    }

    func testDismissBtwSessionCancelsInFlightAndReleasesOverlays() throws {
        let (store, recorder) = makeStore(connected: true)
        store.setInlineInputActive(id: "btw-input-w-dismiss", active: true)
        store.submitBtwAsk(waveId: "w-dismiss", sessionId: "s-dismiss", question: "在做什么？")
        let reqId = try XCTUnwrap(lastBtwAskRequestId(in: recorder))
        XCTAssertTrue(store.hasActiveReadingOverlay)
        XCTAssertTrue(store.isInlineInputActive)

        store.dismissBtwSession(waveId: "w-dismiss")
        XCTAssertNil(store.btwSession(for: "w-dismiss"))
        XCTAssertFalse(store.activeReadingOverlayIds.contains("btw-w-dismiss"))
        XCTAssertFalse(store.activeInlineInputIds.contains("btw-input-w-dismiss"))
        XCTAssertFalse(store.hasActiveReadingOverlay)
        XCTAssertFalse(store.isInlineInputActive)

        let lastJson = try decodeJsonObject(try XCTUnwrap(recorder.snapshotRawLines().last))
        XCTAssertEqual(lastJson["type"] as? String, "btw_ask_cancel")
        XCTAssertEqual(lastJson["requestId"] as? String, reqId)
        XCTAssertEqual(lastJson["waveId"] as? String, "w-dismiss")
    }

    func testDisconnectedAndEmptyQuestionAndCancelBehavior() throws {
        let (offlineStore, offlineRecorder) = makeStore(connected: false)
        offlineStore.submitBtwAsk(waveId: "w-off", sessionId: "s-off", question: "你好")
        XCTAssertEqual(offlineStore.btwSession(for: "w-off")?.phase, .failed)
        XCTAssertEqual(offlineStore.btwSession(for: "w-off")?.userMessage, "守护进程未连接，请稍后重试")
        XCTAssertFalse(offlineStore.activeReadingOverlayIds.contains("btw-w-off"))
        XCTAssertFalse(offlineStore.hasActiveReadingOverlay)
        XCTAssertTrue(offlineRecorder.snapshotRawLines().isEmpty)

        let (store, recorder) = makeStore(connected: true)
        store.submitBtwAsk(waveId: "w-empty", sessionId: "s-empty", question: "   ")
        XCTAssertEqual(store.btwSession(for: "w-empty")?.phase, .failed)
        XCTAssertEqual(store.btwSession(for: "w-empty")?.errorCode, "empty_question")
        XCTAssertFalse(store.activeReadingOverlayIds.contains("btw-w-empty"))
        XCTAssertFalse(store.hasActiveReadingOverlay)
        XCTAssertTrue(recorder.snapshotRawLines().isEmpty)

        // Cancel while streaming preserves partial answer and releases reading overlay
        store.submitBtwAsk(waveId: "w-cancel", sessionId: "s-cancel", question: "长问题")
        let reqId = try XCTUnwrap(lastBtwAskRequestId(in: recorder))
        store.handle(.btwAskChunk(requestId: reqId, waveId: "w-cancel", seq: 1, delta: "部分回答"))
        XCTAssertTrue(store.hasActiveReadingOverlay)
        store.cancelBtwAsk(waveId: "w-cancel")
        let partial = try XCTUnwrap(store.btwSession(for: "w-cancel"))
        XCTAssertEqual(partial.phase, .done)
        XCTAssertEqual(partial.streamingAnswer, "部分回答")
        XCTAssertEqual(partial.errorCode, "cancelled")
        XCTAssertFalse(store.activeReadingOverlayIds.contains("btw-w-cancel"))
        XCTAssertFalse(store.hasActiveReadingOverlay)

        // Cancel while asking with no prior turns clears session and releases overlay
        store.submitBtwAsk(waveId: "w-cancel-empty", sessionId: "s-cancel", question: "未出字")
        XCTAssertTrue(store.hasActiveReadingOverlay)
        store.cancelBtwAsk(waveId: "w-cancel-empty")
        XCTAssertNil(store.btwSession(for: "w-cancel-empty"))
        XCTAssertFalse(store.activeReadingOverlayIds.contains("btw-w-cancel-empty"))
        XCTAssertFalse(store.hasActiveReadingOverlay)
    }

    func testDisconnectFailsInFlightSessionAndOpenModelsSettingsRoutesProperly() throws {
        let (store, _) = makeStore(connected: true)
        store.submitBtwAsk(waveId: "w-drop", sessionId: "s-drop", question: "在跑吗？")
        XCTAssertEqual(store.btwSession(for: "w-drop")?.phase, .asking)
        XCTAssertTrue(store.activeReadingOverlayIds.contains("btw-w-drop"))
        XCTAssertTrue(store.hasActiveReadingOverlay)

        store.handleConnectionStatusChanged(false)
        let dropped = try XCTUnwrap(store.btwSession(for: "w-drop"))
        XCTAssertEqual(dropped.phase, .failed)
        XCTAssertEqual(dropped.errorCode, "network_error")
        XCTAssertNil(dropped.activeRequestId)
        XCTAssertFalse(store.activeReadingOverlayIds.contains("btw-w-drop"))
        XCTAssertFalse(store.hasActiveReadingOverlay)

        var capturedRequest: PendingSettingsOpenRequest?
        store.onOpenSettingsRequested = { request in
            capturedRequest = request
        }
        store.openModelsSettingsForBtw()
        XCTAssertEqual(capturedRequest?.tab, .toolsAndRuntime)
        XCTAssertEqual(capturedRequest?.dataSourcesSubtab, .models)
    }

    func testFailedResultReleasesReadingOverlay() throws {
        let (store, recorder) = makeStore(connected: true)
        store.submitBtwAsk(waveId: "w-err", sessionId: "s-err", question: "报错了吗？")
        let reqId = try XCTUnwrap(lastBtwAskRequestId(in: recorder))
        XCTAssertTrue(store.activeReadingOverlayIds.contains("btw-w-err"))
        XCTAssertTrue(store.hasActiveReadingOverlay)

        store.handle(.btwAskResult(BtwAskResultDTO(
            requestId: reqId,
            waveId: "w-err",
            ok: false,
            errorCode: "timeout",
            userMessage: "回答超时（35s），可缩短问题或重试"
        )))

        let failed = try XCTUnwrap(store.btwSession(for: "w-err"))
        XCTAssertEqual(failed.phase, .failed)
        XCTAssertEqual(failed.errorCode, "timeout")
        XCTAssertFalse(store.activeReadingOverlayIds.contains("btw-w-err"))
        XCTAssertFalse(store.hasActiveReadingOverlay)
    }

    func testBtwSessionsDictionaryIsBoundedAtTwentyFour() throws {
        let (store, recorder) = makeStore(connected: true)
        for i in 1...28 {
            let waveId = "w-\(i)"
            store.submitBtwAsk(waveId: waveId, sessionId: "s-\(i)", question: "Q\(i)")
            let reqId = try XCTUnwrap(lastBtwAskRequestId(in: recorder))
            store.handle(.btwAskResult(BtwAskResultDTO(
                requestId: reqId,
                waveId: waveId,
                ok: true,
                answer: "A\(i)"
            )))
        }
        XCTAssertEqual(store.btwSessionsByWaveId.count, 24)
        XCTAssertNil(store.btwSession(for: "w-1"))
        XCTAssertNotNil(store.btwSession(for: "w-28"))
        XCTAssertFalse(store.activeReadingOverlayIds.contains("btw-w-1"))
    }
}
