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
        cwd: String? = nil,
        hasActiveWaveCheckpoint: Bool = false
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
                riskHighlights: [],
                reversibility: .readOnly,
                reversibilityReason: "纯只读，无副作用"
            )
        }

        if readToolNames.contains(normalizedTool) || isAllowReadTemplate(normalizedTool) {
            return ApprovalDecisionBrief(
                riskLevel: .low,
                headline: "读取或检索项目文件",
                factors: ["纯只读"],
                targets: extractNonShellTargets(trimmedCommand),
                riskHighlights: [],
                reversibility: .readOnly,
                reversibilityReason: "纯只读，无副作用"
            )
        }

        if writeToolNames.contains(normalizedTool) || isAllowWriteTemplate(normalizedTool) {
            let isSensitive = isSensitivePathText(trimmedCommand)
            let isOutside = !trimmedCommand.isEmpty && isOutsideCwdPath(unquotePath(trimmedCommand), cwd: cwd)
            let targets = extractNonShellTargets(trimmedCommand)
            let highlights = trimmedCommand.isEmpty ? [] : [exactHighlight(trimmedCommand)]
            if isSensitive {
                return ApprovalDecisionBrief(
                    riskLevel: .high,
                    headline: "修改敏感配置或系统文件",
                    factors: ["敏感路径", "写入文件"],
                    targets: targets,
                    riskHighlights: highlights,
                    reversibility: .localStateChange,
                    reversibilityReason: "修改项目外或敏感文件"
                )
            }
            if isOutside {
                return ApprovalDecisionBrief(
                    riskLevel: .medium,
                    headline: "修改项目代码文件",
                    factors: ["修改本地文件"],
                    targets: targets,
                    riskHighlights: highlights,
                    reversibility: .localStateChange,
                    reversibilityReason: "修改项目外或敏感文件"
                )
            }
            return ApprovalDecisionBrief(
                riskLevel: .medium,
                headline: "修改项目代码文件",
                factors: ["修改本地文件"],
                targets: targets,
                riskHighlights: highlights,
                reversibility: .reversibleLocal,
                reversibilityReason: "仅改本地代码，可用 Git 撤销"
            ).upgradedForActiveWaveCheckpoint(hasActiveWaveCheckpoint)
        }

        if webReadToolNames.contains(normalizedTool) {
            return ApprovalDecisionBrief(
                riskLevel: .low,
                headline: "访问外部网页检索信息",
                factors: ["外网只读"],
                targets: extractNonShellTargets(trimmedCommand),
                riskHighlights: [],
                reversibility: .readOnly,
                reversibilityReason: "纯只读，无副作用"
            )
        }

        if isMcpTool(normalizedTool) {
            return ApprovalDecisionBrief(
                riskLevel: .medium,
                headline: "调用 MCP 扩展工具",
                factors: ["工具调用"],
                targets: extractNonShellTargets(trimmedCommand),
                riskHighlights: [],
                reversibility: .localStateChange,
                reversibilityReason: "调用扩展工具，可能修改本地或外部数据"
            )
        }

        // 2. 无命令文本时：兜底中文标题，绝不透出英文 `Allow ...?`
        if trimmedCommand.isEmpty {
            return analyzeToolFallback(rawTool: rawTool, reason: reason)
        }

        // 3. 命令行解析（支持 `&&` / `||` / `;` / `|` 复合命令分段取最高风险）
        return analyzeShellCommand(
            trimmedCommand,
            initialCwd: cwd,
            hasActiveWaveCheckpoint: hasActiveWaveCheckpoint
        )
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
            riskHighlights: [],
            reversibility: .localStateChange,
            reversibilityReason: "未知操作，无法确认能否撤销"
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
        let reversibility: ApprovalReversibility
        let reversibilityReason: String
    }

    private static func reversibilityRank(_ value: ApprovalReversibility) -> Int {
        switch value {
        case .readOnly: return 0
        case .reversibleSnapshot: return 1
        case .reversibleLocal: return 2
        case .localStateChange: return 3
        case .irreversibleExternal: return 4
        }
    }

    private static func maxReversibility(
        _ lhs: (ApprovalReversibility, String),
        _ rhs: (ApprovalReversibility, String)
    ) -> (ApprovalReversibility, String) {
        reversibilityRank(rhs.0) > reversibilityRank(lhs.0) ? rhs : lhs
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
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return text }

        // 剥离前置 ENV=VAL 与无害包装命令（env/rtk/command/builtin/nohup/time），聚焦真正触发风险的命令动词与关键参数。
        let wrapperKeywords: Set<String> = ["env", "rtk", "command", "builtin", "nohup", "time"]
        let envValueFlags: Set<String> = ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]

        while true {
            guard let (firstWord, restIndex) = scanLeadingShellWord(in: text) else { break }
            let base = cmdBasename(firstWord)
            if firstWord.range(of: #"^[A-Za-z_][A-Za-z0-9_]*="#, options: .regularExpression) != nil {
                let remainder = text[restIndex...].trimmingCharacters(in: .whitespacesAndNewlines)
                if remainder.isEmpty { break }
                text = remainder
                continue
            }
            if wrapperKeywords.contains(base) {
                var cursor = text[restIndex...].trimmingCharacters(in: .whitespacesAndNewlines)
                if base == "env" {
                    while let (opt, optEnd) = scanLeadingShellWord(in: cursor) {
                        if opt == "--" {
                            cursor = cursor[optEnd...].trimmingCharacters(in: .whitespacesAndNewlines)
                            break
                        }
                        if envValueFlags.contains(opt) {
                            let afterOpt = cursor[optEnd...].trimmingCharacters(in: .whitespacesAndNewlines)
                            if let (_, valEnd) = scanLeadingShellWord(in: afterOpt) {
                                cursor = afterOpt[valEnd...].trimmingCharacters(in: .whitespacesAndNewlines)
                                continue
                            }
                            break
                        }
                        if opt == "-i" || opt == "--ignore-environment"
                            || opt.range(of: #"^[A-Za-z_][A-Za-z0-9_]*="#, options: .regularExpression) != nil {
                            cursor = cursor[optEnd...].trimmingCharacters(in: .whitespacesAndNewlines)
                            continue
                        }
                        break
                    }
                } else if base == "command" || base == "time" {
                    while let (opt, optEnd) = scanLeadingShellWord(in: cursor), opt == "-p" {
                        cursor = cursor[optEnd...].trimmingCharacters(in: .whitespacesAndNewlines)
                    }
                }
                if cursor.isEmpty { break }
                text = cursor
                continue
            }
            break
        }

        // 剥离末尾无害的 /dev/null 或 fd 合并重定向（如 `2>/dev/null`、`2>&1`）。
        while let range = text.range(
            of: #"\s+(?:(?:2>|1>|&>|>>|>)\s*/dev/null|2>&1|1>&2|>&2)\s*$"#,
            options: .regularExpression
        ) {
            let trimmed = String(text[..<range.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { break }
            text = trimmed
        }

        return text
    }

    private static func scanLeadingShellWord(in text: String) -> (word: String, endIndex: String.Index)? {
        let chars = Array(text)
        var i = 0
        while i < chars.count && chars[i].isWhitespace {
            i += 1
        }
        guard i < chars.count else { return nil }
        var word = ""
        var quote: Character? = nil
        var escaped = false
        while i < chars.count {
            let ch = chars[i]
            if escaped {
                word.append(ch)
                escaped = false
                i += 1
                continue
            }
            if ch == "\\", quote != "'" {
                word.append(ch)
                escaped = true
                i += 1
                continue
            }
            if let q = quote {
                word.append(ch)
                if ch == q { quote = nil }
                i += 1
                continue
            }
            if ch == "'" || ch == "\"" {
                quote = ch
                word.append(ch)
                i += 1
                continue
            }
            if ch.isWhitespace {
                break
            }
            word.append(ch)
            i += 1
        }
        let endIdx = text.index(text.startIndex, offsetBy: i)
        return (word, endIdx)
    }

    // MARK: - Compound Shell Analysis

    private static func analyzeShellCommand(
        _ command: String,
        initialCwd: String?,
        hasActiveWaveCheckpoint: Bool
    ) -> ApprovalDecisionBrief {
        let statements = splitStatements(command)
        var overallRisk: ApprovalRiskLevel = .low
        var overallReversibility: (ApprovalReversibility, String) = (.readOnly, "纯只读，无副作用")
        var effectiveCwd = initialCwd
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
                overallReversibility = maxReversibility(
                    overallReversibility,
                    (pipeExecEval.reversibility, pipeExecEval.reversibilityReason)
                )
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
                if firstBin == "cd" {
                    if tokens.count >= 2 {
                        let nextDir = tokens[1].text
                        if nextDir == "-" {
                            effectiveCwd = initialCwd
                        } else {
                            effectiveCwd = normalizeLexicalPath(resolveTargetPath(nextDir, currentCwd: effectiveCwd))
                        }
                    }
                    continue
                }
                if firstBin == "pushd" || firstBin == "popd" || firstBin == "export" || firstBin == "unset" {
                    continue
                }

                let eval = evaluateSingleCommand(
                    rawSegment: seg,
                    tokens: tokens,
                    hasWriteRedir: hasNonNullWriteRedir,
                    writeTargets: writeTargets,
                    currentCwd: effectiveCwd,
                    workspaceCwd: initialCwd
                )
                evals.append(eval)
                overallRisk = maxRisk(overallRisk, eval.risk)
                overallReversibility = maxReversibility(
                    overallReversibility,
                    (eval.reversibility, eval.reversibilityReason)
                )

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
                riskHighlights: [],
                reversibility: .localStateChange,
                reversibilityReason: "执行终端命令，可能修改本地文件或配置"
            )
        }

        // Factors 合并与一致性过滤：overallRisk != .low 时绝不允许混入 "纯只读"
        var orderedFactors: [String] = []
        if overallRisk == .medium && hasGitCommit {
            orderedFactors.append("写入本地仓库")
            if hasGitAddAll {
                orderedFactors.append("准备提交全部改动")
            } else if hasGitAdd {
                orderedFactors.append("准备提交部分改动")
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
            riskHighlights: riskHighlights,
            reversibility: overallReversibility.0,
            reversibilityReason: overallReversibility.1
        ).upgradedForActiveWaveCheckpoint(hasActiveWaveCheckpoint)
    }

    private static func detectPipeRemoteExecution(stmt: String, pipeSegments: [String]) -> SegmentEval? {
        var hasRemoteFetch = false
        var hasPipeShell = false
        var urlTarget: String?

        for (index, seg) in pipeSegments.enumerated() {
            let tokens = stripHarmlessPrefixes(tokenizeSegment(seg))
            guard let first = tokens.first else { continue }
            let bin = cmdBasename(first.text)
            if index < pipeSegments.count - 1 && (bin == "curl" || bin == "wget" || bin == "mtcurl") {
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
            isGitCommit: false,
            reversibility: .irreversibleExternal,
            reversibilityReason: "下载并执行远程脚本，不可本地回退"
        )
    }

    // MARK: - Single Command Evaluation

    private static func evaluateSingleCommand(
        rawSegment: String,
        tokens: [RawToken],
        hasWriteRedir: Bool,
        writeTargets: [String],
        currentCwd: String? = nil,
        workspaceCwd: String? = nil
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
        var rev: (ApprovalReversibility, String) = (.readOnly, "纯只读，无副作用")

        // 横切检查：破坏性 SQL & 敏感路径 & 写重定向（先屏蔽 -m/--message/--title/--body 与 echo/printf 等叙述性文本，避免误报）
        let scannableText = maskProseForRiskScan(rawSegment, tokens: tokens)
        if isDestructiveSQL(scannableText) {
            risk = maxRisk(risk, .high)
            priority = max(priority, 92)
            factors.append("破坏性SQL")
            headlineHint = "执行破坏性数据库操作"
            highlight = exactHighlight(rawSegment)
            rev = maxReversibility(rev, (.irreversibleExternal, "执行破坏性数据库操作，不可本地撤回"))
        }

        if isSensitivePathText(scannableText) {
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
            factors.append("修改本地文件")
            if headlineHint == nil {
                headlineHint = "修改或移动本地文件"
            }
            highlight = highlight ?? exactHighlight(rawSegment)
            targets.append(contentsOf: writeTargets.map(formatDisplayTarget))
            rev = maxReversibility(
                rev,
                localWriteReversibility(
                    targets: writeTargets,
                    currentCwd: currentCwd,
                    workspaceCwd: workspaceCwd,
                    rawSegment: rawSegment
                )
            )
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
            var mergedRev = maxReversibility(rev, (.localStateChange, "会修改系统设置、文件权限或后台进程"))
            if innerIdx < tokens.count {
                let inner = evaluateSingleCommand(
                    rawSegment: rawSegment,
                    tokens: Array(tokens.dropFirst(innerIdx)),
                    hasWriteRedir: false,
                    writeTargets: [],
                    currentCwd: currentCwd,
                    workspaceCwd: workspaceCwd
                )
                mergedFactors.append(contentsOf: inner.factors)
                resolvedTargets.append(contentsOf: inner.targets)
                mergedRev = maxReversibility(mergedRev, (inner.reversibility, inner.reversibilityReason))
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
                isGitCommit: false,
                reversibility: mergedRev.0,
                reversibilityReason: mergedRev.1
            )
        }

        // 2. `rm`
        if bin == "rm" {
            let (recursive, force, rmTargets) = extractRmFlagsAndTargets(args)
            targets.append(contentsOf: rmTargets.map(formatDisplayTarget))
            let touchesSystem = rmTargets.contains { isSystemPath($0) }
            if (recursive && force) || recursive || touchesSystem {
                let isCacheOnly = !rmTargets.isEmpty
                    && !touchesSystem
                    && rmTargets.allSatisfy {
                        isCacheDirectoryTarget($0)
                            && !isOutsideWorkspace($0, currentCwd: currentCwd, workspaceCwd: workspaceCwd)
                    }
                let rmRev: (ApprovalReversibility, String) = isCacheOnly
                    ? (.localStateChange, "删除构建缓存，可在本地重建")
                    : (.irreversibleExternal, "递归强删文件，无法直接撤回")
                let mergedRev = maxReversibility(rev, rmRev)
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
                    isGitCommit: false,
                    reversibility: mergedRev.0,
                    reversibilityReason: mergedRev.1
                )
            }
            let rmRev = maxReversibility(
                rev,
                localWriteReversibility(
                    targets: rmTargets,
                    currentCwd: currentCwd,
                    workspaceCwd: workspaceCwd,
                    rawSegment: rawSegment
                )
            )
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 55),
                factors: ["修改本地文件"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "删除本地文件",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false,
                reversibility: rmRev.0,
                reversibilityReason: rmRev.1
            )
        }

        // 3. `chmod` / `chown`
        if bin == "chmod" {
            let is777 = argTexts.contains { arg in
                arg == "777" || arg == "0777" || arg.hasSuffix(",777") || arg.hasSuffix(",0777") || arg == "a+rwx" || arg == "+s"
            }
            targets.append(contentsOf: extractNonFlagArgs(args).map(formatDisplayTarget))
            let permRev = maxReversibility(rev, (.localStateChange, "会修改系统设置、文件权限或后台进程"))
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
                    isGitCommit: false,
                    reversibility: permRev.0,
                    reversibilityReason: permRev.1
                )
            }
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 50),
                factors: ["修改本地文件"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "修改或移动本地文件",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false,
                reversibility: permRev.0,
                reversibilityReason: permRev.1
            )
        }

        if bin == "chown" {
            targets.append(contentsOf: extractNonFlagArgs(args).map(formatDisplayTarget))
            let permRev = maxReversibility(rev, (.localStateChange, "会修改系统设置、文件权限或后台进程"))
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
                isGitCommit: false,
                reversibility: permRev.0,
                reversibilityReason: permRev.1
            )
        }

        // 4. `kill` / `pkill` / `killall` / `launchctl` / `systemctl` / `open` / 系统安全工具
        if bin == "kill" || bin == "pkill" || bin == "killall" {
            let isSigKill = hasSigKillFlag(argTexts)
            targets.append(contentsOf: extractNonFlagArgsSkippingValues(args, valueFlags: ["-s", "-u", "-t", "-U", "-g"]))
            let procRev = maxReversibility(rev, (.localStateChange, "会修改系统设置、文件权限或后台进程"))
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
                    isGitCommit: false,
                    reversibility: procRev.0,
                    reversibilityReason: procRev.1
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
                isGitCommit: false,
                reversibility: procRev.0,
                reversibilityReason: procRev.1
            )
        }

        if bin == "launchctl" || bin == "systemctl" || bin == "open" || bin == "tccutil" {
            targets.append(contentsOf: extractNonFlagArgs(args).map(formatDisplayTarget))
            let procRev = maxReversibility(rev, (.localStateChange, "会修改系统设置、文件权限或后台进程"))
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 46),
                factors: ["进程管理"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "管理本地服务或系统状态",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false,
                reversibility: procRev.0,
                reversibilityReason: procRev.1
            )
        }

        if bin == "defaults" {
            let sub = argTexts.first?.lowercased() ?? ""
            targets.append(contentsOf: extractNonFlagArgs(Array(args.dropFirst())).map(formatDisplayTarget))
            if sub == "read" || sub == "read-type" || sub == "domains" || sub == "find" {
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
                    isGitCommit: false,
                    reversibility: rev.0,
                    reversibilityReason: rev.1
                )
            }
            let sysRev = maxReversibility(rev, (.localStateChange, "会修改系统设置、文件权限或后台进程"))
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 52),
                factors: ["系统配置"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "修改系统或应用偏好配置",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false,
                reversibility: sysRev.0,
                reversibilityReason: sysRev.1
            )
        }

        if bin == "codesign" || bin == "security" {
            let sub = argTexts.first?.lowercased() ?? ""
            let isVerifyOrRead = (bin == "codesign" && (argTexts.contains("--verify") || argTexts.contains("-v")) && !argTexts.contains("--sign") && !argTexts.contains("-s"))
                || (bin == "security" && (sub.hasPrefix("find-") || sub.hasPrefix("list-") || sub.hasPrefix("show-") || sub.hasPrefix("dump-")))
            targets.append(contentsOf: extractNonFlagArgs(args).map(formatDisplayTarget))
            if isVerifyOrRead {
                return SegmentEval(
                    risk: risk,
                    priority: max(priority, 14),
                    factors: factors + ["纯只读"],
                    targets: targets,
                    highlight: highlight,
                    headlineHint: headlineHint,
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false,
                    reversibility: rev.0,
                    reversibilityReason: rev.1
                )
            }
            let sysRev = maxReversibility(rev, (.localStateChange, "会修改系统设置、文件权限或后台进程"))
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 55),
                factors: ["签名与安全"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "修改代码签名或系统安全设置",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false,
                reversibility: sysRev.0,
                reversibilityReason: sysRev.1
            )
        }

        if bin == "mcak" {
            let sub = argTexts.first?.lowercased() ?? ""
            let sub2 = argTexts.dropFirst().first?.lowercased() ?? ""
            targets.append(contentsOf: extractNonFlagArgs(Array(args.dropFirst())).map(formatDisplayTarget))
            if sub == "release" {
                let relRev = maxReversibility(rev, (.irreversibleExternal, "打包并发布正式版本，涉及外部发布物"))
                return SegmentEval(
                    risk: .high,
                    priority: 91,
                    factors: ["发布制品"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "打包并发布 macOS 正式版本",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false,
                    reversibility: relRev.0,
                    reversibilityReason: relRev.1
                )
            }
            if sub == "doctor" || (sub == "update" && sub2 == "status") {
                return SegmentEval(
                    risk: risk,
                    priority: max(priority, 14),
                    factors: factors + ["纯只读"],
                    targets: targets,
                    highlight: highlight,
                    headlineHint: headlineHint,
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false,
                    reversibility: rev.0,
                    reversibilityReason: rev.1
                )
            }
            let mcakRev = maxReversibility(rev, (.localStateChange, "会重新构建、签名或重启本地应用"))
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 52),
                factors: ["本地构建与签名"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "构建并签名本地 macOS 应用",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false,
                reversibility: mcakRev.0,
                reversibilityReason: mcakRev.1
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
                baseHeadlineHint: headlineHint,
                baseReversibility: rev
            )
        }

        // 6. `curl` / `wget` / `mtcurl` / `ssh` / `scp` / `sftp` / `gh`
        if bin == "curl" || bin == "wget" || bin == "mtcurl" {
            if let url = extractUrlTarget(args) {
                targets.append(url)
            }
            let outboundHost = extractUrlHost(args)
            if hasOutboundNetworkFlag(argTexts) {
                let netRev = maxReversibility(rev, (.irreversibleExternal, "向外部服务发送修改请求"))
                return SegmentEval(
                    risk: .high,
                    priority: 88,
                    factors: ["外发数据"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: outboundHost.map { "向 \($0) 发送数据" } ?? "向外部网络发送数据",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false,
                    reversibility: netRev.0,
                    reversibilityReason: netRev.1
                )
            }
            let outputTargets = extractCurlOutputTargets(args)
            let netRev: (ApprovalReversibility, String)
            if !outputTargets.isEmpty {
                netRev = maxReversibility(
                    rev,
                    localWriteReversibility(
                        targets: outputTargets,
                        currentCwd: currentCwd,
                        workspaceCwd: workspaceCwd,
                        rawSegment: rawSegment
                    )
                )
            } else {
                netRev = rev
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
                isGitCommit: false,
                reversibility: netRev.0,
                reversibilityReason: netRev.1
            )
        }

        if bin == "gh" {
            targets.append(contentsOf: extractNonFlagArgs(args).map(formatDisplayTarget))
            let nonFlags = extractNonFlagArgs(args).map { $0.lowercased() }
            let sub = nonFlags.first ?? ""
            let action = nonFlags.dropFirst().first ?? ""
            let ghReadActions: Set<String> = ["view", "list", "status", "diff", "checks"]
            let isRead = ((sub == "pr" || sub == "release" || sub == "issue" || sub == "repo") && ghReadActions.contains(action))
                || (sub == "auth" && action == "status")
                || (sub == "api" && !hasOutboundNetworkFlag(argTexts) && !argTexts.contains(where: { $0 == "-f" || $0 == "-F" || $0 == "--field" || $0 == "--raw-field" }))
            if isRead {
                return SegmentEval(
                    risk: maxRisk(risk, .medium),
                    priority: max(priority, 44),
                    factors: ["访问网络"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: headlineHint ?? "查看远端 GitHub 仓库信息",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false,
                    reversibility: rev.0,
                    reversibilityReason: rev.1
                )
            }
            let isIrreversibleGh = sub == "pr" || sub == "release" || sub == "issue" || sub == "api"
            let ghRev = maxReversibility(
                rev,
                isIrreversibleGh
                    ? (.irreversibleExternal, "向远端代码托管平台提交不可逆操作")
                    : (.localStateChange, "修改 GitHub 登录或本地配置")
            )
            return SegmentEval(
                risk: maxRisk(risk, isIrreversibleGh ? .high : .medium),
                priority: max(priority, isIrreversibleGh ? 86 : 48),
                factors: [isIrreversibleGh ? "远端写入" : "访问网络"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "访问或修改远端 GitHub 资源",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false,
                reversibility: ghRev.0,
                reversibilityReason: ghRev.1
            )
        }

        if bin == "ssh" || bin == "scp" || bin == "sftp" {
            targets.append(contentsOf: extractNonFlagArgs(args).map(formatDisplayTarget))
            let remoteRev = maxReversibility(rev, (.localStateChange, "连接远端主机，可能修改远端或本地文件"))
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
                isGitCommit: false,
                reversibility: remoteRev.0,
                reversibilityReason: remoteRev.1
            )
        }

        // 6b. 部署 / 基础设施 / 云资源 / 数据库客户端
        if let infraEval = evaluateCloudInfraOrDbCommand(
            bin: bin,
            rawSegment: rawSegment,
            args: args,
            argTexts: argTexts,
            baseRisk: risk,
            basePriority: priority,
            baseFactors: factors,
            baseTargets: targets,
            baseHighlight: highlight,
            baseHeadlineHint: headlineHint,
            baseReversibility: rev,
            currentCwd: currentCwd,
            workspaceCwd: workspaceCwd
        ) {
            return infraEval
        }

        // 7. 包管理 / 构建 / 测试运行器
        if bin == "npm" || bin == "pnpm" || bin == "yarn" || bin == "bun" {
            let sub = argTexts.first ?? ""
            if sub == "publish" {
                let pubRev = maxReversibility(rev, (.irreversibleExternal, "发布包到公共仓库，无法本地撤回"))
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
                    isGitCommit: false,
                    reversibility: pubRev.0,
                    reversibilityReason: pubRev.1
                )
            }
            if ["install", "i", "add", "uninstall", "remove", "rm", "update", "upgrade", "ci"].contains(sub) {
                let pkgRev = maxReversibility(rev, (.localStateChange, "会安装或更新依赖包，不仅修改源码"))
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
                    isGitCommit: false,
                    reversibility: pkgRev.0,
                    reversibilityReason: pkgRev.1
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
                    isGitCommit: false,
                    reversibility: rev.0,
                    reversibilityReason: rev.1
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
                        isGitCommit: false,
                        reversibility: rev.0,
                        reversibilityReason: rev.1
                    )
                }
                if isBuildCheckScriptName(lowerScript) {
                    let isGeneratorBuild = lowerScript == "build" || lowerScript.hasPrefix("build:")
                    let checkRev = isGeneratorBuild
                        ? maxReversibility(rev, (.reversibleLocal, "仅改本地代码，可用 Git 撤销"))
                        : rev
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
                        isGitCommit: false,
                        reversibility: checkRev.0,
                        reversibilityReason: checkRev.1
                    )
                }
                if lowerScript == "format" || lowerScript == "fmt" || lowerScript.hasPrefix("format:") {
                    let fmtRev = maxReversibility(rev, (.reversibleLocal, "仅改本地代码，可用 Git 撤销"))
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
                        isGitCommit: false,
                        reversibility: fmtRev.0,
                        reversibilityReason: fmtRev.1
                    )
                }
                let scriptRev = maxReversibility(rev, (.localStateChange, "执行自定义脚本，可能修改本地文件或配置"))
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
                    isGitCommit: false,
                    reversibility: scriptRev.0,
                    reversibilityReason: scriptRev.1
                )
            }
            let npmFallbackRev = maxReversibility(rev, (.localStateChange, "执行包管理器命令，可能修改本地依赖或文件"))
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
                isGitCommit: false,
                reversibility: npmFallbackRev.0,
                reversibilityReason: npmFallbackRev.1
            )
        }

        if bin == "npx" || bin == "bunx" {
            var toolIdx = 0
            while toolIdx < args.count {
                let arg = args[toolIdx].text
                if arg == "-p" || arg == "--package" || arg == "-c" || arg == "--call" {
                    toolIdx += 2
                    continue
                }
                if arg.hasPrefix("-") {
                    toolIdx += 1
                    continue
                }
                break
            }
            if toolIdx < args.count {
                let innerTokens = Array(args.dropFirst(toolIdx))
                let innerTool = cmdBasename(innerTokens[0].text).lowercased()
                let innerArgs = innerTokens.dropFirst().map(\.text)
                if ["vitest", "jest", "pytest"].contains(innerTool) {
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
                        isGitCommit: false,
                        reversibility: rev.0,
                        reversibilityReason: rev.1
                    )
                }
                if ["tsc", "eslint", "prettier", "oxlint", "biome"].contains(innerTool) {
                    let isWriteMode = (innerTool == "tsc" && !innerArgs.contains("--noEmit") && !innerArgs.contains("--version"))
                        || ((innerTool == "eslint" || innerTool == "oxlint") && innerArgs.contains("--fix"))
                        || (innerTool == "prettier" && (innerArgs.contains("--write") || innerArgs.contains("-w")))
                        || (innerTool == "biome" && (innerArgs.contains("--write") || innerArgs.contains("--apply")))
                    let toolRev = isWriteMode
                        ? maxReversibility(
                            rev,
                            localWriteReversibility(
                                targets: extractNonFlagArgs(Array(innerTokens.dropFirst())),
                                currentCwd: currentCwd,
                                workspaceCwd: workspaceCwd,
                                rawSegment: rawSegment
                            )
                        )
                        : rev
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
                        isGitCommit: false,
                        reversibility: toolRev.0,
                        reversibilityReason: toolRev.1
                    )
                }
                return evaluateSingleCommand(
                    rawSegment: rawSegment,
                    tokens: innerTokens,
                    hasWriteRedir: hasWriteRedir,
                    writeTargets: writeTargets,
                    currentCwd: currentCwd,
                    workspaceCwd: workspaceCwd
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
                    isGitCommit: false,
                    reversibility: rev.0,
                    reversibilityReason: rev.1
                )
            }
            if sub == "build" || sub == "check" || sub == "clippy" || sub == "vet" {
                let buildRev = sub == "build"
                    ? maxReversibility(rev, (.reversibleLocal, "仅改本地代码，可用 Git 撤销"))
                    : rev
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
                    isGitCommit: false,
                    reversibility: buildRev.0,
                    reversibilityReason: buildRev.1
                )
            }
            if bin == "cargo" && sub == "publish" {
                let pubRev = maxReversibility(rev, (.irreversibleExternal, "发布包到公共仓库，无法本地撤回"))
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
                    isGitCommit: false,
                    reversibility: pubRev.0,
                    reversibilityReason: pubRev.1
                )
            }
            if bin == "cargo" && ["add", "remove", "update"].contains(sub) {
                let pkgRev = maxReversibility(rev, (.localStateChange, "会安装或更新依赖包，不仅修改源码"))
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
                    isGitCommit: false,
                    reversibility: pkgRev.0,
                    reversibilityReason: pkgRev.1
                )
            }
        }

        if bin == "mvn" || bin == "mvnw" || bin == "gradle" || bin == "gradlew" {
            let goals = extractNonFlagArgsSkippingValues(
                args,
                valueFlags: ["-f", "-pl", "-P", "-s", "-gs", "-T", "-t", "-l", "-p", "-b", "-c", "-I", "--settings", "--global-settings", "--projects", "--file", "--project-dir", "--build-file", "--init-script"]
            ).map { $0.lowercased() }
            let isDeployGoal = goals.contains { g in
                g == "deploy" || g == "publish" || g.hasSuffix(":deploy") || g.hasSuffix(":publish") || g.contains("release:perform")
            }
            if isDeployGoal {
                let pubRev = maxReversibility(rev, (.irreversibleExternal, "发布构建制品到远端仓库，无法本地撤回"))
                return SegmentEval(
                    risk: .high,
                    priority: 91,
                    factors: ["发布制品"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "发布 Java 构建制品",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false,
                    reversibility: pubRev.0,
                    reversibilityReason: pubRev.1
                )
            }
            let isTestGoal = goals.contains { g in
                g == "test" || g == "verify" || g == "check" || g == "integration-test"
                    || g.hasSuffix(":test") || g.hasSuffix(":check") || g.hasSuffix(":verify")
            }
            if isTestGoal {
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
                    isGitCommit: false,
                    reversibility: rev.0,
                    reversibilityReason: rev.1
                )
            }
            let buildRev = maxReversibility(rev, (.reversibleLocal, "仅本地编译或清理构建产物"))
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
                isGitCommit: false,
                reversibility: buildRev.0,
                reversibilityReason: buildRev.1
            )
        }

        if bin == "pip" || bin == "pip3" || bin == "brew" || bin == "uv" || bin == "poetry" {
            let sub = argTexts.first ?? ""
            if ["install", "add", "uninstall", "remove", "upgrade", "reinstall", "update"].contains(sub) {
                let pkgRev = maxReversibility(rev, (.localStateChange, "会安装或更新依赖包，不仅修改源码"))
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
                    isGitCommit: false,
                    reversibility: pkgRev.0,
                    reversibilityReason: pkgRev.1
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
                    isGitCommit: false,
                    reversibility: rev.0,
                    reversibilityReason: rev.1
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
                isGitCommit: false,
                reversibility: rev.0,
                reversibilityReason: rev.1
            )
        }

        if ["tsc", "eslint", "prettier", "swiftlint", "oxlint", "biome"].contains(bin) {
            let isWriteMode = (bin == "tsc" && !argTexts.contains("--noEmit") && !argTexts.contains("--version"))
                || ((bin == "eslint" || bin == "oxlint") && argTexts.contains("--fix"))
                || (bin == "swiftlint" && (argTexts.contains("--fix") || argTexts.contains("--autocorrect")))
                || (bin == "prettier" && (argTexts.contains("--write") || argTexts.contains("-w")))
                || (bin == "biome" && (argTexts.contains("--write") || argTexts.contains("--apply")))
            let toolRev = isWriteMode
                ? maxReversibility(
                    rev,
                    localWriteReversibility(
                        targets: extractNonFlagArgs(args),
                        currentCwd: currentCwd,
                        workspaceCwd: workspaceCwd,
                        rawSegment: rawSegment
                    )
                )
                : rev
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
                isGitCommit: false,
                reversibility: toolRev.0,
                reversibilityReason: toolRev.1
            )
        }

        if ["swiftformat", "rustfmt", "gofmt", "black", "xcodegen"].contains(bin) {
            let isCheckOnly = argTexts.contains("--lint")
                || argTexts.contains("--check")
                || argTexts.contains("--dryrun")
                || (bin == "gofmt" && !argTexts.contains("-w"))
            let fileTargets = extractNonFlagArgs(args)
            let toolRev = isCheckOnly
                ? rev
                : maxReversibility(
                    rev,
                    localWriteReversibility(
                        targets: fileTargets,
                        currentCwd: currentCwd,
                        workspaceCwd: workspaceCwd,
                        rawSegment: rawSegment
                    )
                )
            return SegmentEval(
                risk: isCheckOnly ? risk : maxRisk(risk, .medium),
                priority: max(priority, isCheckOnly ? 18 : 48),
                factors: factors + [isCheckOnly ? "编译与校验" : "修改本地文件"],
                targets: targets + fileTargets.map(formatDisplayTarget),
                highlight: isCheckOnly ? highlight : (highlight ?? exactHighlight(rawSegment)),
                headlineHint: isCheckOnly ? headlineHint : (headlineHint ?? "格式化或生成本地项目文件"),
                isTestSuite: false,
                isBuildCheck: isCheckOnly && risk == .low,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false,
                reversibility: toolRev.0,
                reversibilityReason: toolRev.1
            )
        }

        // 8. 本地文件变更命令 (`mv` / `cp` / `mkdir` / `touch` / `sed -i` / `ln` / `tee` / `patch`)
        if ["mv", "cp", "mkdir", "touch", "ln", "tee", "patch"].contains(bin) {
            let fileTargets = extractNonFlagArgs(args)
            targets.append(contentsOf: fileTargets.map(formatDisplayTarget))
            let writeRev = maxReversibility(
                rev,
                localWriteReversibility(
                    targets: fileTargets,
                    currentCwd: currentCwd,
                    workspaceCwd: workspaceCwd,
                    rawSegment: rawSegment
                )
            )
            return SegmentEval(
                risk: maxRisk(risk, .medium),
                priority: max(priority, 52),
                factors: ["修改本地文件"] + factors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: headlineHint ?? "修改或移动本地文件",
                isTestSuite: false,
                isBuildCheck: false,
                isGitRead: false,
                isGitAdd: false,
                isGitAddAll: false,
                isGitCommit: false,
                reversibility: writeRev.0,
                reversibilityReason: writeRev.1
            )
        }

        if bin == "sed" {
            let isInPlace = argTexts.contains { $0 == "-i" || $0.hasPrefix("-i") || $0 == "--in-place" }
            if isInPlace {
                let fileArgs = Array(extractNonFlagArgsSkippingValues(args, valueFlags: ["-e", "-f"]).dropFirst())
                targets.append(contentsOf: fileArgs.map(formatDisplayTarget))
                let writeRev = maxReversibility(
                    rev,
                    localWriteReversibility(
                        targets: fileArgs,
                        currentCwd: currentCwd,
                        workspaceCwd: workspaceCwd,
                        rawSegment: rawSegment
                    )
                )
                return SegmentEval(
                    risk: maxRisk(risk, .medium),
                    priority: max(priority, 52),
                    factors: ["修改本地文件"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: headlineHint ?? "修改或移动本地文件",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false,
                    reversibility: writeRev.0,
                    reversibilityReason: writeRev.1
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
                isGitCommit: false,
                reversibility: rev.0,
                reversibilityReason: rev.1
            )
        }

        // 9. `find`（区分 `-delete` / `-exec` 与只读查找）
        if bin == "find" {
            let hasDelete = argTexts.contains("-delete")
            let hasExec = argTexts.contains { $0 == "-exec" || $0 == "-execdir" || $0 == "-ok" }
            let searchPaths = extractNonFlagArgs(args).filter { $0 != "(" && $0 != "!" }
            targets.append(contentsOf: searchPaths.map(formatDisplayTarget))
            if hasDelete {
                let delRev = maxReversibility(rev, (.irreversibleExternal, "查找并直接删除文件，无法撤回"))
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
                    isGitCommit: false,
                    reversibility: delRev.0,
                    reversibilityReason: delRev.1
                )
            }
            if hasExec {
                let execRev = maxReversibility(rev, (.localStateChange, "批量执行命令，可能修改本地文件或配置"))
                return SegmentEval(
                    risk: maxRisk(risk, .medium),
                    priority: max(priority, 50),
                    factors: ["修改本地文件"] + factors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: headlineHint ?? "批量执行查找命令",
                    isTestSuite: false,
                    isBuildCheck: false,
                    isGitRead: false,
                    isGitAdd: false,
                    isGitAddAll: false,
                    isGitCommit: false,
                    reversibility: execRev.0,
                    reversibilityReason: execRev.1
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
                isGitCommit: false,
                reversibility: rev.0,
                reversibilityReason: rev.1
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
                isGitCommit: false,
                reversibility: rev.0,
                reversibilityReason: rev.1
            )
        }

        // 11. 未知终端命令兜底：保守判定为 `.medium`，带具体命令名（纯中文模板）
        //     防误报：若原文本是英文自然语言警示句（如 "This action has been flagged..."），不输出荒谬的「执行 This 命令」。
        let englishProseStarters: Set<String> = ["this", "that", "the", "warning:", "caution:", "note:", "potentially"]
        let isLikelyEnglishProse = englishProseStarters.contains(bin.lowercased())
            && rawSegment.hasSuffix(".")
            && args.count >= 3
        let fallbackHeadline: String
        if let hint = headlineHint {
            fallbackHeadline = hint
        } else if !bin.isEmpty && !bin.lowercased().hasPrefix("allow") && !isLikelyEnglishProse {
            fallbackHeadline = "执行 \(bin) 命令"
        } else {
            fallbackHeadline = "执行终端命令"
        }

        let fallbackRev = maxReversibility(rev, (.localStateChange, "执行未知命令，可能修改本地文件或环境"))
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
            isGitCommit: false,
            reversibility: fallbackRev.0,
            reversibilityReason: fallbackRev.1
        )
    }

    // MARK: - Cloud / Infra / Database Command Evaluation

    private static func evaluateCloudInfraOrDbCommand(
        bin: String,
        rawSegment: String,
        args: [RawToken],
        argTexts: [String],
        baseRisk: ApprovalRiskLevel,
        basePriority: Int,
        baseFactors: [String],
        baseTargets: [String],
        baseHighlight: String?,
        baseHeadlineHint: String?,
        baseReversibility: (ApprovalReversibility, String),
        currentCwd: String?,
        workspaceCwd: String?
    ) -> SegmentEval? {
        let lowerBin = bin.lowercased()
        let nonFlags = extractNonFlagArgs(args)
        let lowerNonFlags = nonFlags.map { $0.lowercased() }
        let sub = lowerNonFlags.first ?? ""
        let targets = baseTargets + nonFlags.map(formatDisplayTarget)

        if lowerBin == "vercel" {
            if argTexts.contains("--prod") {
                let rev = maxReversibility(baseReversibility, (.irreversibleExternal, "部署到远端线上环境，无法本地撤回"))
                return SegmentEval(
                    risk: .high,
                    priority: 90,
                    factors: ["线上部署"] + baseFactors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "部署到远端线上环境",
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: rev.0, reversibilityReason: rev.1
                )
            }
            let rev = maxReversibility(baseReversibility, (.localStateChange, "执行部署预览或查询远端环境"))
            return SegmentEval(
                risk: maxRisk(baseRisk, .medium),
                priority: max(basePriority, 52),
                factors: ["访问网络"] + baseFactors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: baseHeadlineHint ?? "执行 Vercel 命令",
                isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                reversibility: rev.0, reversibilityReason: rev.1
            )
        }

        if ["netlify", "fly", "flyctl", "wrangler", "firebase"].contains(lowerBin) {
            let isDeploy = sub == "deploy" || sub == "release"
            let rev = maxReversibility(
                baseReversibility,
                isDeploy
                    ? (.irreversibleExternal, "部署到远端线上环境，无法本地撤回")
                    : (.localStateChange, "修改云服务配置或部署状态")
            )
            return SegmentEval(
                risk: maxRisk(baseRisk, isDeploy ? .high : .medium),
                priority: max(basePriority, isDeploy ? 90 : 52),
                factors: [isDeploy ? "线上部署" : "访问网络"] + baseFactors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: baseHeadlineHint ?? (isDeploy ? "部署到远端线上环境" : "执行 \(bin) 命令"),
                isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                reversibility: rev.0, reversibilityReason: rev.1
            )
        }

        if lowerBin == "kubectl" {
            let readSubs: Set<String> = ["get", "describe", "logs", "top", "explain", "version", "api-resources", "api-versions", "cluster-info"]
            let mutatingSubs: Set<String> = ["apply", "delete", "patch", "scale", "rollout", "create", "replace", "edit", "drain", "cordon", "taint", "exec", "cp"]
            if readSubs.contains(sub) {
                return SegmentEval(
                    risk: baseRisk,
                    priority: max(basePriority, 14),
                    factors: baseFactors + ["纯只读"],
                    targets: targets,
                    highlight: baseHighlight,
                    headlineHint: baseHeadlineHint,
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: baseReversibility.0, reversibilityReason: baseReversibility.1
                )
            }
            if mutatingSubs.contains(sub) {
                let rev = maxReversibility(baseReversibility, (.irreversibleExternal, "修改远端 Kubernetes 集群资源"))
                return SegmentEval(
                    risk: .high,
                    priority: 90,
                    factors: ["修改远端集群"] + baseFactors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "修改 Kubernetes 集群资源",
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: rev.0, reversibilityReason: rev.1
                )
            }
        }

        if lowerBin == "helm" {
            let readSubs: Set<String> = ["list", "ls", "status", "get", "show", "search", "version", "template", "lint"]
            let mutatingSubs: Set<String> = ["install", "upgrade", "uninstall", "delete", "rollback"]
            if readSubs.contains(sub) {
                return SegmentEval(
                    risk: baseRisk,
                    priority: max(basePriority, 14),
                    factors: baseFactors + ["纯只读"],
                    targets: targets,
                    highlight: baseHighlight,
                    headlineHint: baseHeadlineHint,
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: baseReversibility.0, reversibilityReason: baseReversibility.1
                )
            }
            if mutatingSubs.contains(sub) {
                let rev = maxReversibility(baseReversibility, (.irreversibleExternal, "修改远端 Helm 发布内容"))
                return SegmentEval(
                    risk: .high,
                    priority: 90,
                    factors: ["修改远端集群"] + baseFactors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "修改 Helm 发布内容",
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: rev.0, reversibilityReason: rev.1
                )
            }
        }

        if lowerBin == "terraform" || lowerBin == "tofu" {
            let readSubs: Set<String> = ["plan", "show", "validate", "output", "version", "providers"]
            let mutatingSubs: Set<String> = ["apply", "destroy", "import", "taint", "untaint", "state"]
            if readSubs.contains(sub) {
                return SegmentEval(
                    risk: baseRisk,
                    priority: max(basePriority, 14),
                    factors: baseFactors + ["纯只读"],
                    targets: targets,
                    highlight: baseHighlight,
                    headlineHint: baseHeadlineHint,
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: baseReversibility.0, reversibilityReason: baseReversibility.1
                )
            }
            if mutatingSubs.contains(sub) {
                let rev = maxReversibility(baseReversibility, (.irreversibleExternal, "修改云端基础设施，可能影响线上环境"))
                return SegmentEval(
                    risk: .high,
                    priority: 91,
                    factors: ["修改云基础设施"] + baseFactors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "修改云端基础设施资源",
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: rev.0, reversibilityReason: rev.1
                )
            }
        }

        if lowerBin == "docker" {
            if sub == "push" {
                let rev = maxReversibility(baseReversibility, (.irreversibleExternal, "推送镜像到远端仓库，无法本地撤回"))
                return SegmentEval(
                    risk: .high,
                    priority: 89,
                    factors: ["发布制品"] + baseFactors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "推送 Docker 镜像到远端仓库",
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: rev.0, reversibilityReason: rev.1
                )
            }
            let readSubs: Set<String> = ["ps", "images", "logs", "inspect", "stats", "info", "version"]
            if readSubs.contains(sub) {
                return SegmentEval(
                    risk: baseRisk,
                    priority: max(basePriority, 14),
                    factors: baseFactors + ["纯只读"],
                    targets: targets,
                    highlight: baseHighlight,
                    headlineHint: baseHeadlineHint,
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: baseReversibility.0, reversibilityReason: baseReversibility.1
                )
            }
            let rev = maxReversibility(baseReversibility, (.localStateChange, "修改本地容器或镜像"))
            return SegmentEval(
                risk: maxRisk(baseRisk, .medium),
                priority: max(basePriority, 52),
                factors: ["容器管理"] + baseFactors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: baseHeadlineHint ?? "执行 Docker 容器操作",
                isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                reversibility: rev.0, reversibilityReason: rev.1
            )
        }

        if lowerBin == "aws" {
            let op = lowerNonFlags.dropFirst().first ?? ""
            let isRead = (sub == "s3" && (op == "ls" || op == "presign"))
                || op.hasPrefix("describe")
                || op.hasPrefix("list")
                || op.hasPrefix("get")
                || op.hasPrefix("head")
                || op == "wait"
            if isRead {
                return SegmentEval(
                    risk: maxRisk(baseRisk, .medium),
                    priority: max(basePriority, 42),
                    factors: ["访问网络"] + baseFactors,
                    targets: targets,
                    highlight: baseHighlight,
                    headlineHint: baseHeadlineHint ?? "查询 AWS 云端资源状态",
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: baseReversibility.0, reversibilityReason: baseReversibility.1
                )
            }
            let rev = maxReversibility(baseReversibility, (.irreversibleExternal, "修改 AWS 云端资源，无法在本地撤销"))
            return SegmentEval(
                risk: .high,
                priority: 89,
                factors: ["修改云端资源"] + baseFactors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: "修改 AWS 云端资源",
                isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                reversibility: rev.0, reversibilityReason: rev.1
            )
        }

        if lowerBin == "gcloud" {
            let isRead = lowerNonFlags.contains { token in
                token == "list" || token == "describe" || token == "info" || token == "version" || token.hasPrefix("get-")
            }
            if isRead {
                return SegmentEval(
                    risk: maxRisk(baseRisk, .medium),
                    priority: max(basePriority, 42),
                    factors: ["访问网络"] + baseFactors,
                    targets: targets,
                    highlight: baseHighlight,
                    headlineHint: baseHeadlineHint ?? "查询 GCP 云端资源状态",
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: baseReversibility.0, reversibilityReason: baseReversibility.1
                )
            }
            let rev = maxReversibility(baseReversibility, (.irreversibleExternal, "修改 GCP 云端资源，无法在本地撤销"))
            return SegmentEval(
                risk: .high,
                priority: 89,
                factors: ["修改云端资源"] + baseFactors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: "修改 GCP 云端资源",
                isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                reversibility: rev.0, reversibilityReason: rev.1
            )
        }

        if ["psql", "mysql", "sqlite3", "mongosh", "mongo", "redis-cli"].contains(lowerBin) {
            if isDatabaseMutation(bin: lowerBin, rawSegment: rawSegment) {
                let rev = maxReversibility(baseReversibility, (.irreversibleExternal, "直接修改数据库结构或数据"))
                return SegmentEval(
                    risk: .high,
                    priority: 92,
                    factors: ["修改数据库"] + baseFactors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "直接修改数据库结构或数据",
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: rev.0, reversibilityReason: rev.1
                )
            }
            if isDatabaseReadQuery(bin: lowerBin, rawSegment: rawSegment) {
                return SegmentEval(
                    risk: baseRisk,
                    priority: max(basePriority, 15),
                    factors: baseFactors + ["纯只读"],
                    targets: targets,
                    highlight: baseHighlight,
                    headlineHint: baseHeadlineHint ?? "查询数据库只读信息",
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: baseReversibility.0, reversibilityReason: baseReversibility.1
                )
            }
            let rev = maxReversibility(baseReversibility, (.localStateChange, "连接数据库，可能修改数据或表结构"))
            return SegmentEval(
                risk: maxRisk(baseRisk, .medium),
                priority: max(basePriority, 52),
                factors: ["数据库操作"] + baseFactors,
                targets: targets,
                highlight: exactHighlight(rawSegment),
                headlineHint: baseHeadlineHint ?? "执行数据库命令行操作",
                isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                reversibility: rev.0, reversibilityReason: rev.1
            )
        }

        if lowerBin == "prisma" {
            let sub2 = lowerNonFlags.dropFirst().first ?? ""
            if (sub == "migrate" && sub2 == "deploy") || (sub == "db" && sub2 == "push") {
                let rev = maxReversibility(baseReversibility, (.irreversibleExternal, "推送或迁移数据库结构，无法本地撤回"))
                return SegmentEval(
                    risk: .high,
                    priority: 91,
                    factors: ["修改数据库"] + baseFactors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: "执行 Prisma 数据库结构迁移",
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: rev.0, reversibilityReason: rev.1
                )
            }
            if sub == "generate" || sub == "format" {
                let rev = maxReversibility(
                    baseReversibility,
                    localWriteReversibility(
                        targets: [],
                        currentCwd: currentCwd,
                        workspaceCwd: workspaceCwd,
                        rawSegment: rawSegment
                    )
                )
                return SegmentEval(
                    risk: maxRisk(baseRisk, .medium),
                    priority: max(basePriority, 46),
                    factors: ["修改本地文件"] + baseFactors,
                    targets: targets,
                    highlight: exactHighlight(rawSegment),
                    headlineHint: baseHeadlineHint ?? "生成或格式化 Prisma 代码",
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: rev.0, reversibilityReason: rev.1
                )
            }
            if (sub == "migrate" && sub2 == "status") || sub == "validate" {
                return SegmentEval(
                    risk: baseRisk,
                    priority: max(basePriority, 15),
                    factors: baseFactors + ["纯只读"],
                    targets: targets,
                    highlight: baseHighlight,
                    headlineHint: baseHeadlineHint,
                    isTestSuite: false, isBuildCheck: false, isGitRead: false, isGitAdd: false, isGitAddAll: false, isGitCommit: false,
                    reversibility: baseReversibility.0, reversibilityReason: baseReversibility.1
                )
            }
        }

        return nil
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
        baseHeadlineHint: String?,
        baseReversibility: (ApprovalReversibility, String)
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
        var rev = baseReversibility
        var isGitRead = false
        var isGitAdd = false
        var isGitAddAll = false
        var isGitCommit = false

        switch subcmd {
        case "push":
            let pushValueFlags: Set<String> = ["-o", "--push-option", "--repo", "--receive-pack", "--exec"]
            var isForce = false
            var isDelete = false
            var isMirror = false
            var positionals: [String] = []
            var afterDoubleDash = false
            var skipNextVal = false
            for arg in subArgTexts {
                if skipNextVal {
                    skipNextVal = false
                    continue
                }
                if !afterDoubleDash && arg == "--" {
                    afterDoubleDash = true
                    continue
                }
                if !afterDoubleDash && arg.hasPrefix("-") {
                    if arg == "--force" || arg == "--force-with-lease" || arg == "--force-if-includes"
                        || arg.hasPrefix("--force-with-lease=")
                    {
                        isForce = true
                        continue
                    }
                    if arg == "--delete" {
                        isDelete = true
                        continue
                    }
                    if arg == "--mirror" {
                        isMirror = true
                        continue
                    }
                    if arg.hasPrefix("-o") && arg.count > 2 && !arg.hasPrefix("--") {
                        // Attached `-o<push-option>` is a push option value, never short flags.
                        continue
                    }
                    if pushValueFlags.contains(arg) {
                        skipNextVal = true
                        continue
                    }
                    if !arg.hasPrefix("--") {
                        let cluster = arg.dropFirst()
                        if cluster.contains("f") { isForce = true }
                        if cluster.contains("d") { isDelete = true }
                    }
                    continue
                }
                positionals.append(arg)
            }
            let refspecs = positionals.count >= 2 ? Array(positionals.dropFirst()) : []
            var targetsProtectedBranch = false
            for ref in refspecs {
                if ref.hasPrefix("+") && ref.count > 1 {
                    isForce = true
                }
                let cleaned = ref.hasPrefix("+") ? String(ref.dropFirst()) : ref
                if let colonIdx = cleaned.firstIndex(of: ":") {
                    let src = String(cleaned[..<colonIdx])
                    let dst = String(cleaned[cleaned.index(after: colonIdx)...])
                    if src.isEmpty && !dst.isEmpty {
                        isDelete = true
                    }
                    let normDst = dst
                        .replacingOccurrences(of: "refs/heads/", with: "")
                        .replacingOccurrences(of: "origin/", with: "")
                    if normDst == "main" || normDst == "master" {
                        targetsProtectedBranch = true
                    }
                } else {
                    let normRef = cleaned.replacingOccurrences(of: "refs/heads/", with: "")
                    if normRef == "main" || normRef == "master" {
                        targetsProtectedBranch = true
                    }
                }
            }
            targets.append(contentsOf: positionals.map(formatDisplayTarget))
            rev = maxReversibility(rev, (.irreversibleExternal, "推送到远端仓库，无法本地一键回退"))
            if isForce {
                risk = .high
                priority = max(priority, 97)
                factors.append("强制推送")
                headlineHint = "强制推送代码到远程仓库"
                highlight = exactHighlight(rawSegment)
            } else if isDelete {
                risk = .high
                priority = max(priority, 96)
                factors.append("删除远端分支")
                headlineHint = "删除远程仓库分支"
                highlight = exactHighlight(rawSegment)
            } else if isMirror || targetsProtectedBranch {
                risk = .high
                priority = max(priority, 95)
                factors.append(isMirror ? "镜像推送" : "推送受保护主分支")
                headlineHint = isMirror ? "镜像推送到远程仓库" : "推送代码到受保护主分支"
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
            rev = maxReversibility(rev, (.localStateChange, "会修改 Git 提交历史、分支或待提交区"))
            if subArgTexts.contains("--hard") || subArgTexts.contains("--merge") {
                risk = .high
                priority = max(priority, 95)
                factors.append("破坏性重置")
                headlineHint = "撤销或清空本地未提交的代码改动"
                highlight = exactHighlight(rawSegment)
            } else {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 58)
                factors.append("Git 操作")
                headlineHint = headlineHint ?? "撤销已选中的待提交改动或回退分支"
                highlight = highlight ?? exactHighlight(rawSegment)
            }

        case "clean":
            let isForceClean = subArgTexts.contains { arg in
                arg == "--force" || (arg.hasPrefix("-") && !arg.hasPrefix("--") && arg.contains("f"))
            }
            rev = maxReversibility(rev, (.localStateChange, "会修改 Git 提交历史、分支或待提交区"))
            if isForceClean {
                risk = .high
                priority = max(priority, 95)
                factors.append("破坏性重置")
                headlineHint = "撤销或清空本地未提交的代码改动"
                highlight = exactHighlight(rawSegment)
            } else {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 55)
                factors.append("Git 操作")
                headlineHint = headlineHint ?? "清理 Git 未跟踪文件"
                highlight = highlight ?? exactHighlight(rawSegment)
            }

        case "checkout":
            let discardsWorktree = subArgTexts.contains("--") || subArgTexts.contains(".")
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))
            rev = maxReversibility(rev, (.localStateChange, "会修改 Git 提交历史、分支或待提交区"))
            if discardsWorktree {
                risk = .high
                priority = max(priority, 94)
                factors.append("破坏性重置")
                headlineHint = "撤销或清空本地未提交的代码改动"
                highlight = exactHighlight(rawSegment)
            } else {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 58)
                factors.append("Git 操作")
                headlineHint = headlineHint ?? "切换或检出 Git 分支"
                highlight = highlight ?? exactHighlight(rawSegment)
            }

        case "restore":
            let discardsWorktree = !subArgTexts.contains("--staged") || subArgTexts.contains("--worktree") || subArgTexts.contains(".")
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))
            rev = maxReversibility(rev, (.localStateChange, "会修改 Git 提交历史、分支或待提交区"))
            if discardsWorktree {
                risk = .high
                priority = max(priority, 94)
                factors.append("破坏性重置")
                headlineHint = "撤销或清空本地未提交的代码改动"
                highlight = exactHighlight(rawSegment)
            } else {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 56)
                factors.append("Git 操作")
                headlineHint = headlineHint ?? "撤回已准备提交的 Git 文件"
                highlight = highlight ?? exactHighlight(rawSegment)
            }

        case "commit":
            isGitCommit = true
            risk = maxRisk(risk, .medium)
            priority = max(priority, 68)
            factors.append("写入本地仓库")
            headlineHint = headlineHint ?? "创建新的 Git 本地提交"
            highlight = highlight ?? "git commit"
            rev = maxReversibility(rev, (.localStateChange, "会修改 Git 提交历史、分支或待提交区"))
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
            factors.append(isGitAddAll ? "准备提交全部改动" : "准备提交部分改动")
            headlineHint = headlineHint ?? "将本地改动加入待提交清单"
            highlight = highlight ?? exactHighlight(rawSegment)
            rev = maxReversibility(rev, (.localStateChange, "会修改 Git 提交历史、分支或待提交区"))
            targets.append(contentsOf: extractNonFlagArgs(subArgs).filter { $0 != "." }.map(formatDisplayTarget))

        case "switch":
            risk = maxRisk(risk, .medium)
            priority = max(priority, 58)
            factors.append("Git 操作")
            headlineHint = headlineHint ?? "切换 Git 分支"
            highlight = highlight ?? exactHighlight(rawSegment)
            rev = maxReversibility(rev, (.localStateChange, "会修改 Git 提交历史、分支或待提交区"))
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))

        case "merge", "rebase", "cherry-pick":
            risk = maxRisk(risk, .medium)
            priority = max(priority, 64)
            factors.append("Git 操作")
            headlineHint = headlineHint ?? "合并或变基 Git 分支"
            highlight = highlight ?? exactHighlight(rawSegment)
            rev = maxReversibility(rev, (.localStateChange, "会修改 Git 提交历史、分支或待提交区"))
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))

        case "stash":
            risk = maxRisk(risk, .medium)
            priority = max(priority, 58)
            factors.append("Git 操作")
            headlineHint = headlineHint ?? "临时保存或恢复本地代码改动"
            highlight = highlight ?? exactHighlight(rawSegment)
            rev = maxReversibility(rev, (.localStateChange, "会修改 Git 提交历史、分支或待提交区"))
            targets.append(contentsOf: extractNonFlagArgsSkippingValues(subArgs, valueFlags: ["-m", "--message"]).map(formatDisplayTarget))

        case "branch":
            let isMutating = subArgTexts.contains {
                ["-D", "-d", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy"].contains($0)
            }
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))
            if isMutating {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 58)
                factors.append("Git 操作")
                headlineHint = headlineHint ?? "修改或删除 Git 分支"
                highlight = highlight ?? exactHighlight(rawSegment)
                rev = maxReversibility(rev, (.localStateChange, "会修改 Git 提交历史、分支或待提交区"))
            } else {
                factors.append("纯只读")
                isGitRead = risk == .low
                priority = max(priority, 15)
            }

        case "remote":
            let remoteAction = extractNonFlagArgs(subArgs).first?.lowercased() ?? ""
            targets.append(contentsOf: extractNonFlagArgs(subArgs).map(formatDisplayTarget))
            if ["add", "remove", "rm", "rename", "set-url", "prune"].contains(remoteAction) {
                risk = maxRisk(risk, .medium)
                priority = max(priority, 55)
                factors.append("Git 操作")
                headlineHint = headlineHint ?? "修改 Git 远程仓库配置"
                highlight = highlight ?? exactHighlight(rawSegment)
                rev = maxReversibility(rev, (.localStateChange, "会修改 Git 提交历史、分支或待提交区"))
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
                factors.append("Git 操作")
                headlineHint = headlineHint ?? "执行会修改 Git 仓库的操作"
                highlight = highlight ?? exactHighlight(rawSegment)
                rev = maxReversibility(rev, (.localStateChange, "会修改 Git 提交历史、分支或待提交区"))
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
            isGitCommit: isGitCommit,
            reversibility: rev.0,
            reversibilityReason: rev.1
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
                return hasGitAdd ? "把本地改动提交到 Git 仓库" : "创建新的 Git 本地提交"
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

    private static func extractUrlHost(_ args: [RawToken]) -> String? {
        for token in args {
            var t = token.text.trimmingCharacters(in: CharacterSet(charactersIn: "'\""))
            if let eqRange = t.range(of: #"^--?url="#, options: .regularExpression) {
                t = String(t[eqRange.upperBound...]).trimmingCharacters(in: CharacterSet(charactersIn: "'\""))
            }
            guard t.hasPrefix("http://") || t.hasPrefix("https://") else { continue }
            if let url = URL(string: t), let host = url.host, !host.isEmpty, !host.contains("$") {
                if let port = url.port {
                    return "\(host):\(port)"
                }
                return host
            }
            let withoutScheme = t.replacingOccurrences(
                of: #"^https?://"#,
                with: "",
                options: .regularExpression
            )
            if let hostPart = withoutScheme.split(separator: "/").first.map(String.init),
               !hostPart.isEmpty,
               !hostPart.contains("$") {
                return hostPart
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

    /// 屏蔽叙述性参数（`-m`/`--message`/`--title`/`--body` 等及 `echo`/`printf` 的参数文本），
    /// 保留路径操作与重定向目标（如 `echo x > .env`、`mysql -e "DROP TABLE t"`、`cat ~/.ssh/id_rsa`）。
    private static func maskProseForRiskScan(_ raw: String, tokens: [RawToken]) -> String {
        guard !tokens.isEmpty else { return raw }
        let bin = cmdBasename(tokens[0].text).lowercased()

        // 对于 echo/printf：保留命令名（重定向目标会在 raw 中另行保留），屏蔽参数内的引号/纯文本内容。
        if bin == "echo" || bin == "printf" {
            return stripQuotedDataPreservingRedirections(raw)
        }

        let proseValueFlags: Set<String> = [
            "-m", "--message", "--title", "--body",
            "--notes", "--description", "--comment", "--subject", "--reason",
        ]
        var keptTokens: [String] = []
        var i = 0
        while i < tokens.count {
            let t = tokens[i].text
            if proseValueFlags.contains(t) {
                keptTokens.append(t)
                i += 2
                continue
            }
            if proseValueFlags.contains(where: { $0.hasPrefix("--") && t.hasPrefix($0 + "=") }) {
                if let eq = t.firstIndex(of: "=") {
                    keptTokens.append(String(t[...eq]))
                }
                i += 1
                continue
            }
            if t.hasPrefix("-m"), t.count > 2, !t.hasPrefix("--") {
                keptTokens.append("-m")
                i += 1
                continue
            }
            if t.hasPrefix("-"), !t.hasPrefix("--"), t.count > 2, t.last == "m" {
                // 例如 `git commit -am "fix: prevent DROP TABLE and .env leaks"`
                keptTokens.append(t)
                i += 2
                continue
            }
            // 对于纯文本检索/展示工具，避免把搜索词当成 SQL 或敏感路径。
            if (bin == "grep" || bin == "egrep" || bin == "fgrep" || bin == "rg"),
               tokens[i].wasQuoted {
                i += 1
                continue
            }
            keptTokens.append(t)
            i += 1
        }
        return keptTokens.joined(separator: " ")
    }

    private static func stripQuotedDataPreservingRedirections(_ raw: String) -> String {
        let chars = Array(raw)
        var out = ""
        var i = 0
        var quote: Character? = nil
        var escaped = false
        var afterRedir = false

        while i < chars.count {
            let ch = chars[i]
            if escaped {
                if quote == nil || afterRedir {
                    out.append(ch)
                }
                escaped = false
                i += 1
                continue
            }
            if ch == "\\", quote != "'" {
                escaped = true
                if quote == nil || afterRedir {
                    out.append(ch)
                }
                i += 1
                continue
            }
            if let q = quote {
                if ch == q {
                    quote = nil
                    if afterRedir {
                        out.append(ch)
                        afterRedir = false
                    }
                } else if afterRedir {
                    out.append(ch)
                }
                i += 1
                continue
            }
            if ch == ">" || ch == "<" {
                afterRedir = true
                out.append(ch)
                i += 1
                continue
            }
            if ch == "'" || ch == "\"" {
                quote = ch
                if afterRedir {
                    out.append(ch)
                }
                i += 1
                continue
            }
            if afterRedir && ch.isWhitespace && out.last != ">" && out.last != "<" {
                afterRedir = false
            }
            if afterRedir || ch.isWhitespace {
                out.append(ch)
            } else {
                // 仅保留非重定向位置的命令首词与占位空白，屏蔽普通叙述文本（如 echo DROP TABLE）。
                out.append(" ")
            }
            i += 1
        }
        return out
    }

    private static func isDestructiveSQL(_ raw: String) -> Bool {
        let pattern = #"\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE(?:\s+TABLE)?|DELETE\s+FROM)\b"#
        return raw.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static let cacheDirNames: Set<String> = [
        "dist", ".build", "node_modules", ".next", "coverage", ".cache",
        ".turbo", "__pycache__", ".pytest_cache", ".swiftpm",
    ]

    private static func unquotePath(_ raw: String) -> String {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count >= 2,
           (trimmed.hasPrefix("\"") && trimmed.hasSuffix("\""))
           || (trimmed.hasPrefix("'") && trimmed.hasSuffix("'")) {
            trimmed = String(trimmed.dropFirst().dropLast())
        }
        return trimmed
    }

    private static func normalizeLexicalPath(_ path: String) -> String {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "" }
        let isAbsolute = trimmed.hasPrefix("/")
        var parts: [String] = []
        for component in trimmed.split(separator: "/", omittingEmptySubsequences: true) {
            if component == "." { continue }
            if component == ".." {
                if !parts.isEmpty && parts.last != ".." {
                    parts.removeLast()
                } else if !isAbsolute {
                    parts.append("..")
                }
                continue
            }
            parts.append(String(component))
        }
        if isAbsolute {
            return "/" + parts.joined(separator: "/")
        }
        return parts.joined(separator: "/")
    }

    private static func resolveTargetPath(_ target: String, currentCwd: String?) -> String {
        let clean = unquotePath(target)
        if clean.isEmpty || clean.hasPrefix("/") || clean == "~" || clean.hasPrefix("~/")
            || clean.hasPrefix("$HOME") || clean.hasPrefix("${HOME}") {
            return clean
        }
        if let currentCwd, !currentCwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return currentCwd.trimmingCharacters(in: .whitespacesAndNewlines) + "/" + clean
        }
        return clean
    }

    private static func isOutsideCwdPath(_ target: String, cwd: String?) -> Bool {
        let clean = unquotePath(target)
        guard !clean.isEmpty else { return false }
        if clean == "~" || clean.hasPrefix("~/") || clean.hasPrefix("$HOME") || clean.hasPrefix("${HOME}") {
            return true
        }
        if clean.hasPrefix("/") {
            let normTarget = normalizeLexicalPath(clean)
            if let cwd, !cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let normCwd = normalizeLexicalPath(cwd)
                if normTarget == normCwd { return false }
                let prefix = normCwd == "/" ? "/" : normCwd + "/"
                return !normTarget.hasPrefix(prefix)
            }
            return true
        }
        let normRel = normalizeLexicalPath(clean)
        return normRel == ".." || normRel.hasPrefix("../")
    }

    private static func isOutsideWorkspace(_ target: String, currentCwd: String?, workspaceCwd: String?) -> Bool {
        let resolved = resolveTargetPath(target, currentCwd: currentCwd)
        return isOutsideCwdPath(resolved, cwd: workspaceCwd)
    }

    private static func localWriteReversibility(
        targets: [String],
        currentCwd: String?,
        workspaceCwd: String?,
        rawSegment: String
    ) -> (ApprovalReversibility, String) {
        let scannable = maskProseForRiskScan(rawSegment, tokens: tokenizeSegment(rawSegment))
        if isSensitivePathText(scannable)
            || targets.contains(where: { isOutsideWorkspace($0, currentCwd: currentCwd, workspaceCwd: workspaceCwd) }) {
            return (.localStateChange, "修改项目外或敏感文件")
        }
        return (.reversibleLocal, "仅改本地代码，可用 Git 撤销")
    }

    private static func isCacheDirectoryTarget(_ rawTarget: String) -> Bool {
        var clean = unquotePath(rawTarget)
        while clean.hasSuffix("/") && clean.count > 1 {
            clean.removeLast()
        }
        let normalized = normalizeLexicalPath(clean)
        guard !normalized.isEmpty, normalized != ".", normalized != "..", !normalized.hasPrefix("../") else {
            return false
        }
        let lastComponent = normalized.split(separator: "/").last.map(String.init)?.lowercased() ?? ""
        return cacheDirNames.contains(lastComponent)
    }

    private static func extractCurlOutputTargets(_ args: [RawToken]) -> [String] {
        var out: [String] = []
        var i = 0
        while i < args.count {
            let t = args[i].text
            if (t == "-o" || t == "--output") && i + 1 < args.count {
                let target = args[i + 1].text
                if target != "/dev/null" && target != "-" {
                    out.append(target)
                }
                i += 2
                continue
            }
            if t.hasPrefix("--output=") {
                let target = String(t.dropFirst("--output=".count))
                if target != "/dev/null" && target != "-" {
                    out.append(target)
                }
            } else if t == "-O" || t == "--remote-name" {
                out.append("downloaded_file")
            }
            i += 1
        }
        return out
    }

    private static func isDatabaseMutation(bin: String, rawSegment: String) -> Bool {
        if bin == "redis-cli" {
            let redisPattern = #"\b(?:SET|MSET|DEL|UNLINK|FLUSHALL|FLUSHDB|HSET|HDEL|LPUSH|RPUSH|SADD|ZADD|EXPIRE|RENAME)\b"#
            return rawSegment.range(of: redisPattern, options: [.regularExpression, .caseInsensitive]) != nil
        }
        if bin == "mongosh" || bin == "mongo" {
            let mongoPattern = #"\.(?:insert|insertOne|insertMany|update|updateOne|updateMany|delete|deleteOne|deleteMany|drop|remove|replaceOne|findOneAndUpdate|findOneAndDelete)\b"#
            return rawSegment.range(of: mongoPattern, options: [.regularExpression, .caseInsensitive]) != nil
        }
        let sqlPattern = #"\b(?:DROP|DELETE|TRUNCATE|UPDATE|INSERT|ALTER|REPLACE|CREATE)\b"#
        return rawSegment.range(of: sqlPattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func isDatabaseReadQuery(bin: String, rawSegment: String) -> Bool {
        if bin == "redis-cli" {
            let redisReadPattern = #"\b(?:GET|MGET|HGET|HGETALL|LRANGE|SMEMBERS|ZRANGE|KEYS|SCAN|INFO|PING|TTL|EXISTS|DBSIZE)\b"#
            return rawSegment.range(of: redisReadPattern, options: [.regularExpression, .caseInsensitive]) != nil
        }
        if bin == "mongosh" || bin == "mongo" {
            let mongoReadPattern = #"\.(?:find|findOne|count|countDocuments|aggregate|stats|getCollectionNames)\b"#
            return rawSegment.range(of: mongoReadPattern, options: [.regularExpression, .caseInsensitive]) != nil
        }
        let sqlReadPattern = #"\b(?:SELECT|SHOW|EXPLAIN|DESCRIBE|PRAGMA)\b"#
        return rawSegment.range(of: sqlReadPattern, options: [.regularExpression, .caseInsensitive]) != nil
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
