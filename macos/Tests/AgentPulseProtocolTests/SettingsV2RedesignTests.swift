import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class SettingsV2RedesignTests: XCTestCase {
    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "SettingsV2RedesignTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        return defaults
    }

    private func makeStore() -> PulseStore {
        PulseStore(
            socketPath: "/tmp/nonexistent-settings-v2-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
    }

    private func settingsViewsDirectoryURL() throws -> URL {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let settingsDir = packageRoot
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings", isDirectory: true)
        var isDirectory: ObjCBool = false
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: settingsDir.path, isDirectory: &isDirectory) && isDirectory.boolValue,
            "Settings views directory not found at \(settingsDir.path)"
        )
        return settingsDir
    }

    // MARK: - 1. SettingsSearchIndex Coverage & Matching

    func testSettingsSearchIndexCoversAllTabsAndMatchesKeywords() {
        let indexedTabs = Set(SettingsSearchIndex.entries.map(\.tab))
        XCTAssertEqual(indexedTabs, Set(SettingsTab.allCases))
        XCTAssertFalse(SettingsSearchIndex.entries.isEmpty)

        XCTAssertEqual(
            SettingsSearchIndex.search("").map(\.id),
            SettingsSearchIndex.entries.map(\.id)
        )
        XCTAssertEqual(
            SettingsSearchIndex.search("   \n\t  ").map(\.id),
            SettingsSearchIndex.entries.map(\.id)
        )

        let keywordExpectations: [(query: String, expectedId: String, expectedTab: SettingsTab)] = [
            ("保活", "tools.cacheKeepalive", .toolsAndRuntime),
            ("钉钉", "island.remoteNotify", .islandScreen),
            ("OTLP", "tools.otlpReceiver", .toolsAndRuntime),
            ("Hook", "tools.localHooks", .toolsAndRuntime),
            ("卸载", "system.artifacts", .about),
            ("审计", "audit.hygieneAudit", .savingsAndCleanup),
        ]

        for expectation in keywordExpectations {
            let matches = SettingsSearchIndex.search(expectation.query)
            XCTAssertTrue(
                matches.contains(where: { $0.id == expectation.expectedId && $0.tab == expectation.expectedTab }),
                "Expected query '\(expectation.query)' to match \(expectation.expectedId) in tab \(expectation.expectedTab)"
            )
        }

        XCTAssertTrue(SettingsSearchIndex.search("zzzz-nonexistent-query-999").isEmpty)
    }

    // MARK: - 2. Disclosure Summaries

    func testLocalHooksDisclosureSummaryReflectsSnapshotStates() {
        let store = makeStore()
        XCTAssertEqual(LocalHooksSectionView.disclosureSummary(for: store).text, "未扫描")
        XCTAssertFalse(LocalHooksSectionView.disclosureSummary(for: store).hasConflicts)

        // Only Vigil hooks -> no external hooks
        store.applyLocalHooksUpdateForTesting(
            LocalHooksSnapshot(
                scannedAt: 1,
                summary: LocalHooksSummary(totalCount: 1, externalCount: 0, vigilCount: 1, mutedCount: 0, conflictCount: 0, blockingStopCount: 0),
                items: [
                    LocalHookItem(
                        id: "vigil-1",
                        name: "vigil-hook",
                        agentType: "claude-code",
                        originKind: .vigil,
                        status: .active,
                        isVigil: true
                    ),
                ]
            )
        )
        let vigilOnly = LocalHooksSectionView.disclosureSummary(for: store)
        XCTAssertEqual(vigilOnly.text, "未发现外部 Hook")
        XCTAssertFalse(vigilOnly.hasConflicts)

        // Clean external hook
        store.applyLocalHooksUpdateForTesting(
            LocalHooksSnapshot(
                scannedAt: 2,
                summary: LocalHooksSummary(totalCount: 2, externalCount: 1, vigilCount: 1, mutedCount: 0, conflictCount: 0, blockingStopCount: 0),
                items: [
                    LocalHookItem(id: "vigil-1", name: "vigil-hook", agentType: "claude-code", originKind: .vigil, status: .active, isVigil: true),
                    LocalHookItem(id: "ext-1", name: "formatter", agentType: "claude-code", originKind: .userConfig, status: .active, isVigil: false, riskLevel: .none),
                ]
            )
        )
        let cleanExternal = LocalHooksSectionView.disclosureSummary(for: store)
        XCTAssertEqual(cleanExternal.text, "1 个外部 · 0 冲突")
        XCTAssertFalse(cleanExternal.hasConflicts)

        // Conflicting external hook
        store.applyLocalHooksUpdateForTesting(
            LocalHooksSnapshot(
                scannedAt: 3,
                summary: LocalHooksSummary(totalCount: 2, externalCount: 1, vigilCount: 1, mutedCount: 0, conflictCount: 1, blockingStopCount: 1),
                items: [
                    LocalHookItem(id: "vigil-1", name: "vigil-hook", agentType: "claude-code", originKind: .vigil, status: .active, isVigil: true),
                    LocalHookItem(id: "ext-warn", name: "stop-gate", agentType: "claude-code", originKind: .userConfig, status: .active, isVigil: false, riskLevel: .warn),
                ]
            )
        )
        let conflictSummary = LocalHooksSectionView.disclosureSummary(for: store)
        XCTAssertEqual(conflictSummary.text, "1 个外部 · 1 项风险")
        XCTAssertTrue(conflictSummary.hasConflicts)
    }

    func testOtlpReceiverDisclosureSummaryReflectsEnabledAndPort() {
        let store = makeStore()
        XCTAssertEqual(
            OtlpReceiverSectionView.disclosureSummary(for: store),
            "已开启 · 端口 \(OtlpReceiverStatus.defaultPort)"
        )

        store.handle(.otlpReceiverStatus(
            status: OtlpReceiverStatus(enabled: true, state: .listening, port: 4318),
            ts: 1
        ))
        XCTAssertEqual(OtlpReceiverSectionView.disclosureSummary(for: store), "已开启 · 端口 4318")

        store.handle(.otlpReceiverStatus(
            status: OtlpReceiverStatus(enabled: false, state: .disabled, port: 14318),
            ts: 2
        ))
        XCTAssertEqual(OtlpReceiverSectionView.disclosureSummary(for: store), "已关闭 · 端口 14318")
    }

    // MARK: - 3. Offscreen ImageRenderer Smoke Tests

    func testVigilDisclosureRowCollapsedAndExpandedRenderOffscreen() throws {
        for expanded in [false, true] {
            let row = VigilDisclosureRow(
                title: "进阶配置",
                summary: expanded ? "已展开" : "已收起",
                defaultExpanded: expanded
            ) {
                Text("展开内容详情")
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .padding(16)
            }
            .frame(width: 720, alignment: .topLeading)
            .background(VigilSettingsTheme.groupBackground)
            .environment(\.colorScheme, .dark)

            let renderer = ImageRenderer(content: row)
            renderer.scale = 2.0
            let cgImage = try XCTUnwrap(renderer.cgImage, "Failed to render VigilDisclosureRow(expanded: \(expanded))")
            XCTAssertEqual(cgImage.width, 720 * 2)
            XCTAssertGreaterThan(cgImage.height, 0)
        }
    }

    func testSettingsSearchOverlayViewRendersOffscreen() throws {
        let navigation = SettingsNavigationModel(initialTab: .islandScreen)
        let overlay = SettingsSearchOverlayView(navigation: navigation)
            .frame(width: 960, height: 640)
            .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: overlay)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(cgImage.width, 960 * 2)
        XCTAssertEqual(cgImage.height, 640 * 2)
    }

    func testApprovalAuditLedgerSectionViewRendersOffscreen() throws {
        let store = makeStore()
        let navigation = SettingsNavigationModel(initialTab: .savingsAndCleanup, initialWorkshopSubtab: .hygieneAudit)
        let ledger = ApprovalAuditLedgerSectionView(store: store, navigation: navigation)
            .padding(24)
            .frame(width: 760, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: ledger)
        renderer.scale = 2.0
        let cgImage = try XCTUnwrap(renderer.cgImage)
        XCTAssertEqual(cgImage.width, 760 * 2)
        XCTAssertGreaterThan(cgImage.height, 0)
    }

    func testFullSettingsViewRendersAllTabsOffscreen() throws {
        let store = makeStore()
        let monitor = AccessibilityTrustMonitor()
        let loginModel = LoginItemStatusModel()

        for tab in SettingsTab.allCases {
            let view = SettingsView(
                store: store,
                accessibilityMonitor: monitor,
                loginItemModel: loginModel,
                initialTab: tab
            )
            .frame(width: 1040, height: 720)
            .environment(\.colorScheme, .dark)
            .environment(\.vigilEmbedInScrollView, false)

            let renderer = ImageRenderer(content: view)
            renderer.scale = 2.0
            let cgImage = try XCTUnwrap(renderer.cgImage, "Failed to render SettingsView for tab \(tab)")
            XCTAssertEqual(cgImage.width, 1040 * 2)
            XCTAssertEqual(cgImage.height, 720 * 2)
        }
    }

    // MARK: - 4. V2 Architectural Regression Guards

    func testSettingsViewsAvoidLazyVStackAndFakeSchematicBanner() throws {
        let settingsDir = try settingsViewsDirectoryURL()
        let enumerator = FileManager.default.enumerator(
            at: settingsDir,
            includingPropertiesForKeys: [.isRegularFileKey],
            options: [.skipsHiddenFiles]
        )

        var swiftFiles: [URL] = []
        while let fileURL = enumerator?.nextObject() as? URL {
            if fileURL.pathExtension == "swift" {
                swiftFiles.append(fileURL)
            }
        }
        swiftFiles.sort { $0.path < $1.path }
        XCTAssertGreaterThanOrEqual(swiftFiles.count, 18)

        var lazyVStackViolations: [String] = []
        for fileURL in swiftFiles {
            let source = try String(contentsOf: fileURL, encoding: .utf8)
            let codeOnly = Self.stripComments(from: source)
            if codeOnly.contains("LazyVStack") {
                lazyVStackViolations.append(fileURL.lastPathComponent)
            }
        }
        XCTAssertTrue(
            lazyVStackViolations.isEmpty,
            "Views/Settings must not use LazyVStack in code: \(lazyVStackViolations.joined(separator: ", "))"
        )

        let settingsViewSource = try String(
            contentsOf: settingsDir.appendingPathComponent("SettingsView.swift"),
            encoding: .utf8
        )
        let settingsViewCode = Self.stripComments(from: settingsViewSource)
        XCTAssertFalse(
            settingsViewCode.contains("IslandScreenSchematicBanner("),
            "SettingsView.swift must not instantiate IslandScreenSchematicBanner("
        )

        let aboutStart = try XCTUnwrap(settingsViewSource.range(of: "private struct AboutSettingsTab: View {"))
        let aboutEnd = try XCTUnwrap(
            settingsViewSource.range(
                of: "private struct DiagnosticBundlePreviewSheet: View {",
                range: aboutStart.upperBound..<settingsViewSource.endIndex
            )
        )
        let aboutSection = String(settingsViewSource[aboutStart.lowerBound..<aboutEnd.lowerBound])
        XCTAssertTrue(
            aboutSection.contains("VigilAboutBrandHeroCard"),
            "AboutSettingsTab (Page 5) must preserve VigilAboutBrandHeroCard"
        )
        XCTAssertTrue(
            settingsViewCode.contains("VigilSidebarBrandHeader()"),
            "SettingsView sidebar must preserve VigilSidebarBrandHeader() brand logo"
        )
        XCTAssertTrue(
            settingsViewCode.contains("VigilSidebarBrandHeader()\n                .padding(.top, 8)"),
            "SettingsSidebarView must use .padding(.top, 8) below the transparent titlebar safe area (not stacked 38pt)"
        )
        XCTAssertTrue(
            settingsViewCode.contains(".padding(.top, embedInScrollView ? 2 : 10)"),
            "SettingsView contentPane must align its top padding optically with the sidebar brand header"
        )
        XCTAssertTrue(
            settingsViewCode.contains(".safeAreaInset(edge: .top, spacing: 0)"),
            "SettingsView ScrollView must pin a top safe-area mask to prevent scrolled content from bleeding into the titlebar"
        )

        let rulesSource = try String(
            contentsOf: settingsDir.appendingPathComponent("RulesAndAuditView.swift"),
            encoding: .utf8
        )
        XCTAssertTrue(
            rulesSource.contains("title: \"查看拦截记录\",\n                icon: nil,\n                trailingIcon: \"chevron.right\""),
            "Auto-guards status strip link must place chevron.right as trailingIcon for consistency"
        )
    }

    func testSettingsScrollPerformanceAndSidebarFooterLayoutGuards() throws {
        let settingsDir = try settingsViewsDirectoryURL()
        let rulesSource = try String(
            contentsOf: settingsDir.appendingPathComponent("RulesAndAuditView.swift"),
            encoding: .utf8
        )
        let rulesCode = Self.stripComments(from: rulesSource)
        let bodyStart = try XCTUnwrap(rulesCode.range(of: "var body: some View {"))
        let bodyEnd = try XCTUnwrap(
            rulesCode.range(of: "private var subtabPickerBar: some View {", range: bodyStart.upperBound..<rulesCode.endIndex)
        )
        let rulesBody = String(rulesCode[bodyStart.lowerBound..<bodyEnd.lowerBound])
        XCTAssertFalse(
            rulesBody.contains("GeometryReader"),
            "RulesAndAuditView.body must not unconditionally wrap scrolling content in GeometryReader"
        )
        XCTAssertFalse(
            rulesBody.contains("RulesContentWidthKey"),
            "RulesAndAuditView.body must not attach RulesContentWidthKey preference calculation to the root VStack"
        )
        XCTAssertFalse(
            rulesCode.contains("private var activeWorkspace: WorkspaceSummary?"),
            "RulesAndAuditView must not read activeWorkspace directly as a computed property inside body"
        )
        XCTAssertFalse(
            rulesCode.contains("private var knownProjects: [KnownProjectOption]"),
            "RulesAndAuditView must cache knownProjects in state instead of recomputing from store.workspaces/sessions in body"
        )
        XCTAssertTrue(
            rulesCode.contains("private func refreshKnownProjectsSnapshot()"),
            "RulesAndAuditView must refresh cached knownProjects via refreshKnownProjectsSnapshot()"
        )

        let settingsViewSource = try String(
            contentsOf: settingsDir.appendingPathComponent("SettingsView.swift"),
            encoding: .utf8
        )
        let settingsViewCode = Self.stripComments(from: settingsViewSource)
        XCTAssertTrue(
            settingsViewCode.contains("private struct SettingsSidebarView: View"),
            "SettingsView must isolate sidebar hover/connection state into SettingsSidebarView"
        )
        let sidebarStart = try XCTUnwrap(settingsViewCode.range(of: "private struct SettingsSidebarView: View {"))
        let sidebarEnd = try XCTUnwrap(
            settingsViewCode.range(
                of: "private struct AboutSettingsTab: View {",
                range: sidebarStart.upperBound..<settingsViewCode.endIndex
            )
        )
        let sidebarSection = String(settingsViewCode[sidebarStart.lowerBound..<sidebarEnd.lowerBound])
        XCTAssertTrue(
            sidebarSection.contains("Text(SettingsTab.about.title)"),
            "SettingsSidebarView must render SettingsTab.about.title"
        )
        XCTAssertTrue(
            sidebarSection.contains(".layoutPriority(1)"),
            "SettingsSidebarView must give SettingsTab.about.title .layoutPriority(1) so it does not truncate"
        )
        XCTAssertGreaterThanOrEqual(
            VigilSettingsTheme.contentMaxWidth,
            1000,
            "Settings contentMaxWidth must stay fluid on standard desktop window widths"
        )
    }

    func testClearCompletedWorkspacesProtectsStalledWaitingAndPendingInteractionWorkspaces() throws {
        let store = makeStore()
        let stalledJson = """
        {
          "id": "multica:TRA-2282",
          "projectName": "TRA-2282",
          "cwd": "/Users/dev/multica/workdir",
          "agentTypes": ["pi"],
          "primarySessionId": "sess-stalled",
          "isBusy": false,
          "activeWorkerCount": 0,
          "totalSessionCount": 1,
          "health": "alert",
          "lastActivityAt": 2000,
          "headline": "python3 已运行 67s",
          "waves": [
            {
              "id": "wave-stalled",
              "mode": "single",
              "title": "TRA-2282",
              "summary": "python3 长跑中",
              "agentTypes": ["pi"],
              "primarySessionId": "sess-stalled",
              "startedAt": 1000,
              "isRunning": false,
              "runningWorkerCount": 0,
              "totalWorkerCount": 1,
              "workers": [
                {
                  "sessionId": "sess-stalled",
                  "agentType": "pi",
                  "role": "single",
                  "roleTitle": "Pi",
                  "liveState": "stalled",
                  "isRunning": false,
                  "health": "alert",
                  "evidenceLevel": "none",
                  "startedAt": 1000,
                  "actionCount": 1,
                  "mutationCount": 0,
                  "verifyPassCount": 0,
                  "verifyFailCount": 0
                }
              ],
              "health": "alert"
            }
          ]
        }
        """
        let idleJson = """
        {
          "id": "/Users/dev/done-proj",
          "projectName": "done-proj",
          "cwd": "/Users/dev/done-proj",
          "agentTypes": ["pi"],
          "primarySessionId": "sess-done",
          "isBusy": false,
          "activeWorkerCount": 0,
          "totalSessionCount": 1,
          "health": "healthy",
          "lastActivityAt": 1500,
          "headline": "已完成",
          "waves": []
        }
        """
        let decoder = JSONDecoder()
        let stalledWorkspace = try decoder.decode(WorkspaceSummary.self, from: Data(stalledJson.utf8))
        let idleWorkspace = try decoder.decode(WorkspaceSummary.self, from: Data(idleJson.utf8))

        store.workspaces = [stalledWorkspace, idleWorkspace]
        XCTAssertTrue(stalledWorkspace.hasLeadingActiveStalledWave)
        XCTAssertFalse(store.isWorkspaceClearable(stalledWorkspace))
        XCTAssertTrue(store.isWorkspaceClearable(idleWorkspace))
        XCTAssertEqual(store.clearableCompletedWorkspaceCount, 1)
    }

    // MARK: - Comment Stripper

    private static func stripComments(from source: String) -> String {
        let chars = Array(source)
        var result: [Character] = []
        result.reserveCapacity(chars.count)

        var i = 0
        var inString = false
        var rawStringHashCount = 0
        var inLineComment = false
        var inBlockComment = false

        while i < chars.count {
            let ch = chars[i]
            let next: Character? = (i + 1 < chars.count) ? chars[i + 1] : nil

            if inLineComment {
                if ch == "\n" {
                    inLineComment = false
                    result.append(ch)
                }
                i += 1
                continue
            }
            if inBlockComment {
                if ch == "*", next == "/" {
                    inBlockComment = false
                    i += 2
                } else {
                    if ch == "\n" { result.append(ch) }
                    i += 1
                }
                continue
            }
            if inString {
                result.append(ch)
                if rawStringHashCount == 0 {
                    if ch == "\\", let escaped = next {
                        result.append(escaped)
                        i += 2
                        continue
                    }
                    if ch == "\"" {
                        inString = false
                    }
                    i += 1
                    continue
                } else {
                    if ch == "\"", i + rawStringHashCount < chars.count {
                        let hashesMatch = (1...rawStringHashCount).allSatisfy { chars[i + $0] == "#" }
                        if hashesMatch {
                            for offset in 1...rawStringHashCount {
                                result.append(chars[i + offset])
                            }
                            i += 1 + rawStringHashCount
                            inString = false
                            rawStringHashCount = 0
                            continue
                        }
                    }
                    i += 1
                    continue
                }
            }

            if ch == "/", next == "/" {
                inLineComment = true
                i += 2
                continue
            }
            if ch == "/", next == "*" {
                inBlockComment = true
                i += 2
                continue
            }
            if ch == "#" {
                var hashCount = 0
                while i + hashCount < chars.count, chars[i + hashCount] == "#" {
                    hashCount += 1
                }
                if i + hashCount < chars.count, chars[i + hashCount] == "\"" {
                    for offset in 0...hashCount {
                        result.append(chars[i + offset])
                    }
                    i += hashCount + 1
                    inString = true
                    rawStringHashCount = hashCount
                    continue
                }
            }
            if ch == "\"" {
                inString = true
                rawStringHashCount = 0
            }
            result.append(ch)
            i += 1
        }
        return String(result)
    }
}
