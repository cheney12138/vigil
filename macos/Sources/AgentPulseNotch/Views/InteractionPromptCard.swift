import ApplicationServices
import SwiftUI

// ============================================================================
// InteractionPromptCard — 灵动岛里的「就地交互」卡
// ----------------------------------------------------------------------------
// Agent 需要用户确认命令或做单选/多选问答时，直接钉在展开态抽屉顶部就地处理：
//   - 所有选项文案与命令/原因 100% 完整展示（不截断、不依赖 hover tooltip）；
//   - 克制深色原生卡片层级（中性底色 + 细描边 + 原生单选圆环/复选框）；
//   - 多题与多条请求共用右上角紧凑翻页器。
//
// macOS 26 渲染红线：本文件严禁使用 `.blur(...)` 与 `.compositingGroup()`；
// Logo 保持静态（`isProcessing: false`）。
// ============================================================================

struct InteractionPromptCard: View {
    let store: PulseStore
    let requests: [InteractionRequest]
    var remoteNotified: InteractionRemoteNotifiedPayload? = nil

    /// 用户手动翻到的那一条（nil = 用默认排序的第一条）。
    @State private var selectedRequestId: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    // MARK: - 排队口径

    /// 已过期的请求不再展示（僵尸卡片绝不能长期占着岛体）。
    private var aliveRequests: [InteractionRequest] {
        requests.filter { !$0.isExpired() }
    }

    /// 当前选中项目的请求优先（用户正在盯的项目最该先处理），其余按到达顺序排在后面。
    private var orderedRequests: [InteractionRequest] {
        let alive = aliveRequests
        guard let workspace = store.selectedWorkspace else { return alive }
        let mine = alive.filter { Self.belongs($0, to: workspace) }
        let others = alive.filter { !Self.belongs($0, to: workspace) }
        return mine + others
    }

    private static func belongs(_ request: InteractionRequest, to workspace: WorkspaceSummary) -> Bool {
        PulseStore.interaction(request, belongsTo: workspace)
    }

    private func resolvedIndex(in list: [InteractionRequest]) -> Int? {
        guard !list.isEmpty else { return nil }
        let preferred = selectedRequestId ?? store.focusedInteractionRequestId
        if let preferred,
           let index = list.firstIndex(where: { $0.requestId == preferred }) {
            return index
        }
        return 0
    }

    // MARK: - Body

    var body: some View {
        let list = orderedRequests
        if let index = resolvedIndex(in: list) {
            let request = list[index]
            let resolvedRemoteNotified = remoteNotified ?? store.remoteNotifiedByRequestId[request.requestId]
            InteractionCardBody(
                store: store,
                request: request,
                remoteNotified: resolvedRemoteNotified,
                position: index + 1,
                total: list.count,
                onStep: { delta in step(delta, in: list, from: index) }
            )
            // 请求切换时整体重置卡内态（选中项 / 补充输入 / 题目游标 / 自适应测量高度）。
            .id(request.requestId)
        }
    }

    private func step(_ delta: Int, in list: [InteractionRequest], from index: Int) {
        guard !list.isEmpty else { return }
        let count = list.count
        let next = ((index + delta) % count + count) % count
        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
            selectedRequestId = list[next].requestId
        }
    }

    nonisolated static func shouldShowRulesButton(origin: ApprovalOrigin) -> Bool {
        origin == .vigilPolicyHook
    }

    nonisolated static func shouldShowTopFallbackButton(
        origin: ApprovalOrigin,
        mode: InteractionPresentationMode
    ) -> Bool {
        origin != .vigilPolicyHook && mode != .openHostOnly
    }

    nonisolated static func remoteNotifiedBadgeSpec(
        for payload: InteractionRemoteNotifiedPayload
    ) -> (title: String, helpText: String) {
        let title = "已发远程提醒"
        let channelList = payload.channels
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let helpText = channelList.isEmpty
            ? title
            : "已推送至：\(channelList.joined(separator: "、"))"
        return (title, helpText)
    }

    nonisolated static func openHostOnlyNoticeText(
        isAccessibilityTrusted: Bool,
        hostName: String = "Antigravity",
        reason: String? = nil
    ) -> String {
        let resolvedHost = hostName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "宿主"
            : hostName
        guard isAccessibilityTrusted else {
            return "开启系统「辅助功能」权限后，即可直接在灵动岛点允许/拒绝，不必切回原窗口"
        }
        if let trimmedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines),
           !trimmedReason.isEmpty {
            return "\(trimmedReason)，请点下方按钮切去确认"
        }
        return "\(resolvedHost) 原生权限请求，请点下方按钮切回原窗口确认"
    }

    private nonisolated static let sessionAlwaysAllowAgentTypes: Set<String> = [
        "claude-code",
        "claude",
        "codex",
        "workbuddy",
        "dsh",
        "pi",
        "copilot",
        "antigravity",
    ]

    nonisolated static func supportsSessionAlwaysAllow(agentType: String) -> Bool {
        let normalized = agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return sessionAlwaysAllowAgentTypes.contains(normalized)
    }

    nonisolated static func showsSessionAlwaysAllowButton(
        agentType: String,
        riskLevel: ApprovalRiskLevel?
    ) -> Bool {
        supportsSessionAlwaysAllow(agentType: agentType) && riskLevel != .high
    }

    nonisolated static func isZeroDiffPrePushMutation(_ snapshot: ApprovalRepoDiffSnapshot?) -> Bool {
        guard let snapshot else { return false }
        return snapshot.prePushWarning != nil && snapshot.files.isEmpty
    }

    nonisolated static func blocksSessionAlwaysAllowForPolicy(
        policyRuleSources: [String]?,
        prePushInlineMutation: PrePushInlineMutationInfo?
    ) -> Bool {
        if prePushInlineMutation?.matched == true {
            return true
        }
        if let sources = policyRuleSources,
           sources.contains("security_guard") || sources.contains("immune_guard") {
            return true
        }
        return false
    }

    nonisolated static func allowsSessionAlwaysAllowButton(
        agentType: String,
        riskLevel: ApprovalRiskLevel?,
        snapshot: ApprovalRepoDiffSnapshot?,
        policyRuleSources: [String]? = nil,
        prePushInlineMutation: PrePushInlineMutationInfo? = nil
    ) -> Bool {
        if snapshot?.prePushWarning != nil {
            return false
        }
        if blocksSessionAlwaysAllowForPolicy(
            policyRuleSources: policyRuleSources,
            prePushInlineMutation: prePushInlineMutation
        ) {
            return false
        }
        return showsSessionAlwaysAllowButton(agentType: agentType, riskLevel: riskLevel)
    }

    nonisolated static func formattedFeedbackDenyReason(_ rawFeedback: String) -> String {
        "用户在灵动岛退回了本次操作并给出修改意见：「\(rawFeedback)」。请不要中止任务，直接按此意见修改并重新验证后再继续。"
    }

    /// 溢出「···」菜单中是否允许展示「本会话同类免审」：除高危命令外，对外不可撤回动作（如 git push）也禁止免审。
    nonisolated static func showsSessionAlwaysAllowInMoreMenu(
        agentType: String,
        riskLevel: ApprovalRiskLevel?,
        reversibility: ApprovalReversibility?
    ) -> Bool {
        showsSessionAlwaysAllowButton(agentType: agentType, riskLevel: riskLevel)
            && reversibility != .irreversibleExternal
    }

    /// 审阅条可见性判定：若加载完毕后既无任何文件改动又无推送前内联改写告警，直接隐藏，不渲染无意义的「工作区暂无文本改动 · 审阅 >」。
    nonisolated static func shouldRenderGitChangesSummaryStrip(
        snapshot: ApprovalRepoDiffSnapshot?,
        isLoading: Bool
    ) -> Bool {
        guard let snapshot else {
            return isLoading
        }
        return !snapshot.files.isEmpty || snapshot.prePushWarning != nil
    }

    /// 规则拦截来源分类（用于审批卡片徽标、精准跳转与一键免审 eligibility）。
    enum ApprovalRuleProvenance: Equatable, Sendable {
        case autoGuardDangerousCommand
        case autoGuardGitPushRelease
        case autoGuardHeadlessGit
        case autoGuardSecret
        case autoGuardImmune
        case skillGate
        case customRuleGlobal(ruleId: String?)
        case customRulePrivateProject(ruleId: String?)
        case repoRule(ruleId: String?)
        case unknownVigilRule
    }

    enum ApprovalRulesNavigationTarget: Equatable, Sendable {
        case autoGuard(anchorId: String)
        case customRule(ruleId: String?)
        case customRulesTab
    }

    nonisolated static func resolveRuleProvenance(
        request: InteractionRequest,
        persistedRules: [PersistedCommandGuardSummary]
    ) -> ApprovalRuleProvenance {
        let trimmedLabel = request.policyRuleLabel?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmptyLabel = (trimmedLabel?.isEmpty == false) ? trimmedLabel : nil
        let trimmedReason = request.reason?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        // 1. 优先信任后端明确下发的 policyRuleSource + policyRuleOriginScope
        if let source = request.policyRuleSource {
            switch source {
            case .dangerousCommand:
                return .autoGuardDangerousCommand
            case .gitPushRelease:
                return .autoGuardGitPushRelease
            case .headlessGit:
                return .autoGuardHeadlessGit
            case .securityGuard:
                return .autoGuardSecret
            case .immuneGuard:
                return .autoGuardImmune
            case .skillGate:
                return .skillGate
            case .commandGuard:
                if let originScope = request.policyRuleOriginScope {
                    switch originScope {
                    case .global:
                        return .customRuleGlobal(ruleId: nonEmptyLabel)
                    case .privateProject:
                        return .customRulePrivateProject(ruleId: nonEmptyLabel)
                    case .repo:
                        return .repoRule(ruleId: nonEmptyLabel)
                    }
                }
                if let label = nonEmptyLabel,
                   let matched = persistedRules.first(where: { $0.id == label }) {
                    switch matched.scope {
                    case .global: return .customRuleGlobal(ruleId: label)
                    case .privateProject: return .customRulePrivateProject(ruleId: label)
                    case .repo: return .repoRule(ruleId: label)
                    }
                }
                if trimmedReason.hasPrefix("【全局安全确认】") {
                    return .customRuleGlobal(ruleId: nonEmptyLabel)
                }
                if trimmedReason.hasPrefix("【项目安全确认】") {
                    return .customRulePrivateProject(ruleId: nonEmptyLabel)
                }
                if trimmedReason.hasPrefix("【仓库安全确认】") {
                    return .repoRule(ruleId: nonEmptyLabel)
                }
                return .customRuleGlobal(ruleId: nonEmptyLabel)
            }
        }

        // 2. 兼容旧版 daemon（未下发 policyRuleSource）
        if let label = nonEmptyLabel {
            if label == "内置高危命令门禁" || label == "高危命令安全确认" {
                return .autoGuardDangerousCommand
            }
            if label == "内置推送与发版门禁" {
                return .autoGuardGitPushRelease
            }
            if label == "无窗防乱推护栏" {
                return .autoGuardHeadlessGit
            }
            if label.hasPrefix("secret_") {
                return .autoGuardSecret
            }
            if label.hasPrefix("shadow_") || label == "immune_guard" {
                return .autoGuardImmune
            }
            if let matched = persistedRules.first(where: { $0.id == label }) {
                switch matched.scope {
                case .global: return .customRuleGlobal(ruleId: label)
                case .privateProject: return .customRulePrivateProject(ruleId: label)
                case .repo: return .repoRule(ruleId: label)
                }
            }
        }

        if trimmedReason.contains("无窗") || trimmedReason.contains("防乱推") {
            return .autoGuardHeadlessGit
        }
        if trimmedReason.hasPrefix("【全局安全确认】") {
            return .customRuleGlobal(ruleId: nonEmptyLabel)
        }
        if trimmedReason.hasPrefix("【项目安全确认】") {
            return .customRulePrivateProject(ruleId: nonEmptyLabel)
        }
        if trimmedReason.hasPrefix("【仓库安全确认】") {
            return .repoRule(ruleId: nonEmptyLabel)
        }
        if trimmedReason.contains("内置高危命令门禁") || trimmedReason.contains("高危命令安全确认") {
            return .autoGuardDangerousCommand
        }

        return .unknownVigilRule
    }

    nonisolated static func provenanceBadgeTitle(for provenance: ApprovalRuleProvenance) -> String {
        switch provenance {
        case .autoGuardDangerousCommand: return "自动护栏 · 高危命令"
        case .autoGuardGitPushRelease: return "自动护栏 · 推送与发版"
        case .autoGuardHeadlessGit: return "自动护栏 · 后台防乱推"
        case .autoGuardSecret: return "自动护栏 · 凭据保护"
        case .autoGuardImmune: return "自动护栏 · 免疫护栏"
        case .skillGate: return "自动护栏 · 交付门禁"
        case .customRuleGlobal: return "自定义规则 · 全局"
        case .customRulePrivateProject: return "自定义规则 · 项目"
        case .repoRule: return "仓库规则"
        case .unknownVigilRule: return "安全拦截"
        }
    }

    nonisolated static func provenanceHelpText(for provenance: ApprovalRuleProvenance) -> String {
        switch provenance {
        case .autoGuardDangerousCommand:
            return "来源：自动护栏 → 高危系统与破坏性 Git 确认"
        case .autoGuardGitPushRelease:
            return "来源：自动护栏 → 远端推送、合入主干与发版确认"
        case .autoGuardHeadlessGit:
            return "来源：自动护栏 → 后台任务禁止自动 commit / push"
        case .autoGuardSecret:
            return "来源：自动护栏 → 硬编码密钥与凭据外发拦截"
        case .autoGuardImmune:
            return "来源：自动护栏 → 免疫防空转 / 交付防作弊护栏"
        case .skillGate:
            return "来源：自动护栏 → 交付门禁检查"
        case let .customRuleGlobal(ruleId):
            if let ruleId, !ruleId.isEmpty {
                return "来源：全局自定义命令规则（ID：\(ruleId)）"
            }
            return "来源：全局自定义命令规则"
        case let .customRulePrivateProject(ruleId):
            if let ruleId, !ruleId.isEmpty {
                return "来源：项目级自定义命令规则（ID：\(ruleId)）"
            }
            return "来源：项目级自定义命令规则"
        case let .repoRule(ruleId):
            if let ruleId, !ruleId.isEmpty {
                return "来源：项目仓库 .agentpulse/rules.json（ID：\(ruleId)）"
            }
            return "来源：项目仓库 .agentpulse/rules.json"
        case .unknownVigilRule:
            return "来源：Vigil 安全策略拦截"
        }
    }

    nonisolated static func rulesNavigationTarget(
        for provenance: ApprovalRuleProvenance
    ) -> ApprovalRulesNavigationTarget {
        switch provenance {
        case .autoGuardDangerousCommand:
            return .autoGuard(anchorId: SettingsNavigationModel.autoGuardDangerousCommandAnchorId)
        case .autoGuardGitPushRelease:
            return .autoGuard(anchorId: SettingsNavigationModel.autoGuardGitPushReleaseAnchorId)
        case .autoGuardHeadlessGit:
            return .autoGuard(anchorId: SettingsNavigationModel.autoGuardHeadlessGitAnchorId)
        case .autoGuardSecret:
            return .autoGuard(anchorId: SettingsNavigationModel.autoGuardSecretAnchorId)
        case .autoGuardImmune:
            return .autoGuard(anchorId: SettingsNavigationModel.autoGuardImmuneAnchorId)
        case .skillGate:
            return .customRulesTab
        case let .customRuleGlobal(ruleId),
             let .customRulePrivateProject(ruleId),
             let .repoRule(ruleId):
            return .customRule(ruleId: ruleId)
        case .unknownVigilRule:
            return .customRulesTab
        }
    }

    nonisolated static func canExcludeCurrentProjectForRule(
        origin: ApprovalOrigin,
        provenance: ApprovalRuleProvenance,
        cwd: String,
        persistedRules: [PersistedCommandGuardSummary],
        isQuestionMode: Bool,
        isAxDrivenTransport: Bool,
        isOpenHostOnlyMode: Bool
    ) -> Bool {
        guard !isQuestionMode,
              !isAxDrivenTransport,
              !isOpenHostOnlyMode,
              origin == .vigilPolicyHook,
              !cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return false
        }
        switch provenance {
        case .autoGuardDangerousCommand,
             .autoGuardGitPushRelease:
            return true
        case let .customRuleGlobal(ruleId):
            guard let ruleId, !ruleId.isEmpty,
                  let matched = persistedRules.first(where: { $0.id == ruleId }) else {
                return false
            }
            return matched.scope == .global
                && matched.action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "confirm"
        case .autoGuardHeadlessGit,
             .autoGuardSecret,
             .autoGuardImmune,
             .skillGate,
             .customRulePrivateProject,
             .repoRule,
             .unknownVigilRule:
            return false
        }
    }

    /// 过滤纯噪音状态词与与主标题完全重复的说明，保留具有解释价值的规则原因。
    nonisolated static func shouldDisplaySupplementaryReason(_ reason: String, headline: String?) -> Bool {
        let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let activeHeadline = headline?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty, trimmed != activeHeadline else { return false }
        let pureNoiseExact: Set<String> = [
            "内置高危命令门禁",
            "高危命令安全确认",
        ]
        if pureNoiseExact.contains(trimmed) {
            return false
        }
        let pureNoiseSubstrings = [
            "Vigil 高危拦截",
            "非宿主原生弹窗",
            "非 Pi 原生弹窗",
            "策略阻塞",
            "等待确认",
        ]
        if pureNoiseSubstrings.contains(where: { trimmed.contains($0) }) {
            return false
        }
        // 仅包含方括号来源标签而无正文说明（例如 `【全局门禁 · vigil-preset-xxx】`）时隐藏。
        if trimmed.hasPrefix("【"), let closeIdx = trimmed.firstIndex(of: "】") {
            let afterBracket = trimmed[trimmed.index(after: closeIdx)...]
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if afterBracket.isEmpty || afterBracket == activeHeadline {
                return false
            }
        }
        return true
    }

    nonisolated static func denyInlineInputId(for requestId: String) -> String {
        "interaction-deny-\(requestId)"
    }

    nonisolated static func questionInlineInputId(for requestId: String) -> String {
        "interaction-question-\(requestId)"
    }
}

