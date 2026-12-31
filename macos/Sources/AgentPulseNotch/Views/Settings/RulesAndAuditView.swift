import AppKit
import SwiftUI

// ============================================================================
// RulesAndAuditView — Vigil「安全与防浪费拦截」工作台
//
// 设计与渲染红线：
// 1. 全文件不使用 `.shadow(...)`、`.blur(...)`、`.compositingGroup()`、`.transition(.move(edge: .top))`、`matchedGeometryEffect` 与 `LazyVStack`；
// 2. 不使用渐变文字或 emoji 图标，统一使用 SF Symbols；
// 3. 所有自定义按钮必须带 `.buttonStyle(.plain).focusable(false).focusEffectDisabled()`；
// 4. 所有动效响应 `@Environment(\.accessibilityReduceMotion)`。
// ============================================================================

enum ApprovalRulesSubtab: String, CaseIterable, Identifiable, Sendable {
    case autoGuards
    case customRules
    case auditLedger

    static let primaryTabs: [ApprovalRulesSubtab] = [.autoGuards, .customRules]

    var id: String { rawValue }

    var title: String {
        switch self {
        case .autoGuards: return "自动护栏"
        case .customRules: return "自定义规则"
        case .auditLedger: return "拦截记录"
        }
    }
}

private enum CustomRuleFilterOption: String, CaseIterable, Identifiable, Sendable {
    case all
    case commandGuards
    case codeRules
    case deliveryContracts

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: return "全部"
        case .commandGuards: return "命令规则"
        case .codeRules: return "代码规则"
        case .deliveryContracts: return "结束前必检"
        }
    }
}

private struct RulesContentWidthKey: PreferenceKey {
    static let defaultValue: CGFloat = 760
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        let next = nextValue()
        if next > 0 {
            value = next
        }
    }
}

enum ApprovalAuditSourceFilter: String, CaseIterable, Hashable, Sendable {
    case all
    case vigilPolicy
    case hostNative

    var title: String {
        switch self {
        case .all: return "全部来源"
        case .vigilPolicy: return "Vigil 规则"
        case .hostNative: return "工具原生确认"
        }
    }
}

enum ApprovalAuditRiskFilter: String, CaseIterable, Hashable, Sendable {
    case all
    case high
    case medium
    case low

    var title: String {
        switch self {
        case .all: return "全部"
        case .high: return "高危"
        case .medium: return "中危"
        case .low: return "低危"
        }
    }
}

enum ApprovalAuditOutcomeFilter: String, CaseIterable, Hashable, Sendable {
    case all
    case allow
    case denyOrBlock
    case timeout

    var title: String {
        switch self {
        case .all: return "全部"
        case .allow: return "已放行"
        case .denyOrBlock: return "拒绝/拦截"
        case .timeout: return "超时"
        }
    }
}

struct PolicyRulePrefillDraft: Equatable, Sendable {
    let pattern: String
    let action: String
    let reason: String
    let scope: PolicyRuleScope
    let workspaceCwd: String?
    let ruleIdHint: String?
    let sampleCommand: String?

    init(
        pattern: String,
        action: String = "confirm",
        reason: String,
        scope: PolicyRuleScope = .global,
        workspaceCwd: String? = nil,
        ruleIdHint: String? = nil,
        sampleCommand: String? = nil
    ) {
        self.pattern = pattern
        self.action = action
        self.reason = reason
        self.scope = scope
        self.workspaceCwd = workspaceCwd
        self.ruleIdHint = ruleIdHint
        self.sampleCommand = sampleCommand
    }
}

enum PolicyRulePrefillBuilder {
    private static let genericShellTools: Set<String> = [
        "bash", "sh", "zsh", "fish", "shell",
        "run_command", "exec_command", "execute_command",
        "terminal", "command", "cmd",
    ]

    private static let fileOperationTools: Set<String> = [
        "write_file", "edit_file", "read_file", "delete_file",
        "multi_edit", "apply_patch", "replace_file_content",
        "write", "edit", "read", "delete",
    ]

    private static let subcommandTools: Set<String> = [
        "git", "npm", "pnpm", "yarn", "npx", "bun", "cargo", "go",
        "docker", "kubectl", "helm", "terraform", "gh", "glab",
        "mcak", "brew", "launchctl", "systemctl", "pip", "pip3",
        "uv", "poetry", "aws", "gcloud", "az", "vercel", "netlify",
        "firebase", "supabase", "swift",
    ]

    private static let valueTakingFlags: Set<String> = [
        "-C", "-c", "-n", "--namespace", "--context", "--kubeconfig",
        "-f", "--file", "-m", "--message", "-t", "--tag", "-o", "--output",
    ]

    private static let highSignalFlags: Set<String> = [
        "--force", "--force-with-lease", "-f", "--hard",
        "--prod", "--production", "--no-verify", "--delete",
        "-D", "--purge", "--privileged", "--allow-root",
    ]

    private static let knownCommandsForProse: [String] = [
        "git", "rm", "mcak", "npm", "pnpm", "yarn", "npx",
        "kubectl", "terraform", "docker", "gh", "glab",
        "vercel", "curl", "sudo", "chmod", "chown", "swift", "vitest",
    ]

    static func isGenericShellTool(_ toolName: String) -> Bool {
        genericShellTools.contains(toolName.lowercased())
    }

    static func fromAuditRecord(_ record: ApprovalAuditRecord) -> PolicyRulePrefillDraft? {
        let trimmedCommand = nonEmpty(record.command)
        let trimmedMatched = nonEmpty(record.matchedPattern)
        let trimmedHeadline = nonEmpty(record.headline)
        let trimmedTool = nonEmpty(record.toolName)

        let action = defaultAction(for: record)
        let normalizedCwd = nonEmpty(record.cwd).flatMap { raw -> String? in
            let expanded = (raw as NSString).expandingTildeInPath
            let standardized = URL(fileURLWithPath: expanded).standardizedFileURL.path
            return standardized.isEmpty ? nil : standardized
        }

        let pattern: String?
        let sampleCommand: String?

        if let cmd = trimmedCommand {
            let singleLine = collapsedWhitespace(cmd)
            sampleCommand = singleLine
            if looksLikeFilePath(singleLine, toolName: trimmedTool) {
                pattern = filePathPattern(from: singleLine) ?? toolFallbackPattern(trimmedTool)
            } else {
                pattern = shellCommandPattern(from: singleLine)
            }
        } else if let matched = trimmedMatched, isValidRegex(matched) {
            pattern = matched
            sampleCommand = nil
        } else if let headline = trimmedHeadline {
            if let extractedBacktick = firstBacktickCodeSpan(in: headline) {
                sampleCommand = extractedBacktick
                if looksLikeFilePath(extractedBacktick, toolName: trimmedTool) {
                    pattern = filePathPattern(from: extractedBacktick)
                } else {
                    pattern = shellCommandPattern(from: extractedBacktick)
                }
            } else if let inlinePattern = inlineCommandPattern(in: headline) {
                pattern = inlinePattern
                sampleCommand = nil
            } else if let toolPattern = toolFallbackPattern(trimmedTool) {
                pattern = toolPattern
                sampleCommand = nil
            } else {
                pattern = safePhrasePattern(from: headline)
                sampleCommand = nil
            }
        } else if let toolPattern = toolFallbackPattern(trimmedTool) {
            pattern = toolPattern
            sampleCommand = nil
        } else {
            pattern = nil
            sampleCommand = nil
        }

        guard let resolvedPattern = nonEmpty(pattern), isValidRegex(resolvedPattern) else {
            return nil
        }

        let summarySubject = conciseSubject(
            command: trimmedCommand,
            headline: trimmedHeadline,
            toolName: trimmedTool
        )
        let reason: String
        if let existingReason = nonEmpty(record.reason), existingReason.count >= 4 {
            reason = existingReason
        } else if action == "deny" {
            reason = "来自拦截历史：禁止高危操作「\(summarySubject)」"
        } else {
            reason = "来自拦截历史：执行「\(summarySubject)」前需确认"
        }

        return PolicyRulePrefillDraft(
            pattern: resolvedPattern,
            action: action,
            reason: reason,
            scope: .global,
            workspaceCwd: normalizedCwd,
            ruleIdHint: nonEmpty(record.ruleId),
            sampleCommand: sampleCommand
        )
    }

    static func fromManagedArtifact(_ item: ManagedArtifactItem) -> PolicyRulePrefillDraft? {
        let title = nonEmpty(item.title)
        let desc = nonEmpty(item.description)
        let preview = nonEmpty(item.preview)
        guard title != nil || desc != nil || preview != nil else {
            return nil
        }

        let normalizedCwd = nonEmpty(item.projectCwd).flatMap { raw -> String? in
            let expanded = (raw as NSString).expandingTildeInPath
            let standardized = URL(fileURLWithPath: expanded).standardizedFileURL.path
            return standardized.isEmpty ? nil : standardized
        }
        let scope: PolicyRuleScope = (item.scope == .project && normalizedCwd != nil) ? .privateProject : .global

        if item.category == .policyGuard,
           let preview,
           let jsonDraft = extractFirstRuleFromPolicyJsonPreview(
               preview,
               fallbackTitle: title,
               scope: scope,
               workspaceCwd: normalizedCwd,
               ruleIdHint: item.id
           ) {
            return jsonDraft
        }

        let searchSources = [title, desc, preview].compactMap { $0 }
        var extractedPattern: String?
        var sampleCommand: String?

        for source in searchSources {
            if let codeSpan = firstCommandOrFlagCodeSpan(in: source) {
                sampleCommand = codeSpan
                extractedPattern = shellCommandPattern(from: codeSpan)
                if extractedPattern != nil { break }
            }
        }

        if extractedPattern == nil {
            for source in searchSources {
                if let inline = inlineCommandPattern(in: source) {
                    extractedPattern = inline
                    break
                }
            }
        }

        if extractedPattern == nil {
            let combined = searchSources.joined(separator: " ")
            extractedPattern = semanticFallbackPattern(for: combined)
        }

        guard let finalPattern = nonEmpty(extractedPattern), isValidRegex(finalPattern) else {
            return nil
        }

        let combinedLower = searchSources.joined(separator: " ").lowercased()
        let isStrongProhibition = combinedLower.contains("禁止")
            || combinedLower.contains("严禁")
            || combinedLower.contains("绝不")
            || combinedLower.contains("deny")
            || combinedLower.contains("block")
        let action = (isStrongProhibition && item.effectiveness?.status == .violated) ? "deny" : "confirm"

        let displayTitle = title ?? desc ?? item.id
        let originLabel: String = switch item.category {
        case .handbookRule: "规范手册"
        case .handbookSkill: "工作流 Skill"
        case .efficiencyFence: "效率策略"
        case .policyGuard: "拦截规则"
        default: "规则"
        }
        let reason = "升级自\(originLabel)「\(displayTitle)」：执行前弹窗确认"

        return PolicyRulePrefillDraft(
            pattern: finalPattern,
            action: action,
            reason: reason,
            scope: scope,
            workspaceCwd: normalizedCwd,
            ruleIdHint: "l3-\(item.id)",
            sampleCommand: sampleCommand
        )
    }

    static func shellCommandPattern(from rawCommand: String) -> String? {
        let segment = primaryCommandSegment(from: rawCommand)
        let tokens = tokenizeShell(segment)
        guard !tokens.isEmpty else { return nil }

        var index = 0
        var prefixTokens: [String] = []
        if tokens[index] == "env" {
            index += 1
            while index < tokens.count && isEnvAssignment(tokens[index]) {
                index += 1
            }
        } else {
            while index < tokens.count && isEnvAssignment(tokens[index]) {
                index += 1
            }
        }
        guard index < tokens.count else { return nil }

        if tokens[index] == "sudo", index + 1 < tokens.count {
            prefixTokens.append("sudo")
            index += 1
        }

        let rawExec = tokens[index]
        let executable = normalizedExecutableName(rawExec)
        guard !executable.isEmpty, !isEphemeralOrPathToken(executable) else {
            return nil
        }

        var coreTokens = prefixTokens + [executable]
        var cursor = index + 1
        var skippedIntermediateArgs = false

        if subcommandTools.contains(executable.lowercased()) {
            while cursor < tokens.count {
                let tok = tokens[cursor]
                if tok.hasPrefix("-") {
                    skippedIntermediateArgs = true
                    if valueTakingFlags.contains(tok), cursor + 1 < tokens.count {
                        cursor += 2
                    } else {
                        cursor += 1
                    }
                    continue
                }
                if !isEphemeralOrPathToken(tok), !isNoiseArgument(tok) {
                    coreTokens.append(tok)
                    cursor += 1
                }
                break
            }
        } else if cursor < tokens.count {
            let nextTok = tokens[cursor]
            if !nextTok.hasPrefix("-"),
               !isEphemeralOrPathToken(nextTok),
               !isNoiseArgument(nextTok),
               isWordLikeIdentifier(nextTok) {
                coreTokens.append(nextTok)
                cursor += 1
            }
        }

        var flagSuffix: String?
        let remaining = Array(tokens[cursor...])
        if executable.lowercased() == "rm" {
            let hasCombinedRF = remaining.contains { isRmRecursiveForceFlag($0) }
            let hasSeparateRF = remaining.contains(where: { $0 == "-r" || $0 == "-R" || $0 == "--recursive" })
                && remaining.contains(where: { $0 == "-f" || $0 == "--force" })
            if hasCombinedRF {
                flagSuffix = #"[^\n;&|]*\s-(?:[^\s]*[rR][^\s]*f|[^\s]*f[^\s]*[rR])"#
            } else if hasSeparateRF {
                flagSuffix = #"[^\n;&|]*\s-[rRfF]"#
            }
        }

        if flagSuffix == nil {
            for tok in remaining {
                if highSignalFlags.contains(tok) {
                    let escapedFlag = NSRegularExpression.escapedPattern(for: tok)
                    let trail = shouldAddTrailingBoundary(to: tok) ? #"\b"# : ""
                    flagSuffix = #"[^\n;&|]*\s"# + escapedFlag + trail
                    break
                }
            }
        }

        let basePattern: String
        if skippedIntermediateArgs && coreTokens.count >= 2 {
            let first = boundaryWrapped(coreTokens[0])
            let last = coreTokens.dropFirst().map { boundaryWrapped($0) }.joined(separator: #"\s+"#)
            basePattern = "\(first)[^\\n;&|]*\(last)"
        } else {
            let joined = coreTokens.map { NSRegularExpression.escapedPattern(for: $0) }.joined(separator: #"\s+"#)
            let lead = shouldAddLeadingBoundary(to: coreTokens.first ?? "") ? #"\b"# : ""
            let trail = shouldAddTrailingBoundary(to: coreTokens.last ?? "") ? #"\b"# : ""
            basePattern = "\(lead)\(joined)\(trail)"
        }

        let candidate = basePattern + (flagSuffix ?? "")
        if matchesOriginal(candidate, text: rawCommand) {
            return candidate
        }

        let fallback = boundaryWrapped(executable)
        return matchesOriginal(fallback, text: rawCommand) ? fallback : nil
    }

    private static func defaultAction(for record: ApprovalAuditRecord) -> String {
        if record.outcome == .policyBlock {
            return "deny"
        }
        if record.riskLevel == .high,
           record.outcome == .deny || record.outcome == .denyAndRule {
            return "deny"
        }
        return "confirm"
    }

    private static func primaryCommandSegment(from rawCommand: String) -> String {
        let normalizedNewlines = rawCommand
            .replacingOccurrences(of: "\\\n", with: " ")
            .replacingOccurrences(of: "\r\n", with: "\n")
        let firstLine = normalizedNewlines
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first(where: { !$0.isEmpty }) ?? rawCommand

        let separators = ["&&", "||", ";"]
        var segments: [String] = [firstLine]
        for sep in separators {
            segments = segments.flatMap { $0.components(separatedBy: sep) }
        }
        let trimmedSegments = segments
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        for segment in trimmedSegments {
            let head = tokenizeShell(segment).first?.lowercased() ?? ""
            if head == "cd" || head == "pushd" || head == "export" || head == "source" || head == "." {
                continue
            }
            return segment
        }
        return trimmedSegments.first ?? firstLine
    }

    private static func tokenizeShell(_ command: String) -> [String] {
        var result: [String] = []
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
            if let q = quote {
                if ch == q {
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
                    result.append(current)
                    current = ""
                }
            } else {
                current.append(ch)
            }
        }
        if !current.isEmpty {
            result.append(current)
        }
        return result
    }

    private static func normalizedExecutableName(_ raw: String) -> String {
        if raw.contains("/") {
            return URL(fileURLWithPath: raw).lastPathComponent
        }
        return raw
    }

    private static func looksLikeFilePath(_ text: String, toolName: String?) -> Bool {
        let lowerTool = toolName?.lowercased() ?? ""
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains(" ") else { return false }
        if fileOperationTools.contains(lowerTool) {
            return true
        }
        return trimmed.hasPrefix("/")
            || trimmed.hasPrefix("~/")
            || trimmed.hasPrefix("./")
            || trimmed.hasPrefix("../")
    }

    private static func filePathPattern(from rawPath: String) -> String? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let url = URL(fileURLWithPath: trimmed)
        let filename = url.lastPathComponent
        guard !filename.isEmpty, !looksLikeRandomHash(filename) else { return nil }
        let escaped = NSRegularExpression.escapedPattern(for: filename)
        let suffix = shouldAddTrailingBoundary(to: filename) ? #"\b"# : ""
        let candidate = "\(escaped)\(suffix)"
        return matchesOriginal(candidate, text: rawPath) ? candidate : escaped
    }

    private static func toolFallbackPattern(_ toolName: String?) -> String? {
        guard let tool = nonEmpty(toolName) else { return nil }
        guard !genericShellTools.contains(tool.lowercased()) else { return nil }
        return boundaryWrapped(tool)
    }

    private static func safePhrasePattern(from text: String) -> String? {
        let cleaned = collapsedWhitespace(text)
        let words = cleaned.split(separator: " ").map(String.init).filter { !isEphemeralOrPathToken($0) && !isNoiseArgument($0) }
        let slice = Array(words.prefix(3))
        guard !slice.isEmpty else { return nil }
        let joined = slice.map { NSRegularExpression.escapedPattern(for: $0) }.joined(separator: #"\s+"#)
        let lead = shouldAddLeadingBoundary(to: slice.first ?? "") ? #"\b"# : ""
        let trail = shouldAddTrailingBoundary(to: slice.last ?? "") ? #"\b"# : ""
        return "\(lead)\(joined)\(trail)"
    }

    private static func inlineCommandPattern(in text: String) -> String? {
        let tokens = tokenizeShell(collapsedWhitespace(text))
        for (idx, tok) in tokens.enumerated() {
            let normalized = normalizedExecutableName(tok).lowercased()
            if knownCommandsForProse.contains(normalized) {
                let tail = tokens[idx...].prefix(4).joined(separator: " ")
                if let extracted = shellCommandPattern(from: tail) {
                    return extracted
                }
            }
            if tok.hasPrefix("--"), tok.count > 3, highSignalFlags.contains(tok) {
                let escaped = NSRegularExpression.escapedPattern(for: tok)
                return shouldAddTrailingBoundary(to: tok) ? "\(escaped)\\b" : escaped
            }
        }
        return nil
    }

    private static func firstBacktickCodeSpan(in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: #"`([^`\n]{2,120})`"#) else {
            return nil
        }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        for match in regex.matches(in: text, range: range) {
            if let r = Range(match.range(at: 1), in: text) {
                let candidate = String(text[r]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !candidate.isEmpty {
                    return candidate
                }
            }
        }
        return nil
    }

    private static func firstCommandOrFlagCodeSpan(in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: #"`([^`\n]{2,120})`"#) else {
            return nil
        }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        for match in regex.matches(in: text, range: range) {
            if let r = Range(match.range(at: 1), in: text) {
                let candidate = String(text[r]).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !candidate.isEmpty else { continue }
                let firstWord = tokenizeShell(candidate).first.map(normalizedExecutableName)?.lowercased() ?? ""
                if knownCommandsForProse.contains(firstWord)
                    || candidate.hasPrefix("--")
                    || candidate.contains(" ") {
                    return candidate
                }
            }
        }
        return nil
    }

    private static func extractFirstRuleFromPolicyJsonPreview(
        _ preview: String,
        fallbackTitle: String?,
        scope: PolicyRuleScope,
        workspaceCwd: String?,
        ruleIdHint: String
    ) -> PolicyRulePrefillDraft? {
        guard let data = preview.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        let guards = (json["commandGuards"] as? [[String: Any]])
            ?? (json["rules"] as? [[String: Any]])
            ?? []
        for entry in guards {
            guard let pattern = nonEmpty(entry["pattern"] as? String), isValidRegex(pattern) else {
                continue
            }
            let rawAction = nonEmpty(entry["action"] as? String)?.lowercased() ?? "confirm"
            let action = (rawAction == "deny" || rawAction == "allow") ? rawAction : "confirm"
            let reason = nonEmpty(entry["reason"] as? String)
                ?? "升级自拦截规则「\(fallbackTitle ?? ruleIdHint)」"
            let id = nonEmpty(entry["id"] as? String) ?? ruleIdHint
            return PolicyRulePrefillDraft(
                pattern: pattern,
                action: action,
                reason: reason,
                scope: scope,
                workspaceCwd: workspaceCwd,
                ruleIdHint: id
            )
        }
        return nil
    }

    private static func semanticFallbackPattern(for text: String) -> String {
        let lower = text.lowercased()
        if lower.contains("force") || lower.contains("强推") {
            return #"\bgit\s+push\b[^\n;&|]*(?:--force\b|-f\b)"#
        }
        if lower.contains("删除") || lower.contains("rm ") || lower.contains("rm -rf") {
            return #"\brm\b[^\n;&|]*\s-(?:[^\s]*[rR][^\s]*f|[^\s]*f[^\s]*[rR])"#
        }
        if lower.contains("发布") || lower.contains("发版") || lower.contains("部署") || lower.contains("release") || lower.contains("publish") || lower.contains("deploy") {
            return #"\b(?:npm\s+publish|pnpm\s+publish|yarn\s+publish|mcak\s+release|vercel\b[^\n;&|]*--prod\b|kubectl\b[^\n;&|]*\b(?:apply|delete)\b|terraform\b[^\n;&|]*\b(?:apply|destroy)\b)"#
        }
        if lower.contains("单测") || lower.contains("测试") || lower.contains("提交") || lower.contains("推送") || lower.contains("合入") || lower.contains("commit") || lower.contains("push") || lower.contains("test") {
            return #"\bgit\s+(?:commit|push)\b"#
        }
        let asciiWords = lower
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { $0.count >= 3 && $0.count <= 24 && !looksLikeRandomHash($0) }
        if let firstAscii = asciiWords.first {
            return #"\b"# + NSRegularExpression.escapedPattern(for: firstAscii) + #"\b"#
        }
        return #"\b(?:git\s+(?:commit|push)|mcak\s+release)\b"#
    }

    private static func conciseSubject(command: String?, headline: String?, toolName: String?) -> String {
        if let headline = nonEmpty(headline) {
            return headline.count > 48 ? String(headline.prefix(48)) + "…" : headline
        }
        if let command = nonEmpty(command) {
            let single = collapsedWhitespace(command)
            return single.count > 48 ? String(single.prefix(48)) + "…" : single
        }
        return nonEmpty(toolName) ?? "工具调用"
    }

    private static func isEnvAssignment(_ token: String) -> Bool {
        guard let eqIdx = token.firstIndex(of: "="), eqIdx > token.startIndex else { return false }
        let key = token[..<eqIdx]
        return key.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" }
    }

    private static func isRmRecursiveForceFlag(_ token: String) -> Bool {
        guard token.hasPrefix("-"), !token.hasPrefix("--") else { return false }
        let chars = Set(token.dropFirst())
        return (chars.contains("r") || chars.contains("R")) && chars.contains("f")
    }

    private static func isEphemeralOrPathToken(_ token: String) -> Bool {
        if token.hasPrefix("/tmp/")
            || token.hasPrefix("/private/tmp/")
            || token.hasPrefix("/var/folders/")
            || token.hasPrefix("/Users/")
            || token.hasPrefix("/home/")
            || token.hasPrefix("~/")
            || token.contains("://") {
            return true
        }
        return looksLikeRandomHash(token)
    }

    private static func isNoiseArgument(_ token: String) -> Bool {
        if token.hasPrefix("/") || token.hasPrefix("./") || token.hasPrefix("../") {
            return true
        }
        if token.allSatisfy({ $0.isNumber || $0 == "." }) {
            return true
        }
        return false
    }

