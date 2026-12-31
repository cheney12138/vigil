import AppKit
import Foundation
import SwiftUI

// ============================================================================
// CodeAndContractRulesSection — 代码规则（codeRules）与结束前必检（deliveryContracts）
//
// 设计与渲染红线：
// 1. 严禁使用 `.blur(...)`、`.compositingGroup()`、`.transition(.move(edge: .top))`、
//    `matchedGeometryEffect`、渐变文字或 emoji 图标；
// 2. 生效范围选择器统一使用自定义深色 Popover（`VigilDarkRuleScopePicker`），
//    不使用系统亮雾玻璃 `Menu`；
// 3. 按钮统一 `.focusable(false).focusEffectDisabled()` 与 `VigilSubtlePressButtonStyle`；
// 4. 所有动效响应 `@Environment(\.accessibilityReduceMotion)`。
// ============================================================================

// MARK: - 纯校验与解析辅助

enum CodeAndContractPolicyValidator {
    private static let skippedShellSetupPrefixes: Set<String> = [
        "cd", "pushd", "export", "source", ".",
    ]

    private static let transparentRunnerPrefixes: Set<String> = [
        "npx", "bunx", "pnpx", "uvx",
    ]

    private static let packageManagerRunners: Set<String> = [
        "npm", "pnpm", "yarn", "bun", "swift", "cargo", "mvn", "gradle", "go", "pytest",
        "python", "python3", "vitest", "jest", "xcodebuild", "mcak", "docker", "make",
    ]

    private static let valueTakingFlags: Set<String> = [
        "-C", "-c", "--package-path", "--prefix", "--cwd", "--filter", "-f", "--file",
        "-p", "--project", "--config",
    ]

    static func parsePatterns(_ raw: String) -> [String] {
        let separators = CharacterSet(charactersIn: "\n\r,，")
        var seen: Set<String> = []
        var result: [String] = []

        for part in raw.components(separatedBy: separators) {
            let trimmed = part.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            result.append(trimmed)
        }
        return result
    }