// ============================================================================
// 自适应滚动高度测量 Key（内容短时紧凑贴合，超限时内部滚动并显示滚动条）
// ============================================================================

private struct InteractionOptionsHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

// ============================================================================
// InteractionCardBody — 单条请求的实体卡
// ============================================================================

private struct InteractionCardBody: View {
    let store: PulseStore
    let request: InteractionRequest
    let remoteNotified: InteractionRemoteNotifiedPayload?
    let position: Int
    let total: Int
    let onStep: (Int) -> Void

    /// 当前正在看第几题（多题时才有意义）。
    @State private var questionIndex = 0
    /// 单选题：questionIndex → 选中的选项下标。
    @State private var singleChoices: [Int: Int] = [:]
    /// 多选题：questionIndex → 选中的选项下标集合。
    @State private var multiChoices: [Int: Set<Int>] = [:]
    /// 补充输入：questionIndex → 自定义文本。
    @State private var customTexts: [Int: String] = [:]
    /// 被用户显式「跳过」的题号。
    @State private var skippedQuestions: Set<Int> = []
    /// 实测选项区自然内容高度。
    @State private var optionsContentHeight: CGFloat = 0
    /// 折叠式退回修改输入（默认折叠，零平时占地）。
    @State private var showDenyReasonField = false
    @State private var isDenyReasonInputEngaged = false
    @State private var denyReasonText = ""
    @State private var isEditingQuestionCustomText = false
    @State private var isMoreActionsExpanded = false
    @State private var isMoreButtonHovered = false
    @State private var isDiffStripHovered = false
    @State private var isCommandToggleHovered = false
    @State private var isCommandExpanded = false
    @State private var persistDenyRuleChecked = false
    @State private var isLoadingGitDiff = false
    @State private var gitDiffSnapshot: ApprovalRepoDiffSnapshot? = nil
    /// 缓存辅助功能授权状态，避免在 60/120Hz 弹簧动画的每一帧 body 里同步发起 AXIsProcessTrusted XPC。
    @State private var axProcessTrusted = AXIsProcessTrusted()
    @FocusState private var isDenyReasonFocused: Bool
    @FocusState private var isQuestionCustomTextFocused: Bool
    @AppStorage(VigilHotKeyPreferenceKeys.enabled) private var hotKeysEnabled = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let optionsMaxHeight: CGFloat = 300

    private static func denyInlineInputId(for requestId: String) -> String {
        InteractionPromptCard.denyInlineInputId(for: requestId)
    }

    private static func questionInlineInputId(for requestId: String) -> String {
        InteractionPromptCard.questionInlineInputId(for: requestId)
    }

    private var pipeline: InteractionRequest.ResolvedApprovalPipeline { request.resolvedPipeline }
    private var questions: [InteractionQuestionItem] { request.questions ?? [] }
    private var isQuestionMode: Bool {
        pipeline.mode == .singleSelect || pipeline.mode == .multiSelect
    }
    private var isPlanReviewMode: Bool { pipeline.mode == .planReview }
    private var isOpenHostOnlyMode: Bool { pipeline.mode == .openHostOnly }
    private var isNativeAxRequestId: Bool { request.requestId.hasPrefix(PulseStore.nativeAxRequestPrefix) }
    private var isAxDrivenTransport: Bool {
        pipeline.transport == .axMirror || pipeline.transport == .backgroundHint || isNativeAxRequestId
    }
    private var hostDisplayName: String {
        AgentBrand.displayName(for: request.agentType)
    }
    private var hostShortName: String {
        let lower = request.agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower.contains("antigravity") || lower.contains("agy") {
            return "AGY"
        }
        if lower.contains("deepseek") || lower == "dsh" {
            return "DSH"
        }
        return hostDisplayName
    }
    private var supportsAlwaysAllowHook: Bool {
        InteractionPromptCard.supportsSessionAlwaysAllow(agentType: request.agentType)
    }
    private var inspectableGitTargets: [ApprovalGitDiffTarget] {
        guard !isQuestionMode, !isPlanReviewMode else { return [] }
        return ApprovalGitDiffInspector.extractInspectableGitRepos(
            command: request.command,
            fallbackCwd: request.cwd
        )
    }
    private var inspectableGitTarget: ApprovalGitDiffTarget? {
        inspectableGitTargets.first
    }
    private var hasDenyReasonText: Bool {
        cleanText(denyReasonText) != nil
    }
    private var resolvedProjectDisplayName: String {
        ApprovalProjectNameSanitizer.resolve(
            request: request,
            store: store,
            repoDisplayName: inspectableGitTargets.count == 1 ? inspectableGitTargets[0].repoDisplayName : nil
        )
    }

    private var effectiveBrief: ApprovalDecisionBrief? {
        let hasCheckpoint = store.hasActiveWaveCheckpoint(forCwd: request.cwd)
        if let brief = request.brief {
            return brief.upgradedForActiveWaveCheckpoint(hasCheckpoint)
        }
        guard !isQuestionMode, !isPlanReviewMode else { return nil }
        return LocalApprovalBriefAnalyzer.analyze(
            command: request.command,
            toolName: request.toolName,
            reason: request.reason,
            cwd: request.cwd,
            hasActiveWaveCheckpoint: hasCheckpoint
        )
    }

    private var clampedQuestionIndex: Int {
        guard !questions.isEmpty else { return 0 }
        return min(max(0, questionIndex), questions.count - 1)
    }

    private var cardAccentColor: Color {
        if isQuestionMode || isPlanReviewMode {
            return PulsePalette.sky
        }
        if effectiveBrief?.riskLevel == .high {
            return PulsePalette.coral
        }
        return PulsePalette.amber
    }

    // MARK: - Body

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header

