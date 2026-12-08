import Foundation
import XCTest

@testable import AgentPulseNotch

final class DiagnosticBundleExporterTests: XCTestCase {

    private var tempDirs: [URL] = []

    override func tearDown() {
        for dir in tempDirs {
            try? FileManager.default.removeItem(at: dir)
        }
        tempDirs.removeAll()
        super.tearDown()
    }

    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("vigil-diag-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        tempDirs.append(dir)
        return dir
    }

    func testRedactTextMasksUserPathsAndSecrets() {
        let input = """
        path=/Users/alice/work/secret-repo/file.ts \
        other=/Users/bob/Desktop \
        auth="Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456" \
        openai=sk-proj-abc123def456ghi789 \
        github=ghp_1234567890abcdef1234 \
        google=AIzaSyDummyKey1234567890123 \
        slack=xoxb-123456789012-abcdef \
        api_key=super_secret_value_999
        """

        let result = DiagnosticBundleExporter.redactText(
            input,
            homeDirectory: "/Users/alice"
        )

        XCTAssertFalse(result.text.contains("/Users/alice"))
        XCTAssertFalse(result.text.contains("/Users/bob"))
        XCTAssertFalse(result.text.contains("sk-proj-"))
        XCTAssertFalse(result.text.contains("ghp_123456"))
        XCTAssertFalse(result.text.contains("AIzaSyDummyKey"))
        XCTAssertFalse(result.text.contains("xoxb-123456"))
        XCTAssertFalse(result.text.contains("eyJhbGciOiJIUzI1NiJ9"))
        XCTAssertFalse(result.text.contains("super_secret_value_999"))

        XCTAssertTrue(result.text.contains("~/work/secret-repo/file.ts"))
        XCTAssertTrue(result.text.contains("~/Desktop"))
        XCTAssertTrue(result.text.contains("api_key=[REDACTED]"))
        XCTAssertGreaterThanOrEqual(result.redactionCount, 8)
    }

    func testBuildPreviewMergesVigilAndLegacyDirsFiltersWindowAndScrubsSensitiveKeys() throws {
        let root = try makeTempDir()
        let vigilDir = root.appendingPathComponent("Library/Logs/Vigil", isDirectory: true)
        let legacyDir = root.appendingPathComponent("Library/Logs/AgentPulse", isDirectory: true)
        try FileManager.default.createDirectory(at: vigilDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: legacyDir, withIntermediateDirectories: true)

        let now = Date(timeIntervalSince1970: 1_760_000_000)
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)

        let expiredEntry: [String: Any] = [
            "ts": nowMs - 30 * 60_000,
            "iso": "2025-10-09T00:00:00Z",
            "pid": 100,
            "source": "daemon",
            "event": "too_old_event",
        ]
        let sharedEntry: [String: Any] = [
            "ts": nowMs - 5 * 60_000,
            "iso": "2025-10-09T00:25:00Z",
            "pid": 101,
            "source": "daemon",
            "event": "daemon_boot",
            "kind": "lifecycle",
        ]
        let legacyHookEntry: [String: Any] = [
            "ts": nowMs - 10 * 60_000,
            "iso": "2025-10-09T00:20:00Z",
            "pid": 102,
            "source": "hook",
            "event": "hook_blocked",
            "command": "curl -H 'Authorization: Bearer secret12345678' https://example.com",
            "userPrompt": "Please deploy production secrets",
            "apiKey": "sk-ant-secret1234567890",
        ]
        let appEntry: [String: Any] = [
            "ts": nowMs - 60_000,
            "iso": "2025-10-09T00:29:00Z",
            "pid": 202,
            "source": "app",
            "event": "socket_decode_error",
            "kind": "ipc",
            "errorMessage": "Failed reading /Users/alice/secret/file with token=mysecrettoken123 " + String(repeating: "x", count: 240),
        ]

        func encodeLine(_ dict: [String: Any]) throws -> String {
            let data = try JSONSerialization.data(withJSONObject: dict)
            return String(decoding: data, as: UTF8.self)
        }

        let legacyDaemonText = try [expiredEntry, sharedEntry].map(encodeLine).joined(separator: "\n") + "\n"
        try legacyDaemonText.write(
            to: legacyDir.appendingPathComponent("daemon-trace.jsonl"),
            atomically: true,
            encoding: .utf8
        )
        let legacyHookText = try encodeLine(legacyHookEntry) + "\n"
        try legacyHookText.write(
            to: legacyDir.appendingPathComponent("hook-trace.jsonl"),
            atomically: true,
            encoding: .utf8
        )
        let vigilDaemonText = try encodeLine(sharedEntry) + "\n"
        try vigilDaemonText.write(
            to: vigilDir.appendingPathComponent("daemon-trace.jsonl"),
            atomically: true,
            encoding: .utf8
        )
        let vigilAppText = try encodeLine(appEntry) + "\n"
        try vigilAppText.write(
            to: vigilDir.appendingPathComponent("app-trace.jsonl"),
            atomically: true,
            encoding: .utf8
        )

