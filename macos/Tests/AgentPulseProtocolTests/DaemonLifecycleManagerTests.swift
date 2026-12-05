import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class DaemonLifecycleManagerTests: XCTestCase {
    private var tempRoot: URL!
    private var createdSuiteNames: [String] = []

    override func setUpWithError() throws {
        try super.setUpWithError()
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("vigil-daemon-lifecycle-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        for suiteName in createdSuiteNames {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        createdSuiteNames.removeAll()
        if let tempRoot {
            try? FileManager.default.removeItem(at: tempRoot)
        }
        try super.tearDownWithError()
    }

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "AgentPulseProtocolTests.DaemonLifecycle.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    private func createRegularFile(at url: URL, contents: String = "// stub\n", executable: Bool = false) throws {
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        let attributes: [FileAttributeKey: Any]? = executable ? [.posixPermissions: 0o755] : nil
        let created = FileManager.default.createFile(
            atPath: url.path,
            contents: Data(contents.utf8),
            attributes: attributes
        )
        XCTAssertTrue(created, "Failed to create file at \(url.path)")
    }

    // MARK: - 1. resolveCliPath from bundleURL climbing

    func testResolveCliPathClimbsParentDirectoriesFromMockAppBundle() throws {
        let repoRoot = tempRoot.appendingPathComponent("repo", isDirectory: true)
        let cliURL = repoRoot.appendingPathComponent("dist/app/cli.js", isDirectory: false)
        try createRegularFile(at: cliURL)

        let mockBundleURL = repoRoot.appendingPathComponent("macos/.build/AgentPulse.app", isDirectory: true)
        try FileManager.default.createDirectory(at: mockBundleURL, withIntermediateDirectories: true)

        let missingPlist = tempRoot.appendingPathComponent("nonexistent.plist").path
        let resolved = DaemonPathResolver.resolveCliPath(
            bundleURL: mockBundleURL,
            env: [:],
            plistPath: missingPlist,
            userDefaults: makeIsolatedDefaults(),
            fileManager: .default
        )

        XCTAssertEqual(resolved, cliURL.standardizedFileURL.path)
        XCTAssertEqual(
            DaemonPathResolver.workingDirectory(forCliPath: resolved),
            repoRoot.standardizedFileURL.path
        )
    }

    // MARK: - 2. resolveCliPath prefers VIGIL_REPO_DIR

    func testResolveCliPathPrefersVigilRepoDirEnvironmentVariable() throws {
        let envRepo = tempRoot.appendingPathComponent("env-repo", isDirectory: true)
        let envCliURL = envRepo.appendingPathComponent("dist/app/cli.js", isDirectory: false)
        try createRegularFile(at: envCliURL)

        let bundleRepo = tempRoot.appendingPathComponent("bundle-repo", isDirectory: true)
        let bundleCliURL = bundleRepo.appendingPathComponent("dist/app/cli.js", isDirectory: false)
        try createRegularFile(at: bundleCliURL)
        let mockBundleURL = bundleRepo.appendingPathComponent("macos/.build/AgentPulse.app", isDirectory: true)
        try FileManager.default.createDirectory(at: mockBundleURL, withIntermediateDirectories: true)

        let defaults = makeIsolatedDefaults()
        defaults.set(bundleCliURL.path, forKey: DaemonPathResolver.lastKnownCliPathDefaultsKey)

        let missingPlist = tempRoot.appendingPathComponent("nonexistent.plist").path
        let resolved = DaemonPathResolver.resolveCliPath(
            bundleURL: mockBundleURL,
            env: ["VIGIL_REPO_DIR": envRepo.path],
            plistPath: missingPlist,
            userDefaults: defaults,
            fileManager: .default
        )

        XCTAssertEqual(resolved, envCliURL.standardizedFileURL.path)
    }

    // MARK: - 3. parsePlistProgramArguments

    func testParsePlistProgramArgumentsExtractsNodeAndCliPath() throws {
        let plistXML = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0">
          <dict>
            <key>Label</key>
            <string>com.agentpulse.daemon</string>
            <key>ProgramArguments</key>
            <array>
              <string>/opt/homebrew/bin/node</string>
              <string>/Users/dev/vigil/dist/app/cli.js</string>
              <string>daemon</string>
              <string>--llm</string>
              <string>auto</string>
            </array>
            <key>RunAtLoad</key>
            <true/>
          </dict>
        </plist>
        """

        let args = DaemonPathResolver.parsePlistProgramArguments(plistData: Data(plistXML.utf8))
        XCTAssertEqual(args, [
            "/opt/homebrew/bin/node",
            "/Users/dev/vigil/dist/app/cli.js",
            "daemon",
            "--llm",
            "auto",
        ])

        XCTAssertNil(DaemonPathResolver.parsePlistProgramArguments(plistData: Data("<invalid".utf8)))
    }

    // MARK: - 4. resolveNodePath via PATH mock executable

    func testResolveNodePathFindsExecutableNodeInPath() throws {
        let binDir = tempRoot.appendingPathComponent("custom-bin", isDirectory: true)
        let mockNodeURL = binDir.appendingPathComponent("node", isDirectory: false)
        try createRegularFile(at: mockNodeURL, contents: "#!/bin/sh\nexit 0\n", executable: true)

        let missingPlist = tempRoot.appendingPathComponent("nonexistent.plist").path
        let resolved = DaemonPathResolver.resolveNodePath(
            env: [
                "PATH": "/nonexistent-dir:\(binDir.path)",
                "HOME": tempRoot.path,
            ],
            plistPath: missingPlist,
            commonPaths: [],
            homeDir: tempRoot.path,
            fileManager: .default
        )

        XCTAssertEqual(resolved, mockNodeURL.standardizedFileURL.path)
    }

    func testResolveNodePathFallsBackToLatestNvmVersionDescending() throws {
        let oldNode = tempRoot.appendingPathComponent(".nvm/versions/node/v20.18.0/bin/node")
        let midNode = tempRoot.appendingPathComponent(".nvm/versions/node/v22.2.0/bin/node")
        let latestNode = tempRoot.appendingPathComponent(".nvm/versions/node/v22.11.0/bin/node")
        try createRegularFile(at: oldNode, contents: "#!/bin/sh\n", executable: true)
        try createRegularFile(at: midNode, contents: "#!/bin/sh\n", executable: true)
        try createRegularFile(at: latestNode, contents: "#!/bin/sh\n", executable: true)

        let missingPlist = tempRoot.appendingPathComponent("nonexistent.plist").path
        let resolved = DaemonPathResolver.resolveNodePath(
            env: ["PATH": "", "HOME": tempRoot.path],
            plistPath: missingPlist,
            commonPaths: [],
            homeDir: tempRoot.path,
            fileManager: .default
        )

        XCTAssertEqual(resolved, latestNode.standardizedFileURL.path)
    }

    // MARK: - 5. PulseStore.installMissingAgentHooks

    private final class SentMessageRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var messages: [IpcClientMessage] = []

        func append(_ message: IpcClientMessage) {
            lock.lock()
            messages.append(message)
            lock.unlock()
        }

        func snapshot() -> [IpcClientMessage] {
            lock.lock()
            let copy = messages
            lock.unlock()
            return copy
        }
    }

    @MainActor
    func testInstallMissingAgentHooksFiltersTargetsAndReportsReadyWhenNoneMissing() {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-test-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )

        // 1) 全已就绪或未检测到时：不发请求，弹「均已就绪」提示
        store.applyAgentSourcesUpdate([
            AgentSourceStatus(
                id: "claude-code",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true
            ),
            AgentSourceStatus(
                id: "codex",
                monitoringEnabled: true,
                detectedOnDisk: false,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: false
            ),
            AgentSourceStatus(
                id: "copilot",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: false,
                hookInstalled: false
            ),
        ])

        store.installMissingAgentHooks()
        XCTAssertFalse(store.isBatchHookInstallInFlight)
        XCTAssertTrue(recorder.snapshot().isEmpty)
        XCTAssertEqual(store.toastMessage, "所有已检测 Agent 的 Hook 均已就绪 ✓")

        // 2) 存在 detectedOnDisk && hookSupported && !hookInstalled 的数据源时，只为它们安装 Hook
        store.applyAgentSourcesUpdate([
            AgentSourceStatus(
                id: "claude-code",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: false
            ),
            AgentSourceStatus(
                id: "codex",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true
            ),
            AgentSourceStatus(
                id: "pi",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: false
            ),
            AgentSourceStatus(
                id: "dsh",
                monitoringEnabled: true,
                detectedOnDisk: false,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: false
            ),
        ])

        store.installMissingAgentHooks()
        XCTAssertTrue(store.isBatchHookInstallInFlight)
        XCTAssertEqual(store.toastMessage, "正在为 2 个 Agent 安装 Hook…")
        XCTAssertEqual(store.inFlightSourceIds, Set(["claude-code", "pi"]))

        let installedSourceIds = recorder.snapshot().compactMap { msg -> String? in
            if case let .sourceControl(action) = msg, action.op == .installHook {
                return action.sourceId
            }
            return nil
        }
        XCTAssertEqual(installedSourceIds, ["claude-code", "pi"])

        // 模拟 daemon 依次返回成功结果，批量状态应自动回落为 false
        store.applyAgentSourcesUpdate(
            store.agentSources,
            lastResult: SourceControlResult(
                sourceId: "claude-code",
                op: .installHook,
                ok: true,
                message: "Claude Code Hook 已安装"
            )
        )
        XCTAssertTrue(store.isBatchHookInstallInFlight)

        store.applyAgentSourcesUpdate(
            store.agentSources,
            lastResult: SourceControlResult(
                sourceId: "pi",
                op: .installHook,
                ok: true,
                message: "Pi Hook 已安装"
            )
        )
        XCTAssertFalse(store.isBatchHookInstallInFlight)
        XCTAssertTrue(store.inFlightSourceIds.isEmpty)
    }

    // MARK: - 6. Offscreen NSHostingView Layout Tests

    @MainActor
    func testDaemonLifecycleSettingsAndDisconnectedDrawerLayoutOffscreenAt760ptWithoutCrashing() {
        let defaults = makeIsolatedDefaults()
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-ui-test-\(UUID().uuidString).sock")
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        store.applyAgentSourcesUpdate([
            AgentSourceStatus(
                id: "claude-code",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: false
            ),
            AgentSourceStatus(
                id: "codex",
                monitoringEnabled: true,
                detectedOnDisk: true,
                activeSessionCount: 0,
                hookSupported: true,
                hookInstalled: true
            ),
        ])

        // 1) DaemonLifecycleSettingsSection 单独在 760pt 宽度下离屏布局
        let sectionView = DaemonLifecycleSettingsSection(store: store)
            .padding(24)
            .frame(width: 760)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let sectionHost = NSHostingView(rootView: sectionView)
        sectionHost.frame = NSRect(x: 0, y: 0, width: 760, height: 320)
        sectionHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(sectionHost.frame.width, 760)
        XCTAssertGreaterThan(sectionHost.fittingSize.height, 0)

        // 2) SettingsView（含守护与安全底线 Tab 与 Agent 接入 Tab 一键补齐 Hook）在 760pt 宽度下离屏布局
        let monitor = AccessibilityTrustMonitor()
        let loginModel = LoginItemStatusModel()
        for tab in [SettingsTab.automation, SettingsTab.dataSources] {
            let settingsView = SettingsView(
                store: store,
                accessibilityMonitor: monitor,
                loginItemModel: loginModel,
                initialTab: tab
            )
            .frame(width: 760, height: 640)
            .environment(\.colorScheme, .dark)
            .environment(\.vigilEmbedInScrollView, false)

            let settingsHost = NSHostingView(rootView: settingsView)
            settingsHost.frame = NSRect(x: 0, y: 0, width: 760, height: 640)
            settingsHost.layoutSubtreeIfNeeded()
            XCTAssertEqual(settingsHost.frame.width, 760)
        }

        // 3) ExpandedDrawerView 断连态离屏布局
        XCTAssertFalse(store.isConnected)
        let drawerView = ExpandedDrawerView(
            store: store,
            metrics: NotchMetrics(
                screenFrame: CGRect(x: 0, y: 0, width: 1512, height: 982),
                hasNotch: true,
                notchWidth: 210,
                notchHeight: 37,
                collapsedSize: CGSize(width: 340, height: 37),
                expandedSize: CGSize(width: 610, height: 420)
            ),
            onCollapse: {}
        )
        .frame(width: 610, height: 420)
        .environment(\.colorScheme, .dark)

        let drawerHost = NSHostingView(rootView: drawerView)
        drawerHost.frame = NSRect(x: 0, y: 0, width: 610, height: 420)
        drawerHost.layoutSubtreeIfNeeded()
        XCTAssertEqual(drawerHost.frame.width, 610)
    }
}
