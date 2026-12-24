import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class Wave3SettingsIAClosureTests: XCTestCase {
    private var createdSuiteNames: [String] = []

    override func tearDown() {
        for name in createdSuiteNames {
            UserDefaults(suiteName: name)?.removePersistentDomain(forName: name)
        }
        createdSuiteNames.removeAll()
        _ = SettingsNavigationModel.consumePendingScrollTarget()
        super.tearDown()
    }

    private func makeIsolatedStore() -> PulseStore {
        let suiteName = "Wave3SettingsIAClosureTests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(
            socketPath: "/tmp/nonexistent-wave3-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    private func makeSampleManagedArtifactsSnapshot(legacyCount: Int = 1) -> ManagedArtifactsSnapshot {
        let activeItem = ManagedArtifactItem(
            id: "handbook-rule:wave3-note",
            category: .handbookRule,
            scope: .global,
            title: "提交前运行类型检查",
            description: "示例规范条文",
            origin: "按需手册",
            targetPath: "/Users/dev/.vigil/handbook/global/typecheck.md",
            displayPath: "~/.vigil/handbook/global/typecheck.md",
            status: .active,
            removable: true,
            preview: "- npm run typecheck"
        )
        var items = [activeItem]
        if legacyCount > 0 {
            items.append(
                ManagedArtifactItem(
                    id: "legacy:wave3-old-rule",
                    category: .legacyRule,
                    scope: .global,
                    title: "旧版 AGENTS.md 片段",
                    description: "旧版本写入位置",
                    origin: "旧位置",
                    targetPath: "/Users/dev/.claude/CLAUDE.md",
                    displayPath: "~/.claude/CLAUDE.md",
                    status: .legacy,
                    removable: true,
                    preview: "<!-- vigil legacy -->"
                )
            )
        }
        return ManagedArtifactsSnapshot(
            scannedAt: 1_760_000_000_000,
            vigilRoot: "~/.vigil",
            handbookDir: "~/.vigil/handbook",
            items: items,
            summary: ManagedArtifactsSummary(
                activeCount: 1,
                legacyCount: legacyCount,
                hookCount: 0,
                fenceCount: 0,
                handbookRuleCount: 1,
                policyGuardCount: 0,
                totalEstimatedTokens: 32
            )
        )
    }

    @discardableResult
    private func layoutOffscreen<V: View>(_ view: V, width: CGFloat = 920, height: CGFloat = 680) -> NSHostingView<V> {
        let host = NSHostingView(rootView: view)
        host.frame = NSRect(x: 0, y: 0, width: width, height: height)
        host.layoutSubtreeIfNeeded()
        return host
    }

    func testIslandScreenSubtabEnumAndNavigationModelSelection() {
        XCTAssertEqual(IslandScreenSubtab.allCases, [.notchAndSound, .remoteNotify])
        XCTAssertEqual(IslandScreenSubtab.notchAndSound.title, "灵动岛与提示音")
        XCTAssertEqual(IslandScreenSubtab.remoteNotify.title, "离桌远程通知")

        let nav = SettingsNavigationModel()
        XCTAssertEqual(nav.selectedTab, .islandScreen)
        XCTAssertEqual(nav.islandScreenSubtab, .notchAndSound)
        XCTAssertEqual(nav.currentRoute.displayLabel, "灵动岛与提醒 · 灵动岛与提示音")

        nav.selectIslandScreenSubtab(.remoteNotify)
        XCTAssertEqual(nav.islandScreenSubtab, .remoteNotify)
        XCTAssertEqual(nav.currentRoute.islandScreenSubtab, .remoteNotify)
        XCTAssertEqual(nav.currentRoute.displayLabel, "灵动岛与提醒 · 离桌远程通知")

        // Backwards-compatible SettingsRoute initializer without islandScreenSubtab
        let compatRoute = SettingsRoute(
            tab: .islandScreen,
            dataSourcesSubtab: .agents,
            workshopSubtab: .costAndHygiene,
            rulesSubtab: .autoGuards
        )
        XCTAssertEqual(compatRoute.islandScreenSubtab, .notchAndSound)
    }

    func testManagedArtifactsDisplayModesRenderOffscreen() {
        let store = makeIsolatedStore()
        store.applyManagedArtifactsUpdate(makeSampleManagedArtifactsSnapshot(legacyCount: 1))

        for mode in [ManagedArtifactsDisplayMode.full, .inventoryAndMigration, .uninstallOnly] {
            let view = ManagedArtifactsView(
                store: store,
                showPageHeader: false,
                displayMode: mode,
                onOpenInventory: mode == .uninstallOnly ? {} : nil
            )
            .padding(20)
            .frame(width: 760, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

            let renderer = ImageRenderer(content: view)
            renderer.scale = 1.0
            XCTAssertNotNil(renderer.cgImage, "Failed to render ManagedArtifactsView in mode \(mode)")
        }
    }

    func testColdStartPendingScrollTargetWorksAcrossTabs() {
        let tabs: [SettingsTab] = [.islandScreen, .rulesAndAudit, .savingsAndCleanup, .toolsAndRuntime, .about]
        for tab in tabs {
            let target = "vigil-target-\(tab.rawValue)"
            SettingsNavigationModel.requestPendingScrollTarget(target)
            let store = makeIsolatedStore()
            let nav = SettingsNavigationModel(initialTab: tab)
            let view = SettingsView(
                store: store,
                accessibilityMonitor: AccessibilityTrustMonitor(),
                loginItemModel: LoginItemStatusModel(),
                navigation: nav
            )
            .frame(width: 920, height: 680)
            .environment(\.colorScheme, .dark)

            // Hosting triggers .onAppear in live windows; verify model queue contract directly too.
            let host = layoutOffscreen(view)
            XCTAssertEqual(host.frame.width, 920)
            let window = NSWindow(
                contentRect: NSRect(x: -10_000, y: -10_000, width: 920, height: 680),
                styleMask: [.titled],
                backing: .buffered,
                defer: false
            )
            window.contentView = host
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            window.orderOut(nil)

            XCTAssertEqual(
                nav.scrollTargetId,
                target,
                "Pending scroll target should be consumed on cold start for tab \(tab.rawValue)"
            )
            XCTAssertNil(SettingsNavigationModel.consumePendingScrollTarget())
        }
    }

    func testSettingsViewWithActiveToastRendersOffscreenAcrossTabs() {
        let store = makeIsolatedStore()
        store.applyManagedArtifactsUpdate(makeSampleManagedArtifactsSnapshot(legacyCount: 1))
        store.showToast("配置已保存")
        XCTAssertEqual(store.toastMessage, "配置已保存")

        let scenarios: [(SettingsTab, IslandScreenSubtab, HarnessWorkshopSubtab)] = [
            (.islandScreen, .notchAndSound, .costAndHygiene),
            (.islandScreen, .remoteNotify, .costAndHygiene),
            (.savingsAndCleanup, .notchAndSound, .rulesAndCleanup),
            (.about, .notchAndSound, .costAndHygiene),
        ]

        for (tab, islandSubtab, workshopSubtab) in scenarios {
            let nav = SettingsNavigationModel(
                initialTab: tab,
                initialIslandScreenSubtab: islandSubtab,
                initialWorkshopSubtab: workshopSubtab
            )
            let view = SettingsView(
                store: store,
                accessibilityMonitor: AccessibilityTrustMonitor(),
                loginItemModel: LoginItemStatusModel(),
                navigation: nav
            )
            .frame(width: 940, height: 700)
            .environment(\.colorScheme, .dark)

            let host = layoutOffscreen(view, width: 940, height: 700)
            XCTAssertGreaterThan(host.fittingSize.height, 0)
        }
    }

    func testDistilledObservabilityViewLocalCleanupEmbedsManagedInventoryOffscreen() {
        let store = makeIsolatedStore()
        store.applyManagedArtifactsUpdate(makeSampleManagedArtifactsSnapshot(legacyCount: 1))
        let nav = SettingsNavigationModel(
            initialTab: .savingsAndCleanup,
            initialWorkshopSubtab: .rulesAndCleanup
        )
        nav.requestScroll(to: "vigil-managed-artifacts-inventory")

        let view = DistilledObservabilityView(
            store: store,
            navigation: nav,
            initialTopFilter: .unused
        )
        .padding(20)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 1.0
        XCTAssertNotNil(renderer.cgImage)
    }

    func testWave3BSourceContractsPresent() throws {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let settingsDir = packageRoot.appendingPathComponent("Sources/AgentPulseNotch/Views/Settings")

        let settingsSource = try String(contentsOf: settingsDir.appendingPathComponent("SettingsView.swift"), encoding: .utf8)
        XCTAssertTrue(settingsSource.contains("SettingsToastOverlayView"))
        XCTAssertTrue(settingsSource.contains("applyPendingScrollTargetIfNeeded()"))
        XCTAssertTrue(settingsSource.contains("displayMode: .uninstallOnly"))
        XCTAssertTrue(settingsSource.contains("复制本机通信地址"))
        XCTAssertTrue(settingsSource.contains("本机通信地址已复制"))
        XCTAssertTrue(settingsSource.contains("confirmingUninstallHookToolId"))
        XCTAssertTrue(settingsSource.contains("确认移除？"))
        XCTAssertFalse(settingsSource.contains("钉钉 Stream"))
        XCTAssertFalse(settingsSource.contains("复制 Socket 路径"))
        XCTAssertFalse(settingsSource.contains("Socket 路径已复制"))

        let distilledSource = try String(contentsOf: settingsDir.appendingPathComponent("DistilledObservabilityView.swift"), encoding: .utf8)
        XCTAssertTrue(distilledSource.contains(".id(\"vigil-managed-artifacts-inventory\")"))
        XCTAssertTrue(distilledSource.contains("displayMode: .inventoryAndMigration"))
    }
}
