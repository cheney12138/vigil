import SwiftUI
import Foundation

// ============================================================================
// ExperienceDistillView — 设置大窗口「经验沉淀」工作台
//
// 闭环体验：
//   0-Token 确定性初筛 -> 按需单卡「AI 复核」-> ① 版本对比切换
//   -> ② 快捷精修 & 追问重写（带撤销） -> ③ 白话结构化轻编辑 + 0ms 本地正则沙箱
//   -> ④ 四分流行动栏（落盘 / 采纳修订 / 已覆盖归档 / 带原因忽略）
//
// 渲染与视觉红线：
//   - 全文件严禁 `.blur(...)` 与 `.compositingGroup()`；
//   - 无英文 eyebrow/kicker、无渐变文字、无 emoji 图标（全部用原生 SF Symbol）；
//   - 所有动效响应 `@Environment(\.accessibilityReduceMotion)`，所有按钮禁用焦点环。
// ============================================================================

enum ExperienceCapabilityFilter: String, CaseIterable, Identifiable {
    case all
    case hardGuard
    case skill
    case ruleHandbook

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: return "全部"
        case .hardGuard: return "拦截规则"
        case .skill: return "工作流 Skill"
        case .ruleHandbook: return "文本提示"
        }
    }

    var dotColor: Color? {
        switch self {
        case .all: return nil
        case .hardGuard: return PulsePalette.coral
        case .skill: return PulsePalette.sky
        case .ruleHandbook: return PulsePalette.emerald
        }
    }

    func matches(_ candidate: AssetCandidate) -> Bool {
        switch self {
        case .all:
            return true
        case .hardGuard:
            return candidate.exportKind == .l3Hook
        case .skill:
            return candidate.exportKind == .l2Skill
        case .ruleHandbook:
            return candidate.exportKind != .l3Hook && candidate.exportKind != .l2Skill
        }
    }
}

// MARK: - L3 白话规则轻编辑与 0ms 本地沙箱引擎

enum ExperienceSandboxResult: Equatable {
    case emptySample
    case emptyRule
    case invalidRegex(String)
    case matched
    case allowed
}

struct L3RuleEditorState: Equatable {
    enum EnforcementAction: String, CaseIterable, Hashable {
        case deny
        case confirm

        var title: String {
            switch self {
            case .deny: return "直接拦截"
            case .confirm: return "由灵动岛弹窗确认"
            }
        }
    }

    var envelopeKind: String
    var action: EnforcementAction
    var patternInput: String
    var isRegexMode: Bool
    var reasonInput: String
    var filesInput: String
    var blockedExample: String
    var allowedExample: String
    var originalJsonData: Data?

