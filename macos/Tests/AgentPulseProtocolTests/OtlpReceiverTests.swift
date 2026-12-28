import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class OtlpReceiverTests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "OtlpReceiverTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private final class JsonLineRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []

        func append(_ line: String) {
            lock.lock()
            lines.append(line)
            lock.unlock()
        }

        func last() -> String? {
            lock.lock()
            defer { lock.unlock() }
            return lines.last
        }
    }

    private func decodeJsonObject(_ line: String) throws -> [String: Any] {
        let obj = try JSONSerialization.jsonObject(with: Data(line.utf8))
        return try XCTUnwrap(obj as? [String: Any])
    }

    @MainActor
    private func renderOffscreen<V: View>(_ view: V, width: CGFloat = 720) -> CGImage? {
        let wrapped = view
            .padding(20)
            .frame(width: width, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: wrapped)
        renderer.scale = 1.0
        return renderer.cgImage
    }

    // MARK: - 1. Decoding snapshot with & without otlpReceiver

    func testSnapshotDecodesWithAndWithoutOtlpReceiver() throws {
        let legacyJson = """
        {
          "type": "snapshot",
          "sessions": [],
          "ts": 1797574000000
        }
        """
        let legacyMessage = try JSONDecoder().decode(IpcServerMessage.self, from: Data(legacyJson.utf8))
        guard case let .snapshot(_, _, _, _, _, _, _, _, _, _, _, _, legacyOtlp, _, legacyTs) = legacyMessage else {
            return XCTFail("Expected .snapshot")
        }
        XCTAssertNil(legacyOtlp)
        XCTAssertEqual(legacyTs, 1_797_574_000_000)

        let fullJson = """
        {
          "type": "snapshot",
          "sessions": [],
          "otlpReceiver": {
            "enabled": true,
            "state": "listening",
            "host": "127.0.0.1",
            "port": 12138,
            "boundPort": 12138,
            "endpoint": "http://127.0.0.1:12138",
            "protocols": ["http/json", "http/protobuf"],
            "acceptedRequests": 12,
            "processedEvents": 48,
            "deduplicatedBatches": 3,
            "lastEventAt": 1797574000000,
            "activeAgents": [
              {
                "agentId": "qwen-code",
                "displayName": "Qwen Code",
                "eventCount": 24,
                "sessionCount": 2,
                "lastSeenAt": 1797574000000
              }
            ],
            "integrations": [
              {
                "toolId": "qwen-code",
                "displayName": "Qwen Code",
                "detectedOnDisk": true,
                "installed": true,
                "mechanism": "config_file",
                "configPath": "~/.qwen/settings.json",
                "configuredEndpoint": "http://127.0.0.1:12138",
                "needsPortSync": false,
                "restartHint": "重开 qwen 会话生效"
              }
            ],
            "errorMessage": null
          },
          "ts": 1797574000500
        }
        """
        let fullMessage = try JSONDecoder().decode(IpcServerMessage.self, from: Data(fullJson.utf8))
        guard case let .snapshot(_, _, _, _, _, _, _, _, _, _, _, _, decodedOtlp, _, fullTs) = fullMessage else {
            return XCTFail("Expected .snapshot")
        }
        let otlp = try XCTUnwrap(decodedOtlp)
        XCTAssertTrue(otlp.enabled)
        XCTAssertEqual(otlp.state, .listening)
        XCTAssertEqual(otlp.host, "127.0.0.1")
        XCTAssertEqual(otlp.port, 12138)
        XCTAssertEqual(otlp.boundPort, 12138)
        XCTAssertEqual(otlp.endpoint, "http://127.0.0.1:12138")
        XCTAssertEqual(otlp.protocols, ["http/json", "http/protobuf"])
        XCTAssertEqual(otlp.acceptedRequests, 12)
        XCTAssertEqual(otlp.processedEvents, 48)
        XCTAssertEqual(otlp.deduplicatedBatches, 3)
        XCTAssertEqual(otlp.lastEventAt, 1_797_574_000_000)
        XCTAssertEqual(otlp.activeAgents.count, 1)
        XCTAssertEqual(otlp.activeAgents.first?.agentId, "qwen-code")
        XCTAssertEqual(otlp.activeAgents.first?.displayName, "Qwen Code")
        XCTAssertEqual(otlp.integrations.count, 1)
        XCTAssertEqual(otlp.integrations.first?.toolId, "qwen-code")
        XCTAssertEqual(otlp.integrations.first?.mechanism, .configFile)
        XCTAssertEqual(otlp.integrations.first?.restartHint, "重开 qwen 会话生效")
        XCTAssertNil(otlp.errorMessage)
        XCTAssertEqual(fullTs, 1_797_574_000_500)
    }

    // MARK: - 2. Decoding otlp_receiver_status & integrations (with/without)

    func testDecodesOtlpReceiverStatusWithAndWithoutIntegrations() throws {
        // Without integrations -> backward-compatible empty array
        let legacyStatusJson = """
        {
          "type": "otlp_receiver_status",
          "status": {
            "enabled": true,
            "state": "listening",
            "host": "127.0.0.1",
            "port": 14318,
            "boundPort": 14318,
            "endpoint": "http://127.0.0.1:14318",
            "protocols": ["http/json", "http/protobuf"],
            "acceptedRequests": 5,
            "processedEvents": 19,
            "deduplicatedBatches": 1,
            "lastEventAt": 1797574001000,
            "activeAgents": [
              {
                "agentId": "opencode",
                "displayName": "OpenCode",
                "eventCount": 11,
                "sessionCount": 1,
                "lastSeenAt": 1797574001000
              },
              {
                "agentId": "qwen-code",
                "displayName": "Qwen Code",
                "eventCount": 8,
                "sessionCount": 1,
                "lastSeenAt": 1797574000500
              }
            ]
          },
          "ts": 1797574001100
        }
        """
        let legacyMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(legacyStatusJson.utf8))
        guard case let .otlpReceiverStatus(legacyStatus, legacyTs) = legacyMsg else {
            return XCTFail("Expected .otlpReceiverStatus")
        }
        XCTAssertEqual(legacyStatus.state, .listening)
        XCTAssertEqual(legacyStatus.port, 14318)
        XCTAssertEqual(legacyStatus.activeAgents.map(\.id), ["opencode", "qwen-code"])
        XCTAssertTrue(legacyStatus.integrations.isEmpty)
        XCTAssertEqual(legacyTs, 1_797_574_001_100)

        // With integrations (config_file, shell_wrapper, externalEndpoint, needsPortSync, restartHint, unknown mechanism fallback)
        let withIntegrationsJson = """
        {
          "type": "otlp_receiver_status",
          "status": {
            "enabled": true,
            "state": "listening",
            "host": "127.0.0.1",
            "port": 14318,
            "boundPort": 14318,
            "endpoint": "http://127.0.0.1:14318",
            "integrations": [
              {
                "toolId": "qwen-code",
                "displayName": "Qwen Code",
                "detectedOnDisk": true,
                "installed": true,
                "mechanism": "config_file",
                "configPath": "~/.qwen/settings.json",
                "configuredEndpoint": "http://127.0.0.1:12138",
                "needsPortSync": true,
                "restartHint": "重开 qwen 会话生效"
              },
              {
                "toolId": "opencode",
                "displayName": "OpenCode",
                "detectedOnDisk": true,
                "installed": false,
                "mechanism": "shell_wrapper",
                "configPath": "~/.vigil/bin/opencode",
                "externalEndpoint": "http://127.0.0.1:4318",
                "needsPortSync": false,
                "restartHint": "确保 ~/.vigil/bin 位于 PATH 前列"
              },
              {
                "toolId": "goose",
                "displayName": "Goose",
                "detectedOnDisk": false,
                "installed": false,
                "mechanism": "future_mechanism",
                "configPath": "~/.vigil/bin/goose"
              }
            ]
          },
          "ts": 1797574001500
        }
        """
        let fullMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(withIntegrationsJson.utf8))
        guard case let .otlpReceiverStatus(fullStatus, _) = fullMsg else {
            return XCTFail("Expected .otlpReceiverStatus")
        }
        XCTAssertEqual(fullStatus.integrations.count, 3)

        let qwen = fullStatus.integrations[0]
        XCTAssertEqual(qwen.id, "qwen-code")
        XCTAssertTrue(qwen.detectedOnDisk)
        XCTAssertTrue(qwen.installed)
        XCTAssertEqual(qwen.mechanism, .configFile)
        XCTAssertEqual(qwen.configPath, "~/.qwen/settings.json")
        XCTAssertEqual(qwen.configuredEndpoint, "http://127.0.0.1:12138")
        XCTAssertNil(qwen.externalEndpoint)
        XCTAssertTrue(qwen.needsPortSync)
        XCTAssertEqual(qwen.restartHint, "重开 qwen 会话生效")

        let opencode = fullStatus.integrations[1]
        XCTAssertEqual(opencode.id, "opencode")
        XCTAssertTrue(opencode.detectedOnDisk)
        XCTAssertFalse(opencode.installed)
        XCTAssertEqual(opencode.mechanism, .shellWrapper)
        XCTAssertEqual(opencode.externalEndpoint, "http://127.0.0.1:4318")
        XCTAssertFalse(opencode.needsPortSync)
        XCTAssertEqual(opencode.restartHint, "确保 ~/.vigil/bin 位于 PATH 前列")

        let goose = fullStatus.integrations[2]
        XCTAssertEqual(goose.mechanism, .shellWrapper, "Unknown mechanism should fallback to .shellWrapper")
        XCTAssertFalse(goose.detectedOnDisk)
        XCTAssertFalse(goose.installed)

        // Conflict & disabled variants
        let conflictJson = """
        {
          "type": "otlp_receiver_status",
          "status": {
            "enabled": true,
            "state": "port_conflict",
            "host": "127.0.0.1",
            "port": 12138,
            "endpoint": "http://127.0.0.1:12138",
            "protocols": ["http/json"],
            "acceptedRequests": 0,
            "processedEvents": 0,
            "deduplicatedBatches": 0,
            "activeAgents": [],
            "errorMessage": "Port 12138 already in use"
          },
          "ts": 1797574002000
        }
        """
        let conflictMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(conflictJson.utf8))
        guard case let .otlpReceiverStatus(conflictStatus, _) = conflictMsg else {
            return XCTFail("Expected .otlpReceiverStatus")
        }
        XCTAssertEqual(conflictStatus.state, .portConflict)
        XCTAssertEqual(conflictStatus.errorMessage, "Port 12138 already in use")

        let disabledJson = """
        {
          "type": "otlp_receiver_status",
          "status": {
            "enabled": false,
            "state": "disabled",
            "host": "127.0.0.1",
            "port": 12138
          },
          "ts": 1797574003000
        }
        """
        let disabledMsg = try JSONDecoder().decode(IpcServerMessage.self, from: Data(disabledJson.utf8))
        guard case let .otlpReceiverStatus(disabledStatus, _) = disabledMsg else {
            return XCTFail("Expected .otlpReceiverStatus")
        }
        XCTAssertFalse(disabledStatus.enabled)
        XCTAssertEqual(disabledStatus.state, .disabled)
        XCTAssertEqual(disabledStatus.endpoint, "http://127.0.0.1:12138")
        XCTAssertEqual(disabledStatus.protocols, ["http/json", "http/protobuf"])
    }

    // MARK: - 3. PulseStore state updates, tool control & IPC encoding

    @MainActor
    func testPulseStoreUpdatesFromSnapshotAndStatusAndValidatesPort() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-otlp-test-\(UUID().uuidString).sock")
        let recorder = JsonLineRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )
        XCTAssertNil(store.otlpReceiverStatus)
        XCTAssertNil(store.updatingOtlpToolId)

        let snapStatus = OtlpReceiverStatus.defaultPreview
        store.handle(
            .snapshot(
                sessions: [],
                workspaces: nil,
                llmUsage: nil,
                pendingInteractions: nil,
                notch: nil,
                agentSources: nil,
                harnessWorkshop: nil,
                managedArtifacts: nil,
                approvalAudit: nil,
                otlpReceiver: snapStatus,
                ts: 1_797_574_000_000
            )
        )
        XCTAssertEqual(store.otlpReceiverStatus, snapStatus)
        XCTAssertFalse(store.isOtlpReceiverUpdating)
        XCTAssertNil(store.updatingOtlpToolId)
        XCTAssertNil(store.otlpReceiverError)

        // Refresh sends otlp_receiver_get
        store.refreshOtlpReceiverStatus()
        let getObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(getObj["type"] as? String, "otlp_receiver_get")

        // Toggle sends otlp_receiver_config { enabled: false }
        store.setOtlpReceiverEnabled(false)
        XCTAssertTrue(store.isOtlpReceiverUpdating)
        let toggleObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(toggleObj["type"] as? String, "otlp_receiver_config")
        XCTAssertEqual(toggleObj["enabled"] as? Bool, false)
        XCTAssertNil(toggleObj["port"])

        // Invalid port sets otlpReceiverError and does not emit IPC
        store.setOtlpReceiverPort(80)
        XCTAssertNotNil(store.otlpReceiverError)
        let afterInvalidObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(afterInvalidObj["enabled"] as? Bool, false)

        // Valid port sends otlp_receiver_config { port: 14318 }
        store.setOtlpReceiverPort(14318)
        XCTAssertTrue(store.isOtlpReceiverUpdating)
        XCTAssertNil(store.otlpReceiverError)
        let portObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(portObj["type"] as? String, "otlp_receiver_config")
        XCTAssertEqual(portObj["port"] as? Int, 14318)
        XCTAssertNil(portObj["enabled"])

        // Server status push clears updating flag and surfaces errorMessage
        let conflictStatus = OtlpReceiverStatus(
            enabled: true,
            state: .portConflict,
            host: "127.0.0.1",
            port: 14318,
            endpoint: "http://127.0.0.1:14318",
            errorMessage: "Port 14318 already in use"
        )
        store.handle(.otlpReceiverStatus(status: conflictStatus, ts: 1_797_574_005_000))
        XCTAssertEqual(store.otlpReceiverStatus, conflictStatus)
        XCTAssertFalse(store.isOtlpReceiverUpdating)
        XCTAssertNil(store.updatingOtlpToolId)
        XCTAssertEqual(store.otlpReceiverError, "Port 14318 already in use")

        // Direct payload encoder helper check
        let encodedData = try PulseStore.encodeOtlpReceiverConfigPayload(enabled: true, port: 12138)
        let encodedObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: encodedData) as? [String: Any]
        )
        XCTAssertEqual(encodedObj["type"] as? String, "otlp_receiver_config")
        XCTAssertEqual(encodedObj["enabled"] as? Bool, true)
        XCTAssertEqual(encodedObj["port"] as? Int, 12138)
    }

    @MainActor
    func testPulseStoreInstallAndUninstallOtlpToolControlAndPayloadEncoder() throws {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-otlp-tool-test-\(UUID().uuidString).sock")
        let recorder = JsonLineRecorder()
        client.onSendRawJsonForTesting = { line in
            recorder.append(line)
        }

        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: makeIsolatedDefaults()
        )

        // Direct payload encoder helper
        let payloadData = try PulseStore.encodeOtlpToolControlPayload(toolId: "qwen-code", action: "install")
        let payloadObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: payloadData) as? [String: Any]
        )
        XCTAssertEqual(payloadObj["type"] as? String, "otlp_tool_control")
        XCTAssertEqual(payloadObj["toolId"] as? String, "qwen-code")
        XCTAssertEqual(payloadObj["action"] as? String, "install")

        // installOtlpTool("qwen-code")
        store.installOtlpTool("qwen-code")
        XCTAssertTrue(store.isOtlpReceiverUpdating)
        XCTAssertEqual(store.updatingOtlpToolId, "qwen-code")
        XCTAssertNil(store.otlpReceiverError)
        let installObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(installObj["type"] as? String, "otlp_tool_control")
        XCTAssertEqual(installObj["toolId"] as? String, "qwen-code")
        XCTAssertEqual(installObj["action"] as? String, "install")

        // Receiving .otlpReceiverStatus clears updatingOtlpToolId
        store.handle(.otlpReceiverStatus(status: .defaultPreview, ts: 1_797_574_010_000))
        XCTAssertFalse(store.isOtlpReceiverUpdating)
        XCTAssertNil(store.updatingOtlpToolId)

        // uninstallOtlpTool("opencode")
        store.uninstallOtlpTool("opencode")
        XCTAssertTrue(store.isOtlpReceiverUpdating)
        XCTAssertEqual(store.updatingOtlpToolId, "opencode")
        let uninstallObj = try decodeJsonObject(try XCTUnwrap(recorder.last()))
        XCTAssertEqual(uninstallObj["type"] as? String, "otlp_tool_control")
        XCTAssertEqual(uninstallObj["toolId"] as? String, "opencode")
        XCTAssertEqual(uninstallObj["action"] as? String, "uninstall")

        // Receiving ack error clears updatingOtlpToolId & records error
        store.handle(.ack(requestType: "otlp_tool_control", ok: false, detail: "Permission denied", ts: 1_797_574_011_000))
        XCTAssertFalse(store.isOtlpReceiverUpdating)
        XCTAssertNil(store.updatingOtlpToolId)
        XCTAssertEqual(store.otlpReceiverError, "Permission denied")
    }

    // MARK: - 4. Config snippets & notes for all 3 developer presets

    func testConfigSnippetsForAllPresetsAndCustomPort() {
        let defaultEndpoint = "http://127.0.0.1:12138"
        let customEndpoint = "http://127.0.0.1:14318"

        XCTAssertEqual(OtlpReceiverPresentation.ConfigPreset.allCases.count, 3)

        for preset in OtlpReceiverPresentation.ConfigPreset.allCases {
            let defaultSnippet = OtlpReceiverPresentation.snippet(for: preset, endpoint: defaultEndpoint)
            XCTAssertTrue(defaultSnippet.contains(defaultEndpoint), "\(preset) should include default endpoint")

            let customSnippet = OtlpReceiverPresentation.snippet(for: preset, endpoint: customEndpoint)
            XCTAssertTrue(customSnippet.contains(customEndpoint), "\(preset) should include custom endpoint")

            let note = OtlpReceiverPresentation.presetNote(for: preset)
            XCTAssertFalse(note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "\(preset) should have a non-empty presetNote")
        }

        let genericSdk = OtlpReceiverPresentation.snippet(for: .genericSdk, endpoint: defaultEndpoint)
        XCTAssertTrue(genericSdk.contains("OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf"))
        XCTAssertTrue(genericSdk.contains("OTEL_EXPORTER_OTLP_ENDPOINT=\(defaultEndpoint)"))

        let genericNote = OtlpReceiverPresentation.presetNote(for: .genericSdk)
        XCTAssertTrue(genericNote.contains("Hook"))

        let pythonGoSdk = OtlpReceiverPresentation.snippet(for: .pythonGoSdk, endpoint: customEndpoint)
        XCTAssertTrue(pythonGoSdk.contains("OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf"))
        XCTAssertTrue(pythonGoSdk.contains("OTEL_EXPORTER_OTLP_ENDPOINT=\(customEndpoint)"))
        XCTAssertTrue(pythonGoSdk.contains("OTEL_TRACES_EXPORTER=otlp"))
        XCTAssertTrue(pythonGoSdk.contains("OTEL_LOGS_EXPORTER=otlp"))

        let pythonGoNote = OtlpReceiverPresentation.presetNote(for: .pythonGoSdk)
        XCTAssertTrue(pythonGoNote.contains("opentelemetry-exporter-otlp-proto-http"))

        let advancedNative = OtlpReceiverPresentation.snippet(for: .advancedNative, endpoint: defaultEndpoint)
        XCTAssertTrue(advancedNative.contains("ANTIGRAVITY_OTEL_ENABLED=true"))
        XCTAssertTrue(advancedNative.contains("ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=\(defaultEndpoint)"))
        XCTAssertTrue(advancedNative.contains("CLAUDE_CODE_ENABLE_TELEMETRY=1"))
        XCTAssertTrue(advancedNative.contains("CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1"))

        let advancedNote = OtlpReceiverPresentation.presetNote(for: .advancedNative)
        XCTAssertTrue(advancedNote.contains("Hook"))
    }

    func testIntegrationMetaTextFormatting() {
        let installed = OtlpToolIntegrationStatus(
            toolId: "qwen-code",
            displayName: "Qwen Code",
            detectedOnDisk: true,
            installed: true,
            mechanism: .configFile,
            configPath: "~/.qwen/settings.json",
            restartHint: "重开 qwen 会话生效"
        )
        let installedText = OtlpReceiverPresentation.integrationMetaText(for: installed)
        XCTAssertTrue(installedText.contains("~/.qwen/settings.json"))
        XCTAssertTrue(installedText.contains("配置文件"))
        XCTAssertTrue(installedText.contains("重开 qwen 会话生效"))

        let external = OtlpToolIntegrationStatus(
            toolId: "opencode",
            displayName: "OpenCode",
            detectedOnDisk: true,
            installed: false,
            mechanism: .shellWrapper,
            configPath: "~/.vigil/bin/opencode",
            externalEndpoint: "http://127.0.0.1:4318",
            restartHint: "确保 ~/.vigil/bin 位于 PATH 前列"
        )
        let externalText = OtlpReceiverPresentation.integrationMetaText(for: external)
        XCTAssertTrue(externalText.contains("~/.vigil/bin/opencode"))
        XCTAssertTrue(externalText.contains("独立命令包装"))
        XCTAssertTrue(externalText.contains("当前指向 http://127.0.0.1:4318"))
    }

    // MARK: - 5. Offscreen ImageRenderer across states

    @MainActor
    func testOtlpReceiverSectionViewRendersOffscreenAcrossAllStates() {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-otlp-render-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )

        // Listening state with rich integrations (installed, needsPortSync, externalEndpoint, detected, undetected)
        let richStatus = OtlpReceiverStatus(
            enabled: true,
            state: .listening,
            host: "127.0.0.1",
            port: 14318,
            boundPort: 14318,
            endpoint: "http://127.0.0.1:14318",
            acceptedRequests: 9,
            processedEvents: 32,
            deduplicatedBatches: 2,
            activeAgents: [
                OtlpAgentActivity(agentId: "qwen-code", displayName: "Qwen Code", eventCount: 32, sessionCount: 1)
            ],
            integrations: [
                OtlpToolIntegrationStatus(
                    toolId: "qwen-code",
                    displayName: "Qwen Code",
                    detectedOnDisk: true,
                    installed: true,
                    mechanism: .configFile,
                    configPath: "~/.qwen/settings.json",
                    configuredEndpoint: "http://127.0.0.1:12138",
                    needsPortSync: true,
                    restartHint: "重开 qwen 会话生效"
                ),
                OtlpToolIntegrationStatus(
                    toolId: "opencode",
                    displayName: "OpenCode",
                    detectedOnDisk: true,
                    installed: false,
                    mechanism: .shellWrapper,
                    configPath: "~/.vigil/bin/opencode",
                    externalEndpoint: "http://127.0.0.1:4318"
                ),
                OtlpToolIntegrationStatus(
                    toolId: "codebuddy",
                    displayName: "CodeBuddy",
                    detectedOnDisk: true,
                    installed: false,
                    mechanism: .shellWrapper,
                    configPath: "~/.vigil/bin/codebuddy"
                ),
                OtlpToolIntegrationStatus(
                    toolId: "goose",
                    displayName: "Goose",
                    detectedOnDisk: false,
                    installed: false,
                    mechanism: .shellWrapper,
                    configPath: "~/.vigil/bin/goose"
                ),
            ]
        )

        store.handle(.otlpReceiverStatus(status: richStatus, ts: 1_797_574_000_000))
        XCTAssertNotNil(renderOffscreen(OtlpReceiverSectionView(store: store, initialShowConfig: false, initialShowUndetectedTools: false)))
        XCTAssertNotNil(renderOffscreen(OtlpReceiverSectionView(store: store, initialShowConfig: true, initialShowUndetectedTools: true)))

        // Listening state with no detected integrations (quiet fallback line)
        let emptyIntegrationsStatus = OtlpReceiverStatus(
            enabled: true,
            state: .listening,
            host: "127.0.0.1",
            port: 12138,
            boundPort: 12138,
            endpoint: "http://127.0.0.1:12138",
            integrations: [
                OtlpToolIntegrationStatus(
                    toolId: "goose",
                    displayName: "Goose",
                    detectedOnDisk: false,
                    installed: false,
                    mechanism: .shellWrapper,
                    configPath: "~/.vigil/bin/goose"
                )
            ]
        )
        store.handle(.otlpReceiverStatus(status: emptyIntegrationsStatus, ts: 1_797_574_000_500))
        XCTAssertNotNil(renderOffscreen(OtlpReceiverSectionView(store: store, initialShowConfig: false)))

        // Port conflict state
        let conflict = OtlpReceiverStatus(
            enabled: true,
            state: .portConflict,
            host: "127.0.0.1",
            port: 12138,
            endpoint: "http://127.0.0.1:12138",
            errorMessage: "端口 12138 已被其他进程占用"
        )
        store.handle(.otlpReceiverStatus(status: conflict, ts: 1_797_574_001_000))
        XCTAssertNotNil(renderOffscreen(OtlpReceiverSectionView(store: store, initialShowConfig: false)))

        // Disabled state
        store.handle(.otlpReceiverStatus(status: .placeholderDisabled, ts: 1_797_574_002_000))
        XCTAssertNotNil(renderOffscreen(OtlpReceiverSectionView(store: store, initialShowConfig: false)))
    }

    // MARK: - 6. Static SwiftUI hygiene guard

    func testOtlpReceiverSectionViewHasNoForbiddenSwiftUITokens() throws {
        let viewFile = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/OtlpReceiverSectionView.swift")

        let source = try String(contentsOf: viewFile, encoding: .utf8)
        let forbiddenTokens = [
            ".blur(",
            ".compositingGroup(",
            ".transition(.move(edge: .top))",
            "matchedGeometryEffect",
            "LazyVStack",
            "LinearGradient",
            ".textSelection(.enabled)",
            ".menuStyle(.borderlessButton)",
            "withAnimation",
            "TimelineView",
        ]

        for token in forbiddenTokens {
            XCTAssertFalse(
                source.contains(token),
                "OtlpReceiverSectionView.swift 不得包含禁用 SwiftUI 修饰符或 API: \(token)"
            )
        }
    }
}