            if isQuestionMode {
                questionSection
            } else {
                permissionSection
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(PulsePalette.silkElevatedFill)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(cardAccentColor.opacity(0.22), lineWidth: 0.5)
        )
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .animation(reduceMotion ? nil : NotchMotion.stateChange, value: clampedQuestionIndex)
        .onAppear {
            axProcessTrusted = AXIsProcessTrusted()
        }
        .onDisappear {
            clearAllInlineInputs(for: request.requestId)
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            axProcessTrusted = AXIsProcessTrusted()
        }
        .onChange(of: request.requestId) { oldRequestId, _ in
            clearAllInlineInputs(for: oldRequestId)
            axProcessTrusted = AXIsProcessTrusted()
            isCommandExpanded = false
            persistDenyRuleChecked = false
            showDenyReasonField = false
            denyReasonText = ""
            isLoadingGitDiff = false
            gitDiffSnapshot = nil
        }
        .onChange(of: isDenyReasonFocused) { oldFocused, newFocused in
            if oldFocused && !newFocused {
                disengageDenyReasonInput(for: request.requestId, collapse: false)
            }
        }
        .onChange(of: isQuestionCustomTextFocused) { oldFocused, newFocused in
            if oldFocused && !newFocused {
                disengageQuestionCustomTextInput(for: request.requestId)
            }
        }
    }

    // MARK: - ① 头部（26pt 静态 3D 手办 + 状态点 + 项目名 + 来源徽标 + 状态说明 + 翻页/倒计时/去原窗口）

    private var ruleProvenance: InteractionPromptCard.ApprovalRuleProvenance {
        InteractionPromptCard.resolveRuleProvenance(
            request: request,
            persistedRules: store.approvalAudit.persistedRules
        )
    }

    private var canExcludeCurrentProjectForRule: Bool {
        InteractionPromptCard.canExcludeCurrentProjectForRule(
            origin: pipeline.origin,
            provenance: ruleProvenance,
            cwd: request.cwd,
            persistedRules: store.approvalAudit.persistedRules,
            isQuestionMode: isQuestionMode,
            isAxDrivenTransport: isAxDrivenTransport,
            isOpenHostOnlyMode: isOpenHostOnlyMode
        )
    }

    private var originBadgeSpec: (title: String, tint: Color, help: String?) {
        switch pipeline.origin {
        case .vigilPolicyHook:
            let provenance = ruleProvenance
            return (
                InteractionPromptCard.provenanceBadgeTitle(for: provenance),
                PulsePalette.amber,
                InteractionPromptCard.provenanceHelpText(for: provenance)
            )
        case .hostNativePrompt:
            switch pipeline.transport {
            case .protocolHook:
                return ("\(hostDisplayName) 原生", PulsePalette.sky, nil)
            case .axMirror:
                return ("\(hostShortName) 原生", PulsePalette.sky, nil)
            case .backgroundHint:
                if pipeline.mode == .openHostOnly {
                    if axProcessTrusted {
                        return ("\(hostShortName) 后台待确认", PulsePalette.sky, nil)
                    }
                    return ("\(hostShortName) 疑似待确认", PulsePalette.amber, nil)
                }
                return ("\(hostShortName) 后台面板", PulsePalette.sky, nil)
            }
        }
    }

    private var headerStatusSuffix: String {
        switch pipeline.mode {
        case .policyGate:
            return ""
        case .hostPermission:
            return pipeline.transport == .backgroundHint ? "· 需回原窗口" : ""
        case .singleSelect:
            return "· 单选"
        case .multiSelect:
            return "· 多选"
        case .planReview:
            return "· 确认计划"
        case .openHostOnly:
            return ""
        }
    }

    @ViewBuilder
    private var originBadgePill: some View {
        let spec = originBadgeSpec
        let pill = Text(spec.title)
            .font(NotchTypography.microBadge)
            .lineLimit(1)
            .foregroundStyle(spec.tint)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
                Capsule(style: .continuous)
                    .fill(spec.tint.opacity(0.12))
            )
            .fixedSize()
        if let help = spec.help {
            pill.help(help)
        } else {
            pill
        }
    }

    private func remoteNotifiedBadgePill(_ payload: InteractionRemoteNotifiedPayload) -> some View {
        let spec = InteractionPromptCard.remoteNotifiedBadgeSpec(for: payload)
        let tint = payload.supportsRemoteDecision ? PulsePalette.emerald : PulsePalette.sky
        return Text(spec.title)
            .font(NotchTypography.microBadge)
            .lineLimit(1)
            .foregroundStyle(tint)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
                Capsule(style: .continuous)
                    .fill(tint.opacity(0.12))
            )
            .fixedSize()
            .help(spec.helpText)
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 8) {
            Color.clear
                .frame(width: 44, height: 28)
                .overlay(alignment: .center) {
                    AgentLogoView(
                        agentType: request.agentType,
                        isProcessing: false,
                        size: 38,
                        emotion: effectiveBrief?.riskLevel == .high ? .alert : .waiting
                    )
                }

            HStack(alignment: .center, spacing: 5) {
                Text(resolvedProjectDisplayName)
                    .font(NotchTypography.rowPrimaryStrong)
                    .foregroundStyle(PulsePalette.primaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)

                originBadgePill

                if let remoteNotified {
                    remoteNotifiedBadgePill(remoteNotified)
                }

                if !headerStatusSuffix.isEmpty {
                    Text(headerStatusSuffix)
                        .font(NotchTypography.rowSecondaryRegular)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .lineLimit(1)
                        .fixedSize()
                }
            }

            Spacer(minLength: 6)

            if isQuestionMode, questions.count > 1 {
                questionPager
            }

            if total > 1 {
                requestPager
            }

            if hasHeaderMoreActions {
                moreActionsToggleButton
            } else if isQuestionMode,
                      InteractionPromptCard.shouldShowTopFallbackButton(origin: pipeline.origin, mode: pipeline.mode) {
                fallbackNativeButton()
            }
        }
    }

    private var canOfferDenyWithFeedback: Bool {
        !isQuestionMode && !isAxDrivenTransport && !isOpenHostOnlyMode
    }

    private var canOfferProtocolAlwaysAllowInMoreMenu: Bool {
        !isQuestionMode
            && !isAxDrivenTransport
            && !isOpenHostOnlyMode
            && gitDiffSnapshot?.prePushWarning == nil
            && !InteractionPromptCard.blocksSessionAlwaysAllowForPolicy(
                policyRuleSources: request.policyRuleSources,
                prePushInlineMutation: request.prePushInlineMutation
            )
            && InteractionPromptCard.showsSessionAlwaysAllowInMoreMenu(
                agentType: request.agentType,
                riskLevel: effectiveBrief?.riskLevel,
                reversibility: effectiveBrief?.reversibility
            )
    }

    private var canOfferAxAlwaysAllowInMoreMenu: Bool {
        guard !isQuestionMode,
              isAxDrivenTransport,
              !isOpenHostOnlyMode,
              effectiveBrief?.riskLevel != .high,
              effectiveBrief?.reversibility != .irreversibleExternal else {
            return false
        }
        let radioOptions = questions.first?.options ?? []
        return radioOptions.contains(where: { $0.localizedCaseInsensitiveContains("always allow") })
    }

    private var hasHeaderMoreActions: Bool {
        guard !isQuestionMode else { return false }
        return canOfferDenyWithFeedback
            || canOfferProtocolAlwaysAllowInMoreMenu
            || canOfferAxAlwaysAllowInMoreMenu
            || canExcludeCurrentProjectForRule
            || InteractionPromptCard.shouldShowRulesButton(origin: pipeline.origin)
            || InteractionPromptCard.shouldShowTopFallbackButton(origin: pipeline.origin, mode: pipeline.mode)
    }

    private var moreActionsToggleButton: some View {
        Button {
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                isMoreActionsExpanded.toggle()
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(
                    (isMoreActionsExpanded || isMoreButtonHovered)
                        ? PulsePalette.primaryText
                        : PulsePalette.secondaryText
                )
                .frame(width: 24, height: 22)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(
                            isMoreActionsExpanded
                                ? Color.white.opacity(0.12)
                                : (isMoreButtonHovered ? Color.white.opacity(0.08) : Color.white.opacity(0.04))
                        )
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(
                            isMoreActionsExpanded ? Color.white.opacity(0.18) : Color.white.opacity(0.08),
                            lineWidth: 0.5
                        )
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            isMoreButtonHovered = hovering
        }
        .help("更多操作（退回提意见、规则设置等）")
        .accessibilityLabel("更多操作")
    }

    @ViewBuilder
    private var moreActionsInlineStrip: some View {
        if isMoreActionsExpanded && hasHeaderMoreActions {
            HStack(spacing: 6) {
                if canOfferDenyWithFeedback {
                    InteractionSecondaryChromeButton(
                        title: "退回并写意见",
                        systemImage: "arrow.uturn.backward.circle",
                        iconSize: 10,
                        iconWeight: .medium,
                        font: NotchTypography.rowSecondary,
                        horizontalPadding: 8,
                        verticalPadding: 0,
                        fixedHeight: 24,
                        warmHoverAccent: true,
                        isQuiet: true
                    ) {
                        engageDenyReasonInput()
                    }
                    .help("退回本次操作并写下修改意见，AI 会直接按意见接着改")
                }

                if canOfferProtocolAlwaysAllowInMoreMenu {
                    let allowRawLabel = cleanText(effectiveBrief?.allowPattern?.displayLabel)
                    InteractionSecondaryChromeButton(
                        title: "本会话同类免审",
                        font: NotchTypography.rowSecondary,
                        horizontalPadding: 8,
                        verticalPadding: 0,
                        fixedHeight: 24,
                        isQuiet: true
                    ) {
                        isMoreActionsExpanded = false
                        respond(action: .alwaysAllow)
                    }
                    .help(
                        allowRawLabel.map { "本次会话内自动放行匹配该规则的同类命令（\($0)）" }
                            ?? "本次会话内自动放行匹配该规则的同类命令"
                    )
                } else if canOfferAxAlwaysAllowInMoreMenu {
                    InteractionSecondaryChromeButton(
                        title: "原窗口永久允许",
                        font: NotchTypography.rowSecondary,
                        horizontalPadding: 8,
                        verticalPadding: 0,
                        fixedHeight: 24,
                        isQuiet: true
                    ) {
                        isMoreActionsExpanded = false
                        store.respondToNativeAxInteraction(
                            requestId: request.requestId,
                            choice: .allowAlways
                        )
                    }
                    .help("代点击原窗口的 Always Allow，以后同类操作不再询问")
                }

                if canExcludeCurrentProjectForRule {
                    InteractionSecondaryChromeButton(
                        title: "对此项目免审",
                        systemImage: "checkmark.shield",
                        iconSize: 9.5,
                        iconWeight: .medium,
                        iconSpacing: 3,
                        font: NotchTypography.rowSecondary,
                        horizontalPadding: 8,
                        verticalPadding: 0,
                        fixedHeight: 24,
                        isQuiet: true
                    ) {
                        isMoreActionsExpanded = false
                        excludeCurrentProjectAndAllow()
                    }
                    .help(
                        {
                            switch ruleProvenance {
                            case .autoGuardDangerousCommand:
                                return "将当前项目加入「高危系统与破坏性 Git 确认」排除列表并放行本次"
                            case .autoGuardGitPushRelease:
                                return "将当前项目豁免出「远端推送、合入主干与发版确认」并放行本次"
                            default:
                                return "将当前项目排除出该全局自定义规则并放行本次"
                            }
                        }()
                    )
                }

                if InteractionPromptCard.shouldShowRulesButton(origin: pipeline.origin) {
                    InteractionSecondaryChromeButton(
                        title: "规则设置",
                        systemImage: "slider.horizontal.3",
                        iconSize: 9,
                        iconWeight: .medium,
                        iconSpacing: 3,
                        font: NotchTypography.rowSecondary,
                        horizontalPadding: 8,
                        verticalPadding: 0,
                        fixedHeight: 24,
                        isQuiet: true
                    ) {
                        isMoreActionsExpanded = false
                        openRulesFromProvenance()
                    }
                    .help(InteractionPromptCard.provenanceHelpText(for: ruleProvenance))
                }

                if InteractionPromptCard.shouldShowTopFallbackButton(origin: pipeline.origin, mode: pipeline.mode) {
                    InteractionSecondaryChromeButton(
                        title: "交回原窗口",
                        font: NotchTypography.rowSecondary,
                        horizontalPadding: 8,
                        verticalPadding: 0,
                        fixedHeight: 24,
                        isQuiet: true
                    ) {
                        isMoreActionsExpanded = false
                        openHostPanel()
                    }
                    .help("关闭此提醒卡片，并切回原终端或 IDE 窗口操作")
                }

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.white.opacity(0.04))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(PulsePalette.hairline, lineWidth: 0.5)
            )
            .transition(.opacity)
        }
    }

    private var questionPager: some View {
        HStack(spacing: 2) {
            pagerArrow("chevron.left", enabled: clampedQuestionIndex > 0) {
                stepQuestion(-1)
            }
            Text("第 \(clampedQuestionIndex + 1)/\(questions.count) 题")
                .font(NotchTypography.rowSecondaryMono)
                .monospacedDigit()
                .foregroundStyle(PulsePalette.secondaryText)
                .lineLimit(1)
                .fixedSize()
            pagerArrow("chevron.right", enabled: clampedQuestionIndex < questions.count - 1) {
                stepQuestion(1)
            }
        }
        .fixedSize()
    }

    private var requestPager: some View {
        HStack(spacing: 2) {
            pagerArrow("chevron.left", enabled: total > 1) { onStep(-1) }
            Text("待审 \(position)/\(total)")
                .font(NotchTypography.rowSecondaryMono)
                .monospacedDigit()
                .foregroundStyle(PulsePalette.metaText)
                .lineLimit(1)
                .fixedSize()
            pagerArrow("chevron.right", enabled: total > 1) { onStep(1) }
        }
        .fixedSize()
    }

    private func pagerArrow(_ symbol: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(enabled ? PulsePalette.secondaryText : PulsePalette.tertiaryText)
                .frame(width: 14, height: 14)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
    }

    private func stepQuestion(_ delta: Int) {
        guard !questions.isEmpty else { return }
        disengageQuestionCustomTextInput(for: request.requestId)
        let count = questions.count
        let next = ((clampedQuestionIndex + delta) % count + count) % count
        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
            questionIndex = next
        }
    }

    // MARK: - ② 权限确认形态

    private func permissionHeadlinePresentation(for excerpt: ApprovalCommandExcerpt) -> ApprovalHeadlinePresentation {
        ApprovalHeadlinePresentation.resolve(
            request: request,
            persistedRules: store.approvalAudit.persistedRules,
            brief: effectiveBrief,
            excerpt: excerpt,
            isPlanReviewMode: isPlanReviewMode,
            isAxDrivenTransport: isAxDrivenTransport
        )
    }

    private var permissionHeadlineText: String {
        let command = cleanText(request.command) ?? ""
        let excerpt = ApprovalCommandExcerptBuilder.build(
            command: command,
            request: request,
            persistedRules: store.approvalAudit.persistedRules,
            brief: effectiveBrief
        )
        return permissionHeadlinePresentation(for: excerpt).headline
    }

    private func riskColor(for level: ApprovalRiskLevel) -> Color {
        switch level {
        case .high: return PulsePalette.coral
        case .medium: return PulsePalette.amber
        case .low: return PulsePalette.emerald
        }
    }

    private var exitPlanDisplayContent: (plan: String?, supplementaryReason: String?) {
        let cmd = cleanText(request.command)
        let rsn = cleanText(request.reason)
        if let cmd {
            if let rsn, rsn != cmd {
                return (cmd, rsn)
            }
            return (cmd, nil)
        }
        return (rsn, nil)
    }

    private var permissionSection: some View {
        let rawCommandForBlock = cleanText(request.command)
        let isOpaqueInternalMcpName: Bool = {
            guard let rawCommandForBlock else { return false }
            let trimmed = rawCommandForBlock.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.hasPrefix("mcp_") && !trimmed.contains(" ") && !trimmed.contains("/")
        }()
        let commandForBlock: String = {
            if isOpaqueInternalMcpName, let targets = effectiveBrief?.targets, !targets.isEmpty {
                return targets.joined(separator: "\n")
            }
            return rawCommandForBlock ?? "（这条请求没有附带命令文本）"
        }()
        let excerpt = ApprovalCommandExcerptBuilder.build(
            command: commandForBlock,
            request: request,
            persistedRules: store.approvalAudit.persistedRules,
            brief: effectiveBrief
        )
        let headlinePresentation = permissionHeadlinePresentation(for: excerpt)

        return VStack(alignment: .leading, spacing: 9) {
            moreActionsInlineStrip

            HStack(alignment: .center, spacing: 6) {
                if let brief = effectiveBrief {
                    let dotColor = (headlinePresentation.isExplicitPolicyRule
                        && headlinePresentation.incidentalHighRiskHeadline != nil)
                        ? PulsePalette.amber
                        : riskColor(for: brief.riskLevel)
                    Circle()
                        .fill(dotColor)
                        .frame(width: 6, height: 6)
                }

                headlineTextView(presentation: headlinePresentation)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            if headlinePresentation.isExplicitPolicyRule,
               let incidental = headlinePresentation.incidentalHighRiskHeadline {
                incidentalHighRiskStrip(incidental)
            }

            if let conflicts = effectiveBrief?.activeConflicts, !conflicts.isEmpty {
                conflictWarningStrip(conflicts)
            }

            if let prevReason = cleanText(request.previousFailureReason) {
                previousFailureReceiptStrip(
                    label: cleanText(request.previousFailureLabel) ?? "上次执行失败",
                    reason: prevReason
                )
            }

            if isPlanReviewMode {
                let content = exitPlanDisplayContent
                if let plan = content.plan {
                    planPreviewBlock(plan)
                } else if !isAxDrivenTransport {
                    commandBlock(command: commandForBlock, excerpt: excerpt)
                }

                if let extraReason = content.supplementaryReason,
                   shouldDisplaySupplementaryReason(extraReason, headline: headlinePresentation.headline) {
                    reasonRow(extraReason)
                }
            } else {
                if !isAxDrivenTransport || cleanText(request.command) != nil {
                    commandBlock(command: commandForBlock, excerpt: excerpt)
                }

                if !isOpenHostOnlyMode,
                   let reason = cleanText(request.reason),
                   shouldDisplaySupplementaryReason(reason, headline: headlinePresentation.headline) {
                    reasonRow(reason)
                }

                let gitTargets = inspectableGitTargets
                if !gitTargets.isEmpty {
                    gitChangesSummaryStrip(targets: gitTargets)
                }
            }

            if isOpenHostOnlyMode {
                openHostOnlyNoticeRow
            }

            if showDenyReasonField, !isAxDrivenTransport, !isOpenHostOnlyMode {
                denyReasonInputRow
            }

            if !isAxDrivenTransport,
               !isOpenHostOnlyMode,
               effectiveBrief?.riskLevel == .high,
               let suggestion = effectiveBrief?.denyRuleSuggestion {
                persistDenyRuleRow(suggestion)
            }

            permissionButtons
        }
    }

    private var openHostOnlyNoticeRow: some View {
        let isTrusted = AXIsProcessTrusted()
        let tint = isTrusted ? PulsePalette.sky : PulsePalette.amber
        let icon = isTrusted ? "macwindow.on.rectangle" : "hand.raised.circle"
        let resolvedHostName = AgentBrand.displayName(for: request.agentType)
        let message = InteractionPromptCard.openHostOnlyNoticeText(
            isAccessibilityTrusted: isTrusted,
            hostName: resolvedHostName.isEmpty ? "宿主" : resolvedHostName,
            reason: request.reason
        )

        return HStack(alignment: .top, spacing: 6) {
            Image(systemName: icon)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(tint)
                .padding(.top, 2)

            Text(message)
                .font(NotchTypography.rowSecondaryRegular)
                .lineSpacing(2)
                .foregroundStyle(PulsePalette.bodyText)
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(tint.opacity(0.09))
        )
    }

    private func shouldDisplaySupplementaryReason(_ reason: String, headline: String? = nil) -> Bool {
        InteractionPromptCard.shouldDisplaySupplementaryReason(
            reason,
            headline: headline ?? permissionHeadlineText
        )
    }

    private func headlineTextView(presentation: ApprovalHeadlinePresentation) -> Text {
        let headline = presentation.headline
        var base = Text(headline)
            .font(NotchTypography.cardTitle)
            .foregroundStyle(PulsePalette.primaryText)

        let isHigh = effectiveBrief?.riskLevel == .high
        let rev = effectiveBrief?.reversibility
        let isExplicitRuleWithIncidental = presentation.isExplicitPolicyRule
            && presentation.incidentalHighRiskHeadline != nil

        if isExplicitRuleWithIncidental {
            if rev == .irreversibleExternal && !headline.contains("不可撤回") {
                let badge = Text("  不可撤回")
                    .font(NotchTypography.rowSecondaryStrong)
                    .foregroundStyle(PulsePalette.amber)
                base = base + badge
            }
            return base
        }

        if rev == .irreversibleExternal && !headline.contains("不可撤回") {
            let label = isHigh ? "  高危 · 不可撤回" : "  不可撤回"
            let badge = Text(label)
                .font(NotchTypography.rowSecondaryStrong)
                .foregroundStyle(PulsePalette.coral)
            base = base + badge
        } else if isHigh {
            let badge = Text("  高危")
                .font(NotchTypography.rowSecondaryStrong)
                .foregroundStyle(PulsePalette.coral)
            base = base + badge
        } else if rev == .reversibleSnapshot {
            let badge = Text("  可一键回退")
                .font(NotchTypography.rowSecondaryStrong)
                .foregroundStyle(PulsePalette.emerald)
            base = base + badge
        }
        return base
    }

    private func incidentalHighRiskStrip(_ headline: String) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(PulsePalette.coral)
                .padding(.top, 1.5)

            Text("另含高危：\(headline)")
                .font(NotchTypography.rowSecondaryStrong)
                .foregroundStyle(PulsePalette.coral)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            Text("非本次规则")
                .font(NotchTypography.microBadge)
                .foregroundStyle(PulsePalette.metaText)
                .fixedSize()
                .padding(.top, 1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(PulsePalette.coral.opacity(0.10))
        )
        .help("同命令还包含高危动作：\(headline)（非本次拦截规则）")
    }

    private func conflictWarningStrip(_ conflicts: [ApprovalFileConflictHint]) -> some View {
        var seenAgents = Set<String>()
        var agents: [String] = []
        var seenFiles = Set<String>()
        var fileNames: [String] = []

        for conflict in conflicts {
            for raw in conflict.conflictingAgents {
                let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty, seenAgents.insert(trimmed).inserted else { continue }
                agents.append(trimmed)
            }
            let trimmedName = conflict.fileName.trimmingCharacters(in: .whitespacesAndNewlines)
            let fallback = conflict.filePath
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .split(separator: "/")
                .last
                .map(String.init) ?? ""
            let resolved = trimmedName.isEmpty ? fallback : trimmedName
            guard !resolved.isEmpty, seenFiles.insert(resolved).inserted else { continue }
            fileNames.append(resolved)
        }

        let agentText = agents.isEmpty ? "其他 Agent" : agents.joined(separator: "、")
        let visibleFiles = Array(fileNames.prefix(2))
        let fileText: String = {
            if fileNames.isEmpty { return "同一文件" }
            if fileNames.count > 2 {
                return "\(visibleFiles.joined(separator: ", ")) 等 \(fileNames.count) 个"
            }
            return visibleFiles.joined(separator: ", ")
        }()
        let message = "写冲突 · 与 \(agentText) 同时触及 \(fileText)"

        return HStack(alignment: .top, spacing: 5) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(PulsePalette.coral)
                .padding(.top, 1.5)

            Text(message)
                .font(NotchTypography.rowSecondary)
                .foregroundStyle(PulsePalette.coral)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(PulsePalette.coral.opacity(0.11))
        )
        .help(message)
    }

    private func reasonRow(_ reason: String) -> some View {
        Text(reason)
            .font(NotchTypography.rowSecondaryRegular)
            .lineSpacing(2)
            .foregroundStyle(PulsePalette.secondaryText)
            .lineLimit(nil)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// `ExitPlanMode` 专属计划预览框：随外层抽屉统一滚动，不内嵌垂直 ScrollView。
    private func planPreviewBlock(_ planText: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("执行计划预览")
                .font(NotchTypography.rowSecondaryStrong)
                .foregroundStyle(PulsePalette.secondaryText)
                .frame(maxWidth: .infinity, alignment: .leading)

            Text(planText)
                .font(NotchTypography.rowPrimaryRegular)
                .lineSpacing(4)
                .foregroundStyle(PulsePalette.primaryText)
                .textSelection(.enabled)
                .lineLimit(40)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(PulsePalette.silkInk.opacity(0.72))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .stroke(PulsePalette.hairline, lineWidth: 0.5)
        )
    }

    private var denyReasonInputRow: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("告诉 AI 哪里不对或怎么改，发送后会继续按你的意见修改，不会中断任务")
                .font(NotchTypography.rowSecondary)
                .foregroundStyle(PulsePalette.secondaryText)
                .fixedSize(horizontal: false, vertical: true)

            if inspectableGitTarget != nil {
                HStack(spacing: 6) {
                    quickFeedbackChip("暂不提交，先调整改动")
                    quickFeedbackChip("只保留本次需求相关改动")
                    Spacer(minLength: 0)
                }
            }

            HStack(spacing: 6) {
                if isDenyReasonInputEngaged {
                    TextField("例如：先别改 X 文件，把 Y 逻辑补齐后再提交…（回车直接发给 AI）", text: $denyReasonText)
                        .textFieldStyle(.plain)
                        .font(NotchTypography.rowSecondaryRegular)
                        .foregroundStyle(PulsePalette.primaryText)
                        .focused($isDenyReasonFocused)
                        .onSubmit {
                            if hasDenyReasonText {
                                submitDeny(withReason: true)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.black.opacity(0.35))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(
                                    isDenyReasonFocused ? PulsePalette.coral.opacity(0.35) : PulsePalette.hairline,
                                    lineWidth: 0.5
                                )
                        )
                } else {
                    let previewText = cleanText(denyReasonText)
                    Button {
                        engageDenyReasonInput()
                    } label: {
                        Text(previewText ?? "例如：先别改 X 文件，把 Y 逻辑补齐后再提交…（回车直接发给 AI）")
                            .font(NotchTypography.rowSecondaryRegular)
                            .foregroundStyle(previewText != nil ? PulsePalette.primaryText : PulsePalette.tertiaryText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.black.opacity(0.35))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .stroke(PulsePalette.hairline, lineWidth: 0.5)
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }

                Button {
                    withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                        denyReasonText = ""
                        disengageDenyReasonInput(for: request.requestId, collapse: true)
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(PulsePalette.secondaryText)
                        .frame(width: 22, height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.white.opacity(0.05))
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .help("收起修改意见输入")
            }

            if effectiveBrief?.riskLevel != .high,
               let suggestion = effectiveBrief?.denyRuleSuggestion {
                persistDenyRuleRow(suggestion)
            }
        }
        .transition(.opacity)
    }

    private func quickFeedbackChip(_ text: String) -> some View {
        Button {
            engageDenyReasonInput(prefill: text)
        } label: {
            Text(text)
                .font(NotchTypography.microBadgeMedium)
                .foregroundStyle(PulsePalette.coral.opacity(0.92))
                .padding(.horizontal, 8)
                .frame(height: 22)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(PulsePalette.coral.opacity(0.11))
                )
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                .lineLimit(1)
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    private func gitChangesSummaryStrip(targets: [ApprovalGitDiffTarget]) -> some View {
        let primaryTarget = targets[0]
        let isMultiTarget = targets.count > 1
        let taskKey = request.requestId + "|" + targets.map { "\($0.repoPath)|\($0.actionKind.rawValue)" }.joined(separator: ";")
        let showsStrip = InteractionPromptCard.shouldRenderGitChangesSummaryStrip(
            snapshot: gitDiffSnapshot,
            isLoading: isLoadingGitDiff
        )

        return VStack(alignment: .leading, spacing: showsStrip ? 6 : 0) {
            if showsStrip {
                Button {
                    ApprovalDiffReviewWindowController.shared.show(
                        request: request,
                        targets: targets,
                        store: store,
                        initialSnapshot: gitDiffSnapshot
                    )
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: (gitDiffSnapshot?.prePushWarning != nil && gitDiffSnapshot?.files.isEmpty == true)
                            ? "exclamationmark.triangle.fill"
                            : "arrow.triangle.branch")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle((gitDiffSnapshot?.prePushWarning != nil && gitDiffSnapshot?.files.isEmpty == true)
                                ? PulsePalette.amber
                                : PulsePalette.sky)

                        if let snapshot = gitDiffSnapshot {
                            if snapshot.files.isEmpty {
                                Text("含未落盘的内联改文件脚本")
                                    .font(NotchTypography.rowSecondaryStrong)
                                    .foregroundStyle(PulsePalette.amber)
                                    .lineLimit(1)
                            } else {
                                let repoCount = snapshot.repoGroups.count
                                let prefix: String = {
                                    if repoCount > 1 {
                                        return "\(repoCount) 个仓库 · "
                                    }
                                    return primaryTarget.actionKind == .push ? "即将推送 " : "待提交 "
                                }()
                                let added = snapshot.files.reduce(0) { $0 + $1.addedCount }
                                let removed = snapshot.files.reduce(0) { $0 + $1.removedCount }

                                if snapshot.hasTruncatedFiles {
                                    let countLabel = repoCount > 1
                                        ? "\(repoCount) 仓 · \(snapshot.files.count)/\(snapshot.totalFileCount) 文件"
                                        : "\(prefix)\(snapshot.files.count)/\(snapshot.totalFileCount) 文件"
                                    HStack(spacing: 5) {
                                        Text(countLabel)
                                            .font(NotchTypography.rowSecondaryStrong)
                                            .monospacedDigit()
                                            .foregroundStyle(PulsePalette.primaryText)

                                        Text("·")
                                            .font(NotchTypography.rowSecondary)
                                            .foregroundStyle(PulsePalette.tertiaryText)

                                        Text("+\(added)")
                                            .font(NotchTypography.rowSecondaryMonoStrong)
                                            .monospacedDigit()
                                            .foregroundStyle(PulsePalette.emerald)

                                        Text("-\(removed)")
                                            .font(NotchTypography.rowSecondaryMonoStrong)
                                            .monospacedDigit()
                                            .foregroundStyle(PulsePalette.coral)
                                    }
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.85)
                                } else {
                                    HStack(spacing: 5) {
                                        Text("\(prefix)\(snapshot.files.count) 个文件")
                                            .font(NotchTypography.rowSecondaryStrong)
                                            .monospacedDigit()
                                            .foregroundStyle(PulsePalette.primaryText)
                                            .lineLimit(1)

                                        if repoCount > 1 {
                                            Text("+\(added)")
                                                .font(NotchTypography.rowSecondaryMonoStrong)
                                                .monospacedDigit()
                                                .foregroundStyle(PulsePalette.emerald)

                                            Text("-\(removed)")
                                                .font(NotchTypography.rowSecondaryMonoStrong)
                                                .monospacedDigit()
                                                .foregroundStyle(PulsePalette.coral)
                                        } else {
                                            Text("·")
                                                .font(NotchTypography.rowSecondary)
                                                .foregroundStyle(PulsePalette.tertiaryText)

                                            Text("+\(added)")
                                                .font(NotchTypography.rowSecondaryMonoStrong)
                                                .monospacedDigit()
                                                .foregroundStyle(PulsePalette.emerald)

                                            Text("-\(removed)")
                                                .font(NotchTypography.rowSecondaryMonoStrong)
                                                .monospacedDigit()
                                                .foregroundStyle(PulsePalette.coral)
                                        }
                                    }
                                    .lineLimit(1)
                                }
                            }
                        } else {
                            HStack(spacing: 5) {
                                if isLoadingGitDiff {
                                    ProgressView()
                                        .controlSize(.mini)
                                }
                                Text(isMultiTarget ? "正在读取多仓改动…" : "正在读取待提交改动…")
                                    .font(NotchTypography.rowSecondary)
                                    .foregroundStyle(PulsePalette.secondaryText)
                                    .lineLimit(1)
                            }
                        }

                        Spacer(minLength: 6)

                        HStack(spacing: 3) {
                            Text("审阅")
                                .font(NotchTypography.rowSecondary)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 9, weight: .semibold))
                        }
                        .foregroundStyle(isDiffStripHovered ? PulsePalette.primaryText : PulsePalette.secondaryText)
                        .fixedSize()
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(Color.black.opacity(isDiffStripHovered ? 0.48 : 0.32))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .stroke(
                                isDiffStripHovered ? Color.white.opacity(0.14) : Color.white.opacity(0.05),
                                lineWidth: 0.5
                            )
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .onHover { hovering in
                    isDiffStripHovered = hovering
                }
                .help("点击打开只读 Diff 审阅窗，逐文件查看改动并可直接退回修改或放行")
            }

            if let warning = gitDiffSnapshot?.prePushWarning, !warning.isEmpty {
                prePushWarningBanner(warning)
            }
        }
        .task(id: taskKey) {
            await loadGitDiffSummary(targets: targets)
        }
    }

    private func previousFailureReceiptStrip(label: String, reason: String) -> some View {
        HStack(alignment: .top, spacing: 7) {
            Image(systemName: "arrow.uturn.backward.circle.fill")
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(PulsePalette.coral)
                .padding(.top, 1.5)

            VStack(alignment: .leading, spacing: 2) {
                Text("\(label) · AI 调整后重试")
                    .font(NotchTypography.microBadgeMedium)
                    .foregroundStyle(PulsePalette.coral)
                    .lineLimit(1)

                Text(reason)
                    .font(NotchTypography.rowSecondary)
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(PulsePalette.coral.opacity(0.09))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(PulsePalette.coral.opacity(0.26), lineWidth: 0.5)
        )
        .help("\(label)：\(reason)")
    }

    private func prePushWarningBanner(_ warning: String) -> some View {
        let isZeroDiffPrePush = InteractionPromptCard.isZeroDiffPrePushMutation(gitDiffSnapshot)
        return HStack(alignment: .center, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(PulsePalette.amber)

            Text(warning)
                .font(NotchTypography.rowSecondary)
                .foregroundStyle(PulsePalette.amber.opacity(0.95))
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .help(warning)

            if !isAxDrivenTransport && !isOpenHostOnlyMode && !(isZeroDiffPrePush && !showDenyReasonField) {
                Button {
                    engageDenyReasonInput(prefill: ApprovalDiffReviewSession.splitStepFeedbackTemplate)
                } label: {
                    Text("退回拆步")
                        .font(NotchTypography.microBadgeMedium)
                        .foregroundStyle(PulsePalette.amber)
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(PulsePalette.amber.opacity(0.16))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(PulsePalette.amber.opacity(0.32), lineWidth: 0.5)
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .fixedSize()
                .help("预填拆步意见并退回 AI，先落盘改动再推送")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(PulsePalette.amber.opacity(0.11))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(PulsePalette.amber.opacity(0.28), lineWidth: 0.5)
        )
    }

    private func loadGitDiffSummary(targets: [ApprovalGitDiffTarget]) async {
        if gitDiffSnapshot != nil || isLoadingGitDiff { return }
        let capturedRequestId = request.requestId
        isLoadingGitDiff = true
        let snapshot = await ApprovalGitDiffInspector.loadMultiRepoChanges(
            targets: targets,
            backendPrePushMutation: request.prePushInlineMutation
        )
        guard !Task.isCancelled, request.requestId == capturedRequestId else { return }
        if reduceMotion {
            gitDiffSnapshot = snapshot
            isLoadingGitDiff = false
        } else {
            withAnimation(NotchMotion.stateChange) {
                gitDiffSnapshot = snapshot
                isLoadingGitDiff = false
            }
        }
    }

    private func persistDenyRuleRow(_ suggestion: ApprovalDenyRuleSuggestion) -> some View {
        let displayLabel = suggestion.displayLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let checkboxText = displayLabel.isEmpty
            ? "以后自动拦截此类命令"
            : "以后自动拦截「\(displayLabel)」"
        let trimmedReason = suggestion.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let helpText = [
            trimmedReason,
            "可在设置「安全与防浪费拦截 → 自定义规则」取消",
        ]
        .filter { !$0.isEmpty }
        .joined(separator: "\n")

        return Button {
            persistDenyRuleChecked.toggle()
        } label: {
            HStack(alignment: .center, spacing: 6) {
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(persistDenyRuleChecked ? PulsePalette.coral : Color.white.opacity(0.04))
                    .frame(width: 14, height: 14)
                    .overlay(
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .stroke(
                                persistDenyRuleChecked ? PulsePalette.coral : PulsePalette.secondaryText.opacity(0.5),
                                lineWidth: 1.2
                            )
                    )
                    .overlay(
                        Image(systemName: "checkmark")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(PulsePalette.darkButtonLabel)
                            .opacity(persistDenyRuleChecked ? 1 : 0)
                    )

                Text(checkboxText)
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(persistDenyRuleChecked ? PulsePalette.primaryText : PulsePalette.secondaryText)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .help(helpText)
    }

    /// 深色等宽命令块：长命令默认仅展示命中拦截片段及前后少量上下文并高亮，支持一键展开完整命令审计。
    private func commandBlock(command: String, excerpt: ApprovalCommandExcerpt) -> some View {
        let isHighRisk = effectiveBrief?.riskLevel == .high
        let hasMixedKinds = excerpt.ruleMatchCount > 0 && excerpt.incidentalHighRiskCount > 0
        let showFocusedExcerpt = excerpt.isExcerpted && !isCommandExpanded
        let isLowRiskFoldable = !excerpt.isExcerpted
            && effectiveBrief?.riskLevel == .low
            && (excerpt.totalLineCount > 3 || command.count > 220)
        let showToggleFooter = excerpt.isExcerpted || isLowRiskFoldable
        let footerMetaText = ApprovalCommandExcerptBuilder.footerSummary(
            for: excerpt,
            isExpanded: isCommandExpanded
        )
        let showFooter = showToggleFooter || (hasMixedKinds && footerMetaText != nil)

        return VStack(alignment: .leading, spacing: 6) {
            if showFocusedExcerpt {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(excerpt.segments.enumerated()), id: \.offset) { index, segment in
                        if index > 0 {
                            Hairline()
                        }
                        HStack(alignment: .top, spacing: 6) {
                            if hasMixedKinds {
                                excerptKindPill(for: segment.kind)
                                    .padding(.top, 1)
                            }
                            Text(
                                Self.attributedExcerptSegment(
                                    segment,
                                    isHighRisk: isHighRisk,
                                    hasMixedKinds: hasMixedKinds
                                )
                            )
                            .lineSpacing(2)
                            .textSelection(.enabled)
                            .lineLimit(3)
                            .truncationMode(.tail)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            } else if isLowRiskFoldable && !isCommandExpanded {
                let highlighted = Self.attributedCommand(
                    command,
                    highlightSpans: excerpt.fullHighlightSpans,
                    isHighRisk: isHighRisk,
                    hasMixedKinds: hasMixedKinds
                )
                Text(highlighted)
                    .lineSpacing(2)
                    .textSelection(.enabled)
                    .lineLimit(3)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                let totalLines = max(
                    excerpt.totalLineCount,
                    command.split(separator: "\n", omittingEmptySubsequences: false).count
                )
                let highlighted = Self.attributedCommand(
                    command,
                    highlightSpans: excerpt.fullHighlightSpans,
                    isHighRisk: isHighRisk,
                    hasMixedKinds: hasMixedKinds
                )
                VStack(alignment: .leading, spacing: 4) {
                    Text(highlighted)
                        .lineSpacing(2)
                        .textSelection(.enabled)
                        .lineLimit(28)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .fixedSize(horizontal: false, vertical: true)

                    if totalLines > 28 {
                        Text("仅显示前 28 行（共 \(totalLines) 行），可点「复制」或去审阅窗查看完整命令")
                            .font(NotchTypography.microBadge)
                            .foregroundStyle(PulsePalette.metaText)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

            if showFooter {
                HStack(spacing: 8) {
                    if let metaText = footerMetaText {
                        Text(metaText)
                            .font(NotchTypography.rowSecondary)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.metaText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    Spacer(minLength: 0)

                    if showToggleFooter {
                        Button {
                            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                                isCommandExpanded.toggle()
                            }
                        } label: {
                            HStack(spacing: 3) {
                                Text(isCommandExpanded ? "收起" : "展开")
                                Image(systemName: isCommandExpanded ? "chevron.up" : "chevron.down")
                                    .font(.system(size: 9, weight: .semibold))
                            }
                            .font(NotchTypography.rowSecondary)
                            .foregroundStyle(
                                isCommandToggleHovered ? PulsePalette.bodyText : PulsePalette.metaText
                            )
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .onHover { hovering in
                            isCommandToggleHovered = hovering
                        }
                        .help(isCommandExpanded ? "收起为命中片段" : "展开查看完整命令")
                    }
                }
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(PulsePalette.silkInk.opacity(0.72))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .stroke(PulsePalette.hairline, lineWidth: 0.5)
        )
    }

    private func excerptKindPill(for kind: ApprovalCommandHighlightKind) -> some View {
        let title = kind == .ruleTrigger ? "规则命中" : "附带高危"
        let tint = kind == .ruleTrigger ? PulsePalette.amber : PulsePalette.coral
        return Text(title)
            .font(NotchTypography.microBadge)
            .foregroundStyle(tint)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
                Capsule(style: .continuous)
                    .fill(tint.opacity(0.14))
            )
            .fixedSize()
    }

    private static func attributedCommand(
        _ command: String,
        highlightSpans: [ApprovalCommandHighlightSpan],
        isHighRisk: Bool,
        hasMixedKinds: Bool? = nil
    ) -> AttributedString {
        var attributed = AttributedString(command)
        attributed.font = .system(size: 11, weight: .regular, design: .monospaced)
        attributed.foregroundColor = PulsePalette.primaryText

        let resolvedMixed = hasMixedKinds ?? (
            highlightSpans.contains { $0.kind == .ruleTrigger }
            && highlightSpans.contains { $0.kind == .incidentalHighRisk }
        )

        for span in highlightSpans {
            guard let stringRange = Range(span.range, in: command),
                  let attrRange = Range(stringRange, in: attributed) else {
                continue
            }
            let highlightForeground: Color
            let highlightBackground: Color
            if resolvedMixed {
                switch span.kind {
                case .ruleTrigger:
                    highlightForeground = PulsePalette.amber
                    highlightBackground = PulsePalette.amber.opacity(0.18)
                case .incidentalHighRisk:
                    highlightForeground = PulsePalette.coral
                    highlightBackground = PulsePalette.coral.opacity(0.20)
                }
            } else {
                highlightForeground = isHighRisk ? PulsePalette.coral : PulsePalette.amber
                highlightBackground = isHighRisk
                    ? PulsePalette.coral.opacity(0.20)
                    : PulsePalette.amber.opacity(0.18)
            }
            attributed[attrRange].font = .system(size: 11, weight: .semibold, design: .monospaced)
            attributed[attrRange].foregroundColor = highlightForeground
            attributed[attrRange].backgroundColor = highlightBackground
        }
        return attributed
    }

    private static func attributedExcerptSegment(
        _ segment: ApprovalCommandExcerptSegment,
        isHighRisk: Bool,
        hasMixedKinds: Bool = false
    ) -> AttributedString {
        var result = AttributedString()
        if segment.hasLeadingEllipsis {
            var prefix = AttributedString("… ")
            prefix.font = .system(size: 11, weight: .regular, design: .monospaced)
            prefix.foregroundColor = Color.white.opacity(0.40)
            result.append(prefix)
        }
        result.append(
            attributedCommand(
                segment.text,
                highlightSpans: segment.highlightSpans,
                isHighRisk: isHighRisk,
                hasMixedKinds: hasMixedKinds
            )
        )
        if segment.hasTrailingEllipsis {
            var suffix = AttributedString(" …")
            suffix.font = .system(size: 11, weight: .regular, design: .monospaced)
            suffix.foregroundColor = Color.white.opacity(0.40)
            result.append(suffix)
        }
        return result
    }

    static func highlightedCommandAttributedString(
        _ command: String,
        brief: ApprovalDecisionBrief?
    ) -> AttributedString {
        let spans = ApprovalCommandExcerptBuilder.literalSnippetRanges(
            in: command,
            snippets: brief?.riskHighlights ?? []
        ).map { ApprovalCommandHighlightSpan(range: $0, kind: .ruleTrigger) }
        return attributedCommand(
            command,
            highlightSpans: spans,
            isHighRisk: brief?.riskLevel == .high,
            hasMixedKinds: false
        )
    }

    private func shortcutBadge(for action: VigilHotKeyAction) -> String? {
        nil
    }

    private func submitDeny(withReason: Bool) {
        let trimmed = withReason ? cleanText(denyReasonText) : nil
        if withReason && trimmed == nil {
            return
        }
        let formattedReason = trimmed.map { InteractionPromptCard.formattedFeedbackDenyReason($0) }
        let suggestion = effectiveBrief?.denyRuleSuggestion
        let shouldPersist = !isAxDrivenTransport && persistDenyRuleChecked && suggestion != nil
        if !shouldPersist,
           let draft = IncidentRuleDraftBuilder.fromDeniedInteraction(
               request,
               cwd: store.owningWorkspace(for: request)?.cwd
           ) {
            store.offerDeniedRuleDraft(draft)
        }
        disengageDenyReasonInput(for: request.requestId, collapse: false)
        respond(
            action: .deny,
            reason: formattedReason,
            persistDenyRule: shouldPersist ? true : nil,
            denyRulePattern: shouldPersist ? suggestion?.regexPattern : nil
        )
    }

    private var permissionButtons: some View {
        HStack(spacing: 8) {
            if isOpenHostOnlyMode {
                Spacer(minLength: 12)

                if !AXIsProcessTrusted() {
                    InteractionActionButton(
                        title: "去系统设置授权",
                        style: .neutral
                    ) {
                        PermissionDragOverlay.shared.openAccessibilitySettingsAndShow()
                    }
                }

                InteractionActionButton(
                    title: "交回原窗口处理",
                    tint: PulsePalette.sky,
                    style: .filled
                ) {
                    openHostPanel()
                }
                .help("关闭此提醒卡片，并切回原终端或 IDE 窗口操作")
            } else if isAxDrivenTransport {
                InteractionActionButton(
                    title: "拒绝",
                    tint: PulsePalette.coral,
                    style: .ghostDestructive,
                    shortcutBadge: shortcutBadge(for: .deny)
                ) {
                    store.respondToNativeAxInteraction(
                        requestId: request.requestId,
                        choice: .deny
                    )
                }

                Spacer(minLength: 12)

                InteractionActionButton(
                    title: "允许本次",
                    tint: PulsePalette.emerald,
                    style: .filled,
                    shortcutBadge: shortcutBadge(for: .approve)
                ) {
                    store.respondToNativeAxInteraction(
                        requestId: request.requestId,
                        choice: .allowOnce
                    )
                }
            } else {
                HStack(spacing: 7) {
                    if !showDenyReasonField {
                        InteractionActionButton(
                            title: "拒绝",
                            tint: PulsePalette.coral,
                            style: .ghostDestructive,
                            shortcutBadge: shortcutBadge(for: .deny)
                        ) {
                            submitDeny(withReason: false)
                        }
                    } else {
                        InteractionActionButton(
                            title: "发送意见并退回",
                            tint: hasDenyReasonText ? PulsePalette.coral : PulsePalette.bodyText,
                            style: hasDenyReasonText ? .filled : .neutral,
                            shortcutBadge: shortcutBadge(for: .deny),
                            isDisabled: !hasDenyReasonText
                        ) {
                            submitDeny(withReason: true)
                        }

                        InteractionActionButton(
                            title: "直接拒绝",
                            tint: PulsePalette.coral,
                            style: .ghostDestructive
                        ) {
                            submitDeny(withReason: false)
                        }
                    }
                }

                Spacer(minLength: 12)

                let isZeroDiffPrePush = InteractionPromptCard.isZeroDiffPrePushMutation(gitDiffSnapshot)
                if isZeroDiffPrePush && !showDenyReasonField {
                    HStack(spacing: 7) {
                        InteractionActionButton(
                            title: "无 Diff 仍放行",
                            style: .neutral,
                            shortcutBadge: shortcutBadge(for: .approve)
                        ) {
                            respond(action: .allow)
                        }

                        InteractionActionButton(
                            title: "退回拆步",
                            tint: PulsePalette.amber,
                            style: .filled
                        ) {
                            respond(
                                action: .deny,
                                reason: InteractionPromptCard.formattedFeedbackDenyReason(
                                    ApprovalDiffReviewSession.splitStepFeedbackTemplate
                                )
                            )
                        }
                        .help("一键退回并要求 AI 先落盘修改供审阅 Diff，再执行推送")
                    }
                } else {
                    InteractionActionButton(
                        title: supportsAlwaysAllowHook ? "允许本次" : "允许执行",
                        tint: PulsePalette.emerald,
                        style: (showDenyReasonField && hasDenyReasonText) ? .neutral : .filled,
                        shortcutBadge: shortcutBadge(for: .approve)
                    ) {
                        respond(action: .allow)
                    }
                }
            }
        }
    }

    // MARK: - ③ 问答形态

    @ViewBuilder
    private var questionSection: some View {
        if questions.isEmpty {
            noQuestionFallback
        } else {
            let index = clampedQuestionIndex
            let item = questions[index]

            VStack(alignment: .leading, spacing: 9) {
                HStack(alignment: .top, spacing: 6) {
                    Text(cleanText(item.question) ?? "请选择一个选项")
                        .font(NotchTypography.cardTitle)
                        .lineSpacing(2)
                        .foregroundStyle(PulsePalette.primaryText)
                        .lineLimit(nil)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    selectionKindPill(isMultiSelect: item.isMultiSelect)
                        .padding(.top, 1)
                }

                optionsList(item: item, questionIndex: index)

                if item.isMultiSelect {
                    Text(multiSelectionSummary(questionIndex: index))
                        .font(NotchTypography.rowSecondary)
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.secondaryText)
                }

                questionBottomBar(questionIndex: index)
            }
        }
    }

    private func selectionKindPill(isMultiSelect: Bool) -> some View {
        let tint = isMultiSelect ? PulsePalette.emerald : PulsePalette.sky
        return Text(isMultiSelect ? "多选" : "单选")
            .font(NotchTypography.microBadge)
            .foregroundStyle(tint)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
                Capsule(style: .continuous)
                    .fill(tint.opacity(0.12))
            )
            .fixedSize()
    }

    private var noQuestionFallback: some View {
        Text("这条请求没有可展示的选项，点击右上角「交回原窗口处理」。")
            .font(NotchTypography.rowSecondaryRegular)
            .lineSpacing(2)
            .foregroundStyle(PulsePalette.secondaryText)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func optionsList(item: InteractionQuestionItem, questionIndex: Int) -> some View {
        ScrollView(.vertical, showsIndicators: true) {
            VStack(spacing: 6) {
                ForEach(Array(item.options.enumerated()), id: \.offset) { entry in
                    optionRow(
                        raw: entry.element,
                        optionIndex: entry.offset,
                        item: item,
                        questionIndex: questionIndex
                    )
                }
            }
            .background(
                GeometryReader { proxy in
                    Color.clear.preference(key: InteractionOptionsHeightKey.self, value: proxy.size.height)
                }
            )
        }
        .frame(height: optionsContentHeight > 0 ? min(optionsContentHeight, Self.optionsMaxHeight) : nil)
        .frame(maxHeight: Self.optionsMaxHeight)
        .onPreferenceChange(InteractionOptionsHeightKey.self) { height in
            guard height > 0, abs(height - optionsContentHeight) >= 0.5 else { return }
            optionsContentHeight = height
        }
    }

    private func optionRow(
        raw: String,
        optionIndex: Int,
        item: InteractionQuestionItem,
        questionIndex: Int
    ) -> some View {
        let split = Self.splitRecommendation(raw)
        let selected = isSelected(optionIndex: optionIndex, item: item, questionIndex: questionIndex)

        return InteractionOptionRow(
            text: split.text,
            isRecommended: split.isRecommended,
            isSelected: selected,
            isMultiSelect: item.isMultiSelect
        ) {
            toggle(optionIndex: optionIndex, item: item, questionIndex: questionIndex)
        }
    }

    /// 底部：补充输入 + [跳过] + [下一题 →] / [提交]
    private func questionBottomBar(questionIndex: Int) -> some View {
        let isLast = questionIndex >= questions.count - 1
        let isSingleOrLast = isLast || questions.count == 1
        let ready = hasAnswer(questionIndex: questionIndex)

        return HStack(spacing: 8) {
            if isEditingQuestionCustomText {
                TextField("补充说明（可选）…", text: customTextBinding(questionIndex))
                    .textFieldStyle(.plain)
                    .font(NotchTypography.rowSecondaryRegular)
                    .foregroundStyle(PulsePalette.primaryText)
                    .focused($isQuestionCustomTextFocused)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.black.opacity(0.35))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .stroke(
                                isQuestionCustomTextFocused ? PulsePalette.sky.opacity(0.35) : PulsePalette.hairline,
                                lineWidth: 0.5
                            )
                    )
            } else {
                let previewText = cleanText(customTexts[questionIndex])
                Button {
                    engageQuestionCustomTextInput()
                } label: {
                    Text(previewText ?? "补充说明（可选）…")
                        .font(NotchTypography.rowSecondaryRegular)
                        .foregroundStyle(previewText != nil ? PulsePalette.primaryText : PulsePalette.tertiaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.black.opacity(0.35))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(PulsePalette.hairline, lineWidth: 0.5)
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
            }

            Button {
                skipCurrent()
            } label: {
                Text(isSingleOrLast ? "跳过并继续" : "跳过")
                    .font(NotchTypography.rowSecondary)
                    .lineLimit(1)
                    .foregroundStyle(PulsePalette.secondaryText)
                    .padding(.horizontal, 6)
                    .frame(height: 26)
                    .contentShape(Rectangle())
                    .fixedSize()
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .help(isSingleOrLast ? "不作选择，直接让 AI 自行决定并关闭卡片" : "跳过此题，继续下一题")

            if isSingleOrLast {
                InteractionActionButton(
                    title: "提交",
                    tint: PulsePalette.secondaryText,
                    style: ready ? .primaryWhite : .subtle
                ) {
                    submit()
                }
            } else {
                InteractionActionButton(
                    title: "下一题 →",
                    tint: PulsePalette.sky,
                    style: .outline
                ) {
                    stepQuestion(1)
                }
            }
        }
    }

    // MARK: - 共享动作

    private func openHostPanel() {
        if isNativeAxRequestId {
            store.respondToNativeAxInteraction(
                requestId: request.requestId,
                choice: .openPanel
            )
        } else {
            respond(action: .fallbackNative)
            if !store.isPinned {
                store.setExpanded(false)
            }
            Task { @MainActor in
                await HostWindowNavigator.navigateToSession(
                    agentType: request.agentType,
                    sessionId: request.sessionId,
                    cwd: request.cwd,
                    projectName: request.projectName,
                    terminal: request.terminal
                )
            }
        }
    }

    private func openRulesFromProvenance() {
        let target = InteractionPromptCard.rulesNavigationTarget(for: ruleProvenance)
        switch target {
        case let .autoGuard(anchorId):
            SettingsNavigationModel.requestPendingRulesSubtab(.autoGuards)
            SettingsNavigationModel.requestPendingScrollTarget(anchorId)
        case let .customRule(ruleId):
            SettingsNavigationModel.requestPendingRulesSubtab(.customRules)
            if let ruleId, !ruleId.isEmpty {
                SettingsNavigationModel.requestPendingInspectPolicyRuleId(ruleId)
            }
        case .customRulesTab:
            SettingsNavigationModel.requestPendingRulesSubtab(.customRules)
        }
        SettingsWindowController.open(tab: .rulesAndAudit, store: store)
        SettingsNavigationModel.flushPendingRulesNavigationIfActive()
    }

    private func excludeCurrentProjectAndAllow() {
        let displayName = resolvedProjectDisplayName
        switch ruleProvenance {
        case .autoGuardDangerousCommand:
            store.addDangerousCommandExcludedProject(request.cwd)
            respond(action: .allow)
            store.showToast("已将「\(displayName)」加入高危确认白名单并放行本次")
        case .autoGuardGitPushRelease:
            store.addGitPushAndReleaseExcludedProject(request.cwd)
            respond(action: .allow)
            store.showToast("已将「\(displayName)」豁免出推送与发版确认并放行本次")
        case let .customRuleGlobal(ruleId):
            guard let ruleId,
                  let rule = store.approvalAudit.persistedRules.first(where: {
                      $0.id == ruleId
                          && $0.scope == .global
                          && $0.action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "confirm"
                  }) else {
                return
            }
            let nextExcluded = VigilRuleExcludeProjectsPicker.adding(
                request.cwd,
                to: rule.normalizedExcludeProjects
            )
            store.upsertPolicyRule(
                scope: rule.scope,
                cwd: rule.cwd,
                ruleId: rule.id,
                pattern: rule.pattern,
                action: rule.action,
                reason: rule.reason,
                enabled: rule.enabled,
                excludeProjects: nextExcluded
            )
            respond(action: .allow)
            store.showToast("已将「\(displayName)」排除出该全局规则并放行本次")
        default:
            break
        }
    }

    private func openRulesButton() -> some View {
        InteractionSecondaryChromeButton(
            title: "规则",
            systemImage: "slider.horizontal.3",
            iconSize: 9,
            iconWeight: .medium,
            iconSpacing: 3,
            font: NotchTypography.rowSecondary,
            horizontalPadding: 8,
            verticalPadding: 0,
            fixedHeight: 22
        ) {
            openRulesFromProvenance()
        }
        .help(InteractionPromptCard.provenanceHelpText(for: ruleProvenance))
    }

    /// 一键退让：把这条请求交回原窗口处理，并立即直达对应终端或宿主应用窗口。
    private func fallbackNativeButton() -> some View {
        InteractionSecondaryChromeButton(
            title: "交回原窗口处理",
            font: NotchTypography.rowSecondary,
            horizontalPadding: 8,
            verticalPadding: 0,
            fixedHeight: 22
        ) {
            openHostPanel()
        }
        .help("关闭此提醒卡片，并切回原终端或 IDE 窗口操作")
    }

    private func respond(
        action: InteractionAction,
        reason: String? = nil,
        persistDenyRule: Bool? = nil,
        denyRulePattern: String? = nil
    ) {
        store.respondToInteraction(
            InteractionResponse(
                requestId: request.requestId,
                action: action,
                reason: reason,
                persistDenyRule: persistDenyRule,
                denyRulePattern: denyRulePattern,
                diffFileCount: gitDiffSnapshot?.totalFileCount,
                hasPrePushWarning: gitDiffSnapshot.map { $0.prePushWarning != nil }
            )
        )
    }

    private func respond(action: InteractionAction, answers: [InteractionAnswer]) {
        store.respondToInteraction(
            InteractionResponse(requestId: request.requestId, action: action, answers: answers)
        )
    }

    // MARK: - 选择态

    private func isSelected(optionIndex: Int, item: InteractionQuestionItem, questionIndex: Int) -> Bool {
        if item.isMultiSelect {
            return (multiChoices[questionIndex] ?? []).contains(optionIndex)
        }
        return singleChoices[questionIndex] == optionIndex
    }

    private func toggle(optionIndex: Int, item: InteractionQuestionItem, questionIndex: Int) {
        if item.isMultiSelect {
            var picks = multiChoices[questionIndex] ?? []
            if picks.contains(optionIndex) {
                picks.remove(optionIndex)
            } else {
                picks.insert(optionIndex)
            }
            multiChoices[questionIndex] = picks
            skippedQuestions.remove(questionIndex)
            return
        }

        singleChoices[questionIndex] = optionIndex
        skippedQuestions.remove(questionIndex)
        if questions.count > 1, questionIndex < questions.count - 1 {
            disengageQuestionCustomTextInput(for: request.requestId)
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                self.questionIndex = questionIndex + 1
            }
        }
    }

    private func customTextBinding(_ index: Int) -> Binding<String> {
        Binding(
            get: { customTexts[index] ?? "" },
            set: { customTexts[index] = $0 }
        )
    }

    private func multiSelectionSummary(questionIndex: Int) -> String {
        let count = (multiChoices[questionIndex] ?? []).count
        return count == 0 ? "可勾选多项 · 已选 0 项" : "可勾选多项 · 已选 \(count) 项"
    }

    private func hasAnswer(questionIndex: Int) -> Bool {
        guard questions.indices.contains(questionIndex) else { return false }
        let item = questions[questionIndex]
        let picked: Bool
        if item.isMultiSelect {
            picked = !(multiChoices[questionIndex] ?? []).isEmpty
        } else {
            picked = singleChoices[questionIndex] != nil
        }
        if picked { return true }
        return !(customTexts[questionIndex] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// 当前题选中的原始选项文案（回传用后端原字符串，不做推荐前缀剥壳）。
    private func pickedOptions(questionIndex: Int) -> [String] {
        guard questions.indices.contains(questionIndex) else { return [] }
        let item = questions[questionIndex]
        let indices: [Int]
        if item.isMultiSelect {
            indices = (multiChoices[questionIndex] ?? []).sorted()
        } else if let single = singleChoices[questionIndex] {
            indices = [single]
        } else {
            indices = []
        }
        return indices.compactMap { index in
            guard item.options.indices.contains(index) else { return nil }
            return item.options[index].trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    // MARK: - 内联输入焦点生命周期（点击后才临时允许面板接焦点）

    private func engageDenyReasonInput(prefill: String? = nil) {
        let requestIdSnapshot = request.requestId
        if let prefill {
            denyReasonText = prefill
        }
        isMoreActionsExpanded = false
        isDenyReasonInputEngaged = true
        store.setInlineInputActive(id: Self.denyInlineInputId(for: requestIdSnapshot), active: true)
        withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
            showDenyReasonField = true
        }
        Task { @MainActor in
            isDenyReasonFocused = true
            try? await Task.sleep(nanoseconds: 35_000_000)
            if showDenyReasonField && isDenyReasonInputEngaged && !isDenyReasonFocused && request.requestId == requestIdSnapshot {
                isDenyReasonFocused = true
            }
        }
    }

    private func disengageDenyReasonInput(for requestId: String, collapse: Bool) {
        store.setInlineInputActive(id: Self.denyInlineInputId(for: requestId), active: false)
        isDenyReasonInputEngaged = false
        isDenyReasonFocused = false
        if collapse {
            showDenyReasonField = false
        }
    }

    private func engageQuestionCustomTextInput() {
        let requestIdSnapshot = request.requestId
        isEditingQuestionCustomText = true
        store.setInlineInputActive(id: Self.questionInlineInputId(for: requestIdSnapshot), active: true)
        Task { @MainActor in
            isQuestionCustomTextFocused = true
            try? await Task.sleep(nanoseconds: 35_000_000)
            if isEditingQuestionCustomText && !isQuestionCustomTextFocused && request.requestId == requestIdSnapshot {
                isQuestionCustomTextFocused = true
            }
        }
    }

    private func disengageQuestionCustomTextInput(for requestId: String) {
        store.setInlineInputActive(id: Self.questionInlineInputId(for: requestId), active: false)
        isEditingQuestionCustomText = false
        isQuestionCustomTextFocused = false
    }

    private func clearAllInlineInputs(for requestId: String) {
        disengageDenyReasonInput(for: requestId, collapse: false)
        disengageQuestionCustomTextInput(for: requestId)
    }

    // MARK: - 提交 / 跳过

    private func skipCurrent() {
        disengageQuestionCustomTextInput(for: request.requestId)
        let index = clampedQuestionIndex
        skippedQuestions.insert(index)
        singleChoices[index] = nil
        multiChoices[index] = nil
        customTexts[index] = ""

        if index < questions.count - 1 {
            withAnimation(reduceMotion ? nil : NotchMotion.stateChange) {
                questionIndex = index + 1
            }
        } else {
            submit()
        }
    }

    private func submit() {
        disengageQuestionCustomTextInput(for: request.requestId)
        var answers: [InteractionAnswer] = []
        for (index, _) in questions.enumerated() {
            let picks = pickedOptions(questionIndex: index)
            let text = (customTexts[index] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let isBlank = picks.isEmpty && text.isEmpty
            let wasSkipped = skippedQuestions.contains(index) || isBlank
            answers.append(
                InteractionAnswer(
                    questionIndex: index,
                    selectedOptions: picks,
                    customText: text.isEmpty ? nil : text,
                    skipped: wasSkipped ? true : nil
                )
            )
        }
        respond(action: .answer, answers: answers)
    }

    // MARK: - 文本辅助

    private func cleanText(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// 自动识别 `(Recommended)` / `(推荐)` 前缀：剥掉前缀文本，另行渲染一枚柔和「推荐」标签。
    static func splitRecommendation(_ raw: String) -> (text: String, isRecommended: Bool) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return ("", false) }
        let lowered = trimmed.lowercased()
        let prefixes = ["(recommended)", "[recommended]", "（recommended）", "(推荐)", "（推荐）", "[推荐]"]
        for prefix in prefixes where lowered.hasPrefix(prefix) {
            let rest = String(trimmed.dropFirst(prefix.count))
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return (rest.isEmpty ? trimmed : rest, true)
        }
        return (trimmed, false)
    }
}

// ============================================================================
// 小原语：原生风格操作按钮 / 倒计时
// ============================================================================

struct InteractionZeroShiftButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.80 : 1.0)
            .animation(reduceMotion ? nil : NotchMotion.press, value: configuration.isPressed)
    }
}

struct InteractionSecondaryChromeButton: View {
    let title: String
    var systemImage: String? = nil
    var iconSize: CGFloat = 10
    var iconWeight: Font.Weight = .semibold
    var iconSpacing: CGFloat = 4
    var font: Font = NotchTypography.rowSecondaryStrong
    var horizontalPadding: CGFloat = 10
    var verticalPadding: CGFloat = 6
    var fixedHeight: CGFloat? = nil
    var warmHoverAccent: Bool = false
    var isQuiet: Bool = false
    var isLoading: Bool = false
    var isDisabled: Bool = false
    let action: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var activeHover: Bool { isHovered && !isDisabled }

    var body: some View {
        Button(action: action) {
            HStack(spacing: iconSpacing) {
                if isLoading {
                    ProgressView()
                        .controlSize(.mini)
                } else if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: iconSize, weight: iconWeight))
                }
                Text(title)
                    .font(font)
                    .lineLimit(1)
            }
            .foregroundStyle(foreground)
            .padding(.horizontal, horizontalPadding)
            .padding(.vertical, fixedHeight == nil ? verticalPadding : 0)
            .frame(height: fixedHeight)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(background)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .stroke(stroke, lineWidth: 0.5)
            )
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .fixedSize()
        }
        .buttonStyle(InteractionZeroShiftButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.42 : 1.0)
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
    }

    private var foreground: Color {
        if warmHoverAccent && activeHover {
            return PulsePalette.coral.opacity(0.92)
        }
        if isQuiet {
            return activeHover ? PulsePalette.primaryText : PulsePalette.secondaryText
        }
        return activeHover ? PulsePalette.primaryText : PulsePalette.bodyText
    }

    private var background: Color {
        if isQuiet {
            if warmHoverAccent && activeHover {
                return PulsePalette.coral.opacity(0.08)
            }
            return Color.white.opacity(activeHover ? 0.065 : 0.0)
        }
        if warmHoverAccent && activeHover {
            return PulsePalette.coral.opacity(0.09)
        }
        return Color.white.opacity(activeHover ? 0.13 : 0.065)
    }

    private var stroke: Color {
        if isQuiet {
            return Color.clear
        }
        if warmHoverAccent && activeHover {
            return PulsePalette.coral.opacity(0.24)
        }
        return Color.white.opacity(activeHover ? 0.20 : 0.11)
    }
}

struct InteractionActionButton: View {
    enum Style {
        case filled
        case primaryWhite
        case outline
        case subtle
        case neutral
        case quiet
        case ghostDestructive
    }

    let title: String
    var tint: Color = PulsePalette.bodyText
    let style: Style
    var shortcutBadge: String? = nil
    var isDisabled: Bool = false
    let action: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var activeHover: Bool { isHovered && !isDisabled }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Text(title)
                    .font(style == .quiet ? NotchTypography.rowSecondary : NotchTypography.rowSecondaryStrong)
                    .lineLimit(1)

                if let shortcutBadge, !shortcutBadge.isEmpty {
                    Text(shortcutBadge)
                        .font(NotchTypography.microBadgeMono)
                        .foregroundStyle(badgeForeground)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 1)
                        .background(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(badgeBackground)
                        )
                        .lineLimit(1)
                }
            }
            .foregroundStyle(foreground)
            .padding(.horizontal, style == .quiet ? 8 : 11)
            .frame(height: 27)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(background)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(stroke, lineWidth: strokeLineWidth)
            )
            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .fixedSize()
        }
        .buttonStyle(InteractionZeroShiftButtonStyle())
        .focusable(false)
        .focusEffectDisabled()
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.42 : 1.0)
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
    }

    private var badgeForeground: Color {
        switch style {
        case .filled, .primaryWhite:
            return Color.black.opacity(0.62)
        case .ghostDestructive:
            return activeHover ? PulsePalette.coral.opacity(0.85) : PulsePalette.secondaryText.opacity(0.80)
        case .outline, .subtle, .neutral, .quiet:
            return PulsePalette.secondaryText.opacity(0.85)
        }
    }

    private var badgeBackground: Color {
        switch style {
        case .filled, .primaryWhite:
            return Color.black.opacity(0.12)
        case .ghostDestructive:
            return activeHover ? PulsePalette.coral.opacity(0.14) : Color.white.opacity(0.06)
        case .outline, .subtle, .neutral:
            return Color.white.opacity(0.08)
        case .quiet:
            return Color.white.opacity(0.06)
        }
    }

    private var foreground: Color {
        switch style {
        case .filled:
            return Color.black.opacity(0.90)
        case .primaryWhite:
            return PulsePalette.darkButtonLabel
        case .outline:
            return tint.opacity(activeHover ? 1.0 : 0.92)
        case .subtle:
            return tint.opacity(activeHover ? 0.88 : 0.75)
        case .neutral:
            return activeHover ? PulsePalette.primaryText : PulsePalette.bodyText
        case .quiet:
            return activeHover ? PulsePalette.primaryText : PulsePalette.secondaryText
        case .ghostDestructive:
            return activeHover ? PulsePalette.coral : PulsePalette.secondaryText
        }
    }

    private var background: Color {
        switch style {
        case .filled:
            return tint.opacity(activeHover ? 0.96 : 0.86)
        case .primaryWhite:
            return activeHover ? Color.white : PulsePalette.primaryText
        case .outline:
            return tint.opacity(activeHover ? 0.14 : 0.08)
        case .subtle:
            return tint.opacity(activeHover ? 0.16 : 0.10)
        case .neutral:
            return activeHover ? PulsePalette.silkSubFillHover : Color.clear
        case .quiet:
            return activeHover ? PulsePalette.silkSubFillHover : Color.clear
        case .ghostDestructive:
            return activeHover ? PulsePalette.coral.opacity(0.10) : Color.clear
        }
    }

    private var stroke: Color {
        switch style {
        case .filled, .primaryWhite, .quiet:
            return Color.clear
        case .outline:
            return tint.opacity(activeHover ? 0.36 : 0.24)
        case .subtle:
            return tint.opacity(activeHover ? 0.28 : 0.18)
        case .neutral:
            return PulsePalette.hairline
        case .ghostDestructive:
            return activeHover ? PulsePalette.coral.opacity(0.24) : PulsePalette.hairline
        }
    }

    private var strokeLineWidth: CGFloat {
        switch style {
        case .neutral, .ghostDestructive:
            return 0.75
        default:
            return 0.5
        }
    }
}