    var isPureProtectPath: Bool {
        guard envelopeKind == "codeRule",
              let originalJsonData,
              let dict = try? JSONSerialization.jsonObject(with: originalJsonData) as? [String: Any] else {
            return false
        }
        let rule = (dict["rule"] as? [String: Any]) ?? dict
        let protectPath = (rule["protectPath"] as? Bool) == true
        let forbid = (rule["forbidPattern"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return protectPath && forbid.isEmpty
    }

    var compiledRegexPattern: String {
        let trimmed = patternInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if isRegexMode {
            return trimmed
        }
        return Self.compilePlainPhraseToRegex(trimmed)
    }

    func evaluateSandbox(sample: String) -> ExperienceSandboxResult {
        let pattern = compiledRegexPattern
        guard !pattern.isEmpty else { return .emptyRule }

        let regex: NSRegularExpression
        do {
            regex = try NSRegularExpression(pattern: pattern, options: [])
        } catch {
            return .invalidRegex(error.localizedDescription)
        }

        let trimmedSample = sample.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSample.isEmpty else { return .emptySample }

        let range = NSRange(sample.startIndex..<sample.endIndex, in: sample)
        if regex.firstMatch(in: sample, options: [], range: range) != nil {
            return .matched
        }
        return .allowed
    }

    func compiledDraftJson() -> String {
        var root: [String: Any] = [:]
        if let originalJsonData,
           let parsed = try? JSONSerialization.jsonObject(with: originalJsonData) as? [String: Any] {
            root = parsed
        }

        let trimmedReason = reasonInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedPattern = patternInput.trimmingCharacters(in: .whitespacesAndNewlines)

        switch envelopeKind {
        case "codeRule":
            var rule = (root["rule"] as? [String: Any]) ?? [:]
            rule["severity"] = (action == .deny) ? "red" : "amber"
            let protectPath = (rule["protectPath"] as? Bool) == true
            let existingForbid = (rule["forbidPattern"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if protectPath && existingForbid.isEmpty {
                let files = trimmedPattern
                    .split(separator: ",")
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                if !files.isEmpty {
                    rule["files"] = files
                }
            } else {
                rule["forbidPattern"] = compiledRegexPattern
                let parsedFiles = filesInput
                    .split(separator: ",")
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                if !parsedFiles.isEmpty {
                    rule["files"] = parsedFiles
                }
            }
            if !trimmedReason.isEmpty {
                rule["reason"] = trimmedReason
            }
            root["kind"] = "codeRule"
            root["rule"] = rule

        case "deliveryContract":
            var rule = (root["rule"] as? [String: Any]) ?? [:]
            let commands = trimmedPattern
                .components(separatedBy: "&&")
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
            if !commands.isEmpty {
                rule["requireVerify"] = commands
            }
            if !trimmedReason.isEmpty {
                rule["label"] = trimmedReason
            }
            root["kind"] = "deliveryContract"
            root["rule"] = rule

        default:
            if root["kind"] as? String == "commandGuard" || root["rule"] != nil {
                var rule = (root["rule"] as? [String: Any]) ?? [:]
                rule["action"] = action.rawValue
                rule["pattern"] = compiledRegexPattern
                if !trimmedReason.isEmpty {
                    rule["reason"] = trimmedReason
                }
                root["kind"] = "commandGuard"
                root["rule"] = rule
            } else {
                var rule: [String: Any] = [
                    "id": (root["id"] as? String) ?? "custom-guard",
                    "action": action.rawValue,
                    "pattern": compiledRegexPattern,
                ]
                if !trimmedReason.isEmpty {
                    rule["reason"] = trimmedReason
                }
                root = [
                    "kind": "commandGuard",
                    "rule": rule,
                ]
            }
        }

        let trimmedBlocked = blockedExample.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedAllowed = allowedExample.trimmingCharacters(in: .whitespacesAndNewlines)
        var examplesDict = (root["examples"] as? [String: Any]) ?? [:]
        if !trimmedBlocked.isEmpty {
            examplesDict["blocked"] = trimmedBlocked
        } else {
            examplesDict.removeValue(forKey: "blocked")
        }
        if !trimmedAllowed.isEmpty {
            examplesDict["allowed"] = trimmedAllowed
        } else {
            examplesDict.removeValue(forKey: "allowed")
        }
        if !examplesDict.isEmpty {
            root["examples"] = examplesDict
        } else {
            root.removeValue(forKey: "examples")
        }

        guard let data = try? JSONSerialization.data(withJSONObject: root, options: [.sortedKeys]),
              let jsonString = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return jsonString
    }

    static func parse(from draftContent: String, fallbackPreviewDiff: String = "") -> L3RuleEditorState {
        let fallbackExamples = extractExamplesFromPreviewDiff(fallbackPreviewDiff)
        guard let data = draftContent.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return L3RuleEditorState(
                envelopeKind: "commandGuard",
                action: .deny,
                patternInput: "",
                isRegexMode: false,
                reasonInput: "",
                filesInput: "",
                blockedExample: fallbackExamples.blocked,
                allowedExample: fallbackExamples.allowed,
                originalJsonData: nil
            )
        }

        let kind = (dict["kind"] as? String) ?? "commandGuard"
        let rule = (dict["rule"] as? [String: Any]) ?? dict
        let examplesDict = dict["examples"] as? [String: Any]
        let jsonBlocked = extractExampleText(examplesDict?["blocked"])
        let jsonAllowed = extractExampleText(examplesDict?["allowed"])
        let resolvedBlocked = jsonBlocked.isEmpty ? fallbackExamples.blocked : jsonBlocked
        let resolvedAllowed = jsonAllowed.isEmpty ? fallbackExamples.allowed : jsonAllowed

        switch kind {
        case "codeRule":
            let severity = (rule["severity"] as? String ?? "red").lowercased()
            let protectPath = (rule["protectPath"] as? Bool) == true
            let forbid = (rule["forbidPattern"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let files = extractStringArray(rule["files"])
            let filesJoined = files.joined(separator: ", ")
            let rawInput = !forbid.isEmpty ? forbid : (protectPath ? filesJoined : "")
            let reason = (rule["reason"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return L3RuleEditorState(
                envelopeKind: "codeRule",
                action: severity == "red" ? .deny : .confirm,
                patternInput: rawInput,
                isRegexMode: !forbid.isEmpty && looksLikeRegex(forbid),
                reasonInput: reason,
                filesInput: filesJoined,
                blockedExample: resolvedBlocked,
                allowedExample: resolvedAllowed,
                originalJsonData: data
            )

        case "deliveryContract":
            let verify = extractStringArray(rule["requireVerify"])
            let label = (rule["label"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return L3RuleEditorState(
                envelopeKind: "deliveryContract",
                action: .deny,
                patternInput: verify.joined(separator: " && "),
                isRegexMode: false,
                reasonInput: label,
                filesInput: "",
                blockedExample: resolvedBlocked,
                allowedExample: resolvedAllowed,
                originalJsonData: data
            )

        default:
            let actionRaw = (rule["action"] as? String ?? "deny").lowercased()
            let pattern = (rule["pattern"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let reason = (rule["reason"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return L3RuleEditorState(
                envelopeKind: "commandGuard",
                action: actionRaw == "confirm" ? .confirm : .deny,
                patternInput: pattern,
                isRegexMode: looksLikeRegex(pattern),
                reasonInput: reason,
                filesInput: "",
                blockedExample: resolvedBlocked,
                allowedExample: resolvedAllowed,
                originalJsonData: data
            )
        }
    }

    private static func extractStringArray(_ value: Any?) -> [String] {
        guard let arr = value as? [Any] else { return [] }
        return arr.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private static func extractExampleText(_ value: Any?) -> String {
        if let single = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !single.isEmpty {
            return stripLeadingExampleEmoji(single)
        }
        if let first = extractStringArray(value).first {
            return stripLeadingExampleEmoji(first)
        }
        return ""
    }

    private static func stripLeadingExampleEmoji(_ raw: String) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        for prefix in ["❌", "✅"] {
            if text.hasPrefix(prefix) {
                text = String(text.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
            }
        }
        return text
    }

    private static func extractExamplesFromPreviewDiff(_ raw: String) -> (blocked: String, allowed: String) {
        guard !raw.isEmpty else { return ("", "") }
        var blocked = ""
        var allowed = ""
        for line in raw.components(separatedBy: .newlines) {
            var current = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if current.hasPrefix("+") {
                current = String(current.dropFirst()).trimmingCharacters(in: .whitespaces)
            }
            current = stripLeadingExampleEmoji(current)
            if blocked.isEmpty, let value = extractTaggedExample(from: current, tags: ["会拦截：", "会拦截:"]) {
                blocked = value
            } else if allowed.isEmpty, let value = extractTaggedExample(from: current, tags: ["会放行：", "会放行:"]) {
                allowed = value
            }
            if !blocked.isEmpty && !allowed.isEmpty {
                break
            }
        }
        return (blocked, allowed)
    }

    private static func extractTaggedExample(from line: String, tags: [String]) -> String? {
        for tag in tags where line.hasPrefix(tag) {
            let tail = String(line.dropFirst(tag.count))
            let cleaned = stripLeadingExampleEmoji(tail)
            return cleaned.isEmpty ? nil : cleaned
        }
        return nil
    }

    static func looksLikeRegex(_ text: String) -> Bool {
        let metaTokens = [
            "\\b", "\\s", "\\d", "\\w", "\\.", "\\(", "\\)",
            "(?:", "^", "$", "|", "[", "]", "{", "}", "*", "+", "?",
        ]
        return metaTokens.contains(where: { text.contains($0) })
    }

    static func compilePlainPhraseToRegex(_ phrase: String) -> String {
        let tokens = phrase
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
        guard !tokens.isEmpty else { return "" }

        let escapedTokens = tokens.map { NSRegularExpression.escapedPattern(for: $0) }
        let body = escapedTokens.joined(separator: #"\s+"#)

        let startsWithWordChar = tokens.first?.first.map { $0.isLetter || $0.isNumber || $0 == "_" } ?? false
        let endsWithWordChar = tokens.last?.last.map { $0.isLetter || $0.isNumber || $0 == "_" } ?? false

        let prefix = startsWithWordChar ? #"\b"# : ""
        let suffix = endsWithWordChar ? #"\b"# : ""
        return "\(prefix)\(body)\(suffix)"
    }
}

struct CandidateProjectGroup: Identifiable, Equatable {
    let id: String
    let title: String
    let isolationHint: String
    let isGlobal: Bool
    let isActiveWorkspace: Bool
    let candidates: [AssetCandidate]
}

// MARK: - 主视图

struct ExperienceDistillView: View {
    let store: PulseStore
    var onOpenActiveRules: (() -> Void)? = nil
    var onOpenModelSettings: (() -> Void)? = nil

    private enum DistillListMode: String, CaseIterable, Hashable {
        case pending
        case rejected
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.vigilSettingsNavigation) private var settingsNavigation
    @State private var expandedIds: Set<String> = []
    @State private var selectedCapability: ExperienceCapabilityFilter = .all
    @State private var isCapabilityPopoverPresented: Bool = false
    @State private var showPolicyPanel: Bool = false
    @State private var showAdvancedSourceToggles: Bool = false
    @State private var showProjectRetrospective: Bool = false
    @State private var activeListMode: DistillListMode = .pending
    @State private var expandedRejectedIds: Set<String> = []
    @State private var hasMarkedInitialUnread: Bool = false
    @State private var hasAutoExpandedInitialFresh: Bool = false
    @State private var lockedProjectGroupOrder: [String] = []
    @State private var dismissedLlmGuideBanner: Bool = false
    @State private var promotedSuccessNotice: String? = nil
    @State private var lastObservedActiveRuleCount: Int = 0

    init(
        store: PulseStore,
        initialShowPolicyPanel: Bool = false,
        initialShowAdvancedSourceToggles: Bool = false,
        onOpenActiveRules: (() -> Void)? = nil,
        onOpenModelSettings: (() -> Void)? = nil,
        initialShowProjectRetrospective: Bool = false
    ) {
        self.store = store
        self.onOpenActiveRules = onOpenActiveRules
        self.onOpenModelSettings = onOpenModelSettings
        self._showPolicyPanel = State(initialValue: initialShowPolicyPanel)
        self._showAdvancedSourceToggles = State(initialValue: initialShowAdvancedSourceToggles)
        self._showProjectRetrospective = State(initialValue: initialShowProjectRetrospective)
    }

    private var expandCollapseAnimation: Animation? {
        reduceMotion ? nil : VigilSettingsMotion.hover
    }

    static let detectorItems: [(id: String, label: String, description: String)] = [
        ("approval_reject_exact", "审批弹窗里拒绝的命令", "你明确拒绝或打回的危险命令，记住以后直接拦"),
        ("wave_rollback_context", "撤销重做后的修正", "AI 改坏被回滚、换命令修好后，记住正确做法"),
        ("real_env_trap", "环境与配置报错", "多次遇到缺环境变量、端口或依赖报错并修好后，记下避坑办法"),
        ("l1_violation_upgrade", "文本提示失效后升级为拦截", "已经写进文本提示但 AI 还是反复犯错时，建议升级成拦截规则"),
        ("semantic_correction", "对话里反复提的要求", "你在聊天里明确要求 AI「不要这样 / 必须那样」，由 AI 帮你整理成规则"),
        ("workflow_skill", "高频多步工作流", "在多个会话里反复跑同一套构建、测试或检查步骤时，建议保存为工作流 Skill（按需复用与软提醒，不会默认硬拦截；默认关闭以防生成低频死技能）"),
    ]

    static func detectorDisplayName(for detectorId: String) -> String {
        let trimmed = detectorId.trimmingCharacters(in: .whitespacesAndNewlines)
        if let matched = detectorItems.first(where: { $0.id == trimmed }) {
            return matched.label
        }
        return trimmed
    }

    internal static func expandedBriefSummary(for candidate: AssetCandidate) -> String? {
        var parts: [String] = []
        if candidate.hitCount > 0 {
            if candidate.distinctSessionCount > 1 {
                parts.append("命中 \(candidate.hitCount) 次 · 跨 \(candidate.distinctSessionCount) 个会话")
            } else {
                parts.append("命中 \(candidate.hitCount) 次")
            }
        }
        let trimmedDetectorId = candidate.detectorId?.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedDetectorId == "semantic_correction" {
            parts.append("AI 对话提取")
        } else {
            let mappedLabel = trimmedDetectorId.flatMap { rawId -> String? in
                guard !rawId.isEmpty else { return nil }
                let mapped = detectorDisplayName(for: rawId).trimmingCharacters(in: .whitespacesAndNewlines)
                return mapped.isEmpty ? nil : mapped
            }
            let fallbackLabel = candidate.detectorLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let label = mappedLabel ?? (fallbackLabel?.isEmpty == false ? fallbackLabel : nil) {
                parts.append("来源：\(label)")
            }
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    static func buildDetectorTogglePatch(
        detectorId: String,
        nextValue: Bool,
        currentDetectors: [String: Bool]
    ) -> DistillPolicyPatch {
        var updated = currentDetectors
        updated[detectorId] = nextValue
        if detectorId == "workflow_skill" {
            return DistillPolicyPatch(
                enabledDetectors: updated,
                autoL2ScriptsEnabled: nextValue
            )
        }
        return DistillPolicyPatch(enabledDetectors: updated)
    }

    static func aiReviewButtonTitle(for exportKind: AssetExportKind, isLoading: Bool, hasReview: Bool) -> String {
        ExperienceCandidateRow.aiReviewButtonTitle(for: exportKind, isLoading: isLoading, hasReview: hasReview)
    }

    static func resolveAiDistillButtonState(
        isRunning: Bool,
        pendingCount: Int,
        hasMoreAfterLastRun: Bool,
        isLlmConfigured: Bool = true
    ) -> (title: String, highlighted: Bool, tooltip: String) {
        if isRunning {
            return ("提取中…", false, "正在分析近 14 天内的新对话纠正记录…")
        }
        if pendingCount > 0 && hasMoreAfterLastRun {
            return ("继续提取", true, "近 14 天内还有 \(pendingCount) 条新纠正记录待分析")
        }
        if pendingCount > 0 {
            return ("AI 提取", true, "分析近 14 天内 \(pendingCount) 条尚未提取的新对话纠正记录")
        }
        if !isLlmConfigured {
            return ("未配置模型", false, "配置外部模型后可分析对话中的纠正记录")
        }
        return ("已是最新", false, "近 14 天对话记录已全部提取，点击检查最新对话")
    }

    private enum PolicyStrictnessOption: String, CaseIterable, Hashable {
        case strict
        case standard

        var title: String {
            switch self {
            case .strict: return "严格（推荐）"
            case .standard: return "宽松"
            }
        }
    }

    private var isLlmEnabled: Bool {
        guard store.llmConfig?.enabled == true else { return false }
        return store.llmConfig?.activeAssetReview != nil
            || store.llmConfig?.activeDiagnosis != nil
            || store.distillIdleBudgetStatus?.hasLlmConfigured == true
    }

    private var discoveredProfile: LlmProviderProfileView? {
        guard !isLlmEnabled else { return nil }
        let profiles = store.llmConfig?.profiles ?? []
        return profiles.first(where: { $0.readOnly && (!$0.defaultModel.isEmpty || !$0.models.isEmpty || !$0.name.isEmpty) })
            ?? profiles.first(where: { !$0.defaultModel.isEmpty || !$0.models.isEmpty || !$0.name.isEmpty })
            ?? profiles.first
    }

    private var pendingSemanticCount: Int {
        max(0, store.distillIdleBudgetStatus?.pendingSemanticCount ?? 0)
    }

    private var activeModelDisplayName: String {
        let active = store.llmConfig?.activeAssetReview ?? store.llmConfig?.activeDiagnosis
        let model = active?.model.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !model.isEmpty { return model }
        let provider = active?.providerName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !provider.isEmpty { return provider }
        let lastRun = store.distillIdleBudgetStatus?.lastRunModel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !lastRun.isEmpty { return lastRun }
        return "已启用模型"
    }

    private var allCandidates: [AssetCandidate] {
        store.assetCandidates
    }

    /// 第一级筛选标签：直接基于全量候选计算项目列表（当前活跃项目优先，全局排最后），数量稳定不跳动
    private var scopedTabs: [PulseStore.AssetScopeTab] {
        store.assetScopeTabs(for: allCandidates)
    }

    private var effectiveScopeId: String {
        let current = store.selectedAssetScope
        if current == "all" || scopedTabs.contains(where: { $0.id == current }) {
            return current
        }
        return "all"
    }

    /// 第一级筛选结果：按顶部「项目」过滤后的候选池
    private var scopedCandidates: [AssetCandidate] {
        store.filterAssetCandidates(allCandidates, scope: effectiveScopeId)
    }

    private var hardGuardCount: Int {
        scopedCandidates.filter { ExperienceCapabilityFilter.hardGuard.matches($0) }.count
    }

    private var skillCount: Int {
        scopedCandidates.filter { ExperienceCapabilityFilter.skill.matches($0) }.count
    }

    private var ruleHandbookCount: Int {
        scopedCandidates.filter { ExperienceCapabilityFilter.ruleHandbook.matches($0) }.count
    }

    /// 第二级筛选选项：严格基于当前项目结果统计能力类型分布
    private var capabilityTabs: [(filter: ExperienceCapabilityFilter, count: Int)] {
        var tabs: [(ExperienceCapabilityFilter, Int)] = [(.all, scopedCandidates.count)]
        if hardGuardCount > 0 { tabs.append((.hardGuard, hardGuardCount)) }
        if skillCount > 0 { tabs.append((.skill, skillCount)) }
        if ruleHandbookCount > 0 { tabs.append((.ruleHandbook, ruleHandbookCount)) }
        return tabs
    }

    private var shouldShowCapabilityFilter: Bool {
        capabilityTabs.count > 2
    }

    /// 最终展示列表：第一级（项目）∩ 第二级（类型）
    private var visibleCandidates: [AssetCandidate] {
        guard shouldShowCapabilityFilter, selectedCapability != .all else { return scopedCandidates }
        return scopedCandidates.filter { selectedCapability.matches($0) }
    }

    private static func capabilitySortRank(_ exportKind: AssetExportKind) -> Int {
        switch exportKind {
        case .l3Hook:
            return 0
        case .l2Skill:
            return 1
        case .l1Rule, .featureBrief:
            return 2
        }
    }

    static func groupCandidatesByProject(
        _ candidates: [AssetCandidate],
        activeProjectName: String? = nil,
        preferredGroupOrder: [String] = []
    ) -> [CandidateProjectGroup] {
        let trimmedActive = activeProjectName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedActive = (trimmedActive?.isEmpty == false) ? trimmedActive : nil

        var orderedKeys: [String] = []
        var groupedItems: [String: [AssetCandidate]] = [:]

        for candidate in candidates {
            let trimmedProject = candidate.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
            let key: String = (candidate.scope == "global" || trimmedProject.isEmpty) ? "global" : trimmedProject
            if groupedItems[key] == nil {
                orderedKeys.append(key)
            }
            groupedItems[key, default: []].append(candidate)
        }

        let groups: [CandidateProjectGroup] = orderedKeys.compactMap { key in
            guard let items = groupedItems[key], !items.isEmpty else { return nil }
            let isGlobal = (key == "global")
            let title = isGlobal ? "全局通用" : key
            let isolationHint = isGlobal
                ? "跨项目通用 · 启用后对所有项目生效"
                : "启用后仅在 \(title) 生效 · 不污染其他项目"
            let isActiveWorkspace = !isGlobal && normalizedActive != nil && key == normalizedActive
            let sortedCandidates = items.enumerated()
                .sorted { lhs, rhs in
                    let lhsRank = capabilitySortRank(lhs.element.exportKind)
                    let rhsRank = capabilitySortRank(rhs.element.exportKind)
                    if lhsRank != rhsRank {
                        return lhsRank < rhsRank
                    }
                    return lhs.offset < rhs.offset
                }
                .map(\.element)

            return CandidateProjectGroup(
                id: key,
                title: title,
                isolationHint: isolationHint,
                isGlobal: isGlobal,
                isActiveWorkspace: isActiveWorkspace,
                candidates: sortedCandidates
            )
        }

        let naturalCompare: (CandidateProjectGroup, CandidateProjectGroup) -> Bool = { lhs, rhs in
            if lhs.isGlobal != rhs.isGlobal {
                return !lhs.isGlobal
            }
            if lhs.isActiveWorkspace != rhs.isActiveWorkspace {
                return lhs.isActiveWorkspace
            }
            if lhs.candidates.count != rhs.candidates.count {
                return lhs.candidates.count > rhs.candidates.count
            }
            return lhs.title < rhs.title
        }

        guard !preferredGroupOrder.isEmpty else {
            return groups.sorted(by: naturalCompare)
        }

        var orderRank: [String: Int] = [:]
        for (index, groupId) in preferredGroupOrder.enumerated() {
            if orderRank[groupId] == nil {
                orderRank[groupId] = index
            }
        }

        let globalLockedAhead: Bool = {
            guard let globalRank = orderRank["global"] else { return false }
            return orderRank.contains { key, rank in key != "global" && rank > globalRank }
        }()

        let bucket: (CandidateProjectGroup) -> Int = { group in
            let isLocked = orderRank[group.id] != nil
            if globalLockedAhead {
                if isLocked { return 0 }
                return group.isGlobal ? 2 : 1
            } else {
                if group.isGlobal { return 2 }
                return isLocked ? 0 : 1
            }
        }

        return groups.sorted { lhs, rhs in
            let lhsBucket = bucket(lhs)
            let rhsBucket = bucket(rhs)
            if lhsBucket != rhsBucket {
                return lhsBucket < rhsBucket
            }
            let lhsRank = orderRank[lhs.id] ?? Int.max
            let rhsRank = orderRank[rhs.id] ?? Int.max
            if lhsRank != rhsRank {
                return lhsRank < rhsRank
            }
            return naturalCompare(lhs, rhs)
        }
    }

    static func displayTitle(_ rawTitle: String, strippingProjectPrefix projectName: String?) -> String {
        guard let trimmedProject = projectName?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmedProject.isEmpty else {
            return rawTitle
        }

        let prefixes = ["\(trimmedProject) · ", "\(trimmedProject)·"]
        for prefix in prefixes {
            if let range = rawTitle.range(of: prefix, options: [.anchored, .caseInsensitive]) {
                let remainder = String(rawTitle[range.upperBound...])
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if remainder.count >= 3 {
                    return remainder
                }
                return rawTitle
            }
        }
        return rawTitle
    }

    static func partitionFreshAndRegularCandidates(
        _ candidates: [AssetCandidate],
        freshIds: Set<String>
    ) -> (fresh: [AssetCandidate], regular: [AssetCandidate]) {
        guard !freshIds.isEmpty else {
            return (fresh: [], regular: candidates)
        }
        var freshIndexed: [(offset: Int, element: AssetCandidate)] = []
        var regular: [AssetCandidate] = []
        for (index, candidate) in candidates.enumerated() {
            if freshIds.contains(candidate.id) {
                freshIndexed.append((offset: index, element: candidate))
            } else {
                regular.append(candidate)
            }
        }
        let sortedFresh = freshIndexed
            .sorted { lhs, rhs in
                if lhs.element.latestAt != rhs.element.latestAt {
                    return lhs.element.latestAt > rhs.element.latestAt
                }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
        return (fresh: sortedFresh, regular: regular)
    }

    static func formatFreshTimestamp(
        _ latestAt: Double,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> String? {
        guard latestAt > 0, latestAt.isFinite else { return nil }
        let eventMs = latestAt > 10_000_000_000 ? latestAt : latestAt * 1000.0
        let resolvedNowMs = nowMs > 10_000_000_000 ? nowMs : nowMs * 1000.0
        let diffMs = max(0, resolvedNowMs - eventMs)
        if diffMs < 2 * 60 * 1000 {
            return "刚刚"
        }
        if diffMs < 60 * 60 * 1000 {
            let mins = max(2, Int(diffMs / 60_000))
            return "\(mins) 分钟前"
        }
        let eventDate = Date(timeIntervalSince1970: eventMs / 1000.0)
        let nowDate = Date(timeIntervalSince1970: resolvedNowMs / 1000.0)
        let calendar = Calendar.current
        if calendar.isDate(eventDate, inSameDayAs: nowDate) {
            let comps = calendar.dateComponents([.hour, .minute], from: eventDate)
            if let hour = comps.hour, let minute = comps.minute {
                return String(format: "%02d:%02d", hour, minute)
            }
        }
        let comps = calendar.dateComponents([.month, .day], from: eventDate)
        if let month = comps.month, let day = comps.day {
            return String(format: "%02d-%02d", month, day)
        }
        return nil
    }

    private var freshCandidateIds: Set<String> {
        store.unreadDistillCandidateIds.union(store.highlightedFreshCandidateIds)
    }

    static func shouldShowAutoCaptureMode(showProjectRetrospective: Bool) -> Bool {
        !showProjectRetrospective
    }

    private var isShowingAutoCaptureMode: Bool {
        Self.shouldShowAutoCaptureMode(showProjectRetrospective: showProjectRetrospective)
    }

    private var totalRejectedCount: Int {
        max(store.totalRejectedCandidateCount, store.rejectedAssetCandidates.count)
    }

    private var pendingRetrospectiveCount: Int {
        store.retrospectivePendingItemCount
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            sourceSwitchHeaderBar

            if let notice = promotedSuccessNotice {
                promotedSuccessBanner(notice)
            }

            if let notice = store.distillMigrationNotice {
                migrationNoticeBanner(notice)
            }

            filterAndStatusSection

            if !isLlmEnabled && !dismissedLlmGuideBanner {
                llmGuideBanner
            }

            if store.distillIdleBudgetStatus?.manualDefaultMigratedNotice == true {
                manualDefaultMigratedBanner
            }

            if showPolicyPanel {
                distillPolicyPanel
            }

            if activeListMode == .rejected {
                rejectedCandidatesDrawer
            } else {
                if store.assetCandidates.isEmpty {
                    emptyWorkshopSection
                    } else if scopedCandidates.isEmpty {
                        emptyScopeSection
                    } else if visibleCandidates.isEmpty {
                        emptyCapabilitySection
                    } else {
                        pendingCandidatesListSection
                    }
                }
        }
        .onAppear {
            lastObservedActiveRuleCount = store.activeDistilledRuleCount
            let isRunningTests = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
                || NSClassFromString("XCTestCase") != nil
            if !isRunningTests && store.projectRetrospective == nil {
                store.refreshProjectRetrospective()
            }
            activateAutoCaptureIfRequestedOrUnread()
            reconcileCascadeFilters()
            syncExpandedSelection()
            markAutoCaptureUnreadSeenIfVisible()
            seedLockedProjectGroupOrderIfNeeded()
        }
        .onChange(of: store.activeDistilledRuleCount) { _, nextCount in
            if nextCount > lastObservedActiveRuleCount {
                let delta = nextCount - lastObservedActiveRuleCount
                let message = "已启用 \(delta) 条新规则"
                if let nav = settingsNavigation {
                    nav.showPromotedRuleBanner(message) {
                        if let onOpenActiveRules {
                            onOpenActiveRules()
                        } else {
                            SettingsNavigationModel.requestPendingWorkshopSubtab(.rulesAndCleanup)
                            store.requestOpenSettings(tab: .savingsAndCleanup)
                        }
                    }
                    promotedSuccessNotice = nil
                } else {
                    promotedSuccessNotice = message
                }
            }
            lastObservedActiveRuleCount = nextCount
        }
        .onDisappear {
            hasMarkedInitialUnread = false
            store.clearHighlightedFreshCandidates()
        }
        .onChange(of: store.openAutoCaptureFeedNonce) { _, _ in
            activateAutoCaptureIfRequestedOrUnread()
            reconcileCascadeFilters()
            syncExpandedSelection()
            markAutoCaptureUnreadSeenIfVisible()
            seedLockedProjectGroupOrderIfNeeded()
        }
        .onChange(of: isShowingAutoCaptureMode) { _, showing in
            lockedProjectGroupOrder = []
            if showing {
                markAutoCaptureUnreadSeenIfVisible()
                seedLockedProjectGroupOrderIfNeeded()
            }
        }
        .onChange(of: store.selectedAssetScope) { _, _ in
            // 第一级（项目）切换后：若原先选中的类型在新项目下已无条目或已无多类型，自动重置为「全部」
            if selectedCapability != .all && (!shouldShowCapabilityFilter || visibleCandidates.isEmpty) {
                selectedCapability = .all
            }
            lockedProjectGroupOrder = []
            syncExpandedSelection()
            seedLockedProjectGroupOrderIfNeeded()
        }
        .onChange(of: selectedCapability) { _, _ in
            // 第二级（类型）切换仅过滤当前项目下的建议，绝不重置第一级项目选择
            lockedProjectGroupOrder = []
            syncExpandedSelection()
            seedLockedProjectGroupOrderIfNeeded()
        }
        .onChange(of: allCandidates.map(\.id)) { _, _ in
            reconcileCascadeFilters()
            syncExpandedSelection()
            markAutoCaptureUnreadSeenIfVisible()
            seedLockedProjectGroupOrderIfNeeded()
        }
        .onChange(of: store.unreadDistillCandidateCount) { _, nextUnread in
            if nextUnread > 0 {
                markAutoCaptureUnreadSeenIfVisible()
            }
        }
    }

    private var sourceSwitchHeaderBar: some View {
        let autoCount = allCandidates.count
        let retroPending = pendingRetrospectiveCount

        return HStack(alignment: .center, spacing: 8) {
            Text("自动捕捉 \(autoCount) 条 · 按项目隔离生效")
                .font(VigilSettingsTypography.caption)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(1)
                .truncationMode(.tail)

            Spacer(minLength: 8)

            VigilGhostLinkButton(
                title: retroPending > 0 ? "项目深度复盘 (\(retroPending))" : "项目深度复盘 ›",
                icon: "text.magnifyingglass",
                tint: retroPending > 0 ? PulsePalette.emerald : PulsePalette.sky
            ) {
                showProjectRetrospective = true
            }
            .help("按项目回看历史会话，按需提取规则建议")
        }
        .padding(.top, 4)
        .padding(.bottom, 6)
        .sheet(isPresented: $showProjectRetrospective) {
            VStack(spacing: 0) {
                HStack {
                    Text("项目深度复盘")
                        .font(VigilSettingsTypography.cardTitle)
                        .foregroundStyle(VigilSettingsTheme.cardTitle)
                    Spacer()
                    VigilActionButton(title: "完成", tone: .neutral, compact: true) {
                        showProjectRetrospective = false
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(VigilSettingsTheme.groupBackground)

                VigilSettingsDivider()

                ScrollView {
                    ProjectRetrospectiveView(
                        store: store,
                        autoCaptureCount: allCandidates.count,
                        onOpenAutoCapture: {
                            showProjectRetrospective = false
                        },
                        onOpenModelSettings: {
                            showProjectRetrospective = false
                            if let onOpenModelSettings {
                                onOpenModelSettings()
                            } else {
                                store.requestOpenSettings(tab: .toolsAndRuntime, dataSourcesSubtab: .models)
                            }
                        },
                        onOpenActiveRules: {
                            showProjectRetrospective = false
                            if let onOpenActiveRules {
                                onOpenActiveRules()
                            } else {
                                SettingsNavigationModel.requestPendingWorkshopSubtab(.rulesAndCleanup)
                                store.requestOpenSettings(tab: .savingsAndCleanup)
                            }
                        }
                    )
                    .padding(16)
                }
            }
            .frame(minWidth: 680, idealWidth: 740, minHeight: 520, idealHeight: 620)
            .background(VigilSettingsTheme.contentBackground)
        }
    }

    private func promotedSuccessBanner(_ message: String) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Image(systemName: "checkmark.circle.fill")
                .font(VigilSettingsTypography.control)
                .foregroundStyle(PulsePalette.emerald)

            Text(message)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .frame(maxWidth: .infinity, alignment: .leading)

            if let onOpenActiveRules {
                VigilGhostLinkButton(
                    title: "查看生效中规则",
                    icon: "arrow.right",
                    tint: PulsePalette.emerald
                ) {
                    promotedSuccessNotice = nil
                    onOpenActiveRules()
                }
            }

            Button {
                promotedSuccessNotice = nil
            } label: {
                Image(systemName: "xmark")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .padding(4)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .help("关闭提示")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(PulsePalette.emerald.opacity(0.08))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(PulsePalette.emerald.opacity(0.24), lineWidth: 1)
                )
        )
        .padding(.top, 4)
        .padding(.bottom, 6)
    }

    @ViewBuilder
    private var pendingCandidatesListSection: some View {
        let items = visibleCandidates
        let partitioned = Self.partitionFreshAndRegularCandidates(items, freshIds: freshCandidateIds)
        let fresh = partitioned.fresh
        let regular = partitioned.regular

        VStack(alignment: .leading, spacing: 6) {
            if !fresh.isEmpty {
                freshGroupHeader(count: fresh.count)
                ForEach(fresh) { candidate in
                    candidateRow(
                        candidate,
                        isFresh: true,
                        isGroupedUnderProject: false,
                        groupedProjectName: nil
                    )
                }
            }

            if !regular.isEmpty {
                if effectiveScopeId == "all" {
                    let projectGroups = Self.groupCandidatesByProject(
                        regular,
                        activeProjectName: store.selectedWorkspace?.projectName,
                        preferredGroupOrder: lockedProjectGroupOrder
                    )
                    ForEach(Array(projectGroups.enumerated()), id: \.element.id) { index, group in
                        projectGroupHeader(group)
                            .padding(.top, (fresh.isEmpty && index == 0) ? 0 : 12)

                        ForEach(group.candidates) { candidate in
                            candidateRow(
                                candidate,
                                isGroupedUnderProject: true,
                                groupedProjectName: group.isGlobal ? nil : group.title
                            )
                        }
                    }
                } else {
                    let singleProjectName: String? = (effectiveScopeId == "global") ? nil : effectiveScopeId
                    singleScopeIsolationBanner(
                        scopeId: effectiveScopeId,
                        count: regular.count
                    )
                    .padding(.top, fresh.isEmpty ? 0 : 12)

                    if selectedCapability == .all {
                        let hardGuards = regular.filter { ExperienceCapabilityFilter.hardGuard.matches($0) }
                        let skills = regular.filter { ExperienceCapabilityFilter.skill.matches($0) }
                        let ruleHandbooks = regular.filter { ExperienceCapabilityFilter.ruleHandbook.matches($0) }

                        if !hardGuards.isEmpty {
                            capabilityGroupHeader(
                                title: "拦截规则",
                                count: hardGuards.count,
                                dotColor: PulsePalette.coral
                            )
                            .padding(.top, 6)

                            ForEach(hardGuards) { candidate in
                                candidateRow(
                                    candidate,
                                    isGroupedUnderProject: true,
                                    groupedProjectName: singleProjectName
                                )
                            }
                        }

                        if !skills.isEmpty {
                            capabilityGroupHeader(
                                title: "工作流 Skill",
                                count: skills.count,
                                dotColor: PulsePalette.sky
                            )
                            .padding(.top, hardGuards.isEmpty ? 6 : 12)

                            ForEach(skills) { candidate in
                                candidateRow(
                                    candidate,
                                    isGroupedUnderProject: true,
                                    groupedProjectName: singleProjectName
                                )
                            }
                        }

                        if !ruleHandbooks.isEmpty {
                            capabilityGroupHeader(
                                title: "文本提示",
                                count: ruleHandbooks.count,
                                dotColor: PulsePalette.emerald
                            )
                            .padding(.top, (hardGuards.isEmpty && skills.isEmpty) ? 6 : 12)

                            ForEach(ruleHandbooks) { candidate in
                                candidateRow(
                                    candidate,
                                    isGroupedUnderProject: true,
                                    groupedProjectName: singleProjectName
                                )
                            }
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(regular) { candidate in
                                candidateRow(
                                    candidate,
                                    isGroupedUnderProject: true,
                                    groupedProjectName: singleProjectName
                                )
                            }
                        }
                    }
                }
            }
        }
        .padding(.top, 12)
    }

    private func projectGroupHeader(_ group: CandidateProjectGroup) -> some View {
        HStack(spacing: 6) {
            Image(systemName: group.isGlobal ? "globe" : "folder.fill")
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(group.isGlobal ? VigilSettingsTheme.metaText : PulsePalette.sky.opacity(0.88))

            Text(group.title)
                .font(VigilSettingsTypography.sectionTitle)
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .lineLimit(1)

            if group.isActiveWorkspace {
                VigilSoftTag(
                    title: "当前项目",
                    tint: PulsePalette.sky,
                    fillOpacity: 0.14
                )
            }

            Text("· \(group.candidates.count) 条")
                .font(VigilSettingsTypography.captionMedium)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(1)

            Spacer(minLength: 8)

            Text(group.isolationHint)
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .padding(.horizontal, 2)
        .padding(.bottom, 2)
    }

    private func singleScopeIsolationBanner(scopeId: String, count: Int) -> some View {
        let isGlobal = (scopeId == "global")
        let scopeTitle = isGlobal
            ? "全局通用"
            : (scopedTabs.first(where: { $0.id == scopeId })?.label ?? scopeId)
        let isActiveWorkspace = !isGlobal
            && store.selectedWorkspace?.projectName.trimmingCharacters(in: .whitespacesAndNewlines) == scopeTitle
        let hintText = isGlobal
            ? "跨项目通用 · 启用后对所有项目生效"
            : "启用后仅在 \(scopeTitle) 生效 · 不污染其他项目"

        return HStack(spacing: 6) {
            Image(systemName: isGlobal ? "globe" : "folder.fill")
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(isGlobal ? VigilSettingsTheme.metaText : PulsePalette.sky.opacity(0.88))

            Text("\(scopeTitle) · \(count) 条")
                .font(VigilSettingsTypography.sectionTitle)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .lineLimit(1)

            if isActiveWorkspace {
                VigilSoftTag(
                    title: "当前项目",
                    tint: PulsePalette.sky,
                    fillOpacity: 0.14
                )
            }

            Spacer(minLength: 8)

            Text(hintText)
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(isGlobal ? Color.white.opacity(0.03) : PulsePalette.sky.opacity(0.06))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(isGlobal ? VigilSettingsTheme.groupBorder : PulsePalette.sky.opacity(0.16), lineWidth: 1)
                )
        )
    }

    private func freshGroupHeader(count: Int) -> some View {
        HStack(spacing: 6) {
            Circle()
                .fill(PulsePalette.sky)
                .frame(width: 6, height: 6)
            Text("刚刚沉淀 · \(count) 条新")
                .font(VigilSettingsTypography.sectionTitle)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
            Spacer(minLength: 0)
            Button {
                store.clearHighlightedFreshCandidates()
            } label: {
                Text("取消新标记")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .fixedSize(horizontal: true, vertical: false)
            .focusable(false)
            .focusEffectDisabled()
        }
        .padding(.horizontal, 2)
        .padding(.bottom, 2)
    }

    private func candidateRow(
        _ candidate: AssetCandidate,
        isFresh: Bool = false,
        isGroupedUnderProject: Bool = false,
        groupedProjectName: String? = nil
    ) -> some View {
        ExperienceCandidateRow(
            store: store,
            candidate: candidate,
            isExpanded: expandedIds.contains(candidate.id),
            isFresh: isFresh,
            isGroupedUnderProject: isGroupedUnderProject,
            groupedProjectName: groupedProjectName,
            onToggle: {
                if expandedIds.contains(candidate.id) {
                    expandedIds.remove(candidate.id)
                } else {
                    expandedIds.insert(candidate.id)
                }
            },
            onDecisionSubmitted: {
                expandedIds.remove(candidate.id)
            }
        )
    }

    private func activateAutoCaptureIfRequestedOrUnread() {
        let triggeredByBadge = store.consumePendingOpenAutoCaptureFeed()
        let hasUnread = store.unreadDistillCandidateCount > 0 || !store.unreadDistillCandidateIds.isEmpty

        guard (triggeredByBadge || hasUnread) && !allCandidates.isEmpty else { return }
        showProjectRetrospective = false
        if activeListMode == .rejected {
            activeListMode = .pending
        }

        let freshIds = freshCandidateIds
        if selectedCapability != .all || effectiveScopeId != "all" {
            let hasVisibleFresh = !freshIds.isEmpty
                && visibleCandidates.contains(where: { freshIds.contains($0.id) })
            if !hasVisibleFresh {
                selectedCapability = .all
                store.selectAssetScope("all")
            }
        }
    }

    private func markAutoCaptureUnreadSeenIfVisible() {
        guard isShowingAutoCaptureMode else { return }
        let hasUnread = store.unreadDistillCandidateCount > 0 || !store.unreadDistillCandidateIds.isEmpty
        if hasUnread {
            hasMarkedInitialUnread = true
            store.markDistillCandidatesSeen()
            let freshCandidates = Self.partitionFreshAndRegularCandidates(
                visibleCandidates,
                freshIds: freshCandidateIds
            ).fresh
            if !hasAutoExpandedInitialFresh && expandedIds.isEmpty, let newestFreshId = freshCandidates.first?.id {
                expandedIds.insert(newestFreshId)
                hasAutoExpandedInitialFresh = true
            }
        } else if !allCandidates.isEmpty && !hasMarkedInitialUnread {
            hasMarkedInitialUnread = true
        }
    }

    private func capabilityGroupHeader(
        title: String,
        count: Int,
        dotColor: Color
    ) -> some View {
        HStack(spacing: 6) {
            Circle()
                .fill(dotColor)
                .frame(width: 6, height: 6)
            Text("\(title) · \(count) 条")
                .font(VigilSettingsTypography.sectionTitle)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 2)
        .padding(.bottom, 2)
    }

    private func reconcileCascadeFilters() {
        if store.selectedAssetScope != "all",
           !scopedTabs.contains(where: { $0.id == store.selectedAssetScope }) {
            store.selectAssetScope("all")
        }
        if selectedCapability != .all && (!shouldShowCapabilityFilter || visibleCandidates.isEmpty) {
            selectedCapability = .all
        }
    }

    private func syncExpandedSelection() {
        let visibleIdSet = Set(visibleCandidates.map(\.id))
        expandedIds.formIntersection(visibleIdSet)
    }

    private func seedLockedProjectGroupOrderIfNeeded() {
        guard lockedProjectGroupOrder.isEmpty, effectiveScopeId == "all" else { return }
        let regular = Self.partitionFreshAndRegularCandidates(
            visibleCandidates,
            freshIds: freshCandidateIds
        ).regular
        guard !regular.isEmpty else { return }
        let initialGroups = Self.groupCandidatesByProject(
            regular,
            activeProjectName: store.selectedWorkspace?.projectName
        )
        lockedProjectGroupOrder = initialGroups.map(\.id)
    }

    // MARK: - 一次性温和升级迁移横幅

    private func migrationNoticeBanner(_ notice: UpgradeMigrationNotice) -> some View {
        let trimmedMessage = notice.message.trimmingCharacters(in: .whitespacesAndNewlines)
        let bodyText = trimmedMessage.isEmpty
            ? "已有 \(notice.preservedActiveAssetCount) 条生效规则全部原样保留，已按新标准自动收起 \(notice.filteredLegacyCandidateCount) 条低价值旧建议。"
            : trimmedMessage

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "square.stack.3d.up")
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(PulsePalette.amber)
                    .padding(.top, 1)

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text("已升级至 v\(notice.toEngineVersion) 规则提取引擎")
                            .font(VigilSettingsTypography.rowTitleStrong)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.rowTitle)

                        if notice.preservedActiveAssetCount > 0 {
                            VigilSoftTag(
                                title: "保留 \(notice.preservedActiveAssetCount) 条生效规则",
                                tint: PulsePalette.sky,
                                fillOpacity: 0.12
                            )
                            .monospacedDigit()
                        }
                    }

                    Text(bodyText)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            HStack(spacing: 8) {
                Spacer(minLength: 0)

                VigilActionButton(
                    title: activeListMode == .rejected ? "返回待审候选" : "查看已筛除记录",
                    icon: activeListMode == .rejected ? "arrow.uturn.backward" : "line.3.horizontal.decrease.circle",
                    tone: .neutral,
                    compact: true
                ) {
                    activeListMode = (activeListMode == .rejected) ? .pending : .rejected
                }

                VigilActionButton(
                    title: "知道了",
                    tone: .accent,
                    compact: true
                ) {
                    store.dismissDistillMigrationNotice()
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(PulsePalette.amber.opacity(0.08))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(PulsePalette.amber.opacity(0.24), lineWidth: 1)
                )
        )
        .padding(.top, 16)
    }

    // MARK: - 顶部筛选与状态条（第一级按项目，第二级按类型）

    private var capabilityFilterButton: some View {
        let isFiltered = selectedCapability != .all
        return Button {
            isCapabilityPopoverPresented.toggle()
        } label: {
            HStack(spacing: 5) {
                if let dotColor = selectedCapability.dotColor {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 6, height: 6)
                } else {
                    Image(systemName: "line.3.horizontal.decrease")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }
                Text(isFiltered ? selectedCapability.title : "全部类型")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isFiltered ? PulsePalette.sky : VigilSettingsTheme.rowTitleMuted)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(isFiltered ? PulsePalette.sky : VigilSettingsTheme.metaText)
                    .rotationEffect(.degrees(isCapabilityPopoverPresented ? 180 : 0))
                    .animation(expandCollapseAnimation, value: isCapabilityPopoverPresented)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .frame(minHeight: 24)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(isFiltered ? PulsePalette.sky.opacity(0.14) : Color.white.opacity(0.045))
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(
                                isFiltered ? PulsePalette.sky.opacity(0.30) : VigilSettingsTheme.groupBorder,
                                lineWidth: 1
                            )
                    )
            )
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .popover(isPresented: $isCapabilityPopoverPresented, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(capabilityTabs, id: \.filter.id) { item in
                    let isSelected = selectedCapability == item.filter
                    Button {
                        selectedCapability = item.filter
                        isCapabilityPopoverPresented = false
                    } label: {
                        HStack(spacing: 8) {
                            if let dotColor = item.filter.dotColor {
                                Circle()
                                    .fill(dotColor)
                                    .frame(width: 6, height: 6)
                            }
                            Text(item.filter == .all ? "全部类型" : item.filter.title)
                                .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                                .foregroundStyle(Color.white.opacity(isSelected ? 0.94 : 0.78))
                                .lineLimit(1)
                            Spacer(minLength: 8)
                            Text("\(item.count)")
                                .font(VigilSettingsTypography.caption)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.metaText)
                            if isSelected {
                                Image(systemName: "checkmark")
                                    .font(VigilSettingsTypography.captionStrong)
                                    .foregroundStyle(PulsePalette.sky)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.white.opacity(isSelected ? 0.08 : 0.0))
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
            .frame(minWidth: 160, alignment: .leading)
            .padding(6)
            .presentationBackground(VigilSettingsTheme.popoverBackground)
        }
    }

    private var filterAndStatusSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                if activeListMode == .rejected {
                    HStack(spacing: 8) {
                        Button {
                            activeListMode = .pending
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "arrow.uturn.backward")
                                    .font(VigilSettingsTypography.captionStrong)
                                Text("返回待审 (\(store.pendingAssetCount))")
                                    .font(VigilSettingsTypography.captionStrong)
                                    .monospacedDigit()
                                    .lineLimit(1)
                            }
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 4)
                            .frame(minHeight: 24)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .fill(Color.white.opacity(0.08))
                            )
                        }
                        .buttonStyle(.plain)
                        .fixedSize(horizontal: true, vertical: false)
                        .focusable(false)
                        .focusEffectDisabled()

                        Text("已筛除 \(totalRejectedCount)")
                            .font(VigilSettingsTypography.captionMedium)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }

                    Spacer(minLength: 8)
                } else {
                    if allCandidates.isEmpty {
                        Text("待审 0 条")
                            .font(VigilSettingsTypography.controlStrong)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)

                        Spacer(minLength: 8)
                    } else {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                if scopedTabs.count > 2 {
                                    ForEach(scopedTabs) { tab in
                                        let tabIcon: String? = tab.id == "all"
                                            ? nil
                                            : (tab.id == "global" ? "globe" : "folder")
                                        VigilFilterPill(
                                            title: tab.label,
                                            count: tab.count,
                                            icon: tabIcon,
                                            isSelected: effectiveScopeId == tab.id
                                        ) {
                                            store.selectAssetScope(tab.id)
                                        }
                                    }
                                } else if scopedTabs.count == 2 {
                                    let singleTab = scopedTabs[1]
                                    HStack(spacing: 5) {
                                        Image(systemName: singleTab.id == "global" ? "globe" : "folder")
                                            .font(VigilSettingsTypography.captionMedium)
                                            .foregroundStyle(VigilSettingsTheme.metaText)
                                        Text("\(singleTab.label) · \(singleTab.count)")
                                            .font(VigilSettingsTypography.captionMedium)
                                            .monospacedDigit()
                                            .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 4)
                                    .background(
                                        Capsule(style: .continuous)
                                            .fill(Color.white.opacity(0.05))
                                    )
                                } else {
                                    Text("全部 · \(allCandidates.count)")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .monospacedDigit()
                                        .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 4)
                                        .background(
                                            Capsule(style: .continuous)
                                                .fill(Color.white.opacity(0.05))
                                        )
                                }
                            }
                            .padding(.vertical, 1)
                        }
                        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                    }
                }

                HStack(spacing: 8) {
                    if activeListMode == .pending && !allCandidates.isEmpty && shouldShowCapabilityFilter {
                        capabilityFilterButton
                    }
                    if totalRejectedCount > 0 && activeListMode == .pending {
                        Button {
                            activeListMode = .rejected
                        } label: {
                            Text("已筛除 \(totalRejectedCount)")
                                .font(VigilSettingsTypography.captionMedium)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.metaText)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 4)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .fixedSize(horizontal: true, vertical: false)
                        .focusable(false)
                        .focusEffectDisabled()
                    }

                    Button {
                        lockedProjectGroupOrder = []
                        store.triggerDistillScanNow(includeSemanticJudge: false)
                    } label: {
                        HStack(spacing: 4) {
                            if store.isLocalDistillRefreshing {
                                ProgressView()
                                    .controlSize(.small)
                            } else {
                                Image(systemName: "arrow.clockwise")
                                    .font(VigilSettingsTypography.captionStrong)
                            }
                            Text(store.isLocalDistillRefreshing ? "刷新中…" : "刷新")
                                .font(VigilSettingsTypography.captionStrong)
                                .lineLimit(1)
                        }
                        .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .frame(minHeight: 24)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(Color.white.opacity(0.06))
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(Color.white.opacity(0.10), lineWidth: 1)
                                )
                        )
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .focusable(false)
                    .focusEffectDisabled()
                    .disabled(store.isDistillScanning)
                    .opacity(store.isDistillScanning ? 0.72 : 1.0)
                    .help("仅本地免费刷新，不消耗 Token")

                    if isLlmEnabled {
                        let buttonState = Self.resolveAiDistillButtonState(
                            isRunning: store.isAiDistillRunning,
                            pendingCount: pendingSemanticCount,
                            hasMoreAfterLastRun: store.hasMoreAiDistillPendingAfterLastRun,
                            isLlmConfigured: isLlmEnabled
                        )

                        Button {
                            store.triggerDistillScanNow(includeSemanticJudge: true)
                        } label: {
                            HStack(spacing: 4) {
                                if store.isAiDistillRunning {
                                    ProgressView()
                                        .controlSize(.small)
                                } else {
                                    Image(systemName: "text.magnifyingglass")
                                        .font(VigilSettingsTypography.captionStrong)
                                }
                                Text(buttonState.title)
                                    .font(VigilSettingsTypography.captionStrong)
                                    .lineLimit(1)
                            }
                            .foregroundStyle(buttonState.highlighted ? PulsePalette.sky : VigilSettingsTheme.rowTitleMuted)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .frame(minHeight: 24)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .fill(buttonState.highlighted ? PulsePalette.sky.opacity(0.14) : Color.white.opacity(0.06))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                            .stroke(
                                                buttonState.highlighted ? PulsePalette.sky.opacity(0.32) : Color.white.opacity(0.10),
                                                lineWidth: 1
                                            )
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                        .fixedSize(horizontal: true, vertical: false)
                        .focusable(false)
                        .focusEffectDisabled()
                        .disabled(store.isDistillScanning)
                        .opacity(store.isDistillScanning ? 0.72 : 1.0)
                        .help(buttonState.tooltip)
                    }

                    Button {
                        showPolicyPanel.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "slider.horizontal.3")
                                .font(VigilSettingsTypography.captionStrong)
                            Text("策略")
                                .font(VigilSettingsTypography.captionStrong)
                                .lineLimit(1)
                        }
                        .foregroundStyle(showPolicyPanel ? PulsePalette.sky : VigilSettingsTheme.rowTitleMuted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .frame(minHeight: 24)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(showPolicyPanel ? PulsePalette.sky.opacity(0.14) : Color.white.opacity(0.06))
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(showPolicyPanel ? PulsePalette.sky.opacity(0.32) : Color.white.opacity(0.10), lineWidth: 1)
                                )
                        )
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 16)
    }

    // MARK: - 条件单行轻提示条

    @ViewBuilder
    private var llmGuideBanner: some View {
        if let profile = discoveredProfile {
            let rawModel = profile.defaultModel.trimmingCharacters(in: .whitespacesAndNewlines)
            let fallbackModel = profile.models.first.map {
                $0.displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? $0.id : $0.displayName
            } ?? profile.name
            let modelName = rawModel.isEmpty ? fallbackModel : rawModel
            let sourceHint = profile.sourceBadgeLabel
            let pendingSuffix = pendingSemanticCount > 0 ? " · \(pendingSemanticCount) 条线索待提取" : ""

            HStack(spacing: 10) {
                Image(systemName: "slider.horizontal.3")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(PulsePalette.sky)

                Text("发现本机模型 \(modelName)（\(sourceHint)）\(pendingSuffix)")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .monospacedDigit()
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 6) {
                    VigilActionButton(
                        title: "授权并提取",
                        tone: .accent,
                        compact: true
                    ) {
                        store.authorizeLlmAndRunDistill()
                    }

                    Button {
                        dismissedLlmGuideBanner = true
                    } label: {
                        Image(systemName: "xmark")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .padding(4)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .help("隐藏本次提示")
                }
                .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(PulsePalette.sky.opacity(0.07))
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(PulsePalette.sky.opacity(0.18), lineWidth: 1)
                    )
            )
            .padding(.top, 8)
        }
    }

    private var manualDefaultMigratedBanner: some View {
        HStack(spacing: 10) {
            Image(systemName: "info.circle")
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(PulsePalette.sky)

            Text("后台自动 AI 提取已默认切回「仅手动」，平时不消耗 Token")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)

            VigilActionButton(
                title: "知道了",
                tone: .neutral,
                compact: true
            ) {
                store.dismissDistillMigrationNotice()
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(Color.white.opacity(0.04))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(Color.white.opacity(0.08), lineWidth: 1)
                )
        )
        .padding(.top, 8)
    }

    // MARK: - 可折叠沉淀策略台

    private var distillPolicyPanel: some View {
        let selectedStrictness: PolicyStrictnessOption =
            (store.distillPolicy.strictness == "standard") ? .standard : .strict

        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 14) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("筛选严格度")
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                    Text("「严格」只推荐最有把握的条目，少打扰")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VigilSegmentedPicker(
                    options: PolicyStrictnessOption.allCases,
                    selection: selectedStrictness,
                    titleForOption: \.title,
                    expands: false
                ) { chosen in
                    store.updateDistillPolicy(DistillPolicyPatch(strictness: chosen.rawValue))
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            VigilSettingsDivider()

            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("灵动岛顺手提醒")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                    Text("你在审批里拒绝或纠正 AI 时，在灵动岛底部轻轻提示「要不要记成规则」")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VigilAnimatedToggle(
                    isOn: store.distillPolicy.liveStripEnabled,
                    accessibilityTitle: "灵动岛顺手提醒"
                ) { nextValue in
                    store.updateDistillPolicy(DistillPolicyPatch(liveStripEnabled: nextValue))
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            VigilSettingsDivider()

            VStack(alignment: .leading, spacing: 0) {
                Button {
                    showAdvancedSourceToggles.toggle()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "chevron.right")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .rotationEffect(.degrees(showAdvancedSourceToggles ? 90 : 0))
                            .animation(expandCollapseAnimation, value: showAdvancedSourceToggles)
                        Text("自定义发现来源")
                            .font(VigilSettingsTypography.captionStrong)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                        let enabledCount = Self.detectorItems.filter { store.distillPolicy.isDetectorEnabled($0.id) }.count
                        Text("（已开启 \(enabledCount)/\(Self.detectorItems.count) 项）")
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                        Spacer(minLength: 8)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()

                if showAdvancedSourceToggles {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(Self.detectorItems, id: \.id) { item in
                            let isEnabled = store.distillPolicy.isDetectorEnabled(item.id)
                            HStack(alignment: .center, spacing: 12) {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(item.label)
                                        .font(VigilSettingsTypography.controlStrong)
                                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    Text(item.description)
                                        .font(VigilSettingsTypography.caption)
                                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)

                                VigilAnimatedToggle(
                                    isOn: isEnabled,
                                    accessibilityTitle: item.label
                                ) { nextValue in
                                    store.updateDistillPolicy(
                                        Self.buildDetectorTogglePatch(
                                            detectorId: item.id,
                                            nextValue: nextValue,
                                            currentDetectors: store.distillPolicy.enabledDetectors
                                        )
                                    )
                                }
                            }
                            .padding(.vertical, 4)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 12)
                }
            }

            VigilSettingsDivider()

            HStack(spacing: 8) {
                Image(systemName: isLlmEnabled ? "slider.horizontal.3" : "cpu")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(isLlmEnabled ? PulsePalette.sky : VigilSettingsTheme.metaText)

                if isLlmEnabled {
                    Text("当前模型：\(activeModelDisplayName) · 仅按需手动触发")
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(1)
                        .truncationMode(.tail)
                } else {
                    Text("当前未启用外部模型 · 仅运行纯本地规则")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Spacer(minLength: 8)

                Button {
                    store.requestOpenSettings(tab: .toolsAndRuntime, dataSourcesSubtab: .models)
                } label: {
                    HStack(spacing: 4) {
                        Text(isLlmEnabled ? "切换模型" : "去配置")
                            .font(VigilSettingsTypography.captionStrong)
                            .lineLimit(1)
                        Image(systemName: "chevron.right")
                            .font(VigilSettingsTypography.captionStrong)
                    }
                    .foregroundStyle(PulsePalette.sky)
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .focusable(false)
                .focusEffectDisabled()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
        )
        .padding(.top, 12)
    }

    // MARK: - 已筛除记录列表

    private var rejectedCandidatesDrawer: some View {
        let records = store.rejectedAssetCandidates

        return VStack(alignment: .leading, spacing: 0) {
            if records.isEmpty {
                Text("当前没有已筛除的记录")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(records) { record in
                        rejectedCandidateRow(record)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
        )
        .padding(.top, 12)
    }

    private func rejectedCandidateRow(_ record: RejectedAtomRecord) -> some View {
        let displayTitle = record.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? record.summary
            : record.title
        let summaryText = record.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let reasonText = record.filteredReason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? record.filteredReasonCode
            : record.filteredReason
        let projectLabel = record.projectName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "全局"
            : record.projectName
        let detectorName = Self.detectorDisplayName(for: record.detectorId)
        let isTraceShown = expandedRejectedIds.contains(record.id)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        Text(projectLabel)
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(VigilSettingsTheme.metaText)

                        if !detectorName.isEmpty {
                            VigilSoftTag(
                                title: detectorName,
                                tint: PulsePalette.sky,
                                fillOpacity: 0.10
                            )
                        }

                        if record.migratedFromLegacy {
                            VigilSoftTag(
                                title: "v2 升级收起",
                                tint: PulsePalette.amber,
                                fillOpacity: 0.12
                            )
                        }
                    }

                    Text(displayTitle)
                        .font(VigilSettingsTypography.rowTitleStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .fixedSize(horizontal: false, vertical: true)

                    if !summaryText.isEmpty && summaryText != displayTitle {
                        Text(summaryText)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if !reasonText.isEmpty {
                        Text("过滤原因：\(reasonText)")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(PulsePalette.warn)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VigilActionButton(
                    title: "恢复此建议",
                    icon: "arrow.uturn.backward",
                    tone: .neutral,
                    compact: true
                ) {
                    store.rescueRejectedCandidate(fingerprint: record.fingerprint)
                }
                .layoutPriority(1)
            }

            if !record.trace.isEmpty {
                VigilDisclosureLink(
                    title: isTraceShown ? "收起过滤原因" : "查看过滤原因（\(record.trace.count)）",
                    isExpanded: isTraceShown
                ) {
                    if isTraceShown {
                        expandedRejectedIds.remove(record.id)
                    } else {
                        expandedRejectedIds.insert(record.id)
                    }
                }
                .monospacedDigit()

                if isTraceShown {
                    GateDecisionTraceListView(steps: record.trace)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }



    // MARK: - 空态卡片

    private var emptyWorkshopSection: some View {
        VigilSettingsSection("暂无待提取规则") {
            VStack(spacing: 10) {
                Image(systemName: "tray.and.arrow.down")
                    .font(.system(size: 22, weight: .medium))
                    .foregroundStyle(PulsePalette.sky)

                Text("当前没有待确认的规则")
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                Text("在灵动岛记下规则或扫描本地会话后，待确认的建议会显示在这里。")
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 420)
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 20)
            .padding(.vertical, 28)
        }
    }

    private var emptyScopeSection: some View {
        VigilSettingsSection("当前分组为空") {
            VStack(spacing: 10) {
                Text("当前项目分组暂无待确认规则")
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                VigilActionButton(
                    title: "查看全部建议（\(store.pendingAssetCount)）",
                    icon: "line.3.horizontal.decrease.circle",
                    tone: .neutral
                ) {
                    store.selectAssetScope("all")
                }
            }
            .frame(maxWidth: .infinity)
            .padding(20)
        }
    }

    private var emptyCapabilitySection: some View {
        VigilSettingsSection("当前类型为空") {
            VStack(spacing: 10) {
                Text("当前能力类型暂无待审阅条目")
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                VigilActionButton(
                    title: "查看全部（\(scopedCandidates.count)）",
                    icon: "square.grid.2x2",
                    tone: .neutral
                ) {
                    selectedCapability = .all
                }
            }
            .frame(maxWidth: .infinity)
            .padding(20)
        }
    }
}

// MARK: - 单张经验候选卡片

struct ExperienceCandidateRow: View {
    private enum VersionSelection: Equatable {
        case original
        case proposal(String)
    }

    private struct ActiveTarget {
        let optionId: String?
        let exportKind: AssetExportKind
        let displayTargetPath: String
        let writeMode: AssetWriteMode
        let draftContent: String
        let previewDiff: String
        let canWrite: Bool
    }

    private struct UserEditedDraft: Equatable {
        var title: String
        var draftContent: String
        var exportKind: AssetExportKind
        var l3Editor: L3RuleEditorState?
    }

    private struct RefineUndoSnapshot {
        let review: AssetAiReview?
        let selectedVersion: VersionSelection
        let isEditing: Bool
        let userEditedDraft: UserEditedDraft?
        let isFromRefine: Bool
    }

    private static let quickRefineChips: [String] = [
        "缩窄作用域",
        "只提醒不阻断",
        "转为拦截规则",
        "转为文本提示",
        "精简内容",
    ]

    let store: PulseStore
    let candidate: AssetCandidate
    let isExpanded: Bool
    var isFresh: Bool = false
    var isGroupedUnderProject: Bool = false
    var groupedProjectName: String? = nil
    let onToggle: () -> Void
    var onDecisionSubmitted: () -> Void = {}

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var selectedOptionId: String?
    @State private var selectedVersion: VersionSelection = .original
    @State private var lastHandledReviewTimestamp: Double?
    @State private var isFromRefine: Bool = false
    @State private var awaitingRefineResponse: Bool = false
    @State private var selectFirstProposalOnNextReview: Bool = false
    @State private var showRefineControls: Bool = false
    @State private var customRefineText: String = ""
    @State private var undoSnapshot: RefineUndoSnapshot?

    @State private var isEditing: Bool = false
    @State private var userEditedDraft: UserEditedDraft?
    @State private var initialEditorBaseline: UserEditedDraft?
    @State private var sandboxSampleText: String = ""
    @State private var isEvidenceExpanded: Bool = false
    @State private var showReviewDetails: Bool = false
    @State private var isCoveredExcerptExpanded: Bool = false

    private var traceExpandAnimation: Animation? {
        reduceMotion ? nil : VigilSettingsMotion.hover
    }

    private var resolvedDetectorLabel: String? {
        guard let raw = candidate.detectorLabel?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    private var resolvedDowngradedReason: String? {
        guard let raw = candidate.downgradedFromL3Reason?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    private var resolvedOverBroadWarning: String? {
        if let primary = candidate.overBroadWarning?.trimmingCharacters(in: .whitespacesAndNewlines),
           !primary.isEmpty {
            return primary
        }
        if let secondary = candidate.shadowReplay?.overBroadWarning?.trimmingCharacters(in: .whitespacesAndNewlines),
           !secondary.isEmpty {
            return secondary
        }
        return nil
    }

    private var review: AssetAiReview? {
        store.aiReview(for: candidate)
    }

    private var isReviewInFlight: Bool {
        store.inFlightAssetReviewIds.contains(candidate.id)
    }

    private var reviewError: String? {
        store.assetReviewErrorByCandidateId[candidate.id]
    }

    private var inFlightAction: AssetDecisionAction? {
        store.inFlightAssetAction(for: candidate.id)
    }

    private var isDecisionInFlight: Bool {
        inFlightAction != nil || store.inFlightAssetIds.contains(candidate.id)
    }

    private var activeTarget: ActiveTarget {
        if let options = candidate.targetOptions, !options.isEmpty {
            let selected = options.first(where: { $0.id == selectedOptionId }) ?? options[0]
            return ActiveTarget(
                optionId: selected.id,
                exportKind: selected.exportKind,
                displayTargetPath: selected.displayTargetPath,
                writeMode: selected.writeMode,
                draftContent: selected.draftContent,
                previewDiff: selected.previewDiff,
                canWrite: selected.canWrite
            )
        }
        return ActiveTarget(
            optionId: nil,
            exportKind: candidate.exportKind,
            displayTargetPath: candidate.displayTargetPath,
            writeMode: candidate.writeMode,
            draftContent: candidate.draftContent,
            previewDiff: candidate.previewDiff,
            canWrite: candidate.canWrite
        )
    }

    private var selectedProposal: AssetReviewProposal? {
        guard case let .proposal(proposalId) = selectedVersion,
              let proposals = review?.proposals else {
            return nil
        }
        return proposals.first(where: { $0.id == proposalId })
    }

    private var effectiveExportKind: AssetExportKind {
        if let edited = userEditedDraft {
            return edited.exportKind
        }
        if let proposal = selectedProposal {
            return proposal.exportKind
        }
        return activeTarget.exportKind
    }

    private var effectiveTitle: String {
        if let edited = userEditedDraft {
            let trimmed = edited.title.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        if let proposal = selectedProposal, !proposal.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return proposal.title
        }
        return candidate.title
    }

    private var effectiveDraftContent: String {
        if let edited = userEditedDraft {
            if edited.exportKind == .l3Hook, let l3 = edited.l3Editor {
                return l3.compiledDraftJson()
            }
            return edited.draftContent
        }
        if let proposal = selectedProposal {
            return proposal.draftContent
        }
        return activeTarget.draftContent
    }

    private var isManagedHandbook: Bool {
        guard effectiveExportKind == .l1Rule else { return false }
        if let optionId = activeTarget.optionId, optionId.hasPrefix("vigil:handbook:") {
            return true
        }
        return activeTarget.displayTargetPath.contains(".vigil/handbook")
    }

    private var exportMeta: (label: String, icon: String, color: Color) {
        if let optionId = activeTarget.optionId, optionId.hasPrefix("rulebook:") {
            return ("领域手册", "book.closed", PulsePalette.sky)
        }
        switch effectiveExportKind {
        case .l1Rule:
            if isManagedHandbook {
                return ("文本提示", "book.closed", PulsePalette.emerald)
            }
            if activeTarget.displayTargetPath.uppercased().contains("CLAUDE.MD") {
                return ("CLAUDE.md 规则", "doc.text", PulsePalette.emerald)
            }
            if activeTarget.displayTargetPath.uppercased().contains("AGENTS.MD") {
                return ("团队仓 AGENTS.md", "doc.text", PulsePalette.emerald)
            }
            return ("文本提示", "book.closed", PulsePalette.emerald)
        case .featureBrief:
            return ("需求活手册", "doc.richtext", PulsePalette.warn)
        case .l2Skill:
            return ("工作流 Skill", "terminal", PulsePalette.sky)
        case .l3Hook:
            return l3HookExportMeta()
        }
    }

    private func l3HookExportMeta() -> (label: String, icon: String, color: Color) {
        let draft = effectiveDraftContent
        if let data = draft.data(using: .utf8),
           let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let kind = dict["kind"] as? String {
            let rule = dict["rule"] as? [String: Any]
            switch kind {
            case "codeRule":
                if (rule?["protectPath"] as? Bool) == true {
                    return ("路径保护规则", "shield.lefthalf.filled", PulsePalette.coral)
                }
                return ("代码规范拦截", "shield.lefthalf.filled", PulsePalette.coral)
            case "deliveryContract":
                return ("提交前检查", "shield.lefthalf.filled", PulsePalette.amber)
            case "commandGuard":
                return ("命令拦截规则", "shield.lefthalf.filled", PulsePalette.coral)
            default:
                break
            }
        }

        let combined = "\(activeTarget.previewDiff)\n\(draft)"
        if combined.contains("路径保护")
            || combined.range(of: #""protectPath"\s*:\s*true"#, options: .regularExpression) != nil {
            return ("路径保护规则", "shield.lefthalf.filled", PulsePalette.coral)
        }
        if combined.contains("codeRule") || combined.contains("代码规则") || combined.contains("代码红线") || combined.contains("forbidPattern") {
            return ("代码规范拦截", "shield.lefthalf.filled", PulsePalette.coral)
        }
        if combined.contains("deliveryContract") || combined.contains("交付") || combined.contains("requireVerify") {
            return ("提交前检查", "shield.lefthalf.filled", PulsePalette.amber)
        }
        return ("命令拦截规则", "shield.lefthalf.filled", PulsePalette.coral)
    }

    private var isGlobalCandidate: Bool {
        candidate.scope == "global" || candidate.projectName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var compactScopeLabel: String {
        isGlobalCandidate ? "全局" : candidate.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var collapsedOrExpandedTitle: String {
        if !isExpanded && isGroupedUnderProject {
            return ExperienceDistillView.displayTitle(
                effectiveTitle,
                strippingProjectPrefix: groupedProjectName
            )
        }
        return effectiveTitle
    }

    private var rowTypeBadge: (title: String, color: Color) {
        switch effectiveExportKind {
        case .l3Hook:
            return ("拦截规则", PulsePalette.coral)
        case .l2Skill:
            return ("工作流 Skill", PulsePalette.sky)
        case .l1Rule, .featureBrief:
            return ("文本提示", PulsePalette.emerald)
        }
    }

    private var frequencyLabel: String {
        if candidate.distinctSessionCount > 1 {
            return "跨 \(candidate.distinctSessionCount) 会话 · \(candidate.hitCount) 次"
        }
        return "\(candidate.hitCount) 次澄清 · \(Int((candidate.confidence * 100).rounded()))%"
    }

    private var headerMetadataLabel: String {
        if let latestDate = candidate.evidences.compactMap({ formattedEvidenceDate($0.timestamp) }).first {
            return "\(latestDate) · \(frequencyLabel)"
        }
        return frequencyLabel
    }

    private func normalizedComparisonText(_ raw: String) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        for prefix in ["+", "拦截规则：", "拦截规则:", "固化步骤：", "固化步骤:", "修复建议：", "修复建议:"] {
            if text.hasPrefix(prefix) {
                text = String(text.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return text
            .replacingOccurrences(of: "“", with: "")
            .replacingOccurrences(of: "”", with: "")
            .replacingOccurrences(of: "\"", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
    }

    /// 过滤掉与卡片标题或下方「拦截规则/预览正文」完全重复的原话引用，避免视觉复读。
    private var distinctEvidenceQuotes: [AssetEvidenceSnippet] {
        let normalizedTitle = normalizedComparisonText(effectiveTitle)
        let normalizedPreviewLines = previewLines.map { normalizedComparisonText($0) }.filter { !$0.isEmpty }
        var seen: Set<String> = []
        var result: [AssetEvidenceSnippet] = []

        for ev in candidate.evidences.prefix(2) {
            let norm = normalizedComparisonText(ev.quote)
            guard !norm.isEmpty else { continue }
            guard seen.insert(norm).inserted else { continue }

            let matchesTitle = !normalizedTitle.isEmpty && (norm == normalizedTitle || normalizedTitle.contains(norm))
            let matchesPreview = normalizedPreviewLines.contains { line in
                line == norm || line.contains(norm) || (line.count >= 6 && norm.contains(line))
            }
            if !matchesTitle && !matchesPreview {
                result.append(ev)
            }
        }
        return result
    }

    private func verdictStyle(_ verdict: AssetReviewVerdict) -> (badge: String, title: String, color: Color) {
        switch verdict {
        case .promote:
            return ("建议开启", "建议开启", PulsePalette.emerald)
        case .narrowScope:
            return ("建议收窄再开", "建议收窄再开", PulsePalette.warn)
        case .redundant:
            return ("已有覆盖", "已有覆盖", PulsePalette.secondaryText)
        case .lowValue:
            return ("建议忽略", "建议忽略", PulsePalette.coral)
        }
    }

    private var previewLines: [String] {
        let draft = effectiveDraftContent
        let isUsingOriginalUnedited = (userEditedDraft == nil && selectedProposal == nil)

        if effectiveExportKind == .l3Hook {
            if isUsingOriginalUnedited {
                let isPrimaryTarget = activeTarget.optionId == nil
                    || (activeTarget.previewDiff == candidate.previewDiff
                        && activeTarget.draftContent == candidate.draftContent)
                if isPrimaryTarget, !candidate.precomputedL3HookLines.isEmpty {
                    return candidate.precomputedL3HookLines
                }
                let formatted = AssetCandidate.formatL3HookPreviewLines(
                    previewDiff: activeTarget.previewDiff,
                    draftContent: draft
                )
                if !formatted.isEmpty { return formatted }
            } else {
                let formatted = AssetCandidate.formatL3HookPreviewLines(
                    previewDiff: "",
                    draftContent: draft
                )
                if !formatted.isEmpty { return formatted }
            }
        }

        if isUsingOriginalUnedited {
            let isPrimaryTarget = activeTarget.optionId == nil
                || (activeTarget.previewDiff == candidate.previewDiff
                    && activeTarget.draftContent == candidate.draftContent)
            if isPrimaryTarget, !candidate.precomputedCleanedDiffLines.isEmpty {
                return candidate.precomputedCleanedDiffLines
            }
            let raw = activeTarget.previewDiff.isEmpty ? draft : activeTarget.previewDiff
            return cleanDiffLines(raw)
        }

        return cleanDiffLines(draft)
    }

    private func cleanDiffLines(_ raw: String) -> [String] {
        guard !raw.isEmpty else { return [] }
        return raw.components(separatedBy: .newlines).compactMap { line in
            if let markerRange = line.range(of: "<!--"),
               line[markerRange.lowerBound...].contains("smartflow-asset:") {
                let head = String(line[..<markerRange.lowerBound]).trimmingCharacters(in: .whitespaces)
                if head.isEmpty || head == "+" || head == "-" { return nil }
                return head
            }
            return line
        }
    }

    private var currentOverrideDraft: AssetOverrideDraft? {
        if let edited = userEditedDraft {
            let content = effectiveDraftContent
            let trimmedTitle = edited.title.trimmingCharacters(in: .whitespacesAndNewlines)
            return AssetOverrideDraft(
                title: trimmedTitle.isEmpty ? nil : trimmedTitle,
                draftContent: content,
                exportKind: edited.exportKind,
                origin: "user_edited"
            )
        }
        if let proposal = selectedProposal {
            return AssetOverrideDraft(
                title: proposal.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : proposal.title,
                draftContent: proposal.draftContent,
                exportKind: proposal.exportKind,
                origin: isFromRefine ? "ai_refined" : "ai_proposal"
            )
        }
        return nil
    }

    private var isProjectGitRepoTarget: Bool {
        guard activeTarget.canWrite else { return false }
        let path = activeTarget.displayTargetPath
        return !path.contains(".vigil/") && !path.hasPrefix("~/")
    }

    private var primaryCtaTitle: String {
        if isProjectGitRepoTarget {
            return "写入项目仓库（将改动 Git）"
        }
        if currentOverrideDraft != nil {
            switch effectiveExportKind {
            case .l3Hook:
                return "启用修订版拦截规则"
            case .l2Skill:
                return "启用修订版 Skill"
            case .l1Rule, .featureBrief:
                return "启用修订版文本提示"
            }
        }
        switch effectiveExportKind {
        case .l3Hook:
            return "启用拦截规则"
        case .l2Skill:
            return "启用为 Skill"
        case .l1Rule, .featureBrief:
            return "启用文本提示"
        }
    }

    private var isSemanticCandidate: Bool {
        candidate.detectorId == "semantic_correction"
    }

    private var collapsedOriginTailText: String? {
        if isSemanticCandidate {
            return "· AI 提取"
        }
        let hasDetectorId = !(candidate.detectorId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        if hasDetectorId || resolvedDetectorLabel != nil {
            return "· 本地提取"
        }
        return nil
    }

    private var expandedOriginLineText: String {
        if isSemanticCandidate {
            if let model = candidate.originModel?.trimmingCharacters(in: .whitespacesAndNewlines),
               !model.isEmpty {
                return "来源：AI 提取（\(model)）"
            }
            return "来源：AI 提取"
        }
        let fallbackLabel = candidate.detectorId.flatMap { rawId -> String? in
            let mapped = ExperienceDistillView.detectorDisplayName(for: rawId).trimmingCharacters(in: .whitespacesAndNewlines)
            return mapped.isEmpty ? nil : mapped
        }
        if let detectorLabel = resolvedDetectorLabel ?? fallbackLabel {
            return "来源：本地提取（\(detectorLabel)）"
        }
        return "来源：本地提取"
    }

    private var hasEvidenceDetails: Bool {
        !distinctEvidenceQuotes.isEmpty
            || (candidate.shadowReplay.map(shouldShowShadowReplayBlock) ?? false)
            || !(candidate.originModel?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    // MARK: - Body

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            headerSection

            if isExpanded {
                VigilSettingsDivider()

                VStack(alignment: .leading, spacing: 12) {
                    if let downgradeReason = resolvedDowngradedReason {
                        downgradedFromL3Banner(downgradeReason)
                    }

                    if let warning = resolvedOverBroadWarning {
                        overBroadWarningBanner(warning)
                    }

                    if let briefSummary = ExperienceDistillView.expandedBriefSummary(for: candidate) {
                        Text(briefSummary)
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    VigilDisclosureRow(
                        title: "查看详情与试测",
                        summary: (review != nil ? "含 AI 解读" : (hasEvidenceDetails ? "含回放与依据" : "规则预览与编辑")),
                        defaultExpanded: false
                    ) {
                        VStack(alignment: .leading, spacing: 12) {
                            targetAndPreviewBlock

                            if review != nil || isReviewInFlight || reviewError != nil {
                                aiReviewClinicBlock
                            }

                            if hasEvidenceDetails {
                                collapsibleEvidenceBlock
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                    }
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .fill(VigilSettingsTheme.insetSurface)
                    )

                    bottomActionBar
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            ZStack {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(VigilSettingsTheme.groupBackground)
                if isFresh {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(PulsePalette.sky.opacity(0.045))
                }
            }
        )
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(
                    isFresh
                        ? PulsePalette.sky.opacity(isExpanded ? 0.44 : 0.30)
                        : (isExpanded ? Color.white.opacity(0.14) : VigilSettingsTheme.groupBorder),
                    lineWidth: 1
                )
        )
        .onAppear {
            syncReviewSelectionIfNeeded(initial: true)
        }
        .onChange(of: review) { _, _ in
            syncReviewSelectionIfNeeded(initial: false)
        }
    }

    private func syncReviewSelectionIfNeeded(initial: Bool) {
        guard let review else {
            lastHandledReviewTimestamp = nil
            return
        }
        if lastHandledReviewTimestamp == nil || review.reviewedAt != lastHandledReviewTimestamp {
            lastHandledReviewTimestamp = review.reviewedAt
            let shouldSelectProposal: Bool
            if awaitingRefineResponse {
                awaitingRefineResponse = false
                isFromRefine = true
                shouldSelectProposal = true
            } else {
                if !initial {
                    isFromRefine = false
                }
                shouldSelectProposal = selectFirstProposalOnNextReview
            }
            selectFirstProposalOnNextReview = false
            if shouldSelectProposal, let firstProposal = review.proposals.first {
                selectedVersion = .proposal(firstProposal.id)
                userEditedDraft = nil
                initialEditorBaseline = nil
                isEditing = false
                if let targetOpt = firstProposal.targetOptionId,
                   candidate.targetOptions?.contains(where: { $0.id == targetOpt }) == true {
                    selectedOptionId = targetOpt
                }
            }
        }
    }

    // MARK: - 卡片标题栏（折叠态单行扫描清单）

    private var headerSection: some View {
        Button(action: onToggle) {
            HStack(alignment: isExpanded ? .top : .center, spacing: 8) {
                if isFresh {
                    VigilSoftTag(
                        title: "新",
                        tint: PulsePalette.sky,
                        fillOpacity: 0.22
                    )
                }

                VigilSoftTag(
                    title: rowTypeBadge.title,
                    tint: rowTypeBadge.color,
                    fillOpacity: 0.14
                )

                Text(collapsedOrExpandedTitle)
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .foregroundStyle(VigilSettingsTheme.cardTitle)
                    .lineLimit(isExpanded ? nil : 1)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: isExpanded)
                    .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 8) {
                    if !isExpanded,
                       let replay = candidate.shadowReplay,
                       let badge = Self.collapsedReplayBadge(for: replay, exportKind: effectiveExportKind) {
                        VigilSoftTag(
                            title: badge.title,
                            tint: badge.tint,
                            fillOpacity: 0.12
                        )
                        .monospacedDigit()
                    }

                    if !isGroupedUnderProject {
                        VigilSoftTag(
                            title: compactScopeLabel,
                            tint: isGlobalCandidate ? VigilSettingsTheme.metaText : PulsePalette.sky,
                            fillOpacity: 0.10,
                            icon: isGlobalCandidate ? "globe" : "folder"
                        )
                    }

                    if isFresh,
                       let freshTimestamp = ExperienceDistillView.formatFreshTimestamp(candidate.latestAt) {
                        Text(freshTimestamp)
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.sky.opacity(0.88))
                            .lineLimit(1)
                    }

                    Image(systemName: "chevron.right")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(PulsePalette.secondaryText)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isExpanded)
                        .frame(width: 12, alignment: .center)
                }
                .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    // MARK: - 块 2：按需折叠的来源与依据

    private var collapsibleEvidenceBlock: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                isEvidenceExpanded.toggle()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "chevron.right")
                        .font(VigilSettingsTypography.captionMedium)
                        .rotationEffect(.degrees(isEvidenceExpanded ? 90 : 0))
                        .animation(traceExpandAnimation, value: isEvidenceExpanded)
                    Text("查看来源依据（\(headerMetadataLabel)）")
                        .font(VigilSettingsTypography.captionMedium)
                        .monospacedDigit()
                    if let originTail = collapsedOriginTailText {
                        Text(originTail)
                            .font(VigilSettingsTypography.caption)
                    }
                    Spacer(minLength: 0)
                }
                .foregroundStyle(VigilSettingsTheme.metaText)
                .padding(.vertical, 2)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            if isEvidenceExpanded {
                VStack(alignment: .leading, spacing: 8) {
                    Text(expandedOriginLineText)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    if !distinctEvidenceQuotes.isEmpty {
                        evidenceBlock
                    }

                    if let replay = candidate.shadowReplay, shouldShowShadowReplayBlock(replay) {
                        shadowReplayBlock(replay)
                    }
                }
            }
        }
    }

    private var evidenceBlock: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(distinctEvidenceQuotes) { ev in
                VStack(alignment: .leading, spacing: 3) {
                    Text("“\(ev.quote)”")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)

                    if let dateText = formattedEvidenceDate(ev.timestamp) {
                        Text(dateText)
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(VigilSettingsTheme.insetSurface)
                )
            }
        }
    }

    // MARK: - 白盒透明化提示与过闸轨迹

    private func downgradedFromL3Banner(_ reason: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "arrow.down.forward.circle")
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(PulsePalette.sky)
                .padding(.top, 2)

            Text("已从拦截规则转为文本提示：\(reason)")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(PulsePalette.sky.opacity(0.08))
        )
    }

    private func overBroadWarningBanner(_ warning: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(PulsePalette.coral)
                .padding(.top, 2)

            Text("规则偏宽提醒：\(warning)（建议先点击「微调」收窄后再启用）")
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(PulsePalette.coral)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(PulsePalette.coral.opacity(0.10))
        )
    }

    // MARK: - 30 天历史回放验证

    private func isHonestEmptyObservation(_ replay: AssetShadowReplaySummary) -> Bool {
        replay.verified == false && replay.matchedFailureCount == 0
    }

    static func aiReviewButtonTitle(for exportKind: AssetExportKind, isLoading: Bool, hasReview: Bool) -> String {
        if exportKind == .l2Skill {
            if isLoading {
                return "润色中…"
            }
            return hasReview ? "重新润色" : "AI 润色"
        }
        if isLoading {
            return "AI 解读中…"
        }
        return hasReview ? "重新解读" : "AI 解读"
    }

    static func aiReviewButtonTooltip(for exportKind: AssetExportKind, hasReview: Bool) -> String {
        if exportKind == .l2Skill {
            return hasReview
                ? "按需调用模型重新润色这条工作流 Skill 的触发条件、适用场景与失败排查说明（不会改动命令步骤，会消耗少量 Token）"
                : "按需调用模型润色这条工作流 Skill 的触发条件、适用场景与失败排查说明（不会改动命令步骤，不自动消耗 Token）"
        }
        return hasReview
            ? "点击后将调用你配置的外部大模型 API 重新解读，会消耗少量 Token"
            : "AI 解读这条规则的来龙去脉、适用边界与误报风险"
    }

    static func aiReviewRetryButtonTitle(for exportKind: AssetExportKind) -> String {
        exportKind == .l2Skill ? "重试 AI 润色" : "重试 AI 解读"
    }

    static func collapsedReplayBadge(
        for replay: AssetShadowReplaySummary,
        exportKind: AssetExportKind
    ) -> (title: String, tint: Color)? {
        guard replay.matchedFailureCount > 0 else { return nil }
        switch exportKind {
        case .l3Hook:
            return ("可拦 \(replay.matchedFailureCount) 次", PulsePalette.emerald)
        case .l2Skill:
            return ("历史出现 \(replay.matchedFailureCount) 次", PulsePalette.sky)
        case .l1Rule, .featureBrief:
            return nil
        }
    }

    static func shouldShowCollapsedReplayBadge(
        _ replay: AssetShadowReplaySummary,
        exportKind: AssetExportKind = .l3Hook
    ) -> Bool {
        collapsedReplayBadge(for: replay, exportKind: exportKind) != nil
    }

    private func shouldShowShadowReplayBlock(_ replay: AssetShadowReplaySummary) -> Bool {
        guard effectiveExportKind == .l3Hook else { return false }
        return replay.matchedFailureCount > 0
            || replay.potentialFalsePositiveCount > 0
            || !replay.sampleMatches.isEmpty
            || !replay.sampleFalsePositives.isEmpty
            || !(replay.overBroadWarning?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    private func shadowReplayAccentColor(_ replay: AssetShadowReplaySummary) -> Color {
        if isHonestEmptyObservation(replay) {
            return PulsePalette.secondaryText
        }
        switch replay.confidenceLevel {
        case "high":
            return PulsePalette.emerald
        case "noisy":
            return PulsePalette.amber
        case "medium":
            return PulsePalette.sky
        default:
            return PulsePalette.secondaryText
        }
    }

    private func shadowReplayBlock(_ replay: AssetShadowReplaySummary) -> some View {
        let tint = shadowReplayAccentColor(replay)
        let windowDays = replay.windowDays > 0 ? replay.windowDays : 30
        let headline = replay.headline.trimmingCharacters(in: .whitespacesAndNewlines)
        let honestEmpty = isHonestEmptyObservation(replay)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                HStack(spacing: 4) {
                    Image(systemName: "clock.arrow.circlepath")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(tint)
                    Text("近 \(windowDays) 天历史命令实测")
                        .font(VigilSettingsTypography.subsectionTitle)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.subsectionTitle)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }

                Spacer(minLength: 8)
            }

            if honestEmpty {
                Text("历史暂无同类命令 · 启用后进入观察期")
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
            } else if !headline.isEmpty {
                Text(headline)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !replay.sampleMatches.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(replay.sampleMatches.prefix(2).enumerated()), id: \.offset) { _, sample in
                        HStack(spacing: 6) {
                            Circle()
                                .fill(tint.opacity(0.85))
                                .frame(width: 4, height: 4)
                            Text(sample)
                                .font(VigilSettingsTypography.code)
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                }
                .padding(.leading, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            if !replay.sampleFalsePositives.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("潜在误伤样本（请确认是否会误杀日常命令）：")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(PulsePalette.coral)

                    ForEach(Array(replay.sampleFalsePositives.prefix(3).enumerated()), id: \.offset) { _, fpSample in
                        HStack(alignment: .top, spacing: 6) {
                            Circle()
                                .fill(PulsePalette.coral.opacity(0.90))
                                .frame(width: 4, height: 4)
                                .padding(.top, 5)
                            Text(fpSample)
                                .font(VigilSettingsTypography.code)
                                .foregroundStyle(PulsePalette.coral)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(.leading, 4)
                .padding(.top, 2)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    // MARK: - AI 解读（来龙去脉与边界评估）

    @ViewBuilder
    private var aiReviewClinicBlock: some View {
        if let review {
            let style = verdictStyle(review.verdict)
            let trimmedAdvice = review.adoptionAdvice?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let trimmedSummary = review.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            let conclusionText = trimmedAdvice.isEmpty ? trimmedSummary : trimmedAdvice
            let whyDistilledText = review.whyDistilled?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let applicabilityText = review.applicability?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

            VStack(alignment: .leading, spacing: 10) {
                // 解读结论头行
                HStack(alignment: .center, spacing: 6) {
                    VigilSoftTag(
                        title: style.title,
                        tint: style.color,
                        fillOpacity: 0.14,
                        icon: verdictIcon(review.verdict)
                    )

                    if !review.modelId.isEmpty {
                        Text(review.modelId)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    Spacer(minLength: 8)

                    if isReviewInFlight {
                        HStack(spacing: 6) {
                            ProgressView()
                                .controlSize(.small)
                            Text(Self.aiReviewButtonTitle(for: effectiveExportKind, isLoading: true, hasReview: true))
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(PulsePalette.secondaryText)
                        }
                    } else {
                        VigilGhostLinkButton(
                            title: Self.aiReviewButtonTitle(for: effectiveExportKind, isLoading: false, hasReview: true),
                            icon: "arrow.clockwise"
                        ) {
                            awaitingRefineResponse = false
                            selectFirstProposalOnNextReview = false
                            store.requestAssetAiReview(candidateId: candidate.id, force: true)
                        }
                        .help(Self.aiReviewButtonTooltip(for: effectiveExportKind, hasReview: true))
                    }
                }

                if let reviewError {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(VigilSettingsTypography.captionStrong)
                        Text(reviewError)
                            .font(VigilSettingsTypography.captionMedium)
                    }
                    .foregroundStyle(PulsePalette.warn)
                }

                let hasSecondaryReviewDetails = !whyDistilledText.isEmpty
                    || !applicabilityText.isEmpty
                    || !review.risks.isEmpty
                    || review.coveredBy != nil

                VStack(alignment: .leading, spacing: 7) {
                    if !conclusionText.isEmpty {
                        interpretationRow(label: "结论建议", text: conclusionText, emphasized: true)
                    }

                    if hasSecondaryReviewDetails {
                        if !conclusionText.isEmpty {
                            VigilDisclosureLink(
                                title: showReviewDetails ? "收起详细评估" : "展开详细评估",
                                isExpanded: showReviewDetails
                            ) {
                                showReviewDetails.toggle()
                            }
                        }

                        if showReviewDetails || conclusionText.isEmpty {
                            if !whyDistilledText.isEmpty {
                                interpretationRow(label: "提取依据", text: whyDistilledText)
                            }

                            if !applicabilityText.isEmpty {
                                interpretationRow(label: "适用边界", text: applicabilityText)
                            }

                            if !review.risks.isEmpty {
                                HStack(alignment: .top, spacing: 8) {
                                    Text("潜在误伤")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .foregroundStyle(VigilSettingsTheme.metaText)
                                        .frame(width: 68, alignment: .leading)
                                        .padding(.top, 1)

                                    VStack(alignment: .leading, spacing: 3) {
                                        ForEach(Array(review.risks.enumerated()), id: \.offset) { _, risk in
                                            HStack(alignment: .top, spacing: 5) {
                                                Text("·")
                                                    .font(VigilSettingsTypography.captionStrong)
                                                    .foregroundStyle(PulsePalette.warn)
                                                Text(risk)
                                                    .font(VigilSettingsTypography.caption)
                                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                                    .fixedSize(horizontal: false, vertical: true)
                                            }
                                        }
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }

                            if let coveredBy = review.coveredBy {
                                HStack(alignment: .top, spacing: 8) {
                                    Text("已有规则覆盖")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .foregroundStyle(VigilSettingsTheme.metaText)
                                        .frame(width: 68, alignment: .leading)
                                        .padding(.top, 1)

                                    VStack(alignment: .leading, spacing: 4) {
                                        HStack(spacing: 5) {
                                            Image(systemName: "doc.on.doc")
                                                .font(VigilSettingsTypography.captionStrong)
                                                .foregroundStyle(PulsePalette.secondaryText)
                                            Text(coveredBy.filePath)
                                                .font(VigilSettingsTypography.codeMedium)
                                                .foregroundStyle(PulsePalette.secondaryText)
                                                .lineLimit(1)
                                                .truncationMode(.middle)
                                                .help(coveredBy.filePath)
                                        }
                                        if !coveredBy.excerpt.isEmpty {
                                            let isExcerptLong = coveredBy.excerpt.count > 120
                                                || coveredBy.excerpt.split(separator: "\n", omittingEmptySubsequences: false).count > 3
                                            VStack(alignment: .leading, spacing: 4) {
                                                Text(coveredBy.excerpt)
                                                    .font(VigilSettingsTypography.code)
                                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                                    .lineLimit(isCoveredExcerptExpanded ? nil : 3)
                                                    .fixedSize(horizontal: false, vertical: true)
                                                    .textSelection(.enabled)
                                                    .padding(8)
                                                    .frame(maxWidth: .infinity, alignment: .leading)
                                                    .background(
                                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                                            .fill(VigilSettingsTheme.codeSurface)
                                                    )

                                                if isExcerptLong {
                                                    Button {
                                                        withAnimation(traceExpandAnimation) {
                                                            isCoveredExcerptExpanded.toggle()
                                                        }
                                                    } label: {
                                                        HStack(spacing: 3) {
                                                            Text(isCoveredExcerptExpanded ? "收起片段" : "展开完整片段")
                                                            Image(systemName: isCoveredExcerptExpanded ? "chevron.up" : "chevron.down")
                                                                .font(VigilSettingsTypography.captionStrong)
                                                        }
                                                        .font(VigilSettingsTypography.caption)
                                                        .foregroundStyle(PulsePalette.sky.opacity(0.88))
                                                    }
                                                    .buttonStyle(.plain)
                                                    .focusable(false)
                                                    .focusEffectDisabled()
                                                }
                                            }
                                        }
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }
                    }
                }

                // 路径 ①：优化版对比（仅当存在优化建议时显示）
                if !review.proposals.isEmpty {
                    versionCompareBar(proposals: review.proposals)
                }

                // 路径 ②：按需展开的改写面板
                VStack(alignment: .leading, spacing: 8) {
                    Button {
                        showRefineControls.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Text(showRefineControls ? "收起改写" : "按你的想法改写")
                                .font(VigilSettingsTypography.captionMedium)
                            Image(systemName: "chevron.right")
                                .font(VigilSettingsTypography.captionStrong)
                                .rotationEffect(.degrees(showRefineControls ? 90 : 0))
                                .animation(traceExpandAnimation, value: showRefineControls)
                        }
                        .foregroundStyle(showRefineControls ? PulsePalette.sky : VigilSettingsTheme.metaText)
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()

                    if showRefineControls {
                        refineClinicSection
                    }
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(VigilSettingsTheme.insetSurface)
            )
        } else if isReviewInFlight || reviewError != nil {
            HStack(alignment: .center, spacing: 12) {
                if isReviewInFlight {
                    HStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                        Text(Self.aiReviewButtonTitle(for: effectiveExportKind, isLoading: true, hasReview: false))
                            .font(VigilSettingsTypography.control)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                    }
                } else if let reviewError {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(VigilSettingsTypography.controlStrong)
                            .foregroundStyle(PulsePalette.warn)
                        Text(reviewError)
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(PulsePalette.warn)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }

                Spacer(minLength: 10)

                if reviewError != nil && !isReviewInFlight {
                    VigilActionButton(
                        title: Self.aiReviewRetryButtonTitle(for: effectiveExportKind),
                        icon: "arrow.clockwise",
                        tone: .neutral
                    ) {
                        awaitingRefineResponse = false
                        selectFirstProposalOnNextReview = false
                        store.requestAssetAiReview(candidateId: candidate.id, force: true)
                    }
                    .help(Self.aiReviewButtonTooltip(for: effectiveExportKind, hasReview: true))
                    .disabled(isDecisionInFlight)
                    .opacity(isDecisionInFlight ? 0.6 : 1.0)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(VigilSettingsTheme.insetSurface)
            )
        }
    }

    private func interpretationRow(label: String, text: String, emphasized: Bool = false) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text(label)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .frame(width: 68, alignment: .leading)
                .padding(.top, 1)

            Text(text)
                .font(VigilSettingsTypography.body)
                .foregroundStyle(emphasized ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.rowTitleMuted)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func verdictIcon(_ verdict: AssetReviewVerdict) -> String {
        switch verdict {
        case .promote: return "checkmark.seal.fill"
        case .narrowScope: return "scope"
        case .redundant: return "tray.2"
        case .lowValue: return "exclamationmark.octagon"
        }
    }

    private func versionCompareBar(proposals: [AssetReviewProposal]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("优化版对比")
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.metaText)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    VigilFilterPill(
                        title: "原始草案",
                        isSelected: selectedVersion == .original && userEditedDraft == nil
                    ) {
                        selectedVersion = .original
                        userEditedDraft = nil
                        initialEditorBaseline = nil
                        isEditing = false
                    }

                    ForEach(proposals) { proposal in
                        let isSelected = selectedVersion == .proposal(proposal.id) && userEditedDraft == nil
                        VigilFilterPill(title: proposal.label, isSelected: isSelected) {
                            selectedVersion = .proposal(proposal.id)
                            userEditedDraft = nil
                            initialEditorBaseline = nil
                            isEditing = false
                            if let targetOpt = proposal.targetOptionId,
                               candidate.targetOptions?.contains(where: { $0.id == targetOpt }) == true {
                                selectedOptionId = targetOpt
                            }
                        }
                    }
                }
                .padding(.vertical, 1)
            }

            if let examples = selectedProposal?.previewExamples, !examples.isEmpty, !isEditing {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(examples) { ex in
                        let isBlock = ex.outcome == "block"
                        HStack(alignment: .top, spacing: 6) {
                            Image(systemName: isBlock ? "xmark.circle.fill" : "checkmark.circle.fill")
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(isBlock ? PulsePalette.coral : PulsePalette.emerald)
                                .padding(.top, 2)
                            Text(isBlock ? "会拦截：" : "会放行：")
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(isBlock ? PulsePalette.coral : PulsePalette.emerald)
                            Text(ex.input)
                                .font(VigilSettingsTypography.code)
                                .foregroundStyle(VigilSettingsTheme.bodyEmphasis)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(VigilSettingsTheme.codeSurface)
                )
            }
        }
    }

    private var refineClinicSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(Self.quickRefineChips, id: \.self) { chip in
                        Button {
                            triggerRefine(instruction: chip)
                        } label: {
                            Text(chip)
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .fill(Color.white.opacity(0.07))
                                )
                                .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .help("点击后将调用你配置的外部大模型 API 按此要求改写，会消耗少量 Token")
                        .disabled(isReviewInFlight || isDecisionInFlight)
                        .opacity((isReviewInFlight || isDecisionInFlight) ? 0.55 : 1.0)
                    }
                }
                .padding(.vertical, 1)
            }

            HStack(spacing: 8) {
                TextField("输入你的修改要求，例如：只拦截 Java Util，放行单测…", text: $customRefineText)
                    .textFieldStyle(.plain)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(PulsePalette.primaryText)
                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.control)
                    .onSubmit {
                        submitCustomRefine()
                    }
                    .disabled(isReviewInFlight || isDecisionInFlight)

                VigilActionButton(
                    title: "重写",
                    icon: "arrow.triangle.2.circlepath",
                    tone: .neutral
                ) {
                    submitCustomRefine()
                }
                .help("点击后将调用你配置的外部大模型 API 按此要求改写，会消耗少量 Token")
                .disabled(
                    isReviewInFlight
                        || isDecisionInFlight
                        || customRefineText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                )
                .opacity(
                    (isReviewInFlight
                        || isDecisionInFlight
                        || customRefineText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) ? 0.55 : 1.0
                )

                if undoSnapshot != nil {
                    VigilActionButton(
                        title: "撤销回上一版",
                        icon: "arrow.uturn.backward",
                        tone: .neutral
                    ) {
                        performUndoRefine()
                    }
                    .disabled(isReviewInFlight || isDecisionInFlight)
                }
            }
        }
    }

    private func submitCustomRefine() {
        let trimmed = customRefineText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        triggerRefine(instruction: trimmed)
        customRefineText = ""
    }

    private func triggerRefine(instruction: String) {
        undoSnapshot = RefineUndoSnapshot(
            review: review,
            selectedVersion: selectedVersion,
            isEditing: isEditing,
            userEditedDraft: userEditedDraft,
            isFromRefine: isFromRefine
        )
        awaitingRefineResponse = true
        selectFirstProposalOnNextReview = true
        store.requestAssetAiRefine(
            candidateId: candidate.id,
            instruction: instruction,
            currentTitle: effectiveTitle,
            currentDraft: effectiveDraftContent,
            currentExportKind: effectiveExportKind
        )
    }

    private func performUndoRefine() {
        guard let snapshot = undoSnapshot else { return }
        undoSnapshot = nil
        awaitingRefineResponse = false
        selectFirstProposalOnNextReview = false
        selectedVersion = snapshot.selectedVersion
        isEditing = snapshot.isEditing
        userEditedDraft = snapshot.userEditedDraft
        isFromRefine = snapshot.isFromRefine
        lastHandledReviewTimestamp = snapshot.review?.reviewedAt
        store.restoreAssetAiReview(snapshot.review, for: candidate.id)
    }

    // MARK: - 块 3：写入目标 + 预览 / 路径 ③ 白话结构化轻编辑

    private var targetSummaryText: String {
        let path = activeTarget.displayTargetPath.trimmingCharacters(in: .whitespacesAndNewlines)
        if let options = candidate.targetOptions,
           let selected = options.first(where: { $0.id == activeTarget.optionId }) ?? options.first {
            return path.isEmpty ? selected.label : "\(selected.label) · \(path)"
        }
        if !activeTarget.canWrite {
            return path.isEmpty ? "仅可复制" : "仅可复制 · \(path)"
        }
        if path.contains(".vigil/") {
            let prefix = candidate.scope == "global" ? "全局规范" : "项目规范"
            return "\(prefix) · \(path)"
        }
        return path.isEmpty ? exportMeta.label : path
    }

    private var expandedScopeBanner: some View {
        let trimmedProject = candidate.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        let isProjectScoped = candidate.scope != "global" && !trimmedProject.isEmpty

        return HStack(spacing: 6) {
            Image(systemName: isProjectScoped ? "folder.fill" : "globe")
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(isProjectScoped ? PulsePalette.sky : VigilSettingsTheme.metaText)

            Text(isProjectScoped ? "仅在 \(trimmedProject) 生效" : "全局通用")
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(isProjectScoped ? PulsePalette.sky : VigilSettingsTheme.rowTitleMuted)
                .lineLimit(1)

            Text(isProjectScoped ? "· 项目隔离，不污染其他项目" : "· 启用后对本机所有项目生效")
                .font(VigilSettingsTypography.caption)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(1)
                .truncationMode(.tail)

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(isProjectScoped ? PulsePalette.sky.opacity(0.07) : Color.white.opacity(0.035))
        )
    }

    private var targetAndPreviewBlock: some View {
        VStack(alignment: .leading, spacing: 8) {
            expandedScopeBanner

            HStack(alignment: .center, spacing: 6) {
                Text("规则内容")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .fixedSize(horizontal: true, vertical: false)

                if let options = candidate.targetOptions, options.count > 1 {
                    Menu {
                        ForEach(options) { option in
                            Button {
                                selectedOptionId = option.id
                                if selectedVersion == .original {
                                    userEditedDraft = nil
                                    initialEditorBaseline = nil
                                    isEditing = false
                                }
                            } label: {
                                HStack {
                                    Text("\(option.label) · \(option.displayTargetPath)")
                                    if option.id == activeTarget.optionId {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.right")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                            Text(targetSummaryText)
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Image(systemName: "chevron.down")
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(Color.white.opacity(0.05))
                        )
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .focusable(false)
                    .focusEffectDisabled()
                } else {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.right")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                        Text(targetSummaryText)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }

                Spacer(minLength: 8)

                if review == nil && !isReviewInFlight && reviewError == nil {
                    VigilGhostLinkButton(
                        title: Self.aiReviewButtonTitle(for: effectiveExportKind, isLoading: false, hasReview: false),
                        icon: "doc.text.magnifyingglass"
                    ) {
                        awaitingRefineResponse = false
                        selectFirstProposalOnNextReview = false
                        store.requestAssetAiReview(candidateId: candidate.id, force: false)
                    }
                    .help(Self.aiReviewButtonTooltip(for: effectiveExportKind, hasReview: false))
                    .disabled(isDecisionInFlight)
                    .opacity(isDecisionInFlight ? 0.55 : 1.0)
                }

                VigilGhostLinkButton(
                    title: isEditing ? "完成微调" : "微调",
                    icon: isEditing ? "checkmark" : "pencil",
                    tint: isEditing ? PulsePalette.emerald : nil
                ) {
                    toggleInlineEditMode()
                }
                .disabled(isDecisionInFlight)
            }

            if isEditing {
                inlineEditorView
            } else {
                ruleContentPreviewBox
            }
        }
    }

    private func toggleInlineEditMode() {
        if isEditing {
            if let baseline = initialEditorBaseline, userEditedDraft == baseline {
                userEditedDraft = nil
                initialEditorBaseline = nil
            }
            isEditing = false
            return
        }
        if userEditedDraft == nil {
            let kind = effectiveExportKind
            let baselineDraft = effectiveDraftContent
            let fallbackDiff: String
            if let examples = selectedProposal?.previewExamples, !examples.isEmpty {
                fallbackDiff = examples.map { ex in
                    ex.outcome == "block" ? "会拦截：\(ex.input)" : "会放行：\(ex.input)"
                }.joined(separator: "\n")
            } else {
                fallbackDiff = activeTarget.previewDiff
            }
            let l3State = (kind == .l3Hook)
                ? L3RuleEditorState.parse(from: baselineDraft, fallbackPreviewDiff: fallbackDiff)
                : nil
            let initial = UserEditedDraft(
                title: effectiveTitle,
                draftContent: baselineDraft,
                exportKind: kind,
                l3Editor: l3State
            )
            initialEditorBaseline = initial
            userEditedDraft = initial
        }
        isEditing = true
    }

    // MARK: - 非编辑态规则正文预览

    private var readableRuleBodyText: String {
        let draft = effectiveDraftContent.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawLines = !draft.isEmpty ? cleanDiffLines(draft) : previewLines
        let normalizedTitle = normalizedComparisonText(effectiveTitle)

        var cleaned: [String] = []
        for rawLine in rawLines {
            var line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.hasPrefix("+ ") {
                line = String(line.dropFirst(2)).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("+") {
                line = String(line.dropFirst(1)).trimmingCharacters(in: .whitespaces)
            }
            while line.hasPrefix("#") {
                let rest = line.drop(while: { $0 == "#" })
                if rest.first == " " {
                    line = String(rest.dropFirst()).trimmingCharacters(in: .whitespaces)
                } else {
                    break
                }
            }
            if line.isEmpty {
                if let last = cleaned.last, !last.isEmpty {
                    cleaned.append("")
                }
                continue
            }
            if cleaned.isEmpty && !normalizedTitle.isEmpty && normalizedComparisonText(line) == normalizedTitle {
                continue
            }
            cleaned.append(line)
        }
        while cleaned.last?.isEmpty == true {
            cleaned.removeLast()
        }
        let joined = cleaned.joined(separator: "\n")
        return joined.isEmpty ? draft : joined
    }

    @ViewBuilder
    private var ruleContentPreviewBox: some View {
        if effectiveExportKind == .l3Hook {
            let lines = previewLines
            if !lines.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        previewLineRow(line)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(VigilSettingsTheme.insetSurface)
                )
            }
        } else {
            let bodyText = readableRuleBodyText
            if !bodyText.isEmpty {
                Text(bodyText)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .fill(VigilSettingsTheme.insetSurface)
                    )
            }
        }
    }

    @ViewBuilder
    private func previewLineRow(_ rawLine: String) -> some View {
        let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
        let isBlockedLine = trimmed.contains("❌") || trimmed.hasPrefix("会拦截")
        let isAllowedLine = trimmed.contains("✅") || trimmed.hasPrefix("会放行")
        let displayText = rawLine
            .replacingOccurrences(of: "❌ ", with: "")
            .replacingOccurrences(of: "❌", with: "")
            .replacingOccurrences(of: "✅ ", with: "")
            .replacingOccurrences(of: "✅", with: "")

        if isBlockedLine || isAllowedLine {
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: isBlockedLine ? "xmark.circle.fill" : "checkmark.circle.fill")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(isBlockedLine ? PulsePalette.coral : PulsePalette.emerald)
                    .padding(.top, 2)
                Text(displayText)
                    .font(VigilSettingsTypography.code)
                    .foregroundStyle(isBlockedLine ? PulsePalette.coral.opacity(0.92) : PulsePalette.emerald.opacity(0.92))
                    .fixedSize(horizontal: false, vertical: true)
            }
        } else {
            Text(displayText.isEmpty ? " " : displayText)
                .font(VigilSettingsTypography.code)
                .foregroundStyle(plainPreviewLineColor(trimmed))
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func plainPreviewLineColor(_ trimmed: String) -> Color {
        if trimmed.hasPrefix("生效方式")
            || trimmed.hasPrefix("作用范围")
            || trimmed.hasPrefix("拦截规则")
            || trimmed.hasPrefix("固化步骤")
            || trimmed.hasPrefix("修复建议") {
            return PulsePalette.primaryText
        }
        if trimmed.hasPrefix("+") {
            return PulsePalette.emerald.opacity(0.92)
        }
        return PulsePalette.secondaryText
    }

    // MARK: - 编辑态（L1 手册文本 vs L3 三格白话 + 0ms 本地沙箱）

    @ViewBuilder
    private var inlineEditorView: some View {
        if let edited = userEditedDraft {
            if edited.exportKind == .l3Hook, let l3 = edited.l3Editor {
                l3StructuredEditor(l3: l3)
            } else {
                l1TextEditor(edited: edited)
            }
        }
    }

    private func l1TextEditor(edited: UserEditedDraft) -> some View {
        let titleBinding = Binding<String>(
            get: { userEditedDraft?.title ?? edited.title },
            set: { newValue in
                userEditedDraft?.title = newValue
            }
        )
        let bodyBinding = Binding<String>(
            get: { userEditedDraft?.draftContent ?? edited.draftContent },
            set: { newValue in
                userEditedDraft?.draftContent = newValue
            }
        )

        return VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text("标题")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(VigilSettingsTheme.subsectionTitle)

                TextField("输入规范标题…", text: titleBinding)
                    .textFieldStyle(.plain)
                    .font(VigilSettingsTypography.rowTitle)
                    .foregroundStyle(PulsePalette.primaryText)
                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.control)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("规则正文")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(VigilSettingsTheme.subsectionTitle)

                TextEditor(text: bodyBinding)
                    .font(VigilSettingsTypography.bodyCode)
                    .foregroundStyle(PulsePalette.primaryText)
                    .scrollContentBackground(.hidden)
                    .padding(8)
                    .frame(height: 84)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .fill(VigilSettingsTheme.codeSurface)
                    )
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    private func l3StructuredEditor(l3: L3RuleEditorState) -> some View {
        let actionBinding = Binding<L3RuleEditorState.EnforcementAction>(
            get: { userEditedDraft?.l3Editor?.action ?? l3.action },
            set: { newValue in
                userEditedDraft?.l3Editor?.action = newValue
            }
        )
        let patternBinding = Binding<String>(
            get: { userEditedDraft?.l3Editor?.patternInput ?? l3.patternInput },
            set: { newValue in
                userEditedDraft?.l3Editor?.patternInput = newValue
            }
        )
        let regexModeBinding = Binding<Bool>(
            get: { userEditedDraft?.l3Editor?.isRegexMode ?? l3.isRegexMode },
            set: { newValue in
                userEditedDraft?.l3Editor?.isRegexMode = newValue
            }
        )
        let reasonBinding = Binding<String>(
            get: { userEditedDraft?.l3Editor?.reasonInput ?? l3.reasonInput },
            set: { newValue in
                userEditedDraft?.l3Editor?.reasonInput = newValue
            }
        )
        let filesBinding = Binding<String>(
            get: { userEditedDraft?.l3Editor?.filesInput ?? l3.filesInput },
            set: { newValue in
                userEditedDraft?.l3Editor?.filesInput = newValue
            }
        )

        let currentL3 = userEditedDraft?.l3Editor ?? l3
        let sandboxResult = currentL3.evaluateSandbox(sample: sandboxSampleText)
        let compiledPreviewLines = AssetCandidate.formatL3HookPreviewLines(
            previewDiff: "",
            draftContent: currentL3.compiledDraftJson()
        )

        return VStack(alignment: .leading, spacing: 12) {
            // 1. 怎么处理
            HStack(alignment: .center, spacing: 12) {
                Text("怎么处理")
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .frame(width: 112, alignment: .leading)

                VigilSegmentedPicker(
                    options: L3RuleEditorState.EnforcementAction.allCases,
                    selection: actionBinding.wrappedValue,
                    titleForOption: \.title,
                    expands: false
                ) { chosen in
                    actionBinding.wrappedValue = chosen
                }
            }

            // 2. 拦什么
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 10) {
                    Text("拦什么")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .frame(width: 112, alignment: .leading)

                    TextField("输入关键字或正则，例如 git checkout -b 或 static class", text: patternBinding)
                        .textFieldStyle(.plain)
                        .font(VigilSettingsTypography.bodyCode)
                        .foregroundStyle(PulsePalette.primaryText)
                        .vigilInputSurface(cornerRadius: VigilSettingsRadius.control)

                    Button {
                        regexModeBinding.wrappedValue.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: regexModeBinding.wrappedValue ? "checkmark.square.fill" : "square")
                                .font(VigilSettingsTypography.captionStrong)
                            Text("按正则匹配")
                                .font(VigilSettingsTypography.captionMedium)
                        }
                        .foregroundStyle(regexModeBinding.wrappedValue ? PulsePalette.sky : PulsePalette.secondaryText)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(Color.white.opacity(0.05))
                        )
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }

            // 3. 作用范围（仅 codeRule 且非纯 protectPath）
            if currentL3.envelopeKind == "codeRule" && !currentL3.isPureProtectPath {
                HStack(alignment: .center, spacing: 10) {
                    Text("作用范围")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .frame(width: 112, alignment: .leading)

                    TextField("**/*.java", text: filesBinding)
                        .textFieldStyle(.plain)
                        .font(VigilSettingsTypography.bodyCode)
                        .foregroundStyle(PulsePalette.primaryText)
                        .vigilInputSurface(cornerRadius: VigilSettingsRadius.control)
                }
            }

            // 4. 拦住时对 Agent 说的话
            HStack(alignment: .center, spacing: 10) {
                Text("拦住时对 Agent 说")
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .frame(width: 112, alignment: .leading)

                TextField("输入拦截原因或引导提示…", text: reasonBinding)
                    .textFieldStyle(.plain)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(PulsePalette.primaryText)
                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.control)
            }

            // 5. 本地试跑检查框 + 一键示例芯片
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 10) {
                    Text("本地试跑检查")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .frame(width: 112, alignment: .leading)

                    TextField("随手输一条命令或代码试测是否会被拦…", text: $sandboxSampleText)
                        .textFieldStyle(.plain)
                        .font(VigilSettingsTypography.bodyCode)
                        .foregroundStyle(PulsePalette.primaryText)
                        .vigilInputSurface(cornerRadius: VigilSettingsRadius.control)

                    sandboxResultBadge(sandboxResult)
                }

                if !currentL3.blockedExample.isEmpty || !currentL3.allowedExample.isEmpty {
                    VStack(alignment: .leading, spacing: 5) {
                        if !currentL3.blockedExample.isEmpty {
                            Button {
                                sandboxSampleText = currentL3.blockedExample
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "xmark.circle")
                                        .font(VigilSettingsTypography.captionStrong)
                                    Text("应拦截示例: \(currentL3.blockedExample)")
                                        .font(VigilSettingsTypography.code)
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                }
                                .foregroundStyle(PulsePalette.coral.opacity(0.90))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .fill(PulsePalette.coral.opacity(0.10))
                                )
                                .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .focusable(false)
                            .focusEffectDisabled()
                        }

                        if !currentL3.allowedExample.isEmpty {
                            Button {
                                sandboxSampleText = currentL3.allowedExample
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "checkmark.circle")
                                        .font(VigilSettingsTypography.captionStrong)
                                    Text("应放行示例: \(currentL3.allowedExample)")
                                        .font(VigilSettingsTypography.code)
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                }
                                .foregroundStyle(PulsePalette.emerald.opacity(0.90))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .fill(PulsePalette.emerald.opacity(0.10))
                                )
                                .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .focusable(false)
                            .focusEffectDisabled()
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }

            // 5. 实时编译出的合法规则预览（100% 白盒）
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text("实时生效预览")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    if !currentL3.compiledRegexPattern.isEmpty {
                        Text(currentL3.compiledRegexPattern)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(PulsePalette.sky.opacity(0.88))
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }

                if !compiledPreviewLines.isEmpty {
                    VStack(alignment: .leading, spacing: 3) {
                        ForEach(Array(compiledPreviewLines.enumerated()), id: \.offset) { _, line in
                            previewLineRow(line)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .fill(VigilSettingsTheme.codeSurface)
                    )
                }
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
    }

    @ViewBuilder
    private func sandboxResultBadge(_ result: ExperienceSandboxResult) -> some View {
        switch result {
        case .matched:
            VigilSoftTag(
                title: "会拦截",
                tint: PulsePalette.coral,
                fillOpacity: 0.15,
                icon: "xmark.shield.fill"
            )

        case .allowed:
            VigilSoftTag(
                title: "会放行",
                tint: PulsePalette.emerald,
                fillOpacity: 0.15,
                icon: "checkmark.shield.fill"
            )

        case .invalidRegex:
            VigilSoftTag(
                title: "正则有误",
                tint: PulsePalette.warn,
                fillOpacity: 0.15,
                icon: "exclamationmark.triangle.fill"
            )

        case .emptySample, .emptyRule:
            VigilSoftTag(
                title: "即开即用",
                tint: VigilSettingsTheme.metaText,
                fillOpacity: 0.06
            )
        }
    }

    // MARK: - 块 4：底部四分流行动栏

    private var bottomActionBar: some View {
        let isRedundantArchiveMode = (review?.verdict == .redundant) && (currentOverrideDraft == nil)

        return HStack(spacing: 8) {
            // 左侧：忽略 + 语义负反馈下拉 + 复制内容
            HStack(spacing: 0) {
                Button {
                    onDecisionSubmitted()
                    store.submitAssetDecision(
                        candidateId: candidate.id,
                        action: .dismiss
                    )
                } label: {
                    Text(inFlightAction == .dismiss ? "忽略中…" : "忽略")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                        .padding(.leading, 12)
                        .padding(.trailing, 8)
                        .padding(.vertical, 6)
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .disabled(isDecisionInFlight)

                Rectangle()
                    .fill(Color.white.opacity(0.12))
                    .frame(width: 1, height: 14)

                Menu {
                    Button("标记为一次性调试噪音") {
                        onDecisionSubmitted()
                        store.submitAssetDecision(
                            candidateId: candidate.id,
                            action: .dismiss,
                            dismissReason: .oneOff
                        )
                    }
                    Button("规则太宽容易误伤") {
                        onDecisionSubmitted()
                        store.submitAssetDecision(
                            candidateId: candidate.id,
                            action: .dismiss,
                            dismissReason: .tooBroad
                        )
                    }
                    Button("价值偏低") {
                        onDecisionSubmitted()
                        store.submitAssetDecision(
                            candidateId: candidate.id,
                            action: .dismiss,
                            dismissReason: .lowValue
                        )
                    }
                    Button("已被既有规则覆盖") {
                        onDecisionSubmitted()
                        store.submitAssetDecision(
                            candidateId: candidate.id,
                            action: .dismiss,
                            dismissReason: .covered
                        )
                    }
                } label: {
                    Image(systemName: "chevron.down")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(Color.white.opacity(0.76))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .focusable(false)
                .focusEffectDisabled()
                .disabled(isDecisionInFlight)
            }
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(Color.white.opacity(0.06))
            )
            .opacity(isDecisionInFlight ? 0.6 : 1.0)

            VigilGhostLinkButton(
                title: "复制",
                icon: "doc.on.doc"
            ) {
                store.copyToClipboard(effectiveDraftContent, toast: "内容已复制")
            }

            Spacer(minLength: 8)

            // 右侧主 CTA（唯一高亮按钮）
            if isRedundantArchiveMode {
                VigilActionButton(
                    title: inFlightAction == .archiveCovered ? "归档中…" : "确认已覆盖并归档",
                    icon: inFlightAction == .archiveCovered ? "hourglass" : "archivebox",
                    tone: .emerald
                ) {
                    onDecisionSubmitted()
                    store.submitAssetDecision(
                        candidateId: candidate.id,
                        action: .archiveCovered,
                        targetOptionId: activeTarget.optionId,
                        dismissReason: .covered
                    )
                }
                .disabled(isDecisionInFlight)
                .opacity(isDecisionInFlight ? 0.65 : 1.0)
            } else if activeTarget.canWrite {
                HStack(spacing: 8) {
                    if isProjectGitRepoTarget {
                        VigilSoftTag(
                            title: "将改动 Git",
                            tint: PulsePalette.amber,
                            fillOpacity: 0.16,
                            icon: "exclamationmark.triangle.fill"
                        )
                    }

                    VigilActionButton(
                        title: inFlightAction == .promote ? "写入中…" : primaryCtaTitle,
                        icon: inFlightAction == .promote ? "hourglass" : exportMeta.icon,
                        tone: .primary
                    ) {
                        onDecisionSubmitted()
                        store.submitAssetDecision(
                            candidateId: candidate.id,
                            action: .promote,
                            targetOptionId: activeTarget.optionId,
                            overrideDraft: currentOverrideDraft
                        )
                    }
                    .help(
                        effectiveExportKind == .l2Skill
                            ? "生成本地工作流 Skill 并同步到各 AI 工具目录"
                            : (isProjectGitRepoTarget ? "将直接修改项目仓库文件并产生 Git 变更" : "")
                    )
                    .disabled(isDecisionInFlight)
                    .opacity(isDecisionInFlight ? 0.65 : 1.0)
                }
            } else {
                Text("目录不在本机，可先复制内容")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(PulsePalette.warn)
            }
        }
        .padding(.top, 2)
    }

    private func formattedEvidenceDate(_ timestampMs: Double) -> String? {
        guard timestampMs > 0, timestampMs.isFinite else { return nil }
        return String(VigilSettingsFormat.shortDateTime(Int64(timestampMs)).prefix(5))
    }
}

private struct GateDecisionTraceListView: View {
    let steps: [GateDecisionStep]

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                let normalizedOutcome = step.outcome.lowercased()
                let dotColor: Color = {
                    switch normalizedOutcome {
                    case "pass":
                        return PulsePalette.emerald
                    case "reject":
                        return PulsePalette.coral
                    default:
                        return PulsePalette.secondaryText
                    }
                }()
                let label = step.gateLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? step.gateId
                    : step.gateLabel

                HStack(alignment: .top, spacing: 8) {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 6, height: 6)
                        .padding(.top, 4)

                    VStack(alignment: .leading, spacing: 1) {
                        if !label.isEmpty {
                            Text(label)
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                        }
                        if !step.reason.isEmpty {
                            Text(step.reason)
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .padding(.top, 2)
    }
}