    static func validateRegex(_ pattern: String) -> (isValid: Bool, errorMessage: String?) {
        let trimmed = pattern.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return (false, nil)
        }
        do {
            _ = try NSRegularExpression(pattern: trimmed)
            return (true, nil)
        } catch {
            return (false, "正则表达式语法无效，请检查括号、字符集或转义")
        }
    }

    static func testForbidPattern(_ pattern: String, sampleLine: String) -> Bool? {
        let trimmedPattern = pattern.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSample = sampleLine.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPattern.isEmpty, !trimmedSample.isEmpty else {
            return nil
        }
        guard let regex = try? NSRegularExpression(pattern: trimmedPattern) else {
            return nil
        }
        let range = NSRange(sampleLine.startIndex..<sampleLine.endIndex, in: sampleLine)
        return regex.firstMatch(in: sampleLine, range: range) != nil
    }

    static func deriveVerifyPatterns(from verifyHint: String) -> [String] {
        let segments = splitShellSegments(verifyHint)
        var seen: Set<String> = []
        var patterns: [String] = []

        for segment in segments {
            guard let regex = deriveRegexForSingleCommand(segment),
                  validateRegex(regex).isValid,
                  seen.insert(regex).inserted else {
                continue
            }
            patterns.append(regex)
        }
        return patterns
    }

    static func cleanReason(_ raw: String) -> String {
        raw.replacingOccurrences(of: "`", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func normalizedProjectPath(_ rawPath: String) -> String {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let expanded = (trimmed as NSString).expandingTildeInPath
        let standardized = URL(fileURLWithPath: expanded).standardizedFileURL.path
        if standardized.count > 1 && standardized.hasSuffix("/") {
            return String(standardized.dropLast())
        }
        return standardized
    }

    static func resolvedTargetCwd(_ selected: String?, fallback: String?) -> String? {
        if let selected {
            let normalized = normalizedProjectPath(selected)
            if !normalized.isEmpty { return normalized }
        }
        if let fallback {
            let normalized = normalizedProjectPath(fallback)
            if !normalized.isEmpty { return normalized }
        }
        return nil
    }

    static func abbreviatedPath(_ path: String) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        if path == home { return "~" }
        if path.hasPrefix(home + "/") {
            return "~/" + String(path.dropFirst(home.count + 1))
        }
        return path
    }

    static func scopeBadgeTitle(scope: PolicyRuleScope, projectName: String?) -> String {
        let trimmedProject = projectName?.trimmingCharacters(in: .whitespacesAndNewlines)
        switch scope {
        case .global:
            return "全局"
        case .privateProject:
            if let trimmedProject, !trimmedProject.isEmpty {
                return "项目 · \(trimmedProject)"
            }
            return "仅指定项目"
        case .repo:
            if let trimmedProject, !trimmedProject.isEmpty {
                return "仓库只读 · \(trimmedProject)"
            }
            return "仓库只读"
        }
    }

    static func toggleGlobChip(_ chip: String, in raw: String) -> String {
        var existing = parsePatterns(raw)
        if let index = existing.firstIndex(of: chip) {
            existing.remove(at: index)
        } else {
            existing.append(chip)
        }
        return existing.joined(separator: ", ")
    }

    static func looksLikeCommentLine(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.hasPrefix("//")
            || trimmed.hasPrefix("#")
            || trimmed.hasPrefix("/*")
            || trimmed.hasPrefix("*")
            || trimmed.hasPrefix("--")
    }

    @MainActor
    static func openGlobalPolicyFile(store: PulseStore) {
        let fm = FileManager.default
        let fileURL: URL
        if let rawPath = store.approvalAudit.globalPolicyPath?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawPath.isEmpty {
            let expanded = (rawPath as NSString).expandingTildeInPath
            fileURL = URL(fileURLWithPath: expanded, isDirectory: false)
        } else {
            fileURL = fm.homeDirectoryForCurrentUser
                .appendingPathComponent(".agentpulse/rules.json", isDirectory: false)
        }

        if !fm.fileExists(atPath: fileURL.path) {
            let dirURL = fileURL.deletingLastPathComponent()
            try? fm.createDirectory(at: dirURL, withIntermediateDirectories: true)
            if let data = "{\n  \"commandGuards\": [],\n  \"codeRules\": [],\n  \"deliveryContracts\": []\n}\n".data(using: .utf8) {
                try? data.write(to: fileURL, options: .atomic)
            }
        }
        AgentInstructionFileResolver.openFileURL(fileURL)
    }

    // MARK: Private Shell Segment Helpers

    private static func splitShellSegments(_ raw: String) -> [String] {
        let normalized = raw
            .replacingOccurrences(of: "\\\n", with: " ")
            .replacingOccurrences(of: "\r\n", with: "\n")
        var segments: [String] = [normalized]
        for delimiter in ["\n", "&&", "||", ";"] {
            segments = segments.flatMap { $0.components(separatedBy: delimiter) }
        }
        return segments
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private static func deriveRegexForSingleCommand(_ segment: String) -> String? {
        let tokens = tokenizeShell(segment)
        guard !tokens.isEmpty else { return nil }

        var idx = 0
        if tokens[idx] == "env" {
            idx += 1
        }
        while idx < tokens.count && isEnvAssignment(tokens[idx]) {
            idx += 1
        }
        guard idx < tokens.count else { return nil }

        let headLower = normalizedExecutable(tokens[idx]).lowercased()
        if skippedShellSetupPrefixes.contains(headLower) {
            return nil
        }

        if headLower == "sudo", idx + 1 < tokens.count {
            idx += 1
        }

        let execName = normalizedExecutable(tokens[idx])
        guard !execName.isEmpty else { return nil }

        var optionalRunnerPrefix: String?
        if transparentRunnerPrefixes.contains(execName.lowercased()), idx + 1 < tokens.count {
            optionalRunnerPrefix = execName
            idx += 1
        }

        let primaryExec = normalizedExecutable(tokens[idx])
        guard !primaryExec.isEmpty else { return nil }

        var coreTokens: [String] = [primaryExec]
        var cursor = idx + 1
        let maxCoreCount = primaryExec.lowercased() == "npm" || primaryExec.lowercased() == "pnpm" || primaryExec.lowercased() == "yarn" || primaryExec.lowercased() == "bun" ? 3 : 2

        while cursor < tokens.count && coreTokens.count < maxCoreCount {
            let tok = tokens[cursor]
            if tok.hasPrefix("-") {
                if valueTakingFlags.contains(tok), cursor + 1 < tokens.count {
                    cursor += 2
                } else {
                    cursor += 1
                }
                continue
            }
            if tok.contains("/") || tok.hasPrefix(".") {
                break
            }
            if packageManagerRunners.contains(primaryExec.lowercased()) || coreTokens.count == 1 {
                coreTokens.append(tok)
                cursor += 1
                continue
            }
            break
        }

        let escapedCore = coreTokens.map { NSRegularExpression.escapedPattern(for: $0) }
        let body = escapedCore.joined(separator: #"\s+"#)
        let coreFirst = coreTokens.first ?? ""
        let coreLast = coreTokens.last ?? ""

        let candidate: String
        if let runner = optionalRunnerPrefix {
            let escapedRunner = NSRegularExpression.escapedPattern(for: runner)
            let lead = shouldAddLeadingBoundary(to: runner) && shouldAddLeadingBoundary(to: coreFirst) ? #"\b"# : ""
            let trail = shouldAddTrailingBoundary(to: coreLast) ? #"\b"# : ""
            candidate = "\(lead)(?:\(escapedRunner)\\s+)?\(body)\(trail)"
        } else {
            let lead = shouldAddLeadingBoundary(to: coreFirst) ? #"\b"# : ""
            let trail = shouldAddTrailingBoundary(to: coreLast) ? #"\b"# : ""
            candidate = "\(lead)\(body)\(trail)"
        }

        if matches(candidate, in: segment) {
            return candidate
        }

        let fallbackEscaped = NSRegularExpression.escapedPattern(for: primaryExec)
        let lead = shouldAddLeadingBoundary(to: primaryExec) ? #"\b"# : ""
        let trail = shouldAddTrailingBoundary(to: primaryExec) ? #"\b"# : ""
        let fallback = "\(lead)\(fallbackEscaped)\(trail)"
        return matches(fallback, in: segment) ? fallback : nil
    }

    private static func tokenizeShell(_ command: String) -> [String] {
        var tokens: [String] = []
        var current = ""
        var quote: Character?
        var escaping = false

        for ch in command {
            if escaping {
                current.append(ch)
                escaping = false
                continue
            }
            if ch == "\\" && quote != "'" {
                escaping = true
                continue
            }
            if let activeQuote = quote {
                if ch == activeQuote {
                    quote = nil
                } else {
                    current.append(ch)
                }
                continue
            }
            if ch == "\"" || ch == "'" {
                quote = ch
                continue
            }
            if ch.isWhitespace {
                if !current.isEmpty {
                    tokens.append(current)
                    current = ""
                }
            } else {
                current.append(ch)
            }
        }
        if !current.isEmpty {
            tokens.append(current)
        }
        return tokens
    }

    private static func normalizedExecutable(_ raw: String) -> String {
        if raw.contains("/") {
            return URL(fileURLWithPath: raw).lastPathComponent
        }
        return raw
    }

    private static func isEnvAssignment(_ token: String) -> Bool {
        guard let eqIndex = token.firstIndex(of: "="), eqIndex > token.startIndex else { return false }
        let key = token[..<eqIndex]
        return key.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" }
    }

    private static func shouldAddLeadingBoundary(to token: String) -> Bool {
        guard let first = token.unicodeScalars.first else { return false }
        return CharacterSet.alphanumerics.contains(first) || first == "_"
    }

    private static func shouldAddTrailingBoundary(to token: String) -> Bool {
        guard let last = token.unicodeScalars.last else { return false }
        return CharacterSet.alphanumerics.contains(last) || last == "_"
    }

    private static func matches(_ pattern: String, in text: String) -> Bool {
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return false }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.firstMatch(in: text, range: range) != nil
    }
}

// MARK: - 共享私有选项与表单状态模型

private enum PolicyScopeOption: String, CaseIterable, Hashable {
    case global
    case privateProject

    var title: String {
        switch self {
        case .global: return "全局生效"
        case .privateProject: return "仅指定项目"
        }
    }
}

private enum CodeRuleModeOption: String, CaseIterable, Hashable {
    case boundary
    case commentPolicy
    case patternOrProtect

    var title: String {
        switch self {
        case .boundary: return "架构边界"
        case .commentPolicy: return "注释规范"
        case .patternOrProtect: return "正则 / 路径保护"
        }
    }
}

private enum CodeRuleSeverityOption: String, CaseIterable, Hashable {
    case red
    case amber

    init(rawSeverity: String) {
        self = rawSeverity.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "amber"
            ? .amber
            : .red
    }

    var title: String {
        switch self {
        case .red: return "禁止写入"
        case .amber: return "仅告警"
        }
    }

    var tint: Color {
        switch self {
        case .red: return PulsePalette.coral
        case .amber: return PulsePalette.amber
        }
    }
}

private struct CodeRuleFormState: Equatable {
    var scope: PolicyScopeOption = .global
    var projectCwd: String? = nil
    var reason: String = ""
    var filesRaw: String = ""
    var excludeRaw: String = ""
    var mode: CodeRuleModeOption = .patternOrProtect
    var isProtectPath: Bool = false
    var forbidPattern: String = ""
    var forbidImportsFromRaw: String = ""
    var commentPolicyPreset: CommentPolicyPresetOption = .off
    var commentPolicy: CommentPolicyConfig = .off
    var ignoreCommentLines: Bool = true
    var severity: CodeRuleSeverityOption = .red
    var fixHint: String = ""
    var excludeProjects: [String] = []
    var sampleLine: String = ""
    var isSandboxExpanded: Bool = false

    static func fromDraft(_ draft: CodeRulePrefillDraft, defaultProjectCwd: String?) -> CodeRuleFormState {
        let normalizedCwd = draft.cwd.map(CodeAndContractPolicyValidator.normalizedProjectPath)
            .flatMap { $0.isEmpty ? nil : $0 }
        let useProject = draft.scope == .privateProject && (normalizedCwd ?? defaultProjectCwd) != nil
        let resolvedMode: CodeRuleModeOption
        if !draft.forbidImportsFrom.isEmpty {
            resolvedMode = .boundary
        } else if draft.commentPolicy?.isActive == true {
            resolvedMode = .commentPolicy
        } else {
            resolvedMode = .patternOrProtect
        }
        let cp = draft.commentPolicy ?? .off
        return CodeRuleFormState(
            scope: useProject ? .privateProject : .global,
            projectCwd: normalizedCwd ?? defaultProjectCwd,
            reason: draft.reason,
            filesRaw: draft.files.joined(separator: ", "),
            excludeRaw: draft.exclude.joined(separator: ", "),
            mode: resolvedMode,
            isProtectPath: draft.protectPath,
            forbidPattern: draft.forbidPattern,
            forbidImportsFromRaw: draft.forbidImportsFrom.joined(separator: ", "),
            commentPolicyPreset: CommentPolicyPresetOption.infer(from: cp),
            commentPolicy: cp,
            ignoreCommentLines: draft.ignoreCommentLines,
            severity: CodeRuleSeverityOption(rawSeverity: draft.severity),
            fixHint: draft.fixHint,
            sampleLine: "",
            isSandboxExpanded: resolvedMode == .patternOrProtect && !draft.protectPath && !draft.forbidPattern.isEmpty
        )
    }

    static func fromPersisted(_ rule: PersistedCodeRuleSummary, defaultProjectCwd: String?) -> CodeRuleFormState {
        let normalizedCwd = rule.cwd.map(CodeAndContractPolicyValidator.normalizedProjectPath)
            .flatMap { $0.isEmpty ? nil : $0 }
        let useProject = rule.scope == .privateProject
        let resolvedMode: CodeRuleModeOption
        if !rule.normalizedForbidImportsFrom.isEmpty {
            resolvedMode = .boundary
        } else if rule.commentPolicy?.isActive == true {
            resolvedMode = .commentPolicy
        } else {
            resolvedMode = .patternOrProtect
        }
        let cp = rule.commentPolicy ?? .off
        return CodeRuleFormState(
            scope: useProject ? .privateProject : .global,
            projectCwd: useProject ? (normalizedCwd ?? defaultProjectCwd) : defaultProjectCwd,
            reason: rule.reason,
            filesRaw: rule.files.joined(separator: ", "),
            excludeRaw: rule.exclude.joined(separator: ", "),
            mode: resolvedMode,
            isProtectPath: rule.protectPath,
            forbidPattern: rule.forbidPattern ?? "",
            forbidImportsFromRaw: rule.normalizedForbidImportsFrom.joined(separator: ", "),
            commentPolicyPreset: CommentPolicyPresetOption.infer(from: cp),
            commentPolicy: cp,
            ignoreCommentLines: rule.ignoreCommentLines,
            severity: CodeRuleSeverityOption(rawSeverity: rule.severity),
            fixHint: rule.fixHint ?? "",
            excludeProjects: rule.normalizedExcludeProjects,
            sampleLine: "",
            isSandboxExpanded: false
        )
    }
}

private struct DeliveryContractFormState: Equatable {
    var scope: PolicyScopeOption = .global
    var projectCwd: String? = nil
    var label: String = ""
    var whenModifiedRaw: String = ""
    var excludeRaw: String = ""
    var verifyHint: String = ""
    var requireVerifyRaw: String = ""
    var excludeProjects: [String] = []

    static func fromDraft(_ draft: DeliveryContractPrefillDraft, defaultProjectCwd: String?) -> DeliveryContractFormState {
        let normalizedCwd = draft.cwd.map(CodeAndContractPolicyValidator.normalizedProjectPath)
            .flatMap { $0.isEmpty ? nil : $0 }
        let useProject = draft.scope == .privateProject && (normalizedCwd ?? defaultProjectCwd) != nil
        let initialPatterns: [String]
        if !draft.requireVerify.isEmpty {
            initialPatterns = draft.requireVerify
        } else {
            initialPatterns = CodeAndContractPolicyValidator.deriveVerifyPatterns(from: draft.verifyHint)
        }
        return DeliveryContractFormState(
            scope: useProject ? .privateProject : .global,
            projectCwd: normalizedCwd ?? defaultProjectCwd,
            label: draft.label,
            whenModifiedRaw: draft.whenModified.joined(separator: ", "),
            excludeRaw: draft.exclude.joined(separator: ", "),
            verifyHint: draft.verifyHint,
            requireVerifyRaw: initialPatterns.joined(separator: "\n")
        )
    }

    static func fromPersisted(
        _ contract: PersistedDeliveryContractSummary,
        defaultProjectCwd: String?
    ) -> DeliveryContractFormState {
        let normalizedCwd = contract.cwd.map(CodeAndContractPolicyValidator.normalizedProjectPath)
            .flatMap { $0.isEmpty ? nil : $0 }
        let useProject = contract.scope == .privateProject
        return DeliveryContractFormState(
            scope: useProject ? .privateProject : .global,
            projectCwd: useProject ? (normalizedCwd ?? defaultProjectCwd) : defaultProjectCwd,
            label: contract.label,
            whenModifiedRaw: contract.whenModified.joined(separator: ", "),
            excludeRaw: contract.exclude.joined(separator: ", "),
            verifyHint: contract.verifyHint,
            requireVerifyRaw: contract.requireVerify.joined(separator: "\n"),
            excludeProjects: contract.normalizedExcludeProjects
        )
    }
}

// MARK: - 深色生效范围选择 Popover（全局 + 指定项目统一入口，替代两段式隐藏下拉框）

struct VigilDarkRuleScopePicker: View {
    let knownProjects: [KnownProjectOption]
    @Binding var isGlobal: Bool
    @Binding var selectedCwd: String?
    let onPickCustomFolder: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isPresented = false
    @State private var isTriggerHovered = false
    @State private var searchQuery = ""
    @State private var hoveredOptionId: String? = nil

    static func triggerLabel(
        isGlobal: Bool,
        selectedCwd: String?,
        knownProjects: [KnownProjectOption]
    ) -> String {
        if isGlobal {
            return "全局（所有项目）"
        }
        let normalized = selectedCwd.map(CodeAndContractPolicyValidator.normalizedProjectPath) ?? ""
        if let matched = knownProjects.first(where: { $0.cwd == normalized }) {
            return "仅 \(matched.name)"
        }
        if !normalized.isEmpty {
            let last = URL(fileURLWithPath: normalized).lastPathComponent
            let name = last.isEmpty ? normalized : last
            return "仅 \(name)"
        }
        return "选择指定项目…"
    }

    static func matchesGlobalQuery(_ rawQuery: String) -> Bool {
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else { return true }
        return "全局（所有项目）".contains(trimmed)
            || "所有项目".contains(trimmed)
            || "全部项目".contains(trimmed)
            || "global".contains(trimmed)
            || "all".contains(trimmed)
    }

    private var normalizedSelectedCwd: String {
        selectedCwd.map(CodeAndContractPolicyValidator.normalizedProjectPath) ?? ""
    }

    private var displayName: String {
        Self.triggerLabel(
            isGlobal: isGlobal,
            selectedCwd: selectedCwd,
            knownProjects: knownProjects
        )
    }

    private var showGlobalOption: Bool {
        Self.matchesGlobalQuery(searchQuery)
    }

    private var filteredProjects: [KnownProjectOption] {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else { return knownProjects }
        return knownProjects.filter {
            $0.name.lowercased().contains(trimmed)
                || $0.cwd.lowercased().contains(trimmed)
        }
    }

    var body: some View {
        let hasSelection = isGlobal || !normalizedSelectedCwd.isEmpty
        let helpText: String = {
            if isGlobal {
                return "当前对本机所有项目生效；点击可切换为仅对指定项目生效"
            }
            if !normalizedSelectedCwd.isEmpty {
                return "仅对 \(normalizedSelectedCwd) 生效；点击可切换其他项目或全局"
            }
            return "点击选择该规则对所有项目或指定项目生效"
        }()

        Button {
            isPresented.toggle()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: isGlobal ? "globe" : "folder")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(PulsePalette.sky)

                Text(displayName)
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(hasSelection ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.metaText)
                    .lineLimit(1)
                    .truncationMode(.middle)

                Image(systemName: "chevron.down")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .rotationEffect(.degrees(isPresented ? 180 : 0))
                    .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isPresented)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(VigilSettingsTheme.codeSurface)
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .fill(
                                Color.white.opacity(
                                    isPresented ? 0.06 : (isTriggerHovered ? 0.04 : 0.0)
                                )
                            )
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .stroke(
                                (isTriggerHovered || isPresented)
                                    ? Color.white.opacity(0.18)
                                    : VigilSettingsTheme.groupBorder,
                                lineWidth: 1
                            )
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { isTriggerHovered = $0 }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isTriggerHovered)
        .help(helpText)
        .onChange(of: isPresented) { _, presented in
            if !presented {
                searchQuery = ""
                hoveredOptionId = nil
            }
        }
        .popover(isPresented: $isPresented, arrowEdge: .bottom) {
            popoverContent
                .presentationBackground(VigilSettingsTheme.popoverBackground)
        }
    }

    private var popoverContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            if showGlobalOption {
                globalScopeRow

                Rectangle()
                    .fill(VigilSettingsTheme.rowDivider)
                    .frame(height: 1)
            }

            Text("仅对指定项目生效")
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .padding(.horizontal, 4)

            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)

                TextField("搜索项目名或路径", text: $searchQuery)
                    .textFieldStyle(.plain)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                if !searchQuery.isEmpty {
                    Button {
                        searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                    }
                    .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
            .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)

            if filteredProjects.isEmpty {
                Text(knownProjects.isEmpty ? "暂无已知项目，请点击下方选择文件夹" : "未找到匹配的项目")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.vertical, 12)
            } else {
                ScrollView(.vertical, showsIndicators: true) {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(filteredProjects) { project in
                            projectRow(project)
                        }
                    }
                }
                .frame(maxHeight: 210)
            }

            Rectangle()
                .fill(VigilSettingsTheme.rowDivider)
                .frame(height: 1)

            Button {
                isPresented = false
                onPickCustomFolder()
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "folder.badge.plus")
                        .font(VigilSettingsTypography.control)
                        .foregroundStyle(PulsePalette.sky)

                    Text("选择其他文件夹…")
                        .font(VigilSettingsTypography.control)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(Color.white.opacity(hoveredOptionId == "__custom__" ? 0.07 : 0.0))
                )
                .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
            }
            .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
            .focusable(false)
            .focusEffectDisabled()
            .onHover { hovering in
                hoveredOptionId = hovering ? "__custom__" : (hoveredOptionId == "__custom__" ? nil : hoveredOptionId)
            }
        }
        .padding(10)
        .frame(width: 316)
    }

    private var globalScopeRow: some View {
        let isHovered = hoveredOptionId == "__global__"

        return Button {
            isGlobal = true
            isPresented = false
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "globe")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(isGlobal ? PulsePalette.sky : VigilSettingsTheme.metaText)

                VStack(alignment: .leading, spacing: 2) {
                    Text("全局（所有项目）")
                        .font(isGlobal ? VigilSettingsTypography.controlStrong : VigilSettingsTypography.control)
                        .foregroundStyle(isGlobal ? VigilSettingsTheme.cardTitle : VigilSettingsTheme.rowTitle)
                        .lineLimit(1)

                    Text("对本机所有项目生效")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if isGlobal {
                    Image(systemName: "checkmark")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(PulsePalette.sky)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(
                        isGlobal
                            ? PulsePalette.sky.opacity(0.14)
                            : Color.white.opacity(isHovered ? 0.06 : 0.0)
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            hoveredOptionId = hovering ? "__global__" : (hoveredOptionId == "__global__" ? nil : hoveredOptionId)
        }
    }

    private func projectRow(_ project: KnownProjectOption) -> some View {
        let isSelected = !isGlobal && project.cwd == normalizedSelectedCwd
        let isHovered = hoveredOptionId == project.cwd
        let abbreviated = CodeAndContractPolicyValidator.abbreviatedPath(project.cwd)

        return Button {
            selectedCwd = project.cwd
            isGlobal = false
            isPresented = false
        } label: {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(project.name)
                        .font(isSelected ? VigilSettingsTypography.controlStrong : VigilSettingsTypography.control)
                        .foregroundStyle(isSelected ? VigilSettingsTheme.cardTitle : VigilSettingsTheme.rowTitle)
                        .lineLimit(1)

                    Text(abbreviated)
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if isSelected {
                    Image(systemName: "checkmark")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(PulsePalette.sky)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(
                        isSelected
                            ? PulsePalette.sky.opacity(0.14)
                            : Color.white.opacity(isHovered ? 0.06 : 0.0)
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            hoveredOptionId = hovering ? project.cwd : (hoveredOptionId == project.cwd ? nil : hoveredOptionId)
        }
    }
}

// MARK: - 深色豁免项目（跳过此规则）多选 Popover（用于全局规则）

struct VigilRuleExcludeProjectsPicker: View {
    let knownProjects: [KnownProjectOption]
    let excludedPaths: [String]
    var compact: Bool = false
    var emptyLabel: String = "无豁免项目"
    var compactEmptyLabel: String = "全部项目生效"
    var selectedPrefix: String = "豁免"
    var compactSelectedPrefix: String = "已豁免"
    var popoverTitle: String = "豁免项目（不触发此规则）"
    var popoverSubtitle: String = "默认对所有项目生效；勾选的项目及其 worktree 跳过此规则"
    var clearLabel: String = "取消全部豁免"
    var helpEmptyText: String = "当前对所有项目生效；点击可选择豁免不触发此规则的项目（及其 worktree）"
    var helpSelectedPrefix: String = "对所有项目生效，已豁免"
    var accentTint: Color = PulsePalette.amber
    var emptyIconName: String = "globe"
    var selectedIconName: String = "checkmark.shield.fill"
    var triggerLabelOverride: String? = nil
    var popoverPrecedenceNote: String? = nil
    let onChange: ([String]) -> Void
    let onPickCustomFolder: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isPresented = false
    @State private var isTriggerHovered = false
    @State private var searchQuery = ""

    static func normalizedPaths(_ paths: [String]) -> [String] {
        var seen: Set<String> = []
        var result: [String] = []
        for raw in paths {
            let normalized = CodeAndContractPolicyValidator.normalizedProjectPath(raw)
            guard !normalized.isEmpty, seen.insert(normalized).inserted else { continue }
            result.append(normalized)
        }
        return result
    }

    static func adding(_ path: String, to paths: [String]) -> [String] {
        normalizedPaths(paths + [path])
    }

    static func toggling(_ path: String, in paths: [String]) -> [String] {
        let normalizedTarget = CodeAndContractPolicyValidator.normalizedProjectPath(path)
        guard !normalizedTarget.isEmpty else { return normalizedPaths(paths) }
        var current = normalizedPaths(paths)
        if let index = current.firstIndex(of: normalizedTarget) {
            current.remove(at: index)
        } else {
            current.append(normalizedTarget)
        }
        return current
    }

    static func projectDisplayName(
        for path: String,
        knownProjects: [KnownProjectOption]
    ) -> String {
        let normalized = CodeAndContractPolicyValidator.normalizedProjectPath(path)
        guard !normalized.isEmpty else { return path }
        if let matched = knownProjects.first(where: {
            CodeAndContractPolicyValidator.normalizedProjectPath($0.cwd) == normalized
        }) {
            let trimmedName = matched.name.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedName.isEmpty {
                return trimmedName
            }
        }
        let last = URL(fileURLWithPath: normalized).lastPathComponent
        return last.isEmpty ? normalized : last
    }

    static func summaryLabel(
        for excludedPaths: [String],
        knownProjects: [KnownProjectOption],
        compact: Bool = false,
        emptyLabel: String = "无豁免项目",
        compactEmptyLabel: String = "全部项目生效",
        selectedPrefix: String = "豁免",
        compactSelectedPrefix: String = "已豁免"
    ) -> String {
        let normalized = normalizedPaths(excludedPaths)
        guard let first = normalized.first else {
            return compact ? compactEmptyLabel : emptyLabel
        }
        let firstName = projectDisplayName(for: first, knownProjects: knownProjects)
        if normalized.count == 1 {
            return compact ? "\(compactSelectedPrefix) \(firstName)" : "\(selectedPrefix) \(firstName)"
        }
        return compact
            ? "\(compactSelectedPrefix) \(normalized.count) 个项目"
            : "\(selectedPrefix) \(normalized.count) 个项目（\(firstName) 等）"
    }

    static func mergedOptions(
        knownProjects: [KnownProjectOption],
        excludedPaths: [String]
    ) -> [KnownProjectOption] {
        var seen: Set<String> = []
        var options: [KnownProjectOption] = []
        for project in knownProjects {
            let normalized = CodeAndContractPolicyValidator.normalizedProjectPath(project.cwd)
            guard !normalized.isEmpty, seen.insert(normalized).inserted else { continue }
            let trimmedName = project.name.trimmingCharacters(in: .whitespacesAndNewlines)
            let fallbackName = URL(fileURLWithPath: normalized).lastPathComponent
            options.append(KnownProjectOption(
                cwd: normalized,
                name: trimmedName.isEmpty ? (fallbackName.isEmpty ? normalized : fallbackName) : trimmedName
            ))
        }
        for raw in excludedPaths {
            let normalized = CodeAndContractPolicyValidator.normalizedProjectPath(raw)
            guard !normalized.isEmpty, seen.insert(normalized).inserted else { continue }
            let name = projectDisplayName(for: normalized, knownProjects: knownProjects)
            options.append(KnownProjectOption(cwd: normalized, name: name))
        }
        return options
    }

    private func triggerTitle(normalized: [String]) -> String {
        if let triggerLabelOverride {
            return triggerLabelOverride
        }
        return Self.summaryLabel(
            for: normalized,
            knownProjects: knownProjects,
            compact: compact,
            emptyLabel: emptyLabel,
            compactEmptyLabel: compactEmptyLabel,
            selectedPrefix: selectedPrefix,
            compactSelectedPrefix: compactSelectedPrefix
        )
    }

    private func triggerHelpText(normalized: [String], hasExclusions: Bool) -> String {
        if hasExclusions {
            let names = normalized.map {
                Self.projectDisplayName(for: $0, knownProjects: knownProjects)
            }.joined(separator: "、")
            return "\(helpSelectedPrefix)：\(names)（及其 worktree）；点击调整"
        }
        return helpEmptyText
    }

    var body: some View {
        let normalized = Self.normalizedPaths(excludedPaths)
        let hasExclusions = !normalized.isEmpty
        let resolvedTitle = triggerTitle(normalized: normalized)

        let button = Button {
            isPresented.toggle()
        } label: {
            if compact {
                compactTriggerLabel(hasExclusions: hasExclusions, title: resolvedTitle)
            } else {
                regularTriggerLabel(hasExclusions: hasExclusions, title: resolvedTitle)
            }
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .fixedSize(horizontal: true, vertical: false)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { isTriggerHovered = $0 }
        .onChange(of: isPresented) { _, presented in
            if !presented {
                searchQuery = ""
            }
        }
        .popover(isPresented: $isPresented, arrowEdge: .bottom) {
            popoverContent(normalized: normalized, hasExclusions: hasExclusions)
                .presentationBackground(VigilSettingsTheme.popoverBackground)
        }

        if compact {
            button
        } else {
            button.help(triggerHelpText(normalized: normalized, hasExclusions: hasExclusions))
        }
    }

    private func regularTriggerLabel(hasExclusions: Bool, title: String) -> some View {
        let strokeColor: Color = {
            if hasExclusions {
                return accentTint.opacity((isTriggerHovered || isPresented) ? 0.56 : 0.36)
            }
            return (isTriggerHovered || isPresented)
                ? Color.white.opacity(0.18)
                : VigilSettingsTheme.groupBorder
        }()

        return HStack(spacing: 6) {
            Image(systemName: hasExclusions ? selectedIconName : emptyIconName)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(hasExclusions ? accentTint : VigilSettingsTheme.metaText)

            Text(title)
                .font(VigilSettingsTypography.control)
                .foregroundStyle(hasExclusions ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.rowDescription)
                .lineLimit(1)
                .truncationMode(.tail)

            Image(systemName: "chevron.down")
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(hasExclusions ? accentTint.opacity(0.9) : VigilSettingsTheme.metaText)
                .rotationEffect(.degrees(isPresented ? 180 : 0))
                .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isPresented)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .fill(hasExclusions ? accentTint.opacity(0.12) : VigilSettingsTheme.codeSurface)
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(
                            Color.white.opacity(
                                isPresented ? 0.06 : (isTriggerHovered ? 0.04 : 0.0)
                            )
                        )
                )
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .stroke(strokeColor, lineWidth: 1)
                )
        )
        .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
    }

    private func compactTriggerLabel(hasExclusions: Bool, title: String) -> some View {
        let foreground = hasExclusions ? accentTint : VigilSettingsTheme.rowDescription
        let fillColor = hasExclusions
            ? accentTint.opacity(isPresented ? 0.22 : (isTriggerHovered ? 0.18 : 0.14))
            : Color.white.opacity(isPresented ? 0.12 : (isTriggerHovered ? 0.10 : 0.06))
        let strokeColor = hasExclusions
            ? accentTint.opacity((isTriggerHovered || isPresented) ? 0.48 : 0.28)
            : Color.white.opacity((isTriggerHovered || isPresented) ? 0.18 : 0.08)

        return HStack(spacing: 4) {
            if hasExclusions {
                Image(systemName: selectedIconName)
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(accentTint)
            }

            Text(title)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(foreground)
                .lineLimit(1)
                .truncationMode(.tail)

            Image(systemName: "chevron.down")
                .font(VigilSettingsTypography.captionStrong)
                .foregroundStyle(hasExclusions ? accentTint.opacity(0.85) : VigilSettingsTheme.metaText)
                .rotationEffect(.degrees(isPresented ? 180 : 0))
                .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isPresented)
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 2.5)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(fillColor)
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(strokeColor, lineWidth: 1)
                )
        )
        .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    }

    private func popoverContent(normalized: [String], hasExclusions: Bool) -> some View {
        let excludedSet = Set(normalized)
        let allOptions = Self.mergedOptions(knownProjects: knownProjects, excludedPaths: normalized)
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filteredOptions = trimmed.isEmpty
            ? allOptions
            : allOptions.filter {
                $0.name.lowercased().contains(trimmed)
                    || $0.cwd.lowercased().contains(trimmed)
            }

        return VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(popoverTitle)
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(VigilSettingsTheme.cardTitle)

                Text(popoverSubtitle)
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .fixedSize(horizontal: false, vertical: true)

                if let popoverPrecedenceNote {
                    Text(popoverPrecedenceNote)
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.sky.opacity(0.88))
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 2)
                }
            }
            .padding(.horizontal, 4)

            if allOptions.count > 5 {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)

                    TextField("搜索项目名或路径", text: $searchQuery)
                        .textFieldStyle(.plain)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowTitle)

                    if !searchQuery.isEmpty {
                        Button {
                            searchQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                        }
                        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }
                .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
            }

            Rectangle()
                .fill(VigilSettingsTheme.rowDivider)
                .frame(height: 1)

            if filteredOptions.isEmpty {
                Text(allOptions.isEmpty ? "暂无已知项目，请点击下方选择文件夹" : "未找到匹配的项目")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.vertical, 12)
            } else {
                ScrollView(.vertical, showsIndicators: true) {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(filteredOptions) { option in
                            excludeProjectRow(option, normalized: normalized, excludedSet: excludedSet)
                        }
                    }
                }
                .frame(maxHeight: 220)
            }

            Rectangle()
                .fill(VigilSettingsTheme.rowDivider)
                .frame(height: 1)

            HStack(spacing: 8) {
                Button {
                    isPresented = false
                    onPickCustomFolder()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "folder.badge.plus")
                            .font(VigilSettingsTypography.control)
                            .foregroundStyle(PulsePalette.sky)

                        Text("选择其他文件夹…")
                            .font(VigilSettingsTypography.control)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
                }
                .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
                .focusable(false)
                .focusEffectDisabled()

                Spacer(minLength: 4)

                if hasExclusions {
                    Button {
                        onChange([])
                    } label: {
                        Text(clearLabel)
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(accentTint)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                            .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
                    }
                    .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
                    .focusable(false)
                    .focusEffectDisabled()
                }
            }
        }
        .padding(10)
        .frame(width: 326)
    }

    private func excludeProjectRow(
        _ option: KnownProjectOption,
        normalized: [String],
        excludedSet: Set<String>
    ) -> some View {
        let isExcluded = excludedSet.contains(option.cwd)
        let abbreviated = CodeAndContractPolicyValidator.abbreviatedPath(option.cwd)

        return Button {
            let next = Self.toggling(option.cwd, in: normalized)
            onChange(next)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: isExcluded ? "checkmark.square.fill" : "square")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(isExcluded ? accentTint : VigilSettingsTheme.metaText)
                    .frame(width: 16, alignment: .center)

                VStack(alignment: .leading, spacing: 2) {
                    Text(option.name)
                        .font(isExcluded ? VigilSettingsTypography.controlStrong : VigilSettingsTypography.control)
                        .foregroundStyle(isExcluded ? VigilSettingsTheme.cardTitle : VigilSettingsTheme.rowTitle)
                        .lineLimit(1)

                    Text(abbreviated)
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(isExcluded ? accentTint.opacity(0.12) : Color.clear)
            )
            .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous))
        }
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .focusable(false)
        .focusEffectDisabled()
    }
}