private struct InteractionOptionRow: View {
    let text: String
    let isRecommended: Bool
    let isSelected: Bool
    let isMultiSelect: Bool
    let action: () -> Void

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: 8) {
                marker
                    .padding(.top, 2)

                Text(text)
                    .font(isSelected ? NotchTypography.rowPrimary : NotchTypography.rowPrimaryRegular)
                    .lineSpacing(2)
                    .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.bodyText)
                    .lineLimit(nil)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if isRecommended {
                    Text("推荐")
                        .font(NotchTypography.microBadge)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(
                            Capsule(style: .continuous)
                                .fill(PulsePalette.silkSliderFill)
                        )
                        .fixedSize()
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(
                        isSelected
                            ? PulsePalette.sky.opacity(0.10)
                            : (isHovered ? PulsePalette.silkSubFillHover : PulsePalette.silkSubFill)
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .stroke(
                        isSelected ? PulsePalette.sky.opacity(0.32) : Color.clear,
                        lineWidth: 0.75
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            withAnimation(reduceMotion ? nil : NotchMotion.hover) {
                isHovered = hovering
            }
        }
    }

    @ViewBuilder
    private var marker: some View {
        if isMultiSelect {
            RoundedRectangle(cornerRadius: 4, style: .continuous)
                .fill(isSelected ? PulsePalette.sky : Color.white.opacity(0.04))
                .frame(width: 14, height: 14)
                .overlay(
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .stroke(isSelected ? PulsePalette.sky : PulsePalette.secondaryText.opacity(0.5), lineWidth: 1.2)
                )
                .overlay(
                    Image(systemName: "checkmark")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(PulsePalette.darkButtonLabel)
                        .opacity(isSelected ? 1 : 0)
                )
        } else {
            ZStack {
                Circle()
                    .fill(isSelected ? PulsePalette.sky.opacity(0.18) : Color.clear)
                    .frame(width: 14, height: 14)
                Circle()
                    .stroke(isSelected ? PulsePalette.sky : PulsePalette.secondaryText.opacity(0.5), lineWidth: 1.25)
                    .frame(width: 14, height: 14)
                if isSelected {
                    Circle()
                        .fill(PulsePalette.sky)
                        .frame(width: 6, height: 6)
                }
            }
            .frame(width: 14, height: 14)
        }
    }
}