    private static func looksLikeRandomHash(_ token: String) -> Bool {
        let stripped = token.replacingOccurrences(of: "-", with: "")
        let hexChars = CharacterSet(charactersIn: "0123456789abcdefABCDEF")
        if stripped.count >= 8 && stripped.unicodeScalars.allSatisfy({ hexChars.contains($0) }) {
            return true
        }
        return false
    }

    private static func isWordLikeIdentifier(_ token: String) -> Bool {
        guard let first = token.first, first.isLetter else { return false }
        return token.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }
    }

    private static func boundaryWrapped(_ token: String, alreadyWrapped: Bool = false) -> String {
        if alreadyWrapped { return token }
        let escaped = NSRegularExpression.escapedPattern(for: token)
        let lead = shouldAddLeadingBoundary(to: token) ? #"\b"# : ""
        let trail = shouldAddTrailingBoundary(to: token) ? #"\b"# : ""
        return "\(lead)\(escaped)\(trail)"
    }

    private static func shouldAddLeadingBoundary(to token: String) -> Bool {
        guard let first = token.unicodeScalars.first else { return false }
        return CharacterSet.alphanumerics.contains(first) || first == "_"
    }

    private static func shouldAddTrailingBoundary(to token: String) -> Bool {
        guard let last = token.unicodeScalars.last else { return false }
        return CharacterSet.alphanumerics.contains(last) || last == "_"
    }

    private static func matchesOriginal(_ pattern: String, text: String) -> Bool {
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return false }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.firstMatch(in: text, range: range) != nil
    }

    private static func isValidRegex(_ pattern: String) -> Bool {
        (try? NSRegularExpression(pattern: pattern)) != nil
    }

    private static func collapsedWhitespace(_ text: String) -> String {
        text.components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

enum PolicyRuleArtifactMatcher {
    static func matchRule(
        for artifact: ManagedArtifactItem,
        in rules: [PersistedCommandGuardSummary]
    ) -> PersistedCommandGuardSummary? {
        guard !rules.isEmpty else { return nil }

        let candidateIds = candidateRuleIds(for: artifact)
        if let exactById = rules.first(where: { candidateIds.contains($0.id) }) {
            return exactById
        }

        let trimmedTitle = artifact.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedTitle.isEmpty,
           let exactByReason = rules.first(where: {
               $0.reason.trimmingCharacters(in: .whitespacesAndNewlines) == trimmedTitle
           }) {
            return exactByReason
        }

        let normalizedArtifactPath = normalizedPath(artifact.targetPath)
        if !normalizedArtifactPath.isEmpty {
            let pathMatches = rules.filter { normalizedPath($0.filePath) == normalizedArtifactPath }
            if let preferred = pathMatches.sorted(by: { lhs, rhs in
                if lhs.hitCount != rhs.hitCount { return lhs.hitCount > rhs.hitCount }
                if lhs.enabled != rhs.enabled { return lhs.enabled && !rhs.enabled }
                return false
            }).first {
                return preferred
            }
        }

        if artifact.scope == .project,
           let artifactCwd = artifact.projectCwd.map(normalizedPath),
           !artifactCwd.isEmpty {
            let cwdMatches = rules.filter {
                $0.scope == .privateProject && normalizedPath($0.cwd ?? "") == artifactCwd
            }
            if let preferred = cwdMatches.sorted(by: { $0.hitCount > $1.hitCount }).first {
                return preferred
            }
        }

        return nil
    }

    private static func candidateRuleIds(for artifact: ManagedArtifactItem) -> Set<String> {
        var ids: Set<String> = [artifact.id]
        for prefix in ["policy-rule:", "policy_guard:", "guard:", "rule:"] {
            if artifact.id.hasPrefix(prefix) {
                let stripped = String(artifact.id.dropFirst(prefix.count))
                if !stripped.isEmpty {
                    ids.insert(stripped)
                }
            }
        }
        return ids
    }

    private static func normalizedPath(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let expanded = (trimmed as NSString).expandingTildeInPath
        let standardized = URL(fileURLWithPath: expanded).standardizedFileURL.path
        if standardized.count > 1 && standardized.hasSuffix("/") {
            return String(standardized.dropLast())
        }
        return standardized
    }
}

enum ApprovalAuditFilter {
    static func source(for record: ApprovalAuditRecord) -> ApprovalAuditSourceFilter {
        let hasRuleId = !(record.ruleId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasPolicyLabel = !(record.policyRuleLabel?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasPolicySource = !(record.policyRuleSource?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        if hasRuleId
            || hasPolicyLabel
            || hasPolicySource
            || record.outcome == .policyBlock
            || record.outcome == .policyConfirm
            || record.outcome == .denyAndRule
        {
            return .vigilPolicy
        }
        return .hostNative
    }

    static func filter(
        records: [ApprovalAuditRecord],
        riskFilter: ApprovalAuditRiskFilter,
        outcomeFilter: ApprovalAuditOutcomeFilter,
        sourceFilter: ApprovalAuditSourceFilter = .all
    ) -> [ApprovalAuditRecord] {
        records.filter { record in
            let matchesSource: Bool = switch sourceFilter {
            case .all:
                true
            case .vigilPolicy:
                source(for: record) == .vigilPolicy
            case .hostNative:
                source(for: record) == .hostNative
            }
            guard matchesSource else { return false }

            let matchesRisk: Bool = switch riskFilter {
            case .all:
                true
            case .high:
                record.riskLevel == .high
            case .medium:
                record.riskLevel == .medium
            case .low:
                record.riskLevel == .low
            }
            guard matchesRisk else { return false }

            let matchesOutcome: Bool = switch outcomeFilter {
            case .all:
                true
            case .allow:
                record.outcome == .allow
                    || record.outcome == .alwaysAllow
                    || record.outcome == .autoAllow
            case .denyOrBlock:
                record.outcome == .deny
                    || record.outcome == .denyAndRule
                    || record.outcome == .policyBlock
                    || record.outcome == .policyConfirm
            case .timeout:
                record.outcome == .timeout
            }
            return matchesOutcome
        }
    }
}

enum CommandGuardRegexValidator {
    struct ValidationResult: Equatable, Sendable {
        let isValid: Bool
        let errorMessage: String?
    }

    static func validate(_ rawPattern: String) -> ValidationResult {
        let trimmed = rawPattern.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return ValidationResult(isValid: false, errorMessage: nil)
        }
        do {
            _ = try NSRegularExpression(pattern: trimmed)
            return ValidationResult(isValid: true, errorMessage: nil)
        } catch {
            return ValidationResult(
                isValid: false,
                errorMessage: "正则表达式语法无效，请检查括号、字符集或转义"
            )
        }
    }
}

enum CommandGuardPatternHelper {
    struct CommandChipOption: Identifiable, Equatable, Hashable, Sendable {
        let id: String
        let label: String
        let regexFragment: String
        let isPreset: Bool
    }

    enum CommandSandboxStatus: Equatable, Sendable {
        case empty
        case invalidRegex
        case matched
        case allowed
    }

    struct ParsedChipState: Equatable, Sendable {
        let options: [CommandChipOption]
        let selectedIds: Set<String>
    }

    private static let releaseDeployPresetChips: [CommandChipOption] = [
        CommandChipOption(id: "npm publish", label: "npm publish", regexFragment: #"npm\s+publish"#, isPreset: true),
        CommandChipOption(id: "pnpm publish", label: "pnpm publish", regexFragment: #"pnpm\s+publish"#, isPreset: true),
        CommandChipOption(id: "yarn publish", label: "yarn publish", regexFragment: #"yarn\s+publish"#, isPreset: true),
        CommandChipOption(id: "mcak release", label: "mcak release", regexFragment: #"mcak\s+release"#, isPreset: true),
        CommandChipOption(id: "vercel --prod", label: "vercel --prod", regexFragment: #"vercel\s+--prod"#, isPreset: true),
        CommandChipOption(id: "kubectl apply/delete", label: "kubectl apply/delete", regexFragment: #"kubectl\s+(?:apply|delete)\b"#, isPreset: true),
        CommandChipOption(id: "terraform apply/destroy", label: "terraform apply/destroy", regexFragment: #"terraform\s+(?:apply|destroy)\b"#, isPreset: true),
    ]

    private static let destructiveGitPresetChips: [CommandChipOption] = [
        CommandChipOption(id: "git reset --hard", label: "git reset --hard", regexFragment: #"git\s+reset\s+--hard\b"#, isPreset: true),
        CommandChipOption(id: "git clean -f", label: "git clean -f", regexFragment: #"git\s+clean\s+-[^\n;&|]*f"#, isPreset: true),
        CommandChipOption(id: "git checkout -- .", label: "git checkout -- .", regexFragment: #"git\s+checkout\s+--\s+\."#, isPreset: true),
    ]

    static func parseToChips(pattern: String, ruleId: String? = nil) -> ParsedChipState? {
        let trimmed = pattern.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return ParsedChipState(options: [], selectedIds: [])
        }
        guard (try? NSRegularExpression(pattern: trimmed)) != nil else {
            return nil
        }

        let extracted = extractTopLevelBranches(from: trimmed)
        let branches = extracted.branches
        guard !branches.isEmpty else { return nil }

        let presetPack = detectPresetPack(
            branches: branches,
            ruleId: ruleId,
            wasGitPrefixedGroup: extracted.wasGitPrefixedGroup
        )

        if let presetChips = presetPack {
            var selectedIds: Set<String> = []
            var customOptions: [CommandChipOption] = []
            var seenCustomIds: Set<String> = []

            for branch in branches {
                if let matchedPreset = matchPresetChip(branch: branch, in: presetChips) {
                    selectedIds.insert(matchedPreset.id)
                } else if let plainPhrase = parseSimpleBranchToPlainPhrase(branch) {
                    let frag = compileFragment(forPlainPhrase: plainPhrase)
                    guard !frag.isEmpty else { continue }
                    let customId = "custom:\(frag)"
                    if seenCustomIds.insert(customId).inserted {
                        customOptions.append(
                            CommandChipOption(
                                id: customId,
                                label: plainPhrase,
                                regexFragment: frag,
                                isPreset: false
                            )
                        )
                    }
                    selectedIds.insert(customId)
                } else {
                    return nil
                }
            }

            return ParsedChipState(options: presetChips + customOptions, selectedIds: selectedIds)
        }

        var options: [CommandChipOption] = []
        var selectedIds: Set<String> = []
        var seenIds: Set<String> = []

        for branch in branches {
            guard let plainPhrase = parseSimpleBranchToPlainPhrase(branch) else {
                return nil
            }
            let frag = compileFragment(forPlainPhrase: plainPhrase)
            guard !frag.isEmpty else { continue }
            let optionId = "custom:\(frag)"
            if seenIds.insert(optionId).inserted {
                options.append(
                    CommandChipOption(
                        id: optionId,
                        label: plainPhrase,
                        regexFragment: frag,
                        isPreset: false
                    )
                )
            }
            selectedIds.insert(optionId)
        }

        return options.isEmpty ? nil : ParsedChipState(options: options, selectedIds: selectedIds)
    }

    static func compileFragment(forPlainPhrase raw: String) -> String {
        let tokens = raw
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
        guard !tokens.isEmpty else { return "" }
        return tokens
            .map { NSRegularExpression.escapedPattern(for: $0) }
            .joined(separator: #"\s+"#)
    }

    static func compilePattern(from state: ParsedChipState) -> String {
        var seenFragments: Set<String> = []
        var selected: [CommandChipOption] = []
        for option in state.options where state.selectedIds.contains(option.id) {
            let frag = option.regexFragment.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !frag.isEmpty, seenFragments.insert(frag).inserted else { continue }
            selected.append(option)
        }
        guard !selected.isEmpty else { return "" }

        if selected.count == 1 {
            let frag = selected[0].regexFragment
            let prefix = shouldAddLeadingBoundary(to: frag) ? #"\b"# : ""
            let suffix = shouldAddTrailingBoundary(to: frag) ? #"\b"# : ""
            return "\(prefix)\(frag)\(suffix)"
        }

        let allCanLead = selected.allSatisfy { shouldAddLeadingBoundary(to: $0.regexFragment) }
        let allCanTrail = selected.allSatisfy { canSafelyShareOuterTrailingBoundary(for: $0.regexFragment) }

        if allCanLead && allCanTrail {
            let joined = selected.map(\.regexFragment).joined(separator: "|")
            return "\\b(?:\(joined))\\b"
        }

        let formattedBranches = selected.map { option -> String in
            let frag = option.regexFragment
            let lead = (!allCanLead && shouldAddLeadingBoundary(to: frag)) ? #"\b"# : ""
            let trail = (!allCanTrail && shouldAddTrailingBoundary(to: frag)) ? #"\b"# : ""
            return "\(lead)\(frag)\(trail)"
        }
        let leadPrefix = allCanLead ? #"\b"# : ""
        let trailSuffix = allCanTrail ? #"\b"# : ""
        return "\(leadPrefix)(?:\(formattedBranches.joined(separator: "|")))\(trailSuffix)"
    }

    static func humanSummary(for pattern: String, ruleId: String? = nil) -> String? {
        guard let parsed = parseToChips(pattern: pattern, ruleId: ruleId) else {
            return nil
        }
        let labels = parsed.options
            .filter { parsed.selectedIds.contains($0.id) }
            .map(\.label)
        guard !labels.isEmpty else { return nil }
        if labels.count <= 3 {
            return "命中：\(labels.joined(separator: " · "))"
        }
        let head = labels.prefix(3).joined(separator: " · ")
        return "命中：\(head) 等 \(labels.count) 项"
    }

    static func testCommand(_ sample: String, against pattern: String) -> CommandSandboxStatus {
        let trimmedSample = sample.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSample.isEmpty else { return .empty }

        let trimmedPattern = pattern.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPattern.isEmpty,
              let regex = try? NSRegularExpression(pattern: trimmedPattern) else {
            return .invalidRegex
        }
        let range = NSRange(sample.startIndex..<sample.endIndex, in: sample)
        return regex.firstMatch(in: sample, range: range) != nil ? .matched : .allowed
    }

    private static func detectPresetPack(
        branches: [String],
        ruleId: String?,
        wasGitPrefixedGroup: Bool
    ) -> [CommandChipOption]? {
        if ruleId == "vigil-preset-confirm-release-deploy" {
            return releaseDeployPresetChips
        }
        if ruleId == "vigil-preset-confirm-destructive-git" {
            return destructiveGitPresetChips
        }

        let releaseMatches = branches.filter { matchPresetChip(branch: $0, in: releaseDeployPresetChips) != nil }
        let hasExclusiveRelease = releaseMatches.contains {
            $0.contains(#"kubectl\s+"#) || $0.contains(#"terraform\s+"#)
        }
        if releaseMatches.count >= 2 || hasExclusiveRelease {
            return releaseDeployPresetChips
        }

        let gitMatches = branches.filter { matchPresetChip(branch: $0, in: destructiveGitPresetChips) != nil }
        let hasExclusiveGit = gitMatches.contains { $0.contains(#"clean\s+"#) }
        if gitMatches.count >= 2 || hasExclusiveGit || (wasGitPrefixedGroup && !gitMatches.isEmpty) {
            return destructiveGitPresetChips
        }

        return nil
    }

    private static func matchPresetChip(
        branch: String,
        in presetChips: [CommandChipOption]
    ) -> CommandChipOption? {
        let trimmed = branch.trimmingCharacters(in: .whitespacesAndNewlines)
        let stripped = stripOuterWordBoundaries(trimmed)
        for chip in presetChips {
            if trimmed == chip.regexFragment || stripped == chip.regexFragment {
                return chip
            }
            if stripOuterWordBoundaries(chip.regexFragment) == stripped {
                return chip
            }
        }
        return nil
    }

    private static func extractTopLevelBranches(from pattern: String) -> (branches: [String], wasGitPrefixedGroup: Bool) {
        var current = pattern
        if current.hasPrefix(#"\b"#) {
            current = String(current.dropFirst(2))
        }

        if let inner = unwrapSingleNonCapturingGroup(from: current) {
            return (splitTopLevelAlternations(inner), false)
        }

        let gitPrefix = #"git\s+"#
        if current.hasPrefix(gitPrefix) {
            let afterGit = String(current.dropFirst(gitPrefix.count))
            if let inner = unwrapSingleNonCapturingGroup(from: afterGit) {
                let subBranches = splitTopLevelAlternations(inner).map { "\(gitPrefix)\($0)" }
                return (subBranches, true)
            }
        }

        return (splitTopLevelAlternations(current), false)
    }

    private static func unwrapSingleNonCapturingGroup(from candidate: String) -> String? {
        let body = candidate
        if body.hasPrefix("(?:") {
            if body.hasSuffix(#")\b"#) {
                let withoutTrail = String(body.dropLast(2))
                if let closeIdx = closingParenIndex(in: withoutTrail, openingIndex: withoutTrail.startIndex),
                   withoutTrail.index(after: closeIdx) == withoutTrail.endIndex {
                    let innerStart = withoutTrail.index(withoutTrail.startIndex, offsetBy: 3)
                    return String(withoutTrail[innerStart..<closeIdx])
                }
            }
            if body.hasSuffix(")"),
               let closeIdx = closingParenIndex(in: body, openingIndex: body.startIndex),
               body.index(after: closeIdx) == body.endIndex {
                let innerStart = body.index(body.startIndex, offsetBy: 3)
                return String(body[innerStart..<closeIdx])
            }
        }
        _ = body
        return nil
    }

    private static func closingParenIndex(in str: String, openingIndex: String.Index) -> String.Index? {
        var idx = openingIndex
        var depth = 0
        var escaped = false
        var inCharClass = false

        while idx < str.endIndex {
            let ch = str[idx]
            if escaped {
                escaped = false
            } else if ch == "\\" {
                escaped = true
            } else if inCharClass {
                if ch == "]" {
                    inCharClass = false
                }
            } else if ch == "[" {
                inCharClass = true
            } else if ch == "(" {
                depth += 1
            } else if ch == ")" {
                depth -= 1
                if depth == 0 {
                    return idx
                }
            }
            idx = str.index(after: idx)
        }
        return nil
    }

    private static func splitTopLevelAlternations(_ str: String) -> [String] {
        var result: [String] = []
        var current = ""
        var depth = 0
        var escaped = false
        var inCharClass = false

        for ch in str {
            if escaped {
                current.append(ch)
                escaped = false
                continue
            }
            if ch == "\\" {
                current.append(ch)
                escaped = true
                continue
            }
            if inCharClass {
                current.append(ch)
                if ch == "]" {
                    inCharClass = false
                }
                continue
            }
            if ch == "[" {
                inCharClass = true
                current.append(ch)
            } else if ch == "(" {
                depth += 1
                current.append(ch)
            } else if ch == ")" {
                depth = max(0, depth - 1)
                current.append(ch)
            } else if ch == "|" && depth == 0 {
                result.append(current)
                current = ""
            } else {
                current.append(ch)
            }
        }
        result.append(current)
        return result.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }

    private static func stripOuterWordBoundaries(_ str: String) -> String {
        var result = str
        if result.hasPrefix(#"\b"#) {
            result = String(result.dropFirst(2))
        }
        if result.hasSuffix(#"\b"#) {
            result = String(result.dropLast(2))
        }
        return result
    }

    private static func parseSimpleBranchToPlainPhrase(_ rawBranch: String) -> String? {
        let branch = stripOuterWordBoundaries(rawBranch.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !branch.isEmpty else { return nil }

        let metacharacters: Set<Character> = [".", "*", "+", "?", "[", "]", "(", ")", "{", "}", "^", "$", "|"]
        var output = ""
        var idx = branch.startIndex

        while idx < branch.endIndex {
            let ch = branch[idx]
            if ch == "\\" {
                let nextIdx = branch.index(after: idx)
                guard nextIdx < branch.endIndex else { return nil }
                let nextCh = branch[nextIdx]
                if nextCh == "s" {
                    let plusIdx = branch.index(after: nextIdx)
                    guard plusIdx < branch.endIndex, branch[plusIdx] == "+" else {
                        return nil
                    }
                    if !output.isEmpty && output.last != " " {
                        output.append(" ")
                    }
                    idx = branch.index(after: plusIdx)
                    continue
                }
                if nextCh.isLetter || nextCh.isNumber {
                    return nil
                }
                output.append(nextCh)
                idx = branch.index(after: nextIdx)
                continue
            }

            if metacharacters.contains(ch) {
                return nil
            }
            if ch.isWhitespace {
                if !output.isEmpty && output.last != " " {
                    output.append(" ")
                }
            } else {
                output.append(ch)
            }
            idx = branch.index(after: idx)
        }

        let cleaned = output.trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? nil : cleaned
    }

    private static func shouldAddLeadingBoundary(to frag: String) -> Bool {
        guard !frag.hasPrefix(#"\b"#), let first = frag.first else { return false }
        return first.isASCII && (first.isLetter || first.isNumber || first == "_")
    }

    private static func shouldAddTrailingBoundary(to frag: String) -> Bool {
        guard !frag.hasSuffix(#"\b"#),
              !frag.contains(#"[^\n"#),
              !frag.contains("["),
              let last = frag.last else {
            return false
        }
        return last.isASCII && (last.isLetter || last.isNumber || last == "_")
    }

    private static func canSafelyShareOuterTrailingBoundary(for frag: String) -> Bool {
        frag.hasSuffix(#"\b"#) || shouldAddTrailingBoundary(to: frag)
    }
}

struct BalancedGuardrailRule: Identifiable, Equatable, Sendable {
    let id: String
    let shortTitle: String
    let pattern: String
    let action: String   // "deny" or "confirm"
    let reason: String
}

enum AutoGuardOverlapStatus: Equatable, Sendable {
    case none
    case redundantConfirm
    case upgradedToDeny
}

enum AutoGuardOverlapClassifier {
    private static let legacyAutoGuardCoveredRuleIds: Set<String> = [
        "vigil-preset-deny-force-push",
        "vigil-preset-confirm-destructive-git",
    ]

    private static let legacyGitPushReleaseCoveredRuleIds: Set<String> = [
        "vigil-preset-confirm-merge-to-master",
        "vigil-preset-confirm-git-push",
        "vigil-preset-confirm-release-deploy",
    ]

    private static let overlapPatterns: [NSRegularExpression] = {
        let rawPatterns = [
            #"git\s+push[^\n;&|]*(?:--force|-f\b)"#,
            #"reset\s+--hard"#,
            #"clean\s+-[^\s]*f"#,
            #"checkout\s+--"#,
            #"git\s+restore"#,
            #"rm\s+-[^\s]*r"#,
            #"\bmkfs\b"#,
            #"\bdd\b[^\n;&|]*(?:if|of)="#,
            #"pkill[^\n;&|]*-9"#,
            #"kill\s+-9"#,
            #"killall"#,
            #"\bsudo\b"#,
        ]
        return rawPatterns.compactMap {
            try? NSRegularExpression(pattern: $0, options: [.caseInsensitive])
        }
    }()

    private static let gitPushReleaseOverlapPatterns: [NSRegularExpression] = {
        let rawPatterns = [
            #"git\s+push"#,
            #"gh\s+pr\s+merge"#,
            #"glab\s+mr\s+merge"#,
            #"npm\s+publish"#,
            #"pnpm\s+publish"#,
            #"yarn\s+publish"#,
            #"mcak\s+release"#,
            #"vercel\s+--prod"#,
            #"\bkubectl\b[^\n;&|]*\b(?:apply|delete)\b"#,
            #"\bterraform\b[^\n;&|]*\b(?:apply|destroy)\b"#,
        ]
        return rawPatterns.compactMap {
            try? NSRegularExpression(pattern: $0, options: [.caseInsensitive])
        }
    }()

    private static func matchesAny(_ regexes: [NSRegularExpression], in candidates: [String]) -> Bool {
        candidates.contains { candidate in
            let range = NSRange(candidate.startIndex..., in: candidate)
            return regexes.contains { $0.firstMatch(in: candidate, range: range) != nil }
        }
    }

    static func classify(
        ruleId: String,
        pattern: String,
        action: String,
        dangerousCommandGuardEnabled: Bool,
        gitPushAndReleaseGuardEnabled: Bool = false
    ) -> AutoGuardOverlapStatus {
        guard dangerousCommandGuardEnabled || gitPushAndReleaseGuardEnabled else { return .none }
        let normalizedId = ruleId.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedPattern = pattern.trimmingCharacters(in: .whitespacesAndNewlines)
        let candidates: [String] = {
            guard !normalizedPattern.isEmpty else { return [] }
            let unescapedPattern = normalizedPattern
                .replacingOccurrences(of: #"\s+"#, with: " ")
                .replacingOccurrences(of: #"\s*"#, with: " ")
                .replacingOccurrences(of: #"\s"#, with: " ")
                .replacingOccurrences(of: #"\b"#, with: "")
            return unescapedPattern == normalizedPattern
                ? [normalizedPattern]
                : [normalizedPattern, unescapedPattern]
        }()
        let matchesDangerous = dangerousCommandGuardEnabled
            && (legacyAutoGuardCoveredRuleIds.contains(normalizedId) || matchesAny(overlapPatterns, in: candidates))
        let matchesGitPushRelease = gitPushAndReleaseGuardEnabled
            && (legacyGitPushReleaseCoveredRuleIds.contains(normalizedId) || matchesAny(gitPushReleaseOverlapPatterns, in: candidates))
        guard matchesDangerous || matchesGitPushRelease else { return .none }
        let normalizedAction = action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return normalizedAction == "deny" ? .upgradedToDeny : .redundantConfirm
    }
}

enum BalancedGuardrailPack {
    static let rules: [BalancedGuardrailRule] = [
        BalancedGuardrailRule(
            id: "vigil-preset-confirm-merge-to-master",
            shortTitle: "非主干合入 master",
            pattern: #"\bgit(?:\s+-C\s+\S+)?\s+push\b[^\n;&|]*\s+(?!\+?(?:refs/heads/)?(?:master|main):)\+?[^\s:]+:(?:refs/heads/|origin/)?(?:master|main)(?:\s|[;&|]|$)|\bgit(?:\s+-C\s+\S+)?\s+merge\s+(?:-[msSX]\s+(?:"[^"]*"|'[^']*'|[^"'\s]\S*)\s+|-(?:(?![msSX]\s)[a-zA-Z]|-[a-zA-Z0-9-]+)(?:=[^\s]+)?\s+)*(?!--(?:abort|continue|quit)\b)(?!(?:(?:origin|upstream)/)?(?:master|main)(?:\s|[;&|]|$))(?!-)(?:[^\s;&|]+)|\b(?:gh\s+pr|glab\s+mr)\s+merge\b"#,
            action: "confirm",
            reason: "禁止开发分支（feature/dev 等非 master 分支）直接合入 master / origin/master，需人工审批放行"
        ),
        BalancedGuardrailRule(
            id: "vigil-preset-confirm-git-push",
            shortTitle: "远端推送确认",
            pattern: #"\bgit\s+push\b"#,
            action: "confirm",
            reason: "推送代码到远程仓库前需人工确认"
        ),
        BalancedGuardrailRule(
            id: "vigil-preset-confirm-release-deploy",
            shortTitle: "发版 / 部署确认",
            pattern: #"\b(?:npm\s+publish|pnpm\s+publish|yarn\s+publish|mcak\s+release|vercel\s+--prod|kubectl\s+(?:apply|delete)\b|terraform\s+(?:apply|destroy)\b)"#,
            action: "confirm",
            reason: "触发发版、发布或线上变更前需人工确认"
        ),
    ]

    /// 已从新建模板包移除、但可能仍存在于老用户 rules.json 中的历史预设规则（仅用于标题/正则兼容展示与重叠检测）。
    static let legacyRules: [BalancedGuardrailRule] = [
        BalancedGuardrailRule(
            id: "vigil-preset-deny-force-push",
            shortTitle: "禁止强制推送",
            pattern: #"\bgit\s+push\b[^\n;&|]*(?:--force\b|--force-with-lease\b|-f\b)"#,
            action: "deny",
            reason: "禁止 git push -f / --force 覆盖远端历史"
        ),
        BalancedGuardrailRule(
            id: "vigil-preset-confirm-destructive-git",
            shortTitle: "破坏性 Git 清理",
            pattern: #"\bgit\s+(?:reset\s+--hard\b|clean\s+-[^\n;&|]*f|checkout\s+--\s+\.)"#,
            action: "confirm",
            reason: "git reset --hard / git clean -f 会丢失未提交改动，需人工确认"
        ),
    ]

    static let allKnownRules: [BalancedGuardrailRule] = rules + legacyRules

    static let autoGuardCoveredRuleIds: Set<String> = Set(legacyRules.map(\.id))

    static func isCoveredByAutoGuard(_ ruleId: String, dangerousCommandGuardEnabled: Bool) -> Bool {
        dangerousCommandGuardEnabled && autoGuardCoveredRuleIds.contains(ruleId)
    }

    static func missingRules(from existingRules: [PersistedCommandGuardSummary]) -> [BalancedGuardrailRule] {
        let existingIds = Set(existingRules.map(\.id))
        let existingPatterns = Set(existingRules.map { $0.pattern.trimmingCharacters(in: .whitespacesAndNewlines) })
        return rules.filter { preset in
            !existingIds.contains(preset.id) && !existingPatterns.contains(preset.pattern)
        }
    }

    static func isFullyInstalled(in existingRules: [PersistedCommandGuardSummary]) -> Bool {
        missingRules(from: existingRules).isEmpty
    }
}

private enum RuleAddScopeOption: String, CaseIterable, Hashable {
    case global
    case privateProject

    var title: String {
        switch self {
        case .global: return "全局生效"
        case .privateProject: return "仅指定项目"
        }
    }
}

private enum RulePatternEditorMode: String, CaseIterable, Hashable {
    case visualChips
    case advancedRegex

    var title: String {
        switch self {
        case .visualChips: return "命令勾选"
        case .advancedRegex: return "高级正则"
        }
    }
}

struct KnownProjectOption: Identifiable, Hashable {
    let cwd: String
    let name: String
    var id: String { cwd }
}

enum RuleActionOption: String, CaseIterable, Hashable {
    case confirm
    case deny
    case allow

    init(rawAction: String) {
        switch rawAction.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "deny":
            self = .deny
        case "allow":
            self = .allow
        default:
            self = .confirm
        }
    }

    var title: String {
        switch self {
        case .confirm: return "弹窗确认"
        case .deny: return "直接拦截"
        case .allow: return "静默放行"
        }
    }
}

struct RuleScenarioPreset: Identifiable {
    let id: String
    let title: String
    let icon: String
    let pattern: String
    let action: RuleActionOption
    let reason: String

    static let presets: [RuleScenarioPreset] = [
        RuleScenarioPreset(
            id: "no-unapproved-git",
            title: "禁止擅自 commit / push",
            icon: "arrow.triangle.branch",
            pattern: #"\bgit\s+(?:commit|push)\b"#,
            action: .confirm,
            reason: "严禁擅自提交或推送代码，必须先经人工确认"
        ),
        RuleScenarioPreset(
            id: "deny-force-push",
            title: "禁止强制推送",
            icon: "exclamationmark.shield",
            pattern: #"\bgit\s+push\b[^\n;&|]*(?:--force\b|-f\b)"#,
            action: .deny,
            reason: "禁止 git push -f / --force 覆盖远端历史"
        ),
        RuleScenarioPreset(
            id: "confirm-merge-to-master",
            title: "非主干合入 master",
            icon: "arrow.triangle.merge",
            pattern: #"\bgit(?:\s+-C\s+\S+)?\s+push\b[^\n;&|]*\s+(?!\+?(?:refs/heads/)?(?:master|main):)\+?[^\s:]+:(?:refs/heads/|origin/)?(?:master|main)(?:\s|[;&|]|$)|\bgit(?:\s+-C\s+\S+)?\s+merge\s+(?:-[msSX]\s+(?:"[^"]*"|'[^']*'|[^"'\s]\S*)\s+|-(?:(?![msSX]\s)[a-zA-Z]|-[a-zA-Z0-9-]+)(?:=[^\s]+)?\s+)*(?!--(?:abort|continue|quit)\b)(?!(?:(?:origin|upstream)/)?(?:master|main)(?:\s|[;&|]|$))(?!-)(?:[^\s;&|]+)|\b(?:gh\s+pr|glab\s+mr)\s+merge\b"#,
            action: .confirm,
            reason: "禁止开发分支（feature/dev 等非 master 分支）直接合入 master / origin/master，需人工审批放行"
        ),
        RuleScenarioPreset(
            id: "confirm-release",
            title: "发版 / 部署确认",
            icon: "shippingbox",
            pattern: #"\b(?:npm\s+publish|pnpm\s+publish|yarn\s+publish|mcak\s+release|vercel\b[^\n;&|]*--prod\b|kubectl\b[^\n;&|]*\b(?:apply|delete)\b|terraform\b[^\n;&|]*\b(?:apply|destroy)\b)"#,
            action: .confirm,
            reason: "触发发版或部署操作前需人工确认"
        ),
        RuleScenarioPreset(
            id: "confirm-force-delete",
            title: "禁止强制删除（rm -rf）",
            icon: "trash.slash",
            pattern: #"\brm\s+-[^\n;&|]*r[^\n;&|]*f"#,
            action: .confirm,
            reason: "强制删除文件不可恢复，需人工确认"
        ),
    ]
}

struct RulesAndAuditView: View {
    enum AuditRecordRowAction: Equatable {
        case viewRules
        case convertToRule(PolicyRulePrefillDraft)
    }

    enum AuditRecordRowActionKind: Equatable {
        case viewRules
        case convertToRule
    }

    static let auditRecordsPageSize = 15

    static func auditPageSlice(
        records: [ApprovalAuditRecord],
        pageIndex: Int,
        pageSize: Int = auditRecordsPageSize
    ) -> (items: [ApprovalAuditRecord], clampedPage: Int, totalPages: Int, rangeStart: Int, rangeEnd: Int) {
        let safePageSize = max(1, pageSize)
        guard !records.isEmpty else {
            return (items: [], clampedPage: 0, totalPages: 0, rangeStart: 0, rangeEnd: 0)
        }
        let totalPages = (records.count + safePageSize - 1) / safePageSize
        let clampedPage = min(max(0, pageIndex), totalPages - 1)
        let start = clampedPage * safePageSize
        let end = min(records.count, start + safePageSize)
        return (
            items: Array(records[start..<end]),
            clampedPage: clampedPage,
            totalPages: totalPages,
            rangeStart: start + 1,
            rangeEnd: end
        )
    }

    static func autoGuardAnchorId(for record: ApprovalAuditRecord) -> String? {
        let source = (record.policyRuleSource ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let label = (record.policyRuleLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let ruleId = (record.ruleId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        switch source {
        case "dangerous_command":
            return SettingsNavigationModel.autoGuardDangerousCommandAnchorId
        case "git_push_release":
            return SettingsNavigationModel.autoGuardGitPushReleaseAnchorId
        case "headless_git":
            return SettingsNavigationModel.autoGuardHeadlessGitAnchorId
        case "security_guard":
            return SettingsNavigationModel.autoGuardSecretAnchorId
        case "immune_guard":
            return SettingsNavigationModel.autoGuardImmuneAnchorId
        default:
            break
        }

        if label == "内置高危命令门禁" {
            return SettingsNavigationModel.autoGuardDangerousCommandAnchorId
        }
        if label == "内置推送与发版门禁" {
            return SettingsNavigationModel.autoGuardGitPushReleaseAnchorId
        }
        if label == "无窗防乱推护栏" || ruleId.hasPrefix("headless_git_write:") {
            return SettingsNavigationModel.autoGuardHeadlessGitAnchorId
        }
        if label.contains("凭据") && label.hasSuffix("护栏") {
            return SettingsNavigationModel.autoGuardSecretAnchorId
        }
        if label.hasPrefix("shadow_") || ruleId.hasPrefix("shadow_") {
            return SettingsNavigationModel.autoGuardImmuneAnchorId
        }
        return nil
    }

    fileprivate static func matchedPersistedCommandRule(
        for record: ApprovalAuditRecord,
        rulesById: [String: [PersistedCommandGuardSummary]]
    ) -> PersistedCommandGuardSummary? {
        guard !rulesById.isEmpty else { return nil }
        let rawCandidates = [record.ruleId, record.policyRuleLabel]
        var matching: [PersistedCommandGuardSummary] = []
        var seenKey: Set<String> = []
        for raw in rawCandidates {
            guard let candidate = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !candidate.isEmpty,
                  let bucket = rulesById[candidate] else {
                continue
            }
            for rule in bucket {
                let key = "\(rule.filePath)::\(rule.id)"
                if seenKey.insert(key).inserted {
                    matching.append(rule)
                }
            }
        }
        guard !matching.isEmpty else { return nil }
        let normRecordCwd = normalizedProjectPath(record.cwd)
        if !normRecordCwd.isEmpty,
           let sameProject = matching.first(where: { rule in
               guard let ruleCwd = rule.cwd else { return false }
               return normalizedProjectPath(ruleCwd) == normRecordCwd
           }) {
            return sameProject
        }
        return matching.first
    }

    private func matchedPersistedCommandRule(for record: ApprovalAuditRecord) -> PersistedCommandGuardSummary? {
        let rulesById = Dictionary(grouping: persistedRules, by: \.id)
        return Self.matchedPersistedCommandRule(for: record, rulesById: rulesById)
    }

    private func navigateToRule(for record: ApprovalAuditRecord) {
        if let matchedRule = matchedPersistedCommandRule(for: record) {
            selectSubtab(.customRules)
            selectedPreGateCategory = .commandGuards
            if matchedRule.scope == .repo {
                isRepoRulesExpanded = true
            }
            let anchorId = "policy-rule-\(matchedRule.id)"
            triggerAnchorHighlight(anchorId)
            navigation?.requestScroll(to: anchorId)
            return
        }
        if let autoAnchor = Self.autoGuardAnchorId(for: record) {
            selectSubtab(.autoGuards)
            triggerAnchorHighlight(autoAnchor)
            navigation?.requestScroll(to: autoAnchor)
            return
        }
        selectSubtab(.customRules)
    }

    static func auditRecordRowActionKind(for record: ApprovalAuditRecord) -> AuditRecordRowActionKind? {
        if (record.ruleId ?? "").hasPrefix("efficiency_") {
            return nil
        }
        if ApprovalAuditFilter.source(for: record) == .vigilPolicy || record.outcome == .policyBlock {
            return .viewRules
        }
        let hasCommand = !(record.command ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasMatchedPattern = !(record.matchedPattern ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasHeadline = !record.headline.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let trimmedTool = record.toolName.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasNonGenericTool = !trimmedTool.isEmpty && !PolicyRulePrefillBuilder.isGenericShellTool(trimmedTool)
        if hasCommand || hasMatchedPattern || hasHeadline || hasNonGenericTool {
            return .convertToRule
        }
        return nil
    }

    static func auditRecordRowAction(for record: ApprovalAuditRecord) -> AuditRecordRowAction? {
        if (record.ruleId ?? "").hasPrefix("efficiency_") {
            return nil
        }
        if ApprovalAuditFilter.source(for: record) == .vigilPolicy || record.outcome == .policyBlock {
            return .viewRules
        }
        if let prefillDraft = PolicyRulePrefillBuilder.fromAuditRecord(record) {
            return .convertToRule(prefillDraft)
        }
        return nil
    }

    let store: PulseStore
    let navigation: SettingsNavigationModel?
    let accessibilityMonitor: AccessibilityTrustMonitor?

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var localSubtab: ApprovalRulesSubtab
    private let usesExplicitInitialSubtab: Bool
    private let initialPrefillDraft: PolicyRulePrefillDraft?
    @State private var hasAppliedInitialPrefill = false
    @State private var pendingInspectArtifactForLoad: ManagedArtifactItem?
    @State private var pendingInspectRuleIdForLoad: String?
    @State private var isAddingRule = false
    @State private var isNewRulePopoverPresented = false
    @State private var hoveredNewRuleOptionIndex: Int? = nil
    @State private var selectedPreGateCategory: PolicyPreGateCategory = .commandGuards
    @State private var selectedRuleFilter: CustomRuleFilterOption = .all
    @State private var rulesContentWidth: CGFloat = VigilSettingsTheme.contentMaxWidth
    @State private var cachedKnownProjects: [KnownProjectOption] = []
    @State private var cachedDefaultProjectCwd: String? = nil
    @State private var pendingCodeRuleDraftForSection: CodeRulePrefillDraft? = nil
    @State private var pendingInspectCodeRuleIdForSection: String? = nil
    @State private var pendingDeliveryContractDraftForSection: DeliveryContractPrefillDraft? = nil
    @State private var pendingInspectDeliveryContractIdForSection: String? = nil
    @State private var selectedPresetId: String?
    @State private var addScope: RuleAddScopeOption = .global
    @State private var addProjectCwd: String?
    @State private var addExcludeProjects: [String] = []
    @State private var addAction: RuleActionOption = .confirm
    @State private var newPattern = ""
    @State private var newReason = ""
    @State private var addPatternMode: RulePatternEditorMode = .visualChips
    @State private var addChipState = CommandGuardPatternHelper.ParsedChipState(options: [], selectedIds: [])
    @State private var addChipInput = ""
    @State private var addTestCommand = ""
    @State private var isAddSandboxExpanded = false
    @State private var addAdvancedModeNotice = false

    @State private var editingRuleKey: String?
    @State private var confirmingDeleteRuleKey: String?
    @State private var editingRule: PersistedCommandGuardSummary?
    @State private var editScope: RuleAddScopeOption = .global
    @State private var editProjectCwd: String?
    @State private var editExcludeProjects: [String] = []
    @State private var editAction: RuleActionOption = .confirm
    @State private var editPattern = ""
    @State private var editReason = ""
    @State private var editPatternMode: RulePatternEditorMode = .visualChips
    @State private var editChipState = CommandGuardPatternHelper.ParsedChipState(options: [], selectedIds: [])
    @State private var editChipInput = ""
    @State private var editTestCommand = ""
    @State private var isEditSandboxExpanded = false
    @State private var editAdvancedModeNotice = false

    @State private var isRepoRulesExpanded = false
    @State private var customProjects: [KnownProjectOption] = []
    @State private var highlightedAnchorId: String?
    @State private var highlightClearTask: Task<Void, Never>?

    static func auditDiffBadge(for record: ApprovalAuditRecord) -> (title: String, tint: Color)? {
        if record.hasPrePushWarning == true && record.diffFileCount == 0 {
            return ("无 Diff · 内联脚本", PulsePalette.amber)
        }
        if record.hasPrePushWarning == true {
            return ("含内联改写", PulsePalette.amber)
        }
        if let count = record.diffFileCount {
            if count == 0 {
                return ("无 Diff", PulsePalette.secondaryText)
            }
            if count > 0 {
                return ("Diff \(count) 文件", PulsePalette.sky)
            }
        }
        return nil
    }

    init(
        store: PulseStore,
        navigation: SettingsNavigationModel? = nil,
        accessibilityMonitor: AccessibilityTrustMonitor? = nil,
        initialSubtab: ApprovalRulesSubtab? = nil,
        initialPrefillDraft: PolicyRulePrefillDraft? = nil
    ) {
        self.store = store
        self.navigation = navigation
        self.accessibilityMonitor = accessibilityMonitor
        self.usesExplicitInitialSubtab = initialSubtab != nil
        self.initialPrefillDraft = initialPrefillDraft
        self._localSubtab = State(initialValue: initialSubtab ?? navigation?.rulesSubtab ?? .autoGuards)
    }

    private var activeSubtab: ApprovalRulesSubtab {
        if usesExplicitInitialSubtab {
            return localSubtab
        }
        return navigation?.rulesSubtab ?? localSubtab
    }

    private var availableScopeOptions: [RuleAddScopeOption] {
        [.global, .privateProject]
    }

    private func refreshKnownProjectsSnapshot() {
        let activeWorkspace: WorkspaceSummary? = {
            if let selectedId = store.selectedWorkspaceId,
               let matched = store.workspaces.first(where: { $0.id == selectedId && !$0.cwd.isEmpty }) {
                return matched
            }
            return store.workspaces.first(where: { !$0.cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
        }()

        var seenCwds: Set<String> = []
        var result: [KnownProjectOption] = []

        func appendIfValid(cwd rawCwd: String?, name rawName: String?) {
            guard let rawCwd else { return }
            let normalized = Self.normalizedProjectPath(rawCwd)
            guard !normalized.isEmpty, seenCwds.insert(normalized).inserted else { return }
            let trimmedName = rawName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let fallbackName = URL(fileURLWithPath: normalized).lastPathComponent
            let resolvedName = trimmedName.isEmpty ? (fallbackName.isEmpty ? normalized : fallbackName) : trimmedName
            result.append(KnownProjectOption(cwd: normalized, name: resolvedName))
        }

        if let active = activeWorkspace {
            appendIfValid(cwd: active.cwd, name: active.projectName)
        }
        for workspace in store.workspaces {
            appendIfValid(cwd: workspace.cwd, name: workspace.projectName)
        }
        for session in store.sessions {
            appendIfValid(cwd: session.cwd, name: session.projectName)
        }
        for rule in persistedRules {
            appendIfValid(cwd: rule.cwd, name: rule.projectName)
        }
        for rule in store.approvalAudit.persistedCodeRules {
            appendIfValid(cwd: rule.cwd, name: rule.projectName)
        }
        for contract in store.approvalAudit.persistedDeliveryContracts {
            appendIfValid(cwd: contract.cwd, name: contract.projectName)
        }
        for custom in customProjects {
            appendIfValid(cwd: custom.cwd, name: custom.name)
        }

        let nextDefaultCwd: String? = {
            if let activeCwd = activeWorkspace?.cwd {
                let normalized = Self.normalizedProjectPath(activeCwd)
                if !normalized.isEmpty { return normalized }
            }
            return result.first?.cwd
        }()

        if cachedKnownProjects != result {
            cachedKnownProjects = result
        }
        if cachedDefaultProjectCwd != nextDefaultCwd {
            cachedDefaultProjectCwd = nextDefaultCwd
        }
    }

    private var persistedRules: [PersistedCommandGuardSummary] {
        store.approvalAudit.persistedRules
    }

    private var userRules: [PersistedCommandGuardSummary] {
        persistedRules.filter { $0.scope != .repo }
    }

    private var repoRules: [PersistedCommandGuardSummary] {
        persistedRules.filter { $0.scope == .repo }
    }

    private var isCommandInspectorPresented: Bool {
        isAddingRule || editingRuleKey != nil
    }

    private func closeCommandInspector() {
        isAddingRule = false
        resetAddRuleForm()
        resetEditRuleForm()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsPageHeader(
                title: "防误操作与规则",
                subtitle: "配置自动护栏与自定义规则，拦截高危命令、越权修改与重复空转。"
            )

            subtabPickerBar
                .padding(.top, 14)

            switch activeSubtab {
            case .autoGuards:
                autoGuardsContent
            case .customRules:
                customRulesContent
            case .auditLedger:
                auditLedgerContent
            }
        }
        .onAppear {
            refreshKnownProjectsSnapshot()
            store.refreshApprovalAudit()
            if store.isConnected && (store.costAudit == nil || store.costAudit?.status == .idle) {
                store.refreshCostAudit(days: 7, sync: false)
            }
            if store.immuneAuditSummary == nil {
                store.fetchImmuneAuditSummary(sinceDays: 30)
            }
            if !hasAppliedInitialPrefill, let initialPrefillDraft {
                hasAppliedInitialPrefill = true
                selectSubtab(.customRules)
                openAddRuleForm(with: initialPrefillDraft)
            }
            consumeNavigationPolicyHandoff()
            if let targetId = navigation?.scrollTargetId, Self.isHighlightableRulesAnchor(targetId) {
                triggerAnchorHighlight(targetId)
            }
        }
        .onDisappear {
            highlightClearTask?.cancel()
            highlightClearTask = nil
            highlightedAnchorId = nil
            isAddingRule = false
            isNewRulePopoverPresented = false
            hoveredNewRuleOptionIndex = nil
            isRepoRulesExpanded = false
            pendingInspectArtifactForLoad = nil
            pendingInspectRuleIdForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingDeliveryContractDraftForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            confirmingDeleteRuleKey = nil
            resetEditRuleForm()
        }
        .onChange(of: navigation?.policyRuleHandoffNonce ?? 0) { _, _ in
            consumeNavigationPolicyHandoff()
        }
        .onChange(of: navigation?.scrollTargetNonce ?? 0) { _, _ in
            if let targetId = navigation?.scrollTargetId, Self.isHighlightableRulesAnchor(targetId) {
                triggerAnchorHighlight(targetId)
            }
        }
        .onChange(of: persistedRules) { _, _ in
            refreshKnownProjectsSnapshot()
            if let pending = pendingInspectArtifactForLoad {
                handleInspectPolicyArtifact(pending)
            } else if let pendingRuleId = pendingInspectRuleIdForLoad {
                handleInspectPolicyRuleId(pendingRuleId)
            }
        }
        .onChange(of: store.approvalAudit.persistedCodeRules) { _, nextRules in
            refreshKnownProjectsSnapshot()
            if let pendingId = pendingInspectCodeRuleIdForSection,
               nextRules.contains(where: { $0.id == pendingId }) {
                navigation?.requestScroll(to: "policy-code-rule-\(pendingId)")
            }
        }
        .onChange(of: store.approvalAudit.persistedDeliveryContracts) { _, nextContracts in
            refreshKnownProjectsSnapshot()
            if let pendingId = pendingInspectDeliveryContractIdForSection,
               nextContracts.contains(where: { $0.id == pendingId }) {
                navigation?.requestScroll(to: "policy-delivery-contract-\(pendingId)")
            }
        }
        .onChange(of: customProjects) { _, _ in
            refreshKnownProjectsSnapshot()
        }
        .onChange(of: isAddingRule) { _, isShowing in
            if isShowing {
                confirmingDeleteRuleKey = nil
                resetEditRuleForm()
            } else {
                resetAddRuleForm()
            }
        }
        .onChange(of: activeSubtab) { _, next in
            if next != .customRules {
                isNewRulePopoverPresented = false
                confirmingDeleteRuleKey = nil
                if isAddingRule {
                    isAddingRule = false
                }
                if editingRuleKey != nil {
                    resetEditRuleForm()
                }
            }
        }
        .onChange(of: selectedPreGateCategory) { _, nextCategory in
            switch nextCategory {
            case .commandGuards:
                if selectedRuleFilter != .all {
                    selectedRuleFilter = .commandGuards
                }
            case .codeRules:
                selectedRuleFilter = .codeRules
            case .deliveryContracts:
                selectedRuleFilter = .deliveryContracts
            }
        }
        .sheet(isPresented: commandInspectorSheetBinding) {
            commandRuleInspectorPanel
                .frame(width: 400)
                .padding(12)
                .background(VigilSettingsTheme.contentBackground)
        }
    }

    private var commandInspectorSheetBinding: Binding<Bool> {
        Binding(
            get: { activeSubtab == .customRules && rulesContentWidth < 680 && isCommandInspectorPresented },
            set: { next in
                if !next {
                    closeCommandInspector()
                }
            }
        )
    }

    // MARK: - Subtab Picker

    private var subtabPickerBar: some View {
        HStack(alignment: .center, spacing: 10) {
            if activeSubtab == .auditLedger {
                VigilSegmentedPicker(
                    options: ApprovalRulesSubtab.allCases,
                    selection: activeSubtab,
                    titleForOption: \.title,
                    expands: false
                ) { next in
                    selectSubtab(next)
                }
            } else {
                VigilSegmentedPicker(
                    options: ApprovalRulesSubtab.primaryTabs,
                    selection: activeSubtab,
                    titleForOption: \.title,
                    expands: false
                ) { next in
                    selectSubtab(next)
                }
            }

            Spacer(minLength: 8)

            if activeSubtab == .customRules {
                VigilGhostLinkButton(
                    title: "去审计中心查看拦截记录",
                    icon: nil,
                    trailingIcon: "chevron.right",
                    tint: PulsePalette.sky
                ) {
                    navigation?.openAuditCenter(subtab: .hygieneAudit)
                }
                .help("前往「审计与成效中心」查看拦截记录")
            }

            projectExemptionsTopBarControl
        }
    }

    private func selectSubtab(_ subtab: ApprovalRulesSubtab) {
        localSubtab = subtab
        navigation?.selectRulesSubtab(subtab)
    }

    private var projectExemptionsTopBarControl: some View {
        let count = store.trustedProjects.count
        return VigilRuleExcludeProjectsPicker(
            knownProjects: cachedKnownProjects,
            excludedPaths: store.trustedProjects,
            compact: true,
            emptyLabel: "项目豁免 (0)",
            compactEmptyLabel: "项目豁免 (0)",
            selectedPrefix: "项目豁免",
            compactSelectedPrefix: "项目豁免",
            popoverTitle: "项目豁免（跳过确认弹窗）",
            popoverSubtitle: "以下项目及 worktree 自动跳过「高危命令确认」与「全局确认规则」；直接拦截与仓库规则仍强制生效。",
            clearLabel: "清空全部",
            helpEmptyText: "点击选择跳过高危确认与全局确认弹窗的项目（及其 worktree）",
            helpSelectedPrefix: "已免确认（跳过确认弹窗）",
            accentTint: PulsePalette.emerald,
            emptyIconName: "checkmark.shield",
            selectedIconName: "checkmark.shield.fill",
            triggerLabelOverride: "项目豁免 (\(count))",
            popoverPrecedenceNote: "优先级：免确认项目 → 单项豁免 → 单条规则排除",
            onChange: { nextPaths in
                store.setTrustedProjects(nextPaths)
                let normalized = PulseStore.normalizeGuardProjectPaths(nextPaths)
                store.showToast(
                    normalized.isEmpty
                        ? "已清空免确认项目"
                        : "已更新免确认项目（\(normalized.count) 个）"
                )
            },
            onPickCustomFolder: {
                pickProjectDirectory(initialPath: cachedDefaultProjectCwd) { picked in
                    let nextPaths = VigilRuleExcludeProjectsPicker.adding(
                        picked.cwd,
                        to: store.trustedProjects
                    )
                    store.setTrustedProjects(nextPaths)
                    store.showToast("已将「\(picked.name)」加入免确认项目")
                }
            }
        )
    }

    // MARK: - Subtab 1: 自动护栏（3 大风险域 × 3 项 = 9 开关）

    enum AutoGuardEvidenceTone: Equatable {
        case activeHit
        case guarding
        case paused
    }

    struct AutoGuardEvidence: Equatable {
        let text: String
        let tone: AutoGuardEvidenceTone
    }

    struct AutoGuardSavingsPresentation: Equatable {
        let savedTimeValue: String
        let savedTimeSubtitle: String
        let interceptValue: String
        let interceptSubtitle: String
        let savedResourceValue: String
        let savedResourceSubtitle: String
        let hasPositiveSavings: Bool
    }

    static func resolveAutoGuardSavingsPresentation(
        scorecard: EfficiencyGuardScorecard,
        autoRetryAudit: AutoRetryAuditSnapshot,
        auditDays: Int,
        activeGuardCount: Int
    ) -> AutoGuardSavingsPresentation {
        let safeDays = max(1, auditDays)
        let safeActiveGuards = max(0, activeGuardCount)
        let hangHits = max(0, scorecard.interactiveHangIntercepts)
        let runawayHits = max(0, scorecard.runawayCommandIntercepts)
        let errorLoopHits = max(0, scorecard.errorLoopBrakeIntercepts)
        let secretHits = max(0, scorecard.secretGuardIntercepts)
        let clobberHits = max(0, scorecard.worktreeClobberIntercepts)
        let repeatReadHits = max(0, scorecard.repeatLargeReadIntercepts)
        let coldHandoffs = max(0, scorecard.coldCacheHandoffCount)
        let savedTokens = max(0, scorecard.estimatedSavedTokens)
        let savedBytes = max(0, scorecard.savedReadBytes)
        let autoRetryTriggered = max(0, autoRetryAudit.totalTriggeredCount)
        let recoveredRounds = max(0, autoRetryAudit.recoveredRoundCount)

        let stopLossIntercepts = runawayHits
            + hangHits
            + errorLoopHits
            + secretHits
            + clobberHits
            + repeatReadHits
        let totalIntercepts = stopLossIntercepts + autoRetryTriggered
        let effectiveSavedMinutes = max(0, scorecard.estimatedSavedMinutes) + Double(recoveredRounds) * 1.0

        let savedTimeValue: String
        if effectiveSavedMinutes >= 60 {
            let hours = effectiveSavedMinutes / 60.0
            let formatted = String(format: "%.1f", hours)
            let clean = formatted.hasSuffix(".0") ? String(formatted.dropLast(2)) : formatted
            savedTimeValue = "约 \(clean) 小时"
        } else if effectiveSavedMinutes >= 1 {
            savedTimeValue = "约 \(Int(effectiveSavedMinutes.rounded())) 分钟"
        } else if effectiveSavedMinutes > 0 {
            savedTimeValue = "约 \(max(1, Int((effectiveSavedMinutes * 60).rounded()))) 秒"
        } else {
            savedTimeValue = "守护就绪"
        }

        let savedTimeSubtitle: String
        if effectiveSavedMinutes > 0 {
            if recoveredRounds > 0 {
                savedTimeSubtitle = "近 \(safeDays) 天免去卡顿与返工 · 含 \(recoveredRounds) 轮断网自恢复"
            } else {
                savedTimeSubtitle = "近 \(safeDays) 天免去卡顿、重试与返工等待"
            }
        } else {
            savedTimeSubtitle = "已开启 \(safeActiveGuards) 项自动保护 · 近 \(safeDays) 天零异常"
        }

        var interceptParts: [String] = []
        if hangHits > 0 { interceptParts.append("挂死 \(hangHits)") }
        if runawayHits > 0 { interceptParts.append("慢搜 \(runawayHits)") }
        if errorLoopHits > 0 { interceptParts.append("死循环 \(errorLoopHits)") }
        if secretHits > 0 { interceptParts.append("凭据 \(secretHits)") }
        if clobberHits > 0 { interceptParts.append("并发 \(clobberHits)") }
        if repeatReadHits > 0 { interceptParts.append("重读 \(repeatReadHits)") }
        if autoRetryTriggered > 0 { interceptParts.append("自动重试 \(autoRetryTriggered)") }

        let interceptValue = "\(totalIntercepts) 次"
        let interceptSubtitle = interceptParts.isEmpty
            ? "持续守护，命中后自动止损"
            : interceptParts.joined(separator: " · ")

        let savedResourceValue: String
        if savedTokens > 0 {
            savedResourceValue = VigilSettingsFormat.tokens(savedTokens, approximate: true)
        } else if savedBytes > 0 {
            savedResourceValue = "少读 \(formatSavedBytes(savedBytes))"
        } else if coldHandoffs > 0 {
            savedResourceValue = "换窗 \(coldHandoffs) 次"
        } else {
            savedResourceValue = "状态良好"
        }

        let savedResourceSubtitle: String
        if coldHandoffs > 0 {
            savedResourceSubtitle = "减少无效上下文 · 含 \(coldHandoffs) 次冷对话换窗"
        } else {
            savedResourceSubtitle = "减少无效上下文与重复读取"
        }

        let hasPositiveSavings = effectiveSavedMinutes > 0
            || stopLossIntercepts > 0
            || autoRetryTriggered > 0
            || savedTokens > 0

        return AutoGuardSavingsPresentation(
            savedTimeValue: savedTimeValue,
            savedTimeSubtitle: savedTimeSubtitle,
            interceptValue: interceptValue,
            interceptSubtitle: interceptSubtitle,
            savedResourceValue: savedResourceValue,
            savedResourceSubtitle: savedResourceSubtitle,
            hasPositiveSavings: hasPositiveSavings
        )
    }

    private static func formatSavedBytes(_ bytes: Int) -> String {
        let clamped = max(0, bytes)
        if clamped >= 1_048_576 {
            let mb = Double(clamped) / 1_048_576.0
            let formatted = String(format: "%.1f", mb)
            let clean = formatted.hasSuffix(".0") ? String(formatted.dropLast(2)) : formatted
            return "\(clean) MB"
        }
        if clamped >= 1024 {
            return "\(max(1, Int((Double(clamped) / 1024.0).rounded()))) KB"
        }
        return "\(clamped) B"
    }

    private var activeAutoGuardCount: Int {
        let toggleCount = [
            store.preventInteractiveHangEnabled,
            store.preventRunawayCommandEnabled,
            store.secretGuardEnabled,
            store.dangerousCommandGuardEnabled,
            store.gitPushAndReleaseGuardEnabled,
            store.headlessGitGuardEnabled,
            store.runtimeGuardrailHintsEnabled,
        ].filter { $0 }.count
        let immuneActiveCount = ImmuneGraduationPresentation.ruleMetas.filter {
            store.immuneRuleModes[$0.ruleId] == .softBlock
        }.count
        return toggleCount + immuneActiveCount
    }

    static func resolveAutoGuardEvidence(
        isEnabled: Bool,
        interceptCount: Int,
        auditDays: Int,
        zeroHitText: String
    ) -> AutoGuardEvidence {
        guard isEnabled else {
            return AutoGuardEvidence(text: "已暂停", tone: .paused)
        }
        if interceptCount > 0 {
            return AutoGuardEvidence(
                text: "近 \(max(1, auditDays)) 天已拦截 \(interceptCount) 次",
                tone: .activeHit
            )
        }
        return AutoGuardEvidence(text: zeroHitText, tone: .guarding)
    }

    private var totalAutoGuardCount: Int {
        7 + ImmuneGraduationPresentation.ruleMetas.count
    }

    @ViewBuilder
    private var autoGuardsContent: some View {
        let auditDays = max(1, store.costAudit?.days ?? 7)
        let scorecard = store.costAudit?.guardrailScorecard ?? EfficiencyGuardScorecard()
        let totalIntercepts = max(0, scorecard.interactiveHangIntercepts)
            + max(0, scorecard.runawayCommandIntercepts)
            + max(0, scorecard.errorLoopBrakeIntercepts)
            + max(0, scorecard.secretGuardIntercepts)
            + max(0, scorecard.worktreeClobberIntercepts)
            + max(0, scorecard.repeatLargeReadIntercepts)
            + max(0, store.autoRetryAudit.totalTriggeredCount)

        let hangEvidence = Self.resolveAutoGuardEvidence(
            isEnabled: store.preventInteractiveHangEnabled,
            interceptCount: scorecard.interactiveHangIntercepts,
            auditDays: auditDays,
            zeroHitText: "守护中 · 近 \(auditDays) 天无挂死"
        )
        let runawayEvidence = Self.resolveAutoGuardEvidence(
            isEnabled: store.preventRunawayCommandEnabled,
            interceptCount: scorecard.runawayCommandIntercepts,
            auditDays: auditDays,
            zeroHitText: "守护中 · 近 \(auditDays) 天无慢搜"
        )
        let clobberEvidence = Self.resolveAutoGuardEvidence(
            isEnabled: store.runtimeGuardrailHintsEnabled,
            interceptCount: scorecard.worktreeClobberIntercepts,
            auditDays: auditDays,
            zeroHitText: "守护中 · 跨会话协同"
        )
        let secretEvidence = Self.resolveAutoGuardEvidence(
            isEnabled: store.secretGuardEnabled,
            interceptCount: scorecard.secretGuardIntercepts,
            auditDays: auditDays,
            zeroHitText: "守护中 · 近 \(auditDays) 天零泄密"
        )

        VStack(alignment: .leading, spacing: 0) {
            autoGuardStatusStrip(
                activeCount: activeAutoGuardCount,
                totalCount: totalAutoGuardCount,
                auditDays: auditDays,
                totalIntercepts: totalIntercepts
            )
            .padding(.top, 12)

            VigilSettingsSection("安全与权限边界", isFirst: false) {
                autoGuardToggleRow(
                    title: "高危系统与破坏性 Git 确认",
                    description: "确认 push -f、reset --hard、git restore、rm -rf（整目录/根目录）与 pkill -9，脱沙箱静默先快照",
                    tooltip: "涵盖 git push -f、git reset --hard、git checkout -- <path>、git restore（放行 --staged）、git clean -f、rm -rf 根目录/整目录/源码目录/工作区外（自动放行临时目录、mktemp、构建缓存与单文件）、pkill -9、killall、sudo 等高危命令；脱离沙箱执行时自动先拍零污染安全快照。",
                    evidence: nil,
                    extraCaption: store.trustedProjects.isEmpty
                        ? nil
                        : "顶部「项目豁免」中的 \(store.trustedProjects.count) 个项目也会自动跳过此确认",
                    isOn: Binding(
                        get: { store.dangerousCommandGuardEnabled },
                        set: { store.setDangerousCommandGuardEnabled($0) }
                    ),
                    trailingAccessory: {
                        VigilRuleExcludeProjectsPicker(
                            knownProjects: cachedKnownProjects,
                            excludedPaths: store.dangerousCommandExcludeProjects,
                            compact: true,
                            emptyLabel: "无豁免项目",
                            compactEmptyLabel: "豁免项目",
                            selectedPrefix: "豁免",
                            compactSelectedPrefix: "已豁免",
                            popoverTitle: "豁免高危确认的项目",
                            popoverSubtitle: "勾选的项目及其 worktree 不触发「高危系统与破坏性 Git 确认」；直接拦截与仓库规则仍生效",
                            clearLabel: "取消全部豁免",
                            helpEmptyText: "点击为「高危系统与破坏性 Git 确认」单独豁免项目（及其 worktree）",
                            helpSelectedPrefix: "已豁免高危确认",
                            emptyIconName: "minus.circle",
                            selectedIconName: "minus.circle.fill",
                            onChange: { nextPaths in
                                store.setDangerousCommandExcludeProjects(nextPaths)
                                let normalized = PulseStore.normalizeGuardProjectPaths(nextPaths)
                                store.showToast(
                                    normalized.isEmpty
                                        ? "已取消高危确认项目豁免"
                                        : "已更新高危确认豁免项目（\(normalized.count) 个）"
                                )
                            },
                            onPickCustomFolder: {
                                pickProjectDirectory(initialPath: cachedDefaultProjectCwd) { picked in
                                    let nextPaths = VigilRuleExcludeProjectsPicker.adding(
                                        picked.cwd,
                                        to: store.dangerousCommandExcludeProjects
                                    )
                                    store.setDangerousCommandExcludeProjects(nextPaths)
                                    store.showToast("已将「\(picked.name)」豁免出高危确认")
                                }
                            }
                        )
                    }
                )
                .id(SettingsNavigationModel.autoGuardDangerousCommandAnchorId)
                .overlay(anchorHighlightOverlay(for: SettingsNavigationModel.autoGuardDangerousCommandAnchorId, tint: PulsePalette.amber))

                VigilSettingsDivider()

                autoGuardToggleRow(
                    title: "远端推送、合入主干与发版确认",
                    description: "确认 git push、非主干合入 master / PR 合并，以及 publish / release / 部署命令",
                    tooltip: "涵盖 git push、非主干推送或合入 master/main、gh pr merge / glab mr merge、npm/pnpm/yarn publish、mcak release、vercel --prod、kubectl apply/delete、terraform apply/destroy；顶部「项目豁免」也会自动跳过。",
                    evidence: nil,
                    extraCaption: store.trustedProjects.isEmpty
                        ? nil
                        : "顶部「项目豁免」中的 \(store.trustedProjects.count) 个项目也会自动跳过此确认",
                    isOn: Binding(
                        get: { store.gitPushAndReleaseGuardEnabled },
                        set: { store.setGitPushAndReleaseGuardEnabled($0) }
                    ),
                    trailingAccessory: {
                        VigilRuleExcludeProjectsPicker(
                            knownProjects: cachedKnownProjects,
                            excludedPaths: store.gitPushAndReleaseExcludeProjects,
                            compact: true,
                            emptyLabel: "无豁免项目",
                            compactEmptyLabel: "豁免项目",
                            selectedPrefix: "豁免",
                            compactSelectedPrefix: "已豁免",
                            popoverTitle: "豁免推送与发版确认的项目",
                            popoverSubtitle: "勾选的项目及其 worktree 不触发「远端推送、合入主干与发版确认」；直接拦截与仓库规则仍生效",
                            clearLabel: "取消全部豁免",
                            helpEmptyText: "点击为「远端推送、合入主干与发版确认」单独豁免项目（及其 worktree）",
                            helpSelectedPrefix: "已豁免推送与发版确认",
                            emptyIconName: "minus.circle",
                            selectedIconName: "minus.circle.fill",
                            onChange: { nextPaths in
                                store.setGitPushAndReleaseExcludeProjects(nextPaths)
                                let normalized = PulseStore.normalizeGuardProjectPaths(nextPaths)
                                store.showToast(
                                    normalized.isEmpty
                                        ? "已取消推送与发版确认项目豁免"
                                        : "已更新推送与发版确认豁免项目（\(normalized.count) 个）"
                                )
                            },
                            onPickCustomFolder: {
                                pickProjectDirectory(initialPath: cachedDefaultProjectCwd) { picked in
                                    let nextPaths = VigilRuleExcludeProjectsPicker.adding(
                                        picked.cwd,
                                        to: store.gitPushAndReleaseExcludeProjects
                                    )
                                    store.setGitPushAndReleaseExcludeProjects(nextPaths)
                                    store.showToast("已将「\(picked.name)」豁免出推送与发版确认")
                                }
                            }
                        )
                    }
                )
                .id(SettingsNavigationModel.autoGuardGitPushReleaseAnchorId)
                .overlay(anchorHighlightOverlay(for: SettingsNavigationModel.autoGuardGitPushReleaseAnchorId, tint: PulsePalette.amber))

                VigilSettingsDivider()

                autoGuardToggleRow(
                    title: "硬编码密钥与凭据外发拦截",
                    description: "真密钥写源码直接硬拦，读取 ~/.ssh / Keychain 或外发凭据前确认",
                    tooltip: "检测到真实 API Key、私钥或 Token 写入源码时直接硬拦截；在读取 ~/.ssh、Keychain 或向外部地址发送凭据/环境变量前弹窗确认。",
                    evidence: secretEvidence,
                    isOn: Binding(
                        get: { store.secretGuardEnabled },
                        set: { store.setSecretGuardEnabled($0) }
                    )
                )
                .id(SettingsNavigationModel.autoGuardSecretAnchorId)
                .overlay(anchorHighlightOverlay(for: SettingsNavigationModel.autoGuardSecretAnchorId, tint: PulsePalette.amber))

                VigilSettingsDivider()

                autoGuardToggleRow(
                    title: "后台任务禁止自动 commit / push",
                    titleTag: VigilSoftTag(title: "仅后台任务", tint: PulsePalette.sky, fillOpacity: 0.14),
                    description: "无头后台任务提交或推送前须在灵动岛确认，不影响本地交互终端",
                    tooltip: "仅对后台无头运行的 AI 任务生效：自动提交或推送前须在灵动岛确认，拒绝原因会回传给 Agent，不影响本地桌面端与终端会话。",
                    evidence: nil,
                    isOn: Binding(
                        get: { store.headlessGitGuardEnabled },
                        set: { store.setHeadlessGitGuardEnabled($0) }
                    )
                )
                .id(SettingsNavigationModel.autoGuardHeadlessGitAnchorId)
                .overlay(anchorHighlightOverlay(for: SettingsNavigationModel.autoGuardHeadlessGitAnchorId, tint: PulsePalette.amber))

                VigilSettingsDivider()

                ImmuneSingleRuleRow(store: store, ruleId: .shadowEvidenceTamper)
            }

            VigilSettingsSection("并发与防空转保护") {
                autoGuardToggleRow(
                    title: "多任务并发踩踏保护",
                    description: "同文件并发修改提醒，有活跃同伴或未跟踪密钥时拦停盲扫 git add -A / .",
                    tooltip: "同项目多会话并发修改同一文件时在执行前单行提醒；存在活跃同伴会话或未跟踪密钥文件时，拦停盲扫 git add -A / git add . 防止误提交。",
                    evidence: clobberEvidence,
                    isOn: Binding(
                        get: { store.runtimeGuardrailHintsEnabled },
                        set: { store.setRuntimeGuardrailHintsEnabled($0) }
                    )
                )

                VigilSettingsDivider()

                ImmuneSingleRuleRow(store: store, ruleId: .shadowLoopBreaker)

                VigilSettingsDivider()

                autoGuardToggleRow(
                    title: "全盘慢搜命令拦截",
                    description: "仅拦截根目录/重目录裸扫 grep/find 及整份 cat 超大文件，项目子目录与 --include 搜索自动放行",
                    tooltip: "仅拦截在根目录或 node_modules / .git 等重目录直接裸扫 grep / find、以及整份 cat 大文件的高耗命令；在项目子目录、带 --include 或忽略参数的搜索自动放行。",
                    evidence: runawayEvidence,
                    isOn: Binding(
                        get: { store.preventRunawayCommandEnabled },
                        set: { store.setPreventRunawayCommandEnabled($0) }
                    )
                )

                VigilSettingsDivider()

                autoGuardToggleRow(
                    title: "常驻与交互挂死拦截",
                    description: "拦停裸 vitest / --watch / tail -f 与裸 REPL，自动放行后台服务",
                    tooltip: "拦截未带 run/CI 参数的 vitest、--watch、tail -f 与裸交互 REPL（如未传执行参数的 python / node / irb），自动放行后台服务（IsDaemon）与 timeout 包装命令。",
                    evidence: hangEvidence,
                    isOn: Binding(
                        get: { store.preventInteractiveHangEnabled },
                        set: { store.setPreventInteractiveHangEnabled($0) }
                    )
                )
            }
            .id(SettingsNavigationModel.autoGuardImmuneAnchorId)
            .overlay(anchorHighlightOverlay(for: SettingsNavigationModel.autoGuardImmuneAnchorId, tint: PulsePalette.sky))

            HStack(alignment: .center, spacing: 10) {
                Text("需要项目专属的提交前编译/测试检查或代码禁写规则？请前往「自定义规则」按仓库精准配置。")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(2)

                Spacer(minLength: 8)

                VigilGhostLinkButton(
                    title: "前往自定义规则",
                    icon: nil,
                    trailingIcon: "chevron.right",
                    tint: PulsePalette.sky
                ) {
                    selectSubtab(.customRules)
                }
            }
            .padding(.horizontal, 4)
            .padding(.top, 14)
        }
        .onAppear {
            if store.immuneAuditSummary == nil {
                store.fetchImmuneAuditSummary(sinceDays: 30)
            }
            if store.isConnected && (store.costAudit == nil || store.costAudit?.status == .idle) {
                store.refreshCostAudit(days: 7, sync: false)
            }
        }
    }

    private func autoGuardStatusStrip(
        activeCount: Int,
        totalCount: Int,
        auditDays: Int,
        totalIntercepts: Int
    ) -> some View {
        HStack(alignment: .center, spacing: 10) {
            Circle()
                .fill(activeCount > 0 ? PulsePalette.emerald : VigilSettingsTheme.metaText)
                .frame(width: 7, height: 7)

            Text("守护中 · 已开启 \(activeCount)/\(totalCount) 项护栏 · 近 \(auditDays) 天拦截 \(totalIntercepts) 次")
                .font(VigilSettingsTypography.captionMedium)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .lineLimit(1)
                .truncationMode(.tail)

            Spacer(minLength: 8)

            Button {
                store.fetchImmuneAuditSummary(sinceDays: 30)
                if store.isConnected {
                    store.refreshCostAudit(days: 7, sync: false)
                }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .help("刷新近 30 天拦截与守护统计")

            VigilGhostLinkButton(
                title: "查看拦截记录",
                icon: nil,
                trailingIcon: "chevron.right",
                tint: PulsePalette.sky
            ) {
                navigation?.openAuditCenter(subtab: .hygieneAudit)
            }
            .help("前往「审计与成效中心」查看拦截记录")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
        )
        .overlay(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
        )
    }

    private func autoGuardToggleRow<Accessory: View>(
        title: String,
        titleTag: VigilSoftTag? = nil,
        description: String,
        tooltip: String,
        evidence: AutoGuardEvidence?,
        extraCaption: String? = nil,
        isOn: Binding<Bool>,
        @ViewBuilder trailingAccessory: @escaping () -> Accessory
    ) -> some View {
        let enabled = isOn.wrappedValue
        let evidenceIcon: String = {
            switch evidence?.tone {
            case .activeHit, .guarding: return "checkmark.shield.fill"
            case .paused, .none: return "pause.circle"
            }
        }()
        let evidenceColor: Color = {
            switch evidence?.tone {
            case .activeHit: return PulsePalette.emerald
            case .guarding: return PulsePalette.emerald.opacity(0.82)
            case .paused, .none: return VigilSettingsTheme.metaText
            }
        }()

        return VigilSettingsRow(
            title: title,
            description: description,
            tooltip: tooltip,
            control: {
                HStack(spacing: 10) {
                    trailingAccessory()

                    VigilAnimatedToggle(
                        isOn: enabled,
                        accessibilityTitle: title
                    ) { next in
                        isOn.wrappedValue = next
                    }
                }
            },
            footer: {
                if titleTag != nil || (evidence != nil && !(evidence?.text.isEmpty ?? true)) || (extraCaption != nil && !(extraCaption?.isEmpty ?? true)) {
                    VStack(alignment: .leading, spacing: 4) {
                        if titleTag != nil || (evidence != nil && !(evidence?.text.isEmpty ?? true)) {
                            HStack(alignment: .center, spacing: 8) {
                                if let titleTag {
                                    titleTag
                                }

                                if let evidence, !evidence.text.isEmpty {
                                    HStack(alignment: .center, spacing: 4) {
                                        Image(systemName: evidenceIcon)
                                            .font(VigilSettingsTypography.captionStrong)
                                            .foregroundStyle(evidenceColor)

                                        Text(evidence.text)
                                            .font(VigilSettingsTypography.captionMedium)
                                            .monospacedDigit()
                                            .foregroundStyle(evidenceColor)
                                            .lineLimit(1)
                                            .truncationMode(.tail)
                                            .help(evidence.text)
                                    }
                                }
                            }
                        }

                        if let extraCaption, !extraCaption.isEmpty {
                            Text(extraCaption)
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                                .lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)
                                .help(extraCaption)
                        }
                    }
                }
            }
        )
    }

    private func autoGuardToggleRow(
        title: String,
        titleTag: VigilSoftTag? = nil,
        description: String,
        tooltip: String,
        evidence: AutoGuardEvidence?,
        extraCaption: String? = nil,
        isOn: Binding<Bool>
    ) -> some View {
        autoGuardToggleRow(
            title: title,
            titleTag: titleTag,
            description: description,
            tooltip: tooltip,
            evidence: evidence,
            extraCaption: extraCaption,
            isOn: isOn,
            trailingAccessory: { EmptyView() }
        )
    }

    // MARK: - Subtab 2: 自定义规则

    private var customRulesContent: some View {
        let showInspectorInline = isCommandInspectorPresented && rulesContentWidth >= 680

        return VStack(alignment: .leading, spacing: 0) {
            if isCommandInspectorPresented {
                Color.clear
                    .frame(height: 0)
                    .background(
                        GeometryReader { proxy in
                            Color.clear.preference(key: RulesContentWidthKey.self, value: proxy.size.width)
                        }
                    )
                    .onPreferenceChange(RulesContentWidthKey.self) { nextWidth in
                        if nextWidth > 0 && abs(rulesContentWidth - nextWidth) > 2 {
                            rulesContentWidth = nextWidth
                        }
                    }
            }

            preGateCategoryBar
                .padding(.top, 14)

            HStack(alignment: .top, spacing: showInspectorInline ? 14 : 0) {
                VStack(alignment: .leading, spacing: 0) {
                    switch selectedRuleFilter {
                    case .all:
                        userRulesSection
                        if !repoRules.isEmpty {
                            repoRulesSection
                        }
                        CodeRulesManagementSection(
                            store: store,
                            knownProjects: cachedKnownProjects,
                            defaultProjectCwd: cachedDefaultProjectCwd,
                            pendingDraft: $pendingCodeRuleDraftForSection,
                            pendingInspectRuleId: $pendingInspectCodeRuleIdForSection,
                            onPickProjectFolder: { initialPath, onSelect in
                                pickProjectDirectory(initialPath: initialPath, onSelect: onSelect)
                            },
                            showAddButton: false,
                            showRulesJsonButton: false
                        )
                        DeliveryContractsManagementSection(
                            store: store,
                            knownProjects: cachedKnownProjects,
                            defaultProjectCwd: cachedDefaultProjectCwd,
                            pendingDraft: $pendingDeliveryContractDraftForSection,
                            pendingInspectRuleId: $pendingInspectDeliveryContractIdForSection,
                            onPickProjectFolder: { initialPath, onSelect in
                                pickProjectDirectory(initialPath: initialPath, onSelect: onSelect)
                            },
                            showAddButton: false,
                            showRulesJsonButton: false
                        )
                    case .commandGuards:
                        userRulesSection
                        if !repoRules.isEmpty {
                            repoRulesSection
                        }
                    case .codeRules:
                        CodeRulesManagementSection(
                            store: store,
                            knownProjects: cachedKnownProjects,
                            defaultProjectCwd: cachedDefaultProjectCwd,
                            pendingDraft: $pendingCodeRuleDraftForSection,
                            pendingInspectRuleId: $pendingInspectCodeRuleIdForSection,
                            onPickProjectFolder: { initialPath, onSelect in
                                pickProjectDirectory(initialPath: initialPath, onSelect: onSelect)
                            },
                            showAddButton: false,
                            showRulesJsonButton: false
                        )
                    case .deliveryContracts:
                        DeliveryContractsManagementSection(
                            store: store,
                            knownProjects: cachedKnownProjects,
                            defaultProjectCwd: cachedDefaultProjectCwd,
                            pendingDraft: $pendingDeliveryContractDraftForSection,
                            pendingInspectRuleId: $pendingInspectDeliveryContractIdForSection,
                            onPickProjectFolder: { initialPath, onSelect in
                                pickProjectDirectory(initialPath: initialPath, onSelect: onSelect)
                            },
                            showAddButton: false,
                            showRulesJsonButton: false
                        )
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if showInspectorInline {
                    commandRuleInspectorPanel
                        .frame(width: 316, alignment: .topLeading)
                        .padding(.top, 14)
                }
            }
        }
    }

    private func customRuleFilterCount(for option: CustomRuleFilterOption) -> Int {
        switch option {
        case .all:
            return persistedRules.count
                + store.approvalAudit.persistedCodeRules.count
                + store.approvalAudit.persistedDeliveryContracts.count
        case .commandGuards:
            return persistedRules.count
        case .codeRules:
            return store.approvalAudit.persistedCodeRules.count
        case .deliveryContracts:
            return store.approvalAudit.persistedDeliveryContracts.count
        }
    }

    private var preGateCategoryBar: some View {
        HStack(alignment: .center, spacing: 8) {
            HStack(spacing: 6) {
                ForEach(CustomRuleFilterOption.allCases) { option in
                    VigilFilterPill(
                        title: option.title,
                        count: customRuleFilterCount(for: option),
                        isSelected: selectedRuleFilter == option
                    ) {
                        selectedRuleFilter = option
                        switch option {
                        case .all, .commandGuards:
                            selectedPreGateCategory = .commandGuards
                        case .codeRules:
                            selectedPreGateCategory = .codeRules
                        case .deliveryContracts:
                            selectedPreGateCategory = .deliveryContracts
                        }
                    }
                }
            }

            Spacer(minLength: 8)

            Button {
                isNewRulePopoverPresented.toggle()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "plus")
                        .font(VigilSettingsTypography.captionStrong)
                    Text("新建")
                        .font(VigilSettingsTypography.captionStrong)
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(VigilSettingsTypography.captionStrong)
                        .rotationEffect(.degrees(isNewRulePopoverPresented ? 180 : 0))
                        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isNewRulePopoverPresented)
                }
                .foregroundStyle(PulsePalette.sky)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .frame(minHeight: 26)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(PulsePalette.sky.opacity(isNewRulePopoverPresented ? 0.20 : 0.14))
                        .overlay(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                .stroke(PulsePalette.sky.opacity(0.32), lineWidth: 1)
                        )
                )
            }
            .buttonStyle(.plain)
            .fixedSize(horizontal: true, vertical: false)
            .focusable(false)
            .focusEffectDisabled()
            .popover(isPresented: $isNewRulePopoverPresented, arrowEdge: .bottom) {
                newRulePopoverContent
            }
            .onChange(of: isNewRulePopoverPresented) { _, presented in
                if !presented {
                    hoveredNewRuleOptionIndex = nil
                }
            }
        }
    }

    private var newRulePopoverContent: some View {
        VStack(alignment: .leading, spacing: 2) {
            newRulePopoverRow(
                index: 0,
                title: "新建命令规则",
                icon: "terminal"
            ) {
                isNewRulePopoverPresented = false
                selectedRuleFilter = .commandGuards
                selectedPreGateCategory = .commandGuards
                resetEditRuleForm()
                isAddingRule = true
            }

            newRulePopoverRow(
                index: 1,
                title: "新建代码规则",
                icon: "doc.text.magnifyingglass"
            ) {
                isNewRulePopoverPresented = false
                selectedRuleFilter = .codeRules
                selectedPreGateCategory = .codeRules
                closeCommandInspector()
                pendingCodeRuleDraftForSection = CodeRulePrefillDraft(files: [], reason: "")
                navigation?.requestScroll(to: "vigil-add-code-rule-form")
            }

            newRulePopoverRow(
                index: 2,
                title: "新建结束前必检",
                icon: "checkmark.seal"
            ) {
                isNewRulePopoverPresented = false
                selectedRuleFilter = .deliveryContracts
                selectedPreGateCategory = .deliveryContracts
                closeCommandInspector()
                pendingDeliveryContractDraftForSection = DeliveryContractPrefillDraft(whenModified: [], label: "")
                navigation?.requestScroll(to: "vigil-add-delivery-contract-form")
            }
        }
        .frame(minWidth: 172, alignment: .leading)
        .padding(6)
        .presentationBackground(VigilSettingsTheme.popoverBackground)
    }

    private func newRulePopoverRow(
        index: Int,
        title: String,
        icon: String,
        action: @escaping () -> Void
    ) -> some View {
        let isHovered = hoveredNewRuleOptionIndex == index
        return Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(PulsePalette.sky)
                    .frame(width: 14)

                Text(title)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(Color.white.opacity(isHovered ? 0.94 : 0.82))
                    .lineLimit(1)

                Spacer(minLength: 4)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(isHovered ? 0.08 : 0.0))
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            hoveredNewRuleOptionIndex = hovering ? index : (hoveredNewRuleOptionIndex == index ? nil : hoveredNewRuleOptionIndex)
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: hoveredNewRuleOptionIndex)
    }

    private var userRulesSection: some View {
        let redundantUserRules = userRules.filter {
            AutoGuardOverlapClassifier.classify(
                ruleId: $0.id,
                pattern: $0.pattern,
                action: $0.action,
                dangerousCommandGuardEnabled: store.dangerousCommandGuardEnabled,
                gitPushAndReleaseGuardEnabled: store.gitPushAndReleaseGuardEnabled
            ) == .redundantConfirm
        }
        let enabledCount = userRules.filter(\.enabled).count
        return VigilSettingsSection(
            "命令规则",
            summary: userRules.isEmpty ? nil : "已启用 \(enabledCount) / \(userRules.count)",
            isFirst: true
        ) {
            if !redundantUserRules.isEmpty {
                HStack(alignment: .center, spacing: 12) {
                    Text("检测到 \(redundantUserRules.count) 条与自动护栏重叠的确认规则")
                        .font(VigilSettingsTypography.body)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: false, vertical: true)

                    Spacer(minLength: 8)

                    VigilActionButton(
                        title: "清理 \(redundantUserRules.count) 条重复规则",
                        icon: "sparkles",
                        tone: .neutral,
                        compact: true
                    ) {
                        let count = redundantUserRules.count
                        for rule in redundantUserRules {
                            store.deletePolicyRule(filePath: rule.filePath, ruleId: rule.id)
                        }
                        store.showToast("已清理 \(count) 条与自动护栏重叠的旧规则")
                    }
                    .help("仅删除已被当前已开启的「自动护栏」覆盖的重复确认规则，保留直接拦截与专属自定义规则")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)

                VigilSettingsDivider()
            }

            if userRules.isEmpty {
                HStack(spacing: 12) {
                    Image(systemName: "checkmark.shield")
                        .font(.system(size: 18, weight: .medium))
                        .foregroundStyle(PulsePalette.sky.opacity(0.84))
                        .frame(width: 28, height: 28)

                    Text("暂未添加自定义命令规则；内置高危与 Git 推送/发版确认已在「自动护栏」统一托管，如需补充专属拦截可点击顶部「+ 新建」。")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(userRules.enumerated()), id: \.element.id) { index, rule in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        humanFirstRuleRow(rule, isReadOnlyRepo: false)
                            .id("policy-rule-\(rule.id)")
                            .overlay(anchorHighlightOverlay(for: "policy-rule-\(rule.id)", tint: PulsePalette.sky))
                    }
                }
            }
        }
        .id("user-rules-section")
    }

    private var repoRulesSection: some View {
        VigilCollapsibleSection(
            "仓库内置规则（只读）",
            summary: "\(repoRules.count) 条已生效",
            isExpanded: $isRepoRulesExpanded
        ) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(repoRules.enumerated()), id: \.element.id) { index, rule in
                    if index > 0 {
                        VigilSettingsDivider()
                    }
                    humanFirstRuleRow(rule, isReadOnlyRepo: true)
                        .id("policy-rule-\(rule.id)")
                        .overlay(anchorHighlightOverlay(for: "policy-rule-\(rule.id)", tint: PulsePalette.sky))
                }
            }
        }
        .help("来自项目仓库 .agentpulse/rules.json，随版本控制自动生效；点击右侧可打开源文件")
    }

    private var commandRuleInspectorPanel: some View {
        let isEditing = editingRuleKey != nil && editingRule != nil
        let liveEditingRule: PersistedCommandGuardSummary? = editingRule.flatMap { orig in
            userRules.first(where: { Self.ruleEditKey(for: $0) == Self.ruleEditKey(for: orig) }) ?? orig
        }

        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 8) {
                Text(isEditing ? "编辑规则" : "新建规则")
                    .font(VigilSettingsTypography.sectionTitle)
                    .foregroundStyle(VigilSettingsTheme.cardTitle)

                Spacer(minLength: 4)

                Button {
                    closeCommandInspector()
                } label: {
                    Image(systemName: "xmark")
                        .font(VigilSettingsTypography.captionStrong)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .help("关闭规则面板")
                .accessibilityLabel("关闭规则面板")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)

            VigilSettingsDivider()

            if isEditing, let originalRule = editingRule, let liveRule = liveEditingRule {
                inlineEditRuleForm(for: originalRule, liveRule: liveRule)
                    .id("vigil-edit-rule-form")
            } else {
                inlineAddRuleForm
                    .id("vigil-add-rule-form")
            }
        }
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .fill(VigilSettingsTheme.groupBackground)
        )
        .overlay(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.card, style: .continuous)
                .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
        )
    }

    private var inlineAddRuleForm: some View {
        let trimmedPattern = newPattern.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedReason = newReason.trimmingCharacters(in: .whitespacesAndNewlines)
        let regexValidation = CommandGuardRegexValidator.validate(newPattern)
        let hasInvalidRegex = !trimmedPattern.isEmpty && !regexValidation.isValid
        let resolvedAddCwd = Self.resolvedTargetCwd(addProjectCwd, fallback: cachedDefaultProjectCwd)
        let missingProjectTarget = addScope == .privateProject && resolvedAddCwd == nil
        let canSave = !trimmedPattern.isEmpty && regexValidation.isValid && !trimmedReason.isEmpty && !missingProjectTarget

        return VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 12) {
                inspectorRuleFields(
                    ruleId: nil,
                    isCreating: true,
                    reason: $newReason,
                    pattern: $newPattern,
                    action: $addAction,
                    scope: Binding(
                        get: { addScope },
                        set: { next in
                            addScope = next
                            if next == .privateProject && addProjectCwd == nil {
                                addProjectCwd = cachedDefaultProjectCwd
                            }
                        }
                    ),
                    selectedProjectCwd: Binding(
                        get: { resolvedAddCwd },
                        set: { addProjectCwd = $0 }
                    ),
                    excludeProjects: $addExcludeProjects,
                    patternMode: $addPatternMode,
                    chipState: $addChipState,
                    chipInput: $addChipInput,
                    testCommand: $addTestCommand,
                    isSandboxExpanded: $isAddSandboxExpanded,
                    advancedModeNotice: $addAdvancedModeNotice,
                    regexValidation: regexValidation,
                    hasInvalidRegex: hasInvalidRegex
                )

                if hasInvalidRegex {
                    Text("请先修正正则表达式语法错误")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.coral.opacity(0.90))
                } else if missingProjectTarget {
                    Text("请先在「生效范围」中选择一个项目目录")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                } else if !canSave {
                    Text("填写规则名称并在「高级匹配」中选模板或添加命令即可保存")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(14)

            VigilSettingsDivider()

            HStack(spacing: 8) {
                VigilActionButton(title: "取消", tone: .neutral) {
                    resetAddRuleForm()
                    isAddingRule = false
                }

                Spacer(minLength: 0)

                VigilActionButton(
                    title: "保存",
                    icon: "checkmark",
                    tone: .emerald
                ) {
                    guard canSave else { return }
                    let resolvedScope: PolicyRuleScope = (addScope == .privateProject && resolvedAddCwd != nil)
                        ? .privateProject
                        : .global
                    let resolvedCwd = resolvedScope == .privateProject ? resolvedAddCwd : nil
                    let resolvedExclude: [String]? = resolvedScope == .global
                        ? VigilRuleExcludeProjectsPicker.normalizedPaths(addExcludeProjects)
                        : nil
                    store.upsertPolicyRule(
                        scope: resolvedScope,
                        cwd: resolvedCwd,
                        ruleId: nil,
                        pattern: trimmedPattern,
                        action: addAction.rawValue,
                        reason: trimmedReason,
                        enabled: true,
                        excludeProjects: resolvedExclude
                    )
                    resetAddRuleForm()
                    isAddingRule = false
                }
                .disabled(!canSave)
                .opacity(canSave ? 1.0 : 0.45)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
        }
    }

    private func inlineEditRuleForm(
        for originalRule: PersistedCommandGuardSummary,
        liveRule: PersistedCommandGuardSummary
    ) -> some View {
        let trimmedPattern = editPattern.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedReason = editReason.trimmingCharacters(in: .whitespacesAndNewlines)
        let regexValidation = CommandGuardRegexValidator.validate(editPattern)
        let hasInvalidRegex = !trimmedPattern.isEmpty && !regexValidation.isValid

        let originalScopeOption: RuleAddScopeOption = originalRule.scope == .privateProject ? .privateProject : .global
        let originalAction = RuleActionOption(rawAction: originalRule.action)
        let originalProjectCwd = originalRule.cwd.map(Self.normalizedProjectPath).flatMap { $0.isEmpty ? nil : $0 }

        let editScopeOptions: [RuleAddScopeOption] = [.global, .privateProject]
        let selectedScopeOption: RuleAddScopeOption = editScopeOptions.contains(editScope) ? editScope : .global
        let resolvedScope: PolicyRuleScope = selectedScopeOption == .privateProject ? .privateProject : .global
        let resolvedCwd: String? = resolvedScope == .privateProject
            ? Self.resolvedTargetCwd(editProjectCwd, fallback: originalProjectCwd ?? cachedDefaultProjectCwd)
            : nil

        let normalizedOriginalCwd = originalProjectCwd ?? ""
        let normalizedResolvedCwd = resolvedCwd.map(Self.normalizedProjectPath) ?? ""
        let cwdChanged = resolvedScope == .privateProject && normalizedResolvedCwd != normalizedOriginalCwd
        let missingProjectTarget = resolvedScope == .privateProject && normalizedResolvedCwd.isEmpty
        let origExcluded = VigilRuleExcludeProjectsPicker.normalizedPaths(originalRule.normalizedExcludeProjects)
        let nextExcluded = resolvedScope == .global
            ? VigilRuleExcludeProjectsPicker.normalizedPaths(editExcludeProjects)
            : []
        let excludeChanged = resolvedScope == .global && nextExcluded != origExcluded

        let hasChanges =
            trimmedReason != originalRule.reason.trimmingCharacters(in: .whitespacesAndNewlines)
            || trimmedPattern != originalRule.pattern.trimmingCharacters(in: .whitespacesAndNewlines)
            || editAction != originalAction
            || selectedScopeOption != originalScopeOption
            || cwdChanged
            || excludeChanged
        let canSave = !trimmedPattern.isEmpty && regexValidation.isValid && !trimmedReason.isEmpty && hasChanges && !missingProjectTarget

        return VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 12) {
                inspectorRuleFields(
                    ruleId: originalRule.id,
                    isCreating: false,
                    reason: $editReason,
                    pattern: $editPattern,
                    action: $editAction,
                    scope: Binding(
                        get: { selectedScopeOption },
                        set: { next in
                            editScope = next
                            if next == .privateProject && editProjectCwd == nil {
                                editProjectCwd = originalProjectCwd ?? cachedDefaultProjectCwd
                            }
                        }
                    ),
                    selectedProjectCwd: Binding(
                        get: { resolvedCwd },
                        set: { editProjectCwd = $0 }
                    ),
                    excludeProjects: $editExcludeProjects,
                    patternMode: $editPatternMode,
                    chipState: $editChipState,
                    chipInput: $editChipInput,
                    testCommand: $editTestCommand,
                    isSandboxExpanded: $isEditSandboxExpanded,
                    advancedModeNotice: $editAdvancedModeNotice,
                    regexValidation: regexValidation,
                    hasInvalidRegex: hasInvalidRegex
                )

                if hasInvalidRegex {
                    Text("请先修正正则表达式语法错误")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.coral.opacity(0.90))
                } else if missingProjectTarget {
                    Text("请先在「生效范围」中选择一个项目目录")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                } else if trimmedReason.isEmpty || trimmedPattern.isEmpty {
                    Text("请填写规则名称并在「高级匹配」中配置拦截命令")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                } else if !hasChanges {
                    Text("未修改内容")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }
            }
            .padding(14)

            VigilSettingsDivider()

            HStack(spacing: 8) {
                VigilActionButton(
                    title: liveRule.enabled ? "停用" : "启用",
                    tone: .neutral
                ) {
                    let nextEnabled = !liveRule.enabled
                    store.upsertPolicyRule(
                        scope: liveRule.scope,
                        cwd: liveRule.cwd,
                        ruleId: liveRule.id,
                        pattern: liveRule.pattern,
                        action: liveRule.action,
                        reason: liveRule.reason,
                        enabled: nextEnabled,
                        excludeProjects: liveRule.scope == .global ? liveRule.normalizedExcludeProjects : nil
                    )
                    store.showToast(nextEnabled ? "已启用规则" : "已停用规则")
                }

                Spacer(minLength: 0)

                VigilActionButton(
                    title: "保存",
                    icon: "checkmark",
                    tone: .emerald
                ) {
                    guard canSave else { return }
                    let scopeChanged = resolvedScope != originalRule.scope
                        || (resolvedScope == .privateProject && normalizedResolvedCwd != normalizedOriginalCwd)
                    store.upsertPolicyRule(
                        scope: resolvedScope,
                        cwd: resolvedCwd,
                        ruleId: originalRule.id,
                        pattern: trimmedPattern,
                        action: editAction.rawValue,
                        reason: trimmedReason,
                        enabled: liveRule.enabled,
                        excludeProjects: resolvedScope == .global ? nextExcluded : nil
                    )
                    if scopeChanged, !originalRule.filePath.isEmpty {
                        store.deletePolicyRule(filePath: originalRule.filePath, ruleId: originalRule.id)
                    }
                    resetEditRuleForm()
                }
                .disabled(!canSave)
                .opacity(canSave ? 1.0 : 0.45)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
        }
    }

    private func inspectorRuleFields(
        ruleId: String?,
        isCreating: Bool,
        reason: Binding<String>,
        pattern: Binding<String>,
        action: Binding<RuleActionOption>,
        scope: Binding<RuleAddScopeOption>,
        selectedProjectCwd: Binding<String?>,
        excludeProjects: Binding<[String]>,
        patternMode: Binding<RulePatternEditorMode>,
        chipState: Binding<CommandGuardPatternHelper.ParsedChipState>,
        chipInput: Binding<String>,
        testCommand: Binding<String>,
        isSandboxExpanded: Binding<Bool>,
        advancedModeNotice: Binding<Bool>,
        regexValidation: CommandGuardRegexValidator.ValidationResult,
        hasInvalidRegex: Bool
    ) -> some View {
        let trimmedPattern = pattern.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let advancedSummary: String = {
            if hasInvalidRegex { return "正则有误" }
            if trimmedPattern.isEmpty { return "未配置" }
            return "已配置"
        }()

        return VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text("规则名称")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)

                TextField("例如：禁止直接强推主干分支", text: reason)
                    .textFieldStyle(.plain)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
            }

            VStack(alignment: .leading, spacing: 5) {
                Text("触发动作")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)

                VigilSegmentedPicker(
                    options: RuleActionOption.allCases,
                    selection: action.wrappedValue,
                    titleForOption: \.title,
                    expands: true
                ) { next in
                    action.wrappedValue = next
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("生效范围")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)

                ruleScopeMenu(
                    scope: scope,
                    selectedCwd: selectedProjectCwd
                )

                if scope.wrappedValue == .global {
                    VigilRuleExcludeProjectsPicker(
                        knownProjects: cachedKnownProjects,
                        excludedPaths: excludeProjects.wrappedValue,
                        compact: true,
                        onChange: { excludeProjects.wrappedValue = $0 },
                        onPickCustomFolder: {
                            pickProjectDirectory(initialPath: cachedDefaultProjectCwd) { picked in
                                excludeProjects.wrappedValue = VigilRuleExcludeProjectsPicker.adding(
                                    picked.cwd,
                                    to: excludeProjects.wrappedValue
                                )
                            }
                        }
                    )
                }
            }

            VigilDisclosureRow(
                title: "高级匹配与试测沙箱（正则 / 路径 / rules.json）",
                summary: advancedSummary,
                summaryTint: hasInvalidRegex ? PulsePalette.coral : VigilSettingsTheme.metaText,
                defaultExpanded: hasInvalidRegex
            ) {
                VStack(alignment: .leading, spacing: 10) {
                    if isCreating {
                        VStack(alignment: .leading, spacing: 5) {
                            Text("快速模板")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.metaText)

                            LazyVGrid(
                                columns: [
                                    GridItem(.flexible(), spacing: 6),
                                    GridItem(.flexible(), spacing: 6),
                                ],
                                spacing: 6
                            ) {
                                ForEach(RuleScenarioPreset.presets) { preset in
                                    let isSelected = selectedPresetId == preset.id
                                    Button {
                                        selectedPresetId = preset.id
                                        reason.wrappedValue = preset.reason
                                        pattern.wrappedValue = preset.pattern
                                        action.wrappedValue = preset.action
                                        chipInput.wrappedValue = ""
                                        syncChipEditorState(
                                            for: preset.pattern,
                                            ruleId: nil,
                                            mode: patternMode,
                                            chipState: chipState,
                                            advancedNotice: advancedModeNotice
                                        )
                                    } label: {
                                        HStack(spacing: 5) {
                                            Image(systemName: preset.icon)
                                                .font(VigilSettingsTypography.caption)
                                                .foregroundStyle(isSelected ? PulsePalette.sky : VigilSettingsTheme.bodyEmphasis)
                                            Text(preset.title)
                                                .font(VigilSettingsTypography.captionMedium)
                                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                                                .lineLimit(1)
                                            Spacer(minLength: 0)
                                        }
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 6)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(
                                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                                .fill(isSelected ? PulsePalette.sky.opacity(0.14) : VigilSettingsTheme.insetSurface)
                                        )
                                    }
                                    .buttonStyle(.plain)
                                    .focusable(false)
                                    .focusEffectDisabled()
                                }
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            Text("匹配方式")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.metaText)

                            Spacer(minLength: 0)

                            VigilSegmentedPicker(
                                options: RulePatternEditorMode.allCases,
                                selection: patternMode.wrappedValue,
                                titleForOption: \.title,
                                expands: false
                            ) { next in
                                if next == .visualChips {
                                    if let parsed = CommandGuardPatternHelper.parseToChips(
                                        pattern: pattern.wrappedValue,
                                        ruleId: ruleId
                                    ) {
                                        chipState.wrappedValue = parsed
                                        advancedModeNotice.wrappedValue = false
                                        patternMode.wrappedValue = .visualChips
                                    } else {
                                        advancedModeNotice.wrappedValue = true
                                        patternMode.wrappedValue = .advancedRegex
                                    }
                                } else {
                                    advancedModeNotice.wrappedValue = false
                                    patternMode.wrappedValue = .advancedRegex
                                }
                            }
                        }

                        if patternMode.wrappedValue == .visualChips {
                            if !chipState.wrappedValue.options.isEmpty {
                                VigilFlowChipLayout(spacing: 5, lineSpacing: 5) {
                                    ForEach(chipState.wrappedValue.options) { option in
                                        let isSelected = chipState.wrappedValue.selectedIds.contains(option.id)
                                        HStack(spacing: 4) {
                                            Button {
                                                var nextSelected = chipState.wrappedValue.selectedIds
                                                if isSelected {
                                                    nextSelected.remove(option.id)
                                                } else {
                                                    nextSelected.insert(option.id)
                                                }
                                                let updated = CommandGuardPatternHelper.ParsedChipState(
                                                    options: chipState.wrappedValue.options,
                                                    selectedIds: nextSelected
                                                )
                                                chipState.wrappedValue = updated
                                                pattern.wrappedValue = CommandGuardPatternHelper.compilePattern(from: updated)
                                            } label: {
                                                HStack(spacing: 4) {
                                                    Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                                        .font(VigilSettingsTypography.captionStrong)
                                                        .foregroundStyle(isSelected ? PulsePalette.sky : VigilSettingsTheme.metaText)

                                                    Text(option.label)
                                                        .font(VigilSettingsTypography.captionMedium)
                                                        .foregroundStyle(isSelected ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.rowDescription)
                                                        .lineLimit(1)
                                                }
                                            }
                                            .buttonStyle(.plain)
                                            .focusable(false)
                                            .focusEffectDisabled()

                                            if !option.isPreset {
                                                Button {
                                                    let remainingOptions = chipState.wrappedValue.options.filter { $0.id != option.id }
                                                    var nextSelected = chipState.wrappedValue.selectedIds
                                                    nextSelected.remove(option.id)
                                                    let updated = CommandGuardPatternHelper.ParsedChipState(
                                                        options: remainingOptions,
                                                        selectedIds: nextSelected
                                                    )
                                                    chipState.wrappedValue = updated
                                                    pattern.wrappedValue = CommandGuardPatternHelper.compilePattern(from: updated)
                                                } label: {
                                                    Image(systemName: "xmark")
                                                        .font(VigilSettingsTypography.caption)
                                                        .foregroundStyle(VigilSettingsTheme.metaText)
                                                }
                                                .buttonStyle(.plain)
                                                .focusable(false)
                                                .focusEffectDisabled()
                                                .help("移除此命令")
                                            }
                                        }
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 3)
                                        .background(
                                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                                .fill(isSelected ? PulsePalette.sky.opacity(0.14) : VigilSettingsTheme.insetSurface)
                                        )
                                    }
                                }
                            }

                            HStack(spacing: 6) {
                                TextField("输入命令关键词（回车加入）", text: chipInput)
                                    .textFieldStyle(.plain)
                                    .font(VigilSettingsTypography.body)
                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
                                    .onSubmit {
                                        commitChipInput(
                                            chipInput: chipInput,
                                            chipState: chipState,
                                            pattern: pattern
                                        )
                                    }

                                let hasInputText = !chipInput.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                VigilActionButton(
                                    title: "添加",
                                    icon: "plus",
                                    tone: .accent,
                                    compact: true
                                ) {
                                    commitChipInput(
                                        chipInput: chipInput,
                                        chipState: chipState,
                                        pattern: pattern
                                    )
                                }
                                .disabled(!hasInputText)
                                .opacity(hasInputText ? 1.0 : 0.45)
                            }
                        } else {
                            TextField(#"例如：\bgit\s+push\b[^\n;&|]*--force"#, text: pattern)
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

                            if advancedModeNotice.wrappedValue {
                                Text("当前正则含高级语法，请直接在此编辑")
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(PulsePalette.sky.opacity(0.90))
                            }

                            if hasInvalidRegex, let errorMessage = regexValidation.errorMessage {
                                Text(errorMessage)
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(PulsePalette.coral.opacity(0.92))
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        TextField("试测命令，如 git push --force", text: testCommand)
                            .textFieldStyle(.plain)
                            .font(VigilSettingsTypography.bodyCode)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)

                        sandboxStatusBadge(
                            status: CommandGuardPatternHelper.testCommand(testCommand.wrappedValue, against: pattern.wrappedValue),
                            action: action.wrappedValue
                        )
                    }

                    HStack {
                        VigilGhostLinkButton(title: "打开 rules.json", icon: "doc.text") {
                            openGlobalRulesFile()
                        }
                        .help("打开本地规则文件（若不存在将自动创建）")

                        Spacer(minLength: 0)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 10)
            }
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(VigilSettingsTheme.insetSurface)
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                    )
            )
        }
    }

    private func ruleEditorFields(
        ruleId: String?,
        reason: Binding<String>,
        pattern: Binding<String>,
        action: Binding<RuleActionOption>,
        scope: Binding<RuleAddScopeOption>,
        selectedProjectCwd: Binding<String?>,
        excludeProjects: Binding<[String]>,
        scopeOptions: [RuleAddScopeOption],
        patternMode: Binding<RulePatternEditorMode>,
        chipState: Binding<CommandGuardPatternHelper.ParsedChipState>,
        chipInput: Binding<String>,
        testCommand: Binding<String>,
        isSandboxExpanded: Binding<Bool>,
        advancedModeNotice: Binding<Bool>,
        regexValidation: CommandGuardRegexValidator.ValidationResult,
        hasInvalidRegex: Bool
    ) -> some View {
        let sandboxStatus = CommandGuardPatternHelper.testCommand(testCommand.wrappedValue, against: pattern.wrappedValue)
        let trimmedPattern = pattern.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                Text("拦截提示语")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .frame(width: 78, alignment: .leading)

                TextField("必填，例如：部署生产前必须确认", text: reason)
                    .textFieldStyle(.plain)
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
            }

            HStack(alignment: .center, spacing: 10) {
                Text("命中动作")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .frame(width: 78, alignment: .leading)

                VigilSegmentedPicker(
                    options: RuleActionOption.allCases,
                    selection: action.wrappedValue,
                    titleForOption: \.title,
                    expands: false
                ) { next in
                    action.wrappedValue = next
                }

                Spacer(minLength: 0)
            }

            HStack(alignment: .center, spacing: 10) {
                Text("生效范围")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .frame(width: 78, alignment: .leading)

                ruleScopeMenu(
                    scope: scope,
                    selectedCwd: selectedProjectCwd
                )

                if scope.wrappedValue == .global {
                    VigilRuleExcludeProjectsPicker(
                        knownProjects: cachedKnownProjects,
                        excludedPaths: excludeProjects.wrappedValue,
                        compact: false,
                        onChange: { excludeProjects.wrappedValue = $0 },
                        onPickCustomFolder: {
                            pickProjectDirectory(initialPath: cachedDefaultProjectCwd) { picked in
                                excludeProjects.wrappedValue = VigilRuleExcludeProjectsPicker.adding(
                                    picked.cwd,
                                    to: excludeProjects.wrappedValue
                                )
                            }
                        }
                    )
                }

                Spacer(minLength: 0)
            }

            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .center, spacing: 10) {
                    Text("拦截命令")
                        .font(VigilSettingsTypography.control)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .frame(width: 78, alignment: .leading)

                    VigilSegmentedPicker(
                        options: RulePatternEditorMode.allCases,
                        selection: patternMode.wrappedValue,
                        titleForOption: \.title,
                        expands: false
                    ) { next in
                        if next == .visualChips {
                            if let parsed = CommandGuardPatternHelper.parseToChips(
                                pattern: pattern.wrappedValue,
                                ruleId: ruleId
                            ) {
                                chipState.wrappedValue = parsed
                                advancedModeNotice.wrappedValue = false
                                patternMode.wrappedValue = .visualChips
                            } else {
                                advancedModeNotice.wrappedValue = true
                                patternMode.wrappedValue = .advancedRegex
                            }
                        } else {
                            advancedModeNotice.wrappedValue = false
                            patternMode.wrappedValue = .advancedRegex
                        }
                    }

                    Spacer(minLength: 0)
                }

                HStack(alignment: .top, spacing: 10) {
                    Color.clear
                        .frame(width: 78, height: 1)

                    VStack(alignment: .leading, spacing: 8) {
                        if patternMode.wrappedValue == .visualChips {
                            if !chipState.wrappedValue.options.isEmpty {
                                LazyVGrid(
                                    columns: [GridItem(.adaptive(minimum: 122, maximum: 220), spacing: 6)],
                                    alignment: .leading,
                                    spacing: 6
                                ) {
                                    ForEach(chipState.wrappedValue.options) { option in
                                        let isSelected = chipState.wrappedValue.selectedIds.contains(option.id)
                                        HStack(spacing: 5) {
                                            Button {
                                                var nextSelected = chipState.wrappedValue.selectedIds
                                                if isSelected {
                                                    nextSelected.remove(option.id)
                                                } else {
                                                    nextSelected.insert(option.id)
                                                }
                                                let updated = CommandGuardPatternHelper.ParsedChipState(
                                                    options: chipState.wrappedValue.options,
                                                    selectedIds: nextSelected
                                                )
                                                chipState.wrappedValue = updated
                                                pattern.wrappedValue = CommandGuardPatternHelper.compilePattern(from: updated)
                                            } label: {
                                                HStack(spacing: 5) {
                                                    Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                                        .font(VigilSettingsTypography.captionStrong)
                                                        .foregroundStyle(isSelected ? PulsePalette.sky : VigilSettingsTheme.metaText)

                                                    Text(option.label)
                                                        .font(VigilSettingsTypography.captionMedium)
                                                        .foregroundStyle(isSelected ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.rowDescription)
                                                        .lineLimit(1)
                                                        .truncationMode(.middle)
                                                }
                                            }
                                            .buttonStyle(.plain)
                                            .focusable(false)
                                            .focusEffectDisabled()

                                            if !option.isPreset {
                                                Spacer(minLength: 2)
                                                Button {
                                                    let remainingOptions = chipState.wrappedValue.options.filter { $0.id != option.id }
                                                    var nextSelected = chipState.wrappedValue.selectedIds
                                                    nextSelected.remove(option.id)
                                                    let updated = CommandGuardPatternHelper.ParsedChipState(
                                                        options: remainingOptions,
                                                        selectedIds: nextSelected
                                                    )
                                                    chipState.wrappedValue = updated
                                                    pattern.wrappedValue = CommandGuardPatternHelper.compilePattern(from: updated)
                                                } label: {
                                                    Image(systemName: "xmark")
                                                        .font(VigilSettingsTypography.caption)
                                                        .foregroundStyle(VigilSettingsTheme.metaText)
                                                }
                                                .buttonStyle(.plain)
                                                .focusable(false)
                                                .focusEffectDisabled()
                                                .help("移除此命令")
                                            }
                                        }
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 4)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(
                                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                                .fill(isSelected ? PulsePalette.sky.opacity(0.14) : VigilSettingsTheme.insetSurface)
                                        )
                                    }
                                }
                            } else {
                                Text("在下方输入要匹配的命令关键词，点「添加」或按回车加入勾选列表。")
                                    .font(VigilSettingsTypography.caption)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                            }

                            HStack(spacing: 8) {
                                TextField("输入命令关键词（逗号分隔，回车加入），如 mcak release", text: chipInput)
                                    .textFieldStyle(.plain)
                                    .font(VigilSettingsTypography.body)
                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)
                                    .onSubmit {
                                        commitChipInput(
                                            chipInput: chipInput,
                                            chipState: chipState,
                                            pattern: pattern
                                        )
                                    }

                                let hasInputText = !chipInput.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                VigilActionButton(
                                    title: "添加",
                                    icon: "plus",
                                    tone: .accent,
                                    compact: true
                                ) {
                                    commitChipInput(
                                        chipInput: chipInput,
                                        chipState: chipState,
                                        pattern: pattern
                                    )
                                }
                                .disabled(!hasInputText)
                                .opacity(hasInputText ? 1.0 : 0.45)
                            }

                            if !trimmedPattern.isEmpty {
                                Text("正则：\(trimmedPattern)")
                                    .font(VigilSettingsTypography.code)
                                    .foregroundStyle(VigilSettingsTheme.regexText)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .help(trimmedPattern)
                            }
                        } else {
                            TextField(#"例如：\bgit\s+push\b[^\n;&|]*--force"#, text: pattern)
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

                            if advancedModeNotice.wrappedValue {
                                HStack(spacing: 5) {
                                    Image(systemName: "info.circle")
                                        .font(VigilSettingsTypography.captionStrong)
                                    Text("当前正则含高级语法（如前瞻/通配），请直接在此编辑")
                                        .font(VigilSettingsTypography.captionMedium)
                                }
                                .foregroundStyle(PulsePalette.sky.opacity(0.90))
                            }

                            if hasInvalidRegex, let errorMessage = regexValidation.errorMessage {
                                HStack(spacing: 5) {
                                    Image(systemName: "exclamationmark.triangle")
                                        .font(VigilSettingsTypography.captionStrong)
                                    Text(errorMessage)
                                        .font(VigilSettingsTypography.captionMedium)
                                }
                                .foregroundStyle(PulsePalette.coral.opacity(0.92))
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 10) {
                    Color.clear
                        .frame(width: 78, height: 1)

                    VigilDisclosureLink(
                        title: "试测命令",
                        isExpanded: isSandboxExpanded.wrappedValue
                    ) {
                        isSandboxExpanded.wrappedValue.toggle()
                    }

                    Spacer(minLength: 0)
                }

                if isSandboxExpanded.wrappedValue {
                    HStack(alignment: .center, spacing: 10) {
                        Color.clear
                            .frame(width: 78, height: 1)

                        TextField("试测一条命令，例如 mcak release 0.7.0.1", text: testCommand)
                            .textFieldStyle(.plain)
                            .font(VigilSettingsTypography.bodyCode)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .vigilInputSurface(cornerRadius: VigilSettingsRadius.inset)

                        sandboxStatusBadge(status: sandboxStatus, action: action.wrappedValue)
                            .layoutPriority(1)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func sandboxStatusBadge(
        status: CommandGuardPatternHelper.CommandSandboxStatus,
        action: RuleActionOption
    ) -> some View {
        switch status {
        case .empty:
            EmptyView()
        case .invalidRegex:
            VigilSoftTag(
                title: "正则无效",
                tint: PulsePalette.coral,
                fillOpacity: 0.14,
                icon: "exclamationmark.triangle"
            )
        case .allowed:
            VigilSoftTag(
                title: "放行",
                tint: PulsePalette.emerald,
                fillOpacity: 0.14,
                icon: "checkmark.circle"
            )
        case .matched:
            switch action {
            case .confirm:
                VigilSoftTag(
                    title: "会弹窗确认",
                    tint: PulsePalette.amber,
                    fillOpacity: 0.16,
                    icon: "exclamationmark.shield"
                )
            case .deny:
                VigilSoftTag(
                    title: "会直接拦截",
                    tint: PulsePalette.coral,
                    fillOpacity: 0.16,
                    icon: "xmark.octagon"
                )
            case .allow:
                VigilSoftTag(
                    title: "会静默放行",
                    tint: PulsePalette.sky,
                    fillOpacity: 0.16,
                    icon: "checkmark.circle.fill"
                )
            }
        }
    }

    private func ruleScopeMenu(
        scope: Binding<RuleAddScopeOption>,
        selectedCwd: Binding<String?>
    ) -> some View {
        VigilDarkRuleScopePicker(
            knownProjects: cachedKnownProjects,
            isGlobal: Binding(
                get: { scope.wrappedValue == .global },
                set: { nextIsGlobal in
                    scope.wrappedValue = nextIsGlobal ? .global : .privateProject
                }
            ),
            selectedCwd: selectedCwd,
            onPickCustomFolder: {
                pickProjectDirectory(initialPath: selectedCwd.wrappedValue) { picked in
                    selectedCwd.wrappedValue = picked.cwd
                    scope.wrappedValue = .privateProject
                }
            }
        )
    }

    private func humanFirstRuleRow(
        _ rule: PersistedCommandGuardSummary,
        isReadOnlyRepo: Bool
    ) -> some View {
        let actionMeta = Self.ruleActionMeta(rule.action)
        let overlapStatus = AutoGuardOverlapClassifier.classify(
            ruleId: rule.id,
            pattern: rule.pattern,
            action: rule.action,
            dangerousCommandGuardEnabled: store.dangerousCommandGuardEnabled,
            gitPushAndReleaseGuardEnabled: store.gitPushAndReleaseGuardEnabled
        )
        let editKey = Self.ruleEditKey(for: rule)
        let isEditing = !isReadOnlyRepo && editingRuleKey == editKey
        let isConfirmingDelete = !isReadOnlyRepo && confirmingDeleteRuleKey == editKey
        let trimmedReason = rule.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let primaryHeadline = trimmedReason.isEmpty ? rule.pattern : trimmedReason
        let projectLabel = rule.projectName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let scopeBadgeTitle: String = {
            switch rule.scope {
            case .global:
                return "全局生效"
            case .privateProject:
                if let projectLabel, !projectLabel.isEmpty {
                    return "项目 · \(projectLabel)"
                }
                return "仅指定项目"
            case .repo:
                if let projectLabel, !projectLabel.isEmpty {
                    return projectLabel
                }
                return "仓库规则"
            }
        }()

        return HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Text(primaryHeadline)
                        .font(VigilSettingsTypography.rowTitle)
                        .foregroundStyle(rule.enabled ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.metaText)
                        .fixedSize(horizontal: false, vertical: true)

                    if isEditing {
                        VigilSoftTag(
                            title: "编辑中",
                            tint: PulsePalette.sky,
                            fillOpacity: 0.14
                        )
                    }
                }

                HStack(spacing: 8) {
                    VigilSoftTag(
                        title: actionMeta.title,
                        tint: actionMeta.tint,
                        fillOpacity: 0.14
                    )

                    if rule.scope == .global && !isReadOnlyRepo {
                        VigilRuleExcludeProjectsPicker(
                            knownProjects: cachedKnownProjects,
                            excludedPaths: rule.normalizedExcludeProjects,
                            compact: true,
                            onChange: { nextExcluded in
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
                            },
                            onPickCustomFolder: {
                                pickProjectDirectory(initialPath: cachedDefaultProjectCwd) { picked in
                                    let nextExcluded = VigilRuleExcludeProjectsPicker.adding(
                                        picked.cwd,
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
                                }
                            }
                        )
                    } else {
                        Text(scopeBadgeTitle)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                    }

                    if overlapStatus == .upgradedToDeny {
                        Text("·")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(Color.white.opacity(0.24))
                        Text("优先于自动护栏")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .fixedSize()
                            .help("自动护栏默认仅弹窗确认，此规则更严格，命中时直接拦截")
                    } else if overlapStatus == .redundantConfirm {
                        Text("·")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(Color.white.opacity(0.24))
                        Text("与自动护栏重复")
                            .font(VigilSettingsTypography.captionMedium)
                            .foregroundStyle(PulsePalette.amber.opacity(0.86))
                            .fixedSize()
                            .help("自动护栏已覆盖同类命令，可按需停用、删除或点击上方「清理重复规则」按钮移除")
                    }

                    if rule.hitCount > 0 {
                        Text("·")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(Color.white.opacity(0.24))
                        Text("命中 \(rule.hitCount) 次")
                            .font(VigilSettingsTypography.caption)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .fixedSize()
                    }
                }

                if let friendlySummary = CommandGuardPatternHelper.humanSummary(for: rule.pattern, ruleId: rule.id) {
                    Text(friendlySummary)
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(rule.enabled ? VigilSettingsTheme.rowDescription : VigilSettingsTheme.metaText)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .help("正则：\(rule.pattern)")
                } else {
                    Text(rule.pattern)
                        .font(VigilSettingsTypography.code)
                        .foregroundStyle(rule.enabled ? VigilSettingsTheme.regexText : Color.white.opacity(0.24))
                        .lineLimit(2)
                        .truncationMode(.middle)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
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
                        accessibilityTitle: "启用规则 \(primaryHeadline)"
                    ) { next in
                        store.upsertPolicyRule(
                            scope: rule.scope,
                            cwd: rule.cwd,
                            ruleId: rule.id,
                            pattern: rule.pattern,
                            action: rule.action,
                            reason: rule.reason,
                            enabled: next
                        )
                    }

                    RuleEditIconButton(isActive: isEditing) {
                        confirmingDeleteRuleKey = nil
                        toggleEditRule(rule)
                    }

                    if isConfirmingDelete {
                        HStack(spacing: 6) {
                            Text("确认删除？")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(PulsePalette.coral.opacity(0.92))
                                .fixedSize()

                            VigilActionButton(
                                title: "确认删除",
                                icon: "checkmark",
                                tone: .destructive,
                                compact: true
                            ) {
                                confirmingDeleteRuleKey = nil
                                if editingRuleKey == editKey {
                                    resetEditRuleForm()
                                }
                                store.deletePolicyRule(filePath: rule.filePath, ruleId: rule.id)
                                store.showToast("已删除拦截规则")
                            }

                            VigilActionButton(
                                title: "取消",
                                tone: .neutral,
                                compact: true
                            ) {
                                confirmingDeleteRuleKey = nil
                            }
                        }
                    } else {
                        RuleDeleteIconButton {
                            confirmingDeleteRuleKey = editKey
                        }
                    }
                }
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(isEditing ? Color.white.opacity(0.03) : Color.clear)
    }

    // MARK: - Subtab 3: 拦截记录（复用独立导出组件 ApprovalAuditLedgerSectionView）

    private var auditLedgerContent: some View {
        ApprovalAuditLedgerSectionView(
            store: store,
            navigation: navigation,
            onConvertToRule: { prefillDraft in
                selectSubtab(.customRules)
                selectedRuleFilter = .commandGuards
                openAddRuleForm(with: prefillDraft)
            }
        )
    }

    private static func ruleEditKey(for rule: PersistedCommandGuardSummary) -> String {
        "\(rule.filePath)::\(rule.id)"
    }

    private func toggleEditRule(_ rule: PersistedCommandGuardSummary) {
        let key = Self.ruleEditKey(for: rule)
        if editingRuleKey == key {
            resetEditRuleForm()
        } else {
            openEditRule(rule)
        }
    }

    private func openEditRule(_ rule: PersistedCommandGuardSummary) {
        if cachedKnownProjects.isEmpty {
            refreshKnownProjectsSnapshot()
        }
        let key = Self.ruleEditKey(for: rule)
        if isAddingRule {
            isAddingRule = false
            resetAddRuleForm()
        }
        editingRuleKey = key
        editingRule = rule
        editReason = rule.reason
        editPattern = rule.pattern
        editAction = RuleActionOption(rawAction: rule.action)
        editScope = rule.scope == .privateProject ? .privateProject : .global
        let normalizedRuleCwd = rule.cwd.map(Self.normalizedProjectPath).flatMap { $0.isEmpty ? nil : $0 }
        editProjectCwd = rule.scope == .privateProject ? (normalizedRuleCwd ?? cachedDefaultProjectCwd) : cachedDefaultProjectCwd
        editExcludeProjects = rule.normalizedExcludeProjects
        editChipInput = ""
        editTestCommand = ""
        isEditSandboxExpanded = false
        syncChipEditorState(
            for: rule.pattern,
            ruleId: rule.id,
            mode: $editPatternMode,
            chipState: $editChipState,
            advancedNotice: $editAdvancedModeNotice
        )
    }

    private func openAddRuleForm(with draft: PolicyRulePrefillDraft) {
        refreshKnownProjectsSnapshot()
        resetEditRuleForm()
        selectedPresetId = nil
        newPattern = draft.pattern
        newReason = draft.reason
        addAction = RuleActionOption(rawAction: draft.action)
        let normalizedCwd = draft.workspaceCwd.map(Self.normalizedProjectPath).flatMap { $0.isEmpty ? nil : $0 }
        if let normalizedCwd {
            let folderName = URL(fileURLWithPath: normalizedCwd).lastPathComponent
            let option = KnownProjectOption(
                cwd: normalizedCwd,
                name: folderName.isEmpty ? normalizedCwd : folderName
            )
            if !cachedKnownProjects.contains(where: { $0.cwd == normalizedCwd })
                && !customProjects.contains(where: { $0.cwd == normalizedCwd }) {
                customProjects.append(option)
                refreshKnownProjectsSnapshot()
            }
            addProjectCwd = normalizedCwd
        } else {
            addProjectCwd = cachedDefaultProjectCwd
        }
        addScope = (draft.scope == .privateProject && addProjectCwd != nil) ? .privateProject : .global
        addChipInput = ""
        let sample = draft.sampleCommand ?? ""
        addTestCommand = sample
        isAddSandboxExpanded = !sample.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        syncChipEditorState(
            for: draft.pattern,
            ruleId: draft.ruleIdHint,
            mode: $addPatternMode,
            chipState: $addChipState,
            advancedNotice: $addAdvancedModeNotice
        )
        isAddingRule = true
    }

    private func consumeNavigationPolicyHandoff() {
        guard let navigation else { return }
        if let draft = navigation.consumePendingPolicyRuleDraft() {
            pendingInspectArtifactForLoad = nil
            pendingInspectRuleIdForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingDeliveryContractDraftForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            localSubtab = .customRules
            navigation.rulesSubtab = .customRules
            selectedPreGateCategory = .commandGuards
            openAddRuleForm(with: draft)
            navigation.requestScroll(to: "vigil-add-rule-form")
        } else if let artifact = navigation.consumePendingInspectPolicyArtifact() {
            pendingInspectRuleIdForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingDeliveryContractDraftForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            localSubtab = .customRules
            navigation.rulesSubtab = .customRules
            selectedPreGateCategory = .commandGuards
            handleInspectPolicyArtifact(artifact)
        } else if let ruleId = navigation.consumePendingInspectPolicyRuleId() {
            pendingInspectArtifactForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingDeliveryContractDraftForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            localSubtab = .customRules
            navigation.rulesSubtab = .customRules
            selectedPreGateCategory = .commandGuards
            handleInspectPolicyRuleId(ruleId)
        } else if let codeDraft = navigation.consumePendingCodeRuleDraft() {
            pendingInspectArtifactForLoad = nil
            pendingInspectRuleIdForLoad = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingDeliveryContractDraftForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            localSubtab = .customRules
            navigation.rulesSubtab = .customRules
            selectedPreGateCategory = .codeRules
            pendingCodeRuleDraftForSection = codeDraft
            navigation.requestScroll(to: "vigil-add-code-rule-form")
        } else if let codeRuleId = navigation.consumePendingInspectCodeRuleId() {
            pendingInspectArtifactForLoad = nil
            pendingInspectRuleIdForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingDeliveryContractDraftForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            localSubtab = .customRules
            navigation.rulesSubtab = .customRules
            selectedPreGateCategory = .codeRules
            pendingInspectCodeRuleIdForSection = codeRuleId
            navigation.requestScroll(to: "policy-code-rule-\(codeRuleId)")
        } else if let contractDraft = navigation.consumePendingDeliveryContractDraft() {
            pendingInspectArtifactForLoad = nil
            pendingInspectRuleIdForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            localSubtab = .customRules
            navigation.rulesSubtab = .customRules
            selectedPreGateCategory = .deliveryContracts
            pendingDeliveryContractDraftForSection = contractDraft
            navigation.requestScroll(to: "vigil-add-delivery-contract-form")
        } else if let contractId = navigation.consumePendingInspectDeliveryContractId() {
            pendingInspectArtifactForLoad = nil
            pendingInspectRuleIdForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingDeliveryContractDraftForSection = nil
            localSubtab = .customRules
            navigation.rulesSubtab = .customRules
            selectedPreGateCategory = .deliveryContracts
            pendingInspectDeliveryContractIdForSection = contractId
            navigation.requestScroll(to: "policy-delivery-contract-\(contractId)")
        }
    }

    private func handleInspectPolicyArtifact(_ artifact: ManagedArtifactItem) {
        if let matchedUserRule = PolicyRuleArtifactMatcher.matchRule(for: artifact, in: userRules) {
            pendingInspectArtifactForLoad = nil
            openEditRule(matchedUserRule)
            navigation?.requestScroll(to: "policy-rule-\(matchedUserRule.id)")
        } else if let matchedRepoRule = PolicyRuleArtifactMatcher.matchRule(for: artifact, in: repoRules) {
            pendingInspectArtifactForLoad = nil
            isRepoRulesExpanded = true
            navigation?.requestScroll(to: "policy-rule-\(matchedRepoRule.id)")
        } else if persistedRules.isEmpty {
            pendingInspectArtifactForLoad = artifact
            navigation?.requestScroll(to: "user-rules-section")
        } else {
            pendingInspectArtifactForLoad = nil
            navigation?.requestScroll(to: "user-rules-section")
        }
    }

    private static func isHighlightableRulesAnchor(_ targetId: String) -> Bool {
        targetId == SettingsNavigationModel.autoGuardDangerousCommandAnchorId
            || targetId == SettingsNavigationModel.autoGuardGitPushReleaseAnchorId
            || targetId == SettingsNavigationModel.autoGuardHeadlessGitAnchorId
            || targetId == SettingsNavigationModel.autoGuardSecretAnchorId
            || targetId == SettingsNavigationModel.autoGuardImmuneAnchorId
            || targetId.hasPrefix("policy-rule-")
    }

    private func triggerAnchorHighlight(_ targetId: String) {
        highlightClearTask?.cancel()
        if reduceMotion {
            highlightedAnchorId = targetId
        } else {
            withAnimation(VigilSettingsMotion.stateChange) {
                highlightedAnchorId = targetId
            }
        }
        highlightClearTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled, highlightedAnchorId == targetId else { return }
            if reduceMotion {
                highlightedAnchorId = nil
            } else {
                withAnimation(VigilSettingsMotion.stateChange) {
                    highlightedAnchorId = nil
                }
            }
        }
    }

    @ViewBuilder
    private func anchorHighlightOverlay(for anchorId: String, tint: Color) -> some View {
        if highlightedAnchorId == anchorId {
            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                .stroke(tint.opacity(0.68), lineWidth: 1.5)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(tint.opacity(0.08))
                )
                .allowsHitTesting(false)
        }
    }

    private func handleInspectPolicyRuleId(_ ruleId: String) {
        if let matchedUserRule = userRules.first(where: { $0.id == ruleId }) {
            pendingInspectRuleIdForLoad = nil
            openEditRule(matchedUserRule)
            let anchorId = "policy-rule-\(matchedUserRule.id)"
            triggerAnchorHighlight(anchorId)
            navigation?.requestScroll(to: anchorId)
        } else if let matchedRepoRule = repoRules.first(where: { $0.id == ruleId }) {
            pendingInspectRuleIdForLoad = nil
            isRepoRulesExpanded = true
            let anchorId = "policy-rule-\(matchedRepoRule.id)"
            triggerAnchorHighlight(anchorId)
            navigation?.requestScroll(to: anchorId)
        } else if persistedRules.isEmpty {
            pendingInspectRuleIdForLoad = ruleId
            navigation?.requestScroll(to: "user-rules-section")
        } else {
            pendingInspectRuleIdForLoad = nil
            navigation?.requestScroll(to: "user-rules-section")
        }
    }

    private func resetEditRuleForm() {
        editingRuleKey = nil
        editingRule = nil
        editPattern = ""
        editReason = ""
        editAction = .confirm
        editScope = .global
        editProjectCwd = nil
        editExcludeProjects = []
        editPatternMode = .visualChips
        editChipState = CommandGuardPatternHelper.ParsedChipState(options: [], selectedIds: [])
        editChipInput = ""
        editTestCommand = ""
        isEditSandboxExpanded = false
        editAdvancedModeNotice = false
    }

    private func resetAddRuleForm() {
        selectedPresetId = nil
        newPattern = ""
        newReason = ""
        addAction = .confirm
        addScope = .global
        addProjectCwd = nil
        addExcludeProjects = []
        addPatternMode = .visualChips
        addChipState = CommandGuardPatternHelper.ParsedChipState(options: [], selectedIds: [])
        addChipInput = ""
        addTestCommand = ""
        isAddSandboxExpanded = false
        addAdvancedModeNotice = false
    }

    private func syncChipEditorState(
        for pattern: String,
        ruleId: String?,
        mode: Binding<RulePatternEditorMode>,
        chipState: Binding<CommandGuardPatternHelper.ParsedChipState>,
        advancedNotice: Binding<Bool>
    ) {
        if let parsed = CommandGuardPatternHelper.parseToChips(pattern: pattern, ruleId: ruleId) {
            chipState.wrappedValue = parsed
            mode.wrappedValue = .visualChips
            advancedNotice.wrappedValue = false
        } else {
            chipState.wrappedValue = CommandGuardPatternHelper.ParsedChipState(options: [], selectedIds: [])
            mode.wrappedValue = .advancedRegex
            advancedNotice.wrappedValue = false
        }
    }

    private func commitChipInput(
        chipInput: Binding<String>,
        chipState: Binding<CommandGuardPatternHelper.ParsedChipState>,
        pattern: Binding<String>
    ) {
        let rawParts = chipInput.wrappedValue
            .replacingOccurrences(of: "，", with: ",")
            .split(separator: ",")
            .map { String($0) }

        var options = chipState.wrappedValue.options
        var selectedIds = chipState.wrappedValue.selectedIds
        var addedAny = false

        for rawPart in rawParts {
            let tokens = rawPart
                .components(separatedBy: .whitespacesAndNewlines)
                .filter { !$0.isEmpty }
            guard !tokens.isEmpty else { continue }
            let normalizedLabel = tokens.joined(separator: " ")
            let frag = CommandGuardPatternHelper.compileFragment(forPlainPhrase: normalizedLabel)
            guard !frag.isEmpty else { continue }

            if let existing = options.first(where: {
                $0.regexFragment == frag || $0.label.caseInsensitiveCompare(normalizedLabel) == .orderedSame
            }) {
                selectedIds.insert(existing.id)
                addedAny = true
            } else {
                let option = CommandGuardPatternHelper.CommandChipOption(
                    id: "custom:\(frag)",
                    label: normalizedLabel,
                    regexFragment: frag,
                    isPreset: false
                )
                options.append(option)
                selectedIds.insert(option.id)
                addedAny = true
            }
        }

        if addedAny {
            let updated = CommandGuardPatternHelper.ParsedChipState(
                options: options,
                selectedIds: selectedIds
            )
            chipState.wrappedValue = updated
            pattern.wrappedValue = CommandGuardPatternHelper.compilePattern(from: updated)
        }
        chipInput.wrappedValue = ""
    }

    private func pickProjectDirectory(
        initialPath: String? = nil,
        onSelect: (KnownProjectOption) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "选择项目目录"
        panel.message = "选择该规则生效的项目仓库文件夹"
        if let initialPath, !initialPath.isEmpty {
            panel.directoryURL = URL(fileURLWithPath: initialPath, isDirectory: true)
        }
        if panel.runModal() == .OK, let url = panel.url {
            let normalized = Self.normalizedProjectPath(url.path)
            guard !normalized.isEmpty else { return }
            let name = url.lastPathComponent.isEmpty ? normalized : url.lastPathComponent
            let option = KnownProjectOption(cwd: normalized, name: name)
            if !customProjects.contains(where: { $0.cwd == normalized }) {
                customProjects.append(option)
                refreshKnownProjectsSnapshot()
            }
            onSelect(option)
        }
    }

    private static func normalizedProjectPath(_ rawPath: String) -> String {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let expanded = (trimmed as NSString).expandingTildeInPath
        let standardized = URL(fileURLWithPath: expanded).standardizedFileURL.path
        if standardized.count > 1 && standardized.hasSuffix("/") {
            return String(standardized.dropLast())
        }
        return standardized
    }

    private static func resolvedTargetCwd(_ selected: String?, fallback: String?) -> String? {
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

    private func openGlobalRulesFile() {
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
            if let data = "{\n  \"commandGuards\": []\n}\n".data(using: .utf8) {
                try? data.write(to: fileURL, options: .atomic)
            }
        }
        AgentInstructionFileResolver.openFileURL(fileURL)
    }

    private static func ruleActionMeta(_ rawAction: String) -> (title: String, tint: Color) {
        switch rawAction.lowercased() {
        case "deny":
            return ("直接拦截", PulsePalette.coral)
        case "allow":
            return ("放行", PulsePalette.emerald)
        default:
            return ("弹窗确认", PulsePalette.amber)
        }
    }

    fileprivate static func riskMeta(_ risk: ApprovalRiskLevel) -> (title: String, tint: Color) {
        switch risk {
        case .high:
            return ("高危", PulsePalette.coral)
        case .medium:
            return ("中危", PulsePalette.amber)
        case .low:
            return ("低危", PulsePalette.emerald)
        }
    }

    fileprivate static func outcomeColor(_ outcome: ApprovalAuditOutcome) -> Color {
        switch outcome {
        case .allow:
            return PulsePalette.emerald
        case .alwaysAllow, .autoAllow:
            return PulsePalette.sky
        case .deny, .denyAndRule, .policyBlock:
            return PulsePalette.coral
        case .policyConfirm:
            return PulsePalette.amber
        case .fallbackNative, .timeout:
            return Color.white.opacity(0.42)
        }
    }

    fileprivate static func auditDetailLine(for record: ApprovalAuditRecord) -> String {
        var parts: [String] = []
        let agent = AgentBrand.displayName(for: record.agentType)
        if !agent.isEmpty {
            parts.append(agent)
        }
        let project = record.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !project.isEmpty {
            parts.append(project)
        }
        if let rawCommand = record.command?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawCommand.isEmpty {
            let singleLine = rawCommand
                .components(separatedBy: .whitespacesAndNewlines)
                .filter { !$0.isEmpty }
                .joined(separator: " ")
            let clipped = singleLine.count > 64 ? String(singleLine.prefix(64)) + "…" : singleLine
            parts.append(clipped)
        } else if let matched = record.matchedPattern?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !matched.isEmpty {
            parts.append(matched)
        }
        return parts.joined(separator: " · ")
    }

    fileprivate static func relativeTimeLabel(for rawTs: Double, now: Date = Date()) -> String {
        guard rawTs > 0, rawTs.isFinite else { return "" }
        let tsMs = rawTs < 100_000_000_000 ? rawTs * 1000 : rawTs
        let deltaSeconds = max(0, Int((now.timeIntervalSince1970 * 1000 - tsMs) / 1000))
        if deltaSeconds < 60 { return "刚刚" }
        if deltaSeconds < 3600 { return "\(deltaSeconds / 60) 分钟前" }
        if deltaSeconds < 86400 { return "\(deltaSeconds / 3600) 小时前" }
        return "\(deltaSeconds / 86400) 天前"
    }
}

// MARK: - 独立导出组件：拦截记录分页账本（供 Page 4 审计与成效中心直接嵌入）

struct ApprovalAuditLedgerSectionView: View {
    let store: PulseStore
    let navigation: SettingsNavigationModel?
    fileprivate let onConvertToRule: ((PolicyRulePrefillDraft) -> Void)?

    @State private var sourceFilter: ApprovalAuditSourceFilter = .all
    @State private var riskFilter: ApprovalAuditRiskFilter = .all
    @State private var outcomeFilter: ApprovalAuditOutcomeFilter = .all
    @State private var auditPageIndex: Int = 0
    @State private var expandedAuditRecordIds: Set<String> = []
    @State private var isFacetPopoverPresented = false

    private static let outcomeOrder: [ApprovalAuditOutcomeFilter] = [
        .all,
        .denyOrBlock,
        .allow,
        .timeout,
    ]

    init(store: PulseStore, navigation: SettingsNavigationModel? = nil) {
        self.store = store
        self.navigation = navigation
        self.onConvertToRule = nil
    }

    fileprivate init(
        store: PulseStore,
        navigation: SettingsNavigationModel? = nil,
        onConvertToRule: ((PolicyRulePrefillDraft) -> Void)?
    ) {
        self.store = store
        self.navigation = navigation
        self.onConvertToRule = onConvertToRule
    }

    private var persistedRules: [PersistedCommandGuardSummary] {
        store.approvalAudit.persistedRules
    }

    private var filteredRecords: [ApprovalAuditRecord] {
        ApprovalAuditFilter.filter(
            records: store.approvalAudit.records,
            riskFilter: riskFilter,
            outcomeFilter: outcomeFilter,
            sourceFilter: sourceFilter
        )
    }

    private var activeFacetCount: Int {
        (sourceFilter == .all ? 0 : 1) + (riskFilter == .all ? 0 : 1)
    }

    private func outcomePillTitle(_ option: ApprovalAuditOutcomeFilter) -> String {
        switch option {
        case .all: return "全部"
        case .denyOrBlock: return "已拦截"
        case .allow: return "已放行"
        case .timeout: return "超时"
        }
    }

    private func outcomeDotColor(_ option: ApprovalAuditOutcomeFilter) -> Color? {
        switch option {
        case .all: return nil
        case .allow: return PulsePalette.emerald
        case .denyOrBlock: return PulsePalette.coral
        case .timeout: return Color.white.opacity(0.42)
        }
    }

    private func riskDotColor(_ option: ApprovalAuditRiskFilter) -> Color? {
        switch option {
        case .all: return nil
        case .high: return PulsePalette.coral
        case .medium: return PulsePalette.amber
        case .low: return PulsePalette.emerald
        }
    }

    private func navigateToRule(for record: ApprovalAuditRecord, rulesById: [String: [PersistedCommandGuardSummary]]) {
        if let matchedRule = RulesAndAuditView.matchedPersistedCommandRule(for: record, rulesById: rulesById) {
            navigation?.selectRulesSubtab(.customRules)
            navigation?.requestScroll(to: "policy-rule-\(matchedRule.id)")
            return
        }
        if let autoAnchor = RulesAndAuditView.autoGuardAnchorId(for: record) {
            navigation?.selectRulesSubtab(.autoGuards)
            navigation?.requestScroll(to: autoAnchor)
            return
        }
        navigation?.selectRulesSubtab(.customRules)
    }

    var body: some View {
        let totalCount = store.approvalAudit.records.count
        let records = filteredRecords
        let page = RulesAndAuditView.auditPageSlice(records: records, pageIndex: auditPageIndex)
        let rulesById = Dictionary(grouping: persistedRules, by: \.id)

        VigilSettingsSection("最近拦截记录", isFirst: true) {
            if totalCount == 0 {
                HStack(alignment: .center, spacing: 12) {
                    Image(systemName: "checkmark.shield")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .frame(width: 24, height: 24)

                    Text("暂无确认或拦截记录")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    VigilActionButton(
                        title: "刷新",
                        icon: "arrow.clockwise",
                        tone: .neutral,
                        compact: true
                    ) {
                        store.refreshApprovalAudit()
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
            } else {
                HStack(alignment: .center, spacing: 8) {
                    HStack(spacing: 4) {
                        ForEach(Self.outcomeOrder, id: \.self) { option in
                            VigilFilterPill(
                                title: outcomePillTitle(option),
                                dotColor: outcomeDotColor(option),
                                isSelected: option == outcomeFilter
                            ) {
                                outcomeFilter = option
                                auditPageIndex = 0
                            }
                        }
                    }

                    Button {
                        isFacetPopoverPresented.toggle()
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "line.3.horizontal.decrease")
                                .font(VigilSettingsTypography.captionMedium)
                            Text(activeFacetCount > 0 ? "来源/风险 (\(activeFacetCount))" : "来源/风险")
                                .font(activeFacetCount > 0 ? VigilSettingsTypography.captionStrong : VigilSettingsTypography.captionMedium)
                                .lineLimit(1)
                        }
                        .foregroundStyle(
                            activeFacetCount > 0
                                ? PulsePalette.sky
                                : VigilSettingsTheme.rowDescription
                        )
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .frame(minHeight: 24)
                        .background(
                            Capsule(style: .continuous)
                                .fill(activeFacetCount > 0 ? PulsePalette.sky.opacity(0.14) : Color.white.opacity(0.05))
                                .overlay(
                                    Capsule(style: .continuous)
                                        .stroke(activeFacetCount > 0 ? PulsePalette.sky.opacity(0.28) : Color.clear, lineWidth: 1)
                                )
                        )
                    }
                    .buttonStyle(.plain)
                    .focusable(false)
                    .focusEffectDisabled()
                    .popover(isPresented: $isFacetPopoverPresented, arrowEdge: .bottom) {
                        facetPopoverContent
                            .presentationBackground(VigilSettingsTheme.popoverBackground)
                    }

                    Spacer(minLength: 8)

                    Text("\(records.count)/\(totalCount) 条")
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .fixedSize()

                    VigilActionButton(
                        title: "刷新",
                        icon: "arrow.clockwise",
                        tone: .neutral,
                        compact: true
                    ) {
                        store.refreshApprovalAudit()
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)

                VigilSettingsDivider()

                if records.isEmpty {
                    HStack(spacing: 10) {
                        Text("当前筛选条件下没有匹配记录。")
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .fixedSize(horizontal: false, vertical: true)

                        Spacer(minLength: 8)

                        VigilActionButton(title: "重置筛选", tone: .neutral, compact: true) {
                            sourceFilter = .all
                            riskFilter = .all
                            outcomeFilter = .all
                            auditPageIndex = 0
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                } else {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(page.items.enumerated()), id: \.element.id) { index, record in
                            if index > 0 {
                                VigilSettingsDivider()
                            }
                            auditRecordRow(record, rulesById: rulesById)
                        }

                        if page.totalPages > 1 {
                            VigilSettingsDivider()

                            HStack(spacing: 10) {
                                Text("第 \(page.rangeStart)–\(page.rangeEnd) 条，共 \(records.count) 条")
                                    .font(VigilSettingsTypography.caption)
                                    .monospacedDigit()
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                    .fixedSize()

                                Spacer(minLength: 8)

                                let canGoPrev = page.clampedPage > 0
                                let canGoNext = page.clampedPage + 1 < page.totalPages

                                VigilActionButton(title: "上一页", tone: .neutral, compact: true) {
                                    guard canGoPrev else { return }
                                    auditPageIndex = max(0, page.clampedPage - 1)
                                }
                                .disabled(!canGoPrev)
                                .opacity(canGoPrev ? 1.0 : 0.42)

                                Text("\(page.clampedPage + 1) / \(page.totalPages)")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .monospacedDigit()
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                    .frame(minWidth: 44)

                                VigilActionButton(title: "下一页", tone: .neutral, compact: true) {
                                    guard canGoNext else { return }
                                    auditPageIndex = min(page.totalPages - 1, page.clampedPage + 1)
                                }
                                .disabled(!canGoNext)
                                .opacity(canGoNext ? 1.0 : 0.42)
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 10)
                        }
                    }
                }
            }
        }
        .onAppear {
            if store.approvalAudit.records.isEmpty {
                store.refreshApprovalAudit()
            }
        }
    }

    private var facetPopoverContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 6) {
                Text("来源")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.metaText)

                HStack(spacing: 4) {
                    ForEach(ApprovalAuditSourceFilter.allCases, id: \.self) { option in
                        VigilFilterPill(
                            title: option.title,
                            isSelected: option == sourceFilter
                        ) {
                            sourceFilter = option
                            auditPageIndex = 0
                        }
                    }
                }
            }

            VigilSettingsDivider()

            VStack(alignment: .leading, spacing: 6) {
                Text("风险级别")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.metaText)

                HStack(spacing: 4) {
                    ForEach(ApprovalAuditRiskFilter.allCases, id: \.self) { option in
                        VigilFilterPill(
                            title: option.title,
                            dotColor: riskDotColor(option),
                            isSelected: option == riskFilter
                        ) {
                            riskFilter = option
                            auditPageIndex = 0
                        }
                    }
                }
            }

            if activeFacetCount > 0 {
                VigilSettingsDivider()
                HStack {
                    Spacer(minLength: 0)
                    VigilGhostLinkButton(title: "清空筛选", icon: "xmark", tint: PulsePalette.sky) {
                        sourceFilter = .all
                        riskFilter = .all
                        auditPageIndex = 0
                    }
                }
            }
        }
        .padding(12)
    }

    private func auditRecordRow(
        _ record: ApprovalAuditRecord,
        rulesById: [String: [PersistedCommandGuardSummary]]
    ) -> some View {
        let isEfficiencyGuard = (record.ruleId ?? "").hasPrefix("efficiency_")
        let riskMeta = RulesAndAuditView.riskMeta(record.riskLevel)
        let outcomeColor = isEfficiencyGuard ? PulsePalette.amber : RulesAndAuditView.outcomeColor(record.outcome)
        let outcomeTitle = isEfficiencyGuard && record.outcome == .policyBlock ? "省流拦截" : record.outcome.label
        let isVigilRule = ApprovalAuditFilter.source(for: record) == .vigilPolicy
        let diffBadge = RulesAndAuditView.auditDiffBadge(for: record)
        let trimmedCwd = record.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedCommand = (record.command ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedReason = (record.reason ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedRuleLabel = (record.policyRuleLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedRuleId = (record.ruleId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let matchedCustomRule = RulesAndAuditView.matchedPersistedCommandRule(for: record, rulesById: rulesById)
        let hasExpandableDetails = !trimmedCommand.isEmpty || !trimmedReason.isEmpty || !trimmedCwd.isEmpty || matchedCustomRule != nil
        let isExpanded = hasExpandableDetails && expandedAuditRecordIds.contains(record.id)
        let matchedAutoGuardAnchor = (isExpanded && matchedCustomRule == nil) ? RulesAndAuditView.autoGuardAnchorId(for: record) : nil

        return VStack(alignment: .leading, spacing: isExpanded ? 8 : 4) {
            HStack(spacing: 8) {
                Button {
                    guard hasExpandableDetails else { return }
                    if isExpanded {
                        expandedAuditRecordIds.remove(record.id)
                    } else {
                        expandedAuditRecordIds.insert(record.id)
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            Circle()
                                .fill(outcomeColor)
                                .frame(width: 6, height: 6)

                            Text(isEfficiencyGuard ? "省流拦截" : (isVigilRule ? "Vigil 规则" : "工具原生确认"))
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                                .fixedSize()

                            Text(record.headline.isEmpty ? record.toolName : record.headline)
                                .font(VigilSettingsTypography.controlStrong)
                                .foregroundStyle(VigilSettingsTheme.rowTitle)
                                .lineLimit(1)
                                .truncationMode(.tail)

                            if !isEfficiencyGuard {
                                VigilSoftTag(title: riskMeta.title, tint: riskMeta.tint, fillOpacity: 0.14)
                            }
                            VigilSoftTag(title: outcomeTitle, tint: outcomeColor, fillOpacity: 0.14)
                            if let diffBadge {
                                VigilSoftTag(title: diffBadge.title, tint: diffBadge.tint, fillOpacity: 0.14)
                            }

                            Spacer(minLength: 8)

                            Text(RulesAndAuditView.relativeTimeLabel(for: record.ts))
                                .font(VigilSettingsTypography.caption)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.metaText)
                                .lineLimit(1)

                            if hasExpandableDetails {
                                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                    .font(VigilSettingsTypography.captionStrong)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                    .frame(width: 12)
                            }
                        }

                        let fullDetail = RulesAndAuditView.auditDetailLine(for: record)
                        let helpText = trimmedCommand.isEmpty
                            ? fullDetail
                            : (trimmedReason.isEmpty ? trimmedCommand : "\(trimmedCommand)\n原因：\(trimmedReason)")
                        Text(fullDetail)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .help(helpText)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focusable(false)
                .focusEffectDisabled()
                .disabled(!hasExpandableDetails)

                if let rowActionKind = RulesAndAuditView.auditRecordRowActionKind(for: record) {
                    switch rowActionKind {
                    case .viewRules:
                        VigilGhostLinkButton(
                            title: "查看规则",
                            icon: "slider.horizontal.3",
                            tint: VigilSettingsTheme.metaText
                        ) {
                            navigateToRule(for: record, rulesById: rulesById)
                        }
                        .help("该操作由 Vigil 规则触发，点击直达对应规则查看、停用或删除")
                    case .convertToRule:
                        VigilGhostLinkButton(title: "转为规则", icon: "plus", tint: PulsePalette.sky) {
                            guard let prefillDraft = PolicyRulePrefillBuilder.fromAuditRecord(record) else {
                                store.showToast("未能从该记录生成规则草稿")
                                return
                            }
                            if let onConvertToRule {
                                onConvertToRule(prefillDraft)
                            } else {
                                navigation?.openPolicyRuleDraft(prefillDraft)
                            }
                        }
                        .help("根据这条记录快速创建拦截规则")
                    }
                }
            }

            if isExpanded {
                VStack(alignment: .leading, spacing: 8) {
                    if !trimmedCwd.isEmpty || !trimmedRuleLabel.isEmpty || !trimmedRuleId.isEmpty {
                        HStack(alignment: .center, spacing: 12) {
                            if !trimmedCwd.isEmpty {
                                HStack(spacing: 4) {
                                    Text("目录")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .foregroundStyle(VigilSettingsTheme.metaText)
                                    Text(trimmedCwd)
                                        .font(VigilSettingsTypography.code)
                                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                        .textSelection(.enabled)
                                }
                            }
                            if !trimmedRuleLabel.isEmpty || !trimmedRuleId.isEmpty {
                                let ruleSummary = !trimmedRuleLabel.isEmpty ? trimmedRuleLabel : trimmedRuleId
                                HStack(spacing: 4) {
                                    Text("规则")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .foregroundStyle(VigilSettingsTheme.metaText)
                                    Text(ruleSummary)
                                        .font(VigilSettingsTypography.code)
                                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                        .textSelection(.enabled)
                                }
                            }
                            Spacer(minLength: 0)
                            if let matchedCustomRule,
                               matchedCustomRule.scope != .repo,
                               (matchedCustomRule.scope == .global || !(matchedCustomRule.cwd?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true))
                            {
                                Button {
                                    let nextEnabled = !matchedCustomRule.enabled
                                    store.upsertPolicyRule(
                                        scope: matchedCustomRule.scope,
                                        cwd: matchedCustomRule.cwd,
                                        ruleId: matchedCustomRule.id,
                                        pattern: matchedCustomRule.pattern,
                                        action: matchedCustomRule.action,
                                        reason: matchedCustomRule.reason,
                                        enabled: nextEnabled
                                    )
                                    store.showToast(nextEnabled ? "已重新启用规则" : "已停用规则")
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: matchedCustomRule.enabled ? "pause.circle" : "play.circle")
                                            .font(VigilSettingsTypography.captionMedium)
                                        Text(matchedCustomRule.enabled ? "停用此规则" : "重新启用")
                                            .font(VigilSettingsTypography.captionMedium)
                                    }
                                    .foregroundStyle(matchedCustomRule.enabled ? PulsePalette.coral : PulsePalette.sky)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(
                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                            .fill((matchedCustomRule.enabled ? PulsePalette.coral : PulsePalette.sky).opacity(0.12))
                                    )
                                }
                                .buttonStyle(.plain)
                                .focusable(false)
                                .focusEffectDisabled()
                                .help(matchedCustomRule.enabled ? "停用后不再拦截此类命令，可随时在「自定义规则」重新启用或删除" : "重新启用该自定义命令规则")
                            } else if matchedAutoGuardAnchor != nil {
                                Button {
                                    navigateToRule(for: record, rulesById: rulesById)
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: "slider.horizontal.3")
                                            .font(VigilSettingsTypography.captionMedium)
                                        Text("去自动护栏关闭")
                                            .font(VigilSettingsTypography.captionMedium)
                                    }
                                    .foregroundStyle(PulsePalette.sky)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(
                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                            .fill(PulsePalette.sky.opacity(0.12))
                                    )
                                }
                                .buttonStyle(.plain)
                                .focusable(false)
                                .focusEffectDisabled()
                            }
                        }

                        if let matchedCustomRule {
                            let ruleReason = matchedCustomRule.reason.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !ruleReason.isEmpty {
                                HStack(alignment: .top, spacing: 6) {
                                    Text(matchedCustomRule.enabled ? "命中原因" : "规则已停用")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .foregroundStyle(matchedCustomRule.enabled ? VigilSettingsTheme.metaText : PulsePalette.amber)
                                        .fixedSize()
                                    Text(ruleReason)
                                        .font(VigilSettingsTypography.caption)
                                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                                        .textSelection(.enabled)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }
                    }

                    if !trimmedCommand.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 8) {
                                Text("完整命令")
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                                Spacer(minLength: 8)
                                Button {
                                    NSPasteboard.general.clearContents()
                                    NSPasteboard.general.setString(trimmedCommand, forType: .string)
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: "doc.on.doc")
                                            .font(VigilSettingsTypography.captionMedium)
                                        Text("复制命令")
                                            .font(VigilSettingsTypography.captionMedium)
                                    }
                                    .foregroundStyle(PulsePalette.sky)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(
                                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                            .fill(PulsePalette.sky.opacity(0.12))
                                    )
                                }
                                .buttonStyle(.plain)
                                .focusable(false)
                                .focusEffectDisabled()
                            }

                            ScrollView(.vertical, showsIndicators: true) {
                                Text(trimmedCommand)
                                    .font(VigilSettingsTypography.code)
                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .frame(maxHeight: 140)
                        }
                    }

                    if !trimmedReason.isEmpty {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("原因 / 反馈")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                            Text(trimmedReason)
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.rowDescription)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(VigilSettingsTheme.insetSurface)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(VigilSettingsTheme.groupBorder, lineWidth: 1)
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }
}

struct VigilFlowChipLayout: Layout {
    var spacing: CGFloat = 6
    var lineSpacing: CGFloat = 6

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var rowWidth: CGFloat = 0
        var rowHeight: CGFloat = 0
        var totalHeight: CGFloat = 0
        var maxUsedWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if rowWidth > 0 && rowWidth + spacing + size.width > maxWidth {
                totalHeight += rowHeight + lineSpacing
                maxUsedWidth = max(maxUsedWidth, rowWidth)
                rowWidth = size.width
                rowHeight = size.height
            } else {
                rowWidth = rowWidth > 0 ? (rowWidth + spacing + size.width) : size.width
                rowHeight = max(rowHeight, size.height)
            }
        }

        totalHeight += rowHeight
        maxUsedWidth = max(maxUsedWidth, rowWidth)
        return CGSize(
            width: maxWidth.isFinite ? maxWidth : maxUsedWidth,
            height: totalHeight
        )
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) {
        var cursorX = bounds.minX
        var cursorY = bounds.minY
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if cursorX > bounds.minX && cursorX + size.width > bounds.maxX {
                cursorX = bounds.minX
                cursorY += rowHeight + lineSpacing
                rowHeight = 0
            }
            subview.place(
                at: CGPoint(x: cursorX, y: cursorY),
                anchor: .topLeading,
                proposal: ProposedViewSize(size)
            )
            cursorX += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}

struct RuleEditIconButton: View {
    let isActive: Bool
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: "pencil")
                .font(VigilSettingsTypography.control)
                .foregroundStyle(
                    (isActive || isHovered)
                        ? PulsePalette.sky
                        : Color.white.opacity(0.42)
                )
                .frame(width: 28, height: 28)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(
                            isActive
                                ? PulsePalette.sky.opacity(0.18)
                                : (isHovered ? PulsePalette.sky.opacity(0.14) : Color.white.opacity(0.04))
                        )
                )
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .stroke(
                            isActive ? PulsePalette.sky.opacity(0.36) : Color.clear,
                            lineWidth: 1
                        )
                )
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { isHovered = $0 }
        .help("编辑此规则")
        .accessibilityLabel(isActive ? "收起编辑此规则" : "编辑此规则")
    }
}

struct RuleDeleteIconButton: View {
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: "trash")
                .font(VigilSettingsTypography.control)
                .foregroundStyle(
                    isHovered
                        ? PulsePalette.coral
                        : Color.white.opacity(0.42)
                )
                .frame(width: 28, height: 28)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                        .fill(
                            isHovered
                                ? PulsePalette.coral.opacity(0.14)
                                : Color.white.opacity(0.04)
                        )
                )
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { isHovered = $0 }
        .help("删除此规则")
    }
}

