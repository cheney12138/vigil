import AppKit
import ApplicationServices
import SwiftUI

// ============================================================================
// RulesAndAuditView — Vigil「审批与门禁」工作台
//
// 设计与渲染红线：
// 1. 全文件不使用 `.shadow(...)`、`.blur(...)` 与 `.compositingGroup()`；
// 2. 不使用渐变文字或 emoji 图标，统一使用 SF Symbols；
// 3. 列表统一使用 `LazyVStack`，确保 120Hz 滚动丝滑流畅；
// 4. 所有动效响应 `@Environment(\.accessibilityReduceMotion)`。
// ============================================================================

enum ApprovalRulesSubtab: String, CaseIterable, Identifiable, Sendable {
    case vigilPreGate
    case hostNativeForward
    case auditLedger

    var id: String { rawValue }

    var title: String {
        switch self {
        case .vigilPreGate: return "命令与代码拦截"
        case .hostNativeForward: return "窗口弹窗与 Hook"
        case .auditLedger: return "拦截历史"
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
        case .hostNative: return "原窗口确认"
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
        case .handbookSkill: "脚本工具流"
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
                flagSuffix = #"[^\n]*\s-(?:[^\s]*[rR][^\s]*f|[^\s]*f[^\s]*[rR])"#
            } else if hasSeparateRF {
                flagSuffix = #"[^\n]*\s-[rRfF]"#
            }
        }

        if flagSuffix == nil {
            for tok in remaining {
                if highSignalFlags.contains(tok) {
                    let escapedFlag = NSRegularExpression.escapedPattern(for: tok)
                    let trail = shouldAddTrailingBoundary(to: tok) ? #"\b"# : ""
                    flagSuffix = #"[^\n]*\s"# + escapedFlag + trail
                    break
                }
            }
        }