// MARK: - Focused Command Excerpt Builder & Headline Resolution

enum ApprovalCommandHighlightKind: Equatable, Sendable {
    case ruleTrigger
    case incidentalHighRisk
}

struct ApprovalCommandHighlightSpan: Equatable, Sendable {
    let range: NSRange
    let kind: ApprovalCommandHighlightKind
}

struct ApprovalCommandExcerptSegment: Equatable, Sendable {
    let text: String
    let hasLeadingEllipsis: Bool
    let hasTrailingEllipsis: Bool
    let startLine: Int
    let kind: ApprovalCommandHighlightKind
    /// 相对 `text` 的 UTF-16 高亮分段。
    let highlightSpans: [ApprovalCommandHighlightSpan]

    /// 相对 `text` 的 UTF-16 高亮范围。
    var highlightRanges: [NSRange] {
        highlightSpans.map(\.range)
    }
}

struct ApprovalCommandExcerpt: Equatable, Sendable {
    let segments: [ApprovalCommandExcerptSegment]
    /// 展开查看完整命令时使用的 UTF-16 高亮分段。
    let fullHighlightSpans: [ApprovalCommandHighlightSpan]
    /// 展开查看完整命令时使用的 UTF-16 高亮范围。
    var fullHighlightRanges: [NSRange] {
        fullHighlightSpans.map(\.range)
    }
    let isExcerpted: Bool
    let totalLineCount: Int
    let totalMatchCount: Int
    let ruleMatchCount: Int
    let incidentalHighRiskCount: Int
    let hasHiddenMatches: Bool
}

