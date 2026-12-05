import Foundation

// ============================================================================
// LocalApprovalBriefAnalyzer — Swift 侧纯确定性 0-Token 审批决策简报分析器
// ----------------------------------------------------------------------------
// 专用于绕过后端 InteractionBroker 的请求（如 Antigravity 原生 AX 审批卡、
// 以及旧版 Daemon 未附带 brief 字段的权限弹窗），在客户端本地即时产出中文
// `ApprovalDecisionBrief`，杜绝裸露英文 `Allow ...?` 模板并补齐风险评级、
// 风险因子、关键目标、危险片段高亮与高危保护。
// ============================================================================

public enum LocalApprovalBriefAnalyzer {
    /// 纯确定性解析审批请求，返回结构化 `ApprovalDecisionBrief`。
    public static func analyze(
        command: String?,
        toolName: String? = nil,
        reason: String? = nil,
        cwd: String? = nil
    ) -> ApprovalDecisionBrief {
        let trimmedCommand = command?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawTool = toolName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let normalizedTool = rawTool.lowercased()

        // 1. 非 Shell 工具优先判定（规划确认 / 读写文件 / 网页检索 / MCP 工具）
        if exitPlanToolNames.contains(normalizedTool) {
            return ApprovalDecisionBrief(
                riskLevel: .low,
                headline: "确认执行规划方案",
                factors: ["规划确认"],
                targets: [],
                riskHighlights: []
            )
        }

        if readToolNames.contains(normalizedTool) || isAllowReadTemplate(normalizedTool) {
            return ApprovalDecisionBrief(
                riskLevel: .low,
                headline: "读取或检索项目文件",
                factors: ["纯只读"],
                targets: extractNonShellTargets(trimmedCommand),
                riskHighlights: []
            )
        }

        if writeToolNames.contains(normalizedTool) || isAllowWriteTemplate(normalizedTool) {
            let isSensitive = isSensitivePathText(trimmedCommand)
            let targets = extractNonShellTargets(trimmedCommand)
            let highlights = trimmedCommand.isEmpty ? [] : [exactHighlight(trimmedCommand)]
            if isSensitive {
                return ApprovalDecisionBrief(
                    riskLevel: .high,
                    headline: "修改敏感配置或系统文件",
                    factors: ["敏感路径", "写入文件"],
                    targets: targets,
                    riskHighlights: highlights
                )
            }
            return ApprovalDecisionBrief(
                riskLevel: .medium,
                headline: "修改项目代码文件",
                factors: ["修改工作区"],
                targets: targets,
                riskHighlights: highlights
            )
        }

        if webReadToolNames.contains(normalizedTool) {
            return ApprovalDecisionBrief(
                riskLevel: .low,
                headline: "访问外部网页检索信息",
                factors: ["外网只读"],
                targets: extractNonShellTargets(trimmedCommand),
                riskHighlights: []
            )
        }

        if isMcpTool(normalizedTool) {
            return ApprovalDecisionBrief(
                riskLevel: .medium,
                headline: "调用 MCP 扩展工具",
                factors: ["工具调用"],
                targets: extractNonShellTargets(trimmedCommand),
                riskHighlights: []
            )
        }

        // 2. 无命令文本时：兜底中文标题，绝不透出英文 `Allow ...?`
        if trimmedCommand.isEmpty {
            return analyzeToolFallback(rawTool: rawTool, reason: reason)
        }

        // 3. 命令行解析（支持 `&&` / `||` / `;` / `|` 复合命令分段取最高风险）
        return analyzeShellCommand(trimmedCommand, initialCwd: cwd)
    }

    // MARK: - Tool Classification Sets

    private static let exitPlanToolNames: Set<String> = [
        "exitplanmode",
        "exit_plan_mode",
    ]

    private static let readToolNames: Set<String> = [
        "read",
        "glob",
        "grep",
        "ls",
        "read_file",
        "view_file",
        "list_dir",
    ]

    private static let writeToolNames: Set<String> = [
        "write",
        "edit",
        "multiedit",
        "multi_edit",
        "notebookedit",
        "edit_file",
        "write_file",
        "write_to_file",
        "create_file",
        "replace_file_content",
        "multi_replace_file_content",
        "replace_string_in_file",
        "str_replace",
        "str_replace_editor",
        "patch_file",
        "apply_patch",
    ]

    private static let webReadToolNames: Set<String> = [
        "webfetch",
        "websearch",
    ]

    private static let pipeExecTargets: Set<String> = [
        "sh", "bash", "zsh", "dash", "ksh", "python", "python3", "node", "ruby", "perl",
    ]

    private static let pureReadOnlyCmds: Set<String> = [
        "ls", "cat", "head", "tail", "rg", "grep", "find", "pgrep", "ps", "pwd", "echo",
        "printf", "wc", "which", "type", "whoami", "id", "date", "uname", "realpath",
        "dirname", "basename", "readlink", "file", "du", "df", "stat", "tree", "jq",
        "awk", "sort", "uniq", "cut", "tr", "diff", "less", "more", "true", "false",
        "env", "printenv",
    ]

    private static let gitReadSubcmds: Set<String> = [
        "status", "diff", "log", "show", "branch", "rev-parse", "ls-files", "grep",
        "blame", "describe", "remote",
    ]

    private static let gitMutationSubcmds: Set<String> = [
        "commit", "checkout", "switch", "merge", "rebase", "cherry-pick", "stash",
        "push", "add", "revert", "pull", "am", "apply", "reset", "clean", "tag", "restore",
    ]

    private static let systemPathPrefixes: [String] = [
        "/etc", "/system", "/usr", "/bin", "/sbin", "/library", "/var", "/opt",
    ]

    private static let harmlessPrefixes: Set<String> = [
        "env", "command", "builtin", "noglob", "time", "nice",
    ]

    private static let testScriptNames: Set<String> = [
        "test", "vitest", "jest", "pytest", "unit", "e2e",
    ]

    private static let buildCheckScriptNames: Set<String> = [
        "build", "typecheck", "lint", "check", "verify", "format:check",
    ]

    // MARK: - Fallback Analysis

    private static func isAllowReadTemplate(_ normalizedTool: String) -> Bool {
        normalizedTool == "allow read access to this path?" || normalizedTool == "allow read access to this path"
    }

    private static func isAllowWriteTemplate(_ normalizedTool: String) -> Bool {
        normalizedTool == "allow write access to this path?" || normalizedTool == "allow write access to this path"
    }

    private static func isMcpTool(_ normalizedTool: String) -> Bool {
        normalizedTool.hasPrefix("mcp_")
            || normalizedTool == "call_mcp_tool"
            || normalizedTool == "allow using this mcp tool?"
            || normalizedTool == "allow using this mcp tool"
    }

