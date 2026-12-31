import AppKit
import SwiftUI
import XCTest

@testable import AgentPulseNotch

@MainActor
final class DistillationV2SettingsUITests: XCTestCase {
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

    private func makeIsolatedStore() -> PulseStore {
        let suiteName = "DistillationV2SettingsUITests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        return PulseStore(
            socketPath: "/tmp/nonexistent-v2-ui-\(UUID().uuidString).sock",
            userDefaults: defaults
        )
    }

    private func makeConnectedStore() -> (store: PulseStore, recorder: SentMessageRecorder) {
        let client = PulseSocketClient(socketPath: "/tmp/agent-pulse-v2-settings-\(UUID().uuidString).sock")
        let recorder = SentMessageRecorder()
        client.onSendForTesting = { message in
            recorder.append(message)
        }
        let suiteName = "DistillationV2SettingsUITests.\(UUID().uuidString)"
        createdSuiteNames.append(suiteName)
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let store = PulseStore(
            socketPath: client.socketPath,
            client: client,
            userDefaults: defaults
        )
        store.setConnectedRunningForTesting(true)
        return (store, recorder)
    }

    func testExperienceDistillViewV2RendersOffscreenWithMigrationTraceHonestReplayAndRejectedDrawer() throws {
        let store = makeIsolatedStore()

        let candidateWithTraceAndHonestReplay = AssetCandidate(
            id: "cand-ui-v2-1",
            fingerprint: "fp-ui-v2-1",
            source: .verdictCluster,
            tier: .repoRule,
            exportKind: .l1Rule,
            scope: "project",
            projectName: "agentBuild",
            projectCwd: "/Users/dev/agentBuild",
            categoryLabel: "安全规范",
            title: "禁止在生产库直接执行未限定条件删除",
            draftContent: "禁止在未加 WHERE 条件时执行 DELETE",
            targetPath: "/Users/dev/.vigil/handbook/projects/agentBuild/db.md",
            displayTargetPath: "~/.vigil/handbook/projects/agentBuild/db.md",
            writeMode: .append,
            previewDiff: "+ 禁止在未加 WHERE 条件时执行 DELETE",
            canWrite: true,
            hitCount: 2,
            distinctSessionCount: 2,
            totalFollowupTokens: 900,
            confidence: 0.92,
            latestAt: 1_760_000_000_000,
            evidences: [
                AssetEvidenceSnippet(
                    id: "ev-ui-1",
                    timestamp: 1_760_000_000_000,
                    quote: "不要直接执行无条件的 DELETE"
                )
            ],
            shadowReplay: AssetShadowReplaySummary(
                windowDays: 30,
                scannedInvocations: 42,
                matchedFailureCount: 0,
                potentialFalsePositiveCount: 1,
                falsePositiveRate: 0.02,
                estimatedAvoidedTokens: 0,
                confidenceLevel: "insufficient",
                headline: "",
                sampleMatches: [],
                verified: false,
                sampleFalsePositives: ["psql -c 'DELETE FROM temp_cache WHERE id = 1'"],
                overBroadWarning: "建议补充禁止无 WHERE 子句的明确限定"
            ),
            detectorId: "approval_reject_exact",
            detectorLabel: "审批拒绝与退回",
            decisionTrace: [
                GateDecisionStep(
                    gateId: "gate_specificity",
                    gateLabel: "特异性门禁",
                    outcome: "pass",
                    reason: "命中明确的危险操作关键词"
                ),
                GateDecisionStep(
                    gateId: "gate_replay",
                    gateLabel: "历史影子回放",
                    outcome: "skipped",
                    reason: "历史样本中暂无同类失败记录，进入观察期"
                ),
                GateDecisionStep(
                    gateId: "gate_l3_guard",
                    gateLabel: "硬门禁安全校验",
                    outcome: "reject",
                    reason: "存在潜在误伤，已降级为软规范"
                ),
            ],
            overBroadWarning: "匹配词过宽，建议收窄后再启用",
            downgradedFromL3Reason: "历史样本中发现 1 条合法条件删除命令",
            triggeredInLiveFlow: true
        )

        let rejectedRecord = RejectedAtomRecord(
            atomId: "atom-rej-ui-1",
            detectorId: "wave_rollback_context",
            fingerprint: "fp-rej-ui-1",
            projectName: "agentBuild",
            title: "波次回退常规重试",
            summary: "仅包含普通代码编译修复循环",
            filteredReasonCode: "hollow_wave_rollback",
            filteredReason: "无环境暗坑或高危命令特征，已自动过滤",
            trace: [
                GateDecisionStep(
                    gateId: "gate_hollow",
                    gateLabel: "空洞回退检测",
                    outcome: "reject",
                    reason: "回退后未出现环境依赖修补"
                )
            ],
            migratedFromLegacy: true,
            latestAt: 1_760_000_000_000
        )

        let notice = UpgradeMigrationNotice(
            fromEngineVersion: 1,
            toEngineVersion: 2,
            preservedActiveAssetCount: 4,
            filteredLegacyCandidateCount: 9,
            message: "已升级至 v2 五原子内核：原有 4 条生效规则全部原样保留，已按新标准自动收起 9 条低可信旧候选。"
        )

        let policy = DistillPolicyConfig(
            engineVersion: 2,
            strictness: "strict",
            enabledDetectors: [
                "approval_reject_exact": true,
                "wave_rollback_context": true,
                "real_env_trap": true,
                "l1_violation_upgrade": false,
                "semantic_correction": true,
            ],
            liveStripEnabled: true,
            idleSemanticBudgetPerDay: 15
        )

        let budgetWithLlm = DistillIdleBudgetStatus(
            usedToday: 3,
            dailyLimit: 15,
            dateKey: "2026-12-10",
            hasLlmConfigured: true
        )

        store.applyAssetCandidatesUpdate(
            [candidateWithTraceAndHonestReplay],
            rejectedCandidates: [rejectedRecord],
            distillPolicy: policy,
            migrationNotice: notice,
            idleBudgetStatus: budgetWithLlm
        )

        XCTAssertEqual(ExperienceDistillView.detectorDisplayName(for: "approval_reject_exact"), "审批弹窗里拒绝的命令")
        XCTAssertEqual(ExperienceDistillView.detectorDisplayName(for: "wave_rollback_context"), "撤销重做后的修正")
        XCTAssertEqual(ExperienceDistillView.detectorDisplayName(for: "real_env_trap"), "环境与配置报错")
        XCTAssertEqual(ExperienceDistillView.detectorDisplayName(for: "l1_violation_upgrade"), "文本提示失效后升级为拦截")
        XCTAssertEqual(ExperienceDistillView.detectorDisplayName(for: "semantic_correction"), "对话里反复提的要求")

        let viewWithLlm = ExperienceDistillView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

        let rendererWithLlm = ImageRenderer(content: viewWithLlm)
        rendererWithLlm.scale = 1.0
        XCTAssertNotNil(rendererWithLlm.cgImage)

        // Also render when LLM is not configured and notice dismissed
        store.applyAssetCandidatesUpdate(
            [candidateWithTraceAndHonestReplay],
            rejectedCandidates: [rejectedRecord],
            distillPolicy: DistillPolicyConfig(strictness: "standard"),
            migrationNotice: nil,
            idleBudgetStatus: DistillIdleBudgetStatus(usedToday: 0, dailyLimit: 15, dateKey: "2026-12-10", hasLlmConfigured: false)
        )

        let viewWithoutLlm = ExperienceDistillView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

        let rendererWithoutLlm = ImageRenderer(content: viewWithoutLlm)
        rendererWithoutLlm.scale = 1.0
        XCTAssertNotNil(rendererWithoutLlm.cgImage)

        // Render expanded candidate card directly to verify downgrade, warning, trace & honest replay layout
        let expandedCard = ExperienceCandidateRow(
            store: store,
            candidate: candidateWithTraceAndHonestReplay,
            isExpanded: true,
            onToggle: {}
        )
        .padding(16)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let cardRenderer = ImageRenderer(content: expandedCard)
        cardRenderer.scale = 1.0
        XCTAssertNotNil(cardRenderer.cgImage)
    }

    func testManagedArtifactsViewRendersOffscreenWithLegacyAuditFindings() throws {
        let store = makeIsolatedStore()

        let warnRuleItem = ManagedArtifactItem(
            id: "policy:legacy-npm",
            category: .policyGuard,
            scope: .global,
            title: "宽泛拦截 npm 命令",
            description: "历史正则可能波及常规脚本",
            origin: "执行前拦截",
            targetPath: "/Users/dev/.vigil/rules.json",
            displayPath: "~/.vigil/rules.json",
            status: .active,
            removable: true,
            preview: "pattern: .*npm.*"
        )

        let infoHandbookItem = ManagedArtifactItem(
            id: "handbook-rule:legacy-note",
            category: .handbookRule,
            scope: .project,
            title: "构建前先清理缓存",
            description: "规范手册条文",
            origin: "按需手册",
            targetPath: "/Users/dev/.vigil/handbook/projects/agentBuild/build.md",
            displayPath: "~/.vigil/handbook/projects/agentBuild/build.md",
            status: .active,
            removable: true,
            projectName: "agentBuild",
            projectCwd: "/Users/dev/agentBuild",
            preview: "- 构建前先清理缓存"
        )

        let snapshot = ManagedArtifactsSnapshot(
            scannedAt: 1_760_000_000_000,
            vigilRoot: "~/.vigil",
            handbookDir: "~/.vigil/handbook",
            items: [warnRuleItem, infoHandbookItem],
            summary: ManagedArtifactsSummary(
                activeCount: 2,
                legacyCount: 0,
                hookCount: 0,
                fenceCount: 0,
                handbookRuleCount: 1,
                policyGuardCount: 1,
                totalEstimatedTokens: 48
            )
        )

        let warnFinding = LegacyAssetAuditFinding(
            assetId: "policy:legacy-npm",
            title: "宽泛拦截 npm 命令",
            targetLayer: "L3",
            severity: "warn",
            code: "overbroad_regex",
            reason: "正则 .*npm.* 过于宽泛，可能误伤日常 npm test。",
            suggestedAction: "narrow",
            suggestedNarrowPattern: #"\bnpm\s+publish\b"#
        )

        let infoFinding = LegacyAssetAuditFinding(
            assetId: "handbook-rule:legacy-note",
            title: "构建前先清理缓存",
            targetLayer: "L1",
            severity: "info",
            code: "dormant_legacy",
            reason: "该条文在近期会话中较少被触发，可确认是否仍需保留。",
            suggestedAction: "keep"
        )

        store.applyManagedArtifactsUpdate(snapshot)
        store.applyAssetCandidatesUpdate([], legacyAuditFindings: [warnFinding, infoFinding])

        XCTAssertEqual(store.legacyAuditFinding(forArtifact: warnRuleItem)?.code, "overbroad_regex")
        XCTAssertEqual(store.legacyAuditFinding(forArtifact: infoHandbookItem)?.code, "dormant_legacy")

        let view = ManagedArtifactsView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 1.0
        XCTAssertNotNil(renderer.cgImage)
    }

    func testDistillationV2ViewsContainNoForbiddenMacOS26Modifiers() throws {
        let testFileURL = URL(fileURLWithPath: #filePath)
        // macos/Tests/AgentPulseProtocolTests/DistillationV2SettingsUITests.swift -> macos/
        let macosRootURL = testFileURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()

        let settingsDir = macosRootURL
            .appendingPathComponent("Sources")
            .appendingPathComponent("AgentPulseNotch")
            .appendingPathComponent("Views")
            .appendingPathComponent("Settings")

        let targetFiles = [
            "ExperienceDistillView.swift",
            "DistilledObservabilityView.swift",
            "ManagedArtifactsView.swift",
            "HarnessWorkshopView.swift",
        ]

        let forbiddenModifiers = [
            ".blur(",
            ".compositingGroup(",
            ".compositingGroup()",
            ".transition(.move(edge: .top))",
            "matchedGeometryEffect",
        ]

        for fileName in targetFiles {
            let fileURL = settingsDir.appendingPathComponent(fileName)
            let source = try String(contentsOf: fileURL, encoding: .utf8)
            // Strip comment-only lines so doc headers mentioning redlines don't cause false positives
            let codeOnly = source
                .components(separatedBy: .newlines)
                .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
                .joined(separator: "\n")

            for modifier in forbiddenModifiers {
                XCTAssertFalse(
                    codeOnly.contains(modifier),
                    "\(fileName) 不得包含 macOS 26 禁用修饰符: \(modifier)"
                )
            }
        }
    }

    func testMarkDistillCandidatesSeenLegacyAuditActionsAndBudgetTierUpdate() throws {
        let (store, recorder) = makeConnectedStore()
        defer { store.setConnectedRunningForTesting(false) }

        let cand1 = AssetCandidate(
            id: "cand-seen-1",
            fingerprint: "fp-seen-1",
            source: .verdictCluster,
            tier: .repoRule,
            exportKind: .l1Rule,
            scope: "project",
            projectName: "agentBuild",
            projectCwd: "/Users/dev/agentBuild",
            categoryLabel: "安全规范",
            title: "规范一",
            draftContent: "rule 1",
            targetPath: "/tmp/a.md",
            displayTargetPath: "a.md",
            writeMode: .append,
            previewDiff: "+ rule 1",
            canWrite: true,
            hitCount: 1,
            distinctSessionCount: 1,
            totalFollowupTokens: 100,
            confidence: 0.9,
            latestAt: 1_760_000_000_000
        )
        let cand2 = AssetCandidate(
            id: "cand-seen-2",
            fingerprint: "fp-seen-2",
            source: .verdictCluster,
            tier: .repoRule,
            exportKind: .l3Hook,
            scope: "global",
            projectName: "global",
            projectCwd: nil,
            categoryLabel: "拦截",
            title: "规范二",
            draftContent: "rule 2",
            targetPath: "/tmp/b.json",
            displayTargetPath: "b.json",
            writeMode: .append,
            previewDiff: "+ rule 2",
            canWrite: true,
            hitCount: 2,
            distinctSessionCount: 1,
            totalFollowupTokens: 200,
            confidence: 0.95,
            latestAt: 1_760_000_001_000
        )
        let warnFinding = LegacyAssetAuditFinding(
            assetId: "policy:legacy-npm",
            title: "宽泛拦截 npm",
            targetLayer: "L3",
            severity: "warn",
            code: "overbroad_regex",
            reason: "容易误伤日常脚本",
            suggestedAction: "narrow",
            suggestedNarrowPattern: #"\bnpm\s+publish\b"#
        )
        let infoFinding = LegacyAssetAuditFinding(
            assetId: "handbook:legacy-note",
            title: "旧手册",
            targetLayer: "L1",
            severity: "info",
            code: "dormant_rule",
            reason: "长期未触发",
            suggestedAction: "keep"
        )

        store.applyAssetCandidatesUpdate(
            [cand1, cand2],
            distillPolicy: DistillPolicyConfig(idleSemanticBudgetPerDay: 5),
            legacyAuditFindings: [warnFinding, infoFinding],
            idleBudgetStatus: DistillIdleBudgetStatus(
                usedToday: 5,
                dailyLimit: 5,
                dateKey: "2026-12-10",
                hasLlmConfigured: true
            ),
            unreadCandidateCount: 2
        )
        XCTAssertEqual(store.unreadDistillCandidateCount, 2)
        XCTAssertEqual(store.pendingAssetCount, 2)

        // 1) 已读消隐仅清零未读角标，保留待审列表总数
        store.markDistillCandidatesSeen()
        XCTAssertEqual(store.unreadDistillCandidateCount, 0)
        XCTAssertEqual(store.pendingAssetCount, 2)

        // 2) 存量复检「保留不动」乐观移除并发送 keep
        store.keepLegacyAuditFinding(infoFinding)
        XCTAssertEqual(store.legacyAssetAuditFindings, [warnFinding])

        // 3) 存量复检「一键收窄」发送 suggestedNarrowPattern
        store.narrowLegacyAuditFinding(warnFinding, narrowPattern: warnFinding.suggestedNarrowPattern ?? "")
        XCTAssertTrue(store.inFlightLegacyAuditIds.contains(warnFinding.id))

        // 4) 预算耗尽态离屏渲染 + 调整每日上限档位
        let exhaustedView = ExperienceDistillView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let exhaustedRenderer = ImageRenderer(content: exhaustedView)
        exhaustedRenderer.scale = 1.0
        XCTAssertNotNil(exhaustedRenderer.cgImage)

        store.updateDistillPolicy(DistillPolicyPatch(idleSemanticBudgetPerDay: 30))
        XCTAssertEqual(store.distillPolicy.idleSemanticBudgetPerDay, 30)
        XCTAssertEqual(store.distillIdleBudgetStatus?.dailyLimit, 30)

        let messages = recorder.snapshot()
        XCTAssertEqual(messages.count, 4)

        guard case let .distillMarkSeen(candidateIds) = messages[0] else {
            return XCTFail("Expected .distillMarkSeen")
        }
        XCTAssertEqual(candidateIds, ["cand-seen-1", "cand-seen-2"])

        guard case let .legacyAuditAction(keepAssetId, keepCode, keepAction, keepPattern) = messages[1] else {
            return XCTFail("Expected keep .legacyAuditAction")
        }
        XCTAssertEqual(keepAssetId, infoFinding.assetId)
        XCTAssertEqual(keepCode, infoFinding.code)
        XCTAssertEqual(keepAction, "keep")
        XCTAssertNil(keepPattern)

        guard case let .legacyAuditAction(narrowAssetId, narrowCode, narrowAction, narrowPattern) = messages[2] else {
            return XCTFail("Expected narrow .legacyAuditAction")
        }
        XCTAssertEqual(narrowAssetId, warnFinding.assetId)
        XCTAssertEqual(narrowCode, warnFinding.code)
        XCTAssertEqual(narrowAction, "narrow")
        XCTAssertEqual(narrowPattern, #"\bnpm\s+publish\b"#)

        guard case let .distillPolicyUpdate(patch) = messages[3] else {
            return XCTFail("Expected .distillPolicyUpdate")
        }
        XCTAssertEqual(patch.idleSemanticBudgetPerDay, 30)
    }

    func testExperienceDistillViewRendersMixedHardGuardAndRuleListAndSuppressesEmptyCollapsedReplayBadge() throws {
        let store = makeIsolatedStore()

        let emptyUnverifiedReplay = AssetShadowReplaySummary(
            windowDays: 30,
            scannedInvocations: 12,
            matchedFailureCount: 0,
            potentialFalsePositiveCount: 0,
            confidenceLevel: "insufficient",
            headline: "近 30 天内暂未触发（作为预防规则）",
            verified: false
        )
        let emptyVerifiedReplay = AssetShadowReplaySummary(
            windowDays: 30,
            scannedInvocations: 30,
            matchedFailureCount: 0,
            potentialFalsePositiveCount: 0,
            confidenceLevel: "insufficient",
            headline: "近 30 天内暂未触发",
            verified: true
        )
        let matchedReplay = AssetShadowReplaySummary(
            windowDays: 30,
            scannedInvocations: 55,
            matchedFailureCount: 4,
            potentialFalsePositiveCount: 0,
            confidenceLevel: "high",
            headline: "可拦下 4 次历史失败命令",
            sampleMatches: ["git push --force origin main"],
            verified: true
        )

        XCTAssertFalse(ExperienceCandidateRow.shouldShowCollapsedReplayBadge(emptyUnverifiedReplay))
        XCTAssertFalse(ExperienceCandidateRow.shouldShowCollapsedReplayBadge(emptyVerifiedReplay))
        XCTAssertTrue(ExperienceCandidateRow.shouldShowCollapsedReplayBadge(matchedReplay))
        XCTAssertNil(ExperienceCandidateRow.collapsedReplayBadge(for: emptyUnverifiedReplay, exportKind: .l3Hook))
        XCTAssertNil(ExperienceCandidateRow.collapsedReplayBadge(for: emptyVerifiedReplay, exportKind: .l2Skill))

        let hookBadge = ExperienceCandidateRow.collapsedReplayBadge(for: matchedReplay, exportKind: .l3Hook)
        XCTAssertEqual(hookBadge?.title, "可拦 4 次")
        XCTAssertEqual(hookBadge?.tint, PulsePalette.emerald)

        let skillBadge = ExperienceCandidateRow.collapsedReplayBadge(for: matchedReplay, exportKind: .l2Skill)
        XCTAssertEqual(skillBadge?.title, "历史出现 4 次")
        XCTAssertEqual(skillBadge?.tint, PulsePalette.sky)
        XCTAssertFalse(skillBadge?.title.contains("可拦") ?? true)
        XCTAssertTrue(ExperienceCandidateRow.shouldShowCollapsedReplayBadge(matchedReplay, exportKind: .l2Skill))

        XCTAssertNil(ExperienceCandidateRow.collapsedReplayBadge(for: matchedReplay, exportKind: .l1Rule))
        XCTAssertNil(ExperienceCandidateRow.collapsedReplayBadge(for: matchedReplay, exportKind: .featureBrief))
        XCTAssertFalse(ExperienceCandidateRow.shouldShowCollapsedReplayBadge(matchedReplay, exportKind: .l1Rule))
        XCTAssertFalse(ExperienceCandidateRow.shouldShowCollapsedReplayBadge(matchedReplay, exportKind: .featureBrief))

        let hardGuardWithHit = AssetCandidate(
            id: "cand-mix-l3-hit",
            fingerprint: "fp-mix-l3-hit",
            source: .verdictCluster,
            tier: .repoRule,
            exportKind: .l3Hook,
            scope: "project",
            projectName: "honour",
            projectCwd: "/Users/dev/honour",
            categoryLabel: "硬拦截",
            title: "禁止直接 git push --force 覆盖主干",
            draftContent: #"{"kind":"commandGuard","rule":{"id":"no-force-push","action":"deny","pattern":"git\\s+push\\s+--force","reason":"请改用 --force-with-lease"},"examples":{"blocked":"git push --force origin main","allowed":"git push --force-with-lease origin feat"}}"#,
            targetPath: "/Users/dev/.vigil/rules.json",
            displayTargetPath: "~/.vigil/rules.json",
            writeMode: .append,
            previewDiff: "生效方式：直接拦截\n拦截规则：git push --force\n会拦截：git push --force origin main",
            canWrite: true,
            hitCount: 4,
            distinctSessionCount: 2,
            confidence: 0.96,
            latestAt: 1_760_000_002_000,
            shadowReplay: matchedReplay
        )

        let hardGuardEmptyReplay = AssetCandidate(
            id: "cand-mix-l3-empty",
            fingerprint: "fp-mix-l3-empty",
            source: .verdictCluster,
            tier: .repoRule,
            exportKind: .l3Hook,
            scope: "global",
            projectName: "global",
            categoryLabel: "硬拦截",
            title: "禁止未确认直接执行 rm -rf",
            draftContent: #"{"kind":"commandGuard","rule":{"id":"no-rm-rf","action":"confirm","pattern":"rm\\s+-rf","reason":"高危删除请先确认"}}"#,
            targetPath: "/Users/dev/.vigil/rules.json",
            displayTargetPath: "~/.vigil/rules.json",
            writeMode: .append,
            previewDiff: "生效方式：弹灵动岛问我\n拦截规则：rm -rf",
            canWrite: true,
            hitCount: 1,
            distinctSessionCount: 1,
            confidence: 0.90,
            latestAt: 1_760_000_001_000,
            shadowReplay: emptyUnverifiedReplay
        )

        let ruleWithMultiTargets = AssetCandidate(
            id: "cand-mix-l1-multi",
            fingerprint: "fp-mix-l1-multi",
            source: .verdictCluster,
            tier: .repoRule,
            exportKind: .l1Rule,
            scope: "project",
            projectName: "glance",
            projectCwd: "/Users/dev/glance",
            categoryLabel: "规矩",
            title: "修改 Swift 视图后必须跑 swift test 验收",
            draftContent: "### 修改 Swift 视图后必须跑 swift test 验收\n- 改完 UI 后执行 cd macos && swift test\n- 严禁未验证直接汇报完成 <!-- smartflow-asset:fp-mix-l1-multi -->",
            targetPath: "/Users/dev/.vigil/handbook/projects/glance/test.md",
            displayTargetPath: "~/.vigil/handbook/projects/glance/test.md",
            writeMode: .append,
            previewDiff: "+ 改完 UI 后执行 cd macos && swift test",
            canWrite: true,
            targetOptions: [
                AssetTargetOption(
                    id: "vigil:handbook:glance",
                    label: "项目规范",
                    exportKind: .l1Rule,
                    targetPath: "/Users/dev/.vigil/handbook/projects/glance/test.md",
                    displayTargetPath: "~/.vigil/handbook/projects/glance/test.md",
                    writeMode: .append,
                    draftContent: "- 改完 UI 后执行 cd macos && swift test",
                    canWrite: true
                ),
                AssetTargetOption(
                    id: "repo:agents",
                    label: "仓库 AGENTS.md",
                    exportKind: .l1Rule,
                    targetPath: "/Users/dev/glance/AGENTS.md",
                    displayTargetPath: "AGENTS.md",
                    writeMode: .append,
                    draftContent: "- 改完 UI 后执行 cd macos && swift test",
                    canWrite: true
                ),
            ],
            hitCount: 3,
            distinctSessionCount: 2,
            confidence: 0.93,
            latestAt: 1_760_000_003_000,
            evidences: [
                AssetEvidenceSnippet(
                    id: "ev-mix-1",
                    timestamp: 1_760_000_003_000,
                    quote: "每次改完 macOS UI 记得跑 swift test"
                )
            ],
            shadowReplay: emptyVerifiedReplay,
            detectorId: "semantic_correction",
            detectorLabel: "对话语义精判"
        )

        store.applyAssetCandidatesUpdate([hardGuardWithHit, hardGuardEmptyReplay, ruleWithMultiTargets])

        let mixedListView = ExperienceDistillView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)

        let listRenderer = ImageRenderer(content: mixedListView)
        listRenderer.scale = 1.0
        XCTAssertNotNil(listRenderer.cgImage)

        let collapsedEmptyReplayRow = ExperienceCandidateRow(
            store: store,
            candidate: hardGuardEmptyReplay,
            isExpanded: false,
            onToggle: {}
        )
        .padding(16)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let collapsedRenderer = ImageRenderer(content: collapsedEmptyReplayRow)
        collapsedRenderer.scale = 1.0
        XCTAssertNotNil(collapsedRenderer.cgImage)

        let expandedRuleRow = ExperienceCandidateRow(
            store: store,
            candidate: ruleWithMultiTargets,
            isExpanded: true,
            onToggle: {}
        )
        .padding(16)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let expandedRuleRenderer = ImageRenderer(content: expandedRuleRow)
        expandedRuleRenderer.scale = 1.0
        XCTAssertNotNil(expandedRuleRenderer.cgImage)

        let expandedHardGuardRow = ExperienceCandidateRow(
            store: store,
            candidate: hardGuardWithHit,
            isExpanded: true,
            onToggle: {}
        )
        .padding(16)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let expandedHardGuardRenderer = ImageRenderer(content: expandedHardGuardRow)
        expandedHardGuardRenderer.scale = 1.0
        XCTAssertNotNil(expandedHardGuardRenderer.cgImage)
    }

    func testDistillIdleBudgetStatusAndCandidateOriginModelTolerantDecoding() throws {
        let emptyBudget = try JSONDecoder().decode(DistillIdleBudgetStatus.self, from: Data("{}".utf8))
        XCTAssertEqual(emptyBudget.usedToday, 0)
        XCTAssertEqual(emptyBudget.dailyLimit, 0)
        XCTAssertEqual(emptyBudget.dateKey, "")
        XCTAssertFalse(emptyBudget.hasLlmConfigured)
        XCTAssertNil(emptyBudget.pendingSemanticCount)
        XCTAssertNil(emptyBudget.lastRunModel)
        XCTAssertNil(emptyBudget.manualDefaultMigratedNotice)

        let fullBudgetJson = """
        {
          "usedToday": 2,
          "dailyLimit": 0,
          "dateKey": "2026-12-11",
          "hasLlmConfigured": true,
          "pendingSemanticCount": 6,
          "lastRunModel": "deepseek-chat",
          "manualDefaultMigratedNotice": true
        }
        """
        let fullBudget = try JSONDecoder().decode(DistillIdleBudgetStatus.self, from: Data(fullBudgetJson.utf8))
        XCTAssertEqual(fullBudget.usedToday, 2)
        XCTAssertEqual(fullBudget.dailyLimit, 0)
        XCTAssertEqual(fullBudget.pendingSemanticCount, 6)
        XCTAssertEqual(fullBudget.lastRunModel, "deepseek-chat")
        XCTAssertEqual(fullBudget.manualDefaultMigratedNotice, true)

        let candidateWithOriginJson = """
        {
          "id": "cand-origin-1",
          "fingerprint": "fp-origin-1",
          "projectName": "agentBuild",
          "title": "AI 提炼候选",
          "draftContent": "- 禁止跳过校验",
          "targetPath": "/tmp/AGENTS.md",
          "displayTargetPath": "AGENTS.md",
          "detectorId": "semantic_correction",
          "originModel": "claude-sonnet-4-6"
        }
        """
        let decodedCandidate = try JSONDecoder().decode(AssetCandidate.self, from: Data(candidateWithOriginJson.utf8))
        XCTAssertEqual(decodedCandidate.originModel, "claude-sonnet-4-6")

        let legacyCandidateJson = """
        {
          "id": "cand-origin-legacy",
          "fingerprint": "fp-origin-legacy",
          "projectName": "agentBuild",
          "title": "旧版候选",
          "draftContent": "- 旧规则",
          "targetPath": "/tmp/AGENTS.md",
          "displayTargetPath": "AGENTS.md"
        }
        """
        let legacyCandidate = try JSONDecoder().decode(AssetCandidate.self, from: Data(legacyCandidateJson.utf8))
        XCTAssertNil(legacyCandidate.originModel)
    }

    func testExperienceDistillViewRendersDiscoveredNoModelAndManualOnlyStates() throws {
        let (store, recorder) = makeConnectedStore()
        defer { store.setConnectedRunningForTesting(false) }

        let semanticCandidate = AssetCandidate(
            id: "cand-sem-1",
            fingerprint: "fp-sem-1",
            source: .verdictCluster,
            tier: .repoRule,
            exportKind: .l1Rule,
            scope: "project",
            projectName: "agentBuild",
            projectCwd: "/Users/dev/agentBuild",
            categoryLabel: "规矩",
            title: "改完 Swift 视图后必须运行 swift test",
            draftContent: "- 改完 Swift 视图后必须运行 swift test",
            targetPath: "/tmp/AGENTS.md",
            displayTargetPath: "AGENTS.md",
            hitCount: 2,
            distinctSessionCount: 2,
            confidence: 0.91,
            latestAt: 1_760_000_000_000,
            evidences: [
                AssetEvidenceSnippet(id: "ev-sem-1", timestamp: 1_760_000_000_000, quote: "记得每次改 UI 跑一下 swift test")
            ],
            detectorId: "semantic_correction",
            detectorLabel: "对话语义精判",
            originModel: "deepseek-chat"
        )

        // 1) 未授权但发现本机模型 + 切回仅手动一次性提示
        let discoveredProfile = LlmProviderProfileView(
            id: "pi:deepseek",
            name: "DeepSeek (Pi)",
            source: "pi-models-json",
            defaultModel: "deepseek-chat",
            hasApiKey: true,
            readOnly: true
        )
        store.handle(.llmConfigSnapshot(
            snapshot: LlmConfigSnapshot(enabled: false, profiles: [discoveredProfile]),
            ts: 100
        ))
        store.applyAssetCandidatesUpdate(
            [semanticCandidate],
            distillPolicy: DistillPolicyConfig(idleSemanticBudgetPerDay: 0),
            idleBudgetStatus: DistillIdleBudgetStatus(
                usedToday: 0,
                dailyLimit: 0,
                dateKey: "2026-12-11",
                hasLlmConfigured: false,
                pendingSemanticCount: 4,
                manualDefaultMigratedNotice: true
            )
        )

        let discoveredView = ExperienceDistillView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let discoveredRenderer = ImageRenderer(content: discoveredView)
        discoveredRenderer.scale = 1.0
        XCTAssertNotNil(discoveredRenderer.cgImage)

        // 验证乐观关闭切回仅手动提示
        store.dismissDistillMigrationNotice()
        XCTAssertEqual(store.distillIdleBudgetStatus?.manualDefaultMigratedNotice, false)

        // 2) 无本机模型态
        store.handle(.llmConfigSnapshot(
            snapshot: LlmConfigSnapshot(enabled: false, profiles: []),
            ts: 200
        ))
        let noModelView = ExperienceDistillView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let noModelRenderer = ImageRenderer(content: noModelView)
        noModelRenderer.scale = 1.0
        XCTAssertNotNil(noModelRenderer.cgImage)

        // 3) 默认免费刷新 vs 手动 AI 提炼状态区分 + 一键授权联动
        store.triggerDistillScanNow()
        XCTAssertTrue(store.isLocalDistillRefreshing)
        XCTAssertFalse(store.isAiDistillRunning)

        store.handle(.ack(requestType: "distill_scan_now", ok: true, detail: "本地刷新完成", ts: 250))
        XCTAssertFalse(store.isDistillScanning)

        store.authorizeLlmAndRunDistill()
        let firstSent = recorder.snapshot().last
        guard case let .llmConfigSave(saveReqId, saveConfig) = firstSent else {
            return XCTFail("Expected .llmConfigSave from authorizeLlmAndRunDistill")
        }
        XCTAssertEqual(saveConfig["enabled"], .bool(true))

        let activeRole = LlmActiveRoleView(
            profileId: "pi:deepseek",
            providerName: "DeepSeek",
            model: "deepseek-chat",
            source: "pi-models-json",
            hasApiKey: true
        )
        let enabledSnapshot = LlmConfigSnapshot(
            enabled: true,
            activeDiagnosis: activeRole,
            activeAssetReview: activeRole,
            profiles: [discoveredProfile]
        )
        store.handle(.llmConfigSaveResult(
            requestId: saveReqId,
            result: LlmConfigSaveResult(ok: true, message: "已启用", snapshot: enabledSnapshot),
            ts: 300
        ))

        XCTAssertTrue(store.isAiDistillRunning)
        XCTAssertFalse(store.isLocalDistillRefreshing)

        let enabledManualView = ExperienceDistillView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let enabledManualRenderer = ImageRenderer(content: enabledManualView)
        enabledManualRenderer.scale = 1.0
        XCTAssertNotNil(enabledManualRenderer.cgImage)

        let expandedSemanticRow = ExperienceCandidateRow(
            store: store,
            candidate: semanticCandidate,
            isExpanded: true,
            onToggle: {}
        )
        .padding(16)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)
        let semanticRowRenderer = ImageRenderer(content: expandedSemanticRow)
        semanticRowRenderer.scale = 1.0
        XCTAssertNotNil(semanticRowRenderer.cgImage)
    }

    func testAssetAiReviewDecodesLegacyAndExtendedFields() throws {
        let legacyJson = """
        {
          "candidateId": "cand-legacy",
          "sourceDigest": "digest-1",
          "modelId": "deepseek-chat",
          "verdict": "promote",
          "summary": "建议沉淀为仓库规范",
          "risks": [],
          "proposals": [],
          "reviewedAt": 1760000000000
        }
        """
        let legacyReview = try JSONDecoder().decode(AssetAiReview.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(legacyReview.candidateId, "cand-legacy")
        XCTAssertEqual(legacyReview.verdict, .promote)
        XCTAssertNil(legacyReview.whyDistilled)
        XCTAssertNil(legacyReview.applicability)
        XCTAssertNil(legacyReview.adoptionAdvice)

        let extendedJson = """
        {
          "candidateId": "cand-ext",
          "sourceDigest": "digest-2",
          "modelId": "deepseek-chat",
          "verdict": "narrow_scope",
          "summary": "建议收窄触发范围",
          "whyDistilled": "同一仓库连续两次在未跑单测前直接提交",
          "applicability": "仅适用于 macos Swift Package 改动",
          "adoptionAdvice": "先保留为 L1 软规范观察 7 天再考虑升级 L3",
          "risks": ["可能误伤纯文档改动"],
          "proposals": [],
          "reviewedAt": 1760000001000
        }
        """
        let extendedReview = try JSONDecoder().decode(AssetAiReview.self, from: Data(extendedJson.utf8))
        XCTAssertEqual(extendedReview.candidateId, "cand-ext")
        XCTAssertEqual(extendedReview.verdict, .narrowScope)
        XCTAssertEqual(extendedReview.whyDistilled, "同一仓库连续两次在未跑单测前直接提交")
        XCTAssertEqual(extendedReview.applicability, "仅适用于 macos Swift Package 改动")
        XCTAssertEqual(extendedReview.adoptionAdvice, "先保留为 L1 软规范观察 7 天再考虑升级 L3")
    }

    func testDistilledObservabilitySnapshotDecodesFromSnapshotAndAssetCandidatesUpdate() throws {
        let observabilityJson = """
        {
          "generatedAt": 1760000200000,
          "summary": {
            "totalActive": 3,
            "hitRuleCount": 2,
            "effectiveCount": 1,
            "attentionCount": 1,
            "unnecessaryCount": 1,
            "totalAuditEvents30d": 14
          },
          "activeRules": [
            {
              "assetId": "asset-rule-1",
              "title": "禁止直接 git push --force",
              "ruleKind": "hard_guard",
              "level": "L3",
              "scope": "project",
              "projectName": "agentBuild",
              "projectKey": "/Users/dev/agentBuild",
              "adoptedAt": 1759500000000,
              "activeDays": 6,
              "targetPaths": ["/Users/dev/.vigil/policy.json"],
              "ruleIds": ["rule-force-push"],
              "contentPreview": "deny git push --force",
              "pattern": "git\\\\s+push\\\\s+.*--force",
              "guardAction": "deny",
              "status": "effective",
              "statusLabel": "有效拦截",
              "verdictReason": "近期拦截 3 次无误伤",
              "recommendation": "keep",
              "recommendationLabel": "继续保持",
              "totalHits": 3,
              "denyCount": 3,
              "confirmCount": 0,
              "overrideAllowCount": 0,
              "warnCount": 0,
              "precisionRate": 1.0,
              "beforeRecurrenceCount": 4,
              "afterRecurrenceCount": 0,
              "violationCount": 0,
              "handbookReadCount": 2,
              "observedSessions": 5,
              "lastHitAt": 1760000100000
            }
          ],
          "auditRecords": [
            {
              "id": "audit-distill-1",
              "ts": 1760000100000,
              "assetId": "asset-rule-1",
              "ruleId": "rule-force-push",
              "ruleTitle": "禁止直接 git push --force",
              "ruleKind": "hard_guard",
              "outcome": "blocked",
              "agentType": "codex",
              "projectName": "agentBuild",
              "toolName": "Bash",
              "target": "git push --force origin main",
              "detail": "命中 L3 门禁规则"
            }
          ]
        }
        """

        let updateJson = """
        {
          "type": "asset_candidates_update",
          "ts": 1760000200000,
          "assetCandidates": [],
          "distilledObservability": \(observabilityJson)
        }
        """
        let updateMessage = try JSONDecoder().decode(IpcServerMessage.self, from: Data(updateJson.utf8))
        guard case let .assetCandidatesUpdate(_, _, _, _, _, _, _, _, _, _, decodedUpdateObs, _, _) = updateMessage else {
            return XCTFail("Expected .assetCandidatesUpdate")
        }
        let updateObs = try XCTUnwrap(decodedUpdateObs)
        XCTAssertEqual(updateObs.summary.totalActive, 3)
        XCTAssertEqual(updateObs.summary.attentionCount, 1)
        XCTAssertEqual(updateObs.activeRules.first?.ruleKind, .hardGuard)
        XCTAssertEqual(updateObs.activeRules.first?.status, .effective)
        XCTAssertEqual(updateObs.activeRules.first?.recommendation, .keep)
        XCTAssertEqual(updateObs.auditRecords.first?.outcome, .blocked)

        let store = makeIsolatedStore()
        store.handle(updateMessage)
        XCTAssertEqual(store.distilledObservability, updateObs)
        XCTAssertEqual(store.activeDistilledRuleCount, 3)
        XCTAssertEqual(store.attentionDistilledRuleCount, 1)

        let snapshotJson = """
        {
          "type": "snapshot",
          "ts": 1760000300000,
          "sessions": [],
          "distilledObservability": {
            "generatedAt": 1760000300000,
            "summary": {
              "totalActive": 4,
              "hitRuleCount": 3,
              "effectiveCount": 2,
              "attentionCount": 2,
              "unnecessaryCount": 0,
              "totalAuditEvents30d": 18
            },
            "activeRules": [],
            "auditRecords": []
          }
        }
        """
        let snapshotMessage = try JSONDecoder().decode(IpcServerMessage.self, from: Data(snapshotJson.utf8))
        guard case let .snapshot(_, _, _, _, _, _, _, _, _, decodedSnapObs, _, _, _, _, _) = snapshotMessage else {
            return XCTFail("Expected .snapshot")
        }
        let snapObs = try XCTUnwrap(decodedSnapObs)
        XCTAssertEqual(snapObs.summary.totalActive, 4)
        XCTAssertEqual(snapObs.summary.attentionCount, 2)

        store.handle(snapshotMessage)
        XCTAssertEqual(store.activeDistilledRuleCount, 4)
        XCTAssertEqual(store.attentionDistilledRuleCount, 2)
    }

    func testDistillDisableAssetEncodesExpectedJsonAndUpdatesStoreOnAck() throws {
        let data = try JSONEncoder().encode(IpcClientMessage.distillDisableAsset(assetId: "asset-42"))
        let obj = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(obj["type"] as? String, "distill_disable_asset")
        XCTAssertEqual(obj["assetId"] as? String, "asset-42")

        let (store, recorder) = makeConnectedStore()
        defer { store.setConnectedRunningForTesting(false) }

        store.disableDistilledAsset(assetId: "asset-42")
        XCTAssertTrue(store.inFlightDisableAssetIds.contains("asset-42"))
        guard case let .distillDisableAsset(sentAssetId)? = recorder.snapshot().last else {
            return XCTFail("Expected .distillDisableAsset sent to daemon")
        }
        XCTAssertEqual(sentAssetId, "asset-42")

        store.handle(.ack(requestType: "distill_disable_asset", ok: true, detail: "已停用规则", ts: 100))
        XCTAssertTrue(store.inFlightDisableAssetIds.isEmpty)
        XCTAssertEqual(store.toastMessage, "已停用规则")
    }

    func testAiDistillScanSurvivesIntermediateAssetCandidatesUpdateAndTracksPendingMore() {
        let (store, _) = makeConnectedStore()
        defer { store.setConnectedRunningForTesting(false) }

        store.triggerDistillScanNow(includeSemanticJudge: true)
        XCTAssertTrue(store.isDistillScanning)
        XCTAssertTrue(store.isAiDistillRunning)

        // 中间快照到达时不应提前打断 AI 提炼 loading 态
        store.applyAssetCandidatesUpdate(
            [],
            idleBudgetStatus: DistillIdleBudgetStatus(
                usedToday: 2,
                dailyLimit: 15,
                dateKey: "2026-12-11",
                hasLlmConfigured: true,
                pendingSemanticCount: 5
            )
        )
        XCTAssertTrue(store.isDistillScanning)
        XCTAssertTrue(store.isAiDistillRunning)

        // 仅当 distill_scan_now 的 ack 到达时结束，并记录是否仍有剩余未提炼条目
        store.handle(.ack(requestType: "distill_scan_now", ok: true, detail: "本轮 AI 提炼完成", ts: 200))
        XCTAssertFalse(store.isDistillScanning)
        XCTAssertFalse(store.isAiDistillRunning)
        XCTAssertTrue(store.hasMoreAiDistillPendingAfterLastRun)

        // 当 pendingSemanticCount 归零后，hasMoreAiDistillPendingAfterLastRun 自动清零
        store.applyAssetCandidatesUpdate(
            [],
            idleBudgetStatus: DistillIdleBudgetStatus(
                usedToday: 3,
                dailyLimit: 15,
                dateKey: "2026-12-11",
                hasLlmConfigured: true,
                pendingSemanticCount: 0
            )
        )
        XCTAssertFalse(store.hasMoreAiDistillPendingAfterLastRun)
    }

    func testApprovalAuditFilterRetainsPolicyConfirmUnderDenyOrBlock() {
        let records = [
            ApprovalAuditRecord(id: "r-confirm", ts: 1, agentType: "codex", projectName: "p", cwd: "/tmp", toolName: "Bash", headline: "确认", outcome: .policyConfirm),
            ApprovalAuditRecord(id: "r-block", ts: 2, agentType: "codex", projectName: "p", cwd: "/tmp", toolName: "Bash", headline: "拦截", outcome: .policyBlock),
            ApprovalAuditRecord(id: "r-deny", ts: 3, agentType: "codex", projectName: "p", cwd: "/tmp", toolName: "Bash", headline: "拒绝", outcome: .deny),
            ApprovalAuditRecord(id: "r-deny-rule", ts: 4, agentType: "codex", projectName: "p", cwd: "/tmp", toolName: "Bash", headline: "拒绝并加规则", outcome: .denyAndRule),
            ApprovalAuditRecord(id: "r-allow", ts: 5, agentType: "codex", projectName: "p", cwd: "/tmp", toolName: "Bash", headline: "放行", outcome: .allow),
            ApprovalAuditRecord(id: "r-timeout", ts: 6, agentType: "codex", projectName: "p", cwd: "/tmp", toolName: "Bash", headline: "超时", outcome: .timeout),
        ]

        let filtered = ApprovalAuditFilter.filter(
            records: records,
            riskFilter: .all,
            outcomeFilter: .denyOrBlock
        )
        XCTAssertEqual(Set(filtered.map(\.id)), Set(["r-confirm", "r-block", "r-deny", "r-deny-rule"]))
    }

    func testExperienceDistillViewRendersL2SkillCandidateAndSixDetectorPolicy() throws {
        XCTAssertEqual(
            ExperienceCapabilityFilter.allCases,
            [.all, .hardGuard, .skill, .ruleHandbook]
        )
        XCTAssertEqual(ExperienceCapabilityFilter.skill.title, "工作流 Skill")
        XCTAssertEqual(ExperienceCapabilityFilter.skill.dotColor, PulsePalette.sky)

        XCTAssertFalse(DistillPolicyConfig.default.autoL2ScriptsEnabled)
        XCTAssertEqual(DistillPolicyConfig.defaultEnabledDetectors["workflow_skill"], false)
        XCTAssertTrue(DistillPolicyConfig.allDetectorIds.contains("workflow_skill"))
        XCTAssertEqual(DistillPolicyConfig.allDetectorIds.count, 6)

        // 旧 daemon 未下发 workflow_skill 时，缺省回退到 autoL2ScriptsEnabled（默认 false）
        let legacyDisabledJson = #"{"enabledDetectors":{"approval_reject_exact":true}}"#
        let legacyDisabled = try JSONDecoder().decode(DistillPolicyConfig.self, from: Data(legacyDisabledJson.utf8))
        XCTAssertFalse(legacyDisabled.isDetectorEnabled("workflow_skill"))

        let legacyEnabledJson = #"{"enabledDetectors":{"approval_reject_exact":true},"autoL2ScriptsEnabled":true}"#
        let legacyEnabled = try JSONDecoder().decode(DistillPolicyConfig.self, from: Data(legacyEnabledJson.utf8))
        XCTAssertTrue(legacyEnabled.isDetectorEnabled("workflow_skill"))

        XCTAssertEqual(ExperienceDistillView.detectorItems.count, 6)
        XCTAssertEqual(ExperienceDistillView.detectorDisplayName(for: "workflow_skill"), "高频多步工作流")
        let workflowSkillDescription = ExperienceDistillView.detectorItems.first(where: { $0.id == "workflow_skill" })?.description ?? ""
        XCTAssertTrue(workflowSkillDescription.contains("工作流 Skill"))
        XCTAssertTrue(workflowSkillDescription.contains("不会默认硬拦截"))
        XCTAssertTrue(workflowSkillDescription.contains("默认关闭"))

        XCTAssertEqual(
            ExperienceDistillView.aiReviewButtonTitle(for: .l2Skill, isLoading: false, hasReview: false),
            "AI 润色"
        )
        XCTAssertEqual(
            ExperienceDistillView.aiReviewButtonTitle(for: .l2Skill, isLoading: true, hasReview: false),
            "润色中…"
        )
        XCTAssertEqual(
            ExperienceDistillView.aiReviewButtonTitle(for: .l2Skill, isLoading: false, hasReview: true),
            "重新润色"
        )
        XCTAssertEqual(
            ExperienceDistillView.aiReviewButtonTitle(for: .l2Skill, isLoading: true, hasReview: true),
            "润色中…"
        )
        XCTAssertEqual(
            ExperienceDistillView.aiReviewButtonTitle(for: .l3Hook, isLoading: false, hasReview: false),
            "AI 解读"
        )
        XCTAssertEqual(
            ExperienceDistillView.aiReviewButtonTitle(for: .l1Rule, isLoading: false, hasReview: false),
            "AI 解读"
        )
        XCTAssertEqual(
            ExperienceDistillView.aiReviewButtonTitle(for: .l3Hook, isLoading: true, hasReview: false),
            "AI 解读中…"
        )
        XCTAssertEqual(
            ExperienceDistillView.aiReviewButtonTitle(for: .l1Rule, isLoading: false, hasReview: true),
            "重新解读"
        )
        XCTAssertEqual(
            ExperienceCandidateRow.aiReviewButtonTooltip(for: .l2Skill, hasReview: false),
            "按需调用模型润色这条工作流 Skill 的触发条件、适用场景与失败排查说明（不会改动命令步骤，不自动消耗 Token）"
        )
        XCTAssertEqual(
            ExperienceCandidateRow.aiReviewRetryButtonTitle(for: .l2Skill),
            "重试 AI 润色"
        )
        XCTAssertEqual(
            ExperienceCandidateRow.aiReviewRetryButtonTitle(for: .l3Hook),
            "重试 AI 解读"
        )

        let skillTogglePatch = ExperienceDistillView.buildDetectorTogglePatch(
            detectorId: "workflow_skill",
            nextValue: false,
            currentDetectors: DistillPolicyConfig.defaultEnabledDetectors
        )
        XCTAssertEqual(skillTogglePatch.enabledDetectors?["workflow_skill"], false)
        XCTAssertEqual(skillTogglePatch.autoL2ScriptsEnabled, false)

        let hardGuardCandidate = AssetCandidate(
            id: "cand-l3-1",
            fingerprint: "fp-l3-1",
            source: .verdictCluster,
            tier: .repoRule,
            exportKind: .l3Hook,
            scope: "global",
            projectName: "global",
            categoryLabel: "硬拦截",
            title: "禁止强推主干",
            draftContent: #"{"kind":"commandGuard","rule":{"id":"no-force","action":"deny","pattern":"git\\s+push\\s+--force","reason":"禁止强推"}}"#,
            targetPath: "/Users/dev/.vigil/rules.json",
            displayTargetPath: "~/.vigil/rules.json",
            canWrite: true,
            hitCount: 2,
            distinctSessionCount: 1,
            confidence: 0.95
        )
        let skillCandidate = AssetCandidate(
            id: "cand-skill-1",
            fingerprint: "fp-skill-1",
            source: .verdictCluster,
            tier: .repoRule,
            exportKind: .l2Skill,
            scope: "project",
            projectName: "agentBuild",
            projectCwd: "/Users/dev/agentBuild",
            categoryLabel: "技能",
            title: "一键跑 macOS 类型与单测验证",
            draftContent: "#!/usr/bin/env bash\nset -euo pipefail\ncd macos && swift test\n",
            targetPath: "/Users/dev/.vigil/skills/macos-verify/run.sh",
            displayTargetPath: "~/.vigil/skills/macos-verify/run.sh",
            writeMode: .create,
            previewDiff: "+ cd macos && swift test",
            canWrite: true,
            hitCount: 4,
            distinctSessionCount: 3,
            confidence: 0.94,
            latestAt: 1_760_000_004_000,
            detectorId: "workflow_skill",
            detectorLabel: "高频多步工作流"
        )
        let ruleCandidate = AssetCandidate(
            id: "cand-rule-1",
            fingerprint: "fp-rule-1",
            source: .verdictCluster,
            tier: .repoRule,
            exportKind: .l1Rule,
            scope: "project",
            projectName: "agentBuild",
            projectCwd: "/Users/dev/agentBuild",
            categoryLabel: "规矩",
            title: "修改界面前先检查渲染红线",
            draftContent: "- 严禁使用 blur 或 compositingGroup",
            targetPath: "/Users/dev/.vigil/handbook/projects/agentBuild/ui.md",
            displayTargetPath: "~/.vigil/handbook/projects/agentBuild/ui.md",
            canWrite: true,
            hitCount: 2,
            distinctSessionCount: 2,
            confidence: 0.91
        )

        XCTAssertTrue(ExperienceCapabilityFilter.skill.matches(skillCandidate))
        XCTAssertFalse(ExperienceCapabilityFilter.hardGuard.matches(skillCandidate))
        XCTAssertFalse(ExperienceCapabilityFilter.ruleHandbook.matches(skillCandidate))
        XCTAssertTrue(ExperienceCapabilityFilter.hardGuard.matches(hardGuardCandidate))
        XCTAssertTrue(ExperienceCapabilityFilter.ruleHandbook.matches(ruleCandidate))

        let store = makeIsolatedStore()
        store.applyAssetCandidatesUpdate([hardGuardCandidate, skillCandidate, ruleCandidate])

        let listWithPolicyPanel = ExperienceDistillView(
            store: store,
            initialShowPolicyPanel: true,
            initialShowAdvancedSourceToggles: true
        )
        .padding(24)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let listRenderer = ImageRenderer(content: listWithPolicyPanel)
        listRenderer.scale = 1.0
        XCTAssertNotNil(listRenderer.cgImage)

        let collapsedSkillRow = ExperienceCandidateRow(
            store: store,
            candidate: skillCandidate,
            isExpanded: false,
            onToggle: {}
        )
        .padding(16)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let collapsedRenderer = ImageRenderer(content: collapsedSkillRow)
        collapsedRenderer.scale = 1.0
        XCTAssertNotNil(collapsedRenderer.cgImage)

        let expandedSkillRow = ExperienceCandidateRow(
            store: store,
            candidate: skillCandidate,
            isExpanded: true,
            onToggle: {}
        )
        .padding(16)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let expandedRenderer = ImageRenderer(content: expandedSkillRow)
        expandedRenderer.scale = 1.0
        XCTAssertNotNil(expandedRenderer.cgImage)
    }

    func testFreshCandidatePartitioningTimestampFormattingAndOffscreenRendering() throws {
        let baseNowMs = 1_760_000_000_000.0
        let oldCandidate = AssetCandidate(
            id: "cand-old",
            fingerprint: "fp-old",
            exportKind: .l1Rule,
            scope: "project",
            projectName: "agentBuild",
            title: "存量文本提示",
            draftContent: "- old",
            targetPath: "/tmp/AGENTS.md",
            displayTargetPath: "AGENTS.md",
            latestAt: baseNowMs - 86_400_000 * 3
        )
        let freshEarlier = AssetCandidate(
            id: "cand-fresh-1",
            fingerprint: "fp-fresh-1",
            exportKind: .l1Rule,
            scope: "project",
            projectName: "agentBuild",
            title: "较早一条新规则",
            draftContent: "- fresh 1",
            targetPath: "/tmp/AGENTS.md",
            displayTargetPath: "AGENTS.md",
            latestAt: baseNowMs - 5 * 60_000
        )
        let freshNewest = AssetCandidate(
            id: "cand-fresh-2",
            fingerprint: "fp-fresh-2",
            exportKind: .l3Hook,
            scope: "global",
            projectName: "global",
            title: "最新一条新拦截",
            draftContent: #"{"kind":"commandGuard","rule":{"id":"fresh","action":"deny","pattern":"rm -rf /","reason":"危险"}}"#,
            targetPath: "/tmp/rules.json",
            displayTargetPath: "~/.vigil/rules.json",
            latestAt: baseNowMs - 30_000
        )
        let oldCandidateSecond = AssetCandidate(
            id: "cand-old-2",
            fingerprint: "fp-old-2",
            exportKind: .l2Skill,
            scope: "project",
            projectName: "agentBuild",
            title: "存量工作流 Skill",
            draftContent: "echo ok",
            targetPath: "/tmp/run.sh",
            displayTargetPath: "~/.vigil/skills/run.sh",
            latestAt: baseNowMs - 7_200_000
        )

        let partitioned = ExperienceDistillView.partitionFreshAndRegularCandidates(
            [oldCandidate, freshEarlier, oldCandidateSecond, freshNewest],
            freshIds: Set(["cand-fresh-1", "cand-fresh-2"])
        )
        XCTAssertEqual(partitioned.fresh.map(\.id), ["cand-fresh-2", "cand-fresh-1"])
        XCTAssertEqual(partitioned.regular.map(\.id), ["cand-old", "cand-old-2"])

        XCTAssertNil(ExperienceDistillView.formatFreshTimestamp(0, nowMs: baseNowMs))
        XCTAssertEqual(ExperienceDistillView.formatFreshTimestamp(baseNowMs - 30_000, nowMs: baseNowMs), "刚刚")
        XCTAssertEqual(ExperienceDistillView.formatFreshTimestamp(baseNowMs - 15 * 60_000, nowMs: baseNowMs), "15 分钟前")
        let calendar = Calendar.current
        let noonToday = calendar.date(bySettingHour: 15, minute: 0, second: 0, of: Date()) ?? Date()
        let todayNowMs = noonToday.timeIntervalSince1970 * 1000
        let sameDayEarlierMs = todayNowMs - 2 * 60 * 60_000
        let sameDayLabel = ExperienceDistillView.formatFreshTimestamp(sameDayEarlierMs, nowMs: todayNowMs)
        XCTAssertNotNil(sameDayLabel)
        XCTAssertTrue(sameDayLabel?.contains(":") == true)
        let multiDayAgoMs = todayNowMs - 3 * 86_400_000
        let olderDateLabel = ExperienceDistillView.formatFreshTimestamp(multiDayAgoMs, nowMs: todayNowMs)
        XCTAssertNotNil(olderDateLabel)
        XCTAssertTrue(olderDateLabel?.contains("-") == true)

        let store = makeIsolatedStore()
        store.applyAssetCandidatesUpdate(
            [oldCandidate, freshEarlier, freshNewest, oldCandidateSecond],
            unreadCandidateCount: 2,
            unreadCandidateIds: ["cand-fresh-1", "cand-fresh-2"]
        )

        // 无复盘项目时，ExperienceDistillView 直接渲染「刚刚沉淀 · 2 条新」置顶分组与高亮行
        let freshListView = ExperienceDistillView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let freshListRenderer = ImageRenderer(content: freshListView)
        freshListRenderer.scale = 1.0
        XCTAssertNotNil(freshListRenderer.cgImage)

        // 带未读数的 ProjectRetrospectiveView 可正常渲染「+2 新」入口胶囊
        let retroStore = makeIsolatedStore()
        retroStore.applyAssetCandidatesUpdate(
            [oldCandidate, freshEarlier, freshNewest, oldCandidateSecond],
            unreadCandidateCount: 2,
            unreadCandidateIds: ["cand-fresh-1", "cand-fresh-2"]
        )
        let retroSnapshot = ProjectRetrospectiveSnapshot(
            projects: [
                RetrospectiveProjectSummary(
                    projectKey: "proj-1",
                    projectName: "agentBuild",
                    projectCwd: "/Users/dev/agentBuild",
                    sessionCount: 3,
                    debugEpisodeCount: 2,
                    correctionCount: 1,
                    pendingItemCount: 0,
                    adoptedItemCount: 0
                )
            ],
            reportsByProjectKey: [:]
        )
        retroStore.handle(.retrospectiveSnapshot(
            snapshot: retroSnapshot,
            lastActionMessage: nil,
            lastActionOk: nil,
            lastAdoptedAssetId: nil,
            ts: baseNowMs
        ))
        XCTAssertEqual(retroStore.unreadDistillCandidateCount, 2)
        let retroView = ProjectRetrospectiveView(
            store: retroStore,
            autoCaptureCount: 4,
            onOpenAutoCapture: {}
        )
        .padding(24)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)
        let retroRenderer = ImageRenderer(content: retroView)
        retroRenderer.scale = 1.0
        XCTAssertNotNil(retroRenderer.cgImage)

        // 标记已读后进入 highlightedFreshCandidateIds 状态仍可高亮渲染
        store.markDistillCandidatesSeen()
        XCTAssertEqual(store.unreadDistillCandidateCount, 0)
        XCTAssertEqual(store.highlightedFreshCandidateIds, Set(["cand-fresh-1", "cand-fresh-2"]))

        let expandedFreshRow = ExperienceCandidateRow(
            store: store,
            candidate: freshNewest,
            isExpanded: true,
            isFresh: true,
            onToggle: {}
        )
        .padding(16)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)
        let freshRowRenderer = ImageRenderer(content: expandedFreshRow)
        freshRowRenderer.scale = 1.0
        XCTAssertNotNil(freshRowRenderer.cgImage)
    }

    func testHarnessWorkshopRetrospectiveSectionTitleSummaryAnchorAndNoMaintenanceLabel() throws {
        let testFileURL = URL(fileURLWithPath: #filePath)
        let macosRootURL = testFileURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let workshopFileURL = macosRootURL
            .appendingPathComponent("Sources")
            .appendingPathComponent("AgentPulseNotch")
            .appendingPathComponent("Views")
            .appendingPathComponent("Settings")
            .appendingPathComponent("HarnessWorkshopView.swift")
        let workshopSource = try String(contentsOf: workshopFileURL, encoding: .utf8)

        XCTAssertFalse(workshopSource.contains("仅维护"))
        XCTAssertFalse(workshopSource.contains("retrospectiveCollapsibleSection"))
        XCTAssertFalse(workshopSource.contains("softHabitsCollapsibleSection"))

        let store = makeIsolatedStore()
        let nav = SettingsNavigationModel(initialTab: .savingsAndCleanup, initialWorkshopSubtab: .rulesAndCleanup)
        let view = HarnessWorkshopView(
            store: store,
            navigation: nav,
            initialRetrospectiveExpanded: true
        )
        .padding(24)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 1.0
        XCTAssertNotNil(renderer.cgImage)
    }

    func testByProjectGroupingSortingPrefixStrippingAndOffscreenRendering() throws {
        // 1) 验证 groupCandidatesByProject：活跃项目置顶 -> 其余按条数降序 -> 全局排最后，且组内 l3Hook -> l2Skill -> l1Rule 稳定排序
        let globalHook = AssetCandidate(
            id: "grp-global-l3",
            fingerprint: "fp-grp-global-l3",
            exportKind: .l3Hook,
            scope: "global",
            projectName: "global",
            title: "禁止直接清理根目录",
            draftContent: #"{"kind":"commandGuard","rule":{"id":"g-1","action":"deny","pattern":"rm\\s+-rf\\s+/"}}"#,
            targetPath: "/tmp/rules.json",
            displayTargetPath: "~/.vigil/rules.json"
        )
        let globalRule = AssetCandidate(
            id: "grp-global-l1",
            fingerprint: "fp-grp-global-l1",
            exportKind: .l1Rule,
            scope: "project",
            projectName: "   ",
            title: "空白项目名归入全局通用",
            draftContent: "- 空白项目名应归入全局",
            targetPath: "/tmp/global.md",
            displayTargetPath: "~/.vigil/handbook/global.md"
        )
        let activeRule = AssetCandidate(
            id: "grp-active-l1",
            fingerprint: "fp-grp-active-l1",
            exportKind: .l1Rule,
            scope: "project",
            projectName: "agentBuild",
            title: "agentBuild · 修改后运行校验",
            draftContent: "- npm run typecheck",
            targetPath: "/tmp/a1.md",
            displayTargetPath: "~/.vigil/handbook/projects/agentBuild/a1.md"
        )
        let activeHook = AssetCandidate(
            id: "grp-active-l3",
            fingerprint: "fp-grp-active-l3",
            exportKind: .l3Hook,
            scope: "project",
            projectName: "agentBuild",
            title: "拦截危险推主干",
            draftContent: #"{"kind":"commandGuard","rule":{"id":"a-1","action":"deny","pattern":"git\\s+push\\s+--force"}}"#,
            targetPath: "/tmp/rules.json",
            displayTargetPath: "~/.vigil/rules.json"
        )
        let glanceRule1 = AssetCandidate(
            id: "grp-glance-l1-a",
            fingerprint: "fp-grp-glance-l1-a",
            exportKind: .l1Rule,
            scope: "project",
            projectName: "glance",
            title: "glance · 第一条文本规范",
            draftContent: "- rule a",
            targetPath: "/tmp/g1.md",
            displayTargetPath: "~/.vigil/handbook/projects/glance/g1.md"
        )
        let glanceSkill = AssetCandidate(
            id: "grp-glance-l2",
            fingerprint: "fp-grp-glance-l2",
            exportKind: .l2Skill,
            scope: "project",
            projectName: "glance",
            title: "glance · 多步脚本工作流 (6 步)",
            draftContent: "#!/usr/bin/env bash\necho ok",
            targetPath: "/tmp/run.sh",
            displayTargetPath: "~/.vigil/skills/glance/run.sh"
        )
        let glanceRule2 = AssetCandidate(
            id: "grp-glance-l1-b",
            fingerprint: "fp-grp-glance-l1-b",
            exportKind: .featureBrief,
            scope: "project",
            projectName: "glance",
            title: "glance·第二条手册",
            draftContent: "- rule b",
            targetPath: "/tmp/g2.md",
            displayTargetPath: "~/.vigil/handbook/projects/glance/g2.md"
        )
        let glanceHook = AssetCandidate(
            id: "grp-glance-l3",
            fingerprint: "fp-grp-glance-l3",
            exportKind: .l3Hook,
            scope: "project",
            projectName: "glance",
            title: "拦截 glance 误操作",
            draftContent: #"{"kind":"commandGuard","rule":{"id":"gl-1","action":"deny","pattern":"rm\\s+-rf"}}"#,
            targetPath: "/tmp/rules.json",
            displayTargetPath: "~/.vigil/rules.json"
        )
        let alphaRule = AssetCandidate(
            id: "grp-alpha-l1",
            fingerprint: "fp-grp-alpha-l1",
            exportKind: .l1Rule,
            scope: "project",
            projectName: "alpha",
            title: "alpha 规范",
            draftContent: "- alpha",
            targetPath: "/tmp/alpha.md",
            displayTargetPath: "~/.vigil/handbook/projects/alpha/alpha.md"
        )

        let groups = ExperienceDistillView.groupCandidatesByProject(
            [globalRule, globalHook, activeRule, glanceRule1, glanceSkill, glanceRule2, glanceHook, activeHook, alphaRule],
            activeProjectName: "agentBuild"
        )

        XCTAssertEqual(groups.map(\.id), ["agentBuild", "glance", "alpha", "global"])
        XCTAssertTrue(groups[0].isActiveWorkspace)
        XCTAssertFalse(groups[0].isGlobal)
        XCTAssertEqual(groups[0].isolationHint, "启用后仅在 agentBuild 生效 · 不污染其他项目")
        XCTAssertEqual(groups[0].candidates.map(\.id), ["grp-active-l3", "grp-active-l1"])

        XCTAssertFalse(groups[1].isActiveWorkspace)
        XCTAssertEqual(groups[1].candidates.map(\.id), ["grp-glance-l3", "grp-glance-l2", "grp-glance-l1-a", "grp-glance-l1-b"])

        XCTAssertEqual(groups[2].candidates.map(\.id), ["grp-alpha-l1"])

        XCTAssertTrue(groups[3].isGlobal)
        XCTAssertFalse(groups[3].isActiveWorkspace)
        XCTAssertEqual(groups[3].title, "全局通用")
        XCTAssertEqual(groups[3].isolationHint, "跨项目通用 · 启用后对所有项目生效")
        XCTAssertEqual(groups[3].candidates.map(\.id), ["grp-global-l3", "grp-global-l1"])

        // 2) 验证 displayTitle(_:strippingProjectPrefix:) 前缀去重与边界保护
        XCTAssertEqual(
            ExperienceDistillView.displayTitle("glance · 多步脚本工作流 (6 步)", strippingProjectPrefix: "glance"),
            "多步脚本工作流 (6 步)"
        )
        XCTAssertEqual(
            ExperienceDistillView.displayTitle("GLANCE · 多步脚本工作流 (6 步)", strippingProjectPrefix: "glance"),
            "多步脚本工作流 (6 步)"
        )
        XCTAssertEqual(
            ExperienceDistillView.displayTitle("glance·多步脚本工作流", strippingProjectPrefix: "glance"),
            "多步脚本工作流"
        )
        XCTAssertEqual(
            ExperienceDistillView.displayTitle("honour · 多步脚本工作流 (6 步)", strippingProjectPrefix: "glance"),
            "honour · 多步脚本工作流 (6 步)"
        )
        XCTAssertEqual(
            ExperienceDistillView.displayTitle("glance · 多步脚本工作流 (6 步)", strippingProjectPrefix: nil),
            "glance · 多步脚本工作流 (6 步)"
        )
        XCTAssertEqual(
            ExperienceDistillView.displayTitle("glance · ab", strippingProjectPrefix: "glance"),
            "glance · ab"
        )
        XCTAssertEqual(
            ExperienceDistillView.displayTitle("glancePro · 多步脚本工作流", strippingProjectPrefix: "glance"),
            "glancePro · 多步脚本工作流"
        )

        // 3) 多项目 + 全局混合列表与单项目隔离态离屏渲染（含 fresh 与常规分组、展开与收起卡片）
        let store = makeIsolatedStore()
        store.applyAssetCandidatesUpdate(
            [globalHook, activeRule, glanceSkill, glanceRule1, glanceHook],
            unreadCandidateCount: 1,
            unreadCandidateIds: [activeRule.id]
        )

        let allProjectsView = ExperienceDistillView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let allProjectsRenderer = ImageRenderer(content: allProjectsView)
        allProjectsRenderer.scale = 1.0
        XCTAssertNotNil(allProjectsRenderer.cgImage)

        store.selectAssetScope("glance")
        let singleProjectView = ExperienceDistillView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let singleProjectRenderer = ImageRenderer(content: singleProjectView)
        singleProjectRenderer.scale = 1.0
        XCTAssertNotNil(singleProjectRenderer.cgImage)

        store.selectAssetScope("global")
        let globalScopeView = ExperienceDistillView(store: store)
            .padding(24)
            .frame(width: 780, alignment: .topLeading)
            .background(VigilSettingsTheme.contentBackground)
            .environment(\.colorScheme, .dark)
        let globalScopeRenderer = ImageRenderer(content: globalScopeView)
        globalScopeRenderer.scale = 1.0
        XCTAssertNotNil(globalScopeRenderer.cgImage)

        let groupedCollapsedRow = ExperienceCandidateRow(
            store: store,
            candidate: glanceSkill,
            isExpanded: false,
            isGroupedUnderProject: true,
            groupedProjectName: "glance",
            onToggle: {}
        )
        .padding(16)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)
        let groupedCollapsedRenderer = ImageRenderer(content: groupedCollapsedRow)
        groupedCollapsedRenderer.scale = 1.0
        XCTAssertNotNil(groupedCollapsedRenderer.cgImage)

        let groupedExpandedRow = ExperienceCandidateRow(
            store: store,
            candidate: glanceSkill,
            isExpanded: true,
            isGroupedUnderProject: true,
            groupedProjectName: "glance",
            onToggle: {}
        )
        .padding(16)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)
        let groupedExpandedRenderer = ImageRenderer(content: groupedExpandedRow)
        groupedExpandedRenderer.scale = 1.0
        XCTAssertNotNil(groupedExpandedRenderer.cgImage)

        let ungroupedFreshRow = ExperienceCandidateRow(
            store: store,
            candidate: globalHook,
            isExpanded: true,
            isFresh: true,
            isGroupedUnderProject: false,
            groupedProjectName: nil,
            onToggle: {}
        )
        .padding(16)
        .frame(width: 780, alignment: .topLeading)
        .background(VigilSettingsTheme.contentBackground)
        .environment(\.colorScheme, .dark)
        let ungroupedFreshRenderer = ImageRenderer(content: ungroupedFreshRow)
        ungroupedFreshRenderer.scale = 1.0
        XCTAssertNotNil(ungroupedFreshRenderer.cgImage)
    }

    func testGroupCandidatesByProjectPreferredGroupOrderPreservesLockedOrder() {
        func makeCandidate(id: String, project: String, scope: String = "project") -> AssetCandidate {
            AssetCandidate(
                id: id,
                fingerprint: "fp-\(id)",
                exportKind: .l1Rule,
                scope: scope,
                projectName: project,
                title: "\(project) · \(id)",
                draftContent: "- \(id)",
                targetPath: "/tmp/\(id).md",
                displayTargetPath: "~/.vigil/handbook/\(id).md"
            )
        }

        // 初始：projA (6 条) > projB (5 条) > global (1 条)
        let projAInitial = (1...6).map { makeCandidate(id: "a-\($0)", project: "projA") }
        let projBInitial = (1...5).map { makeCandidate(id: "b-\($0)", project: "projB") }
        let globalInitial = [makeCandidate(id: "g-1", project: "global", scope: "global")]

        let initialGroups = ExperienceDistillView.groupCandidatesByProject(
            projAInitial + projBInitial + globalInitial
        )
        let lockedOrder = initialGroups.map(\.id)
        XCTAssertEqual(lockedOrder, ["projA", "projB", "global"])

        // 启用两条后 projA 降为 4 条（低于 projB 的 5 条）：
        // 1) 未传 preferredGroupOrder 时维持默认按条数降序
        let projAAfter = Array(projAInitial.dropFirst(2))
        let naturalAfter = ExperienceDistillView.groupCandidatesByProject(
            projAAfter + projBInitial + globalInitial
        )
        XCTAssertEqual(naturalAfter.map(\.id), ["projB", "projA", "global"])

        // 2) 传入 lockedOrder 时保持 projA 在 projB 之上，防止组间重排跳动
        let lockedAfter = ExperienceDistillView.groupCandidatesByProject(
            projAAfter + projBInitial + globalInitial,
            preferredGroupOrder: lockedOrder
        )
        XCTAssertEqual(lockedAfter.map(\.id), ["projA", "projB", "global"])
        XCTAssertEqual(lockedAfter[0].candidates.count, 4)
        XCTAssertEqual(lockedAfter[1].candidates.count, 5)

        // 3) 新增未知项目组按自然顺序追加在已锁定项目之后、global 之前；清空的组自动消失
        let projNewSmall = [makeCandidate(id: "new-s-1", project: "projNewSmall")]
        let projNewBig = (1...3).map { makeCandidate(id: "new-b-\($0)", project: "projNewBig") }
        let withNewAndEmpty = ExperienceDistillView.groupCandidatesByProject(
            projAAfter + projNewSmall + projNewBig + globalInitial,
            preferredGroupOrder: lockedOrder
        )
        XCTAssertEqual(withNewAndEmpty.map(\.id), ["projA", "projNewBig", "projNewSmall", "global"])

        // 4) 若 global 在 lockedOrder 中被显式锁定在非全局项目之前，仍遵守锁定顺序且保持全局排尾给新组以外的严格弱序
        let explicitGlobalFirst = ExperienceDistillView.groupCandidatesByProject(
            projAAfter + projBInitial + projNewSmall + globalInitial,
            preferredGroupOrder: ["global", "projA", "projB"]
        )
        XCTAssertEqual(explicitGlobalFirst.map(\.id), ["global", "projA", "projB", "projNewSmall"])
    }

    func testExpandedBriefSummaryNeverExposesSourceDigestHash() throws {
        let localCandidate = AssetCandidate(
            id: "cand-local-digest",
            fingerprint: "fp-local-digest",
            projectName: "agentBuild",
            title: "拒绝危险命令",
            draftContent: "- deny dangerous cmd",
            targetPath: "/tmp/local.md",
            displayTargetPath: "~/.vigil/handbook/local.md",
            hitCount: 2,
            distinctSessionCount: 2,
            sourceDigest: "f99d44a4650c38c1",
            detectorId: "approval_reject_exact"
        )
        let localSummary = try XCTUnwrap(ExperienceDistillView.expandedBriefSummary(for: localCandidate))
        XCTAssertFalse(localSummary.contains("f99d44a4650c38c1"))
        XCTAssertTrue(localSummary.contains("命中 2 次"))
        XCTAssertTrue(localSummary.contains("跨 2 个会话"))
        XCTAssertTrue(localSummary.contains("审批弹窗里拒绝的命令"))

        let semanticCandidate = AssetCandidate(
            id: "cand-semantic-digest",
            fingerprint: "fp-semantic-digest",
            projectName: "agentBuild",
            title: "偏好简洁回复",
            draftContent: "- keep replies concise",
            targetPath: "/tmp/semantic.md",
            displayTargetPath: "~/.vigil/handbook/semantic.md",
            hitCount: 1,
            distinctSessionCount: 1,
            sourceDigest: "deadbeef01234567",
            detectorId: "semantic_correction"
        )
        let semanticSummary = try XCTUnwrap(ExperienceDistillView.expandedBriefSummary(for: semanticCandidate))
        XCTAssertFalse(semanticSummary.contains("deadbeef01234567"))
        XCTAssertTrue(semanticSummary.contains("命中 1 次"))
        XCTAssertTrue(semanticSummary.contains("AI 对话提取"))

        let viewURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/AgentPulseNotch/Views/Settings/ExperienceDistillView.swift")
        let source = try String(contentsOf: viewURL, encoding: .utf8)
        XCTAssertFalse(source.contains("let briefSummary = candidate.sourceDigest"))
        XCTAssertNil(
            source.range(of: #"Text\([^)]*sourceDigest"#, options: .regularExpression),
            "ExperienceDistillView.swift 不得将 candidate.sourceDigest 直接传给 Text(...)"
        )
    }
}