struct ApprovalHeadlinePresentation: Equatable, Sendable {
    let headline: String
    let isExplicitPolicyRule: Bool
    let matchedRuleId: String?
    let incidentalHighRiskHeadline: String?

    private static let reasonRuleSuffixRegex = try? NSRegularExpression(
        pattern: #"【(?:仓库|全局|项目)(?:门禁|红线拦截)\s*·\s*[^】]+】(.+)"#,
        options: [.dotMatchesLineSeparators]
    )

    static func resolve(
        request: InteractionRequest,
        persistedRules: [PersistedCommandGuardSummary],
        brief: ApprovalDecisionBrief?,
        excerpt: ApprovalCommandExcerpt,
        isPlanReviewMode: Bool = false,
        isAxDrivenTransport: Bool = false
    ) -> ApprovalHeadlinePresentation {
        let candidateIds = ApprovalCommandExcerptBuilder.extractRuleIds(from: request)
            .filter { $0 != "内置高危命令门禁" }

        for ruleId in candidateIds {
            if let ruleTitle = resolveExplicitRuleTitle(
                ruleId: ruleId,
                request: request,
                persistedRules: persistedRules
            ) {
                let incidental: String?
                if brief?.riskLevel == .high,
                   excerpt.incidentalHighRiskCount > 0,
                   let briefHeadline = brief?.headline.trimmingCharacters(in: .whitespacesAndNewlines),
                   !briefHeadline.isEmpty,
                   briefHeadline != ruleTitle {
                    incidental = briefHeadline
                } else {
                    incidental = nil
                }

                return ApprovalHeadlinePresentation(
                    headline: ruleTitle,
                    isExplicitPolicyRule: true,
                    matchedRuleId: ruleId,
                    incidentalHighRiskHeadline: incidental
                )
            }
        }

        let trimmedBriefHeadline = brief?.headline.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawTool = request.toolName.trimmingCharacters(in: .whitespacesAndNewlines)
        let mcpEditHeadline = Self.mcpFileEditHeadline(for: request)
        let briefIsGenericOrRawTool = trimmedBriefHeadline.isEmpty
            || trimmedBriefHeadline == "执行工作区命令"
            || (!rawTool.isEmpty && trimmedBriefHeadline.contains(rawTool))
            || trimmedBriefHeadline == request.permissionHeadline

        let fallbackHeadline: String
        if let mcpEditHeadline, briefIsGenericOrRawTool {
            fallbackHeadline = mcpEditHeadline
        } else if !trimmedBriefHeadline.isEmpty {
            fallbackHeadline = trimmedBriefHeadline
        } else if isPlanReviewMode {
            fallbackHeadline = "Agent 已完成规划，请确认是否执行"
        } else if isAxDrivenTransport {
            fallbackHeadline = "请求授权执行操作"
        } else {
            fallbackHeadline = request.permissionHeadline
        }

        return ApprovalHeadlinePresentation(
            headline: fallbackHeadline,
            isExplicitPolicyRule: false,
            matchedRuleId: nil,
            incidentalHighRiskHeadline: nil
        )
    }

    private static let mcpFileEditToolNames: Set<String> = [
        "mcp_agy-fast_fast_apply_edits",
        "apply_edits",
        "edit_file",
        "write_file",
    ]

    private static func mcpFileEditHeadline(for request: InteractionRequest) -> String? {
        let tool = request.toolName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard mcpFileEditToolNames.contains(tool) else { return nil }
        let reason = request.reason ?? ""
        if request.policyRuleSource == .immuneGuard
            || request.policyRuleSources?.contains("immune_guard") == true
            || reason.contains("受保护") {
            return "修改受保护文件"
        }
        return "修改工作区文件"
    }

    private static func resolveExplicitRuleTitle(
        ruleId: String,
        request: InteractionRequest,
        persistedRules: [PersistedCommandGuardSummary]
    ) -> String? {
        if let presetTitle = BalancedGuardrailPack.allKnownRules
            .first(where: { $0.id == ruleId })?
            .shortTitle
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !presetTitle.isEmpty {
            return presetTitle
        }

        if let ruleReason = persistedRules
            .first(where: { $0.id == ruleId })?
            .reason
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !ruleReason.isEmpty {
            return ruleReason
        }

        if let reason = request.reason, let regex = reasonRuleSuffixRegex {
            let nsReason = reason as NSString
            let full = NSRange(location: 0, length: nsReason.length)
            if let match = regex.firstMatch(in: reason, options: [], range: full),
               match.numberOfRanges > 1 {
                let suffix = nsReason.substring(with: match.range(at: 1))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !suffix.isEmpty {
                    return suffix
                }
            }
        }

        return nil
    }
}

enum ApprovalCommandExcerptBuilder {
    private struct ExcerptCluster {
        var start: Int
        var end: Int
        let kind: ApprovalCommandHighlightKind
        var hits: [NSRange]
    }

    private static let reasonRuleIdRegex = try? NSRegularExpression(
        pattern: #"【(?:仓库|全局|项目)(?:门禁|红线拦截)\s*·\s*([^】]+)】"#,
        options: []
    )

    private static let gitGlobalFlagsPattern =
        #"(?:\s+-C\s+(?:"[^"]*"|'[^']*'|\S+)|\s+-c\s+(?:"[^"]*"|'[^']*'|\S+)|\s+--git-dir(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)|\s+--work-tree(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)|\s+--no-pager)*"#

