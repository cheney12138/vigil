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

private enum ExperienceCapabilityFilter: String, CaseIterable, Identifiable {
    case all
    case guardrail
    case skill
    case handbook

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: return "全部"
        case .guardrail: return "物理拦截"
        case .skill: return "可执行脚本"
        case .handbook: return "规范手册"
        }
    }

    var icon: String {
        switch self {
        case .all: return "square.grid.2x2"
        case .guardrail: return "shield.lefthalf.filled"
        case .skill: return "terminal"
        case .handbook: return "book.closed"
        }
    }

    var tint: Color {
        switch self {
        case .all: return Color.white.opacity(0.92)
        case .guardrail: return PulsePalette.coral
        case .skill: return PulsePalette.violet
        case .handbook: return PulsePalette.emerald
        }
    }

    func matches(_ candidate: AssetCandidate) -> Bool {
        switch self {
        case .all:
            return true
        case .guardrail:
            return candidate.exportKind == .l3Hook
        case .skill:
            return candidate.exportKind == .l2Skill
        case .handbook:
            return candidate.exportKind == .l1Rule || candidate.exportKind == .featureBrief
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
            case .confirm: return "弹灵动岛问我"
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

// MARK: - 主视图

struct ExperienceDistillView: View {
    let store: PulseStore

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expandedId: String?
    @State private var selectedCapability: ExperienceCapabilityFilter = .all

    private var allCandidates: [AssetCandidate] {
        store.assetCandidates
    }

    private var guardrailCount: Int {
        allCandidates.filter { ExperienceCapabilityFilter.guardrail.matches($0) }.count
    }

    private var skillCount: Int {
        allCandidates.filter { ExperienceCapabilityFilter.skill.matches($0) }.count
    }

    private var handbookCount: Int {
        allCandidates.filter { ExperienceCapabilityFilter.handbook.matches($0) }.count
    }

    private var capabilityTabs: [(filter: ExperienceCapabilityFilter, count: Int)] {
        var tabs: [(ExperienceCapabilityFilter, Int)] = [(.all, allCandidates.count)]
        if guardrailCount > 0 { tabs.append((.guardrail, guardrailCount)) }
        if skillCount > 0 { tabs.append((.skill, skillCount)) }
        if handbookCount > 0 { tabs.append((.handbook, handbookCount)) }
        return tabs
    }

    private var shouldShowCapabilityFilter: Bool {
        [guardrailCount, skillCount, handbookCount].filter { $0 > 0 }.count > 1
    }

    /// 第一级筛选结果：按顶部「类型」过滤后的候选池
    private var capabilityCandidates: [AssetCandidate] {
        guard shouldShowCapabilityFilter, selectedCapability != .all else { return allCandidates }
        return allCandidates.filter { selectedCapability.matches($0) }
    }

    /// 第二级筛选标签：严格基于第一级结果动态级联计算，只保留有条目的项目且计数与第一级对齐
    private var scopedTabs: [PulseStore.AssetScopeTab] {
        store.assetScopeTabs(for: capabilityCandidates)
    }

    private var shouldShowScopeFilter: Bool {
        // 除「全部」外至少存在 2 个不同项目/全局分组时才展示第二级筛选行
        scopedTabs.count > 2
    }

    private var effectiveScopeId: String {
        let current = store.selectedAssetScope
        if current == "all" || scopedTabs.contains(where: { $0.id == current }) {
            return current
        }
        return "all"
    }

    /// 最终展示列表：第一级（类型）∩ 第二级（项目）
    private var visibleCandidates: [AssetCandidate] {
        store.filterAssetCandidates(capabilityCandidates, scope: effectiveScopeId)
    }

    private var isFiltered: Bool {
        selectedCapability != .all || effectiveScopeId != "all"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            filterAndStatusSection

            if store.assetCandidates.isEmpty {
                emptyWorkshopSection
            } else if capabilityCandidates.isEmpty {
                emptyCapabilitySection
            } else if visibleCandidates.isEmpty {
                emptyScopeSection
            } else {
                LazyVStack(alignment: .leading, spacing: 12) {
                    ForEach(visibleCandidates) { candidate in
                        ExperienceCandidateRow(
                            store: store,
                            candidate: candidate,
                            isExpanded: expandedId == candidate.id,
                            onToggle: {
                                expandedId = (expandedId == candidate.id) ? nil : candidate.id
                            }
                        )
                    }
                }
                .padding(.top, 14)
            }
        }
        .onAppear {
            reconcileCascadeFilters()
            syncExpandedSelection()
        }
        .onChange(of: selectedCapability) { _, _ in
            // 第一级切换后：若原先选中的项目在新类型下已无条目，自动回退到「全部」
            if store.selectedAssetScope != "all",
               !scopedTabs.contains(where: { $0.id == store.selectedAssetScope }) {
                store.selectAssetScope("all")
            }
            expandedId = visibleCandidates.first?.id
        }
        .onChange(of: store.selectedAssetScope) { _, _ in
            // 第二级切换仅过滤当前类型下的项目，绝不重置第一级类型
            expandedId = visibleCandidates.first?.id
        }
        .onChange(of: allCandidates.map(\.id)) { _, _ in
            reconcileCascadeFilters()
            syncExpandedSelection()
        }
    }

    private func reconcileCascadeFilters() {
        if selectedCapability != .all && (!shouldShowCapabilityFilter || capabilityCandidates.isEmpty) {
            selectedCapability = .all
        }
        if store.selectedAssetScope != "all",
           !scopedTabs.contains(where: { $0.id == store.selectedAssetScope }) {
            store.selectAssetScope("all")
        }
    }

    private func syncExpandedSelection() {
        let visibleIds = visibleCandidates.map(\.id)
        if let current = expandedId, visibleIds.contains(current) {
            return
        }
        expandedId = visibleIds.first
    }

    // MARK: - 顶部筛选与状态条

    private var filterAndStatusSection: some View {
        VigilSettingsSection("待审经验", isFirst: true) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    if isFiltered {
                        HStack(alignment: .firstTextBaseline, spacing: 5) {
                            Text("显示 \(visibleCandidates.count) 条")
                                .font(.system(size: 13, weight: .semibold))
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                            Text("/ 共 \(store.pendingAssetCount) 条")
                                .font(.system(size: 11.5, weight: .medium))
                                .monospacedDigit()
                                .foregroundStyle(PulsePalette.metaText)
                        }
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                    } else {
                        Text("待审 \(store.pendingAssetCount) 条")
                            .font(.system(size: 13, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }

                    Spacer(minLength: 12)

                    Text("0-Token 自动初筛，按需点单卡「AI 复核」可深度评估与改写")
                        .font(.system(size: 11.5, weight: .regular))
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                if !store.assetCandidates.isEmpty {
                    if shouldShowCapabilityFilter {
                        HStack(alignment: .center, spacing: 8) {
                            Text("类型")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(PulsePalette.metaText)
                                .fixedSize(horizontal: true, vertical: false)
                            capabilityFilterBar
                        }
                    }

                    if shouldShowScopeFilter {
                        HStack(alignment: .center, spacing: 8) {
                            Text("项目")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(PulsePalette.metaText)
                                .fixedSize(horizontal: true, vertical: false)
                            scopeFilterBar
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
    }

    private var scopeFilterBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(scopedTabs) { tab in
                    let isSelected = tab.id == effectiveScopeId
                    Button {
                        store.selectAssetScope(tab.id)
                    } label: {
                        HStack(spacing: 5) {
                            Text(tab.label)
                                .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
                                .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.secondaryText)
                                .lineLimit(1)
                            Text("\(tab.count)")
                                .font(.system(size: 10.5, weight: .semibold, design: .rounded))
                                .monospacedDigit()
                                .foregroundStyle(isSelected ? PulsePalette.primaryText.opacity(0.85) : PulsePalette.metaText)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4.5)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(isSelected ? Color.white.opacity(0.11) : Color.clear)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(isSelected ? Color.white.opacity(0.18) : Color.clear, lineWidth: 1)
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
            .padding(.vertical, 1)
        }
    }

    private var capabilityFilterBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(capabilityTabs, id: \.filter.id) { item in
                    let isSelected = selectedCapability == item.filter
                    let tint = item.filter.tint
                    let selectedFill = item.filter == .all ? Color.white.opacity(0.11) : tint.opacity(0.13)
                    let selectedStroke = item.filter == .all ? Color.white.opacity(0.18) : tint.opacity(0.28)
                    Button {
                        selectedCapability = item.filter
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: item.filter.icon)
                                .font(.system(size: 10.5, weight: .semibold))
                            Text(item.filter.title)
                                .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
                                .lineLimit(1)
                            Text("\(item.count)")
                                .font(.system(size: 10.5, weight: .semibold, design: .rounded))
                                .monospacedDigit()
                                .foregroundStyle(isSelected ? tint.opacity(0.88) : PulsePalette.metaText)
                        }
                        .foregroundStyle(isSelected ? tint : PulsePalette.secondaryText)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4.5)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(isSelected ? selectedFill : Color.clear)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(isSelected ? selectedStroke : Color.clear, lineWidth: 1)
                        )
                        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
            .padding(.vertical, 1)
        }
    }

    // MARK: - 空态卡片

    private var emptyWorkshopSection: some View {
        VigilSettingsSection("暂无待沉淀经验") {
            VStack(spacing: 10) {
                Image(systemName: "tray.and.arrow.down")
                    .font(.system(size: 22, weight: .medium))
                    .foregroundStyle(PulsePalette.sky)

                Text("当前没有待审阅的经验规则")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                Text("后台会自动从 Pi / Antigravity / Claude / Codex 会话中提炼高频纠偏与避坑规范；出现候选后可在此按需 AI 复核并分流落盘。")
                    .font(.system(size: 12))
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .multilineTextAlignment(.center)
                    .lineSpacing(2.5)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 460)
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 20)
            .padding(.vertical, 28)
        }
    }

    private var emptyScopeSection: some View {
        VigilSettingsSection("当前分组为空") {
            VStack(spacing: 10) {
                Text("当前项目分组暂无待审阅经验")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                VigilActionButton(
                    title: "查看全部候选 (\(store.pendingAssetCount))",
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
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                VigilActionButton(
                    title: "查看全部 (\(allCandidates.count))",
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
        "升维为硬门禁",
        "降级为手册",
        "去噪提炼",
    ]

    let store: PulseStore
    let candidate: AssetCandidate
    let isExpanded: Bool
    let onToggle: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var selectedOptionId: String?
    @State private var selectedVersion: VersionSelection = .original
    @State private var lastHandledReviewTimestamp: Double?
    @State private var isFromRefine: Bool = false
    @State private var awaitingRefineResponse: Bool = false
    @State private var customRefineText: String = ""
    @State private var undoSnapshot: RefineUndoSnapshot?

    @State private var isEditing: Bool = false
    @State private var userEditedDraft: UserEditedDraft?
    @State private var initialEditorBaseline: UserEditedDraft?
    @State private var sandboxSampleText: String = ""

    private var review: AssetAiReview? {
        store.aiReview(for: candidate)
    }

    private var isReviewInFlight: Bool {
        store.inFlightAssetReviewIds.contains(candidate.id)
    }

    private var reviewError: String? {
        store.assetReviewErrorByCandidateId[candidate.id]
    }

    private var isDecisionInFlight: Bool {
        store.inFlightAssetIds.contains(candidate.id)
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
                return ("规范手册", "book.closed", PulsePalette.emerald)
            }
            if activeTarget.displayTargetPath.uppercased().contains("CLAUDE.MD") {
                return ("CLAUDE.md 规则", "doc.text", PulsePalette.emerald)
            }
            if activeTarget.displayTargetPath.uppercased().contains("AGENTS.MD") {
                return ("团队仓 AGENTS.md", "doc.text", PulsePalette.emerald)
            }
            return ("规范手册", "book.closed", PulsePalette.emerald)
        case .featureBrief:
            return ("需求活手册", "doc.richtext", PulsePalette.warn)
        case .l2Skill:
            return ("可执行脚本", "terminal", PulsePalette.violet)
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
                    return ("路径保护门禁", "shield.lefthalf.filled", PulsePalette.coral)
                }
                return ("代码红线门禁", "shield.lefthalf.filled", PulsePalette.coral)
            case "deliveryContract":
                return ("交付校验契约", "shield.lefthalf.filled", PulsePalette.amber)
            case "commandGuard":
                return ("命令拦截门禁", "shield.lefthalf.filled", PulsePalette.coral)
            default:
                break
            }
        }

        let combined = "\(activeTarget.previewDiff)\n\(draft)"
        if combined.contains("路径保护")
            || combined.range(of: #""protectPath"\s*:\s*true"#, options: .regularExpression) != nil {
            return ("路径保护门禁", "shield.lefthalf.filled", PulsePalette.coral)
        }
        if combined.contains("codeRule") || combined.contains("代码红线") || combined.contains("forbidPattern") {
            return ("代码红线门禁", "shield.lefthalf.filled", PulsePalette.coral)
        }
        if combined.contains("deliveryContract") || combined.contains("交付") || combined.contains("requireVerify") {
            return ("交付校验契约", "shield.lefthalf.filled", PulsePalette.amber)
        }
        return ("命令拦截门禁", "shield.lefthalf.filled", PulsePalette.coral)
    }

    private var mechanismNote: String {
        switch effectiveExportKind {
        case .l3Hook:
            return "生效后自动在改码或执行前物理拦截，落盘至托管策略，可在「托管与卸载」一键撤回"
        case .l2Skill:
            return "生成带 --dry-run 的本地可执行脚本并软链到各 Agent，可在「托管与卸载」一键卸载"
        case .l1Rule:
            if isManagedHandbook {
                return "静态参考规范，按需渐进式加载，不污染 AGENTS.md，可在「托管与卸载」单条撤回"
            }
            if activeTarget.optionId?.hasPrefix("rulebook:") == true {
                return "追加写入领域手册文档，按需查阅并支持 Git 版本跟踪"
            }
            return "写入指令文件，对话启动时加载，可在「托管与卸载」随时撤回"
        case .featureBrief:
            return "沉淀为需求上下文活手册，跨会话持续复用"
        }
    }

    private var scopeLabel: String {
        candidate.scope == "global" ? "全局通用" : candidate.projectName
    }

    private var frequencyLabel: String {
        if candidate.distinctSessionCount > 1 {
            return "跨 \(candidate.distinctSessionCount) 会话 · \(candidate.hitCount) 次"
        }
        return "\(candidate.hitCount) 次澄清 · \(Int((candidate.confidence * 100).rounded()))%"
    }

    private func verdictStyle(_ verdict: AssetReviewVerdict) -> (badge: String, title: String, color: Color) {
        switch verdict {
        case .promote:
            return ("AI 建议落地", "建议落地", PulsePalette.emerald)
        case .narrowScope:
            return ("AI 建议收窄", "建议收窄范围", PulsePalette.warn)
        case .redundant:
            return ("已被覆盖", "已被现有规则覆盖", PulsePalette.secondaryText)
        case .lowValue:
            return ("低价值", "价值偏低", PulsePalette.coral)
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

    private var primaryCtaTitle: String {
        if currentOverrideDraft != nil {
            return "采纳修订版并落盘"
        }
        switch effectiveExportKind {
        case .l3Hook:
            return "启用物理拦截"
        case .l2Skill:
            return "生成可执行脚本"
        case .l1Rule:
            return isManagedHandbook ? "写入规范手册" : "确认沉淀"
        case .featureBrief:
            return "确认沉淀"
        }
    }

    // MARK: - Body

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            headerSection

            if isExpanded {
                VigilSettingsDivider()

                VStack(alignment: .leading, spacing: 14) {
                    if !candidate.evidences.isEmpty {
                        evidenceBlock
                    }

                    if let replay = candidate.shadowReplay, shouldShowShadowReplayBlock(replay) {
                        shadowReplayBlock(replay)
                    }

                    if review != nil || isReviewInFlight || reviewError != nil {
                        aiReviewClinicBlock
                    }

                    targetAndPreviewBlock

                    bottomActionBar
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
        )
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(
                    isExpanded ? Color.white.opacity(0.14) : VigilSettingsTheme.groupBorder,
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
            if awaitingRefineResponse {
                awaitingRefineResponse = false
                isFromRefine = true
            } else if !initial {
                isFromRefine = false
            }
            if let firstProposal = review.proposals.first {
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

    // MARK: - 卡片标题栏

    private var headerSection: some View {
        Button(action: onToggle) {
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 7) {
                    HStack(spacing: 4) {
                        Image(systemName: exportMeta.icon)
                            .font(.system(size: 10, weight: .semibold))
                        Text(exportMeta.label)
                            .font(.system(size: 11, weight: .semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(exportMeta.color)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(exportMeta.color.opacity(0.14))
                    )

                    if store.selectedAssetScope == "all" {
                        Text("· \(scopeLabel)")
                            .font(.system(size: 11.5, weight: .regular))
                            .foregroundStyle(PulsePalette.secondaryText)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }

                    if !isExpanded, let review {
                        let style = verdictStyle(review.verdict)
                        HStack(spacing: 4) {
                            Circle()
                                .fill(style.color)
                                .frame(width: 5.5, height: 5.5)
                            Text(style.badge)
                                .font(.system(size: 11, weight: .semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(style.color)
                        .fixedSize(horizontal: true, vertical: false)
                    }

                    Spacer(minLength: 8)

                    Text(frequencyLabel)
                        .font(.system(size: 11, weight: .medium, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(PulsePalette.metaText)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)

                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(PulsePalette.secondaryText)
                        .frame(width: 14, alignment: .center)
                }

                Text(effectiveTitle)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .lineLimit(isExpanded ? nil : 1)
                    .fixedSize(horizontal: false, vertical: isExpanded)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if !isExpanded, let replay = candidate.shadowReplay, replay.matchedFailureCount > 0 {
                    shadowReplayBadge(replay)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 13)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
    }

    // MARK: - 块 1：原话证据 + 生效机制

    private var evidenceBlock: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(candidate.evidences.prefix(2))) { ev in
                HStack(alignment: .top, spacing: 8) {
                    RoundedRectangle(cornerRadius: 1, style: .continuous)
                        .fill(PulsePalette.sky.opacity(0.65))
                        .frame(width: 2)

                    VStack(alignment: .leading, spacing: 2) {
                        Text("“\(ev.quote)”")
                            .font(.system(size: 12.5))
                            .foregroundStyle(PulsePalette.bodyText)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)

                        if let dateText = formattedEvidenceDate(ev.timestamp) {
                            Text(dateText)
                                .font(.system(size: 10.5))
                                .foregroundStyle(PulsePalette.metaText)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    private var mechanismRow: some View {
        HStack(spacing: 6) {
            Image(systemName: "info.circle")
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(exportMeta.color.opacity(0.78))
            Text(mechanismNote)
                .font(.system(size: 11, weight: .regular))
                .foregroundStyle(PulsePalette.metaText)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: - 30 天历史回放验证

    private func shouldShowShadowReplayBlock(_ replay: AssetShadowReplaySummary) -> Bool {
        !replay.headline.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || replay.scannedInvocations > 0
            || replay.matchedFailureCount > 0
            || !replay.sampleMatches.isEmpty
    }

    private func shadowReplayAccentColor(_ confidenceLevel: String) -> Color {
        switch confidenceLevel {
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

    private func shadowReplayBadgeText(_ replay: AssetShadowReplaySummary) -> String {
        let windowDays = replay.windowDays > 0 ? replay.windowDays : 30
        switch replay.confidenceLevel {
        case "high":
            let fpSuffix = replay.potentialFalsePositiveCount > 0
                ? " · \(replay.potentialFalsePositiveCount) 误伤"
                : " · 0 误伤"
            return "\(windowDays)d 回放命中 \(replay.matchedFailureCount) 次\(fpSuffix)"
        case "noisy":
            let ratePct = Int(((replay.falsePositiveRate ?? 0) * 100).rounded())
            return "回放命中 \(replay.matchedFailureCount) 次 · 误伤风险 \(ratePct)%"
        case "medium":
            return "回放命中 \(replay.matchedFailureCount) 次 · 潜在误伤 \(replay.potentialFalsePositiveCount) 次"
        default:
            return "回放命中 \(replay.matchedFailureCount) 次"
        }
    }

    private func shadowReplayBadge(_ replay: AssetShadowReplaySummary) -> some View {
        let tint = shadowReplayAccentColor(replay.confidenceLevel)
        let label = shadowReplayBadgeText(replay)

        return HStack(spacing: 4.5) {
            Image(systemName: "clock.arrow.circlepath")
                .font(.system(size: 10, weight: .semibold))
            Text(label)
                .font(.system(size: 11, weight: .medium))
                .monospacedDigit()
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
        }
        .foregroundStyle(tint)
    }

    private func shadowReplayBlock(_ replay: AssetShadowReplaySummary) -> some View {
        let tint = shadowReplayAccentColor(replay.confidenceLevel)
        let windowDays = replay.windowDays > 0 ? replay.windowDays : 30
        let headline = replay.headline.trimmingCharacters(in: .whitespacesAndNewlines)

        return VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .center, spacing: 8) {
                HStack(spacing: 5) {
                    Image(systemName: "clock.arrow.circlepath")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(tint)
                    Text("\(windowDays) 天历史回放验证")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }

                Spacer(minLength: 8)

                if replay.scannedInvocations > 0 {
                    Text("扫描 \(replay.scannedInvocations) 次历史调用")
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(PulsePalette.metaText)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }

            if !headline.isEmpty {
                Text(headline)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(PulsePalette.bodyText)
                    .lineSpacing(2)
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
                                .font(.system(size: 10.5, weight: .regular, design: .monospaced))
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                }
                .padding(.leading, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 11)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(Color.white.opacity(0.03))
        )
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 1, style: .continuous)
                .fill(tint.opacity(0.85))
                .frame(width: 2)
                .padding(.vertical, 5)
                .padding(.leading, 1)
        }
    }

    // MARK: - 块 2：AI 复核诊室（按需触发）

    @ViewBuilder
    private var aiReviewClinicBlock: some View {
        if let review {
            let style = verdictStyle(review.verdict)
            VStack(alignment: .leading, spacing: 10) {
                // 诊断结论头行
                HStack(alignment: .center, spacing: 6) {
                    HStack(spacing: 5) {
                        Image(systemName: verdictIcon(review.verdict))
                            .font(.system(size: 11.5, weight: .semibold))
                        Text(style.title)
                            .font(.system(size: 12.5, weight: .semibold))
                    }
                    .foregroundStyle(style.color)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)

                    if !review.modelId.isEmpty {
                        Text("· \(review.modelId)")
                            .font(.system(size: 10.5, weight: .regular, design: .monospaced))
                            .foregroundStyle(PulsePalette.metaText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    Spacer(minLength: 8)

                    if isReviewInFlight {
                        HStack(spacing: 6) {
                            ProgressView()
                                .controlSize(.small)
                            Text("AI 评估中…")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(PulsePalette.secondaryText)
                        }
                    } else {
                        Button {
                            awaitingRefineResponse = false
                            store.requestAssetAiReview(candidateId: candidate.id, force: true)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.clockwise")
                                    .font(.system(size: 10, weight: .semibold))
                                Text("重新复核")
                                    .font(.system(size: 11.5, weight: .medium))
                            }
                            .foregroundStyle(Color.white.opacity(0.68))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.white.opacity(0.06))
                            )
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }

                if let reviewError {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.system(size: 11, weight: .semibold))
                        Text(reviewError)
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .foregroundStyle(PulsePalette.warn)
                }

                if !review.summary.isEmpty {
                    Text(review.summary)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .lineSpacing(2.5)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if !review.risks.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(Array(review.risks.enumerated()), id: \.offset) { _, risk in
                            HStack(alignment: .top, spacing: 6) {
                                Image(systemName: "exclamationmark.circle")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(PulsePalette.warn)
                                    .padding(.top, 2)
                                Text(risk)
                                    .font(.system(size: 11.5, weight: .regular))
                                    .foregroundStyle(PulsePalette.bodyText)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }

                if let coveredBy = review.coveredBy {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 5) {
                            Image(systemName: "doc.on.doc")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(PulsePalette.secondaryText)
                            Text("命中既有规则：\(coveredBy.filePath)")
                                .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                                .foregroundStyle(PulsePalette.secondaryText)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        if !coveredBy.excerpt.isEmpty {
                            Text(coveredBy.excerpt)
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(PulsePalette.metaText)
                                .lineLimit(3)
                                .padding(8)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill(Color.black.opacity(0.28))
                                )
                        }
                    }
                }

                // 路径 ①：版本对比切换胶囊
                if !review.proposals.isEmpty {
                    versionCompareBar(proposals: review.proposals)
                }

                // 路径 ②：快捷精修 Chips + 一句话追问重写
                refineClinicSection
            }
            .padding(.leading, 12)
            .padding(.vertical, 10)
            .padding(.trailing, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(Color.black.opacity(0.26))
            )
            .overlay(alignment: .leading) {
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                    .fill(style.color.opacity(0.88))
                    .frame(width: 2.5)
                    .padding(.vertical, 6)
                    .padding(.leading, 1)
            }
        } else if isReviewInFlight || reviewError != nil {
            HStack(alignment: .center, spacing: 12) {
                if isReviewInFlight {
                    HStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                        Text("AI 评估中…")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                    }
                } else if let reviewError {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(PulsePalette.warn)
                        Text(reviewError)
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(PulsePalette.warn)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }

                Spacer(minLength: 10)

                if reviewError != nil && !isReviewInFlight {
                    VigilActionButton(
                        title: "重试 AI 复核",
                        icon: "arrow.clockwise",
                        tone: .neutral
                    ) {
                        awaitingRefineResponse = false
                        store.requestAssetAiReview(candidateId: candidate.id, force: true)
                    }
                    .disabled(isDecisionInFlight)
                    .opacity(isDecisionInFlight ? 0.6 : 1.0)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(Color.black.opacity(0.24))
                    .overlay(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                    )
            )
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
        VStack(alignment: .leading, spacing: 7) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    versionPill(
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
                        versionPill(title: proposal.label, isSelected: isSelected) {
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
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(isBlock ? PulsePalette.coral : PulsePalette.emerald)
                                .padding(.top, 2)
                            Text(isBlock ? "会拦截：" : "会放行：")
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(isBlock ? PulsePalette.coral : PulsePalette.emerald)
                            Text(ex.input)
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(PulsePalette.bodyText)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Color.black.opacity(0.28))
                )
            }
        }
    }

    private func versionPill(title: String, isSelected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
                .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.secondaryText)
                .padding(.horizontal, 10)
                .padding(.vertical, 4.5)
                .background(
                    Capsule(style: .continuous)
                        .fill(isSelected ? PulsePalette.sky.opacity(0.18) : Color.white.opacity(0.06))
                )
                .overlay(
                    Capsule(style: .continuous)
                        .stroke(isSelected ? PulsePalette.sky.opacity(0.42) : VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
                .contentShape(Capsule(style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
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
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(Color.white.opacity(0.84))
                                .padding(.horizontal, 8.5)
                                .padding(.vertical, 4)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill(Color.white.opacity(0.07))
                                )
                                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                        .disabled(isReviewInFlight || isDecisionInFlight)
                        .opacity((isReviewInFlight || isDecisionInFlight) ? 0.55 : 1.0)
                    }
                }
                .padding(.vertical, 1)
            }

            HStack(spacing: 8) {
                TextField("输入你的修改要求，例如：只拦截 Java Util，放行单测…", text: $customRefineText)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12))
                    .foregroundStyle(PulsePalette.primaryText)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6.5)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(Color.black.opacity(0.36))
                            .overlay(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                            )
                    )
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
        selectedVersion = snapshot.selectedVersion
        isEditing = snapshot.isEditing
        userEditedDraft = snapshot.userEditedDraft
        isFromRefine = snapshot.isFromRefine
        lastHandledReviewTimestamp = snapshot.review?.reviewedAt
        store.restoreAssetAiReview(snapshot.review, for: candidate.id)
    }

    // MARK: - 块 3：写入目标 + 预览 / 路径 ③ 白话结构化轻编辑

    private var targetPathBadge: (text: String, color: Color) {
        guard activeTarget.canWrite else {
            return ("目录不在本机 · 仅可复制", PulsePalette.warn)
        }
        let path = activeTarget.displayTargetPath
        if path.contains(".vigil/") {
            if path.contains(".vigil/projects/") {
                return ("项目私密 · 不脏 Git", PulsePalette.emerald.opacity(0.90))
            }
            return ("全局托管 · 可卸载", PulsePalette.emerald.opacity(0.90))
        }
        if path.hasPrefix("~/") {
            return ("全局托管 · 可卸载", PulsePalette.metaText)
        }
        return ("写入仓库 Git", PulsePalette.metaText)
    }

    private var targetAndPreviewBlock: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let options = candidate.targetOptions, options.count > 1 {
                targetOptionsRow(options)
            }

            HStack(spacing: 8) {
                Image(systemName: "doc.text")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(PulsePalette.secondaryText)

                Text(activeTarget.displayTargetPath)
                    .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(PulsePalette.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)

                let badge = targetPathBadge
                Text(badge.text)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(badge.color)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(Color.white.opacity(0.05))
                    )
                    .fixedSize()

                Spacer(minLength: 8)

                if review == nil && !isReviewInFlight && reviewError == nil {
                    Button {
                        awaitingRefineResponse = false
                        store.requestAssetAiReview(candidateId: candidate.id, force: false)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "wand.and.stars")
                                .font(.system(size: 10, weight: .semibold))
                            Text("AI 复核")
                                .font(.system(size: 11.5, weight: .medium))
                        }
                        .foregroundStyle(Color.white.opacity(0.76))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.white.opacity(0.06))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                                )
                        )
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .disabled(isDecisionInFlight)
                    .opacity(isDecisionInFlight ? 0.55 : 1.0)
                }

                Button {
                    toggleInlineEditMode()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isEditing ? "checkmark" : "pencil")
                            .font(.system(size: 10, weight: .semibold))
                        Text(isEditing ? "完成微调" : "手动微调")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .foregroundStyle(isEditing ? PulsePalette.emerald : Color.white.opacity(0.76))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(isEditing ? PulsePalette.emerald.opacity(0.14) : Color.white.opacity(0.06))
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .stroke(isEditing ? PulsePalette.emerald.opacity(0.32) : VigilSettingsTheme.groupBorder, lineWidth: 1)
                            )
                    )
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .disabled(isDecisionInFlight)
            }

            if isEditing {
                inlineEditorView
            } else {
                diffPreviewBox
                mechanismRow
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

    private func targetOptionsRow(_ options: [AssetTargetOption]) -> some View {
        HStack(spacing: 8) {
            Text("落盘至")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(PulsePalette.metaText)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(options) { option in
                        let isSelected = option.id == activeTarget.optionId
                        Button {
                            selectedOptionId = option.id
                            if selectedVersion == .original {
                                userEditedDraft = nil
                                initialEditorBaseline = nil
                                isEditing = false
                            }
                        } label: {
                            Text(option.label)
                                .font(.system(size: 11, weight: isSelected ? .semibold : .medium))
                                .foregroundStyle(isSelected ? PulsePalette.primaryText : PulsePalette.secondaryText)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                                .background(
                                    Capsule(style: .continuous)
                                        .fill(isSelected ? Color.white.opacity(0.14) : Color.white.opacity(0.05))
                                )
                                .overlay(
                                    Capsule(style: .continuous)
                                        .stroke(isSelected ? Color.white.opacity(0.28) : VigilSettingsTheme.groupBorder, lineWidth: 1)
                                )
                                .contentShape(Capsule(style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }
                .padding(.vertical, 1)
            }
        }
    }

    // MARK: - 非编辑态白盒预览

    @ViewBuilder
    private var diffPreviewBox: some View {
        let lines = previewLines
        if !lines.isEmpty {
            VStack(alignment: .leading, spacing: 3.5) {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    previewLineRow(line)
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.black.opacity(0.38))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
            )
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
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(isBlockedLine ? PulsePalette.coral : PulsePalette.emerald)
                    .padding(.top, 2)
                Text(displayText)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(isBlockedLine ? PulsePalette.coral.opacity(0.92) : PulsePalette.emerald.opacity(0.92))
                    .fixedSize(horizontal: false, vertical: true)
            }
        } else {
            Text(displayText.isEmpty ? " " : displayText)
                .font(.system(size: 11.5, design: .monospaced))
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
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.sectionTitle)

                TextField("输入规范标题…", text: titleBinding)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(PulsePalette.primaryText)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(Color.black.opacity(0.38))
                            .overlay(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                            )
                    )
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("规则正文")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.sectionTitle)

                TextEditor(text: bodyBinding)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(PulsePalette.primaryText)
                    .scrollContentBackground(.hidden)
                    .padding(8)
                    .frame(height: 84)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(Color.black.opacity(0.38))
                            .overlay(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                            )
                    )
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(Color.black.opacity(0.24))
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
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
                    .font(.system(size: 12, weight: .semibold))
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
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .frame(width: 112, alignment: .leading)

                    TextField("输入关键字或正则，例如 git checkout -b 或 static class", text: patternBinding)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(PulsePalette.primaryText)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6.5)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(Color.black.opacity(0.38))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                                )
                        )

                    Button {
                        regexModeBinding.wrappedValue.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: regexModeBinding.wrappedValue ? "checkmark.square.fill" : "square")
                                .font(.system(size: 11, weight: .semibold))
                            Text("按正则匹配")
                                .font(.system(size: 11.5, weight: .medium))
                        }
                        .foregroundStyle(regexModeBinding.wrappedValue ? PulsePalette.sky : PulsePalette.secondaryText)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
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
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .frame(width: 112, alignment: .leading)

                    TextField("**/*.java", text: filesBinding)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(PulsePalette.primaryText)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6.5)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(Color.black.opacity(0.38))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                                )
                        )
                }
            }

            // 4. 拦住时对 Agent 说的话
            HStack(alignment: .center, spacing: 10) {
                Text("拦住时对 Agent 说")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .frame(width: 112, alignment: .leading)

                TextField("输入拦截原因或引导提示…", text: reasonBinding)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12))
                    .foregroundStyle(PulsePalette.primaryText)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6.5)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(Color.black.opacity(0.38))
                            .overlay(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                            )
                    )
            }

            // 5. 0ms 本地沙箱测试框 + 一键示例芯片
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 10) {
                    Text("本地沙箱试测")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                        .frame(width: 112, alignment: .leading)

                    TextField("随手输一条命令或代码试测是否会被拦…", text: $sandboxSampleText)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(PulsePalette.primaryText)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6.5)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(Color.black.opacity(0.38))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                                )
                        )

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
                                        .font(.system(size: 9.5, weight: .semibold))
                                    Text("试测反例: \(currentL3.blockedExample)")
                                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                }
                                .foregroundStyle(PulsePalette.coral.opacity(0.90))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill(PulsePalette.coral.opacity(0.10))
                                )
                                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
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
                                        .font(.system(size: 9.5, weight: .semibold))
                                    Text("试测正例: \(currentL3.allowedExample)")
                                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                }
                                .foregroundStyle(PulsePalette.emerald.opacity(0.90))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .fill(PulsePalette.emerald.opacity(0.10))
                                )
                                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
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
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(PulsePalette.metaText)

                    if !currentL3.compiledRegexPattern.isEmpty {
                        Text(currentL3.compiledRegexPattern)
                            .font(.system(size: 10.5, design: .monospaced))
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
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(Color.black.opacity(0.36))
                    )
                }
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(Color.black.opacity(0.24))
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
        )
    }

    @ViewBuilder
    private func sandboxResultBadge(_ result: ExperienceSandboxResult) -> some View {
        switch result {
        case .matched:
            HStack(spacing: 4) {
                Image(systemName: "xmark.shield.fill")
                    .font(.system(size: 11, weight: .semibold))
                Text("会拦截")
                    .font(.system(size: 11.5, weight: .semibold))
            }
            .foregroundStyle(PulsePalette.coral)
            .padding(.horizontal, 9)
            .padding(.vertical, 4.5)
            .background(
                Capsule(style: .continuous)
                    .fill(PulsePalette.coral.opacity(0.15))
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(PulsePalette.coral.opacity(0.35), lineWidth: 1)
                    )
            )
            .fixedSize()

        case .allowed:
            HStack(spacing: 4) {
                Image(systemName: "checkmark.shield.fill")
                    .font(.system(size: 11, weight: .semibold))
                Text("会放行")
                    .font(.system(size: 11.5, weight: .semibold))
            }
            .foregroundStyle(PulsePalette.emerald)
            .padding(.horizontal, 9)
            .padding(.vertical, 4.5)
            .background(
                Capsule(style: .continuous)
                    .fill(PulsePalette.emerald.opacity(0.15))
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(PulsePalette.emerald.opacity(0.35), lineWidth: 1)
                    )
            )
            .fixedSize()

        case .invalidRegex:
            HStack(spacing: 4) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 11, weight: .semibold))
                Text("正则有误")
                    .font(.system(size: 11.5, weight: .semibold))
            }
            .foregroundStyle(PulsePalette.warn)
            .padding(.horizontal, 9)
            .padding(.vertical, 4.5)
            .background(
                Capsule(style: .continuous)
                    .fill(PulsePalette.warn.opacity(0.15))
                    .overlay(
                        Capsule(style: .continuous)
                            .stroke(PulsePalette.warn.opacity(0.35), lineWidth: 1)
                    )
            )
            .fixedSize()

        case .emptySample, .emptyRule:
            Text("0ms 就绪")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(PulsePalette.metaText)
                .padding(.horizontal, 8)
                .padding(.vertical, 4.5)
                .background(
                    Capsule(style: .continuous)
                        .fill(Color.white.opacity(0.05))
                )
                .fixedSize()
        }
    }

    // MARK: - 块 4：底部四分流行动栏

    private var bottomActionBar: some View {
        let isRedundantArchiveMode = (review?.verdict == .redundant) && (currentOverrideDraft == nil)

        return HStack(spacing: 8) {
            // 左侧：忽略 + 语义负反馈下拉 + 复制内容
            HStack(spacing: 0) {
                Button {
                    store.submitAssetDecision(
                        candidateId: candidate.id,
                        action: .dismiss
                    )
                } label: {
                    Text("忽略")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.84))
                        .padding(.leading, 11)
                        .padding(.trailing, 8)
                        .padding(.vertical, 6.5)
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
                        store.submitAssetDecision(
                            candidateId: candidate.id,
                            action: .dismiss,
                            dismissReason: .oneOff
                        )
                    }
                    Button("规则太宽容易误伤") {
                        store.submitAssetDecision(
                            candidateId: candidate.id,
                            action: .dismiss,
                            dismissReason: .tooBroad
                        )
                    }
                    Button("价值偏低") {
                        store.submitAssetDecision(
                            candidateId: candidate.id,
                            action: .dismiss,
                            dismissReason: .lowValue
                        )
                    }
                } label: {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.70))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6.5)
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
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.white.opacity(0.05))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .stroke(Color.white.opacity(0.10), lineWidth: 1)
                    )
            )
            .opacity(isDecisionInFlight ? 0.6 : 1.0)

            Button {
                store.copyToClipboard(effectiveDraftContent, toast: "内容已复制")
            } label: {
                HStack(spacing: 4.5) {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 11, weight: .medium))
                    Text("复制")
                        .font(.system(size: 12, weight: .medium))
                }
                .foregroundStyle(PulsePalette.secondaryText)
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            Spacer(minLength: 8)

            // 右侧主 CTA（唯一高亮按钮）
            if isRedundantArchiveMode {
                VigilActionButton(
                    title: isDecisionInFlight ? "归档中…" : "确认已覆盖并归档",
                    icon: isDecisionInFlight ? "hourglass" : "archivebox",
                    tone: .emerald
                ) {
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
                VigilActionButton(
                    title: isDecisionInFlight ? "写入中…" : primaryCtaTitle,
                    icon: isDecisionInFlight ? "hourglass" : exportMeta.icon,
                    tone: .primary
                ) {
                    store.submitAssetDecision(
                        candidateId: candidate.id,
                        action: .promote,
                        targetOptionId: activeTarget.optionId,
                        overrideDraft: currentOverrideDraft
                    )
                }
                .disabled(isDecisionInFlight)
                .opacity(isDecisionInFlight ? 0.65 : 1.0)
            } else {
                Text("目录不在本机，可先复制内容")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(PulsePalette.warn)
            }
        }
        .padding(.top, 2)
    }

    private func formattedEvidenceDate(_ timestampMs: Double) -> String? {
        guard timestampMs > 0, timestampMs.isFinite else { return nil }
        let date = Date(timeIntervalSince1970: timestampMs / 1000.0)
        let components = Calendar.current.dateComponents([.month, .day], from: date)
        guard let month = components.month, let day = components.day else { return nil }
        return String(format: "%02d-%02d", month, day)
    }
}
