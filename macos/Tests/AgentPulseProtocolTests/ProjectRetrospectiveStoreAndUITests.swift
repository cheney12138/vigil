import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class ProjectRetrospectiveStoreAndUITests: XCTestCase {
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

        func append(_ message: IpcClientMessage) {
            lock.lock()
            messages.append(message)
            lock.unlock()
        }

        func snapshot() -> [IpcClientMessage] {
            lock.lock()
            defer { lock.unlock() }
            return messages
        }
    }

    private func makeConnectedStore() -> (store: PulseStore, recorder: SentMessageRecorder) {
        let suiteName = "ProjectRetrospectiveStoreAndUITests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)

        let client = PulseSocketClient(socketPath: "/tmp/nonexistent-retro-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        store.setConnectedRunningForTesting(true)
        return (store, recorder)
    }

    private func makeSampleProject(
        key: String = "proj-vigil",
        name: String = "agentBuild",
        cwd: String? = nil,
        pendingCount: Int = 2,
        adoptedCount: Int = 1,
        lastRetrospectiveAt: Double? = 1_765_490_000_000
    ) -> RetrospectiveProjectSummary {
        RetrospectiveProjectSummary(
            projectKey: key,
            projectName: name,
            projectCwd: cwd ?? "/Users/qianyuchen/work/\(name)",
            sessionCount: 18,
            turnCount: 142,
            debugEpisodeCount: 7,
            correctionCount: 5,
            hotspotFiles: [
                "macos/Sources/AgentPulseNotch/State/PulseStore.swift",
                "src/daemon/retrospective.ts",
                "Package.swift",
            ],
            lastActiveAt: 1_765_500_000_000,
            lastRetrospectiveAt: lastRetrospectiveAt,
            pendingItemCount: pendingCount,
            adoptedItemCount: adoptedCount,
            hasNewActivitySinceLastRun: true,
            isGitRepo: true
        )
    }

    private func makeSampleDeliverables(
        item1Status: RetrospectiveItemStatus = .pending,
        item2Status: RetrospectiveItemStatus = .adopted,
        item3Status: RetrospectiveItemStatus = .dismissed,
        item4Status: RetrospectiveItemStatus = .pending
    ) -> [RetrospectiveDeliverableItem] {
        [
            RetrospectiveDeliverableItem(
                itemId: "item-adopted",
                category: .engineeringRedline,
                exportKind: "l1_rule",
                title: "修改协议后同步更新全部测试解构",
                problemStatement: "新增字段后多处测试编译失败",
                rootCause: "未全局检索枚举解构调用点",
                solutionBody: "修改枚举定义前先检索全部 case 模式匹配并同步更新",
                antiPattern: "仅靠局部文件编译通过即提交",
                affectedFiles: ["macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift"],
                impactSummary: "消除协议变更引起的全量编译中断",
                confidence: 0.94,
                evidenceRefs: [
                    RetrospectiveEvidenceRef(
                        episodeId: "ep-1",
                        date: "2026-12-10",
                        summary: "修改快照枚举后 6 个测试文件因元组数量不匹配失败"
                    )
                ],
                status: item2Status,
                adoptedAssetId: item2Status == .adopted ? "asset-redline-1" : nil
            ),
            RetrospectiveDeliverableItem(
                itemId: "item-dismissed",
                category: .troubleshootingPlaybook,
                exportKind: "l1_rule",
                title: "清理派生构建缓存解决模块冲突",
                problemStatement: "切换分支后编译器报模块缓存陈旧",
                rootCause: "旧缓存路径未随分支重置",
                solutionBody: "指定独立构建目录后再执行测试",
                affectedFiles: ["macos/Package.swift"],
                impactSummary: "避免无效排错 15 分钟",
                confidence: 0.85,
                evidenceRefs: [
                    RetrospectiveEvidenceRef(
                        episodeId: "ep-2",
                        date: "2026-12-09",
                        summary: "重建独立缓存目录后测试立即通过"
                    )
                ],
                status: item3Status
            ),
            RetrospectiveDeliverableItem(
                itemId: "item-skill",
                category: .executableSkill,
                exportKind: "l2_skill",
                title: "macOS Swift 测试与类型检查一键验证",
                problemStatement: "每次改完前端与原生层都需手动拼装长命令",
                rootCause: "缺少固化的跨端验证步骤",
                solutionBody: "固化为一键可执行技能，每次交付前按序执行",
                affectedFiles: ["macos/Tests/AgentPulseProtocolTests/ProjectRetrospectiveProtocolTests.swift"],
                impactSummary: "减少遗漏检查项",
                confidence: 0.91,
                evidenceRefs: [
                    RetrospectiveEvidenceRef(
                        episodeId: "ep-3",
                        date: "2026-12-11",
                        summary: "连续 4 次会话重复执行相同构建验证命令"
                    )
                ],
                skillSteps: [
                    "npm run typecheck",
                    "swift test --package-path macos --disable-sandbox",
                ],
                skillTriggerHint: "准备交付 Swift 或协议变更前",
                status: item1Status
            ),
            RetrospectiveDeliverableItem(
                itemId: "item-guard",
                category: .hardGuard,
                exportKind: "l3_hook",
                title: "拦截未确认的强制推送命令",
                problemStatement: "远端历史曾因误敲参数被覆盖",
                rootCause: "缺少命令执行前的最后一道防线",
                solutionBody: "命中强制推送参数时直接拦截",
                affectedFiles: [".git/config"],
                impactSummary: "零成本阻断高危误操作",
                confidence: 0.98,
                evidenceRefs: [
                    RetrospectiveEvidenceRef(
                        episodeId: "ep-4",
                        date: "2026-12-12",
                        summary: "用户明确打回强制推送命令"
                    )
                ],
                guardKind: "commandGuard",
                guardAction: "deny",
                guardPattern: #"git\s+push\s+.*--force"#,
                blockedExample: "git push origin main --force",
                allowedExample: "git push origin feature/retro",
                status: item4Status
            ),
        ]
    }

    private func makeSampleReport(
        projectKey: String = "proj-vigil",
        projectName: String = "agentBuild",
        items: [RetrospectiveDeliverableItem]? = nil
    ) -> ProjectRetrospectiveReport {
        ProjectRetrospectiveReport(
            reportId: "rep-1",
            projectKey: projectKey,
            projectName: projectName,
            projectCwd: "/Users/qianyuchen/work/\(projectName)",
            generatedAt: 1_765_500_120_000,
            modelId: "claude-sonnet-4-5",
            dossierStats: RetrospectiveDossierStats(
                sessionCount: 18,
                turnCount: 142,
                debugEpisodeCount: 7,
                correctionEpisodeCount: 5,
                hotspotFileCount: 3
            ),
            executiveSummary: "近期主要返工集中在协议变更同步与跨端构建缓存，建议固化构建验证步骤并启用硬拦截。",
            recurringThemes: ["协议变更漏改测试", "缓存路径污染", "构建验证步骤重复"],
            items: items ?? makeSampleDeliverables(),
            violatedExistingRules: [
                ViolatedExistingRuleNote(
                    ruleExcerpt: "严禁擅自执行 git push",
                    sourceFile: "AGENTS.md",
                    violationSummary: "有 1 次会话尝试自动执行推送命令被拦下",
                    suggestion: "建议升级为硬拦截规则"
                )
            ],
            filteredHallucinationCount: 2,
            usage: RetrospectiveUsageSummary(promptTokens: 3200, completionTokens: 1100, totalTokens: 4300)
        )
    }

    // MARK: - 1. Snapshot & RetrospectiveSnapshot Store Updates

    func testSnapshotAndRetrospectiveSnapshotUpdateStoreStateAndSelection() {
        let (store, _) = makeConnectedStore()
        let projectA = makeSampleProject(key: "proj-a", name: "Alpha")
        let projectB = makeSampleProject(key: "proj-b", name: "Beta")
        let reportB = makeSampleReport(projectKey: "proj-b", projectName: "Beta")

        let initialSnapshot = ProjectRetrospectiveSnapshot(
            projects: [projectA, projectB],
            reportsByProjectKey: ["proj-b": reportB],
            runningProjectKey: nil,
            lastError: nil,
            updatedAt: 1_765_500_000_000
        )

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
                distilledObservability: nil,
                projectRetrospective: initialSnapshot,
                ts: 1_765_500_000_000
            )
        )

        XCTAssertEqual(store.projectRetrospective, initialSnapshot)
        XCTAssertEqual(store.selectedRetrospectiveProject?.projectKey, "proj-a")
        XCTAssertNil(store.selectedRetrospectiveReport)

        store.selectRetrospectiveProject("proj-b")
        XCTAssertEqual(store.selectedRetrospectiveProject?.projectKey, "proj-b")
        XCTAssertEqual(store.selectedRetrospectiveReport?.reportId, "rep-1")

        let reportA = makeSampleReport(projectKey: "proj-a", projectName: "Alpha")
        let updatedSnapshot = ProjectRetrospectiveSnapshot(
            projects: [projectA, projectB],
            reportsByProjectKey: ["proj-a": reportA, "proj-b": reportB],
            runningProjectKey: nil,
            lastError: nil,
            updatedAt: 1_765_500_200_000
        )

        store.handle(
            .retrospectiveSnapshot(
                snapshot: updatedSnapshot,
                lastActionMessage: "复盘报告已更新",
                lastActionOk: true,
                lastAdoptedAssetId: nil,
                ts: 1_765_500_200_000
            )
        )

        XCTAssertEqual(store.selectedRetrospectiveProject?.projectKey, "proj-b", "已选项目仍存在时应保持选中")
        XCTAssertEqual(store.retrospectiveNotice?.message, "复盘报告已更新")
        XCTAssertEqual(store.retrospectiveNotice?.isError, false)
        XCTAssertEqual(store.retrospectiveNotice?.showJumpToActiveRules, false)

        store.selectRetrospectiveProject("proj-a")
        XCTAssertEqual(store.selectedRetrospectiveReport?.projectName, "Alpha")
    }

    // MARK: - 2. Adopted Asset Highlighting & Notice

    func testRetrospectiveSnapshotWithAdoptedAssetIdHighlightsActiveRulesAndShowsJumpNotice() {
        let (store, _) = makeConnectedStore()
        let project = makeSampleProject(key: "proj-vigil", name: "agentBuild")
        let report = makeSampleReport(
            projectKey: "proj-vigil",
            projectName: "agentBuild",
            items: makeSampleDeliverables(item1Status: .adopted)
        )
        let snapshot = ProjectRetrospectiveSnapshot(
            projects: [project],
            reportsByProjectKey: ["proj-vigil": report],
            runningProjectKey: nil,
            lastError: nil,
            updatedAt: 1_765_500_300_000
        )

        store.handle(
            .retrospectiveSnapshot(
                snapshot: snapshot,
                lastActionMessage: "已启用「macOS Swift 测试与类型检查一键验证」",
                lastActionOk: true,
                lastAdoptedAssetId: "skill-retro-123",
                ts: 1_765_500_300_000
            )
        )

        XCTAssertEqual(store.unreadNewlyEnabledAssetCount, 1)
        XCTAssertTrue(store.highlightedNewlyEnabledAssetIds.contains("skill-retro-123"))
        XCTAssertTrue(store.isNewlyEnabledDistilledAssetHighlighted("skill-retro-123"))
        XCTAssertEqual(store.retrospectiveNotice?.message, "已启用「macOS Swift 测试与类型检查一键验证」")
        XCTAssertEqual(store.retrospectiveNotice?.isError, false)
        XCTAssertEqual(store.retrospectiveNotice?.showJumpToActiveRules, true)

        // 失败分支不得点亮新启用资产也不得显示跳转按钮
        store.handle(
            .retrospectiveSnapshot(
                snapshot: snapshot,
                lastActionMessage: "写入规则文件失败",
                lastActionOk: false,
                lastAdoptedAssetId: "skill-should-not-highlight",
                ts: 1_765_500_400_000
            )
        )
        XCTAssertFalse(store.highlightedNewlyEnabledAssetIds.contains("skill-should-not-highlight"))
        XCTAssertEqual(store.retrospectiveNotice?.isError, true)
        XCTAssertEqual(store.retrospectiveNotice?.showJumpToActiveRules, false)
    }

    // MARK: - 3. Client Actions & In-Flight Management

    func testRetrospectiveClientActionsAndInFlightLifecycle() {
        let (store, recorder) = makeConnectedStore()

        // 1) refreshProjectRetrospective
        store.refreshProjectRetrospective()
        XCTAssertTrue(store.isRefreshingRetrospectiveProjects)
        guard case .retrospectiveList? = recorder.snapshot().last else {
            return XCTFail("Expected .retrospectiveList")
        }

        // Ack error clears refreshing and shows notice
        store.handle(.ack(requestType: "retrospective_list", ok: false, detail: "扫描仓库失败", ts: 100))
        XCTAssertFalse(store.isRefreshingRetrospectiveProjects)
        XCTAssertEqual(store.retrospectiveNotice?.message, "扫描仓库失败")
        XCTAssertEqual(store.retrospectiveNotice?.isError, true)

        // 2) runProjectRetrospective updates selection, clears old notice, sends command
        store.runProjectRetrospective(projectKey: "proj-vigil", force: true)
        XCTAssertEqual(store.selectedRetrospectiveProjectKey, "proj-vigil")
        XCTAssertNil(store.retrospectiveNotice)
        guard case let .retrospectiveRun(sentProjectKey, sentForce)? = recorder.snapshot().last else {
            return XCTFail("Expected .retrospectiveRun")
        }
        XCTAssertEqual(sentProjectKey, "proj-vigil")
        XCTAssertEqual(sentForce, true)

        // 3) decideRetrospectiveItem inserts in-flight id and prevents duplicate sends
        store.decideRetrospectiveItem(projectKey: "proj-vigil", itemId: "item-skill", action: .adopt)
        XCTAssertTrue(store.inFlightRetrospectiveItemIds.contains("item-skill"))
        let countAfterFirstDecide = recorder.snapshot().count
        store.decideRetrospectiveItem(projectKey: "proj-vigil", itemId: "item-skill", action: .adopt)
        XCTAssertEqual(recorder.snapshot().count, countAfterFirstDecide, "进行中条目应去重")

        guard case let .retrospectiveDecideItem(dProject, dItem, dAction)? = recorder.snapshot().last else {
            return XCTFail("Expected .retrospectiveDecideItem")
        }
        XCTAssertEqual(dProject, "proj-vigil")
        XCTAssertEqual(dItem, "item-skill")
        XCTAssertEqual(dAction, .adopt)

        // Also put a second item in flight to verify selective clearing
        store.decideRetrospectiveItem(projectKey: "proj-vigil", itemId: "item-guard", action: .dismiss)
        XCTAssertEqual(store.inFlightRetrospectiveItemIds, Set(["item-skill", "item-guard"]))

        let snapshotWithSkillAdopted = ProjectRetrospectiveSnapshot(
            projects: [makeSampleProject()],
            reportsByProjectKey: [
                "proj-vigil": makeSampleReport(
                    items: makeSampleDeliverables(item1Status: .adopted, item4Status: .pending)
                )
            ],
            updatedAt: 200
        )
        store.handle(
            .retrospectiveSnapshot(
                snapshot: snapshotWithSkillAdopted,
                lastActionMessage: "已启用",
                lastActionOk: true,
                lastAdoptedAssetId: "asset-skill-1",
                ts: 200
            )
        )

        XCTAssertFalse(store.inFlightRetrospectiveItemIds.contains("item-skill"), "已完成决策条目应被移除")
        XCTAssertTrue(store.inFlightRetrospectiveItemIds.contains("item-guard"), "仍处于 pending 的条目保留在途状态")

        // Error ack clears remaining in-flight items
        store.handle(.ack(requestType: "retrospective_decide_item", ok: false, detail: "忽略失败", ts: 210))
        XCTAssertTrue(store.inFlightRetrospectiveItemIds.isEmpty)
        XCTAssertEqual(store.retrospectiveNotice?.message, "忽略失败")
        XCTAssertEqual(store.retrospectiveNotice?.isError, true)
    }

    // MARK: - 4. Helper Sorting, Filtering & Plain Chinese Copy

    func testProjectRetrospectiveViewHelperSortingFilteringAndLabels() {
        let forbiddenJargon = ["L1", "L2", "L3", "Hook", "Fingerprint", "Dossier", "JSON"]
        for category in RetrospectiveItemCategory.allCases {
            let label = ProjectRetrospectiveViewHelper.categoryLabel(for: category)
            XCTAssertFalse(label.isEmpty)
            for term in forbiddenJargon {
                XCTAssertFalse(
                    label.localizedCaseInsensitiveContains(term),
                    "分类文案不得包含内部术语 \(term): \(label)"
                )
            }
        }
        XCTAssertEqual(ProjectRetrospectiveViewHelper.categoryLabel(for: .troubleshootingPlaybook), "常见问题")
        XCTAssertEqual(ProjectRetrospectiveViewHelper.categoryLabel(for: .engineeringRedline), "项目规范")
        XCTAssertEqual(ProjectRetrospectiveViewHelper.categoryLabel(for: .executableSkill), "工作流 Skill")
        XCTAssertEqual(ProjectRetrospectiveViewHelper.categoryLabel(for: .hardGuard), "命令拦截")

        let items = makeSampleDeliverables()

        // Pending first, then adopted, then dismissed
        let sortedAll = ProjectRetrospectiveViewHelper.sortedDeliverables(items, filter: nil, showHandled: true)
        XCTAssertEqual(sortedAll.map(\.itemId), ["item-skill", "item-guard", "item-adopted", "item-dismissed"])

        // Hide handled items
        let onlyPending = ProjectRetrospectiveViewHelper.sortedDeliverables(items, filter: nil, showHandled: false)
        XCTAssertEqual(onlyPending.map(\.itemId), ["item-skill", "item-guard"])

        // Filter single category
        let onlyGuard = ProjectRetrospectiveViewHelper.sortedDeliverables(items, filter: .hardGuard, showHandled: true)
        XCTAssertEqual(onlyGuard.map(\.itemId), ["item-guard"])

        // Metrics & Path helpers
        let project = makeSampleProject()
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.formatProjectMetrics(project),
            "18 次会话 · 7 条排错记录 · 5 次手动纠正"
        )
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.shortFileLabel("macos/Sources/AgentPulseNotch/State/PulseStore.swift"),
            "State/PulseStore.swift"
        )
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.shortFileLabel("Package.swift"),
            "Package.swift"
        )
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.displayPath("/Users/qianyuchen/work/agentBuild"),
            "~/work/agentBuild"
        )
    }

    func testProjectRetrospectiveViewHelperFilterProjectsByQueryAndScope() {
        let projectPendingWithReport = makeSampleProject(
            key: "proj-vigil-core",
            name: "VigilCore",
            cwd: "/Users/qianyuchen/work/VigilCore",
            pendingCount: 3,
            adoptedCount: 1,
            lastRetrospectiveAt: 1_765_490_000_000
        )
        let projectCleanWithReport = makeSampleProject(
            key: "proj-docs-site",
            name: "DocsPortal",
            cwd: "/Users/qianyuchen/sites/docs-portal",
            pendingCount: 0,
            adoptedCount: 2,
            lastRetrospectiveAt: 1_765_480_000_000
        )
        let projectPendingWithoutReport = makeSampleProject(
            key: "proj-mobile-app",
            name: "MobileNotch",
            cwd: "/Users/qianyuchen/clients/ios-companion",
            pendingCount: 1,
            adoptedCount: 0,
            lastRetrospectiveAt: nil
        )
        let projectEmptyWithoutReport = makeSampleProject(
            key: "proj-sandbox-tmp",
            name: "Sandbox",
            cwd: "/Users/qianyuchen/tmp/experiment",
            pendingCount: 0,
            adoptedCount: 0,
            lastRetrospectiveAt: nil
        )
        let allProjects = [
            projectPendingWithReport,
            projectCleanWithReport,
            projectPendingWithoutReport,
            projectEmptyWithoutReport,
        ]

        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.ProjectPickerScope.allCases.map(\.title),
            ["全部", "有待审", "已复盘"]
        )

        // 1) All scope with empty / whitespace query preserves original order
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.filterProjects(allProjects, query: "  \n ", scope: .all).map(\.projectKey),
            ["proj-vigil-core", "proj-docs-site", "proj-mobile-app", "proj-sandbox-tmp"]
        )

        // 2) Pending only scope
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.filterProjects(allProjects, query: "", scope: .pendingOnly).map(\.projectKey),
            ["proj-vigil-core", "proj-mobile-app"]
        )

        // 3) With report scope (checks lastRetrospectiveAt != nil)
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.filterProjects(allProjects, query: "", scope: .withReport).map(\.projectKey),
            ["proj-vigil-core", "proj-docs-site"]
        )

        // 4) Case-insensitive match on projectName, projectCwd, and projectKey
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.filterProjects(allProjects, query: "vigilcore", scope: .all).map(\.projectKey),
            ["proj-vigil-core"]
        )
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.filterProjects(allProjects, query: "IOS-COMPANION", scope: .all).map(\.projectKey),
            ["proj-mobile-app"]
        )
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.filterProjects(allProjects, query: "SANDBOX-TMP", scope: .all).map(\.projectKey),
            ["proj-sandbox-tmp"]
        )

        // 5) Combined query + scope filtering across multiple projects
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.filterProjects(allProjects, query: "  /Users/qianyuchen/  ", scope: .withReport).map(\.projectKey),
            ["proj-vigil-core", "proj-docs-site"]
        )
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.filterProjects(allProjects, query: "docs", scope: .pendingOnly).map(\.projectKey),
            []
        )
        XCTAssertEqual(
            ProjectRetrospectiveViewHelper.filterProjects(allProjects, query: "mobile", scope: .pendingOnly).map(\.projectKey),
            ["proj-mobile-app"]
        )
    }

    // MARK: - 5. Offscreen Rendering & Redline Static Checks

    func testProjectRetrospectiveViewAndExperienceDistillViewRenderOffscreen() {
        let (store, _) = makeConnectedStore()

        // 1) Empty state
        let emptyView = ProjectRetrospectiveView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let emptyRenderer = ImageRenderer(content: emptyView)
        emptyRenderer.scale = 1.0
        XCTAssertNotNil(emptyRenderer.cgImage)

        // 2) Populated state with LLM enabled + notice banner + all 4 deliverable categories (multi-project triggers shortcut)
        let secondProject = makeSampleProject(
            key: "proj-second",
            name: "CompanionKit",
            pendingCount: 3,
            adoptedCount: 0,
            lastRetrospectiveAt: nil
        )
        let snapshot = ProjectRetrospectiveSnapshot(
            projects: [makeSampleProject(), secondProject],
            reportsByProjectKey: ["proj-vigil": makeSampleReport()],
            runningProjectKey: nil,
            lastError: nil,
            updatedAt: 1_765_500_500_000
        )
        store.handle(
            .llmConfigSnapshot(
                snapshot: LlmConfigSnapshot(
                    enabled: true,
                    activeDiagnosis: LlmActiveRoleView(
                        profileId: "anthropic",
                        providerName: "Anthropic",
                        model: "claude-sonnet-4-5"
                    )
                ),
                ts: 1_765_500_500_000
            )
        )
        store.handle(
            .retrospectiveSnapshot(
                snapshot: snapshot,
                lastActionMessage: "已启用「macOS Swift 测试与类型检查一键验证」",
                lastActionOk: true,
                lastAdoptedAssetId: "skill-1",
                ts: 1_765_500_500_000
            )
        )

        let populatedRetroView = ProjectRetrospectiveView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let populatedRenderer = ImageRenderer(content: populatedRetroView)
        populatedRenderer.scale = 1.0
        XCTAssertNotNil(populatedRenderer.cgImage)

        // 3) ExperienceDistillView defaults to auto-capture pending candidates even when retrospective projects exist
        XCTAssertTrue(ExperienceDistillView.shouldShowAutoCaptureMode(showProjectRetrospective: false))
        XCTAssertFalse(ExperienceDistillView.shouldShowAutoCaptureMode(showProjectRetrospective: true))

        let integratedView = ExperienceDistillView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let integratedRenderer = ImageRenderer(content: integratedView)
        integratedRenderer.scale = 1.0
        XCTAssertNotNil(integratedRenderer.cgImage)

        // 4) Explicitly switching ExperienceDistillView to ProjectRetrospectiveView renders cleanly
        let explicitRetroView = ExperienceDistillView(store: store, initialShowProjectRetrospective: true)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let explicitRetroRenderer = ImageRenderer(content: explicitRetroView)
        explicitRetroRenderer.scale = 1.0
        XCTAssertNotNil(explicitRetroRenderer.cgImage)

        // 5) ProjectRetrospectiveView with zero autoCaptureCount still renders back button cleanly
        let retroZeroPendingView = ProjectRetrospectiveView(
            store: store,
            autoCaptureCount: 0,
            onOpenAutoCapture: {}
        )
        .padding(24)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)
        let retroZeroPendingRenderer = ImageRenderer(content: retroZeroPendingView)
        retroZeroPendingRenderer.scale = 1.0
        XCTAssertNotNil(retroZeroPendingRenderer.cgImage)
    }

    func testFileNudgeHintCopyAndOffscreenRendering() throws {
        let forbiddenJargon = ["L1", "L2", "L3", "Hook", "Fingerprint", "Dossier", "JSON"]

        let pendingPlaybook = RetrospectiveDeliverableItem(
            itemId: "item-pending-playbook",
            category: .troubleshootingPlaybook,
            exportKind: "l1_rule",
            title: "修改设置面板前核对无障碍焦点约束",
            problemStatement: "遗漏焦点禁用会导致高亮框闪现",
            rootCause: "未核对控件修饰符",
            solutionBody: "所有按钮必须关闭焦点环",
            affectedFiles: [
                "macos/Sources/AgentPulseNotch/Views/Settings/ProjectRetrospectiveView.swift",
                "macos/Sources/AgentPulseNotch/Views/Settings/RulesAndAuditView.swift",
            ],
            impactSummary: "防止误触发系统焦点框",
            confidence: 0.92,
            status: .pending
        )
        let pendingHint = try XCTUnwrap(ProjectRetrospectiveViewHelper.fileNudgeHint(for: pendingPlaybook))
        XCTAssertEqual(
            pendingHint.text,
            "按需触发：启用后，仅在 AI 读写这 2 个文件时自动附带提示（不占全局上下文）"
        )
        XCTAssertEqual(
            pendingHint.collapsedText,
            "按需触发 · 读写这 2 个文件时自动提醒"
        )
        XCTAssertEqual(pendingHint.icon, "bolt.badge.clock.fill")
        XCTAssertFalse(pendingHint.isAdopted)
        for term in forbiddenJargon {
            XCTAssertFalse(pendingHint.text.localizedCaseInsensitiveContains(term))
            XCTAssertFalse(pendingHint.collapsedText.localizedCaseInsensitiveContains(term))
        }

        let adoptedRedline = RetrospectiveDeliverableItem(
            itemId: "item-adopted-redline",
            category: .engineeringRedline,
            exportKind: "l1_rule",
            title: "协议字段更新后同步修改测试",
            problemStatement: "测试编译失败",
            rootCause: "漏改解码断言",
            solutionBody: "全量排查解码测试",
            affectedFiles: ["macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift"],
            impactSummary: "减少编译失败",
            confidence: 0.95,
            status: .adopted
        )
        let adoptedHint = try XCTUnwrap(ProjectRetrospectiveViewHelper.fileNudgeHint(for: adoptedRedline))
        XCTAssertEqual(adoptedHint.text, "已生效 · AI 读写这 1 个文件时自动附带提示")
        XCTAssertEqual(adoptedHint.collapsedText, "已生效 · AI 读写这 1 个文件时自动附带提示")
        XCTAssertEqual(adoptedHint.icon, "bell.badge.fill")
        XCTAssertTrue(adoptedHint.isAdopted)

        let dismissedRedline = RetrospectiveDeliverableItem(
            itemId: "item-dismissed-redline",
            category: .engineeringRedline,
            exportKind: "l1_rule",
            title: "已忽略红线",
            problemStatement: "问题",
            rootCause: "原因",
            solutionBody: "方案",
            affectedFiles: ["Package.swift"],
            impactSummary: "收益",
            confidence: 0.8,
            status: .dismissed
        )
        XCTAssertNil(ProjectRetrospectiveViewHelper.fileNudgeHint(for: dismissedRedline))

        let noFilesRedline = RetrospectiveDeliverableItem(
            itemId: "item-no-files",
            category: .engineeringRedline,
            exportKind: "l1_rule",
            title: "无关联文件",
            problemStatement: "问题",
            rootCause: "原因",
            solutionBody: "方案",
            affectedFiles: [],
            impactSummary: "收益",
            confidence: 0.8,
            status: .pending
        )
        XCTAssertNil(ProjectRetrospectiveViewHelper.fileNudgeHint(for: noFilesRedline))

        let (store, _) = makeConnectedStore()
        let report = makeSampleReport(items: [pendingPlaybook, adoptedRedline])
        let snapshot = ProjectRetrospectiveSnapshot(
            projects: [makeSampleProject()],
            reportsByProjectKey: ["proj-vigil": report],
            runningProjectKey: nil,
            lastError: nil,
            updatedAt: 1_765_500_600_000
        )
        store.handle(
            .retrospectiveSnapshot(
                snapshot: snapshot,
                lastActionMessage: nil,
                lastActionOk: true,
                lastAdoptedAssetId: nil,
                ts: 1_765_500_600_000
            )
        )

        let view = ProjectRetrospectiveView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: view)
        renderer.scale = 2.0
        XCTAssertNotNil(renderer.cgImage)
    }

    func testProjectRetrospectiveViewContainsNoForbiddenModifiersOrJargon() throws {
        let viewPath = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/ProjectRetrospectiveView.swift")
        let source = try String(contentsOf: viewPath, encoding: .utf8)
        let codeOnly = source
            .components(separatedBy: .newlines)
            .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            .joined(separator: "\n")

        for forbidden in [".blur(", ".compositingGroup(", ".compositingGroup()", ".transition(.move(edge: .top))", "matchedGeometryEffect", "LazyVStack"] {
            XCTAssertFalse(
                codeOnly.contains(forbidden),
                "ProjectRetrospectiveView.swift 不得包含禁用写法: \(forbidden)"
            )
        }

        let stringLiteralsRegex = try NSRegularExpression(pattern: #""([^"\\]|\\.)*""#)
        let matches = stringLiteralsRegex.matches(in: codeOnly, range: NSRange(codeOnly.startIndex..., in: codeOnly))
        for match in matches {
            if let range = Range(match.range, in: codeOnly) {
                let literal = String(codeOnly[range])
                for jargon in ["L1", "L2", "L3", "Hook", "Fingerprint", "Dossier", "JSON"] {
                    XCTAssertFalse(
                        literal.localizedCaseInsensitiveContains(jargon),
                        "ProjectRetrospectiveView.swift 字符串字面量不得包含内部术语 \(jargon): \(literal)"
                    )
                }
            }
        }
    }

    func testDistilledActiveRuleItemFileHintCountDecoding() throws {
        let withFileHintCountJson = """
        {
          "assetId": "soft-rule-with-hints",
          "title": "修改协议同步更新测试",
          "ruleKind": "soft_rule",
          "level": "L1",
          "scope": "project",
          "projectName": "agentBuild",
          "adoptedAt": 1765500000000,
          "activeDays": 3,
          "targetPaths": ["AGENTS.md"],
          "ruleIds": ["rule-1"],
          "contentPreview": "修改协议后检查测试",
          "status": "effective",
          "statusLabel": "生效中",
          "verdictReason": "触发后未再复发",
          "recommendation": "keep",
          "recommendationLabel": "继续保留",
          "totalHits": 4,
          "denyCount": 0,
          "confirmCount": 0,
          "overrideAllowCount": 0,
          "warnCount": 0,
          "violationCount": 0,
          "handbookReadCount": 2,
          "fileHintCount": 4,
          "observedSessions": 3,
          "fileScopes": ["macos/Sources/AgentPulseNotch/Models/ProtocolModels.swift"]
        }
        """
        let decodedWithCount = try JSONDecoder().decode(
            DistilledActiveRuleItem.self,
            from: Data(withFileHintCountJson.utf8)
        )
        XCTAssertEqual(decodedWithCount.fileHintCount, 4)

        let withoutFileHintCountJson = """
        {
          "assetId": "soft-rule-without-hints",
          "title": "旧版文字规矩",
          "ruleKind": "soft_rule",
          "level": "L1",
          "scope": "project",
          "projectName": "agentBuild",
          "adoptedAt": 1765500000000,
          "activeDays": 3,
          "targetPaths": ["AGENTS.md"],
          "ruleIds": ["rule-2"],
          "contentPreview": "旧规矩",
          "status": "observing",
          "statusLabel": "观察中",
          "verdictReason": "继续观察",
          "recommendation": "keep",
          "recommendationLabel": "继续保留",
          "totalHits": 0,
          "denyCount": 0,
          "confirmCount": 0,
          "overrideAllowCount": 0,
          "warnCount": 0,
          "violationCount": 0,
          "handbookReadCount": 1,
          "observedSessions": 2
        }
        """
        let decodedWithoutCount = try JSONDecoder().decode(
            DistilledActiveRuleItem.self,
            from: Data(withoutFileHintCountJson.utf8)
        )
        XCTAssertEqual(decodedWithoutCount.fileHintCount, 0)
    }
}