    private static let headlessGitPatterns: [NSRegularExpression] = [
        #"\bgit"# + gitGlobalFlagsPattern + #"\s+(?:push|commit)\b[^\n;&|]*"#,
    ].compactMap { try? NSRegularExpression(pattern: $0, options: []) }

    private static let builtInDangerousPatterns: [NSRegularExpression] = [
        #"\brm\b[^\n;&|]*\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b[^\n;&|]*"#,
        #"\bsudo\s+[^\n;&|]*"#,
        #"\bchmod\s+(?:-[A-Za-z-]+\s+)*(?:0?777)\b[^\n;&|]*"#,
        #"\bchown\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*R\b[^\n;&|]*"#,
        #"\bgit"# + gitGlobalFlagsPattern + #"\s+push\b[^\n;&|]*?(?:--force(?:-with-lease|-if-includes)?\b|(?:^|\s)-[a-zA-Z]*f[a-zA-Z]*\b)[^\n;&|]*"#,
        #"\bgit"# + gitGlobalFlagsPattern + #"\s+reset\b[^\n;&|]*--hard\b[^\n;&|]*"#,
        #"\bgit"# + gitGlobalFlagsPattern + #"\s+clean\b[^\n;&|]*(?:-[a-zA-Z]*f|--force\b)[^\n;&|]*"#,
        #"\bgit"# + gitGlobalFlagsPattern + #"\s+checkout\b[^\n;&|]*\s(?:-f\b|--force\b)[^\n;&|]*"#,
        #"\bgit"# + gitGlobalFlagsPattern + #"\s+checkout\b[^\n;&|]*\s--\s+(?:[^\s;&|]+\s+)*(?:\.(?:\/|\s|$|[;&|])|\.\.(?:\/|\s|$|[;&|])|\/(?:\s|$|[;&|])|:\/|:\(|[^\s;&|]*[*?\[$`][^\s;&|]*|[^\s;&|]*\/(?:\s|$|[;&|])|(?:[^\s;&|]*\/)?[^.\s\/;&|]+(?:\s|$|[;&|]))[^\n;&|]*"#,
        #"\bgit"# + gitGlobalFlagsPattern + #"\s+switch\b[^\n;&|]*\s--discard-changes\b[^\n;&|]*"#,
        #"\bgit"# + gitGlobalFlagsPattern + #"\s+stash\s+(?:drop|clear)\b[^\n;&|]*"#,
        #"\bgit"# + gitGlobalFlagsPattern + #"\s+restore\b(?![^\n;&|]*(?:--staged\b|-[a-zA-Z]*S[a-zA-Z]*\b)(?![^\n;&|]*(?:--worktree\b|-[a-zA-Z]*W[a-zA-Z]*\b)))[^\n;&|]*\s(?:\.(?:\/|\s|$|[;&|])|\.\.(?:\/|\s|$|[;&|])|\/(?:\s|$|[;&|])|:\/|:\(|[^\s;&|]*[*?\[$`][^\s;&|]*|[^\s;&|]*\/(?:\s|$|[;&|])|(?:[^\s;&|]*\/)?[^.\s\/;&|]+(?:\s|$|[;&|]))[^\n;&|]*"#,
        #"\bmkfs(?:\.[A-Za-z0-9]+)?\b[^\n;&|]*"#,
        #"\bdd\s+[^\n;&|]*\bif=[^\n;&|]*"#,
        #"\bfind\b[^\n;&|]*\s-delete\b[^\n;&|]*"#,
        #"\bkill\s+(?:-\S+\s+)*(?:-9\b|-KILL\b|-SIGKILL\b|(?:-s|--signal)(?:=|\s+)(?:9|KILL|SIGKILL)\b)[^\n;&|]*"#,
        #"\bpkill\s+(?:-\S+\s+)*(?:-9\b|-KILL\b|-SIGKILL\b|(?:-s|--signal)(?:=|\s+)(?:9|KILL|SIGKILL)\b)[^\n;&|]*"#,
        #"\bkillall\b[^\n;&|]*"#,
    ].compactMap { try? NSRegularExpression(pattern: $0, options: []) }

    static func build(
        command: String,
        request: InteractionRequest,
        persistedRules: [PersistedCommandGuardSummary],
        brief: ApprovalDecisionBrief?,
        beforeContext: Int = 24,
        afterContext: Int = 32,
        maxSegments: Int = 3
    ) -> ApprovalCommandExcerpt {
        let ns = command as NSString
        let totalLineCount = max(
            1,
            command.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).count
        )
        let matches = resolveTriggerSpans(
            in: command,
            request: request,
            persistedRules: persistedRules,
            brief: brief
        )
        let ruleMatchCount = matches.filter { $0.kind == .ruleTrigger }.count
        let incidentalHighRiskCount = matches.filter { $0.kind == .incidentalHighRisk }.count
        let fullSegmentKind: ApprovalCommandHighlightKind =
            ruleMatchCount > 0 ? .ruleTrigger : (matches.first?.kind ?? .ruleTrigger)
        let fullSegment = ApprovalCommandExcerptSegment(
            text: command,
            hasLeadingEllipsis: false,
            hasTrailingEllipsis: false,
            startLine: 1,
            kind: fullSegmentKind,
            highlightSpans: matches
        )

        guard !matches.isEmpty, ns.length > 100 || totalLineCount > 2 else {
            return ApprovalCommandExcerpt(
                segments: [fullSegment],
                fullHighlightSpans: matches,
                isExcerpted: false,
                totalLineCount: totalLineCount,
                totalMatchCount: matches.count,
                ruleMatchCount: ruleMatchCount,
                incidentalHighRiskCount: incidentalHighRiskCount,
                hasHiddenMatches: false
            )
        }

        // 将距离较近且同类型的命中点归并为同一连续上下文窗口，严禁混合规则命中与附带高危。
        let mergeGap = beforeContext + afterContext + 16
        var clusters: [ExcerptCluster] = []
        for hit in matches {
            let hitEnd = hit.range.location + hit.range.length
            if let last = clusters.last,
               last.kind == hit.kind,
               hit.range.location <= last.end + mergeGap {
                clusters[clusters.count - 1].end = max(last.end, hitEnd)
                clusters[clusters.count - 1].hits.append(hit.range)
            } else {
                clusters.append(
                    ExcerptCluster(
                        start: hit.range.location,
                        end: hitEnd,
                        kind: hit.kind,
                        hits: [hit.range]
                    )
                )
            }
        }

        let limit = max(1, maxSegments)
        let visibleClusters: [ExcerptCluster]
        if clusters.count <= limit {
            visibleClusters = clusters
        } else {
            let hasRule = clusters.contains { $0.kind == .ruleTrigger }
            let hasIncidental = clusters.contains { $0.kind == .incidentalHighRisk }
            if limit >= 2 && hasRule && hasIncidental {
                var selectedIndices = Set<Int>()
                if let firstRuleIdx = clusters.firstIndex(where: { $0.kind == .ruleTrigger }) {
                    selectedIndices.insert(firstRuleIdx)
                }
                if let firstIncidentalIdx = clusters.firstIndex(where: { $0.kind == .incidentalHighRisk }) {
                    selectedIndices.insert(firstIncidentalIdx)
                }
                for idx in clusters.indices where selectedIndices.count < limit {
                    selectedIndices.insert(idx)
                }
                visibleClusters = selectedIndices.sorted().map { clusters[$0] }
            } else {
                visibleClusters = Array(clusters.prefix(limit))
            }
        }

        var builtSegments: [ApprovalCommandExcerptSegment] = []
        var totalExcerptLength = 0

        for cluster in visibleClusters {
            let rawStart = max(0, cluster.start - beforeContext)
            let rawEnd = min(ns.length, cluster.end + afterContext)
            let snappedStart = snapWindowStart(in: ns, candidate: rawStart, limit: cluster.start)
            let snappedEnd = snapWindowEnd(in: ns, candidate: rawEnd, limit: cluster.end)
            guard snappedEnd > snappedStart else { continue }

            let collapsed = collapseNewlinesAndRemap(
                in: ns,
                window: NSRange(location: snappedStart, length: snappedEnd - snappedStart),
                absoluteHits: cluster.hits
            )
            let trimmed = trimEdgeSpacesAndRemap(collapsed.text, highlights: collapsed.highlights)
            guard !trimmed.text.isEmpty else { continue }

            totalExcerptLength += (trimmed.text as NSString).length
            let segmentSpans = trimmed.highlights.map {
                ApprovalCommandHighlightSpan(range: $0, kind: cluster.kind)
            }
            builtSegments.append(
                ApprovalCommandExcerptSegment(
                    text: trimmed.text,
                    hasLeadingEllipsis: snappedStart > 0,
                    hasTrailingEllipsis: snappedEnd < ns.length,
                    startLine: lineNumber(atUTF16Offset: cluster.start, in: ns),
                    kind: cluster.kind,
                    highlightSpans: segmentSpans
                )
            )
        }

        let actuallySavesContent =
            !builtSegments.isEmpty
            && (totalExcerptLength + 18 < ns.length
                || totalLineCount > 2
                || builtSegments.contains { $0.hasLeadingEllipsis || $0.hasTrailingEllipsis })

        guard actuallySavesContent else {
            return ApprovalCommandExcerpt(
                segments: [fullSegment],
                fullHighlightSpans: matches,
                isExcerpted: false,
                totalLineCount: totalLineCount,
                totalMatchCount: matches.count,
                ruleMatchCount: ruleMatchCount,
                incidentalHighRiskCount: incidentalHighRiskCount,
                hasHiddenMatches: false
            )
        }