    private static func analyzeToolFallback(rawTool: String, reason: String?) -> ApprovalDecisionBrief {
        let stripped = stripEnglishAllowTemplate(rawTool)
        let headline: String
        if containsChinese(stripped) {
            headline = stripped
        } else if let cleanReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !cleanReason.isEmpty,
                  containsChinese(cleanReason) {
            headline = cleanReason
        } else {
            headline = "请求授权执行操作"
        }

        return ApprovalDecisionBrief(
            riskLevel: .medium,
            headline: headline,
            factors: ["待确认"],
            targets: [],
            riskHighlights: []
        )
    }

    private static func stripEnglishAllowTemplate(_ raw: String) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.lowercased().hasPrefix("allow ") {
            text = String(text.dropFirst(6)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        while let last = text.last, last == "?" || last == "." {
            text.removeLast()
        }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func containsChinese(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            (0x4E00...0x9FFF).contains(scalar.value)
                || (0x3400...0x4DBF).contains(scalar.value)
        }
    }

    // MARK: - Shell Parsing Models

    private struct RawToken {
        let text: String
        let raw: String
        let wasQuoted: Bool
    }

    private struct SegmentEval {
        let risk: ApprovalRiskLevel
        let priority: Int
        let factors: [String]
        let targets: [String]
        let highlight: String?
        let headlineHint: String?
        let isTestSuite: Bool
        let isBuildCheck: Bool
        let isGitRead: Bool
        let isGitAdd: Bool
        let isGitAddAll: Bool
        let isGitCommit: Bool
    }

    private static func riskRank(_ level: ApprovalRiskLevel) -> Int {
        switch level {
        case .low: return 0
        case .medium: return 1
        case .high: return 2
        }
    }

    private static func maxRisk(_ lhs: ApprovalRiskLevel, _ rhs: ApprovalRiskLevel) -> ApprovalRiskLevel {
        riskRank(lhs) >= riskRank(rhs) ? lhs : rhs
    }

    // MARK: - Quote-Aware Shell Splitting

    private static func splitOutsideQuotes(
        _ input: String,
        matchDelimiter: (_ chars: [Character], _ index: Int) -> Int
    ) -> [String] {
        let chars = Array(input)
        var parts: [String] = []
        var start = 0
        var inSingle = false
        var inDouble = false
        var inBacktick = false
        var parenDepth = 0

        var i = 0
        while i < chars.count {
            let ch = chars[i]
            if inSingle {
                if ch == "'" { inSingle = false }
                i += 1
                continue
            }
            if ch == "\\" {
                i += 2
                continue
            }
            if inDouble {
                if ch == "\"" { inDouble = false }
                i += 1
                continue
            }
            if inBacktick {
                if ch == "`" { inBacktick = false }
                i += 1
                continue
            }
            if ch == "'" {
                inSingle = true
                i += 1
                continue
            }
            if ch == "\"" {
                inDouble = true
                i += 1
                continue
            }
            if ch == "`" {
                inBacktick = true
                i += 1
                continue
            }
            if ch == "(" {
                parenDepth += 1
                i += 1
                continue
            }
            if ch == ")", parenDepth > 0 {
                parenDepth -= 1
                i += 1
                continue
            }
            if parenDepth == 0 {
                let len = matchDelimiter(chars, i)
                if len > 0 {
                    let piece = String(chars[start..<i]).trimmingCharacters(in: .whitespacesAndNewlines)
                    if !piece.isEmpty { parts.append(piece) }
                    i += len
                    start = i
                    continue
                }
            }
            i += 1
        }

        if start <= chars.count {
            let tail = String(chars[start..<chars.count]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !tail.isEmpty { parts.append(tail) }
        }
        return parts
    }

    private static func splitStatements(_ command: String) -> [String] {
        splitOutsideQuotes(command) { chars, i in
            let ch = chars[i]
            if i + 1 < chars.count {
                let next = chars[i + 1]
                if (ch == "&" && next == "&") || (ch == "|" && next == "|") {
                    return 2
                }
            }
            if ch == ";" || ch == "\n" {
                return 1
            }
            return 0
        }
    }

    private static func splitPipeSegments(_ statement: String) -> [String] {
        splitOutsideQuotes(statement) { chars, i in
            guard chars[i] == "|" else { return 0 }
            if i + 1 < chars.count && chars[i + 1] == "|" { return 0 }
            if i > 0 && chars[i - 1] == "|" { return 0 }
            return 1
        }
    }

    private static func tokenizeSegment(_ segment: String) -> [RawToken] {
        let chars = Array(segment)
        var tokens: [RawToken] = []
        var i = 0

        while i < chars.count {
            while i < chars.count && chars[i].isWhitespace {
                i += 1
            }
            if i >= chars.count { break }

            let tokenStart = i
            var text = ""
            var wasQuoted = false
            var inSingle = false
            var inDouble = false
            var inBacktick = false

            while i < chars.count {
                let ch = chars[i]
                if !inSingle && !inDouble && !inBacktick && ch.isWhitespace {
                    break
                }
                if inSingle {
                    if ch == "'" {
                        inSingle = false
                    } else {
                        text.append(ch)
                    }
                    i += 1
                    continue
                }
                if ch == "\\" {
                    if i + 1 < chars.count {
                        text.append(chars[i + 1])
                        i += 2
                    } else {
                        i += 1
                    }
                    continue
                }
                if inDouble {
                    if ch == "\"" {
                        inDouble = false
                    } else {
                        text.append(ch)
                    }
                    i += 1
                    continue
                }
                if inBacktick {
                    if ch == "`" {
                        inBacktick = false
                    } else {
                        text.append(ch)
                    }
                    i += 1
                    continue
                }
                if ch == "'" {
                    inSingle = true
                    wasQuoted = true
                    i += 1
                    continue
                }
                if ch == "\"" {
                    inDouble = true
                    wasQuoted = true
                    i += 1
                    continue
                }
                if ch == "`" {
                    inBacktick = true
                    wasQuoted = true
                    i += 1
                    continue
                }
                text.append(ch)
                i += 1
            }

            let raw = String(chars[tokenStart..<i])
            if !raw.isEmpty {
                tokens.append(RawToken(text: text, raw: raw, wasQuoted: wasQuoted))
            }
        }
        return tokens
    }

    // MARK: - Redirection & Prefix Stripping

    private static func extractRedirections(_ tokens: [RawToken]) -> (
        cleanTokens: [RawToken],
        writeTargets: [String],
        hasNonNullWriteRedir: Bool
    ) {
        var clean: [RawToken] = []
        var writeTargets: [String] = []
        var hasWriteRedir = false

        var i = 0
        while i < tokens.count {
            let tok = tokens[i]
            if !tok.wasQuoted {
                let t = tok.text
                if t == ">" || t == ">>" || t == "1>" || t == "1>>" || t == "2>" || t == "2>>" || t == "&>" || t == "&>>" {
                    if i + 1 < tokens.count {
                        let target = tokens[i + 1].text
                        if target != "/dev/null" && !target.hasPrefix("&") {
                            hasWriteRedir = true
                            writeTargets.append(target)
                        }
                        i += 2
                        continue
                    }
                }
                if isFdMergeToken(t) {
                    i += 1
                    continue
                }
                if let inlineTarget = parseInlineWriteRedirection(t) {
                    if inlineTarget != "/dev/null" && !inlineTarget.hasPrefix("&") {
                        hasWriteRedir = true
                        writeTargets.append(inlineTarget)
                    }
                    i += 1
                    continue
                }
            }
            clean.append(tok)
            i += 1
        }
        return (clean, writeTargets, hasWriteRedir)
    }

    private static func isFdMergeToken(_ text: String) -> Bool {
        text == "2>&1" || text == "1>&2" || text == ">&1" || text == ">&2"
    }

    private static func parseInlineWriteRedirection(_ text: String) -> String? {
        for prefix in ["1>>", "2>>", "&>>", ">>", "1>", "2>", "&>", ">"] {
            if text.hasPrefix(prefix), text.count > prefix.count {
                return String(text.dropFirst(prefix.count))
            }
        }
        return nil
    }

    private static func isEnvAssignmentToken(_ tok: RawToken) -> Bool {
        guard !tok.wasQuoted, let eq = tok.text.firstIndex(of: "=") else { return false }
        let name = String(tok.text[..<eq])
        guard let first = name.first, first.isLetter || first == "_" else { return false }
        return name.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" }
    }

    private static func stripHarmlessPrefixes(_ tokens: [RawToken]) -> [RawToken] {
        var idx = 0
        while idx < tokens.count {
            let tok = tokens[idx]
            if isEnvAssignmentToken(tok) {
                idx += 1
                continue
            }
            let base = cmdBasename(tok.text)
            if harmlessPrefixes.contains(base) {
                idx += 1
                while idx < tokens.count {
                    let next = tokens[idx]
                    if isEnvAssignmentToken(next) {
                        idx += 1
                        continue
                    }
                    if next.text.hasPrefix("-") {
                        if (next.text == "-n" || next.text == "-u") && idx + 1 < tokens.count {
                            idx += 2
                        } else {
                            idx += 1
                        }
                        continue
                    }
                    break
                }
                continue
            }
            break
        }
        return Array(tokens.dropFirst(idx))
    }

    private static func cmdBasename(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let slash = trimmed.lastIndex(of: "/") else { return trimmed }
        return String(trimmed[trimmed.index(after: slash)...])
    }

    private static func exactHighlight(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: - Compound Shell Analysis

    private static func analyzeShellCommand(_ command: String, initialCwd: String?) -> ApprovalDecisionBrief {
        let statements = splitStatements(command)
        var overallRisk: ApprovalRiskLevel = .low
        var evals: [SegmentEval] = []

        var highFactors: [String] = []
        var mediumFactors: [String] = []
        var lowFactors: [String] = []
        var targets: [String] = []
        var highHighlights: [String] = []
        var mediumHighlights: [String] = []

        var hasGitAdd = false
        var hasGitAddAll = false
        var hasGitCommit = false
        var hasTestSuite = false
        var hasBuildCheck = false
        var hasGitRead = false

        for stmt in statements {
            let pipeSegments = splitPipeSegments(stmt)
            if pipeSegments.isEmpty { continue }

            // 管道级远程脚本执行检查：`curl ... | sh` / `wget ... | bash`
            if pipeSegments.count >= 2, let pipeExecEval = detectPipeRemoteExecution(stmt: stmt, pipeSegments: pipeSegments) {
                evals.append(pipeExecEval)
                overallRisk = maxRisk(overallRisk, pipeExecEval.risk)
                highFactors.append(contentsOf: pipeExecEval.factors)
                if let h = pipeExecEval.highlight { highHighlights.append(h) }
                targets.append(contentsOf: pipeExecEval.targets)
            }

            for seg in pipeSegments {
                let rawTokens = tokenizeSegment(seg)
                if rawTokens.isEmpty { continue }

                let (cleanTokens, writeTargets, hasNonNullWriteRedir) = extractRedirections(rawTokens)
                let tokens = stripHarmlessPrefixes(cleanTokens)
                if tokens.isEmpty { continue }

                let firstBin = cmdBasename(tokens[0].text)
                if firstBin == "cd" || firstBin == "pushd" || firstBin == "popd" || firstBin == "export" || firstBin == "unset" {
                    continue
                }

                let eval = evaluateSingleCommand(
                    rawSegment: seg,
                    tokens: tokens,
                    hasWriteRedir: hasNonNullWriteRedir,
                    writeTargets: writeTargets
                )
                evals.append(eval)
                overallRisk = maxRisk(overallRisk, eval.risk)

                switch eval.risk {
                case .high:
                    highFactors.append(contentsOf: eval.factors)
                    if let h = eval.highlight { highHighlights.append(h) }
                case .medium:
                    mediumFactors.append(contentsOf: eval.factors)
                    if let h = eval.highlight { mediumHighlights.append(h) }
                case .low:
                    lowFactors.append(contentsOf: eval.factors)
                }

                targets.append(contentsOf: eval.targets)
                if eval.isGitAdd { hasGitAdd = true }
                if eval.isGitAddAll { hasGitAddAll = true }
                if eval.isGitCommit { hasGitCommit = true }
                if eval.isTestSuite { hasTestSuite = true }
                if eval.isBuildCheck { hasBuildCheck = true }
                if eval.isGitRead { hasGitRead = true }
            }
        }

        // 兜底：全是空语句/注释/环境变量赋值等
        if evals.isEmpty {
            return ApprovalDecisionBrief(
                riskLevel: .medium,
                headline: "执行终端命令",
                factors: ["终端执行"],
                targets: [],
                riskHighlights: []
            )
        }

        // Factors 合并与一致性过滤：overallRisk != .low 时绝不允许混入 "纯只读"
        var orderedFactors: [String] = []
        if overallRisk == .medium && hasGitCommit {
            orderedFactors.append("写入本地仓库")
            if hasGitAddAll {
                orderedFactors.append("暂存全部变更")
            } else if hasGitAdd {
                orderedFactors.append("修改暂存区")
            }
        }

        let rawFactorPool = highFactors + mediumFactors + lowFactors
        for factor in rawFactorPool where !factor.isEmpty {
            if overallRisk != .low && factor == "纯只读" { continue }
            if !orderedFactors.contains(factor) {
                orderedFactors.append(factor)
            }
            if orderedFactors.count >= 3 { break }
        }

        if orderedFactors.isEmpty {
            orderedFactors = [overallRisk == .low ? "纯只读" : "终端执行"]
        }

        // Targets 去重、过滤过长文本（如超长 commit message），最多保留 2 个
        var dedupTargets: [String] = []
        for target in targets {
            let clean = target.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty, clean != ".", clean.count <= 48 else { continue }
            if !dedupTargets.contains(clean) {
                dedupTargets.append(clean)
            }
            if dedupTargets.count >= 2 { break }
        }

        // Risk highlights：仅在非低危时展示，优先高危，确保均为 command 精确子串
        var riskHighlights: [String] = []
        if overallRisk != .low {
            for h in highHighlights where !h.isEmpty && command.contains(h) {
                if !riskHighlights.contains(h) {
                    riskHighlights.append(h)
                }
                if riskHighlights.count >= 3 { break }
            }
            if riskHighlights.count < 3 && overallRisk == .medium {
                for h in mediumHighlights where !h.isEmpty && command.contains(h) {
                    if !riskHighlights.contains(h) {
                        riskHighlights.append(h)
                    }
                    if riskHighlights.count >= 3 { break }
                }
            }
        }

        let headline = buildCompoundHeadline(
            overallRisk: overallRisk,
            evals: evals,
            hasGitAdd: hasGitAdd,
            hasGitCommit: hasGitCommit,
            hasTestSuite: hasTestSuite,
            hasBuildCheck: hasBuildCheck,
            hasGitRead: hasGitRead
        )

        return ApprovalDecisionBrief(
            riskLevel: overallRisk,
            headline: headline,
            factors: orderedFactors,
            targets: dedupTargets,
            riskHighlights: riskHighlights
        )
    }

    private static func detectPipeRemoteExecution(stmt: String, pipeSegments: [String]) -> SegmentEval? {
        var hasRemoteFetch = false
        var hasPipeShell = false
        var urlTarget: String?

        for (index, seg) in pipeSegments.enumerated() {
            let tokens = stripHarmlessPrefixes(tokenizeSegment(seg))
            guard let first = tokens.first else { continue }
            let bin = cmdBasename(first.text)
            if index < pipeSegments.count - 1 && (bin == "curl" || bin == "wget") {
                hasRemoteFetch = true
                urlTarget = urlTarget ?? extractUrlTarget(Array(tokens.dropFirst()))
            }
            if index > 0 && pipeExecTargets.contains(bin) {
                hasPipeShell = true
            }
        }

        guard hasRemoteFetch && hasPipeShell else { return nil }
        return SegmentEval(
            risk: .high,
            priority: 100,
            factors: ["远程脚本执行"],
            targets: urlTarget.map { [$0] } ?? [],
            highlight: exactHighlight(stmt),
            headlineHint: "下载并直接执行远程脚本",
            isTestSuite: false,
            isBuildCheck: false,
            isGitRead: false,
            isGitAdd: false,
            isGitAddAll: false,
            isGitCommit: false
        )
    }

    // MARK: - Single Command Evaluation

    private static func evaluateSingleCommand(
        rawSegment: String,
        tokens: [RawToken],
        hasWriteRedir: Bool,
        writeTargets: [String]
    ) -> SegmentEval {
        let bin = cmdBasename(tokens[0].text)
        let args = Array(tokens.dropFirst())
        let argTexts = args.map(\.text)

        var risk: ApprovalRiskLevel = .low
        var priority = 10
        var factors: [String] = []
        var targets: [String] = []
        var headlineHint: String?
        var highlight: String?

        // 横切检查：破坏性 SQL & 敏感路径 & 写重定向
        if isDestructiveSQL(rawSegment) {
            risk = maxRisk(risk, .high)
            priority = max(priority, 92)
            factors.append("破坏性SQL")
            headlineHint = "执行破坏性数据库操作"
            highlight = exactHighlight(rawSegment)
        }

        if isSensitivePathText(rawSegment) {
            risk = maxRisk(risk, .high)
            priority = max(priority, 85)
            factors.append("敏感路径")
            if headlineHint == nil {
                headlineHint = "访问或修改敏感路径文件"
            }
            highlight = exactHighlight(rawSegment)
        }

        if hasWriteRedir {
            risk = maxRisk(risk, .medium)
            priority = max(priority, 45)
            factors.append("修改工作区")
            if headlineHint == nil {
                headlineHint = "修改或移动本地文件"
            }
            highlight = highlight ?? exactHighlight(rawSegment)
            targets.append(contentsOf: writeTargets.map(formatDisplayTarget))
        }

        // 1. 提权命令 (`sudo` / `doas` / `su`)
        if bin == "sudo" || bin == "doas" || bin == "su" {
            var innerIdx = 1
            while innerIdx < tokens.count && tokens[innerIdx].text.hasPrefix("-") {
                if (tokens[innerIdx].text == "-u" || tokens[innerIdx].text == "-g") && innerIdx + 1 < tokens.count {
                    innerIdx += 2
                } else {
                    innerIdx += 1
                }
            }
            var mergedFactors = ["系统提权"] + factors
            var resolvedHeadline = "以管理员权限执行系统命令"
            var resolvedTargets = targets
            if innerIdx < tokens.count {
                let inner = evaluateSingleCommand(
                    rawSegment: rawSegment,
                    tokens: Array(tokens.dropFirst(innerIdx)),
                    hasWriteRedir: false,
                    writeTargets: []
                )
                mergedFactors.append(contentsOf: inner.factors)
                resolvedTargets.append(contentsOf: inner.targets)
                if inner.factors.contains("强制删除") {
                    resolvedHeadline = "提权并递归强制删除文件或目录"
                }
            }
            return SegmentEval(
                risk: .high,
                priority: 98,
                factors: mergedFactors,
                targets: resolvedTargets,
                highlight: exactHighlight(rawSegment),
                headlineHint: resolvedHeadline,
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        // 2. `rm`
        if bin == "rm" {
            let (recursive, force, rmTargets) = extractRmFlagsAndTargets(args)
            targets.append(contentsOf: rmTargets.map(formatDisplayTarget))
            let touchesSystem = rmTargets.contains { isSystemPath($0) }
            if (recursive && force) || recursive || touchesSystem {
                return SegmentEval(
                    risk: .high,
                    priority: 96,
                    factors: ["强制删除"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "递归强制删除文件或目录",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 55),
                factors: ["修改工作区"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "删除本地文件",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        // 3. `chmod` / `chown`
        if bin == "chmod" {
            let is777 = argTexts.contains { arg in
                arg == "777" || arg == "0777" || arg.hasSuffix(",777") || arg.hasSuffix(",0777") || arg == "a+rwx" || arg == "+s"
            }
            targets.append(contentsOf: extractNonFlagArgs(args).map(formatDisplayTarget))
            if is777 {
                return SegmentEval(
                    risk: .high,
                    priority: 94,
                    factors: ["危险权限"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "修改文件为全局高危权限",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 50),
                factors: ["修改工作区"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "修改或移动本地文件",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        if bin == "chown" {
            targets.append(contentsOf: extractNonFlagArgs(args).map(formatDisplayTarget))
            return SegmentEval(
                risk: .high,
                priority: 90,
                factors: ["属主变更"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: "修改文件所有者",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        // 4. `kill` / `pkill` / `killall` / `launchctl` / `open`
        if bin == "kill" || bin == "pkill" || bin == "killall" {
            let isSigKill = hasSigKillFlag(argTexts)
            targets.append(contentsOf: extractNonFlagArgsSkippingValues(args, valueFlags: ["-s", "-u", "-t", "-U", "-g"]))
            if isSigKill {
                return SegmentEval(
                    risk: .high,
                    priority: 93,
                    factors: ["强制杀进程"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "强制终止运行中的进程",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 48),
                factors: ["进程管理"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "管理本地服务或进程",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        if bin == "launchctl" || bin == "open" {
            targets.append(contentsOf: extractNonFlagArgs(args).map(formatDisplayTarget))
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 46),
                factors: ["进程管理"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "管理本地服务或进程",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        // 5. `git`
        if bin == "git" {
            return evaluateGitCommand(
                rawSegment: rawSegment,
                tokens: tokens,
                baseRisk: risk,
                basePriority: priority,
                baseFactors: factors,
                baseTargets: targets,
                baseHighlight: highlight,
                baseHeadlineHint: headlineHint
            )
        }

        // 6. `curl` / `wget` / `ssh` / `scp` / `sftp` / `gh`
        if bin == "curl" || bin == "wget" {
            if let url = extractUrlTarget(args) {
                targets.append(url)
            }
            if hasOutboundNetworkFlag(argTexts) {
                return SegmentEval(
                    risk: .high,
                    priority: 88,
                    factors: ["外发数据"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "向外部网络发送数据",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 44),
                factors: ["访问网络"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "访问外部网络资源",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        if bin == "ssh" || bin == "scp" || bin == "sftp" || bin == "gh" {
            targets.append(contentsOf: extractNonFlagArgs(args).map(formatDisplayTarget))
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 44),
                factors: ["访问网络"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "访问外部网络或远端主机",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        // 7. 包管理 / 构建 / 测试运行器
        if bin == "npm" || bin == "pnpm" || bin == "yarn" || bin == "bun" {
            let sub = argTexts.first ?? ""
            if sub == "publish" {
                return SegmentEval(
                    risk: .high,
                    priority: 91,
                    factors: ["发布制品"] + factors,
                    targets: extractNonFlagArgs(Array(args.dropFirst())),
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "发布包到公共仓库",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            if ["install", "i", "add", "uninstall", "remove", "rm", "update", "upgrade", "ci"].contains(sub) {
                return SegmentEval(
                    risk: maxRisk(risk, .medium),
                    priority: max(priority, 62),
                    factors: ["安装依赖", "访问网络"] + factors,
                    targets: extractNonFlagArgs(Array(args.dropFirst())),
                    highlight: exactHighlight(rawSegment),
                    headlineHint: headlineHint ?? "安装或更新项目依赖",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            if sub == "test" || sub == "t" {
                return SegmentEval(
                    risk: risk,
                    priority: max(priority, 20),
                    factors: factors + ["测试与校验"],
                    targets: targets,
                    highlight: highlight,
                    headlineHint: headlineHint,
                    isTestSuite: risk == .low,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            if sub == "run", argTexts.count >= 2 {
                let script = argTexts[1]
                let lowerScript = script.lowercased()
                if isTestScriptName(lowerScript) {
                    return SegmentEval(
                        risk: risk,
                        priority: max(priority, 20),
                        factors: factors + ["测试与校验"],
                        targets: targets + [script],
                        highlight: highlight,
                        headlineHint: headlineHint,
                        isTestSuite: risk == .low,
                        isBuildCheck: false,
                        isGitRead: false,
                        isGitAdd: false,
                        isGitAddAll: false,
                        isGitCommit: false
                    )
                }
                if isBuildCheckScriptName(lowerScript) {
                    return SegmentEval(
                        risk: risk,
                        priority: max(priority, 18),
                        factors: factors + ["编译与校验"],
                        targets: targets + [script],
                        highlight: highlight,
                        headlineHint: headlineHint,
                        isTestSuite: false,
                        isBuildCheck: risk == .low,
                        isGitRead: false,
                        isGitAdd: false,
                        isGitAddAll: false,
                        isGitCommit: false
                    )
                }
                return SegmentEval(
                    risk: maxRisk(risk, .medium),
                    priority: max(priority, 40),
                    factors: factors + ["终端执行"],
                    targets: targets + [script],
                    highlight: highlight ?? exactHighlight(rawSegment),
                    headlineHint: headlineHint ?? "执行 \(script) 脚本",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 40),
                factors: factors + ["终端执行"],
                targets: targets + extractNonFlagArgs(args),
                highlight: highlight ?? exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "执行 \(bin) 命令",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        if bin == "npx" || bin == "bunx" {
            let tool = cmdBasename(argTexts.first ?? "")
            let lowerTool = tool.lowercased()
            if ["vitest", "jest", "pytest"].contains(lowerTool) {
                return SegmentEval(
                    risk: risk,
                    priority: max(priority, 20),
                    factors: factors + ["测试与校验"],
                    targets: targets,
                    highlight: highlight,
                    headlineHint: headlineHint,
                    isTestSuite: risk == .low,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            if ["tsc", "eslint", "prettier", "oxlint", "biome"].contains(lowerTool) {
                return SegmentEval(
                    risk: risk,
                    priority: max(priority, 18),
                    factors: factors + ["编译与校验"],
                    targets: targets,
                    highlight: highlight,
                    headlineHint: headlineHint,
                    isTestSuite: false,
                    isBuildCheck: risk == .low,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
        }

        if bin == "swift" || bin == "cargo" || bin == "go" {
            let sub = argTexts.first ?? ""
            if sub == "test" {
                let testTargets = extractNonFlagArgsSkippingValues(
                    Array(args.dropFirst()),
                    valueFlags: ["--package-path", "--filter", "-p", "--manifest-path", "--run"]
                )
                return SegmentEval(
                    risk: risk,
                    priority: max(priority, 20),
                    factors: factors + ["测试与校验"],
                    targets: targets + testTargets.map(formatDisplayTarget),
                    highlight: highlight,
                    headlineHint: headlineHint,
                    isTestSuite: risk == .low,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            if sub == "build" || sub == "check" || sub == "clippy" || sub == "vet" {
                return SegmentEval(
                    risk: risk,
                    priority: max(priority, 18),
                    factors: factors + ["编译与校验"],
                    targets: targets,
                    highlight: highlight,
                    headlineHint: headlineHint,
                    isTestSuite: false,
                    isBuildCheck: risk == .low,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            if bin == "cargo" && sub == "publish" {
                return SegmentEval(
                    risk: .high,
                    priority: 91,
                    factors: ["发布制品"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "发布 Rust Crate",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            if bin == "cargo" && ["add", "remove", "update"].contains(sub) {
                return SegmentEval(
                    risk: maxRisk(risk, .medium),
                    priority: max(priority, 62),
                    factors: ["安装依赖", "访问网络"] + factors,
                    targets: extractNonFlagArgs(Array(args.dropFirst())),
                    highlight: exactHighlight(rawSegment),
                    headlineHint: headlineHint ?? "安装或更新项目依赖",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
        }

        if bin == "pip" || bin == "pip3" || bin == "brew" || bin == "uv" || bin == "poetry" {
            let sub = argTexts.first ?? ""
            if ["install", "add", "uninstall", "upgrade", "reinstall"].contains(sub) {
                return SegmentEval(
                    risk: maxRisk(risk, .medium),
                    priority: max(priority, 62),
                    factors: ["安装依赖", "访问网络"] + factors,
                    targets: extractNonFlagArgs(Array(args.dropFirst())),
                    highlight: exactHighlight(rawSegment),
                    headlineHint: headlineHint ?? "安装或更新项目依赖",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            if ["list", "show", "info", "search", "freeze"].contains(sub) {
                return SegmentEval(
                    risk: risk,
                    priority: max(priority, 12),
                    factors: factors + ["纯只读"],
                    targets: targets,
                    highlight: highlight,
                    headlineHint: headlineHint,
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
        }

        if ["vitest", "jest", "pytest"].contains(bin) {
            return SegmentEval(
                risk: risk,
                priority: max(priority, 20),
                factors: factors + ["测试与校验"],
                targets: targets + extractNonFlagArgs(args).map(formatDisplayTarget),
                highlight: highlight,
                headlineHint: headlineHint,
                isTestSuite: risk == .low,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        if ["tsc", "eslint", "prettier", "swiftlint", "oxlint", "biome"].contains(bin) {
            return SegmentEval(
                risk: risk,
                priority: max(priority, 18),
                factors: factors + ["编译与校验"],
                targets: targets + extractNonFlagArgs(args).map(formatDisplayTarget),
                highlight: highlight,
                headlineHint: headlineHint,
                isTestSuite: false,
                isBuildCheck: risk == .low,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        // 8. 本地文件变更命令 (`mv` / `cp` / `mkdir` / `touch` / `sed -i` / `ln` / `tee` / `patch`)
        if ["mv", "cp", "mkdir", "touch", "ln", "tee", "patch"].contains(bin) {
            targets.append(contentsOf: extractNonFlagArgs(args).map(formatDisplayTarget))
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 52),
                factors: ["修改工作区"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "修改或移动本地文件",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        if bin == "sed" {
            let isInPlace = argTexts.contains { $0 == "-i" || $0.hasPrefix("-i") || $0 == "--in-place" }
            if isInPlace {
                let fileArgs = Array(extractNonFlagArgsSkippingValues(args, valueFlags: ["-e", "-f"]).dropFirst())
                targets.append(contentsOf: fileArgs.map(formatDisplayTarget))
                return SegmentEval(
                    risk: maxRisk(risk, .medium),
                    priority: max(priority, 52),
                    factors: ["修改工作区"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: headlineHint ?? "修改或移动本地文件",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            return SegmentEval(
                risk: risk,
                priority: max(priority, 12),
                factors: factors + ["纯只读"],
                targets: targets,
                highlight: highlight,
                headlineHint: headlineHint,
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        // 9. `find`（区分 `-delete` / `-exec` 与只读查找）
        if bin == "find" {
            let hasDelete = argTexts.contains("-delete")
            let hasExec = argTexts.contains { $0 == "-exec" || $0 == "-execdir" || $0 == "-ok" }
            let searchPaths = extractNonFlagArgs(args).filter { $0 != "(" && $0 != "!" }
            targets.append(contentsOf: searchPaths.map(formatDisplayTarget))
            if hasDelete {
                return SegmentEval(
                    risk: .high,
                    priority: 95,
                    factors: ["强制删除"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "查找并强制删除文件",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            if hasExec {
                return SegmentEval(
                    risk: maxRisk(risk, .medium),
                    priority: max(priority, 50),
                    factors: ["修改工作区"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: headlineHint ?? "批量执行查找命令",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false
                )
            }
            return SegmentEval(
                risk: risk,
                priority: max(priority, 12),
                factors: factors + ["纯只读"],
                targets: targets,
                highlight: highlight,
                headlineHint: headlineHint,
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        // 10. 纯只读命令
        if pureReadOnlyCmds.contains(bin) {
            let readTargets = extractNonFlagArgsSkippingValues(args, valueFlags: ["-n", "-c", "-d", "-t"])
            targets.append(contentsOf: readTargets.map(formatDisplayTarget))
            return SegmentEval(
                risk: risk,
                priority: max(priority, 12),
                factors: factors + ["纯只读"],
                targets: targets,
                highlight: highlight,
                headlineHint: headlineHint,
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false
            )
        }

        // 11. 未知终端命令兜底：保守判定为 `.medium`，带具体命令名（纯中文模板）
        let fallbackHeadline: String
        if let hint = headlineHint {
            fallbackHeadline = hint
        } else if !bin.isEmpty && !bin.lowercased().hasPrefix("allow") {
            fallbackHeadline = "执行 \(bin) 命令"
        } else {
            fallbackHeadline = "执行终端命令"
        }

        return SegmentEval(
            risk: maxRisk(risk, .medium),
            priority: max(priority, 35),
            factors: factors + ["终端执行"],
            targets: targets + extractNonFlagArgs(args).map(formatDisplayTarget),
            highlight: highlight ?? exactHighlight(rawSegment),
            headlineHint: fallbackHeadline,
            isTestSuite: false,
            isBuildCheck: false,
            isGitRead: false,
            isGitAdd: false,
            isGitAddAll: false,
            isGitCommit: false
        )
    }

    // MARK: - Git Subcommand Evaluation

    private static func evaluateGitCommand(
        rawSegment: String,
        tokens: [RawToken],
        baseRisk: ApprovalRiskLevel,
        basePriority: Int,
        baseFactors: [String],
        baseTargets: [String],
        baseHighlight: String?,
        baseHeadlineHint: String?
    ) -> SegmentEval {
        var subIdx = 1
        while subIdx < tokens.count && tokens[subIdx].text.hasPrefix("-") {
            let flag = tokens[subIdx].text
            if (flag == "-C" || flag == "-c" || flag == "--git-dir" || flag == "--work-tree") && subIdx + 1 < tokens.count {
                subIdx += 2
            } else {
                subIdx += 1
            }
        }

        let subcmd = subIdx < tokens.count ? tokens[subIdx].text : ""
        let subArgs = subIdx + 1 < tokens.count ? Array(tokens.dropFirst(subIdx + 1)) : []
        let subArgTexts = subArgs.map(\.text)

        var risk = baseRisk
        var priority = basePriority
        var factors = baseFactors
        var targets = baseTargets
        var highlight = baseHighlight
        var headlineHint = baseHeadlineHint
        var isGitRead = false
        var isGitAdd = false
        var isGitAddAll = false
        var isGitCommit = false

        switch subcmd {
        case "push":
            let isForce = subArgTexts.contains { arg in
                arg == "--force"
                    || arg == "-f"
                    || arg == "--force-with-lease"
                    || arg == "--force-if-includes"
                    || (arg.hasPrefix("+") && arg.count > 1)
            }
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))
            if isForce {
                risk = .high
                priority = max(priority, 97)
                factors.append("强制推送")
                headlineHint = "强制推送代码到远程仓库"
                highlight = exactHighlight(rawSegment)
            } else {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 70)
                factors.append("远端写入")
                headlineHint = headlineHint ?? "推送代码到远程仓库"
                highlight = highlight ?? exactHighlight(rawSegment)
            }

        case "reset":
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))
            if subArgTexts.contains("--hard") || subArgTexts.contains("--merge") {
                risk = .high
                priority = max(priority, 95)
                factors.append("破坏性重置")
                headlineHint = "回退或清空本地工作区改动"
                highlight = exactHighlight(rawSegment)
            } else {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 58)
                factors.append("Git 变更")
                headlineHint = headlineHint ?? "重置 Git 暂存区或分支"
                highlight = highlight ?? exactHighlight(rawSegment)
            }

        case "clean":
            let isForceClean = subArgTexts.contains { arg in
                arg == "--force" || (arg.hasPrefix("-") && !arg.hasPrefix("--") && arg.contains("f"))
            }
            if isForceClean {
                risk = .high
                priority = max(priority, 95)
                factors.append("破坏性重置")
                headlineHint = "回退或清空本地工作区改动"
                highlight = exactHighlight(rawSegment)
            } else {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 55)
                factors.append("Git 变更")
                headlineHint = headlineHint ?? "清理 Git 未跟踪文件"
                highlight = highlight ?? exactHighlight(rawSegment)
            }

        case "checkout":
            let discardsWorktree = subArgTexts.contains("--") || subArgTexts.contains(".")
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))
            if discardsWorktree {
                risk = .high
                priority = max(priority, 94)
                factors.append("破坏性重置")
                headlineHint = "回退或清空本地工作区改动"
                highlight = exactHighlight(rawSegment)
            } else {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 58)
                factors.append("Git 变更")
                headlineHint = headlineHint ?? "切换或检出 Git 分支"
                highlight = highlight ?? exactHighlight(rawSegment)
            }

        case "restore":
            let discardsWorktree = !subArgTexts.contains("--staged") || subArgTexts.contains("--worktree") || subArgTexts.contains(".")
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))
            if discardsWorktree {
                risk = .high
                priority = max(priority, 94)
                factors.append("破坏性重置")
                headlineHint = "回退或清空本地工作区改动"
                highlight = exactHighlight(rawSegment)
            } else {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 56)
                factors.append("Git 变更")
                headlineHint = headlineHint ?? "恢复 Git 暂存区文件"
                highlight = highlight ?? exactHighlight(rawSegment)
            }

        case "commit":
            isGitCommit = true
            risk = maxRisk(risk, .medium)
            priority = max(priority, 68)
            factors.append("写入本地仓库")
            headlineHint = headlineHint ?? "提交 Git 变更"
            highlight = highlight ?? "git commit"
            let commitPaths = extractNonFlagArgsSkippingValues(
                subArgs,
                valueFlags: ["-m", "--message", "-F", "--file", "-C", "--reuse-message", "-c", "--reedit-message", "--author", "--date", "-t", "--template", "-S", "--gpg-sign"]
            )
            targets.append(contentsOf: commitPaths.map(formatDisplayTarget))

        case "add":
            isGitAdd = true
            isGitAddAll = subArgTexts.contains { $0 == "-A" || $0 == "--all" || $0 == "." || $0 == "-u" || $0 == "--update" }
            risk = maxRisk(risk, .medium)
            priority = max(priority, 56)
            factors.append(isGitAddAll ? "暂存全部变更" : "修改暂存区")
            headlineHint = headlineHint ?? "暂存工作区变更到 Git"
            highlight = highlight ?? exactHighlight(rawSegment)
            targets.append(contentsOf: extractNonFlagArgs(subArgs).filter { $0 != "." }.map(formatDisplayTarget))

        case "switch":
            risk = maxRisk(risk, .medium)
            priority = max(priority, 58)
            factors.append("Git 变更")
            headlineHint = headlineHint ?? "切换 Git 分支"
            highlight = highlight ?? exactHighlight(rawSegment)
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))

        case "merge", "rebase", "cherry-pick":
            risk = maxRisk(risk, .medium)
            priority = max(priority, 64)
            factors.append("Git 变更")
            headlineHint = headlineHint ?? "合并或变基 Git 分支"
            highlight = highlight ?? exactHighlight(rawSegment)
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))

        case "stash":
            risk = maxRisk(risk, .medium)
            priority = max(priority, 58)
            factors.append("Git 变更")
            headlineHint = headlineHint ?? "暂存或恢复 Git 工作区"
            highlight = highlight ?? exactHighlight(rawSegment)
            targets.append(contentsOf: extractNonFlagArgsSkippingValues(subArgs, valueFlags: ["-m", "--message"]).map(formatDisplayTarget))

        case "branch":
            let isMutating = subArgTexts.contains {
                ["-D", "-d", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy"].contains($0)
            }
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))
            if isMutating {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 58)
                factors.append("Git 变更")
                headlineHint = headlineHint ?? "修改或删除 Git 分支"
                highlight = highlight ?? exactHighlight(rawSegment)
            } else {
                factors.append("纯只读")
                isGitRead = risk == .low
                priority = max(priority, 15)
            }

        default:
            if gitReadSubcmds.contains(subcmd) {
                factors.append("纯只读")
                isGitRead = risk == .low
                priority = max(priority, 15)
                let readTargets = extractNonFlagArgsSkippingValues(
                    subArgs,
                    valueFlags: ["-n", "--max-count", "--since", "--until", "--author", "--grep", "--format", "--pretty"]
                )
                targets.append(contentsOf: readTargets.map(formatDisplayTarget))
            } else if gitMutationSubcmds.contains(subcmd) || !subcmd.isEmpty {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 55)
                factors.append("Git 变更")
                headlineHint = headlineHint ?? "执行 Git 仓库变更操作"
                highlight = highlight ?? exactHighlight(rawSegment)
                targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))
            } else {
                factors.append("纯只读")
                isGitRead = risk == .low
            }
        }

        return SegmentEval(
            risk: risk,
            priority: priority,
            factors: factors,
            targets: targets,
            highlight: highlight,
            headlineHint: headlineHint,
            isTestSuite: false,
            isBuildCheck: false,
            isGitRead: isGitRead,
            isGitAdd: isGitAdd,
            isGitAddAll: isGitAddAll,
            isGitCommit: isGitCommit
        )
    }

    // MARK: - Compound Headline Selection

    private static func buildCompoundHeadline(
        overallRisk: ApprovalRiskLevel,
        evals: [SegmentEval],
        hasGitAdd: Bool,
        hasGitCommit: Bool,
        hasTestSuite: Bool,
        hasBuildCheck: Bool,
        hasGitRead: Bool
    ) -> String {
        if overallRisk == .high {
            let bestHigh = evals
                .filter { $0.risk == .high }
                .max { lhs, rhs in lhs.priority < rhs.priority }
            return bestHigh?.headlineHint ?? "执行高危系统命令"
        }

        if overallRisk == .medium {
            if hasGitCommit {
                return hasGitAdd ? "暂存并提交 Git 变更" : "提交 Git 变更"
            }
            let bestMedium = evals
                .filter { $0.risk == .medium }
                .max { lhs, rhs in lhs.priority < rhs.priority }
            return bestMedium?.headlineHint ?? "执行终端命令"
        }

        if hasTestSuite { return "运行项目测试套件" }
        if hasBuildCheck { return "执行代码构建与检查" }
        if hasGitRead { return "查看 Git 仓库状态与历史" }
        return "查看本地文件或进程状态"
    }

    // MARK: - Pattern & Target Helpers

    private static func extractNonFlagArgs(_ args: [RawToken]) -> [String] {
        args.compactMap { token in
            let t = token.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !t.isEmpty, !t.hasPrefix("-") else { return nil }
            return t
        }
    }

    private static func extractNonFlagArgsSkippingValues(_ args: [RawToken], valueFlags: Set<String>) -> [String] {
        var result: [String] = []
        var skipNext = false
        for token in args {
            let t = token.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if skipNext {
                skipNext = false
                continue
            }
            if t == "--" { continue }
            if t.hasPrefix("-") {
                if !t.contains("=") && valueFlags.contains(t) {
                    skipNext = true
                }
                continue
            }
            if !t.isEmpty {
                result.append(t)
            }
        }
        return result
    }

    private static func extractRmFlagsAndTargets(_ args: [RawToken]) -> (
        recursive: Bool,
        force: Bool,
        targets: [String]
    ) {
        var recursive = false
        var force = false
        var targets: [String] = []
        var afterDoubleDash = false

        for token in args {
            let t = token.text
            if !afterDoubleDash && t == "--" {
                afterDoubleDash = true
                continue
            }
            if !afterDoubleDash && t.hasPrefix("--") {
                if t == "--recursive" { recursive = true }
                if t == "--force" { force = true }
                continue
            }
            if !afterDoubleDash && t.hasPrefix("-") && t.count > 1 {
                if t.contains("r") || t.contains("R") { recursive = true }
                if t.contains("f") { force = true }
                continue
            }
            if !t.isEmpty {
                targets.append(t)
            }
        }
        return (recursive, force, targets)
    }

    private static func hasSigKillFlag(_ argTexts: [String]) -> Bool {
        for (idx, arg) in argTexts.enumerated() {
            let upper = arg.uppercased()
            if upper == "-9" || upper == "-SIGKILL" || upper == "-KILL" || upper == "SIGKILL" || upper == "KILL" {
                return true
            }
            if (arg == "-s" || arg == "--signal") && idx + 1 < argTexts.count {
                let nextUpper = argTexts[idx + 1].uppercased()
                if nextUpper == "9" || nextUpper == "SIGKILL" || nextUpper == "KILL" {
                    return true
                }
            }
        }
        return false
    }

    private static func hasOutboundNetworkFlag(_ argTexts: [String]) -> Bool {
        for (idx, arg) in argTexts.enumerated() {
            if ["-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "-F", "--form", "-T", "--upload-file", "--post-data", "--post-file"].contains(arg) {
                return true
            }
            if arg.hasPrefix("--data=") || arg.hasPrefix("--form=") || arg.hasPrefix("--upload-file=") {
                return true
            }
            if (arg.hasPrefix("-d") || arg.hasPrefix("-F") || arg.hasPrefix("-T")) && arg.count > 2 {
                return true
            }
            if (arg == "-X" || arg == "--request") && idx + 1 < argTexts.count {
                let method = argTexts[idx + 1].uppercased()
                if ["POST", "PUT", "DELETE", "PATCH"].contains(method) {
                    return true
                }
            }
            let upper = arg.uppercased()
            if upper.hasPrefix("-XPOST") || upper.hasPrefix("-XPUT") || upper.hasPrefix("-XDELETE") || upper.hasPrefix("-XPATCH")
                || upper.hasPrefix("--REQUEST=POST") || upper.hasPrefix("--REQUEST=PUT") || upper.hasPrefix("--REQUEST=DELETE") || upper.hasPrefix("--REQUEST=PATCH") {
                return true
            }
        }
        return false
    }

    private static func extractUrlTarget(_ args: [RawToken]) -> String? {
        for token in args {
            let t = token.text
            if t.hasPrefix("http://") || t.hasPrefix("https://") {
                if let url = URL(string: t), let host = url.host {
                    let path = url.path
                    if path.isEmpty || path == "/" { return host }
                    return "\(host)\(path.prefix(24))"
                }
                return formatDisplayTarget(t)
            }
        }
        return nil
    }

    private static func extractNonShellTargets(_ rawCommand: String) -> [String] {
        let trimmed = rawCommand.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let formatted = formatDisplayTarget(trimmed)
        return formatted.isEmpty ? [] : [formatted]
    }

    private static func formatDisplayTarget(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if trimmed.count <= 40 {
            return trimmed
        }
        let last = trimmed.split(separator: "/").last.map(String.init) ?? ""
        if !last.isEmpty && last.count <= 40 {
            return last
        }
        return String(trimmed.prefix(37)) + "..."
    }

    private static func isSystemPath(_ rawPath: String) -> Bool {
        let lower = rawPath.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower == "/" || lower == "~" || lower == "$home" || lower == "${home}" {
            return true
        }
        return systemPathPrefixes.contains { prefix in
            lower == prefix || lower.hasPrefix(prefix + "/")
        }
    }

    private static func isSensitivePathText(_ raw: String) -> Bool {
        let patterns = [
            #"(?:^|[/\s'"=@])\.env(?:\.(?:local|prod|production|dev|development|staging|test))?(?:$|[/\s'"])"#,
            #"(?:^|[/\s'"~])\.ssh(?:$|[/\s'"])"#,
            #"(?:^|[/\s'"~])\.aws(?:$|[/\s'"])"#,
            #"(?:^|[/\s'"~])\.gnupg(?:$|[/\s'"])"#,
            #"(?:^|[/\s'"~])(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub)?(?:$|[/\s'"])"#,
            #"(?:^|[/\s'"~])(?:\.?credentials(?:\.json)?|\.netrc|\.npmrc|\.pypirc)(?:$|[/\s'"])"#,
            #"(?:^|[\s'"=@])/etc(?:/|$|[\s'"])"#,
            #"(?:^|[\s'"=@])/System(?:/|$|[\s'"])"#,
            #"(?:^|[\s'"=@])/usr/local/bin(?:/|$|[\s'"])"#,
        ]
        return patterns.contains { pattern in
            raw.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
        }
    }

    private static func isDestructiveSQL(_ raw: String) -> Bool {
        let pattern = #"\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE(?:\s+TABLE)?|DELETE\s+FROM)\b"#
        return raw.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func isTestScriptName(_ lowerScript: String) -> Bool {
        testScriptNames.contains(lowerScript)
            || lowerScript.hasPrefix("test:")
            || lowerScript.hasPrefix("test-")
            || lowerScript.hasPrefix("test_")
    }

    private static func isBuildCheckScriptName(_ lowerScript: String) -> Bool {
        buildCheckScriptNames.contains(lowerScript)
            || lowerScript.hasPrefix("build:")
            || lowerScript.hasPrefix("lint:")
            || lowerScript.hasPrefix("check:")
            || lowerScript.hasPrefix("typecheck:")
    }
}