        let preview = DiagnosticBundleExporter.buildPreview(
            windowMinutes: 20,
            maxEntries: 50,
            appVersion: "v0.1.3",
            daemonConnected: true,
            workspaceCount: 2,
            sessionCount: 3,
            logDirectories: nil,
            homeDirectory: root.path,
            now: now
        )

        XCTAssertEqual(preview.windowMinutes, 20)
        XCTAssertEqual(preview.entryCount, 3)
        XCTAssertGreaterThan(preview.redactedFieldCount, 0)
        XCTAssertLessThanOrEqual(preview.issueBodySummary.count, 1200)
        XCTAssertTrue(preview.sourceFilesScanned.contains("~/Library/Logs/Vigil/app-trace.jsonl"))
        XCTAssertTrue(preview.sourceFilesScanned.contains("~/Library/Logs/AgentPulse/hook-trace.jsonl"))

        XCTAssertFalse(preview.redactedJSON.contains("too_old_event"))
        XCTAssertFalse(preview.redactedJSON.contains("Please deploy production secrets"))
        XCTAssertFalse(preview.redactedJSON.contains("sk-ant-secret1234567890"))
        XCTAssertFalse(preview.redactedJSON.contains("secret12345678"))
        XCTAssertFalse(preview.redactedJSON.contains("/Users/alice"))
        XCTAssertFalse(preview.redactedJSON.contains("mysecrettoken123"))

        let parsed = try JSONSerialization.jsonObject(
            with: Data(preview.redactedJSON.utf8)
        ) as? [String: Any]
        let traceEntries = try XCTUnwrap(parsed?["traceEntries"] as? [[String: Any]])
        XCTAssertEqual(traceEntries.map { $0["event"] as? String }, [
            "hook_blocked",
            "daemon_boot",
            "socket_decode_error",
        ])

        let hookObj = traceEntries[0]
        XCTAssertEqual(hookObj["command"] as? String, "[REDACTED_TEXT]")
        XCTAssertEqual(hookObj["userPrompt"] as? String, "[REDACTED_TEXT]")
        XCTAssertEqual(hookObj["apiKey"] as? String, "[REDACTED_TEXT]")

        let appObj = traceEntries[2]
        let scrubbedError = try XCTUnwrap(appObj["errorMessage"] as? String)
        XCTAssertTrue(scrubbedError.contains("~/secret/file"))
        XCTAssertTrue(scrubbedError.contains("token=[REDACTED]"))
        XCTAssertLessThanOrEqual(scrubbedError.count, 201)
    }

    func testSaveBundleWrites0600JSONAndGitHubIssueURLIsSecretFree() throws {
        let root = try makeTempDir()
        let outDir = root.appendingPathComponent("diagnostic-bundles", isDirectory: true)
        let now = Date(timeIntervalSince1970: 1_760_000_000)

        let preview = DiagnosticBundleExporter.buildPreview(
            windowMinutes: 20,
            appVersion: "v0.1.3",
            daemonConnected: false,
            workspaceCount: 1,
            sessionCount: 0,
            logDirectories: [],
            homeDirectory: root.path,
            now: now
        )

        let savedURL = try DiagnosticBundleExporter.saveBundle(preview, to: outDir)
        XCTAssertTrue(FileManager.default.fileExists(atPath: savedURL.path))
        XCTAssertTrue(savedURL.lastPathComponent.hasPrefix("vigil-diagnostic-"))
        XCTAssertTrue(savedURL.lastPathComponent.hasSuffix(".json"))

        let attrs = try FileManager.default.attributesOfItem(atPath: savedURL.path)
        let posixMode = (attrs[.posixPermissions] as? NSNumber)?.intValue
        XCTAssertEqual(posixMode, 0o600)

        let savedData = try Data(contentsOf: savedURL)
        let decoded = try JSONSerialization.jsonObject(with: savedData) as? [String: Any]
        XCTAssertEqual(decoded?["schemaVersion"] as? Int, 1)
        XCTAssertEqual(decoded?["appVersion"] as? String, "v0.1.3")

        let issueURL = DiagnosticBundleExporter.buildGitHubIssueURL(for: preview)
        let issueString = issueURL.absoluteString
        XCTAssertTrue(issueString.hasPrefix("https://github.com/cheney12138/vigil/issues/new?"))
        XCTAssertFalse(issueString.contains(root.path))
        XCTAssertFalse(issueString.contains("sk-"))
        XCTAssertFalse(issueString.contains("ghp_"))
    }
}