        let basePattern: String
        if skippedIntermediateArgs && coreTokens.count >= 2 {
            let first = boundaryWrapped(coreTokens[0])
            let last = coreTokens.dropFirst().map { boundaryWrapped($0) }.joined(separator: #"\s+"#)
            basePattern = "\(first)[^\\n]*\(last)"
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
            return #"\bgit\s+push\b[^\n]*(?:--force\b|-f\b)"#
        }
        if lower.contains("删除") || lower.contains("rm ") || lower.contains("rm -rf") {
            return #"\brm\b[^\n]*\s-(?:[^\s]*[rR][^\s]*f|[^\s]*f[^\s]*[rR])"#
        }
        if lower.contains("发布") || lower.contains("发版") || lower.contains("部署") || lower.contains("release") || lower.contains("publish") || lower.contains("deploy") {
            return #"\b(?:mcak\s+release|npm\s+publish|vercel\s+--prod|deploy)\b"#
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
        if record.ruleId != nil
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
        CommandChipOption(id: "git clean -f", label: "git clean -f", regexFragment: #"git\s+clean\s+-[^\n]*f"#, isPreset: true),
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
              !frag.contains(#"[^\n]"#),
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

enum BalancedGuardrailPack {
    static let rules: [BalancedGuardrailRule] = [
        BalancedGuardrailRule(
            id: "vigil-preset-deny-force-push",
            shortTitle: "禁止强制推送",
            pattern: #"\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|-f\b)"#,
            action: "deny",
            reason: "禁止 git push -f / --force 覆盖远端历史"
        ),
        BalancedGuardrailRule(
            id: "vigil-preset-confirm-merge-to-master",
            shortTitle: "非主干合入 master",
            pattern: #"\bgit(?:\s+-C\s+\S+)?\s+push\b[^\n]*\s+(?!\+?(?:refs/heads/)?(?:master|main):)\+?[^\s:]+:(?:refs/heads/|origin/)?(?:master|main)(?:\s|[;&|]|$)|\bgit(?:\s+-C\s+\S+)?\s+merge\s+(?:-[msSX]\s+(?:"[^"]*"|'[^']*'|[^"'\s]\S*)\s+|-(?:(?![msSX]\s)[a-zA-Z]|-[a-zA-Z0-9-]+)(?:=[^\s]+)?\s+)*(?!--(?:abort|continue|quit)\b)(?!(?:(?:origin|upstream)/)?(?:master|main)(?:\s|[;&|]|$))(?!-)(?:[^\s;&|]+)|\b(?:gh\s+pr|glab\s+mr)\s+merge\b"#,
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
            id: "vigil-preset-confirm-destructive-git",
            shortTitle: "破坏性 Git 清理",
            pattern: #"\bgit\s+(?:reset\s+--hard\b|clean\s+-[^\n]*f|checkout\s+--\s+\.)"#,
            action: "confirm",
            reason: "git reset --hard / git clean -f 会丢失未提交改动，需人工确认"
        ),
        BalancedGuardrailRule(
            id: "vigil-preset-confirm-release-deploy",
            shortTitle: "发版 / 部署确认",
            pattern: #"\b(?:npm\s+publish|pnpm\s+publish|yarn\s+publish|mcak\s+release|vercel\s+--prod|kubectl\s+(?:apply|delete)\b|terraform\s+(?:apply|destroy)\b)"#,
            action: "confirm",
            reason: "触发发版、发布或线上变更前需人工确认"
        ),
    ]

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

private enum RuleActionOption: String, CaseIterable, Hashable {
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

private struct RuleScenarioPreset: Identifiable {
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
            pattern: #"\bgit\s+push\b[^\n]*(?:--force\b|-f\b)"#,
            action: .deny,
            reason: "禁止 git push -f / --force 覆盖远端历史"
        ),
        RuleScenarioPreset(
            id: "confirm-merge-to-master",
            title: "非主干合入 master",
            icon: "arrow.triangle.merge",
            pattern: #"\bgit(?:\s+-C\s+\S+)?\s+push\b[^\n]*\s+(?!\+?(?:refs/heads/)?(?:master|main):)\+?[^\s:]+:(?:refs/heads/|origin/)?(?:master|main)(?:\s|[;&|]|$)|\bgit(?:\s+-C\s+\S+)?\s+merge\s+(?:-[msSX]\s+(?:"[^"]*"|'[^']*'|[^"'\s]\S*)\s+|-(?:(?![msSX]\s)[a-zA-Z]|-[a-zA-Z0-9-]+)(?:=[^\s]+)?\s+)*(?!--(?:abort|continue|quit)\b)(?!(?:(?:origin|upstream)/)?(?:master|main)(?:\s|[;&|]|$))(?!-)(?:[^\s;&|]+)|\b(?:gh\s+pr|glab\s+mr)\s+merge\b"#,
            action: .confirm,
            reason: "禁止开发分支（feature/dev 等非 master 分支）直接合入 master / origin/master，需人工审批放行"
        ),
        RuleScenarioPreset(
            id: "confirm-release",
            title: "发版 / 部署确认",
            icon: "shippingbox",
            pattern: #"\b(?:mcak\s+release|npm\s+publish|vercel\s+--prod|deploy)\b"#,
            action: .confirm,
            reason: "触发发版或部署操作前需人工确认"
        ),
        RuleScenarioPreset(
            id: "confirm-force-delete",
            title: "禁止强制删除（rm -rf）",
            icon: "trash.slash",
            pattern: #"\brm\s+-[^\n]*r[^\n]*f"#,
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
    @State private var pendingCodeRuleDraftForSection: CodeRulePrefillDraft? = nil
    @State private var pendingInspectCodeRuleIdForSection: String? = nil
    @State private var pendingDeliveryContractDraftForSection: DeliveryContractPrefillDraft? = nil
    @State private var pendingInspectDeliveryContractIdForSection: String? = nil
    @State private var selectedPresetId: String?
    @State private var addScope: RuleAddScopeOption = .global
    @State private var addProjectCwd: String?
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
    @State private var editingRule: PersistedCommandGuardSummary?
    @State private var editScope: RuleAddScopeOption = .global
    @State private var editProjectCwd: String?
    @State private var editAction: RuleActionOption = .confirm
    @State private var editPattern = ""
    @State private var editReason = ""
    @State private var editPatternMode: RulePatternEditorMode = .visualChips
    @State private var editChipState = CommandGuardPatternHelper.ParsedChipState(options: [], selectedIds: [])
    @State private var editChipInput = ""
    @State private var editTestCommand = ""
    @State private var isEditSandboxExpanded = false
    @State private var editAdvancedModeNotice = false

    @State private var packScope: RuleAddScopeOption = .global
    @State private var packProjectCwd: String?
    @State private var deselectedPackRuleIds: Set<String> = []
    @State private var isPresetPackExpanded = false
    @State private var isRepoRulesExpanded = false
    @State private var customProjects: [KnownProjectOption] = []

    @State private var sourceFilter: ApprovalAuditSourceFilter = .all
    @State private var riskFilter: ApprovalAuditRiskFilter = .all
    @State private var outcomeFilter: ApprovalAuditOutcomeFilter = .all

    @State private var expandedHookIssueKeys: Set<String> = []
    @State private var isHealthyHookDetailExpanded = false
    @State private var confirmingRemoveHookKey: String?
    @State private var confirmingBatchCleanBroken = false
    @State private var copiedHookPromptKey: String?
    @State private var dismissedHookResultKey: String?
    @State private var copyFeedbackResetTask: Task<Void, Never>?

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
        self._localSubtab = State(initialValue: initialSubtab ?? navigation?.rulesSubtab ?? .vigilPreGate)
    }

    private var activeSubtab: ApprovalRulesSubtab {
        if usesExplicitInitialSubtab {
            return localSubtab
        }
        return navigation?.rulesSubtab ?? localSubtab
    }

    private var activeWorkspace: WorkspaceSummary? {
        if let selectedId = store.selectedWorkspaceId,
           let matched = store.workspaces.first(where: { $0.id == selectedId && !$0.cwd.isEmpty }) {
            return matched
        }
        return store.workspaces.first(where: { !$0.cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
    }

    private var availableScopeOptions: [RuleAddScopeOption] {
        [.global, .privateProject]
    }

    private var knownProjects: [KnownProjectOption] {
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
        return result
    }

    private var defaultProjectCwd: String? {
        if let activeCwd = activeWorkspace?.cwd {
            let normalized = Self.normalizedProjectPath(activeCwd)
            if !normalized.isEmpty { return normalized }
        }
        return knownProjects.first?.cwd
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

    private var activePreGateCount: Int {
        persistedRules.filter(\.enabled).count
            + store.approvalAudit.persistedCodeRules.filter(\.enabled).count
            + store.approvalAudit.persistedDeliveryContracts.filter(\.enabled).count
            + (store.headlessGitGuardEnabled ? 1 : 0)
            + (store.dangerousCommandGuardEnabled ? 1 : 0)
    }

    private var installedHookCount: Int {
        store.agentSources.filter { $0.hookSupported && $0.hookInstalled }.count
    }

    private var isAccessibilityTrusted: Bool {
        accessibilityMonitor?.isTrusted ?? AXIsProcessTrusted()
    }

    private static let canonicalHookOrder: [String] = [
        ManagedAgentSourceId.claudeCode.rawValue,
        ManagedAgentSourceId.codex.rawValue,
        ManagedAgentSourceId.workbuddy.rawValue,
        ManagedAgentSourceId.antigravity.rawValue,
        ManagedAgentSourceId.pi.rawValue,
        ManagedAgentSourceId.dsh.rawValue,
        ManagedAgentSourceId.copilot.rawValue,
    ]

    private var orderedHookSources: [AgentSourceStatus] {
        let hookSources = store.agentSources.filter(\.hookSupported)
        let byId = Dictionary(hookSources.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var result: [AgentSourceStatus] = []
        for id in Self.canonicalHookOrder {
            if let source = byId[id] {
                result.append(source)
            }
        }
        for source in hookSources where !Self.canonicalHookOrder.contains(source.id) {
            result.append(source)
        }
        return result
    }

    private var allHookIssues: [(source: AgentSourceStatus, issue: ThirdPartyHookIssue)] {
        store.agentSources.flatMap { source in
            source.hookIssues.map { (source: source, issue: $0) }
        }
    }

    private var brokenHookIssueCount: Int {
        allHookIssues.filter { HookHealthDisplayHelper.coexistenceLevel(for: $0.issue) == .broken }.count
    }

    private var approvalOverlapHookIssueCount: Int {
        allHookIssues.filter { HookHealthDisplayHelper.coexistenceLevel(for: $0.issue) == .approvalOverlap }.count
    }

    private var driftedHookSources: [AgentSourceStatus] {
        orderedHookSources.filter { $0.hookDrifted && !$0.hookInstalled }
    }

    private var filteredAuditRecords: [ApprovalAuditRecord] {
        Array(
            ApprovalAuditFilter.filter(
                records: store.approvalAudit.records,
                riskFilter: riskFilter,
                outcomeFilter: outcomeFilter,
                sourceFilter: sourceFilter
            ).prefix(40)
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsPageHeader(title: "安全拦截")

            if !isAccessibilityTrusted {
                accessibilityAlertStrip
                    .padding(.top, 10)
            }

            subtabPickerBar
                .padding(.top, 10)

            switch activeSubtab {
            case .vigilPreGate:
                vigilPreGateContent
            case .hostNativeForward:
                hostNativeForwardContent
            case .auditLedger:
                auditLedgerContent
            }
        }
        .onAppear {
            store.refreshApprovalAudit()
            accessibilityMonitor?.startPolling()
            if !hasAppliedInitialPrefill, let initialPrefillDraft {
                hasAppliedInitialPrefill = true
                selectSubtab(.vigilPreGate)
                openAddRuleForm(with: initialPrefillDraft)
            }
            consumeNavigationPolicyHandoff()
        }
        .onDisappear {
            isAddingRule = false
            isNewRulePopoverPresented = false
            hoveredNewRuleOptionIndex = nil
            isPresetPackExpanded = false
            isRepoRulesExpanded = false
            pendingInspectArtifactForLoad = nil
            pendingInspectRuleIdForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingDeliveryContractDraftForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            resetEditRuleForm()
            confirmingRemoveHookKey = nil
            confirmingBatchCleanBroken = false
            isHealthyHookDetailExpanded = false
            copyFeedbackResetTask?.cancel()
            copyFeedbackResetTask = nil
            accessibilityMonitor?.stopPolling()
        }
        .onChange(of: navigation?.policyRuleHandoffNonce ?? 0) { _, _ in
            consumeNavigationPolicyHandoff()
        }
        .onChange(of: persistedRules) { _, _ in
            if let pending = pendingInspectArtifactForLoad {
                handleInspectPolicyArtifact(pending)
            } else if let pendingRuleId = pendingInspectRuleIdForLoad {
                handleInspectPolicyRuleId(pendingRuleId)
            }
        }
        .onChange(of: store.approvalAudit.persistedCodeRules) { _, nextRules in
            if let pendingId = pendingInspectCodeRuleIdForSection,
               nextRules.contains(where: { $0.id == pendingId }) {
                navigation?.requestScroll(to: "policy-code-rule-\(pendingId)")
            }
        }
        .onChange(of: store.approvalAudit.persistedDeliveryContracts) { _, nextContracts in
            if let pendingId = pendingInspectDeliveryContractIdForSection,
               nextContracts.contains(where: { $0.id == pendingId }) {
                navigation?.requestScroll(to: "policy-delivery-contract-\(pendingId)")
            }
        }
        .onChange(of: isAddingRule) { _, isShowing in
            if isShowing {
                resetEditRuleForm()
            } else {
                resetAddRuleForm()
            }
        }
        .onChange(of: activeSubtab) { _, next in
            if next != .vigilPreGate {
                isNewRulePopoverPresented = false
                if isAddingRule {
                    isAddingRule = false
                }
                if editingRuleKey != nil {
                    resetEditRuleForm()
                }
            }
            if next != .hostNativeForward {
                confirmingRemoveHookKey = nil
                confirmingBatchCleanBroken = false
            }
        }
        .onChange(of: store.lastSourceControlResult) { _, next in
            if next?.op == .removeThirdPartyHook {
                dismissedHookResultKey = nil
            }
        }
        .onChange(of: brokenHookIssueCount) { _, nextCount in
            if nextCount < 2 {
                confirmingBatchCleanBroken = false
            }
        }
    }

    // MARK: - Accessibility Alert Strip (Only shown when untrusted)

    private var accessibilityAlertStrip: some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(VigilSettingsTypography.controlStrong)
                .foregroundStyle(PulsePalette.amber)

            Text("辅助功能未授权 · 影响一键切回原窗与桌面端确认镜像")
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .lineLimit(1)

            Spacer(minLength: 8)

            if activeSubtab == .hostNativeForward {
                VigilActionButton(
                    title: "开启辅助功能",
                    icon: "lock.shield",
                    tone: .accent,
                    compact: true
                ) {
                    PermissionDragOverlay.shared.openAccessibilitySettingsAndShow()
                }
            } else {
                VigilGhostLinkButton(
                    title: "前往授权",
                    icon: "arrow.right",
                    tint: PulsePalette.amber
                ) {
                    selectSubtab(.hostNativeForward)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(PulsePalette.amber.opacity(0.08))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(PulsePalette.amber.opacity(0.28), lineWidth: 1)
                )
        )
    }

    // MARK: - Subtab Picker

    private var subtabPickerBar: some View {
        VigilSegmentedPicker(
            options: ApprovalRulesSubtab.allCases,
            selection: activeSubtab,
            titleForOption: { subtab in
                switch subtab {
                case .vigilPreGate:
                    return "\(subtab.title)（\(activePreGateCount)）"
                case .hostNativeForward:
                    if brokenHookIssueCount > 0 {
                        return "\(subtab.title)（\(brokenHookIssueCount) 失效）"
                    }
                    if !driftedHookSources.isEmpty {
                        return "\(subtab.title)（\(driftedHookSources.count) 丢失）"
                    }
                    if approvalOverlapHookIssueCount > 0 {
                        return "\(subtab.title)（\(approvalOverlapHookIssueCount) 待确认）"
                    }
                    return subtab.title
                case .auditLedger:
                    let count = store.approvalAudit.records.count
                    return count > 0 ? "\(subtab.title)（\(count)）" : subtab.title
                }
            },
            expands: false
        ) { next in
            selectSubtab(next)
        }
    }

    private func selectSubtab(_ subtab: ApprovalRulesSubtab) {
        localSubtab = subtab
        navigation?.selectRulesSubtab(subtab)
    }

    // MARK: - Subtab 1: Vigil 前置拦截

    @ViewBuilder
    private var vigilPreGateContent: some View {
        builtInPreGateSection
        ImmuneGraduationSection(store: store)

        preGateCategoryBar
            .padding(.top, 16)

        switch selectedPreGateCategory {
        case .commandGuards:
            balancedPresetPackSection
            userRulesSection
            if !repoRules.isEmpty {
                repoRulesSection
            }
        case .codeRules:
            CodeRulesManagementSection(
                store: store,
                knownProjects: knownProjects,
                defaultProjectCwd: defaultProjectCwd,
                pendingDraft: $pendingCodeRuleDraftForSection,
                pendingInspectRuleId: $pendingInspectCodeRuleIdForSection,
                onPickProjectFolder: { initialPath, onSelect in
                    pickProjectDirectory(initialPath: initialPath, onSelect: onSelect)
                }
            )
        case .deliveryContracts:
            DeliveryContractsManagementSection(
                store: store,
                knownProjects: knownProjects,
                defaultProjectCwd: defaultProjectCwd,
                pendingDraft: $pendingDeliveryContractDraftForSection,
                pendingInspectRuleId: $pendingInspectDeliveryContractIdForSection,
                onPickProjectFolder: { initialPath, onSelect in
                    pickProjectDirectory(initialPath: initialPath, onSelect: onSelect)
                }
            )
        }
    }

    private func preGateCategoryCount(for category: PolicyPreGateCategory) -> Int {
        switch category {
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
                ForEach(PolicyPreGateCategory.allCases) { category in
                    VigilFilterPill(
                        title: category.title,
                        count: preGateCategoryCount(for: category),
                        isSelected: selectedPreGateCategory == category
                    ) {
                        selectedPreGateCategory = category
                    }
                }
            }

            Spacer(minLength: 8)

            Button {
                isNewRulePopoverPresented.toggle()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "plus")
                        .font(.system(size: 11, weight: .semibold))
                    Text("新建规则")
                        .font(VigilSettingsTypography.captionStrong)
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .medium))
                        .rotationEffect(.degrees(isNewRulePopoverPresented ? 180 : 0))
                        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isNewRulePopoverPresented)
                }
                .foregroundStyle(PulsePalette.sky)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .frame(minHeight: 26)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(PulsePalette.sky.opacity(isNewRulePopoverPresented ? 0.20 : 0.14))
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(PulsePalette.sky.opacity(0.32), lineWidth: 1)
                        )
                )
            }
            .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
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
                title: "新建命令拦截规则",
                icon: "terminal"
            ) {
                isNewRulePopoverPresented = false
                selectedPreGateCategory = .commandGuards
                resetEditRuleForm()
                isAddingRule = true
                navigation?.requestScroll(to: "vigil-add-rule-form")
            }

            newRulePopoverRow(
                index: 1,
                title: "新建代码禁写规则",
                icon: "doc.text.magnifyingglass"
            ) {
                isNewRulePopoverPresented = false
                selectedPreGateCategory = .codeRules
                pendingCodeRuleDraftForSection = CodeRulePrefillDraft(files: [], reason: "")
                navigation?.requestScroll(to: "vigil-add-code-rule-form")
            }

            newRulePopoverRow(
                index: 2,
                title: "新建提交前检查",
                icon: "checkmark.seal"
            ) {
                isNewRulePopoverPresented = false
                selectedPreGateCategory = .deliveryContracts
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
        .buttonStyle(VigilSubtlePressButtonStyle(reduceMotion: reduceMotion))
        .focusable(false)
        .focusEffectDisabled()
        .onHover { hovering in
            hoveredNewRuleOptionIndex = hovering ? index : (hoveredNewRuleOptionIndex == index ? nil : hoveredNewRuleOptionIndex)
        }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: hoveredNewRuleOptionIndex)
    }

    private var builtInPreGateSection: some View {
        VigilSettingsSection("内置保护规则", isFirst: true) {
            HStack(alignment: .center, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text("后台任务禁止自动 commit / push")
                            .font(VigilSettingsTypography.rowTitle)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .fixedSize(horizontal: false, vertical: true)

                        VigilSoftTag(title: "仅后台任务", tint: PulsePalette.sky, fillOpacity: 0.14)

                        Image(systemName: "info.circle")
                            .font(.system(size: 11, weight: .regular))
                            .foregroundStyle(Color.white.opacity(0.38))
                    }

                    Text("自动提交或推送前须在灵动岛确认")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .help("仅对 Multica 等后台运行的 AI 任务生效：自动提交或推送前须在灵动岛确认，拒绝原因会回传给 Agent，不影响本地桌面端与终端会话。")

                VigilAnimatedToggle(
                    isOn: store.headlessGitGuardEnabled,
                    accessibilityTitle: "后台任务禁止自动 commit / push"
                ) { enabled in
                    store.setHeadlessGitGuardEnabled(enabled)
                }
                .layoutPriority(1)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 11)

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "高危命令二次确认",
                description: "高危推送、删除与提权弹窗确认",
                tooltip: "仅对已安装 Hook 的 AI 工具生效（Copilot CLI 请使用下方自定义拦截规则）。默认拦截 git push -f、rm -rf（/tmp 除外）、git reset --hard 及 sudo 等高危操作。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.dangerousCommandGuardEnabled,
                    accessibilityTitle: "高危命令二次确认"
                ) { enabled in
                    store.setDangerousCommandGuardEnabled(enabled)
                }
            }
        }
        .settingsTourAnchor(.rulesPreGate)
    }

    private var userRulesSection: some View {
        VigilSettingsSection("自定义命令规则") {
            HStack(alignment: .center, spacing: 12) {
                Text(
                    userRules.isEmpty
                        ? "按命令关键词或正则拦截高危操作"
                        : "已启用 \(userRules.filter(\.enabled).count) / \(userRules.count) 条"
                )
                .font(VigilSettingsTypography.body)
                .monospacedDigit()
                .foregroundStyle(VigilSettingsTheme.rowDescription)
                .fixedSize(horizontal: false, vertical: true)

                Spacer(minLength: 8)

                HStack(spacing: 8) {
                    VigilActionButton(
                        title: isAddingRule ? "收起表单" : "新增命令规则",
                        icon: isAddingRule ? "chevron.up" : "plus",
                        tone: isAddingRule ? .neutral : .primary
                    ) {
                        let nextAdding = !isAddingRule
                        if nextAdding {
                            resetEditRuleForm()
                        }
                        isAddingRule = nextAdding
                    }

                    VigilActionButton(
                        title: "打开 rules.json",
                        icon: "doc.text",
                        tone: .neutral
                    ) {
                        openGlobalRulesFile()
                    }
                    .help("打开本地规则文件（若不存在将自动创建）")
                }
                .layoutPriority(1)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            if isAddingRule {
                VigilSettingsDivider()
                inlineAddRuleForm
                    .id("vigil-add-rule-form")
            }

            VigilSettingsDivider()

            if userRules.isEmpty {
                HStack(spacing: 12) {
                    Image(systemName: "checkmark.shield")
                        .font(.system(size: 18, weight: .medium))
                        .foregroundStyle(PulsePalette.sky.opacity(0.84))
                        .frame(width: 28, height: 28)

                    Text("暂未添加自定义规则，可勾选上方常用规则模板或点击右上角新增。")
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
            } else {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(userRules.enumerated()), id: \.element.id) { index, rule in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        humanFirstRuleRow(rule, isReadOnlyRepo: false)
                            .id("policy-rule-\(rule.id)")
                        if editingRuleKey == Self.ruleEditKey(for: rule), let editingRule {
                            VigilSettingsDivider()
                            inlineEditRuleForm(for: editingRule, liveRule: rule)
                        }
                    }
                }
            }
        }
        .id("user-rules-section")
    }

    @ViewBuilder
    private var balancedPresetPackSection: some View {
        let resolvedPackCwd = Self.resolvedTargetCwd(packProjectCwd, fallback: defaultProjectCwd)
        let scopedExistingRules: [PersistedCommandGuardSummary] = {
            switch packScope {
            case .global:
                return userRules.filter { $0.scope == .global }
            case .privateProject:
                guard let resolvedPackCwd else { return [] }
                let target = Self.normalizedProjectPath(resolvedPackCwd)
                return userRules.filter {
                    $0.scope == .privateProject && Self.normalizedProjectPath($0.cwd ?? "") == target
                }
            }
        }()
        let missing = BalancedGuardrailPack.missingRules(from: scopedExistingRules)
        let totalPresetCount = BalancedGuardrailPack.rules.count

        if missing.isEmpty {
            VigilCollapsibleSection(
                "常用规则模板",
                summary: "已全部启用 (\(totalPresetCount)/\(totalPresetCount))",
                topPadding: 14,
                isExpanded: $isPresetPackExpanded
            ) {
                balancedPresetPackBody(
                    resolvedPackCwd: resolvedPackCwd,
                    missing: missing,
                    showHeader: false
                )
            }
        } else {
            VigilSettingsSection("常用规则模板", isFirst: true) {
                balancedPresetPackBody(
                    resolvedPackCwd: resolvedPackCwd,
                    missing: missing,
                    showHeader: true
                )
            }
        }
    }

    private func balancedPresetPackBody(
        resolvedPackCwd: String?,
        missing: [BalancedGuardrailRule],
        showHeader: Bool
    ) -> some View {
        let missingIds = Set(missing.map(\.id))
        let selectedToInstall = missing.filter { !deselectedPackRuleIds.contains($0.id) }
        let totalPresetCount = BalancedGuardrailPack.rules.count
        let installedCount = totalPresetCount - missing.count
        let canInstallPack = !selectedToInstall.isEmpty && (packScope == .global || resolvedPackCwd != nil)

        return VStack(alignment: .leading, spacing: 10) {
            if showHeader {
                HStack(alignment: .center, spacing: 10) {
                    Image(systemName: "shield.lefthalf.filled")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(PulsePalette.sky)

                    Text("当前范围已装 \(installedCount)/\(totalPresetCount)")
                        .font(VigilSettingsTypography.control)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.rowDescription)

                    Spacer(minLength: 8)

                    VigilActionButton(
                        title: "安装所选（\(selectedToInstall.count) 条）",
                        icon: "checkmark.shield",
                        tone: .accent,
                        compact: true
                    ) {
                        guard canInstallPack else { return }
                        let targetScope: PolicyRuleScope = packScope == .privateProject ? .privateProject : .global
                        let targetCwd: String? = targetScope == .privateProject ? resolvedPackCwd : nil
                        for preset in selectedToInstall {
                            store.upsertPolicyRule(
                                scope: targetScope,
                                cwd: targetCwd,
                                ruleId: preset.id,
                                pattern: preset.pattern,
                                action: preset.action,
                                reason: preset.reason,
                                enabled: true
                            )
                        }
                        let scopeLabel = targetScope == .global
                            ? "全局生效"
                            : (knownProjects.first(where: { $0.cwd == targetCwd })?.name ?? "指定项目")
                        store.showToast("已添加\(scopeLabel)常用规则（\(selectedToInstall.count) 条）")
                    }
                    .monospacedDigit()
                    .disabled(!canInstallPack)
                    .opacity(canInstallPack ? 1.0 : 0.45)
                }
            }

            LazyVGrid(
                columns: [GridItem(.adaptive(minimum: 150, maximum: 220), spacing: 6)],
                alignment: .leading,
                spacing: 6
            ) {
                ForEach(BalancedGuardrailPack.rules) { preset in
                    let isInstalled = !missingIds.contains(preset.id)
                    let isSelected = !deselectedPackRuleIds.contains(preset.id)
                    if isInstalled {
                        HStack(spacing: 6) {
                            Image(systemName: "checkmark.circle.fill")
                                .font(VigilSettingsTypography.captionStrong)
                                .foregroundStyle(PulsePalette.emerald)
                            Text(preset.shortTitle)
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                                .lineLimit(1)
                            Spacer(minLength: 2)
                            Text("已装")
                                .font(VigilSettingsTypography.captionMedium)
                                .foregroundStyle(PulsePalette.emerald)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                                .fill(PulsePalette.emerald.opacity(0.08))
                        )
                        .help(preset.reason)
                    } else {
                        Button {
                            if isSelected {
                                deselectedPackRuleIds.insert(preset.id)
                            } else {
                                deselectedPackRuleIds.remove(preset.id)
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                    .font(VigilSettingsTypography.captionStrong)
                                    .foregroundStyle(isSelected ? PulsePalette.sky : VigilSettingsTheme.metaText)
                                Text(preset.shortTitle)
                                    .font(VigilSettingsTypography.captionMedium)
                                    .foregroundStyle(isSelected ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.rowDescription)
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
                        .help(preset.reason)
                    }
                }
            }

            HStack(spacing: 8) {
                Text("生效范围")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.metaText)

                ruleScopeMenu(
                    scope: Binding(
                        get: { packScope },
                        set: { next in
                            packScope = next
                            if next == .privateProject && packProjectCwd == nil {
                                packProjectCwd = defaultProjectCwd
                            }
                        }
                    ),
                    selectedCwd: Binding(
                        get: { resolvedPackCwd },
                        set: { packProjectCwd = $0 }
                    )
                )

                Spacer(minLength: 0)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private var repoRulesSection: some View {
        VigilCollapsibleSection(
            "仓库内置规则（只读）",
            summary: "\(repoRules.count) 条已生效",
            isExpanded: $isRepoRulesExpanded
        ) {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(repoRules.enumerated()), id: \.element.id) { index, rule in
                    if index > 0 {
                        VigilSettingsDivider()
                    }
                    humanFirstRuleRow(rule, isReadOnlyRepo: true)
                        .id("policy-rule-\(rule.id)")
                }
            }
        }
        .help("来自项目仓库 .agentpulse/rules.json，随版本控制自动生效；点击右侧可打开源文件")
    }

    private var inlineAddRuleForm: some View {
        let trimmedPattern = newPattern.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedReason = newReason.trimmingCharacters(in: .whitespacesAndNewlines)
        let regexValidation = CommandGuardRegexValidator.validate(newPattern)
        let hasInvalidRegex = !trimmedPattern.isEmpty && !regexValidation.isValid
        let resolvedAddCwd = Self.resolvedTargetCwd(addProjectCwd, fallback: defaultProjectCwd)
        let missingProjectTarget = addScope == .privateProject && resolvedAddCwd == nil
        let canSave = !trimmedPattern.isEmpty && regexValidation.isValid && !trimmedReason.isEmpty && !missingProjectTarget

        return VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                Text("快速模板")
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                LazyVGrid(
                    columns: [
                        GridItem(.flexible(), spacing: 8),
                        GridItem(.flexible(), spacing: 8),
                    ],
                    spacing: 8
                ) {
                    ForEach(RuleScenarioPreset.presets) { preset in
                        let isSelected = selectedPresetId == preset.id
                        Button {
                            selectedPresetId = preset.id
                            newReason = preset.reason
                            newPattern = preset.pattern
                            addAction = preset.action
                            addChipInput = ""
                            syncChipEditorState(
                                for: preset.pattern,
                                ruleId: nil,
                                mode: $addPatternMode,
                                chipState: $addChipState,
                                advancedNotice: $addAdvancedModeNotice
                            )
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: preset.icon)
                                    .font(VigilSettingsTypography.controlStrong)
                                    .foregroundStyle(isSelected ? PulsePalette.sky : VigilSettingsTheme.bodyEmphasis)
                                    .frame(width: 18)

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(preset.title)
                                        .font(VigilSettingsTypography.controlStrong)
                                        .foregroundStyle(VigilSettingsTheme.rowTitle)
                                        .lineLimit(1)
                                    Text(preset.action == .deny ? "直接拦截" : "弹窗确认")
                                        .font(VigilSettingsTypography.captionMedium)
                                        .foregroundStyle(preset.action == .deny ? PulsePalette.coral.opacity(0.88) : PulsePalette.amber.opacity(0.88))
                                }

                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                                    .fill(isSelected ? PulsePalette.sky.opacity(0.14) : VigilSettingsTheme.insetSurface)
                            )
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }
            }

            ruleEditorFields(
                ruleId: nil,
                reason: $newReason,
                pattern: $newPattern,
                action: $addAction,
                scope: Binding(
                    get: { addScope },
                    set: { next in
                        addScope = next
                        if next == .privateProject && addProjectCwd == nil {
                            addProjectCwd = defaultProjectCwd
                        }
                    }
                ),
                selectedProjectCwd: Binding(
                    get: { resolvedAddCwd },
                    set: { addProjectCwd = $0 }
                ),
                scopeOptions: availableScopeOptions,
                patternMode: $addPatternMode,
                chipState: $addChipState,
                chipInput: $addChipInput,
                testCommand: $addTestCommand,
                isSandboxExpanded: $isAddSandboxExpanded,
                advancedModeNotice: $addAdvancedModeNotice,
                regexValidation: regexValidation,
                hasInvalidRegex: hasInvalidRegex
            )

            HStack(spacing: 8) {
                if hasInvalidRegex {
                    Text("请先修正上方的正则表达式语法错误")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.coral.opacity(0.88))
                } else if missingProjectTarget {
                    Text("请先在「生效范围」中选择一个项目目录")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                } else if !canSave {
                    Text("请先选择上方模板，或填写「拦截提示语」并勾选/添加拦截命令")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }

                Spacer(minLength: 0)

                VigilActionButton(title: "取消", tone: .neutral) {
                    resetAddRuleForm()
                    isAddingRule = false
                }

                VigilActionButton(
                    title: "保存并立即生效",
                    icon: "checkmark",
                    tone: .emerald
                ) {
                    guard canSave else { return }
                    let resolvedScope: PolicyRuleScope = (addScope == .privateProject && resolvedAddCwd != nil)
                        ? .privateProject
                        : .global
                    let resolvedCwd = resolvedScope == .privateProject ? resolvedAddCwd : nil
                    store.upsertPolicyRule(
                        scope: resolvedScope,
                        cwd: resolvedCwd,
                        ruleId: nil,
                        pattern: trimmedPattern,
                        action: addAction.rawValue,
                        reason: trimmedReason,
                        enabled: true
                    )
                    resetAddRuleForm()
                    isAddingRule = false
                }
                .disabled(!canSave)
                .opacity(canSave ? 1.0 : 0.45)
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
            ? Self.resolvedTargetCwd(editProjectCwd, fallback: originalProjectCwd ?? defaultProjectCwd)
            : nil

        let normalizedOriginalCwd = originalProjectCwd ?? ""
        let normalizedResolvedCwd = resolvedCwd.map(Self.normalizedProjectPath) ?? ""
        let cwdChanged = resolvedScope == .privateProject && normalizedResolvedCwd != normalizedOriginalCwd
        let missingProjectTarget = resolvedScope == .privateProject && normalizedResolvedCwd.isEmpty

        let hasChanges =
            trimmedReason != originalRule.reason.trimmingCharacters(in: .whitespacesAndNewlines)
            || trimmedPattern != originalRule.pattern.trimmingCharacters(in: .whitespacesAndNewlines)
            || editAction != originalAction
            || selectedScopeOption != originalScopeOption
            || cwdChanged
        let canSave = !trimmedPattern.isEmpty && regexValidation.isValid && !trimmedReason.isEmpty && hasChanges && !missingProjectTarget

        return VStack(alignment: .leading, spacing: 12) {
            ruleEditorFields(
                ruleId: originalRule.id,
                reason: $editReason,
                pattern: $editPattern,
                action: $editAction,
                scope: Binding(
                    get: { selectedScopeOption },
                    set: { next in
                        editScope = next
                        if next == .privateProject && editProjectCwd == nil {
                            editProjectCwd = originalProjectCwd ?? defaultProjectCwd
                        }
                    }
                ),
                selectedProjectCwd: Binding(
                    get: { resolvedCwd },
                    set: { editProjectCwd = $0 }
                ),
                scopeOptions: editScopeOptions,
                patternMode: $editPatternMode,
                chipState: $editChipState,
                chipInput: $editChipInput,
                testCommand: $editTestCommand,
                isSandboxExpanded: $isEditSandboxExpanded,
                advancedModeNotice: $editAdvancedModeNotice,
                regexValidation: regexValidation,
                hasInvalidRegex: hasInvalidRegex
            )

            HStack(spacing: 8) {
                if hasInvalidRegex {
                    Text("请先修正上方的正则表达式语法错误")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.coral.opacity(0.88))
                } else if missingProjectTarget {
                    Text("请先在「生效范围」中选择一个项目目录")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                } else if trimmedReason.isEmpty || trimmedPattern.isEmpty {
                    Text("请填写「拦截提示语」并勾选/添加拦截命令")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                } else if !hasChanges {
                    Text("未修改内容")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                }

                Spacer(minLength: 0)

                VigilActionButton(title: "取消", tone: .neutral) {
                    resetEditRuleForm()
                }

                VigilActionButton(
                    title: "保存修改",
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
                        enabled: liveRule.enabled
                    )
                    if scopeChanged, !originalRule.filePath.isEmpty {
                        store.deletePolicyRule(filePath: originalRule.filePath, ruleId: originalRule.id)
                    }
                    resetEditRuleForm()
                }
                .disabled(!canSave)
                .opacity(canSave ? 1.0 : 0.45)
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

    private func ruleEditorFields(
        ruleId: String?,
        reason: Binding<String>,
        pattern: Binding<String>,
        action: Binding<RuleActionOption>,
        scope: Binding<RuleAddScopeOption>,
        selectedProjectCwd: Binding<String?>,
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
                            TextField(#"例如：\bgit\s+push\b[^\n]*--force"#, text: pattern)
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
            knownProjects: knownProjects,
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
        let editKey = Self.ruleEditKey(for: rule)
        let isEditing = !isReadOnlyRepo && editingRuleKey == editKey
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
                Text(primaryHeadline)
                    .font(VigilSettingsTypography.rowTitle)
                    .foregroundStyle(rule.enabled ? VigilSettingsTheme.rowTitle : VigilSettingsTheme.metaText)
                    .fixedSize(horizontal: false, vertical: true)

                HStack(spacing: 8) {
                    VigilSoftTag(
                        title: actionMeta.title,
                        tint: actionMeta.tint,
                        fillOpacity: 0.14
                    )

                    VigilSoftTag(
                        title: scopeBadgeTitle,
                        tint: VigilSettingsTheme.rowDescription,
                        fillOpacity: 0.06
                    )

                    if rule.hitCount > 0 {
                        Text("命中 \(rule.hitCount) 次")
                            .font(VigilSettingsTypography.captionMedium)
                            .monospacedDigit()
                            .foregroundStyle(PulsePalette.sky.opacity(0.84))
                            .fixedSize()
                    }

                    if let friendlySummary = CommandGuardPatternHelper.humanSummary(for: rule.pattern, ruleId: rule.id) {
                        Text(friendlySummary)
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(rule.enabled ? VigilSettingsTheme.rowDescription : VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .help("正则：\(rule.pattern)")
                    } else {
                        Text(rule.pattern)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(rule.enabled ? VigilSettingsTheme.regexText : Color.white.opacity(0.24))
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .help("正则：\(rule.pattern)")
                    }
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
                        toggleEditRule(rule)
                    }

                    RuleDeleteIconButton {
                        if editingRuleKey == editKey {
                            resetEditRuleForm()
                        }
                        store.deletePolicyRule(filePath: rule.filePath, ruleId: rule.id)
                    }
                }
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    // MARK: - Subtab 2: 原生弹窗与 Hook

    @ViewBuilder
    private var hostNativeForwardContent: some View {
        let issues = allHookIssues
        let drifted = driftedHookSources
        let hasBrokenHooks = brokenHookIssueCount > 0

        if let result = store.lastSourceControlResult,
           result.op == .removeThirdPartyHook {
            let resultKey = Self.hookCleanupResultKey(for: result)
            if dismissedHookResultKey != resultKey {
                hookCleanupResultBanner(result: result, resultKey: resultKey)
                    .padding(.top, 12)
            }
        }
        if !drifted.isEmpty {
            hookDriftBanner(sources: drifted)
                .padding(.top, 12)
        }
        if hasBrokenHooks {
            hookIssuesHealthSection(issues: issues, isFirst: true)
        }
        hookOverviewSection(isFirst: !hasBrokenHooks)
            .id("tour-rules-native-forward")
            .settingsTourAnchor(.rulesNativeForward)
        forwardingPolicySection
        if !hasBrokenHooks && !issues.isEmpty {
            hookIssuesHealthSection(issues: issues, isFirst: false)
        }
        sessionAllowlistSection
    }

    private func hookDriftBanner(sources: [AgentSourceStatus]) -> some View {
        let names = sources
            .map { HarnessWorkshopView.displayAgentName(for: $0.id) }
            .joined(separator: "、")
        let title = sources.count == 1
            ? "\(names) Hook 已被外部配置移除"
            : "检测到 \(sources.count) 个 AI 工具的 Hook 被外部配置移除"
        let isRestoring = sources.contains { store.inFlightSourceIds.contains($0.id) }

        return HStack(alignment: .center, spacing: 12) {
            Image(systemName: "arrow.counterclockwise.circle.fill")
                .font(VigilSettingsTypography.cardTitle)
                .foregroundStyle(PulsePalette.amber)

            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(VigilSettingsTypography.rowTitleStrong)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                    .fixedSize(horizontal: false, vertical: true)

                Text("Hook 配置已被其他工具改写，可一键恢复（不影响原配置）")
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .help("\(names) 原先已开启的 Vigil Hook 当前缺失（常见于 CC Switch 等工具切换或改写配置），一键恢复不会改动原有工具配置。")

            HStack(spacing: 6) {
                VigilActionButton(
                    title: isRestoring
                        ? "恢复中…"
                        : (sources.count == 1 ? "一键恢复 Hook" : "一键全部恢复（\(sources.count)）"),
                    icon: "arrow.counterclockwise",
                    tone: .accent,
                    compact: true
                ) {
                    for source in sources where !store.inFlightSourceIds.contains(source.id) {
                        store.toggleAgentSourceHook(sourceId: source.id, install: true)
                    }
                }
                .disabled(isRestoring)
                .monospacedDigit()
                .opacity(isRestoring ? 0.6 : 1.0)

                VigilGhostLinkButton(title: "忽略", icon: nil) {
                    for source in sources where !store.inFlightSourceIds.contains(source.id) {
                        store.dismissAgentSourceHookDrift(sourceId: source.id)
                    }
                }
                .disabled(isRestoring)
                .opacity(isRestoring ? 0.5 : 1.0)
            }
            .layoutPriority(1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(PulsePalette.amber.opacity(0.08))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(PulsePalette.amber.opacity(0.28), lineWidth: 1)
                )
        )
    }

    private func hookCleanupResultBanner(
        result: SourceControlResult,
        resultKey: String
    ) -> some View {
        let tint = result.ok ? PulsePalette.emerald : PulsePalette.coral
        let icon = result.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill"
        let trimmed = result.message?.trimmingCharacters(in: .whitespacesAndNewlines)
        let message = (trimmed?.isEmpty == false ? trimmed! : nil)
            ?? (result.ok ? "已完成第三方 Hook 清理，原配置已自动备份至 ~/.agentpulse/backups。" : "第三方 Hook 清理失败，请打开配置文件查看。")

        return HStack(spacing: 10) {
            Image(systemName: icon)
                .font(VigilSettingsTypography.controlStrong)
                .foregroundStyle(tint)

            Text(message)
                .font(VigilSettingsTypography.body)
                .foregroundStyle(VigilSettingsTheme.rowTitle)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                dismissedHookResultKey = resultKey
            } label: {
                Image(systemName: "xmark")
                    .font(VigilSettingsTypography.captionMedium)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()
            .accessibilityLabel("关闭清理结果提示")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                .fill(tint.opacity(0.10))
                .overlay(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .stroke(tint.opacity(0.28), lineWidth: 1)
                )
        )
    }

    @ViewBuilder
    private func hookIssuesHealthSection(
        issues: [(source: AgentSourceStatus, issue: ThirdPartyHookIssue)],
        isFirst: Bool
    ) -> some View {
        let brokenItems = issues.filter {
            HookHealthDisplayHelper.coexistenceLevel(for: $0.issue) == .broken
        }
        let brokenCount = brokenItems.count
        let approvalOverlapCount = issues.filter {
            HookHealthDisplayHelper.coexistenceLevel(for: $0.issue) == .approvalOverlap
        }.count
        let serialInfoCount = issues.filter {
            HookHealthDisplayHelper.coexistenceLevel(for: $0.issue) == .serialInfo
        }.count

        if brokenCount == 0 {
            let summaryText: String = {
                var parts: [String] = []
                if approvalOverlapCount > 0 {
                    parts.append("\(approvalOverlapCount) 项可能重复弹窗")
                }
                if serialInfoCount > 0 {
                    parts.append("\(serialInfoCount) 项正常并存")
                }
                return parts.joined(separator: " · ")
            }()

            VigilCollapsibleSection(
                "第三方 Hook 冲突检查",
                summary: summaryText,
                badge: approvalOverlapCount > 0 ? "待确认" : "无冲突",
                badgeTint: approvalOverlapCount > 0 ? PulsePalette.amber : PulsePalette.emerald,
                isFirst: isFirst,
                isExpanded: $isHealthyHookDetailExpanded
            ) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(issues.enumerated()), id: \.offset) { index, entry in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        hookIssueRow(source: entry.source, issue: entry.issue)
                    }
                }
            }
        } else {
            let summaryParts: [String] = {
                var parts: [String] = ["发现 \(brokenCount) 项失效 Hook（可一键清理）"]
                if approvalOverlapCount > 0 {
                    parts.append("\(approvalOverlapCount) 项可能重复弹窗")
                }
                if serialInfoCount > 0 {
                    parts.append("\(serialInfoCount) 项正常并存")
                }
                return parts
            }()

            VigilSettingsSection("第三方 Hook 冲突检查", isFirst: isFirst) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .center, spacing: 10) {
                        Text(summaryParts.joined(separator: " · "))
                            .font(VigilSettingsTypography.body)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.rowDescription)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        if brokenCount >= 2 {
                            HStack(spacing: 6) {
                                if confirmingBatchCleanBroken {
                                    VigilActionButton(
                                        title: "确认清理 \(brokenCount) 项",
                                        icon: "checkmark",
                                        tone: .destructive,
                                        compact: true
                                    ) {
                                        for item in brokenItems {
                                            store.removeThirdPartyHook(
                                                sourceId: item.source.id,
                                                hookName: item.issue.name,
                                                commands: Self.uniqueCommands(for: item.issue)
                                            )
                                        }
                                        confirmingBatchCleanBroken = false
                                        confirmingRemoveHookKey = nil
                                    }
                                    .monospacedDigit()

                                    VigilActionButton(
                                        title: "取消",
                                        tone: .neutral,
                                        compact: true
                                    ) {
                                        confirmingBatchCleanBroken = false
                                    }
                                } else {
                                    VigilActionButton(
                                        title: "清理全部失效（\(brokenCount)）",
                                        icon: "trash",
                                        tone: .destructive,
                                        compact: true
                                    ) {
                                        confirmingRemoveHookKey = nil
                                        confirmingBatchCleanBroken = true
                                    }
                                    .monospacedDigit()
                                }
                            }
                            .layoutPriority(1)
                        }
                    }

                    if confirmingBatchCleanBroken && brokenCount >= 2 {
                        Text("原配置会自动备份至 ~/.agentpulse/backups")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)

                VigilSettingsDivider()

                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(issues.enumerated()), id: \.offset) { index, entry in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        hookIssueRow(source: entry.source, issue: entry.issue)
                    }
                }
            }
        }
    }

    private func hookIssueRow(source: AgentSourceStatus, issue: ThirdPartyHookIssue) -> some View {
        let sourceName = HarnessWorkshopView.displayAgentName(for: source.id)
        let coexistenceLevel = HookHealthDisplayHelper.coexistenceLevel(for: issue)
        let isBroken = coexistenceLevel == .broken
        let tint: Color = switch coexistenceLevel {
        case .broken: PulsePalette.coral
        case .approvalOverlap: PulsePalette.amber
        case .serialInfo: PulsePalette.sky
        }
        let iconName: String = switch coexistenceLevel {
        case .broken: "exclamationmark.triangle.fill"
        case .approvalOverlap: "exclamationmark.circle"
        case .serialInfo: "info.circle"
        }
        let pillTitle = HookHealthDisplayHelper.coexistingPillTitle(for: coexistenceLevel)
        let descriptionText = HookHealthDisplayHelper.coexistingDescription(for: issue)
        let rowKey = Self.hookIssueRowKey(sourceId: source.id, issue: issue)
        let cleanupKey = PulseStore.hookCleanupKey(sourceId: source.id, hookName: issue.name)
        let isCleaning = store.inFlightHookCleanupKeys.contains(cleanupKey)
        let isExpanded = expandedHookIssueKeys.contains(rowKey)
        let isConfirmingThisRow = confirmingRemoveHookKey == rowKey
        let trimmedMissingPath = issue.missingPath?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedConfigPath = Self.resolvedConfigPath(issue: issue, source: source)
        let locationBadge = HookHealthDisplayHelper.locationSummary(for: issue)
        let commands = Self.uniqueCommands(for: issue)
        let isCopied = copiedHookPromptKey == rowKey

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: iconName)
                    .font(VigilSettingsTypography.cardTitle)
                    .foregroundStyle(tint)
                    .frame(width: 28, height: 28)
                    .background(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                            .fill(tint.opacity(0.14))
                    )

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Text("\(sourceName) · 「\(issue.name)」")
                            .font(VigilSettingsTypography.rowTitleStrong)
                            .foregroundStyle(VigilSettingsTheme.rowTitle)
                            .lineLimit(1)

                        VigilSoftTag(title: pillTitle, tint: tint, fillOpacity: 0.14)

                        if let locationBadge {
                            Text(locationBadge)
                                .font(VigilSettingsTypography.code)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.metaText)
                                .lineLimit(1)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(
                                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                                        .fill(Color.white.opacity(0.05))
                                )
                        }
                    }

                    Text(descriptionText)
                        .font(VigilSettingsTypography.body)
                        .foregroundStyle(VigilSettingsTheme.rowDescription)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)

                    if isBroken, let missingPath = trimmedMissingPath, !missingPath.isEmpty {
                        Text(missingPath)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 8) {
                    if isBroken {
                        if isCleaning {
                            VigilActionButton(
                                title: "清理中…",
                                icon: "arrow.triangle.2.circlepath",
                                tone: .neutral,
                                compact: true
                            ) {}
                            .disabled(true)
                            .opacity(0.55)
                        } else if isConfirmingThisRow {
                            VigilActionButton(
                                title: "确认删除",
                                icon: "checkmark",
                                tone: .destructive,
                                compact: true
                            ) {
                                confirmingRemoveHookKey = nil
                                store.removeThirdPartyHook(
                                    sourceId: source.id,
                                    hookName: issue.name,
                                    commands: commands
                                )
                            }

                            VigilActionButton(
                                title: "取消",
                                tone: .neutral,
                                compact: true
                            ) {
                                confirmingRemoveHookKey = nil
                            }
                        } else {
                            VigilActionButton(
                                title: "一键清理",
                                icon: "trash",
                                tone: .destructive,
                                compact: true
                            ) {
                                confirmingBatchCleanBroken = false
                                confirmingRemoveHookKey = rowKey
                                expandedHookIssueKeys.insert(rowKey)
                            }
                        }
                    }

                    VigilDisclosureLink(
                        title: isExpanded ? "收起片段" : (isBroken ? "待删片段" : "查看位置"),
                        isExpanded: isExpanded
                    ) {
                        if isExpanded {
                            expandedHookIssueKeys.remove(rowKey)
                            if confirmingRemoveHookKey == rowKey {
                                confirmingRemoveHookKey = nil
                            }
                        } else {
                            expandedHookIssueKeys.insert(rowKey)
                        }
                    }
                }
                .layoutPriority(1)
            }

            if isBroken && isConfirmingThisRow {
                Text("确认后将仅移除下方列出的失效条目，并自动备份原配置至 ~/.agentpulse/backups")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .padding(.leading, 40)
            }

            if isExpanded {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .center, spacing: 8) {
                        Text(resolvedConfigPath ?? "未提供配置文件路径")
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        HStack(spacing: 6) {
                            VigilActionButton(
                                title: isCopied ? "已复制提示词" : "复制给 Agent 解读",
                                icon: isCopied ? "checkmark" : "doc.on.doc",
                                tone: isCopied ? .emerald : .accent,
                                compact: true
                            ) {
                                let prompt = HookHealthDisplayHelper.buildAgentPrompt(
                                    sourceName: sourceName,
                                    configPath: resolvedConfigPath,
                                    issue: issue
                                )
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(prompt, forType: .string)
                                scheduleCopyPromptReset(for: rowKey)
                            }

                            if let configPath = resolvedConfigPath {
                                VigilGhostLinkButton(
                                    title: "打开配置文件",
                                    icon: "arrow.up.right.square"
                                ) {
                                    let expanded = (configPath as NSString).expandingTildeInPath
                                    NSWorkspace.shared.open(URL(fileURLWithPath: expanded))
                                }
                            }

                            if !isBroken {
                                if isCleaning {
                                    VigilActionButton(
                                        title: "移除中…",
                                        icon: "arrow.triangle.2.circlepath",
                                        tone: .neutral,
                                        compact: true
                                    ) {}
                                    .disabled(true)
                                    .opacity(0.55)
                                } else if isConfirmingThisRow {
                                    VigilActionButton(
                                        title: "确认移除",
                                        icon: "checkmark",
                                        tone: .destructive,
                                        compact: true
                                    ) {
                                        confirmingRemoveHookKey = nil
                                        store.removeThirdPartyHook(
                                            sourceId: source.id,
                                            hookName: issue.name,
                                            commands: commands
                                        )
                                    }

                                    VigilActionButton(
                                        title: "取消",
                                        tone: .neutral,
                                        compact: true
                                    ) {
                                        confirmingRemoveHookKey = nil
                                    }
                                } else {
                                    VigilGhostLinkButton(
                                        title: "移除此 Hook",
                                        icon: "trash",
                                        tint: PulsePalette.coral
                                    ) {
                                        confirmingBatchCleanBroken = false
                                        confirmingRemoveHookKey = rowKey
                                    }
                                }
                            }
                        }
                        .layoutPriority(1)
                    }

                    if !isBroken && isConfirmingThisRow {
                        Text("确认后将仅移除此 Hook 条目，原配置会自动备份至 ~/.agentpulse/backups")
                            .font(VigilSettingsTypography.caption)
                            .foregroundStyle(VigilSettingsTheme.metaText)
                    }

                    Rectangle()
                        .fill(VigilSettingsTheme.rowDivider)
                        .frame(height: 1)

                    if !issue.entries.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            ForEach(issue.entries) { entry in
                                hookMatchEntryBlock(entry, isBroken: isBroken)
                            }
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 5) {
                            if let events = issue.events, !events.isEmpty {
                                Text("涉及事件：\(events.joined(separator: ", "))")
                                    .font(VigilSettingsTypography.code)
                                    .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                            }
                            if let missingPath = trimmedMissingPath, !missingPath.isEmpty {
                                Text("缺失路径：\(missingPath)")
                                    .font(VigilSettingsTypography.code)
                                    .foregroundStyle(VigilSettingsTheme.metaText)
                            }
                            Text("重启 Vigil 后台服务后可展示精确行号与 JSON 片段。")
                                .font(VigilSettingsTypography.caption)
                                .foregroundStyle(VigilSettingsTheme.metaText)
                        }
                    }
                }
                .padding(12)
                .background(
                    RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                        .fill(VigilSettingsTheme.insetSurface)
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func hookMatchEntryBlock(
        _ entry: ThirdPartyHookMatchEntry,
        isBroken: Bool
    ) -> some View {
        let lineBadge = HookHealthDisplayHelper.lineRangeLabel(line: entry.line, endLine: entry.endLine)
        let lines = entry.snippet.components(separatedBy: "\n")
        let showGutterLineNumbers: Bool = {
            guard let startLine = entry.line, startLine > 0 else { return false }
            let endLine = entry.endLine ?? startLine
            return endLine >= startLine && (endLine - startLine + 1) == lines.count
        }()
        let maxDisplayLines = 14
        let visibleLines = Array(lines.prefix(maxDisplayLines))
        let hiddenLineCount = max(0, lines.count - maxDisplayLines)

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(entry.jsonPath)
                    .font(VigilSettingsTypography.codeMedium)
                    .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                    .lineLimit(1)
                    .truncationMode(.middle)

                if let lineBadge {
                    Text(lineBadge)
                        .font(VigilSettingsTypography.code)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(Color.white.opacity(0.06))
                        )
                }

                if let matcher = entry.matcher?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !matcher.isEmpty {
                    VigilSoftTag(
                        title: "matcher: \(matcher)",
                        tint: VigilSettingsTheme.rowDescription,
                        fillOpacity: 0.08
                    )
                }

                Spacer(minLength: 0)
            }

            VStack(alignment: .leading, spacing: 1) {
                ForEach(Array(visibleLines.enumerated()), id: \.offset) { offset, lineText in
                    HStack(alignment: .top, spacing: 8) {
                        if showGutterLineNumbers, let startLine = entry.line {
                            Text("\(startLine + offset)")
                                .font(VigilSettingsTypography.code)
                                .monospacedDigit()
                                .foregroundStyle(VigilSettingsTheme.metaText)
                                .frame(minWidth: 28, alignment: .trailing)
                        }

                        if isBroken {
                            Text("- ")
                                .font(VigilSettingsTypography.code)
                                .foregroundStyle(PulsePalette.coral.opacity(0.85))
                        }

                        Text(lineText.isEmpty ? " " : lineText)
                            .font(VigilSettingsTypography.code)
                            .foregroundStyle(isBroken ? Color.white.opacity(0.88) : VigilSettingsTheme.rowTitleMuted)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .background(isBroken ? PulsePalette.coral.opacity(0.07) : Color.clear)
                }

                if hiddenLineCount > 0 {
                    Text("… 其余 \(hiddenLineCount) 行已折叠，可打开文件或复制给 Agent 查看")
                        .font(VigilSettingsTypography.caption)
                        .monospacedDigit()
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .padding(.horizontal, 8)
                        .padding(.top, 4)
                }
            }
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.inset, style: .continuous)
                    .fill(VigilSettingsTheme.codeSurface)
            )
        }
    }

    private func hookOverviewSection(isFirst: Bool) -> some View {
        let sources = orderedHookSources
        let trusted = isAccessibilityTrusted

        return VigilSettingsSection("Hook 接入", isFirst: isFirst) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center, spacing: 10) {
                    Text("已开启 \(installedHookCount) / \(sources.count) 个 AI 工具 Hook")
                        .font(VigilSettingsTypography.control)
                        .monospacedDigit()
                        .foregroundStyle(installedHookCount > 0 ? PulsePalette.emerald : VigilSettingsTheme.rowDescription)

                    Spacer(minLength: 8)

                    VigilGhostLinkButton(
                        title: "前往「AI 工具接入」管理",
                        icon: "arrow.up.forward"
                    ) {
                        navigation?.focusAgentSource(nil)
                    }
                    .layoutPriority(1)
                }

                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 140, maximum: 195), spacing: 8)],
                    alignment: .leading,
                    spacing: 8
                ) {
                    ForEach(sources) { source in
                        HookSourcePillButton(
                            source: source,
                            compactName: HarnessWorkshopView.compactAgentName(for: source.id),
                            tooltip: Self.hookOverviewTooltip(for: source)
                        ) {
                            navigation?.focusAgentSource(source.id)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            VigilSettingsDivider()

            HStack(spacing: 8) {
                Image(systemName: "lock.shield")
                    .font(VigilSettingsTypography.control)
                    .foregroundStyle(trusted ? PulsePalette.emerald : PulsePalette.amber)

                Text("辅助功能权限")
                    .font(VigilSettingsTypography.rowTitle)
                    .foregroundStyle(VigilSettingsTheme.rowTitle)

                VigilSoftTag(
                    title: trusted ? "已授权" : "未授权",
                    tint: trusted ? PulsePalette.emerald : PulsePalette.amber,
                    fillOpacity: 0.14
                )

                if trusted {
                    Image(systemName: "info.circle")
                        .font(.system(size: 11, weight: .regular))
                        .foregroundStyle(Color.white.opacity(0.38))
                    Spacer(minLength: 0)
                } else {
                    Text("用于切回原窗与捕获桌面端确认")
                        .font(VigilSettingsTypography.caption)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    VigilActionButton(
                        title: "开启辅助功能",
                        icon: "lock.shield",
                        tone: .accent,
                        compact: true
                    ) {
                        PermissionDragOverlay.shared.openAccessibilitySettingsAndShow()
                    }
                    .layoutPriority(1)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 11)
            .help("用于桌面端窗口识别、一键切回原窗与 Antigravity 原生确认提醒")
        }
    }

    private var forwardingPolicySection: some View {
        VigilSettingsSection("窗口焦点与弹窗切换") {
            VigilSettingsRow(
                title: "工作窗口在前台时使用原弹窗",
                tooltip: "正在操作对应窗口时走原弹窗；切去其他窗口后改由灵动岛接管。"
            ) {
                VigilSegmentedPicker(
                    options: ForegroundDeferralMode.allCases,
                    selection: store.foregroundDeferralMode,
                    titleForOption: \.title,
                    expands: false
                ) { mode in
                    store.setForegroundDeferralMode(mode)
                }
            } footer: {
                Text(store.foregroundDeferralMode.summary)
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 2)
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "灵动岛直接作答 Antigravity 提问",
                description: "关闭则交回 AGY 原生弹窗作答"
            ) {
                VigilAnimatedToggle(
                    isOn: store.agyIslandQuestionReplyEnabled,
                    accessibilityTitle: "灵动岛直接作答 Antigravity 提问"
                ) { enabled in
                    store.setAgyIslandQuestionReplyEnabled(enabled)
                }
            }

            VigilSettingsDivider()

            VigilSettingsRow(
                title: "后台自动切页处理 Antigravity 弹窗",
                description: "默认关闭（推荐）。开启后会在后台短暂切至对应标签页尝试点击后再切回；关闭时保持零干扰的灵动岛提醒与一键回原窗口。"
            ) {
                VigilAnimatedToggle(
                    isOn: store.allowBackgroundTabSwitchApproval,
                    accessibilityTitle: "后台自动切页处理 Antigravity 弹窗"
                ) { enabled in
                    store.setAllowBackgroundTabSwitchApproval(enabled)
                }
            }
        }
    }

    @ViewBuilder
    private var sessionAllowlistSection: some View {
        let audit = store.approvalAudit
        let notice = store.lastApprovalRuleNotice?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        if audit.activeRules.isEmpty && notice.isEmpty {
            VigilCollapsibleSection(
                "本次会话临时白名单",
                summary: "当前 0 条"
            ) {
                Text("仅展示通过 Vigil 记住的本次会话同类放行；各工具原弹窗中的 Always Allow 由其自行管理。")
                    .font(VigilSettingsTypography.caption)
                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        } else {
            VigilSettingsSection("本次会话临时白名单（实时可撤销）") {
                if !notice.isEmpty {
                    HStack(spacing: 8) {
                        Image(systemName: "checkmark.circle")
                            .font(VigilSettingsTypography.control)
                            .foregroundStyle(PulsePalette.emerald)
                        Text(notice)
                            .font(VigilSettingsTypography.body)
                            .foregroundStyle(VigilSettingsTheme.rowTitleMuted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)

                    if !audit.activeRules.isEmpty {
                        VigilSettingsDivider()
                    }
                }

                if !audit.activeRules.isEmpty {
                    HStack(spacing: 6) {
                        Text("共 \(audit.activeRules.count) 条生效中")
                            .font(VigilSettingsTypography.control)
                            .monospacedDigit()
                            .foregroundStyle(VigilSettingsTheme.rowDescription)

                        Image(systemName: "info.circle")
                            .font(.system(size: 11, weight: .regular))
                            .foregroundStyle(Color.white.opacity(0.38))
                            .help("仅展示通过 Vigil 记住的会话级同类放行；AGY / Claude / Codex 原弹窗中的 Always Allow 由对应工具管理。")

                        Spacer(minLength: 8)

                        VigilGhostLinkButton(
                            title: "全部清空",
                            icon: nil,
                            tint: PulsePalette.coral
                        ) {
                            store.clearAllAlwaysAllowRules()
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)

                    VigilSettingsDivider()

                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(audit.activeRules.enumerated()), id: \.element.id) { index, rule in
                            if index > 0 {
                                VigilSettingsDivider()
                            }
                            HStack(spacing: 10) {
                                VigilSoftTag(
                                    title: AgentBrand.displayName(for: rule.agentType),
                                    tint: PulsePalette.sky,
                                    fillOpacity: 0.14
                                )

                                Text(rule.displayLabel.isEmpty ? rule.pattern : rule.displayLabel)
                                    .font(VigilSettingsTypography.bodyCode)
                                    .foregroundStyle(VigilSettingsTheme.rowTitle)
                                    .lineLimit(1)
                                    .truncationMode(.middle)

                                Text("· \(rule.projectName) · 自动放行 \(rule.hitCount) 次")
                                    .font(VigilSettingsTypography.caption)
                                    .monospacedDigit()
                                    .foregroundStyle(VigilSettingsTheme.rowDescription)
                                    .lineLimit(1)
                                    .truncationMode(.tail)

                                Spacer(minLength: 8)

                                VigilActionButton(title: "撤销", tone: .neutral, compact: true) {
                                    store.revokeAlwaysAllowRule(sessionId: rule.sessionId, ruleKey: rule.ruleKey)
                                }
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 11)
                        }
                    }
                }
            }
        }
    }

    // MARK: - Subtab 3: 审计记录

    private var auditLedgerContent: some View {
        let totalCount = store.approvalAudit.records.count
        let records = filteredAuditRecords

        return VigilSettingsSection("最近拦截记录", isFirst: true) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .center, spacing: 8) {
                    auditFilterRow(
                        label: "来源",
                        options: ApprovalAuditSourceFilter.allCases,
                        selection: sourceFilter,
                        title: \.title
                    ) { next in
                        sourceFilter = next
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

                HStack(alignment: .center, spacing: 10) {
                    auditFilterRow(
                        label: "结果",
                        options: ApprovalAuditOutcomeFilter.allCases,
                        selection: outcomeFilter,
                        title: \.title,
                        dotColor: { option in
                            switch option {
                            case .all: return nil
                            case .allow: return PulsePalette.emerald
                            case .denyOrBlock: return PulsePalette.coral
                            case .timeout: return Color.white.opacity(0.42)
                            }
                        }
                    ) { next in
                        outcomeFilter = next
                    }

                    Rectangle()
                        .fill(VigilSettingsTheme.rowDivider)
                        .frame(width: 1, height: 14)

                    auditFilterRow(
                        label: "风险",
                        options: ApprovalAuditRiskFilter.allCases,
                        selection: riskFilter,
                        title: \.title,
                        dotColor: { option in
                            switch option {
                            case .all: return nil
                            case .high: return PulsePalette.coral
                            case .medium: return PulsePalette.amber
                            case .low: return PulsePalette.emerald
                            }
                        }
                    ) { next in
                        riskFilter = next
                    }

                    Spacer(minLength: 0)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)

            VigilSettingsDivider()

            if records.isEmpty {
                HStack(spacing: 10) {
                    Text(
                        totalCount == 0
                            ? "暂无确认或拦截记录"
                            : "当前筛选条件下没有匹配记录。"
                    )
                    .font(VigilSettingsTypography.body)
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .fixedSize(horizontal: false, vertical: true)

                    Spacer(minLength: 8)

                    if totalCount > 0 {
                        VigilActionButton(title: "重置筛选", tone: .neutral, compact: true) {
                            sourceFilter = .all
                            riskFilter = .all
                            outcomeFilter = .all
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            } else {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(records.enumerated()), id: \.element.id) { index, record in
                        if index > 0 {
                            VigilSettingsDivider()
                        }
                        auditRecordRow(record)
                    }
                }
            }
        }
    }

    private func auditRecordRow(_ record: ApprovalAuditRecord) -> some View {
        let isEfficiencyGuard = (record.ruleId ?? "").hasPrefix("efficiency_")
        let riskMeta = Self.riskMeta(record.riskLevel)
        let outcomeColor = isEfficiencyGuard ? PulsePalette.amber : Self.outcomeColor(record.outcome)
        let outcomeTitle = isEfficiencyGuard && record.outcome == .policyBlock ? "省流拦截" : record.outcome.label
        let isVigilRule = ApprovalAuditFilter.source(for: record) == .vigilPolicy

        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Circle()
                    .fill(outcomeColor)
                    .frame(width: 6, height: 6)

                Text(isEfficiencyGuard ? "省流拦截" : (isVigilRule ? "Vigil 规则" : "原窗口确认"))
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

                Spacer(minLength: 8)

                Text(Self.relativeTimeLabel(for: record.ts))
                    .font(VigilSettingsTypography.caption)
                    .monospacedDigit()
                    .foregroundStyle(VigilSettingsTheme.metaText)
                    .lineLimit(1)

                if let rowAction = Self.auditRecordRowAction(for: record) {
                    switch rowAction {
                    case .viewRules:
                        VigilGhostLinkButton(
                            title: "查看规则",
                            icon: "slider.horizontal.3",
                            tint: VigilSettingsTheme.metaText
                        ) {
                            selectSubtab(.vigilPreGate)
                        }
                        .help("该操作由 Vigil 规则触发，点击前往规则列表查看或调整")
                    case .convertToRule(let prefillDraft):
                        VigilGhostLinkButton(title: "转为规则", icon: "plus", tint: PulsePalette.sky) {
                            selectSubtab(.vigilPreGate)
                            openAddRuleForm(with: prefillDraft)
                            navigation?.requestScroll(to: "vigil-add-rule-form")
                        }
                        .help("根据这条记录快速创建拦截规则")
                    }
                }
            }

            Text(Self.auditDetailLine(for: record))
                .font(VigilSettingsTypography.code)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    // MARK: - Helpers

    private func auditFilterRow<Option: Hashable>(
        label: String,
        options: [Option],
        selection: Option,
        title: @escaping (Option) -> String,
        dotColor: ((Option) -> Color?)? = nil,
        onSelect: @escaping (Option) -> Void
    ) -> some View {
        HStack(alignment: .center, spacing: 6) {
            Text(label)
                .font(VigilSettingsTypography.captionMedium)
                .foregroundStyle(VigilSettingsTheme.metaText)
                .fixedSize()

            HStack(spacing: 4) {
                ForEach(options, id: \.self) { option in
                    VigilFilterPill(
                        title: title(option),
                        dotColor: dotColor?(option),
                        isSelected: option == selection
                    ) {
                        onSelect(option)
                    }
                }
            }
        }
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
        editProjectCwd = rule.scope == .privateProject ? (normalizedRuleCwd ?? defaultProjectCwd) : defaultProjectCwd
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
            if !knownProjects.contains(where: { $0.cwd == normalizedCwd })
                && !customProjects.contains(where: { $0.cwd == normalizedCwd }) {
                customProjects.append(option)
            }
            addProjectCwd = normalizedCwd
        } else {
            addProjectCwd = defaultProjectCwd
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
            localSubtab = .vigilPreGate
            navigation.rulesSubtab = .vigilPreGate
            selectedPreGateCategory = .commandGuards
            openAddRuleForm(with: draft)
            navigation.requestScroll(to: "vigil-add-rule-form")
        } else if let artifact = navigation.consumePendingInspectPolicyArtifact() {
            pendingInspectRuleIdForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingDeliveryContractDraftForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            localSubtab = .vigilPreGate
            navigation.rulesSubtab = .vigilPreGate
            selectedPreGateCategory = .commandGuards
            handleInspectPolicyArtifact(artifact)
        } else if let ruleId = navigation.consumePendingInspectPolicyRuleId() {
            pendingInspectArtifactForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingDeliveryContractDraftForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            localSubtab = .vigilPreGate
            navigation.rulesSubtab = .vigilPreGate
            selectedPreGateCategory = .commandGuards
            handleInspectPolicyRuleId(ruleId)
        } else if let codeDraft = navigation.consumePendingCodeRuleDraft() {
            pendingInspectArtifactForLoad = nil
            pendingInspectRuleIdForLoad = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingDeliveryContractDraftForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            localSubtab = .vigilPreGate
            navigation.rulesSubtab = .vigilPreGate
            selectedPreGateCategory = .codeRules
            pendingCodeRuleDraftForSection = codeDraft
            navigation.requestScroll(to: "vigil-add-code-rule-form")
        } else if let codeRuleId = navigation.consumePendingInspectCodeRuleId() {
            pendingInspectArtifactForLoad = nil
            pendingInspectRuleIdForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingDeliveryContractDraftForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            localSubtab = .vigilPreGate
            navigation.rulesSubtab = .vigilPreGate
            selectedPreGateCategory = .codeRules
            pendingInspectCodeRuleIdForSection = codeRuleId
            navigation.requestScroll(to: "policy-code-rule-\(codeRuleId)")
        } else if let contractDraft = navigation.consumePendingDeliveryContractDraft() {
            pendingInspectArtifactForLoad = nil
            pendingInspectRuleIdForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingInspectDeliveryContractIdForSection = nil
            localSubtab = .vigilPreGate
            navigation.rulesSubtab = .vigilPreGate
            selectedPreGateCategory = .deliveryContracts
            pendingDeliveryContractDraftForSection = contractDraft
            navigation.requestScroll(to: "vigil-add-delivery-contract-form")
        } else if let contractId = navigation.consumePendingInspectDeliveryContractId() {
            pendingInspectArtifactForLoad = nil
            pendingInspectRuleIdForLoad = nil
            pendingCodeRuleDraftForSection = nil
            pendingInspectCodeRuleIdForSection = nil
            pendingDeliveryContractDraftForSection = nil
            localSubtab = .vigilPreGate
            navigation.rulesSubtab = .vigilPreGate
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

    private func handleInspectPolicyRuleId(_ ruleId: String) {
        if let matchedUserRule = userRules.first(where: { $0.id == ruleId }) {
            pendingInspectRuleIdForLoad = nil
            openEditRule(matchedUserRule)
            navigation?.requestScroll(to: "policy-rule-\(matchedUserRule.id)")
        } else if let matchedRepoRule = repoRules.first(where: { $0.id == ruleId }) {
            pendingInspectRuleIdForLoad = nil
            isRepoRulesExpanded = true
            navigation?.requestScroll(to: "policy-rule-\(matchedRepoRule.id)")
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

    private func scheduleCopyPromptReset(for rowKey: String) {
        copyFeedbackResetTask?.cancel()
        copiedHookPromptKey = rowKey
        copyFeedbackResetTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled, copiedHookPromptKey == rowKey else { return }
            copiedHookPromptKey = nil
        }
    }

    private static func hookIssueRowKey(sourceId: String, issue: ThirdPartyHookIssue) -> String {
        "\(sourceId)::\(issue.id)"
    }

    private static func hookCleanupResultKey(for result: SourceControlResult) -> String {
        "\(result.sourceId)::\(result.ok)::\(result.message ?? "")"
    }

    private static func resolvedConfigPath(
        issue: ThirdPartyHookIssue,
        source: AgentSourceStatus
    ) -> String? {
        if let path = issue.configPath?.trimmingCharacters(in: .whitespacesAndNewlines),
           !path.isEmpty {
            return path
        }
        if let path = source.hookConfigPath?.trimmingCharacters(in: .whitespacesAndNewlines),
           !path.isEmpty {
            return path
        }
        return nil
    }

    private static func uniqueCommands(for issue: ThirdPartyHookIssue) -> [String]? {
        var seen: Set<String> = []
        var result: [String] = []
        for entry in issue.entries {
            let trimmed = entry.command.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty && seen.insert(trimmed).inserted {
                result.append(trimmed)
            }
        }
        return result.isEmpty ? nil : result
    }

    private static func hookOverviewTooltip(for source: AgentSourceStatus) -> String {
        let base: String = switch source.id {
        case ManagedAgentSourceId.claudeCode.rawValue:
            "Claude Code：接管原生命令确认与 AskUserQuestion 问答 · 点击前往「AI 工具接入」页开启或卸载 Hook"
        case ManagedAgentSourceId.codex.rawValue:
            "Codex（CLI 与桌面端）：通过 hooks.json 接管原生命令确认与问答 · 点击前往「AI 工具接入」页开启或卸载 Hook"
        case ManagedAgentSourceId.workbuddy.rawValue:
            "WorkBuddy（桌面端）：通过 settings.json 接管原生授权与问答 · 点击前往「AI 工具接入」页开启或卸载 Hook"
        case ManagedAgentSourceId.antigravity.rawValue:
            "Antigravity（桌面端）：PreToolUse Hook 问答与高危拦截（配合下方辅助功能镜像）· 点击前往「AI 工具接入」页开启或卸载 Hook"
        case ManagedAgentSourceId.pi.rawValue:
            "Pi：通过 Vigil 扩展转发命令授权并联动高危拦截 · 点击前往「AI 工具接入」页开启或卸载 Hook"
        case ManagedAgentSourceId.dsh.rawValue:
            "DeepSeek Harness：通过 Claude 兼容 Hook 转发授权与问答 · 点击前往「AI 工具接入」页开启或卸载 Hook"
        case ManagedAgentSourceId.copilot.rawValue:
            "GitHub Copilot CLI：通过 hooks/vigil.json 采集运行事件并执行命令/代码拦截（不支持弹窗确认）· 点击前往「AI 工具接入」页开启或卸载 Hook"
        default:
            "\(AgentBrand.displayName(for: source.id))：Hook 接入配置 · 点击前往「AI 工具接入」页开启或卸载 Hook"
        }

        var notes: [String] = []
        if source.hookDrifted && !source.hookInstalled {
            notes.append("原已开启的 Hook 似乎被外部配置移除 · 点击前往「AI 工具接入」页恢复")
        }
        if !source.hookIssues.isEmpty {
            notes.append("注意：检测到 \(source.hookIssues.count) 项第三方 Hook 问题（见下方冲突检查）")
        }
        if notes.isEmpty {
            return base
        }
        return "\(base)\n\(notes.joined(separator: "\n"))"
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

    private static func riskMeta(_ risk: ApprovalRiskLevel) -> (title: String, tint: Color) {
        switch risk {
        case .high:
            return ("高危", PulsePalette.coral)
        case .medium:
            return ("中危", PulsePalette.amber)
        case .low:
            return ("低危", PulsePalette.emerald)
        }
    }

    private static func outcomeColor(_ outcome: ApprovalAuditOutcome) -> Color {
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

    private static func auditDetailLine(for record: ApprovalAuditRecord) -> String {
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
            let clipped = singleLine.count > 120 ? String(singleLine.prefix(120)) + "…" : singleLine
            parts.append(clipped)
        } else if let matched = record.matchedPattern?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !matched.isEmpty {
            parts.append(matched)
        }
        return parts.joined(separator: " · ")
    }

    private static func relativeTimeLabel(for rawTs: Double, now: Date = Date()) -> String {
        guard rawTs > 0, rawTs.isFinite else { return "" }
        let tsMs = rawTs < 100_000_000_000 ? rawTs * 1000 : rawTs
        let deltaSeconds = max(0, Int((now.timeIntervalSince1970 * 1000 - tsMs) / 1000))
        if deltaSeconds < 60 { return "刚刚" }
        if deltaSeconds < 3600 { return "\(deltaSeconds / 60) 分钟前" }
        if deltaSeconds < 86400 { return "\(deltaSeconds / 3600) 小时前" }
        return "\(deltaSeconds / 86400) 天前"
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

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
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
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isHovered)
        .help("编辑此规则")
        .accessibilityLabel(isActive ? "收起编辑此规则" : "编辑此规则")
    }
}

struct RuleDeleteIconButton: View {
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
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
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isHovered)
        .help("删除此规则")
    }
}

private struct HookSourcePillButton: View {
    let source: AgentSourceStatus
    let compactName: String
    let tooltip: String
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false

    private var highestIssueLevel: HookHealthDisplayHelper.HookCoexistenceLevel? {
        let levels = source.hookIssues.map { HookHealthDisplayHelper.coexistenceLevel(for: $0) }
        if levels.contains(.broken) { return .broken }
        if levels.contains(.approvalOverlap) { return .approvalOverlap }
        if levels.contains(.serialInfo) { return .serialInfo }
        return nil
    }
    private var isHookDrifted: Bool { source.hookDrifted && !source.hookInstalled }

    private var fillColor: Color {
        if source.hookInstalled {
            return PulsePalette.emerald.opacity(0.14)
        }
        if isHookDrifted {
            return PulsePalette.amber.opacity(0.08)
        }
        return VigilSettingsTheme.insetSurface
    }

    private var borderColor: Color {
        if source.hookInstalled {
            return PulsePalette.emerald.opacity(isHovered ? 0.45 : 0.28)
        }
        if isHookDrifted {
            return PulsePalette.amber.opacity(isHovered ? 0.56 : 0.42)
        }
        return Color.white.opacity(isHovered ? 0.18 : 0.08)
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                AgentLogoView(agentType: source.id, isProcessing: false, size: 14)

                Text(compactName)
                    .font(VigilSettingsTypography.controlStrong)
                    .foregroundStyle(
                        source.hookInstalled || source.detectedOnDisk || isHookDrifted
                            ? VigilSettingsTheme.rowTitle
                            : VigilSettingsTheme.metaText
                    )
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)

                Spacer(minLength: 2)

                if let issueLevel = highestIssueLevel {
                    let dotTint: Color = switch issueLevel {
                    case .broken: PulsePalette.coral
                    case .approvalOverlap: PulsePalette.amber
                    case .serialInfo: PulsePalette.sky
                    }
                    Circle()
                        .fill(dotTint)
                        .frame(width: 6, height: 6)
                }

                if source.hookInstalled {
                    Image(systemName: "checkmark.circle.fill")
                        .font(VigilSettingsTypography.controlStrong)
                        .foregroundStyle(PulsePalette.emerald)
                } else if isHookDrifted {
                    Text("已丢失")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.amber)
                        .fixedSize(horizontal: true, vertical: false)
                } else if source.detectedOnDisk {
                    Text("未开")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(PulsePalette.amber.opacity(0.88))
                        .fixedSize(horizontal: true, vertical: false)
                } else {
                    Text("未安装")
                        .font(VigilSettingsTypography.captionMedium)
                        .foregroundStyle(VigilSettingsTheme.metaText)
                        .fixedSize(horizontal: true, vertical: false)
                }

                Image(systemName: "arrow.up.forward")
                    .font(VigilSettingsTypography.captionStrong)
                    .foregroundStyle(
                        isHovered
                            ? VigilSettingsTheme.rowTitle
                            : VigilSettingsTheme.metaText.opacity(0.85)
                    )
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                    .fill(fillColor)
                    .overlay(
                        RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous)
                            .stroke(borderColor, lineWidth: 1)
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: VigilSettingsRadius.control, style: .continuous))
        }
        .buttonStyle(.plain)
        .focusable(false)
        .focusEffectDisabled()
        .onHover { isHovered = $0 }
        .animation(reduceMotion ? nil : VigilSettingsMotion.hover, value: isHovered)
        .help(tooltip)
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