        return ApprovalCommandExcerpt(
            segments: builtSegments,
            fullHighlightSpans: matches,
            isExcerpted: true,
            totalLineCount: totalLineCount,
            totalMatchCount: matches.count,
            ruleMatchCount: ruleMatchCount,
            incidentalHighRiskCount: incidentalHighRiskCount,
            hasHiddenMatches: clusters.count > visibleClusters.count
        )
    }

    static func footerSummary(for excerpt: ApprovalCommandExcerpt, isExpanded: Bool) -> String? {
        let lineSuffix = excerpt.totalLineCount > 1 ? " · 共 \(excerpt.totalLineCount) 行" : ""

        if excerpt.ruleMatchCount > 0 && excerpt.incidentalHighRiskCount > 0 {
            if excerpt.isExcerpted && isExpanded {
                return "已展开全部（规则命中 \(excerpt.ruleMatchCount) 处 · 附带高危 \(excerpt.incidentalHighRiskCount) 处）\(lineSuffix)"
            }
            if excerpt.isExcerpted && excerpt.hasHiddenMatches {
                return "命中规则 \(excerpt.ruleMatchCount) 处 · 附带高危 \(excerpt.incidentalHighRiskCount) 处（仅显示前 \(excerpt.segments.count) 处）\(lineSuffix)"
            }
            return "命中规则 \(excerpt.ruleMatchCount) 处 · 附带高危 \(excerpt.incidentalHighRiskCount) 处\(lineSuffix)"
        }

        guard excerpt.isExcerpted else {
            return excerpt.totalLineCount > 3 ? "共 \(excerpt.totalLineCount) 行" : nil
        }
        if isExpanded {
            return excerpt.totalMatchCount > 1
                ? "已展开全部（高亮 \(excerpt.totalMatchCount) 处命中）\(lineSuffix)"
                : "已展开完整命令\(lineSuffix)"
        }
        if excerpt.hasHiddenMatches {
            return "共 \(excerpt.totalMatchCount) 处命中（仅显示前 \(excerpt.segments.count) 处）\(lineSuffix)"
        }
        if excerpt.segments.count == 1, let only = excerpt.segments.first {
            if excerpt.totalLineCount > 1 {
                return "命中第 \(only.startLine) 行\(lineSuffix)"
            }
            return "仅显示命中片段"
        }
        if excerpt.totalLineCount > 1 {
            let lineTags = excerpt.segments.map { "L\($0.startLine)" }.joined(separator: "、")
            return "命中 \(excerpt.segments.count) 处（\(lineTags)）\(lineSuffix)"
        }
        return "命中 \(excerpt.segments.count) 处片段"
    }

    static func literalSnippetRanges(in command: String, snippets: [String]) -> [NSRange] {
        let ns = command as NSString
        guard ns.length > 0, !snippets.isEmpty else { return [] }
        let proseRanges = allProseAndCommentRanges(in: ns)
        var found: [NSRange] = []
        for raw in snippets {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            let exactMatches = literalOccurrences(of: trimmed, in: ns, excludingProse: proseRanges)
            if !exactMatches.isEmpty {
                found.append(contentsOf: exactMatches)
                continue
            }
            let unclipped: String?
            if trimmed.hasSuffix("...") {
                unclipped = String(trimmed.dropLast(3)).trimmingCharacters(in: .whitespacesAndNewlines)
            } else if trimmed.hasSuffix("…") {
                unclipped = String(trimmed.dropLast(1)).trimmingCharacters(in: .whitespacesAndNewlines)
            } else {
                unclipped = nil
            }
            if let needle = unclipped, !needle.isEmpty {
                found.append(contentsOf: literalOccurrences(of: needle, in: ns, excludingProse: proseRanges))
            }
        }
        return mergeSortedRanges(found)
    }

    private static func literalOccurrences(
        of snippet: String,
        in ns: NSString,
        excludingProse proseRanges: [NSRange]
    ) -> [NSRange] {
        guard !snippet.isEmpty else { return [] }
        var found: [NSRange] = []
        var location = 0
        while location < ns.length {
            let searchRange = NSRange(location: location, length: ns.length - location)
            let match = ns.range(of: snippet, options: [], range: searchRange)
            if match.location == NSNotFound || match.length == 0 {
                break
            }
            let startsInProse = proseRanges.contains { prose in
                match.location >= prose.location && match.location < prose.location + prose.length
            }
            let whollyInProse = proseRanges.contains { prose in
                match.location >= prose.location
                    && match.location + match.length <= prose.location + prose.length
            }
            if !startsInProse && !whollyInProse {
                found.append(match)
            }
            location = match.location + match.length
        }
        return found
    }

    static func resolveTriggerSpans(
        in command: String,
        request: InteractionRequest,
        persistedRules: [PersistedCommandGuardSummary],
        brief: ApprovalDecisionBrief?,
        backendSpans: [CommandHighlightSpan]? = nil
    ) -> [ApprovalCommandHighlightSpan] {
        let ns = command as NSString
        guard ns.length > 0 else { return [] }

        var primaryRanges: [NSRange] = []

        // 0) 优先直接消费后端下发的 UTF-16 matchedCommandSpans
        let resolvedBackendSpans = backendSpans ?? request.matchedCommandSpans
        if let resolvedBackendSpans, !resolvedBackendSpans.isEmpty {
            let validRanges = resolvedBackendSpans.compactMap { span -> NSRange? in
                guard span.start >= 0, span.end > span.start, span.end <= ns.length else {
                    return nil
                }
                return NSRange(location: span.start, length: span.end - span.start)
            }
            if !validRanges.isEmpty {
                primaryRanges = mergeSortedRanges(validRanges)
            }
        }

        // 兜底分段 + prose 脱敏视图（严禁任何正则跨 && / || / ; / | / \n 或命中注释与消息文本）
        let segmentedViews: [(range: NSRange, masked: NSString)] = primaryRanges.isEmpty
            ? shellSegmentRanges(in: ns).map { segRange in
                let rawSegment = ns.substring(with: segRange) as NSString
                return (range: segRange, masked: proseMaskedView(of: rawSegment))
            }
            : []

        // 1) 优先按命中的显式策略规则正则精准定位（冷启动未同步 persistedRules 时兜底查内置预设正则）
        if primaryRanges.isEmpty {
            let candidateIds = extractRuleIds(from: request)
            for ruleId in candidateIds {
                let resolvedPattern = persistedRules.first(where: { $0.id == ruleId })?.pattern
                    ?? BalancedGuardrailPack.allKnownRules.first(where: { $0.id == ruleId })?.pattern
                if let pattern = resolvedPattern,
                   let regex = try? NSRegularExpression(pattern: pattern, options: []) {
                    let ranges = regexMatchRangesInSegments(regex, segments: segmentedViews)
                    if !ranges.isEmpty {
                        primaryRanges = ranges
                        break
                    }
                }
            }
        }

        // 2) 内置高危门禁 / 无窗防乱推护栏（含旧版 Pi 扩展文案「高危终端命令确认」）
        if primaryRanges.isEmpty {
            let label = request.policyRuleLabel ?? ""
            let reason = request.reason ?? ""
            let isHeadlessGit = label.contains("无窗")
                || reason.contains("无窗")
                || reason.contains("防乱推")
                || reason.contains("防乱提交")
            if isHeadlessGit {
                let ranges = headlessGitPatterns.flatMap {
                    regexMatchRangesInSegments($0, segments: segmentedViews, trimTrailingWhitespace: true)
                }
                if !ranges.isEmpty {
                    primaryRanges = mergeSortedRanges(ranges)
                }
            }

            if primaryRanges.isEmpty {
                let isBuiltInDangerous = label == "内置高危命令门禁"
                    || reason.contains("高危拦截")
                    || reason.contains("高危终端")
                    || request.origin == .vigilPolicyHook
                    || request.presentationMode == .policyGate
                if isBuiltInDangerous {
                    let ranges = builtInDangerousPatterns.flatMap {
                        regexMatchRangesInSegments($0, segments: segmentedViews, trimTrailingWhitespace: true)
                    }
                    if !ranges.isEmpty {
                        primaryRanges = mergeSortedRanges(ranges)
                    }
                }
            }
        }

        let briefRanges = literalSnippetRanges(in: command, snippets: brief?.riskHighlights ?? [])
        if !primaryRanges.isEmpty {
            var spans = primaryRanges.map {
                ApprovalCommandHighlightSpan(range: $0, kind: .ruleTrigger)
            }
            if brief?.riskLevel == .high && !briefRanges.isEmpty {
                let nonOverlappingBriefRanges = briefRanges.filter { candidate in
                    !primaryRanges.contains { primary in
                        NSIntersectionRange(candidate, primary).length > 0
                    }
                }
                spans.append(
                    contentsOf: nonOverlappingBriefRanges.map {
                        ApprovalCommandHighlightSpan(range: $0, kind: .incidentalHighRisk)
                    }
                )
            }
            return spans.sorted {
                if $0.range.location != $1.range.location {
                    return $0.range.location < $1.range.location
                }
                return $0.range.length > $1.range.length
            }
        }

        // 3) 兜底复用 LocalApprovalBriefAnalyzer / 服务端 brief 的风险高亮片段
        return briefRanges.map {
            ApprovalCommandHighlightSpan(range: $0, kind: .ruleTrigger)
        }
    }

    private static func regexMatchRangesInSegments(
        _ regex: NSRegularExpression,
        segments: [(range: NSRange, masked: NSString)],
        trimTrailingWhitespace: Bool = false
    ) -> [NSRange] {
        var found: [NSRange] = []
        for seg in segments {
            let localMatches = regexMatchRanges(regex, in: seg.masked, trimTrailingWhitespace: trimTrailingWhitespace)
            for m in localMatches {
                found.append(NSRange(location: seg.range.location + m.location, length: m.length))
            }
        }
        return mergeSortedRanges(found)
    }

    private static func isShellWhitespace(_ unit: unichar) -> Bool {
        unit == 0x20 || unit == 0x09 || unit == 0x0A || unit == 0x0D
    }

    /// 按 shell 段分隔符（&&、||、;、|、\n）切分命令，尊重单/双引号、反斜杠转义与 # 注释。
    private static func shellSegmentRanges(in ns: NSString) -> [NSRange] {
        let len = ns.length
        var segments: [NSRange] = []
        var segStart = 0
        var inSingle = false
        var inDouble = false
        var escaped = false
        var i = 0

        func emitSegment(end: Int) {
            if end > segStart {
                let r = NSRange(location: segStart, length: end - segStart)
                let hasContent = (r.location..<(r.location + r.length)).contains { idx in
                    !isShellWhitespace(ns.character(at: idx))
                }
                if hasContent {
                    segments.append(r)
                }
            }
        }

        while i < len {
            let ch = ns.character(at: i)
            if inSingle {
                if ch == 0x27 { inSingle = false }
                i += 1
                continue
            }
            if escaped {
                escaped = false
                i += 1
                continue
            }
            if ch == 0x5C {
                escaped = true
                i += 1
                continue
            }
            if ch == 0x27 && !inDouble {
                inSingle = true
                i += 1
                continue
            }
            if ch == 0x22 {
                inDouble.toggle()
                i += 1
                continue
            }
            if !inDouble {
                if ch == 0x23 {
                    let atWordStart = i == segStart
                        || (i > 0 && isShellWhitespace(ns.character(at: i - 1)))
                    if atWordStart {
                        emitSegment(end: i)
                        while i < len && ns.character(at: i) != 0x0A {
                            i += 1
                        }
                        if i < len { i += 1 }
                        segStart = i
                        continue
                    }
                }
                if ch == 0x0A || ch == 0x3B {
                    emitSegment(end: i)
                    i += 1
                    segStart = i
                    continue
                }
                if ch == 0x26 && i + 1 < len && ns.character(at: i + 1) == 0x26 {
                    emitSegment(end: i)
                    i += 2
                    segStart = i
                    continue
                }
                if ch == 0x7C {
                    emitSegment(end: i)
                    i += (i + 1 < len && ns.character(at: i + 1) == 0x7C) ? 2 : 1
                    segStart = i
                    continue
                }
            }
            i += 1
        }
        emitSegment(end: len)
        return segments
    }

    private static func shellCommentRanges(in ns: NSString) -> [NSRange] {
        let len = ns.length
        var comments: [NSRange] = []
        var inSingle = false
        var inDouble = false
        var escaped = false
        var i = 0

        while i < len {
            let ch = ns.character(at: i)
            if inSingle {
                if ch == 0x27 { inSingle = false }
                i += 1
                continue
            }
            if escaped {
                escaped = false
                i += 1
                continue
            }
            if ch == 0x5C {
                escaped = true
                i += 1
                continue
            }
            if ch == 0x27 && !inDouble {
                inSingle = true
                i += 1
                continue
            }
            if ch == 0x22 {
                inDouble.toggle()
                i += 1
                continue
            }
            if !inDouble && ch == 0x23 {
                let atWordStart = i == 0
                    || isShellWhitespace(ns.character(at: i - 1))
                    || ns.character(at: i - 1) == 0x3B
                    || ns.character(at: i - 1) == 0x7C
                if atWordStart {
                    let start = i
                    while i < len && ns.character(at: i) != 0x0A {
                        i += 1
                    }
                    if i > start {
                        comments.append(NSRange(location: start, length: i - start))
                    }
                    continue
                }
            }
            i += 1
        }
        return comments
    }

    private static func allProseAndCommentRanges(in ns: NSString) -> [NSRange] {
        var ranges = shellCommentRanges(in: ns)
        for segRange in shellSegmentRanges(in: ns) {
            let rawSeg = ns.substring(with: segRange) as NSString
            for local in proseMaskRanges(of: rawSeg) {
                ranges.append(NSRange(location: segRange.location + local.location, length: local.length))
            }
        }
        return mergeSortedRanges(ranges)
    }

    /// 返回单个 shell 段中属于“文本内容 / 参数值”的 UTF-16 区间：
    /// 1) echo / printf 后的所有参数；2) --message/--body/--title/--notes 与 git/hg/svn 的 -m 值；
    /// 3) 单/双引号字符串内部字符（保留引号本身以维持 `-C "..."` 等结构与 1:1 偏移）。
    private static func proseMaskRanges(of segment: NSString) -> [NSRange] {
        let len = segment.length
        guard len > 0 else { return [] }
        var masked: [NSRange] = []

        // A) 识别命令头（跳过前导空白与 ENV=val 赋值）
        var idx = 0
        var commandHead = ""
        var commandHeadEnd = 0
        while idx < len {
            while idx < len && isShellWhitespace(segment.character(at: idx)) { idx += 1 }
            guard idx < len else { break }
            let tokStart = idx
            var inS = false
            var inD = false
            var esc = false
            while idx < len {
                let c = segment.character(at: idx)
                if inS {
                    if c == 0x27 { inS = false }
                } else if esc {
                    esc = false
                } else if c == 0x5C {
                    esc = true
                } else if c == 0x27 && !inD {
                    inS = true
                } else if c == 0x22 {
                    inD.toggle()
                } else if !inD && isShellWhitespace(c) {
                    break
                }
                idx += 1
            }
            let tok = segment.substring(with: NSRange(location: tokStart, length: idx - tokStart))
            if tok.contains("="),
               let eqIdx = tok.firstIndex(of: "="),
               !tok[..<eqIdx].isEmpty,
               tok[..<eqIdx].allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_") }) {
                continue
            }
            commandHead = (tok as NSString).lastPathComponent.lowercased()
            commandHeadEnd = idx
            break
        }

        if commandHead == "echo" || commandHead == "printf" {
            var argStart = commandHeadEnd
            while argStart < len && isShellWhitespace(segment.character(at: argStart)) { argStart += 1 }
            if argStart < len {
                masked.append(NSRange(location: argStart, length: len - argStart))
            }
            return mergeSortedRanges(masked)
        }

        // B) 扫描引号内部区间与 -m / --message / --body / --title / --notes 参数值
        let isVcsCommitTool = commandHead == "git" || commandHead == "hg" || commandHead == "svn"
        var i = 0
        while i < len {
            let ch = segment.character(at: i)
            if isShellWhitespace(ch) {
                i += 1
                continue
            }
            let tokStart = i
            var inS = false
            var inD = false
            var esc = false
            while i < len {
                let c = segment.character(at: i)
                if inS {
                    if c == 0x27 {
                        inS = false
                    }
                    i += 1
                    continue
                }
                if esc {
                    esc = false
                    i += 1
                    continue
                }
                if c == 0x5C {
                    esc = true
                    i += 1
                    continue
                }
                if c == 0x27 && !inD {
                    inS = true
                    let qStart = i + 1
                    i += 1
                    while i < len && segment.character(at: i) != 0x27 {
                        i += 1
                    }
                    if i > qStart {
                        masked.append(NSRange(location: qStart, length: i - qStart))
                    }
                    if i < len {
                        inS = false
                        i += 1
                    }
                    continue
                }
                if c == 0x22 {
                    inD = true
                    let qStart = i + 1
                    i += 1
                    var qEsc = false
                    while i < len {
                        let qc = segment.character(at: i)
                        if qEsc {
                            qEsc = false
                        } else if qc == 0x5C {
                            qEsc = true
                        } else if qc == 0x22 {
                            break
                        }
                        i += 1
                    }
                    if i > qStart {
                        masked.append(NSRange(location: qStart, length: i - qStart))
                    }
                    if i < len {
                        inD = false
                        i += 1
                    }
                    continue
                }
                if isShellWhitespace(c) {
                    break
                }
                i += 1
            }

            let tok = segment.substring(with: NSRange(location: tokStart, length: i - tokStart))
            if tok.hasPrefix("--message=") || tok.hasPrefix("--body=") || tok.hasPrefix("--title=") || tok.hasPrefix("--notes=") {
                if let eq = tok.firstIndex(of: "=") {
                    let prefixLen = (String(tok[...eq]) as NSString).length
                    let valStart = tokStart + prefixLen
                    if i > valStart {
                        masked.append(NSRange(location: valStart, length: i - valStart))
                    }
                }
            } else if tok == "--message" || tok == "--body" || tok == "--title" || tok == "--notes" || (isVcsCommitTool && tok == "-m") {
                var valStart = i
                while valStart < len && isShellWhitespace(segment.character(at: valStart)) { valStart += 1 }
                if valStart < len {
                    var j = valStart
                    var vS = false
                    var vD = false
                    var vEsc = false
                    while j < len {
                        let vc = segment.character(at: j)
                        if vS {
                            if vc == 0x27 { vS = false }
                        } else if vEsc {
                            vEsc = false
                        } else if vc == 0x5C {
                            vEsc = true
                        } else if vc == 0x27 && !vD {
                            vS = true
                        } else if vc == 0x22 {
                            vD.toggle()
                        } else if !vD && isShellWhitespace(vc) {
                            break
                        }
                        j += 1
                    }
                    if j > valStart {
                        masked.append(NSRange(location: valStart, length: j - valStart))
                    }
                    i = j
                }
            }
        }

        return mergeSortedRanges(masked)
    }

    private static func proseMaskedView(of segment: NSString) -> NSString {
        let ranges = proseMaskRanges(of: segment)
        guard !ranges.isEmpty else { return segment }
        var units = [unichar](repeating: 0, count: segment.length)
        segment.getCharacters(&units, range: NSRange(location: 0, length: segment.length))
        for r in ranges {
            let end = min(units.count, r.location + r.length)
            for pos in max(0, r.location)..<end {
                units[pos] = 0x20
            }
        }
        return String(utf16CodeUnits: units, count: units.count) as NSString
    }

    static func extractRuleIds(from request: InteractionRequest) -> [String] {
        var ids: [String] = []
        if let label = request.policyRuleLabel?.trimmingCharacters(in: .whitespacesAndNewlines),
           !label.isEmpty {
            ids.append(label)
        }
        if let reason = request.reason, let regex = reasonRuleIdRegex {
            let nsReason = reason as NSString
            let full = NSRange(location: 0, length: nsReason.length)
            if let match = regex.firstMatch(in: reason, options: [], range: full),
               match.numberOfRanges > 1 {
                let capture = nsReason.substring(with: match.range(at: 1))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !capture.isEmpty, !ids.contains(capture) {
                    ids.append(capture)
                }
            }
        }
        return ids
    }

    private static func regexMatchRanges(
        _ regex: NSRegularExpression,
        in ns: NSString,
        trimTrailingWhitespace: Bool = false
    ) -> [NSRange] {
        let full = NSRange(location: 0, length: ns.length)
        var found: [NSRange] = []
        for match in regex.matches(in: ns as String, options: [], range: full) {
            var r = match.range
            if trimTrailingWhitespace {
                while r.length > 0 {
                    let ch = ns.character(at: r.location + r.length - 1)
                    if ch == 0x20 || ch == 0x09 || ch == 0x0D || ch == 0x0A {
                        r.length -= 1
                    } else {
                        break
                    }
                }
            }
            if r.length > 0 {
                found.append(r)
            }
        }
        return mergeSortedRanges(found)
    }

    private static func mergeSortedRanges(_ ranges: [NSRange]) -> [NSRange] {
        let sorted = ranges
            .filter { $0.length > 0 }
            .sorted {
                if $0.location != $1.location { return $0.location < $1.location }
                return $0.length > $1.length
            }
        var merged: [NSRange] = []
        for r in sorted {
            if let last = merged.last, r.location <= last.location + last.length {
                let newEnd = max(last.location + last.length, r.location + r.length)
                merged[merged.count - 1] = NSRange(location: last.location, length: newEnd - last.location)
            } else {
                merged.append(r)
            }
        }
        return merged
    }

    private static func snapWindowStart(in ns: NSString, candidate: Int, limit: Int) -> Int {
        guard candidate > 0, candidate < ns.length else { return candidate }
        var pos = ns.rangeOfComposedCharacterSequence(at: candidate).location
        let maxShift = min(limit, pos + 8)
        while pos < maxShift {
            let prev = ns.character(at: pos - 1)
            if isBoundaryUnit(prev) {
                return pos
            }
            let seq = ns.rangeOfComposedCharacterSequence(at: pos)
            if seq.location + seq.length > maxShift { break }
            pos = seq.location + seq.length
        }
        return ns.rangeOfComposedCharacterSequence(at: candidate).location
    }

    private static func snapWindowEnd(in ns: NSString, candidate: Int, limit: Int) -> Int {
        guard candidate > 0, candidate < ns.length else { return candidate }
        let seq = ns.rangeOfComposedCharacterSequence(at: candidate - 1)
        var pos = min(ns.length, seq.location + seq.length)
        let minShift = max(limit, pos - 8)
        while pos > minShift {
            let unit = ns.character(at: pos - 1)
            if isBoundaryUnit(unit) {
                return pos - 1
            }
            let prevSeq = ns.rangeOfComposedCharacterSequence(at: pos - 1)
            if prevSeq.location < minShift { break }
            pos = prevSeq.location
        }
        return min(ns.length, seq.location + seq.length)
    }

    private static func isBoundaryUnit(_ unit: unichar) -> Bool {
        unit == 0x20 || unit == 0x09 || unit == 0x0A || unit == 0x0D || unit == 0x3B || unit == 0x7C
    }

    private static func collapseNewlinesAndRemap(
        in ns: NSString,
        window: NSRange,
        absoluteHits: [NSRange]
    ) -> (text: String, highlights: [NSRange]) {
        var outUnits: [unichar] = []
        outUnits.reserveCapacity(window.length)
        var mapOldToNew = [Int](repeating: 0, count: window.length + 1)
        var inNewlineRun = false

        for offset in 0..<window.length {
            mapOldToNew[offset] = outUnits.count
            let unit = ns.character(at: window.location + offset)
            if unit == 0x0A || unit == 0x0D {
                if !inNewlineRun {
                    if outUnits.last != 0x20 {
                        outUnits.append(0x20)
                    }
                    inNewlineRun = true
                }
            } else if inNewlineRun && (unit == 0x20 || unit == 0x09) {
                continue
            } else {
                inNewlineRun = false
                outUnits.append(unit)
            }
        }
        mapOldToNew[window.length] = outUnits.count

        let text = String(utf16CodeUnits: outUnits, count: outUnits.count)
        var remapped: [NSRange] = []
        for hit in absoluteHits {
            let relStart = max(0, hit.location - window.location)
            let relEnd = min(window.length, hit.location + hit.length - window.location)
            guard relEnd > relStart else { continue }
            let newStart = mapOldToNew[relStart]
            let newEnd = mapOldToNew[relEnd]
            if newEnd > newStart {
                remapped.append(NSRange(location: newStart, length: newEnd - newStart))
            }
        }
        return (text, mergeSortedRanges(remapped))
    }

    private static func trimEdgeSpacesAndRemap(
        _ text: String,
        highlights: [NSRange]
    ) -> (text: String, highlights: [NSRange]) {
        let ns = text as NSString
        var start = 0
        var end = ns.length
        while start < end, ns.character(at: start) == 0x20 || ns.character(at: start) == 0x09 {
            start += 1
        }
        while end > start, ns.character(at: end - 1) == 0x20 || ns.character(at: end - 1) == 0x09 {
            end -= 1
        }
        guard end > start else { return ("", []) }
        let sliced = ns.substring(with: NSRange(location: start, length: end - start))
        let newLen = end - start
        let shifted: [NSRange] = highlights.compactMap { r in
            let s = max(0, r.location - start)
            let e = min(newLen, r.location + r.length - start)
            return e > s ? NSRange(location: s, length: e - s) : nil
        }
        return (sliced, shifted)
    }

    private static func lineNumber(atUTF16Offset offset: Int, in ns: NSString) -> Int {
        let clamped = min(max(0, offset), ns.length)
        var line = 1
        for i in 0..<clamped where ns.character(at: i) == 0x0A {
            line += 1
        }
        return line
    }
}