// MARK: - 共享表单辅助视图

private struct PolicyScopePickerRow: View {
    @Binding var scope: PolicyScopeOption
    @Binding var projectCwd: String?
    @Binding var excludeProjects: [String]
    let knownProjects: [KnownProjectOption]
    let defaultProjectCwd: String?
    let onPickProjectFolder: (String?, @escaping (KnownProjectOption) -> Void) -> Void

    var body: some View {
        let resolvedCwd = CodeAndContractPolicyValidator.resolvedTargetCwd(projectCwd, fallback: defaultProjectCwd)

        HStack(alignment: .center, spacing: 10) {
            Text("生效范围")
                .font(VigilSettingsTypography.control)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .frame(width: 78, alignment: .leading)

            VigilDarkRuleScopePicker(
                knownProjects: knownProjects,
                isGlobal: Binding(
                    get: { scope == .global },
                    set: { nextIsGlobal in
                        scope = nextIsGlobal ? .global : .privateProject
                        if !nextIsGlobal && projectCwd == nil {
                            projectCwd = defaultProjectCwd
                        }
                    }
                ),
                selectedCwd: Binding(
                    get: { resolvedCwd },
                    set: { projectCwd = $0 }
                ),
                onPickCustomFolder: {
                    onPickProjectFolder(resolvedCwd) { picked in
                        projectCwd = picked.cwd
                        scope = .privateProject
                    }
                }
            )

            if scope == .global {
                VigilRuleExcludeProjectsPicker(
                    knownProjects: knownProjects,
                    excludedPaths: excludeProjects,
                    compact: false,
                    onChange: { excludeProjects = $0 },
                    onPickCustomFolder: {
                        onPickProjectFolder(defaultProjectCwd) { picked in
                            excludeProjects = VigilRuleExcludeProjectsPicker.adding(
                                picked.cwd,
                                to: excludeProjects
                            )
                        }
                    }
                )
            }

            Spacer(minLength: 0)
        }
    }
}