enum HookHealthDisplayHelper {
    enum HookCoexistenceLevel: Equatable, Sendable {
        case broken
        case approvalOverlap
        case serialInfo
    }

    static func coexistenceLevel(for issue: ThirdPartyHookIssue) -> HookCoexistenceLevel {
        if issue.isBrokenBinary {
            return .broken
        }
        var allEvents: [String] = issue.entries.map(\.eventName)
        if let fallbackEvents = issue.events {
            allEvents.append(contentsOf: fallbackEvents)
        }
        let hasApprovalOverlap = allEvents.contains { rawEvent in
            let lower = rawEvent.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return lower == "permissionrequest" || lower == "askuserquestion"
        }
        return hasApprovalOverlap ? .approvalOverlap : .serialInfo
    }

    static func coexistingPillTitle(for level: HookCoexistenceLevel) -> String {
        switch level {
        case .broken:
            return "程序已失效"
        case .approvalOverlap:
            return "可能重复弹窗"
        case .serialInfo:
            return "正常并存"
        }
    }

    static func coexistingDescription(for issue: ThirdPartyHookIssue) -> String {
        let level = coexistenceLevel(for: issue)
        switch level {
        case .broken:
            return "目标程序已不存在，会阻断工具调用，建议删除对应配置条目。"
        case .approvalOverlap:
            let events = uniqueEventNames(for: issue)
            let eventsText = events.isEmpty ? "授权事件" : events.joined(separator: "、")
            return "与 Vigil 同挂在 \(eventsText)，请求授权时会同时触发，可能出现重复审批弹窗或互相抢占。"
        case .serialInfo:
            let events = uniqueEventNames(for: issue)
            let eventsText = events.isEmpty ? "工具调用前事件" : events.joined(separator: "、")
            let matchers = uniqueMatcherTokens(for: issue)
            if !matchers.isEmpty {
                let matchersText = matchers.joined(separator: "、")
                return "与 Vigil 同挂在 \(eventsText)（仅作用于 \(matchersText)），调用前按顺序执行，并非报错；若它只做上下文增强或代码检查，可安心保留。"
            }
            return "与 Vigil 同挂在 \(eventsText)（全部工具），调用前按顺序执行，并非报错；只有当它也弹审批或拦截同类命令时才需要排查。"
        }
    }

