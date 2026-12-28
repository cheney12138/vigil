import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class LlmConfigProtocolTests: XCTestCase {

    func testDecodesFullLlmConfigSnapshotWithCatbossAndCustomDeepSeek() throws {
        let json = """
        {
          "type": "llm_config_snapshot",
          "ts": 1759261000000,
          "snapshot": {
            "enabled": true,
            "diagnosis": {
              "profileId": "pi:catboss",
              "model": "friday-personal/deepseek-v4.1-flash",
              "apiFormat": "openai-responses"
            },
            "assetReview": {
              "profileId": "custom:deepseek-main",
              "model": "deepseek-reasoner",
              "apiFormat": "openai-completions"
            },
            "activeDiagnosis": {
              "profileId": "pi:catboss",
              "providerName": "catboss",
              "model": "friday-personal/deepseek-v4.1-flash",
              "apiFormat": "openai-responses",
              "authHeaderMode": "bearer",
              "baseUrl": "http://127.0.0.1:3425/v1",
              "source": "pi-models-json",
              "sourceDetail": "~/.pi/agent/models.json",
              "hasApiKey": true,
              "maskedApiKey": "catb***",
              "inheritsDiagnosis": false
            },
            "activeAssetReview": {
              "profileId": "custom:deepseek-main",
              "providerName": "DeepSeek 主力",
              "model": "deepseek-reasoner",
              "apiFormat": "openai-completions",
              "authHeaderMode": "bearer",
              "baseUrl": "https://api.deepseek.com/v1",
              "source": "vigil-config",
              "sourceDetail": "~/.vigil/models.json",
              "hasApiKey": true,
              "maskedApiKey": "sk-9***a1f0",
              "inheritsDiagnosis": false
            },
            "profiles": [
              {
                "id": "pi:catboss",
                "name": "catboss",
                "source": "pi-models-json",
                "sourceDetail": "~/.pi/agent/models.json",
                "apiFormat": "openai-responses",
                "authHeaderMode": "bearer",
                "baseUrl": "http://127.0.0.1:3425/v1",
                "defaultModel": "friday-personal/deepseek-v4.1-flash",
                "models": [
                  { "id": "friday-personal/deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash", "apiFormat": "openai-responses" },
                  { "id": "catpaw-cli/glm-5.4", "name": "GLM 5.4", "apiFormat": "openai-completions" },
                  { "id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5", "apiFormat": "anthropic-messages" },
                  { "id": "gpt-5-mini", "apiFormat": "openai-responses" },
                  { "id": "qwen3-coder-plus", "apiFormat": "openai-completions" },
                  { "id": "deepseek-reasoner", "apiFormat": "openai-completions" },
                  { "id": "claude-haiku-4-5", "apiFormat": "anthropic-messages" }
                ],
                "hasApiKey": true,
                "maskedApiKey": "catb***",
                "readOnly": true
              },
              {
                "id": "custom:deepseek-main",
                "name": "DeepSeek 主力",
                "presetId": "deepseek",
                "source": "vigil-config",
                "sourceDetail": "~/.vigil/models.json",
                "apiFormat": "openai-completions",
                "authHeaderMode": "bearer",
                "baseUrl": "https://api.deepseek.com/v1",
                "defaultModel": "deepseek-chat",
                "models": [
                  { "id": "deepseek-chat" },
                  { "id": "deepseek-reasoner" }
                ],
                "hasApiKey": true,
                "maskedApiKey": "sk-9***a1f0",
                "readOnly": false,
                "timeoutMs": 15000
              }
            ],
            "presets": [
              {
                "id": "deepseek",
                "label": "DeepSeek（OpenAI 兼容）",
                "description": "DeepSeek 官方标准 Chat Completions 端点",
                "apiFormat": "openai-completions",
                "authHeaderMode": "bearer",
                "defaultBaseUrl": "https://api.deepseek.com/v1",
                "defaultModel": "deepseek-chat",
                "suggestedModels": ["deepseek-chat", "deepseek-reasoner"],
                "envVarHint": "DEEPSEEK_API_KEY",
                "docsHint": "Authorization: Bearer <DEEPSEEK_API_KEY>"
              }
            ],
            "configPath": "~/.vigil/models.json",
            "updatedAt": 1759261000000
          }
        }
        """

        let message = try JSONDecoder().decode(IpcServerMessage.self, from: Data(json.utf8))
        guard case let .llmConfigSnapshot(snapshot, ts) = message else {
            return XCTFail("expected .llmConfigSnapshot, got \(message)")
        }

        XCTAssertEqual(ts, 1_759_261_000_000)
        XCTAssertTrue(snapshot.enabled)
        XCTAssertEqual(snapshot.configPath, "~/.vigil/models.json")
        XCTAssertEqual(snapshot.diagnosis?.profileId, "pi:catboss")
        XCTAssertEqual(snapshot.diagnosis?.model, "friday-personal/deepseek-v4.1-flash")
        XCTAssertEqual(snapshot.diagnosis?.apiFormat, "openai-responses")
        XCTAssertEqual(snapshot.assetReview?.profileId, "custom:deepseek-main")
        XCTAssertEqual(snapshot.assetReview?.model, "deepseek-reasoner")

        XCTAssertEqual(snapshot.activeDiagnosis?.providerName, "catboss")
        XCTAssertEqual(snapshot.activeDiagnosis?.maskedApiKey, "catb***")
        XCTAssertEqual(snapshot.activeAssetReview?.providerName, "DeepSeek 主力")
        XCTAssertEqual(snapshot.activeAssetReview?.inheritsDiagnosis, false)

        XCTAssertEqual(snapshot.profiles.count, 2)
        let catboss = snapshot.profiles[0]
        XCTAssertEqual(catboss.id, "pi:catboss")
        XCTAssertTrue(catboss.readOnly)
        XCTAssertTrue(catboss.isAutoDiscovered)
        XCTAssertEqual(catboss.models.count, 7)
        XCTAssertEqual(catboss.models[1].apiFormat, "openai-completions")
        XCTAssertEqual(catboss.models[2].apiFormat, "anthropic-messages")

        let deepseek = snapshot.profiles[1]
        XCTAssertEqual(deepseek.id, "custom:deepseek-main")
        XCTAssertFalse(deepseek.readOnly)
        XCTAssertFalse(deepseek.isAutoDiscovered)
        XCTAssertEqual(deepseek.presetId, "deepseek")
        XCTAssertEqual(deepseek.timeoutMs, 15000)

        XCTAssertEqual(snapshot.presets.count, 1)
        XCTAssertEqual(snapshot.presets[0].suggestedModels, ["deepseek-chat", "deepseek-reasoner"])
    }

    func testDecodesSaveResultAndConnectivityTestResults() throws {
        let saveJson = """
        {
          "type": "llm_config_save_result",
          "requestId": "req-save-1",
          "ts": 1759261001000,
          "result": {
            "ok": true,
            "message": "已保存 DeepSeek 主力并实时热生效",
            "savedProfileId": "custom:deepseek-main",
            "snapshot": {
              "enabled": true,
              "profiles": [],
              "presets": [],
              "configPath": "~/.vigil/models.json",
              "updatedAt": 1759261001000
            }
          }
        }
        """

        let saveMessage = try JSONDecoder().decode(IpcServerMessage.self, from: Data(saveJson.utf8))
        guard case let .llmConfigSaveResult(saveRequestId, saveResult, _) = saveMessage else {
            return XCTFail("expected .llmConfigSaveResult, got \(saveMessage)")
        }
        XCTAssertEqual(saveRequestId, "req-save-1")
        XCTAssertTrue(saveResult.ok)
        XCTAssertEqual(saveResult.savedProfileId, "custom:deepseek-main")
        XCTAssertEqual(saveResult.snapshot?.enabled, true)

        let testSuccessJson = """
        {
          "type": "llm_config_test_result",
          "requestId": "req-test-ok",
          "ts": 1759261002000,
          "result": {
            "ok": true,
            "latencyMs": 412,
            "resolvedEndpoint": "http://127.0.0.1:3425/v1/responses",
            "apiFormat": "openai-responses",
            "model": "friday-personal/deepseek-v4.1-flash",
            "httpStatus": 200,
            "replyPreview": "OK"
          }
        }
        """

        let okMessage = try JSONDecoder().decode(IpcServerMessage.self, from: Data(testSuccessJson.utf8))
        guard case let .llmConfigTestResult(okReqId, okResult, _) = okMessage else {
            return XCTFail("expected .llmConfigTestResult, got \(okMessage)")
        }
        XCTAssertEqual(okReqId, "req-test-ok")
        XCTAssertTrue(okResult.ok)
        XCTAssertEqual(okResult.latencyMs, 412)
        XCTAssertEqual(okResult.httpStatus, 200)
        XCTAssertEqual(okResult.replyPreview, "OK")

        let testFailJson = """
        {
          "type": "llm_config_test_result",
          "requestId": "req-test-fail",
          "ts": 1759261003000,
          "result": {
            "ok": false,
            "latencyMs": 188,
            "resolvedEndpoint": "https://api.deepseek.com/v1/chat/completions",
            "apiFormat": "openai-completions",
            "model": "deepseek-chat",
            "httpStatus": 401,
            "errorMessage": "Invalid API Key"
          }
        }
        """

        let failMessage = try JSONDecoder().decode(IpcServerMessage.self, from: Data(testFailJson.utf8))
        guard case let .llmConfigTestResult(failReqId, failResult, _) = failMessage else {
            return XCTFail("expected .llmConfigTestResult, got \(failMessage)")
        }
        XCTAssertEqual(failReqId, "req-test-fail")
        XCTAssertFalse(failResult.ok)
        XCTAssertEqual(failResult.httpStatus, 401)
        XCTAssertEqual(failResult.errorMessage, "Invalid API Key")
    }

    func testLegacySnapshotWithoutLlmConfigRemainsBackwardCompatible() throws {
        let legacySnapshotJson = """
        {
          "type": "snapshot",
          "sessions": [],
          "ts": 1759260000000
        }
        """

        let legacyMessage = try JSONDecoder().decode(IpcServerMessage.self, from: Data(legacySnapshotJson.utf8))
        guard case let .snapshot(sessions, _, _, _, _, _, _, _, _, _, _, _, _, _, ts) = legacyMessage else {
            return XCTFail("expected .snapshot, got \(legacyMessage)")
        }
        XCTAssertTrue(sessions.isEmpty)
        XCTAssertEqual(ts, 1_759_260_000_000)

        let snapshotWithLlmConfigJson = """
        {
          "type": "snapshot",
          "sessions": [],
          "llmConfig": {
            "enabled": false,
            "profiles": [],
            "presets": [],
            "configPath": "~/.vigil/models.json",
            "updatedAt": 1759260000000
          },
          "ts": 1759260000000
        }
        """
        let forwardMessage = try JSONDecoder().decode(IpcServerMessage.self, from: Data(snapshotWithLlmConfigJson.utf8))
        guard case .snapshot = forwardMessage else {
            return XCTFail("expected .snapshot, got \(forwardMessage)")
        }
    }

    @MainActor
    func testPulseStoreLlmConfigLifecycleAndNullSerialization() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = RawJsonRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let defaults = UserDefaults(suiteName: "LlmConfigProtocolTests-\(UUID().uuidString)") ?? .standard
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        defer { store.stop() }

        store.refreshLlmConfig()
        XCTAssertEqual(recorder.lines.count, 1)
        let refreshObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(recorder.lines[0].utf8)) as? [String: Any]
        )
        XCTAssertEqual(refreshObj["type"] as? String, "llm_config_refresh")

        // 验证 NSNull() 正确序列化为 JSON null，Bool 保持 true 而非 1
        store.saveLlmConfig([
            "enabled": true,
            "assetReview": NSNull(),
            "diagnosis": [
                "profileId": "pi:catboss",
                "model": "friday-personal/deepseek-v4.1-flash",
                "apiFormat": "openai-responses",
            ],
        ])
        XCTAssertTrue(store.isLlmConfigSaving)
        XCTAssertEqual(recorder.lines.count, 2)

        let saveObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(recorder.lines[1].utf8)) as? [String: Any]
        )
        XCTAssertEqual(saveObj["type"] as? String, "llm_config_save")
        let saveReqId = try XCTUnwrap(saveObj["requestId"] as? String)
        let saveConfig = try XCTUnwrap(saveObj["config"] as? [String: Any])
        XCTAssertTrue(saveConfig["assetReview"] is NSNull, "assetReview: NSNull() 必须编码为 JSON null")
        XCTAssertEqual(saveConfig["enabled"] as? Bool, true)

        let updatedSnapshot = LlmConfigSnapshot(
            enabled: true,
            diagnosis: LlmRoleBinding(profileId: "pi:catboss", model: "friday-personal/deepseek-v4.1-flash", apiFormat: "openai-responses"),
            assetReview: nil,
            profiles: [],
            presets: [],
            configPath: "~/.vigil/models.json",
            updatedAt: 1_759_261_100_000
        )
        store.handle(.llmConfigSaveResult(
            requestId: saveReqId,
            result: LlmConfigSaveResult(ok: true, message: "配置已热生效", snapshot: updatedSnapshot),
            ts: 1_759_261_100_000
        ))

        XCTAssertFalse(store.isLlmConfigSaving)
        XCTAssertEqual(store.lastLlmSaveFeedback?.ok, true)
        XCTAssertEqual(store.lastLlmSaveFeedback?.message, "配置已热生效")
        XCTAssertEqual(store.llmConfig, updatedSnapshot)

        store.testLlmConfig(["profileId": "pi:catboss"], targetKey: "profile:pi:catboss")
        XCTAssertTrue(store.isLlmConfigTesting)
        XCTAssertEqual(store.testingLlmTargetKey, "profile:pi:catboss")

        let testObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(recorder.lines[2].utf8)) as? [String: Any]
        )
        XCTAssertEqual(testObj["type"] as? String, "llm_config_test")
        let testReqId = try XCTUnwrap(testObj["requestId"] as? String)

        let testResult = LlmConnectivityTestResult(
            ok: true,
            latencyMs: 245,
            resolvedEndpoint: "http://127.0.0.1:3425/v1/responses",
            apiFormat: "openai-responses",
            model: "friday-personal/deepseek-v4.1-flash",
            httpStatus: 200,
            replyPreview: "OK"
        )
        store.handle(.llmConfigTestResult(requestId: testReqId, result: testResult, ts: 1_759_261_105_000))

        XCTAssertFalse(store.isLlmConfigTesting)
        XCTAssertEqual(store.lastLlmTestResult, testResult)

        store.clearLlmFeedback()
        XCTAssertNil(store.lastLlmSaveFeedback)
        XCTAssertNil(store.lastLlmTestResult)
        XCTAssertNil(store.testingLlmTargetKey)
    }

    @MainActor
    func testLlmSettingsViewRendersPopulatedSnapshotOffscreen() throws {
        let defaults = UserDefaults(suiteName: "LlmSettingsViewTests-\(UUID().uuidString)") ?? .standard
        let store = PulseStore(userDefaults: defaults)
        store.handle(.llmConfigSnapshot(
            snapshot: LlmConfigSnapshot(
                enabled: true,
                diagnosis: LlmRoleBinding(profileId: "pi:catboss", model: "friday-personal/deepseek-v4.1-flash", apiFormat: "openai-responses"),
                activeDiagnosis: LlmActiveRoleView(
                    profileId: "pi:catboss",
                    providerName: "catboss",
                    model: "friday-personal/deepseek-v4.1-flash",
                    apiFormat: "openai-responses",
                    authHeaderMode: "bearer",
                    baseUrl: "http://127.0.0.1:3425/v1",
                    source: "pi-models-json",
                    sourceDetail: "~/.pi/agent/models.json",
                    hasApiKey: true,
                    maskedApiKey: "catb***"
                ),
                profiles: [
                    LlmProviderProfileView(
                        id: "pi:catboss",
                        name: "catboss",
                        source: "pi-models-json",
                        sourceDetail: "~/.pi/agent/models.json",
                        apiFormat: "openai-responses",
                        authHeaderMode: "bearer",
                        baseUrl: "http://127.0.0.1:3425/v1",
                        defaultModel: "friday-personal/deepseek-v4.1-flash",
                        models: [
                            LlmModelOption(id: "friday-personal/deepseek-v4.1-flash", apiFormat: "openai-responses"),
                            LlmModelOption(id: "catpaw-cli/glm-5.4", apiFormat: "openai-completions"),
                        ],
                        hasApiKey: true,
                        maskedApiKey: "catb***",
                        readOnly: true
                    )
                ],
                presets: [],
                configPath: "~/.vigil/models.json",
                updatedAt: 1_759_261_200_000
            ),
            ts: 1_759_261_200_000
        ))

        let view = LlmSettingsView(store: store)
            .frame(width: 720, height: 760)
        let hostingView = NSHostingView(rootView: view)
        hostingView.frame = NSRect(x: 0, y: 0, width: 720, height: 760)
        hostingView.layoutSubtreeIfNeeded()
        XCTAssertEqual(hostingView.frame.width, 720)
    }
}

private final class RawJsonRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String] = []

    var lines: [String] {
        lock.lock()
        defer { lock.unlock() }
        return storage
    }

    func append(_ line: String) {
        lock.lock()
        defer { lock.unlock() }
        storage.append(line)
    }
}