private struct PolicyQuickGlobChipsStrip: View {
    let presets: [String]
    @Binding var rawGlobs: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let activeGlobs = Set(CodeAndContractPolicyValidator.parsePatterns(rawGlobs))

        VigilFlowChipLayout(spacing: 6, lineSpacing: 6) {
            ForEach(presets, id: \.self) { chip in
                let isSelected = activeGlobs.contains(chip)
                Button {
                    rawGlobs = CodeAndContractPolicyValidator.toggleGlobChip(chip, in: rawGlobs)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isSelected ? "checkmark.circle.fill" : "plus")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(isSelected ? PulsePalette.sky : VigilSettingsTheme.metaText)

                        Text(chip)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(isSelected ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.rowDescription)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .fill(isSelected ? PulsePalette.sky.opacity(0.14) : VigilSettingsTheme.insetSurface)
                            .overlay(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                    .stroke(
                                        isSelected ? PulsePalette.sky.opacity(0.32) : Color.white.opacity(0.08),
                                        lineWidth: 1
                                    )
                            )
                    )
                }
                .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
                .focusable(false)
                .focusEffectDisabled()
            }
        }
    }
}

private struct PolicyDeleteControlGroup: View {
    let isConfirming: Bool
    let onRequestConfirm: () -> Void
    let onCancelConfirm: () -> Void
    let onConfirmDelete: () -> Void

    var body: some View {
        if isConfirming {
            HStack(spacing: 6) {
                VigilActionButton(
                    title: "确认删除",
                    icon: "checkmark",
                    tone: .destructive,
                    compact: true,
                    action: onConfirmDelete
                )

                VigilActionButton(
                    title: "取消",
                    tone: .neutral,
                    compact: true,
                    action: onCancelConfirm
                )
            }
        } else {
            RuleDeleteIconButton(action: onRequestConfirm)
        }
    }
}

// MARK: - 代码规则管理区（CodeRulesManagementSection）

struct CodeRulesManagementSection: View {
    let store: PulseStore
    let knownProjects: [KnownProjectOption]
    let defaultProjectCwd: String?
    @Binding var pendingDraft: CodeRulePrefillDraft?
    @Binding var pendingInspectRuleId: String?
    let onPickProjectFolder: (String?, @escaping (KnownProjectOption) -> Void) -> Void
    var showAddButton: Bool = true
    var showRulesJsonButton: Bool = true

    @State private var isAdding = false
    @State private var addForm = CodeRuleFormState()

    @State private var editingRuleKey: String? = nil
    @State private var editingOriginalRule: PersistedCodeRuleSummary? = nil
    @State private var editForm = CodeRuleFormState()

    @State private var confirmingDeleteKey: String? = nil
    @State private var isRepoRulesExpanded = false

    private static let quickFileGlobPresets: [String] = [
        "**/*.java",
        "src/domain/**",
        "**/*.ts",
        "macos/Sources/**/*.swift",
    ]

    private var allCodeRules: [PersistedCodeRuleSummary] {
        store.approvalAudit.persistedCodeRules
    }

    private var userCodeRules: [PersistedCodeRuleSummary] {
        allCodeRules.filter { $0.scope != .repo }
    }