    private static func uniqueEventNames(for issue: ThirdPartyHookIssue) -> [String] {
        var seen: Set<String> = []
        var result: [String] = []
        let candidates: [String] = if !issue.entries.isEmpty {
            issue.entries.map(\.eventName)
        } else {
            issue.events ?? []
        }
        for raw in candidates {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            result.append(trimmed)
        }
        return result
    }

    private static func uniqueMatcherTokens(for issue: ThirdPartyHookIssue) -> [String] {
        var seen: Set<String> = []
        var result: [String] = []
        for entry in issue.entries {
            guard let rawMatcher = entry.matcher?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawMatcher.isEmpty else { continue }
            for token in rawMatcher.split(separator: "|") {
                let cleaned = token.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !cleaned.isEmpty, seen.insert(cleaned).inserted else { continue }
                result.append(cleaned)
            }
        }
        return result
    }

    static func lineRangeLabel(line: Int?, endLine: Int?) -> String? {
        guard let line, line > 0 else { return nil }
        if let endLine, endLine > line {
            return "L\(line)-L\(endLine)"
        }
        return "L\(line)"
    }

    static func locationSummary(for issue: ThirdPartyHookIssue) -> String? {
        if !issue.entries.isEmpty {
            let first = issue.entries[0]
            let lineLabel = lineRangeLabel(line: first.line, endLine: first.endLine)
            if issue.entries.count == 1 {
                if let lineLabel {
                    return "\(first.eventName) · \(lineLabel)"
                }
                return first.eventName
            }
            if let lineLabel {
                return "\(first.eventName) 等 \(issue.entries.count) 处 · \(lineLabel)"
            }
            return "\(first.eventName) 等 \(issue.entries.count) 处"
        }

        if let events = issue.events?.filter({ !$0.isEmpty }), !events.isEmpty {
            if events.count == 1 {
                return events[0]
            }
            return "\(events[0]) 等 \(events.count) 个事件"
        }

        return nil
    }

