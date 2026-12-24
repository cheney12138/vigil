import AppKit
import Foundation
import SwiftUI
import XCTest

@testable import AgentPulseNotch

final class PolicyExcludeProjectsUITests: XCTestCase {

    // MARK: - Helpers

    private func makeIsolatedDefaults() -> UserDefaults {
        let suiteName = "PolicyExcludeProjectsUITests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return defaults
    }

    @MainActor
    private func renderWithNSHostingView<Content: View>(_ view: Content, width: CGFloat = 760) -> NSSize {
        let root = view
            .frame(width: width)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

        let hostingView = NSHostingView(rootView: root)
        hostingView.appearance = NSAppearance(named: .darkAqua)
        let fittingSize = hostingView.fittingSize
        let resolvedHeight = max(fittingSize.height, 1)
        hostingView.frame = NSRect(x: 0, y: 0, width: width, height: resolvedHeight)
        hostingView.layoutSubtreeIfNeeded()
        return hostingView.fittingSize
    }

    // MARK: - 1. Pure Helpers

    func testProjectDisplayNameMatchesKnownAndFallsBackToBasename() {
        let projects = [
            KnownProjectOption(cwd: "/Users/dev/work/agentBuild", name: "Vigil"),
            KnownProjectOption(cwd: "/Users/dev/work/glance/", name: "glance"),
            KnownProjectOption(cwd: "/Users/dev/work/blank-name", name: "   "),
        ]

        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.projectDisplayName(
                for: "/Users/dev/work/agentBuild",
                knownProjects: projects
            ),
            "Vigil"
        )
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.projectDisplayName(
                for: "/Users/dev/work/agentBuild/",
                knownProjects: projects
            ),
            "Vigil"
        )
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.projectDisplayName(
                for: "/Users/dev/work/glance",
                knownProjects: projects
            ),
            "glance"
        )
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.projectDisplayName(
                for: "/Users/dev/work/blank-name",
                knownProjects: projects
            ),
            "blank-name"
        )
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.projectDisplayName(
                for: "/Users/dev/other/side-project/",
                knownProjects: projects
            ),
            "side-project"
        )
    }

    func testSummaryLabelHandlesEmptySingleAndMultipleProjects() {
        let projects = [
            KnownProjectOption(cwd: "/Users/dev/work/agentBuild", name: "agentBuild"),
            KnownProjectOption(cwd: "/Users/dev/work/glance", name: "glance"),
        ]

        // 0 items
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.summaryLabel(for: [], knownProjects: projects, compact: false),
            "不排除项目"
        )
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.summaryLabel(for: [], knownProjects: projects, compact: true),
            "全局生效"
        )
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.summaryLabel(for: ["   ", ""], knownProjects: projects, compact: false),
            "不排除项目"
        )

        // 1 item (with duplicate trailing-slash variant deduped)
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.summaryLabel(
                for: ["/Users/dev/work/agentBuild", "/Users/dev/work/agentBuild/"],
                knownProjects: projects,
                compact: false
            ),
            "排除 agentBuild"
        )
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.summaryLabel(
                for: ["/Users/dev/work/agentBuild"],
                knownProjects: projects,
                compact: true
            ),
            "全局 · 排除 agentBuild"
        )

        // Unknown single path falls back to basename
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.summaryLabel(
                for: ["/Users/dev/custom/my-app/"],
                knownProjects: projects,
                compact: false
            ),
            "排除 my-app"
        )

        // 2+ items
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.summaryLabel(
                for: ["/Users/dev/work/agentBuild", "/Users/dev/work/glance"],
                knownProjects: projects,
                compact: false
            ),
            "排除 2 个项目（agentBuild 等）"
        )
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.summaryLabel(
                for: ["/Users/dev/work/agentBuild", "/Users/dev/work/glance"],
                knownProjects: projects,
                compact: true
            ),
            "全局 · 排除 2 个项目"
        )

        // 3 items including unknown path
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.summaryLabel(
                for: [
                    "/Users/dev/work/glance",
                    "/Users/dev/work/agentBuild",
                    "/Users/dev/custom/sandbox",
                ],
                knownProjects: projects,
                compact: false
            ),
            "排除 3 个项目（glance 等）"
        )
        XCTAssertEqual(
            VigilRuleExcludeProjectsPicker.summaryLabel(
                for: [
                    "/Users/dev/work/glance",
                    "/Users/dev/work/agentBuild",
                    "/Users/dev/custom/sandbox",
                ],
                knownProjects: projects,
                compact: true
            ),
            "全局 · 排除 3 个项目"
        )
    }

    func testAddingTogglingAndMergedOptionsNormalizeAndDeduplicate() {
        let projects = [
            KnownProjectOption(cwd: "/Users/dev/work/agentBuild/", name: "agentBuild"),
            KnownProjectOption(cwd: "/Users/dev/work/glance", name: "glance"),
        ]

        let added = VigilRuleExcludeProjectsPicker.adding(
            "/Users/dev/work/agentBuild/",
            to: ["/Users/dev/work/agentBuild"]
        )
        XCTAssertEqual(added, ["/Users/dev/work/agentBuild"])

        let toggledOn = VigilRuleExcludeProjectsPicker.toggling(
            "/Users/dev/work/glance/",
            in: added
        )
        XCTAssertEqual(toggledOn, ["/Users/dev/work/agentBuild", "/Users/dev/work/glance"])

        let toggledOff = VigilRuleExcludeProjectsPicker.toggling(
            "/Users/dev/work/agentBuild/",
            in: toggledOn
        )
        XCTAssertEqual(toggledOff, ["/Users/dev/work/glance"])

        let merged = VigilRuleExcludeProjectsPicker.mergedOptions(
            knownProjects: projects,
            excludedPaths: ["/Users/dev/work/agentBuild", "/Users/dev/custom/solo-tool/"]
        )
        XCTAssertEqual(merged.map(\.cwd), [
            "/Users/dev/work/agentBuild",
            "/Users/dev/work/glance",
            "/Users/dev/custom/solo-tool",
        ])
        XCTAssertEqual(merged.map(\.name), ["agentBuild", "glance", "solo-tool"])
    }

    // MARK: - 2. Dark Mode NSHostingView Offscreen Rendering

    @MainActor
    func testExcludeProjectsPickerRendersInDarkModeForAllVariants() {
        let projects = [
            KnownProjectOption(cwd: "/Users/dev/agentBuild", name: "agentBuild"),
            KnownProjectOption(cwd: "/Users/dev/glance", name: "glance"),
        ]

        let emptyNormal = renderWithNSHostingView(
            VigilRuleExcludeProjectsPicker(
                knownProjects: projects,
                excludedPaths: [],
                compact: false,
                onChange: { _ in },
                onPickCustomFolder: {}
            )
            .padding(16),
            width: 360
        )
        XCTAssertGreaterThan(emptyNormal.height, 0)

        let populatedNormal = renderWithNSHostingView(
            VigilRuleExcludeProjectsPicker(
                knownProjects: projects,
                excludedPaths: ["/Users/dev/agentBuild", "/Users/dev/glance"],
                compact: false,
                onChange: { _ in },
                onPickCustomFolder: {}
            )
            .padding(16),
            width: 360
        )
        XCTAssertGreaterThan(populatedNormal.height, 0)

        let emptyCompact = renderWithNSHostingView(
            VigilRuleExcludeProjectsPicker(
                knownProjects: projects,
                excludedPaths: [],
                compact: true,
                onChange: { _ in },
                onPickCustomFolder: {}
            )
            .padding(16),
            width: 360
        )
        XCTAssertGreaterThan(emptyCompact.height, 0)

        let populatedCompact = renderWithNSHostingView(
            VigilRuleExcludeProjectsPicker(
                knownProjects: projects,
                excludedPaths: ["/Users/dev/agentBuild"],
                compact: true,
                onChange: { _ in },
                onPickCustomFolder: {}
            )
            .padding(16),
            width: 360
        )
        XCTAssertGreaterThan(populatedCompact.height, 0)
    }

    @MainActor
    func testRuleSectionsRenderGlobalRulesWithExcludeProjectsInDarkMode() {
        let store = PulseStore(
            socketPath: "/tmp/agent-pulse-exclude-ui-\(UUID().uuidString).sock",
            userDefaults: makeIsolatedDefaults()
        )
        store.handle(.approvalAuditUpdate(
            audit: ApprovalAuditSnapshot(
                records: [],
                activeRules: [],
                persistedRules: [
                    PersistedCommandGuardSummary(
                        id: "vigil-preset-confirm-git-push",
                        scope: .global,
                        filePath: "/Users/dev/.agentpulse/rules.json",
                        pattern: #"\bgit\s+push\b"#,
                        action: "confirm",
                        reason: "推送代码到远程仓库前需人工确认",
                        enabled: true,
                        hitCount: 2,
                        excludeProjects: ["/Users/dev/agentBuild"]
                    ),
                ],
                persistedCodeRules: [
                    PersistedCodeRuleSummary(
                        id: "cr-global-1",
                        scope: .global,
                        filePath: "/Users/dev/.agentpulse/rules.json",
                        files: ["src/domain/**/*.ts"],
                        exclude: ["**/*.test.ts"],
                        forbidPattern: #"node:fs"#,
                        protectPath: false,
                        ignoreCommentLines: true,
                        severity: "red",
                        reason: "领域层禁止直接引入 node:fs",
                        enabled: true,
                        hitCount: 1,
                        excludeProjects: ["/Users/dev/agentBuild"]
                    ),
                ],
                persistedDeliveryContracts: [
                    PersistedDeliveryContractSummary(
                        id: "dc-global-1",
                        scope: .global,
                        filePath: "/Users/dev/.agentpulse/rules.json",
                        whenModified: ["src/**/*.ts"],
                        exclude: ["**/*.md"],
                        requireVerify: [#"npm\s+run\s+typecheck"#],
                        label: "TypeScript 类型检查",
                        verifyHint: "npm run typecheck",
                        enabled: true,
                        hitCount: 3,
                        excludeProjects: ["/Users/dev/agentBuild"]
                    ),
                ],
                globalPolicyPath: "/Users/dev/.agentpulse/rules.json",
                ts: 1_759_260_500_000
            ),
            lastRuleNotice: nil,
            ts: 1_759_260_500_000
        ))

        let nav = SettingsNavigationModel(initialTab: .rulesAndAudit)
        let monitor = AccessibilityTrustMonitor()
        let projects = [
            KnownProjectOption(cwd: "/Users/dev/agentBuild", name: "agentBuild"),
            KnownProjectOption(cwd: "/Users/dev/glance", name: "glance"),
        ]

        let rulesViewSize = renderWithNSHostingView(
            RulesAndAuditView(
                store: store,
                navigation: nav,
                accessibilityMonitor: monitor,
                initialSubtab: .customRules
            )
            .padding(24)
        )
        XCTAssertGreaterThan(rulesViewSize.height, 0)

        let codeSectionSize = renderWithNSHostingView(
            CodeRulesManagementSection(
                store: store,
                knownProjects: projects,
                defaultProjectCwd: "/Users/dev/agentBuild",
                pendingDraft: .constant(nil),
                pendingInspectRuleId: .constant(nil),
                onPickProjectFolder: { _, _ in }
            )
            .padding(24)
        )
        XCTAssertGreaterThan(codeSectionSize.height, 0)

        let contractSectionSize = renderWithNSHostingView(
            DeliveryContractsManagementSection(
                store: store,
                knownProjects: projects,
                defaultProjectCwd: "/Users/dev/agentBuild",
                pendingDraft: .constant(nil),
                pendingInspectRuleId: .constant(nil),
                onPickProjectFolder: { _, _ in }
            )
            .padding(24)
        )
        XCTAssertGreaterThan(contractSectionSize.height, 0)
    }
}