    private var repoCodeRules: [PersistedCodeRuleSummary] {
        allCodeRules.filter { $0.scope == .repo }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            userCodeRulesCard
            if !repoCodeRules.isEmpty {
                repoCodeRulesCard
            }
        }
        .onAppear {
            consumePendingDraftIfNeeded()
            consumePendingInspectIfNeeded()
        }
        .onDisappear {
            isAdding = false
            isRepoRulesExpanded = false
            resetEditForm()
            confirmingDeleteKey = nil
        }
        .onChange(of: pendingDraft) { _, _ in
            consumePendingDraftIfNeeded()
        }
        .onChange(of: pendingInspectRuleId) { _, _ in
            consumePendingInspectIfNeeded()
        }
        .onChange(of: allCodeRules) { _, _ in
            consumePendingInspectIfNeeded()
        }
    }

    private var userCodeRulesCard: some View {
        let enabledCount = userCodeRules.filter(\.enabled).count
        let showToolbar = showAddButton || showRulesJsonButton

        return VigilSettingsSection(
            "代码规则",
            summary: userCodeRules.isEmpty ? nil : "已启用 \(enabledCount) / \(userCodeRules.count)",
            isFirst: true
        ) {
            if showToolbar {
                HStack(alignment: .center, spacing: 12) {
                    Text(
                        userCodeRules.isEmpty
                            ? "写入或改代码前按路径与规则拦截"
                            : "已启用 \(enabledCount) / \(userCodeRules.count) 条"
                    )
                    .font(VigilSettingsTypography.body)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize(horizontal: false, vertical: true)

                    Spacer(minLength: 8)

                    HStack(spacing: 8) {
                        if showAddButton {
                            VigilActionButton(
                                title: isAdding ? "收起表单" : "新增代码规则",
                                icon: isAdding ? "chevron.up" : "plus",
                                tone: isAdding ? .neutral : .primary
                            ) {
                                let next = !isAdding
                                if next {
                                    resetEditForm()
                                    confirmingDeleteKey = nil
                                    addForm = CodeRuleFormState(projectCwd: defaultProjectCwd)
                                }
                                isAdding = next
                            }
                        }

                        if showRulesJsonButton {
                            VigilActionButton(
                                title: "打开 rules.json",
                                icon: "doc.text",
                                tone: .neutral
                            ) {
                                CodeAndContractPolicyValidator.openGlobalPolicyFile(store: store)
                            }
                            .help("打开本地规则文件（若不存在将自动创建）")
                        }
                    }
                    .layoutPriority(1)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)

                VigilSettingsDivider()
            }

            if isAdding {
                inlineAddCodeRuleForm
                    .id("vigil-add-code-rule-form")
                VigilSettingsDivider()
            }

            if userCodeRules.isEmpty {
                HStack(spacing: 12) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.system(size: 18, weight: .medium))
                        .foregroundStyle(PulsePalette.sky.opacity(0.84))
                        .frame(width: 28, height: 28)

                    Text("暂未配置代码规则，点击顶部「+ 新建」添加。")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(userCodeRules.enumerated()), id: \.element.id) { index, rule in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        codeRuleRow(rule, isReadOnlyRepo: false)
                            .id("policy-code-rule-\(rule.id)")
                        if editingRuleKey == Self.ruleEditKey(for: rule), let editingOriginalRule {
                            VigilSettingsDivider()
                            inlineEditCodeRuleForm(for: editingOriginalRule, liveRule: rule)
                        }
                    }
                }
            }
        }
        .id("user-code-rules-section")
    }

    private var repoCodeRulesCard: some View {
        VigilCollapsibleSection(
            "仓库内置规则（只读）",
            summary: "\(repoCodeRules.count) 条已生效",
            isExpanded: $isRepoRulesExpanded
        ) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(repoCodeRules.enumerated()), id: \.element.id) { index, rule in
                    if index > 0 {
                        VigilSettingsDivider()
                    }
                    codeRuleRow(rule, isReadOnlyRepo: true)
                        .id("policy-code-rule-\(rule.id)")
                }
            }
        }
        .help("来自项目仓库 .agentpulse/rules.json，随版本控制自动生效；点击右侧可打开源文件")
    }

    // MARK: Inline Add & Edit Forms

    private var inlineAddCodeRuleForm: some View {
        let validation = evaluateCodeRuleForm(addForm, originalRule: nil)

        return VStack(alignment: .leading, spacing: 12) {
            codeRuleEditorFields(form: $addForm)

            HStack(spacing: 8) {
                if let issue = validation.blockingHint {
                    Text(issue)
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(
                            validation.hasInvalidRegex
                                ? PulsePalette.coral.opacity(0.90)
                                : VigilSettingsTheme.metaText
                        )
                }

                Spacer(minLength: 0)

                VigilActionButton(title: "取消", tone: .neutral) {
                    addForm = CodeRuleFormState()
                    isAdding = false
                }

                VigilActionButton(
                    title: "保存并立即生效",
                    icon: "checkmark",
                    tone: .emerald
                ) {
                    guard validation.canSave else { return }
                    saveCodeRule(form: addForm, ruleId: nil, enabled: true, originalRule: nil)
                    addForm = CodeRuleFormState()
                    isAdding = false
                }
                .disabled(!validation.canSave)
                .opacity(validation.canSave ? 1.0 : 0.45)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
        .padding(.horizontal, 12)
        .padding(.vertical, 12)
    }

    private func inlineEditCodeRuleForm(
        for originalRule: PersistedCodeRuleSummary,
        liveRule: PersistedCodeRuleSummary
    ) -> some View {
        let validation = evaluateCodeRuleForm(editForm, originalRule: originalRule)

        return VStack(alignment: .leading, spacing: 12) {
            codeRuleEditorFields(form: $editForm)

            HStack(spacing: 8) {
                if let issue = validation.blockingHint {
                    Text(issue)
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(
                            validation.hasInvalidRegex
                                ? PulsePalette.coral.opacity(0.90)
                                : VigilSettingsTheme.metaText
                        )
                } else if !validation.hasChanges {
                    Text("未修改内容")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }

                Spacer(minLength: 0)

                VigilActionButton(title: "取消", tone: .neutral) {
                    resetEditForm()
                }

                VigilActionButton(
                    title: "保存修改",
                    icon: "checkmark",
                    tone: .emerald
                ) {
                    guard validation.canSave else { return }
                    saveCodeRule(
                        form: editForm,
                        ruleId: originalRule.id,
                        enabled: liveRule.enabled,
                        originalRule: originalRule
                    )
                    resetEditForm()
                }
                .disabled(!validation.canSave)
                .opacity(validation.canSave ? 1.0 : 0.45)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
        .padding(.horizontal, 12)
        .padding(.vertical, 12)
    }

    private func codeRuleEditorFields(form: Binding<CodeRuleFormState>) -> some View {
        let trimmedPattern = form.wrappedValue.forbidPattern.trimmingCharacters(in: .whitespacesAndNewlines)
        let regexResult = CodeAndContractPolicyValidator.validateRegex(trimmedPattern)
        let hasInvalidRegex = form.wrappedValue.mode == .patternOrProtect
            && !form.wrappedValue.isProtectPath
            && !trimmedPattern.isEmpty
            && !regexResult.isValid

        let advancedSummary: String = {
            if hasInvalidRegex { return "正则语法有误" }
            switch form.wrappedValue.mode {
            case .boundary:
                let importsCount = CodeAndContractPolicyValidator.parsePatterns(form.wrappedValue.forbidImportsFromRaw).count
                return importsCount > 0 ? "架构边界 · \(importsCount) 项禁引" : "架构边界"
            case .commentPolicy:
                return form.wrappedValue.commentPolicy.isActive ? "注释规范已启用" : "注释规范"
            case .patternOrProtect:
                if form.wrappedValue.isProtectPath { return "路径保护模式" }
                return trimmedPattern.isEmpty ? "默认按作用文件" : "已配置禁用正则"
            }
        }()

        return VStack(alignment: .leading, spacing: 10) {
            PolicyScopePickerRow(
                scope: form.scope,
                projectCwd: form.projectCwd,
                excludeProjects: form.excludeProjects,
                knownProjects: knownProjects,
                defaultProjectCwd: defaultProjectCwd,
                onPickProjectFolder: onPickProjectFolder
            )

            HStack(alignment: .center, spacing: 10) {
                Text("规则说明")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .frame(width: 78, alignment: .leading)

                TextField("必填，例如：领域层禁止直接引用 Node I/O 模块", text: form.reason)
                    .textFieldStyle(.plain)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
            }

            HStack(alignment: .center, spacing: 10) {
                Text("作用文件")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .frame(width: 78, alignment: .leading)

                TextField("必填，多个文件路径匹配用逗号或换行分隔，如 src/domain/**", text: form.filesRaw)
                    .textFieldStyle(.plain)
                    .font(VigilSettingsTypography.bodyCode)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
            }

            HStack(alignment: .center, spacing: 10) {
                Text("严重级别")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .frame(width: 78, alignment: .leading)

                VigilSegmentedPicker(
                    options: CodeRuleSeverityOption.allCases,
                    selection: form.wrappedValue.severity,
                    titleForOption: \.title,
                    expands: false
                ) { next in
                    form.wrappedValue.severity = next
                }

                Spacer(minLength: 0)
            }

            VigilDisclosureRow(
                title: "高级匹配与注释规则",
                summary: advancedSummary,
                summaryTint: hasInvalidRegex ? PulsePalette.coral : VigilSettingsTheme.rowDescription,
                defaultExpanded: hasInvalidRegex
            ) {
                VStack(alignment: .leading, spacing: 10) {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(alignment: .top, spacing: 10) {
                            Text("快捷路径")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                                .frame(width: 78, alignment: .leading)
                                .padding(.top, 4)

                            PolicyQuickGlobChipsStrip(
                                presets: Self.quickFileGlobPresets,
                                rawGlobs: form.filesRaw
                            )
                        }
                    }

                    HStack(alignment: .center, spacing: 10) {
                        Text("排除文件")
                            .font(VigilSettingsTypography.control)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .frame(width: 78, alignment: .leading)

                        TextField("选填，如 **/*.test.ts, **/tests/**", text: form.excludeRaw)
                            .textFieldStyle(.plain)
                            .font(VigilSettingsTypography.bodyCode)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
                    }

                    HStack(alignment: .center, spacing: 10) {
                        Text("拦截模式")
                            .font(VigilSettingsTypography.control)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .frame(width: 78, alignment: .leading)

                        VigilSegmentedPicker(
                            options: CodeRuleModeOption.allCases,
                            selection: form.wrappedValue.mode,
                            titleForOption: \.title,
                            expands: false
                        ) { next in
                            form.wrappedValue.mode = next
                        }

                        Spacer(minLength: 0)
                    }

                    if form.wrappedValue.mode == .boundary {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(alignment: .center, spacing: 10) {
                                Text("禁止引用")
                                    .font(VigilSettingsTypography.control)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .frame(width: 78, alignment: .leading)

                                TextField("多个包名或目录用逗号分隔，如 src/adapters/**, node:fs, com.company.infra.**", text: form.forbidImportsFromRaw)
                                    .textFieldStyle(.plain)
                                    .font(VigilSettingsTypography.bodyCode)
                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
                            }

                            HStack(alignment: .center, spacing: 10) {
                                Text("开箱预设")
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                    .frame(width: 78, alignment: .leading)

                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 6) {
                                        ForEach(CodeRuleBoundaryPreset.builtIn) { preset in
                                            Button {
                                                form.wrappedValue.reason = preset.reason
                                                form.wrappedValue.filesRaw = preset.files.joined(separator: ", ")
                                                form.wrappedValue.excludeRaw = preset.exclude.joined(separator: ", ")
                                                form.wrappedValue.forbidImportsFromRaw = preset.forbidImportsFrom.joined(separator: ", ")
                                                form.wrappedValue.fixHint = preset.fixHint
                                            } label: {
                                                Text(preset.title)
                                                    .font(VigilSettingsTypography.captionMedium)
                                                    .foregroundStyle(PulsePalette.sky.opacity(0.90))
                                                    .padding(.horizontal, 8)
                                                    .padding(.vertical, 4)
                                                    .background(
                                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                                            .fill(PulsePalette.sky.opacity(0.10))
                                                    )
                                            }
                                            .buttonStyle(.plain)
                                            .focusable(false)
                                            .focusEffectDisabled()
                                        }
                                    }
                                }
                            }
                        }
                    } else if form.wrappedValue.mode == .commentPolicy {
                        commentPolicyEditorFields(form: form)
                    } else {
                        HStack(alignment: .center, spacing: 10) {
                            Color.clear.frame(width: 78, height: 1)

                            HStack(spacing: 8) {
                                VigilAnimatedToggle(
                                    isOn: form.wrappedValue.isProtectPath,
                                    accessibilityTitle: "保护路径（禁止修改）"
                                ) { next in
                                    form.wrappedValue.isProtectPath = next
                                }

                                Text("直接保护路径（命中「作用文件」即拦停修改，无需填写正则）")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                            }
                        }

                        if !form.wrappedValue.isProtectPath {
                            HStack(alignment: .top, spacing: 10) {
                                Text("禁用正则")
                                    .font(VigilSettingsTypography.control)
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .frame(width: 78, alignment: .leading)
                                    .padding(.top, 8)

                                VStack(alignment: .leading, spacing: 8) {
                                    TextField(#"例如：\bimport\s+.*from\s+['"]node:fs['"]"#, text: form.forbidPattern)
                                        .textFieldStyle(.plain)
                                        .font(VigilSettingsTypography.bodyCode)
                                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 8)
                                        .background(
                                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                                .fill(Color.black.opacity(0.28))
                                        )
                                        .overlay(
                                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                                .stroke(
                                                    hasInvalidRegex
                                                        ? PulsePalette.coral.opacity(0.68)
                                                        : Color.white.opacity(0.10),
                                                    lineWidth: 1
                                                )
                                        )

                                    if hasInvalidRegex, let err = regexResult.errorMessage {
                                        HStack(spacing: 5) {
                                            Image(systemName: "exclamationmark.triangle")
                                                .font(VigilSettingsTypography.captionStrong)
                                            Text(err)
                                                .font(VigilSettingsTypography.captionMedium)
                                        }
                                        .foregroundStyle(PulsePalette.coral.opacity(0.92))
                                    }

                                    HStack(spacing: 12) {
                                        HStack(spacing: 8) {
                                            VigilAnimatedToggle(
                                                isOn: form.wrappedValue.ignoreCommentLines,
                                                accessibilityTitle: "忽略注释行"
                                            ) { next in
                                                form.wrappedValue.ignoreCommentLines = next
                                            }

                                            Text("忽略注释行（//、#、/*）")
                                                .font(VigilSettingsTypography.captionMedium)
                                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                                        }

                                        Spacer(minLength: 0)

                                        VigilDisclosureLink(
                                            title: "试测代码行",
                                            isExpanded: form.wrappedValue.isSandboxExpanded
                                        ) {
                                            form.wrappedValue.isSandboxExpanded.toggle()
                                        }
                                    }

                                    if form.wrappedValue.isSandboxExpanded {
                                        codeSandboxRow(form: form)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        } else {
                            HStack(alignment: .center, spacing: 10) {
                                Color.clear.frame(width: 78, height: 1)

                                HStack(spacing: 6) {
                                    Image(systemName: "lock.shield")
                                        .font(VigilSettingsTypography.captionStrong)
                                        .foregroundStyle(PulsePalette.sky)
                                    Text("命中「作用文件」即触发拦截或告警")
                                        .font(VigilSettingsTypography.caption)
                                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                    }

                    HStack(alignment: .center, spacing: 10) {
                        Text("修复建议")
                            .font(VigilSettingsTypography.control)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .frame(width: 78, alignment: .leading)

                        TextField("选填，告诉 Agent 命中后如何改写（例如：改用 Port 接口注入）", text: form.fixHint)
                            .textFieldStyle(.plain)
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            }
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(VigilSettingsTheme.groupBackground)
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                    )
            )
        }
    }

    @ViewBuilder
    private func commentPolicyEditorFields(form: Binding<CodeRuleFormState>) -> some View {
        let cp = form.wrappedValue.commentPolicy
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 10) {
                Text("注释预设")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .frame(width: 78, alignment: .leading)

                VigilSegmentedPicker(
                    options: CommentPolicyPresetOption.allCases,
                    selection: form.wrappedValue.commentPolicyPreset,
                    titleForOption: \.title,
                    expands: false
                ) { next in
                    form.wrappedValue.commentPolicyPreset = next
                    form.wrappedValue.commentPolicy = next.buildConfig(existing: cp)
                }

                Spacer(minLength: 0)
            }

            if form.wrappedValue.commentPolicy.isActive {
                HStack(alignment: .top, spacing: 10) {
                    Color.clear.frame(width: 78, height: 1)

                    VStack(alignment: .leading, spacing: 6) {
                        commentToggleRow(
                            title: "放行带 HTTP/HTTPS 链接的注释",
                            isOn: cp.allowUrls ?? true
                        ) { next in
                            form.wrappedValue.commentPolicy.allowUrls = next
                            form.wrappedValue.commentPolicyPreset = CommentPolicyPresetOption.infer(from: form.wrappedValue.commentPolicy)
                        }

                        commentToggleRow(
                            title: "放行带 {@link} / @see / DocC 文档链接的注释",
                            isOn: cp.allowLanguageDocLinks ?? true
                        ) { next in
                            form.wrappedValue.commentPolicy.allowLanguageDocLinks = next
                            form.wrappedValue.commentPolicyPreset = CommentPolicyPresetOption.infer(from: form.wrappedValue.commentPolicy)
                        }

                        commentToggleRow(
                            title: "放行 API 文档块（Javadoc / JSDoc / Python docstring）",
                            isOn: cp.allowDocstrings ?? true
                        ) { next in
                            form.wrappedValue.commentPolicy.allowDocstrings = next
                            form.wrappedValue.commentPolicyPreset = CommentPolicyPresetOption.infer(from: form.wrappedValue.commentPolicy)
                        }

                        commentToggleRow(
                            title: "放行工单号（如 TRA-123 或 #456）",
                            isOn: cp.allowIssueRefs ?? true
                        ) { next in
                            form.wrappedValue.commentPolicy.allowIssueRefs = next
                            form.wrappedValue.commentPolicyPreset = CommentPolicyPresetOption.infer(from: form.wrappedValue.commentPolicy)
                        }

                        if form.wrappedValue.commentPolicy.allowIssueRefs ?? true {
                            TextField(
                                "自定义工单号正则（可选，留空用默认规则）",
                                text: Binding(
                                    get: { form.wrappedValue.commentPolicy.issueRefPattern ?? "" },
                                    set: { next in
                                        let trimmed = next.trimmingCharacters(in: .whitespacesAndNewlines)
                                        form.wrappedValue.commentPolicy.issueRefPattern = trimmed.isEmpty ? nil : trimmed
                                    }
                                )
                            )
                            .textFieldStyle(.plain)
                            .font(VigilSettingsTypography.bodyCode)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
                        }
                    }
                }
            }

            HStack(alignment: .center, spacing: 10) {
                Color.clear.frame(width: 78, height: 1)
                HStack(spacing: 5) {
                    Image(systemName: "info.circle")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(PulsePalette.sky.opacity(0.82))
                    Text("默认仅检查本轮新增注释行，不拦截存量老代码")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private func commentToggleRow(
        title: String,
        isOn: Bool,
        onToggle: @escaping (Bool) -> Void
    ) -> some View {
        HStack(spacing: 8) {
            VigilAnimatedToggle(
                isOn: isOn,
                accessibilityTitle: title,
                onToggle: onToggle
            )
            Text(title)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.rowDescription)
        }
    }

    @ViewBuilder
    private func codeSandboxRow(form: Binding<CodeRuleFormState>) -> some View {
        let pattern = form.wrappedValue.forbidPattern
        let sample = form.wrappedValue.sampleLine
        let matchResult = CodeAndContractPolicyValidator.testForbidPattern(pattern, sampleLine: sample)
        let ignoredAsComment = form.wrappedValue.ignoreCommentLines
            && CodeAndContractPolicyValidator.looksLikeCommentLine(sample)

        HStack(spacing: 8) {
            TextField("粘贴一行待测代码，例如 import fs from 'node:fs'", text: form.sampleLine)
                .textFieldStyle(.plain)
                .font(VigilSettingsTypography.bodyCode)
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)

            if !sample.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                if !CodeAndContractPolicyValidator.validateRegex(pattern).isValid {
                    VigilSoftTag(
                        title: "正则无效",
                        tint: PulsePalette.coral,
                        fillOpacity: 0.14,
                        icon: "exclamationmark.triangle"
                    )
                } else if ignoredAsComment {
                    VigilSoftTag(
                        title: "注释行已忽略",
                        tint: PulsePalette.emerald,
                        fillOpacity: 0.14,
                        icon: "checkmark.circle"
                    )
                } else if matchResult == true {
                    VigilSoftTag(
                        title: form.wrappedValue.severity == .red ? "命中 · 禁止写入" : "命中 · 仅告警",
                        tint: form.wrappedValue.severity.tint,
                        fillOpacity: 0.16,
                        icon: form.wrappedValue.severity == .red ? "xmark.octagon" : "exclamationmark.triangle"
                    )
                } else if matchResult == false {
                    VigilSoftTag(
                        title: "未命中 · 放行",
                        tint: PulsePalette.emerald,
                        fillOpacity: 0.14,
                        icon: "checkmark.circle"
                    )
                }
            }
        }
    }

    // MARK: Row View

    private func codeRuleRow(
        _ rule: PersistedCodeRuleSummary,
        isReadOnlyRepo: Bool
    ) -> some View {
        let editKey = Self.ruleEditKey(for: rule)
        let isEditing = !isReadOnlyRepo && editingRuleKey == editKey
        let isConfirmingDelete = !isReadOnlyRepo && confirmingDeleteKey == editKey
        let severityOption = CodeRuleSeverityOption(rawSeverity: rule.severity)
        let cleanedReason = CodeAndContractPolicyValidator.cleanReason(rule.reason)
        let headline = cleanedReason.isEmpty ? (rule.forbidPattern ?? rule.files.joined(separator: ", ")) : cleanedReason
        let scopeTitle = CodeAndContractPolicyValidator.scopeBadgeTitle(
            scope: rule.scope,
            projectName: rule.projectName
        )
        let filesSummary = rule.files.isEmpty ? "**/*" : rule.files.joined(separator: ", ")
        let trimmedFixHint = rule.fixHint?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        return HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                Text(headline)
                    .font(VigilSettingsTypography.rowTitle)
                    .foregroundStyle(rule.enabled ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.metaText)
                    .fixedSize(horizontal: false, vertical: true)

                let metaParts: [String] = {
                    var parts: [String] = []
                    if !rule.normalizedForbidImportsFrom.isEmpty {
                        parts.append("架构边界")
                    }
                    if rule.commentPolicy?.isActive == true {
                        parts.append("注释规范")
                    }
                    if rule.source == "smartflow" {
                        parts.append("来自复盘")
                    }
                    if rule.hitCount > 0 {
                        parts.append("命中 \(rule.hitCount) 次")
                    }
                    return parts
                }()

                HStack(spacing: 8) {
                    VigilSoftTag(
                        title: severityOption.title,
                        tint: severityOption.tint,
                        fillOpacity: 0.14
                    )

                    if rule.scope == .global && !isReadOnlyRepo {
                        VigilRuleExcludeProjectsPicker(
                            knownProjects: knownProjects,
                            excludedPaths: rule.normalizedExcludeProjects,
                            compact: true,
                            onChange: { nextExcluded in
                                store.upsertCodeRule(
                                    scope: rule.scope,
                                    cwd: rule.cwd,
                                    ruleId: rule.id,
                                    files: rule.files,
                                    exclude: rule.exclude,
                                    forbidPattern: rule.protectPath ? nil : rule.forbidPattern,
                                    forbidImportsFrom: rule.forbidImportsFrom,
                                    commentPolicy: rule.commentPolicy,
                                    protectPath: rule.protectPath,
                                    ignoreCommentLines: rule.ignoreCommentLines,
                                    severity: rule.severity,
                                    reason: rule.reason,
                                    fixHint: rule.fixHint,
                                    enabled: rule.enabled,
                                    excludeProjects: nextExcluded
                                )
                            },
                            onPickCustomFolder: {
                                onPickProjectFolder(defaultProjectCwd) { picked in
                                    let nextExcluded = VigilRuleExcludeProjectsPicker.adding(
                                        picked.cwd,
                                        to: rule.normalizedExcludeProjects
                                    )
                                    store.upsertCodeRule(
                                        scope: rule.scope,
                                        cwd: rule.cwd,
                                        ruleId: rule.id,
                                        files: rule.files,
                                        exclude: rule.exclude,
                                        forbidPattern: rule.protectPath ? nil : rule.forbidPattern,
                                        forbidImportsFrom: rule.forbidImportsFrom,
                                        commentPolicy: rule.commentPolicy,
                                        protectPath: rule.protectPath,
                                        ignoreCommentLines: rule.ignoreCommentLines,
                                        severity: rule.severity,
                                        reason: rule.reason,
                                        fixHint: rule.fixHint,
                                        enabled: rule.enabled,
                                        excludeProjects: nextExcluded
                                    )
                                }
                            }
                        )
                    } else {
                        Text(scopeTitle)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    }

                    if !metaParts.isEmpty {
                        Text("·")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(Color.white.opacity(0.24))
                        Text(metaParts.joined(separator: " · "))
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    }
                }

                VStack(alignment: .leading, spacing: 3) {
                    Text("文件：\(filesSummary)")
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(rule.enabled ? VigilSettingsTheme.rowDescription : VigilSettingsTheme.metaText)
                        .lineLimit(2)
                        .truncationMode(.middle)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    if !rule.normalizedForbidImportsFrom.isEmpty {
                        let importsSummary = rule.normalizedForbidImportsFrom.joined(separator: ", ")
                        Text("禁引用：\(importsSummary)")
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(rule.enabled ? PulsePalette.sky.opacity(0.88) : VigilSettingsTheme.metaText)
                            .lineLimit(2)
                            .truncationMode(.middle)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else if rule.commentPolicy?.isActive == true {
                        Text("注释规范（仅新增行）")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(rule.enabled ? PulsePalette.amber.opacity(0.88) : VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    } else if rule.protectPath {
                        Text("保护路径（禁止修改）")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(rule.enabled ? PulsePalette.sky.opacity(0.88) : VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    } else if let pattern = rule.forbidPattern, !pattern.isEmpty {
                        Text("禁用正则：\(pattern)")
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(rule.enabled ? VigilSettingsTheme.regexText : Color.white.opacity(0.24))
                            .lineLimit(2)
                            .truncationMode(.middle)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }

                if !trimmedFixHint.isEmpty {
                    Text("建议：\(trimmedFixHint)")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 8) {
                if isReadOnlyRepo {
                    if !rule.filePath.isEmpty {
                        VigilGhostLinkButton(title: "打开源文件", icon: "arrow.up.right.square") {
                            AgentInstructionFileResolver.openFileURL(URL(fileURLWithPath: rule.filePath))
                        }
                    }
                } else {
                    VigilAnimatedToggle(
                        isOn: rule.enabled,
                        accessibilityTitle: "启用代码规则 \(headline)"
                    ) { next in
                        store.upsertCodeRule(
                            scope: rule.scope,
                            cwd: rule.cwd,
                            ruleId: rule.id,
                            files: rule.files,
                            exclude: rule.exclude,
                            forbidPattern: rule.protectPath ? nil : rule.forbidPattern,
                            forbidImportsFrom: rule.forbidImportsFrom,
                            commentPolicy: rule.commentPolicy,
                            protectPath: rule.protectPath,
                            ignoreCommentLines: rule.ignoreCommentLines,
                            severity: rule.severity,
                            reason: rule.reason,
                            fixHint: rule.fixHint,
                            enabled: next
                        )
                    }

                    RuleEditIconButton(isActive: isEditing) {
                        confirmingDeleteKey = nil
                        toggleEditCodeRule(rule)
                    }

                    PolicyDeleteControlGroup(
                        isConfirming: isConfirmingDelete,
                        onRequestConfirm: {
                            confirmingDeleteKey = editKey
                        },
                        onCancelConfirm: {
                            confirmingDeleteKey = nil
                        },
                        onConfirmDelete: {
                            confirmingDeleteKey = nil
                            if editingRuleKey == editKey {
                                resetEditForm()
                            }
                            store.deleteCodeRule(filePath: rule.filePath, ruleId: rule.id)
                            store.showToast("已删除代码规则")
                        }
                    )
                }
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    // MARK: Validation & Actions

    private struct FormValidationResult {
        let canSave: Bool
        let hasInvalidRegex: Bool
        let hasChanges: Bool
        let blockingHint: String?
    }

    private func evaluateCodeRuleForm(
        _ form: CodeRuleFormState,
        originalRule: PersistedCodeRuleSummary?
    ) -> FormValidationResult {
        let files = CodeAndContractPolicyValidator.parsePatterns(form.filesRaw)
        let exclude = CodeAndContractPolicyValidator.parsePatterns(form.excludeRaw)
        let forbidImportsFrom = CodeAndContractPolicyValidator.parsePatterns(form.forbidImportsFromRaw)
        let reason = form.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let pattern = form.forbidPattern.trimmingCharacters(in: .whitespacesAndNewlines)
        let fixHint = form.fixHint.trimmingCharacters(in: .whitespacesAndNewlines)
        let isProtect = form.mode == .patternOrProtect && form.isProtectPath
        let regexResult = CodeAndContractPolicyValidator.validateRegex(pattern)
        let hasInvalidRegex = form.mode == .patternOrProtect && !isProtect && !pattern.isEmpty && !regexResult.isValid

        let resolvedScope: PolicyRuleScope = form.scope == .privateProject ? .privateProject : .global
        let originalCwd = originalRule?.cwd.map(CodeAndContractPolicyValidator.normalizedProjectPath)
            .flatMap { $0.isEmpty ? nil : $0 }
        let resolvedCwd = resolvedScope == .privateProject
            ? CodeAndContractPolicyValidator.resolvedTargetCwd(form.projectCwd, fallback: originalCwd ?? defaultProjectCwd)
            : nil
        let missingProjectTarget = resolvedScope == .privateProject && resolvedCwd == nil

        let hasValidRuleBody: Bool
        switch form.mode {
        case .boundary:
            hasValidRuleBody = !forbidImportsFrom.isEmpty
        case .commentPolicy:
            hasValidRuleBody = form.commentPolicy.isActive
        case .patternOrProtect:
            hasValidRuleBody = isProtect || (!pattern.isEmpty && regexResult.isValid)
        }

        let hasChanges: Bool
        if let originalRule {
            let origScope: PolicyScopeOption = originalRule.scope == .privateProject ? .privateProject : .global
            let origCwd = originalCwd ?? ""
            let nextCwd = resolvedCwd ?? ""
            let origPattern = originalRule.forbidPattern?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let origFixHint = originalRule.fixHint?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let origExcluded = VigilRuleExcludeProjectsPicker.normalizedPaths(originalRule.normalizedExcludeProjects)
            let nextExcluded = resolvedScope == .global
                ? VigilRuleExcludeProjectsPicker.normalizedPaths(form.excludeProjects)
                : []
            let origImports = originalRule.normalizedForbidImportsFrom
            let nextImports = form.mode == .boundary ? forbidImportsFrom : []
            let nextCommentPolicy: CommentPolicyConfig? = form.mode == .commentPolicy ? form.commentPolicy : nil
            hasChanges = reason != originalRule.reason.trimmingCharacters(in: .whitespacesAndNewlines)
                || files != originalRule.files
                || exclude != originalRule.exclude
                || isProtect != originalRule.protectPath
                || (form.mode == .patternOrProtect && !isProtect && pattern != origPattern)
                || nextImports != origImports
                || nextCommentPolicy != originalRule.commentPolicy
                || form.ignoreCommentLines != originalRule.ignoreCommentLines
                || form.severity != CodeRuleSeverityOption(rawSeverity: originalRule.severity)
                || fixHint != origFixHint
                || form.scope != origScope
                || (resolvedScope == .privateProject && nextCwd != origCwd)
                || (resolvedScope == .global && nextExcluded != origExcluded)
        } else {
            hasChanges = true
        }

        let blockingHint: String?
        if hasInvalidRegex {
            blockingHint = "请先修正上方的正则表达式语法错误"
        } else if missingProjectTarget {
            blockingHint = "请先在「生效范围」中选择一个项目目录"
        } else if reason.isEmpty || files.isEmpty || !hasValidRuleBody {
            switch form.mode {
            case .boundary:
                blockingHint = "请填写「规则说明」、「作用文件」与至少一项「禁止引用」"
            case .commentPolicy:
                blockingHint = form.commentPolicy.isActive
                    ? "请填写「规则说明」和「作用文件」"
                    : "请选择一个启用的注释规范预设（或保持全量放行无需创建）"
            case .patternOrProtect:
                blockingHint = isProtect
                    ? "请填写「规则说明」和「作用文件」"
                    : "请填写「规则说明」、「作用文件」与合法的「禁用正则」"
            }
        } else {
            blockingHint = nil
        }

        let canSave = blockingHint == nil && hasChanges
        return FormValidationResult(
            canSave: canSave,
            hasInvalidRegex: hasInvalidRegex,
            hasChanges: hasChanges,
            blockingHint: blockingHint
        )
    }

    private func saveCodeRule(
        form: CodeRuleFormState,
        ruleId: String?,
        enabled: Bool,
        originalRule: PersistedCodeRuleSummary?
    ) {
        let resolvedScope: PolicyRuleScope = form.scope == .privateProject ? .privateProject : .global
        let originalCwd = originalRule?.cwd.map(CodeAndContractPolicyValidator.normalizedProjectPath)
            .flatMap { $0.isEmpty ? nil : $0 }
        let resolvedCwd = resolvedScope == .privateProject
            ? CodeAndContractPolicyValidator.resolvedTargetCwd(form.projectCwd, fallback: originalCwd ?? defaultProjectCwd)
            : nil

        let files = CodeAndContractPolicyValidator.parsePatterns(form.filesRaw)
        let exclude = CodeAndContractPolicyValidator.parsePatterns(form.excludeRaw)
        let forbidImportsFrom = CodeAndContractPolicyValidator.parsePatterns(form.forbidImportsFromRaw)
        let trimmedPattern = form.forbidPattern.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedReason = form.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedFixHint = form.fixHint.trimmingCharacters(in: .whitespacesAndNewlines)
        let isProtect = form.mode == .patternOrProtect && form.isProtectPath
        let resolvedForbidPattern: String? = (form.mode == .patternOrProtect && !isProtect) ? trimmedPattern : nil
        let resolvedImports: [String]? = (form.mode == .boundary && !forbidImportsFrom.isEmpty) ? forbidImportsFrom : nil
        let resolvedCommentPolicy: CommentPolicyConfig? = form.mode == .commentPolicy ? form.commentPolicy : nil
        let resolvedExcludeProjects: [String]? = resolvedScope == .global
            ? VigilRuleExcludeProjectsPicker.normalizedPaths(form.excludeProjects)
            : nil

        store.upsertCodeRule(
            scope: resolvedScope,
            cwd: resolvedCwd,
            ruleId: ruleId,
            files: files,
            exclude: exclude,
            forbidPattern: resolvedForbidPattern,
            forbidImportsFrom: resolvedImports,
            commentPolicy: resolvedCommentPolicy,
            protectPath: isProtect,
            ignoreCommentLines: form.ignoreCommentLines,
            severity: form.severity.rawValue,
            reason: trimmedReason,
            fixHint: trimmedFixHint.isEmpty ? nil : trimmedFixHint,
            enabled: enabled,
            excludeProjects: resolvedExcludeProjects
        )

        if let originalRule {
            let scopeChanged = resolvedScope != originalRule.scope
                || (resolvedScope == .privateProject && (resolvedCwd ?? "") != (originalCwd ?? ""))
            if scopeChanged, !originalRule.filePath.isEmpty {
                store.deleteCodeRule(filePath: originalRule.filePath, ruleId: originalRule.id)
            }
            store.showToast("已更新代码规则")
        } else {
            store.showToast("已保存代码规则")
        }
    }

    private func consumePendingDraftIfNeeded() {
        guard let draft = pendingDraft else { return }
        pendingDraft = nil
        resetEditForm()
        confirmingDeleteKey = nil
        addForm = CodeRuleFormState.fromDraft(draft, defaultProjectCwd: defaultProjectCwd)
        isAdding = true
    }

    private func consumePendingInspectIfNeeded() {
        guard let ruleId = pendingInspectRuleId else { return }
        if let userRule = userCodeRules.first(where: { $0.id == ruleId }) {
            pendingInspectRuleId = nil
            confirmingDeleteKey = nil
            openEditCodeRule(userRule)
        } else if repoCodeRules.contains(where: { $0.id == ruleId }) {
            isRepoRulesExpanded = true
            pendingInspectRuleId = nil
        } else if !allCodeRules.isEmpty {
            pendingInspectRuleId = nil
        }
    }

    private static func ruleEditKey(for rule: PersistedCodeRuleSummary) -> String {
        "\(rule.filePath)::\(rule.id)"
    }

    private func toggleEditCodeRule(_ rule: PersistedCodeRuleSummary) {
        let key = Self.ruleEditKey(for: rule)
        if editingRuleKey == key {
            resetEditForm()
        } else {
            openEditCodeRule(rule)
        }
    }

    private func openEditCodeRule(_ rule: PersistedCodeRuleSummary) {
        if isAdding {
            isAdding = false
            addForm = CodeRuleFormState()
        }
        editingRuleKey = Self.ruleEditKey(for: rule)
        editingOriginalRule = rule
        editForm = CodeRuleFormState.fromPersisted(rule, defaultProjectCwd: defaultProjectCwd)
    }

    private func resetEditForm() {
        editingRuleKey = nil
        editingOriginalRule = nil
        editForm = CodeRuleFormState()
    }
}

// MARK: - 结束前必检管理区（DeliveryContractsManagementSection）

struct DeliveryContractsManagementSection: View {
    let store: PulseStore
    let knownProjects: [KnownProjectOption]
    let defaultProjectCwd: String?
    @Binding var pendingDraft: DeliveryContractPrefillDraft?
    @Binding var pendingInspectRuleId: String?
    let onPickProjectFolder: (String?, @escaping (KnownProjectOption) -> Void) -> Void
    var showAddButton: Bool = true
    var showRulesJsonButton: Bool = true

    @State private var isAdding = false
    @State private var addForm = DeliveryContractFormState()

    @State private var editingContractKey: String? = nil
    @State private var editingOriginalContract: PersistedDeliveryContractSummary? = nil
    @State private var editForm = DeliveryContractFormState()

    @State private var confirmingDeleteKey: String? = nil
    @State private var isRepoContractsExpanded = false

    private static let quickWhenModifiedPresets: [String] = [
        "src/**/*.ts",
        "macos/Sources/**/*.swift",
        "src/main/java/**/*.java",
    ]

    private var allContracts: [PersistedDeliveryContractSummary] {
        store.approvalAudit.persistedDeliveryContracts
    }

    private var userContracts: [PersistedDeliveryContractSummary] {
        allContracts.filter { $0.scope != .repo }
    }

    private var repoContracts: [PersistedDeliveryContractSummary] {
        allContracts.filter { $0.scope == .repo }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            userContractsCard
            if !repoContracts.isEmpty {
                repoContractsCard
            }
        }
        .onAppear {
            consumePendingDraftIfNeeded()
            consumePendingInspectIfNeeded()
        }
        .onDisappear {
            isAdding = false
            isRepoContractsExpanded = false
            resetEditForm()
            confirmingDeleteKey = nil
        }
        .onChange(of: pendingDraft) { _, _ in
            consumePendingDraftIfNeeded()
        }
        .onChange(of: pendingInspectRuleId) { _, _ in
            consumePendingInspectIfNeeded()
        }
        .onChange(of: allContracts) { _, _ in
            consumePendingInspectIfNeeded()
        }
    }

    private var userContractsCard: some View {
        let enabledCount = userContracts.filter(\.enabled).count
        let showToolbar = showAddButton || showRulesJsonButton

        return VigilSettingsSection(
            "结束前必检",
            summary: userContracts.isEmpty ? nil : "已启用 \(enabledCount) / \(userContracts.count)",
            isFirst: true
        ) {
            if showToolbar {
                HStack(alignment: .center, spacing: 12) {
                    Text(
                        userContracts.isEmpty
                            ? "改指定文件后结束前必跑校验命令"
                            : "已启用 \(enabledCount) / \(userContracts.count) 条"
                    )
                    .font(VigilSettingsTypography.body)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize(horizontal: false, vertical: true)

                    Spacer(minLength: 8)

                    HStack(spacing: 8) {
                        if showAddButton {
                            VigilActionButton(
                                title: isAdding ? "收起表单" : "新增必检项",
                                icon: isAdding ? "chevron.up" : "plus",
                                tone: isAdding ? .neutral : .primary
                            ) {
                                let next = !isAdding
                                if next {
                                    resetEditForm()
                                    confirmingDeleteKey = nil
                                    addForm = DeliveryContractFormState(projectCwd: defaultProjectCwd)
                                }
                                isAdding = next
                            }
                        }

                        if showRulesJsonButton {
                            VigilActionButton(
                                title: "打开 rules.json",
                                icon: "doc.text",
                                tone: .neutral
                            ) {
                                CodeAndContractPolicyValidator.openGlobalPolicyFile(store: store)
                            }
                            .help("打开本地规则文件（若不存在将自动创建）")
                        }
                    }
                    .layoutPriority(1)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)

                VigilSettingsDivider()
            }

            if isAdding {
                inlineAddContractForm
                    .id("vigil-add-delivery-contract-form")
                VigilSettingsDivider()
            }

            if userContracts.isEmpty {
                HStack(spacing: 12) {
                    Image(systemName: "checkmark.seal")
                        .font(.system(size: 18, weight: .medium))
                        .foregroundStyle(PulsePalette.sky.opacity(0.84))
                        .frame(width: 28, height: 28)

                    Text("暂未配置结束前必检项，点击顶部「+ 新建」添加。")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(userContracts.enumerated()), id: \.element.id) { index, contract in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        contractRow(contract, isReadOnlyRepo: false)
                            .id("policy-delivery-contract-\(contract.id)")
                        if editingContractKey == Self.contractEditKey(for: contract), let editingOriginalContract {
                            VigilSettingsDivider()
                            inlineEditContractForm(for: editingOriginalContract, liveContract: contract)
                        }
                    }
                }
            }
        }
        .id("user-delivery-contracts-section")
    }

    private var repoContractsCard: some View {
        VigilCollapsibleSection(
            "仓库内置规则（只读）",
            summary: "\(repoContracts.count) 条已生效",
            isExpanded: $isRepoContractsExpanded
        ) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(repoContracts.enumerated()), id: \.element.id) { index, contract in
                    if index > 0 {
                        VigilSettingsDivider()
                    }
                    contractRow(contract, isReadOnlyRepo: true)
                        .id("policy-delivery-contract-\(contract.id)")
                }
            }
        }
        .help("来自项目仓库 .agentpulse/rules.json，随版本控制自动生效；点击右侧可打开源文件")
    }

    // MARK: Inline Add & Edit Forms

    private var inlineAddContractForm: some View {
        let validation = evaluateContractForm(addForm, originalContract: nil)

        return VStack(alignment: .leading, spacing: 12) {
            contractEditorFields(form: $addForm)

            HStack(spacing: 8) {
                if let issue = validation.blockingHint {
                    Text(issue)
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(
                            validation.hasInvalidRegex
                                ? PulsePalette.coral.opacity(0.90)
                                : VigilSettingsTheme.metaText
                        )
                }

                Spacer(minLength: 0)

                VigilActionButton(title: "取消", tone: .neutral) {
                    addForm = DeliveryContractFormState()
                    isAdding = false
                }

                VigilActionButton(
                    title: "保存并立即生效",
                    icon: "checkmark",
                    tone: .emerald
                ) {
                    guard validation.canSave else { return }
                    saveContract(form: addForm, ruleId: nil, enabled: true, originalContract: nil)
                    addForm = DeliveryContractFormState()
                    isAdding = false
                }
                .disabled(!validation.canSave)
                .opacity(validation.canSave ? 1.0 : 0.45)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
        .padding(.horizontal, 12)
        .padding(.vertical, 12)
    }

    private func inlineEditContractForm(
        for originalContract: PersistedDeliveryContractSummary,
        liveContract: PersistedDeliveryContractSummary
    ) -> some View {
        let validation = evaluateContractForm(editForm, originalContract: originalContract)

        return VStack(alignment: .leading, spacing: 12) {
            contractEditorFields(form: $editForm)

            HStack(spacing: 8) {
                if let issue = validation.blockingHint {
                    Text(issue)
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(
                            validation.hasInvalidRegex
                                ? PulsePalette.coral.opacity(0.90)
                                : VigilSettingsTheme.metaText
                        )
                } else if !validation.hasChanges {
                    Text("未修改内容")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }

                Spacer(minLength: 0)

                VigilActionButton(title: "取消", tone: .neutral) {
                    resetEditForm()
                }

                VigilActionButton(
                    title: "保存修改",
                    icon: "checkmark",
                    tone: .emerald
                ) {
                    guard validation.canSave else { return }
                    saveContract(
                        form: editForm,
                        ruleId: originalContract.id,
                        enabled: liveContract.enabled,
                        originalContract: originalContract
                    )
                    resetEditForm()
                }
                .disabled(!validation.canSave)
                .opacity(validation.canSave ? 1.0 : 0.45)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.insetSurface)
        )
        .padding(.horizontal, 12)
        .padding(.vertical, 12)
    }

    private func contractEditorFields(form: Binding<DeliveryContractFormState>) -> some View {
        let requireVerifyLines = form.wrappedValue.requireVerifyRaw
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let invalidLine = requireVerifyLines.first { !CodeAndContractPolicyValidator.validateRegex($0).isValid }
        let canDerive = !form.wrappedValue.verifyHint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

        let advancedSummary: String = {
            if invalidLine != nil { return "正则语法有误" }
            if !requireVerifyLines.isEmpty { return "\(requireVerifyLines.count) 条匹配正则" }
            return "排除文件与校验正则"
        }()

        return VStack(alignment: .leading, spacing: 10) {
            PolicyScopePickerRow(
                scope: form.scope,
                projectCwd: form.projectCwd,
                excludeProjects: form.excludeProjects,
                knownProjects: knownProjects,
                defaultProjectCwd: defaultProjectCwd,
                onPickProjectFolder: onPickProjectFolder
            )

            HStack(alignment: .center, spacing: 10) {
                Text("检查项名称")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .frame(width: 78, alignment: .leading)

                TextField("必填，例如：TypeScript 类型与单测校验", text: form.label)
                    .textFieldStyle(.plain)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
            }

            HStack(alignment: .center, spacing: 10) {
                Text("触发文件")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .frame(width: 78, alignment: .leading)

                TextField("必填，修改命中这些文件路径匹配后要求验证，如 src/**/*.ts", text: form.whenModifiedRaw)
                    .textFieldStyle(.plain)
                    .font(VigilSettingsTypography.bodyCode)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
            }

            HStack(alignment: .center, spacing: 10) {
                Text("推荐命令")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .frame(width: 78, alignment: .leading)

                TextField("必填，例如：npm run typecheck && npx vitest run", text: form.verifyHint)
                    .textFieldStyle(.plain)
                    .font(VigilSettingsTypography.bodyCode)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)

                VigilActionButton(
                    title: "生成正则",
                    icon: "wand.and.stars",
                    tone: .accent,
                    compact: true
                ) {
                    let derived = CodeAndContractPolicyValidator.deriveVerifyPatterns(from: form.wrappedValue.verifyHint)
                    if !derived.isEmpty {
                        form.wrappedValue.requireVerifyRaw = derived.joined(separator: "\n")
                    }
                }
                .disabled(!canDerive)
                .opacity(canDerive ? 1.0 : 0.45)
            }

            VigilDisclosureRow(
                title: "高级匹配规则（路径匹配 / 排除 / 正则）",
                summary: advancedSummary,
                summaryTint: invalidLine != nil ? PulsePalette.coral : VigilSettingsTheme.rowDescription,
                defaultExpanded: invalidLine != nil
            ) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .top, spacing: 10) {
                        Text("快捷路径")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .frame(width: 78, alignment: .leading)
                            .padding(.top, 4)

                        PolicyQuickGlobChipsStrip(
                            presets: Self.quickWhenModifiedPresets,
                            rawGlobs: form.whenModifiedRaw
                        )
                    }

                    HStack(alignment: .center, spacing: 10) {
                        Text("排除文件")
                            .font(VigilSettingsTypography.control)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .frame(width: 78, alignment: .leading)

                        TextField("选填，如 **/*.md, docs/**", text: form.excludeRaw)
                            .textFieldStyle(.plain)
                            .font(VigilSettingsTypography.bodyCode)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
                    }

                    HStack(alignment: .top, spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("匹配正则")
                                .font(VigilSettingsTypography.control)
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                            Text("每行一条")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                        }
                        .frame(width: 78, alignment: .leading)
                        .padding(.top, 6)

                        VStack(alignment: .leading, spacing: 6) {
                            TextEditor(text: form.requireVerifyRaw)
                                .font(VigilSettingsTypography.bodyCode)
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                                .scrollContentBackground(.hidden)
                                .padding(8)
                                .frame(minHeight: 68, maxHeight: 112)
                                .background(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .fill(Color.black.opacity(0.28))
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                        .stroke(
                                            invalidLine != nil
                                                ? PulsePalette.coral.opacity(0.68)
                                                : Color.white.opacity(0.10),
                                            lineWidth: 1
                                        )
                                )

                            if let invalidLine {
                                HStack(spacing: 5) {
                                    Image(systemName: "exclamationmark.triangle")
                                        .font(VigilSettingsTypography.captionStrong)
                                    Text("正则无效：\(invalidLine)")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                                .foregroundStyle(PulsePalette.coral.opacity(0.92))
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            }
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(VigilSettingsTheme.groupBackground)
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                    )
            )
        }
    }

    // MARK: Row View

    private func contractRow(
        _ contract: PersistedDeliveryContractSummary,
        isReadOnlyRepo: Bool
    ) -> some View {
        let editKey = Self.contractEditKey(for: contract)
        let isEditing = !isReadOnlyRepo && editingContractKey == editKey
        let isConfirmingDelete = !isReadOnlyRepo && confirmingDeleteKey == editKey
        let scopeTitle = CodeAndContractPolicyValidator.scopeBadgeTitle(
            scope: contract.scope,
            projectName: contract.projectName
        )
        let whenSummary = contract.whenModified.isEmpty ? "**/*" : contract.whenModified.joined(separator: ", ")
        let headline = contract.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? whenSummary
            : contract.label.trimmingCharacters(in: .whitespacesAndNewlines)

        return HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                Text(headline)
                    .font(VigilSettingsTypography.rowTitle)
                    .foregroundStyle(contract.enabled ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.metaText)
                    .fixedSize(horizontal: false, vertical: true)

                let metaParts: [String] = {
                    var parts: [String] = []
                    if contract.source == "smartflow" {
                        parts.append("来自复盘")
                    }
                    if contract.hitCount > 0 {
                        parts.append("命中 \(contract.hitCount) 次")
                    }
                    return parts
                }()

                HStack(spacing: 8) {
                    VigilSoftTag(
                        title: "必跑校验",
                        tint: PulsePalette.sky,
                        fillOpacity: 0.14
                    )

                    if contract.scope == .global && !isReadOnlyRepo {
                        VigilRuleExcludeProjectsPicker(
                            knownProjects: knownProjects,
                            excludedPaths: contract.normalizedExcludeProjects,
                            compact: true,
                            onChange: { nextExcluded in
                                store.upsertDeliveryContract(
                                    scope: contract.scope,
                                    cwd: contract.cwd,
                                    ruleId: contract.id,
                                    whenModified: contract.whenModified,
                                    exclude: contract.exclude,
                                    requireVerify: contract.requireVerify,
                                    label: contract.label,
                                    verifyHint: contract.verifyHint,
                                    enabled: contract.enabled,
                                    excludeProjects: nextExcluded
                                )
                            },
                            onPickCustomFolder: {
                                onPickProjectFolder(defaultProjectCwd) { picked in
                                    let nextExcluded = VigilRuleExcludeProjectsPicker.adding(
                                        picked.cwd,
                                        to: contract.normalizedExcludeProjects
                                    )
                                    store.upsertDeliveryContract(
                                        scope: contract.scope,
                                        cwd: contract.cwd,
                                        ruleId: contract.id,
                                        whenModified: contract.whenModified,
                                        exclude: contract.exclude,
                                        requireVerify: contract.requireVerify,
                                        label: contract.label,
                                        verifyHint: contract.verifyHint,
                                        enabled: contract.enabled,
                                        excludeProjects: nextExcluded
                                    )
                                }
                            }
                        )
                    } else {
                        Text(scopeTitle)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    }

                    if !metaParts.isEmpty {
                        Text("·")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(Color.white.opacity(0.24))
                        Text(metaParts.joined(separator: " · "))
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    }
                }

                VStack(alignment: .leading, spacing: 3) {
                    Text("触发：\(whenSummary)")
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(contract.enabled ? VigilSettingsTheme.rowDescription : VigilSettingsTheme.metaText)
                        .lineLimit(2)
                        .truncationMode(.middle)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    Text("检查：\(contract.verifyHint)")
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(contract.enabled ? VigilSettingsTheme.regexText : Color.white.opacity(0.24))
                        .lineLimit(2)
                        .truncationMode(.middle)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 8) {
                if isReadOnlyRepo {
                    if !contract.filePath.isEmpty {
                        VigilGhostLinkButton(title: "打开源文件", icon: "arrow.up.right.square") {
                            AgentInstructionFileResolver.openFileURL(URL(fileURLWithPath: contract.filePath))
                        }
                    }
                } else {
                    VigilAnimatedToggle(
                        isOn: contract.enabled,
                        accessibilityTitle: "启用提交前检查 \(headline)"
                    ) { next in
                        store.upsertDeliveryContract(
                            scope: contract.scope,
                            cwd: contract.cwd,
                            ruleId: contract.id,
                            whenModified: contract.whenModified,
                            exclude: contract.exclude,
                            requireVerify: contract.requireVerify,
                            label: contract.label,
                            verifyHint: contract.verifyHint,
                            enabled: next
                        )
                    }

                    RuleEditIconButton(isActive: isEditing) {
                        confirmingDeleteKey = nil
                        toggleEditContract(contract)
                    }

                    PolicyDeleteControlGroup(
                        isConfirming: isConfirmingDelete,
                        onRequestConfirm: {
                            confirmingDeleteKey = editKey
                        },
                        onCancelConfirm: {
                            confirmingDeleteKey = nil
                        },
                        onConfirmDelete: {
                            confirmingDeleteKey = nil
                            if editingContractKey == editKey {
                                resetEditForm()
                            }
                            store.deleteDeliveryContract(filePath: contract.filePath, ruleId: contract.id)
                            store.showToast("已删除提交前检查")
                        }
                    )
                }
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    // MARK: Validation & Actions

    private struct FormValidationResult {
        let canSave: Bool
        let hasInvalidRegex: Bool
        let hasChanges: Bool
        let blockingHint: String?
    }

    private func evaluateContractForm(
        _ form: DeliveryContractFormState,
        originalContract: PersistedDeliveryContractSummary?
    ) -> FormValidationResult {
        let label = form.label.trimmingCharacters(in: .whitespacesAndNewlines)
        let whenModified = CodeAndContractPolicyValidator.parsePatterns(form.whenModifiedRaw)
        let exclude = CodeAndContractPolicyValidator.parsePatterns(form.excludeRaw)
        let verifyHint = form.verifyHint.trimmingCharacters(in: .whitespacesAndNewlines)
        let requireVerify = parseRequireVerifyLines(form.requireVerifyRaw)
        let hasInvalidRegex = requireVerify.contains { !CodeAndContractPolicyValidator.validateRegex($0).isValid }

        let resolvedScope: PolicyRuleScope = form.scope == .privateProject ? .privateProject : .global
        let originalCwd = originalContract?.cwd.map(CodeAndContractPolicyValidator.normalizedProjectPath)
            .flatMap { $0.isEmpty ? nil : $0 }
        let resolvedCwd = resolvedScope == .privateProject
            ? CodeAndContractPolicyValidator.resolvedTargetCwd(form.projectCwd, fallback: originalCwd ?? defaultProjectCwd)
            : nil
        let missingProjectTarget = resolvedScope == .privateProject && resolvedCwd == nil

        let hasChanges: Bool
        if let originalContract {
            let origScope: PolicyScopeOption = originalContract.scope == .privateProject ? .privateProject : .global
            let origCwd = originalCwd ?? ""
            let nextCwd = resolvedCwd ?? ""
            let origExcluded = VigilRuleExcludeProjectsPicker.normalizedPaths(originalContract.normalizedExcludeProjects)
            let nextExcluded = resolvedScope == .global
                ? VigilRuleExcludeProjectsPicker.normalizedPaths(form.excludeProjects)
                : []
            hasChanges = label != originalContract.label.trimmingCharacters(in: .whitespacesAndNewlines)
                || whenModified != originalContract.whenModified
                || exclude != originalContract.exclude
                || verifyHint != originalContract.verifyHint.trimmingCharacters(in: .whitespacesAndNewlines)
                || requireVerify != originalContract.requireVerify
                || form.scope != origScope
                || (resolvedScope == .privateProject && nextCwd != origCwd)
                || (resolvedScope == .global && nextExcluded != origExcluded)
        } else {
            hasChanges = true
        }

        let blockingHint: String?
        if hasInvalidRegex {
            blockingHint = "请先修正匹配正则中的语法错误"
        } else if missingProjectTarget {
            blockingHint = "请先在「生效范围」中选择一个项目目录"
        } else if label.isEmpty || whenModified.isEmpty || verifyHint.isEmpty || requireVerify.isEmpty {
            blockingHint = "请填写「检查项名称」、「触发文件」、「推荐命令」与至少一条「匹配正则」"
        } else {
            blockingHint = nil
        }

        let canSave = blockingHint == nil && hasChanges
        return FormValidationResult(
            canSave: canSave,
            hasInvalidRegex: hasInvalidRegex,
            hasChanges: hasChanges,
            blockingHint: blockingHint
        )
    }

    private func parseRequireVerifyLines(_ raw: String) -> [String] {
        var seen: Set<String> = []
        var result: [String] = []
        for line in raw.components(separatedBy: .newlines) {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            result.append(trimmed)
        }
        return result
    }

    private func saveContract(
        form: DeliveryContractFormState,
        ruleId: String?,
        enabled: Bool,
        originalContract: PersistedDeliveryContractSummary?
    ) {
        let resolvedScope: PolicyRuleScope = form.scope == .privateProject ? .privateProject : .global
        let originalCwd = originalContract?.cwd.map(CodeAndContractPolicyValidator.normalizedProjectPath)
            .flatMap { $0.isEmpty ? nil : $0 }
        let resolvedCwd = resolvedScope == .privateProject
            ? CodeAndContractPolicyValidator.resolvedTargetCwd(form.projectCwd, fallback: originalCwd ?? defaultProjectCwd)
            : nil

        let whenModified = CodeAndContractPolicyValidator.parsePatterns(form.whenModifiedRaw)
        let exclude = CodeAndContractPolicyValidator.parsePatterns(form.excludeRaw)
        let requireVerify = parseRequireVerifyLines(form.requireVerifyRaw)
        let trimmedLabel = form.label.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedVerifyHint = form.verifyHint.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedExcludeProjects: [String]? = resolvedScope == .global
            ? VigilRuleExcludeProjectsPicker.normalizedPaths(form.excludeProjects)
            : nil

        store.upsertDeliveryContract(
            scope: resolvedScope,
            cwd: resolvedCwd,
            ruleId: ruleId,
            whenModified: whenModified,
            exclude: exclude,
            requireVerify: requireVerify,
            label: trimmedLabel,
            verifyHint: trimmedVerifyHint,
            enabled: enabled,
            excludeProjects: resolvedExcludeProjects
        )

        if let originalContract {
            let scopeChanged = resolvedScope != originalContract.scope
                || (resolvedScope == .privateProject && (resolvedCwd ?? "") != (originalCwd ?? ""))
            if scopeChanged, !originalContract.filePath.isEmpty {
                store.deleteDeliveryContract(filePath: originalContract.filePath, ruleId: originalContract.id)
            }
            store.showToast("已更新提交前检查")
        } else {
            store.showToast("已保存提交前检查")
        }
    }

    private func consumePendingDraftIfNeeded() {
        guard let draft = pendingDraft else { return }
        pendingDraft = nil
        resetEditForm()
        confirmingDeleteKey = nil
        addForm = DeliveryContractFormState.fromDraft(draft, defaultProjectCwd: defaultProjectCwd)
        isAdding = true
    }

    private func consumePendingInspectIfNeeded() {
        guard let ruleId = pendingInspectRuleId else { return }
        if let userContract = userContracts.first(where: { $0.id == ruleId }) {
            pendingInspectRuleId = nil
            confirmingDeleteKey = nil
            openEditContract(userContract)
        } else if repoContracts.contains(where: { $0.id == ruleId }) {
            isRepoContractsExpanded = true
            pendingInspectRuleId = nil
        } else if !allContracts.isEmpty {
            pendingInspectRuleId = nil
        }
    }

    private static func contractEditKey(for contract: PersistedDeliveryContractSummary) -> String {
        "\(contract.filePath)::\(contract.id)"
    }

    private func toggleEditContract(_ contract: PersistedDeliveryContractSummary) {
        let key = Self.contractEditKey(for: contract)
        if editingContractKey == key {
            resetEditForm()
        } else {
            openEditContract(contract)
        }
    }

    private func openEditContract(_ contract: PersistedDeliveryContractSummary) {
        if isAdding {
            isAdding = false
            addForm = DeliveryContractFormState()
        }
        editingContractKey = Self.contractEditKey(for: contract)
        editingOriginalContract = contract
        editForm = DeliveryContractFormState.fromPersisted(contract, defaultProjectCwd: defaultProjectCwd)
    }

    private func resetEditForm() {
        editingContractKey = nil
        editingOriginalContract = nil
        editForm = DeliveryContractFormState()
    }
}