    static func buildAgentPrompt(
        sourceName: String,
        configPath: String?,
        issue: ThirdPartyHookIssue
    ) -> String {
        let resolvedPath = [configPath, issue.configPath]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty } ?? "未提供配置文件路径"
        let kindLabel = issue.isBrokenBinary ? "程序已失效（broken_binary）" : "并存 Hook 提示（coexisting_hook）"

        var lines: [String] = [
            "请帮我检查以下 AI 工具 Hook 配置问题，并在确认后再做精准修改：",
            "- 工具：\(sourceName)",
            "- Hook 名称：\(issue.name)",
            "- 问题类型：\(kindLabel)",
            "- 配置文件：\(resolvedPath)",
        ]

        if let missingPath = issue.missingPath?.trimmingCharacters(in: .whitespacesAndNewlines),
           !missingPath.isEmpty {
            lines.append("- 缺失可执行文件：\(missingPath)")
        }

        if !issue.entries.isEmpty {
            lines.append("- 命中条目：")
            for (index, entry) in issue.entries.enumerated() {
                let lineText = lineRangeLabel(line: entry.line, endLine: entry.endLine) ?? "未知行号"
                var header = "  \(index + 1). 事件 \(entry.eventName)（\(lineText)）· JSON 路径：\(entry.jsonPath)"
                if let matcher = entry.matcher?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !matcher.isEmpty {
                    header += " · matcher: \(matcher)"
                }
                lines.append(header)
                lines.append("     command：\(entry.command)")
                lines.append("     JSON 片段：")
                lines.append("```json")
                lines.append(entry.snippet)
                lines.append("```")
            }
        } else if let events = issue.events, !events.isEmpty {
            lines.append("- 涉及事件：\(events.joined(separator: ", "))")
        }

        lines.append("")
        lines.append("请完成以下两步：")
        lines.append("1. 解读该 Hook 的用途，结合当前状态说明是否安全可删或建议保留；")
        lines.append("2. 在征得我确认后，仅删除或修复上述列出的条目，务必保留同文件内的其他配置与 Vigil 自身的 Hook 条目。")
        return lines.joined(separator: "\n")
    }
}
