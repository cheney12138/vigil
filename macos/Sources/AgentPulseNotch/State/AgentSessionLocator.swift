import Foundation

// ============================================================================
// AgentSessionLocator — 各 Agent 本地会话文件定位与上下文路径解析
// ----------------------------------------------------------------------------
// 为跨 Agent 交接包提供零推测、可验证的来源会话定位：
//   1. 优先核验 daemon 上报的 sourcePath 是否仍存在于磁盘；
//   2. 缺失或未上报时按 Agent 类型执行 O(1) 精确路径定位 + 有界跨目录回退扫描；
//   3. 严格校验 sessionId / sourcePath 安全性，拒绝路径穿越与合成占位符。
// ============================================================================

public enum AgentSessionResolutionSource: Equatable, Sendable {
    case daemonReported
    case diskLocated
    case hintOnly
}

public struct ResolvedAgentSession: Equatable, Sendable {
    public let agentType: String
    public let displayName: String
    public let sessionId: String?
    public let sessionFilePath: String?
    public let isFileVerifiedOnDisk: Bool
    public let artifactDirectoryPath: String?
    public let storageRootHint: String?
    public let source: AgentSessionResolutionSource

    public init(
        agentType: String,
        displayName: String,
        sessionId: String?,
        sessionFilePath: String?,
        isFileVerifiedOnDisk: Bool,
        artifactDirectoryPath: String?,
        storageRootHint: String?,
        source: AgentSessionResolutionSource
    ) {
        self.agentType = agentType
        self.displayName = displayName
        self.sessionId = sessionId
        self.sessionFilePath = sessionFilePath
        self.isFileVerifiedOnDisk = isFileVerifiedOnDisk
        self.artifactDirectoryPath = artifactDirectoryPath
        self.storageRootHint = storageRootHint
        self.source = source
    }
}

public enum AgentSessionLocator {
    private static let syntheticPlaceholderRegex = try? NSRegularExpression(
        pattern: "^unknown-[a-z0-9_-]+-session$",
        options: [.caseInsensitive]
    )
    private static let safeSingleSegmentRegex = try? NSRegularExpression(
        pattern: "^[A-Za-z0-9._-]+$",
        options: []
    )
    private static let nonAlnumDashRegex = try? NSRegularExpression(
        pattern: "[^A-Za-z0-9-]",
        options: []
    )

    // MARK: - Public Normalization & Hints

    public static func displayName(for agentType: String) -> String {
        let trimmed = agentType.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        switch trimmed.lowercased() {
        case "antigravity", "agy", "gemini":
            return "Antigravity"
        case "claude-code", "claude":
            return "Claude Code"
        case "codex":
            return "Codex"
        case "pi":
            return "Pi"
        case "multica":
            return "Multica (Pi)"
        case "workbuddy", "codebuddy":
            return "WorkBuddy"
        case "copilot", "github-copilot", "gh-copilot":
            return "GitHub Copilot"
        case "dsh", "deepseek-harness":
            return "DeepSeek Harness"
        case "cursor":
            return "Cursor"
        case "opencode":
            return "OpenCode"
        default:
            return trimmed.prefix(1).uppercased() + trimmed.dropFirst()
        }
    }

    public static func normalizedSessionId(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed == "." || trimmed == ".." || trimmed.contains("\0") || trimmed.contains("/") || trimmed.contains("\\") {
            return nil
        }
        if let regex = syntheticPlaceholderRegex {
            let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
            if regex.firstMatch(in: trimmed, options: [], range: range) != nil {
                return nil
            }
        }
        return trimmed
    }

    public static func normalizedSourcePath(
        _ raw: String?,
        homeDirectory: String = NSHomeDirectory()
    ) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != "<memory>", !trimmed.contains("\0") else {
            return nil
        }

        let expandedHome = (homeDirectory as NSString).standardizingPath
        let expanded: String
        if trimmed.hasPrefix("~/") {
            let rel = String(trimmed.dropFirst(2))
            if hasDotDotSegment(rel) {
                return nil
            }
            expanded = joinPath(expandedHome, rel)
        } else {
            if hasDotDotSegment(trimmed) {
                return nil
            }
            expanded = trimmed
        }

        guard expanded.hasPrefix("/") else {
            return nil
        }
        let standardized = (expanded as NSString).standardizingPath
        guard standardized.hasPrefix("/"), !hasDotDotSegment(standardized) else {
            return nil
        }
        return standardized
    }

    public static func inferAgentType(fromSourcePath path: String?) -> String? {
        guard let raw = path?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        let normalized = raw.replacingOccurrences(of: "\\", with: "/")
        if normalized.contains("/.gemini/antigravity/") {
            return "antigravity"
        }
        if normalized.contains("/.claude/projects/") {
            return "claude-code"
        }
        if normalized.contains("/.codex/sessions/") || normalized.contains("/.codex/archived_sessions/") {
            return "codex"
        }
        if normalized.contains("/.multica/pi-sessions/") {
            return "multica"
        }
        if normalized.contains("/.pi/agent/sessions/") {
            return "pi"
        }
        if normalized.contains("/.workbuddy/projects/") {
            return "workbuddy"
        }
        if normalized.contains("/.copilot/session-state/") {
            return "copilot"
        }
        if normalized.contains("/.dsh/sessions/") {
            return "dsh"
        }
        return nil
    }

    public static func storageRootHint(
        for agentType: String,
        homeDirectory: String = NSHomeDirectory(),
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> String? {
        let normalized = agentType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else { return nil }
        let expandedHome = (homeDirectory as NSString).standardizingPath

        switch normalized {
        case "antigravity", "agy", "gemini":
            let base = envDirectory(
                "ANTIGRAVITY_HOME",
                environment: environment,
                homeDirectory: expandedHome
            ) ?? joinPath(expandedHome, ".gemini/antigravity")
            return joinPath(base, "brain")
        case "claude-code", "claude":
            let base = envDirectory(
                "CLAUDE_CONFIG_DIR",
                environment: environment,
                homeDirectory: expandedHome
            ) ?? joinPath(expandedHome, ".claude")
            return joinPath(base, "projects")
        case "codex":
            return joinPath(codexHomeDir(homeDirectory: expandedHome, environment: environment), "sessions")
        case "pi":
            return piSessionsDir(homeDirectory: expandedHome, environment: environment)
        case "multica":
            return multicaSessionsDir(homeDirectory: expandedHome)
        case "workbuddy", "codebuddy":
            let base = envDirectory(
                "WORKBUDDY_HOME",
                environment: environment,
                homeDirectory: expandedHome
            ) ?? joinPath(expandedHome, ".workbuddy")
            return joinPath(base, "projects")
        case "copilot", "github-copilot", "gh-copilot":
            let base = envDirectory(
                "COPILOT_HOME",
                environment: environment,
                homeDirectory: expandedHome
            ) ?? joinPath(expandedHome, ".copilot")
            return joinPath(base, "session-state")
        case "dsh", "deepseek-harness":
            let base = envDirectory(
                "DSH_HOME",
                environment: environment,
                homeDirectory: expandedHome
            ) ?? joinPath(expandedHome, ".dsh")
            return joinPath(base, "sessions")
        default:
            return nil
        }
    }

    // MARK: - Resolution

    public static func resolve(
        agentType: String?,
        sessionId: String?,
        cwd: String?,
        daemonSourcePath: String? = nil,
        fallbackInspectPath: String? = nil,
        probeDisk: Bool = true,
        homeDirectory: String = NSHomeDirectory(),
        environment: [String: String] = ProcessInfo.processInfo.environment,
        fileManager: FileManager = .default
    ) -> ResolvedAgentSession? {
        let expandedHome = (homeDirectory as NSString).standardizingPath
        let cleanSessionId = normalizedSessionId(sessionId)
        let cleanDaemonPath = normalizedSourcePath(daemonSourcePath, homeDirectory: expandedHome)
        let cleanInspectPath = normalizedSourcePath(fallbackInspectPath, homeDirectory: expandedHome)

        guard cleanSessionId != nil || cleanDaemonPath != nil || cleanInspectPath != nil else {
            return nil
        }

        let rawAgent = agentType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let resolvedAgentType: String
        if !rawAgent.isEmpty && rawAgent != "unknown" {
            resolvedAgentType = rawAgent
        } else {
            resolvedAgentType = inferAgentType(fromSourcePath: cleanDaemonPath)
                ?? inferAgentType(fromSourcePath: cleanInspectPath)
                ?? ""
        }

        let label = displayName(for: resolvedAgentType)
        let defaultRootHint = storageRootHint(
            for: resolvedAgentType,
            homeDirectory: expandedHome,
            environment: environment
        )

        // 1. Daemon 上报的 sourcePath
        if let daemonPath = cleanDaemonPath {
            if !probeDisk {
                return ResolvedAgentSession(
                    agentType: resolvedAgentType,
                    displayName: label,
                    sessionId: cleanSessionId,
                    sessionFilePath: daemonPath,
                    isFileVerifiedOnDisk: false,
                    artifactDirectoryPath: nil,
                    storageRootHint: defaultRootHint,
                    source: .daemonReported
                )
            }

            if isRegularFile(daemonPath, fileManager: fileManager) {
                let artifactDir = antigravityArtifactDir(
                    fromTranscriptPath: daemonPath,
                    agentType: resolvedAgentType,
                    sessionId: cleanSessionId,
                    homeDirectory: expandedHome,
                    environment: environment,
                    fileManager: fileManager
                )
                return ResolvedAgentSession(
                    agentType: resolvedAgentType,
                    displayName: label,
                    sessionId: cleanSessionId,
                    sessionFilePath: daemonPath,
                    isFileVerifiedOnDisk: true,
                    artifactDirectoryPath: artifactDir,
                    storageRootHint: defaultRootHint,
                    source: .daemonReported
                )
            }

            // Daemon 路径已过期/被归档移动时，尝试按 sessionId 在磁盘重新定位
            if let sid = cleanSessionId,
               isSafeDiskSessionId(sid),
               !resolvedAgentType.isEmpty,
               let located = locateOnDisk(
                   agentType: resolvedAgentType,
                   sessionId: sid,
                   cwd: cwd,
                   homeDirectory: expandedHome,
                   environment: environment,
                   fileManager: fileManager
               ) {
                return ResolvedAgentSession(
                    agentType: resolvedAgentType,
                    displayName: label,
                    sessionId: sid,
                    sessionFilePath: located.filePath,
                    isFileVerifiedOnDisk: true,
                    artifactDirectoryPath: located.artifactDirectoryPath,
                    storageRootHint: defaultRootHint,
                    source: .diskLocated
                )
            }

            return ResolvedAgentSession(
                agentType: resolvedAgentType,
                displayName: label,
                sessionId: cleanSessionId,
                sessionFilePath: daemonPath,
                isFileVerifiedOnDisk: false,
                artifactDirectoryPath: nil,
                storageRootHint: defaultRootHint,
                source: .daemonReported
            )
        }

        // 2. 无 daemonSourcePath 时，按 Agent 规则探测磁盘
        if probeDisk,
           let sid = cleanSessionId,
           isSafeDiskSessionId(sid),
           !resolvedAgentType.isEmpty,
           let located = locateOnDisk(
               agentType: resolvedAgentType,
               sessionId: sid,
               cwd: cwd,
               homeDirectory: expandedHome,
               environment: environment,
               fileManager: fileManager
           ) {
            return ResolvedAgentSession(
                agentType: resolvedAgentType,
                displayName: label,
                sessionId: sid,
                sessionFilePath: located.filePath,
                isFileVerifiedOnDisk: true,
                artifactDirectoryPath: located.artifactDirectoryPath,
                storageRootHint: defaultRootHint,
                source: .diskLocated
            )
        }

        // 3. 回退到 inspectPath / 存储根提示
        if probeDisk, let inspectPath = cleanInspectPath {
            var isDir: ObjCBool = false
            if fileManager.fileExists(atPath: inspectPath, isDirectory: &isDir) {
                if !isDir.boolValue {
                    if inspectPath.hasSuffix(".jsonl") || inspectPath.hasSuffix(".jsonl.zstd") {
                        let artifactDir = antigravityArtifactDir(
                            fromTranscriptPath: inspectPath,
                            agentType: resolvedAgentType,
                            sessionId: cleanSessionId,
                            homeDirectory: expandedHome,
                            environment: environment,
                            fileManager: fileManager
                        )
                        return ResolvedAgentSession(
                            agentType: resolvedAgentType,
                            displayName: label,
                            sessionId: cleanSessionId,
                            sessionFilePath: inspectPath,
                            isFileVerifiedOnDisk: true,
                            artifactDirectoryPath: artifactDir,
                            storageRootHint: defaultRootHint,
                            source: .diskLocated
                        )
                    }
                } else if isAntigravityInspectDirectory(inspectPath, agentType: resolvedAgentType) {
                    return ResolvedAgentSession(
                        agentType: resolvedAgentType,
                        displayName: label,
                        sessionId: cleanSessionId,
                        sessionFilePath: nil,
                        isFileVerifiedOnDisk: false,
                        artifactDirectoryPath: inspectPath,
                        storageRootHint: defaultRootHint ?? inspectPath,
                        source: .hintOnly
                    )
                } else {
                    return ResolvedAgentSession(
                        agentType: resolvedAgentType,
                        displayName: label,
                        sessionId: cleanSessionId,
                        sessionFilePath: nil,
                        isFileVerifiedOnDisk: false,
                        artifactDirectoryPath: nil,
                        storageRootHint: inspectPath,
                        source: .hintOnly
                    )
                }
            }
        }

        var fallbackArtifactDir: String?
        if probeDisk,
           isAntigravityAgent(resolvedAgentType),
           let sid = cleanSessionId,
           isSafeDiskSessionId(sid),
           let rootHint = defaultRootHint {
            let candidateBrainDir = joinPath(rootHint, sid)
            if isDirectory(candidateBrainDir, fileManager: fileManager) {
                fallbackArtifactDir = candidateBrainDir
            }
        }

        return ResolvedAgentSession(
            agentType: resolvedAgentType,
            displayName: label,
            sessionId: cleanSessionId,
            sessionFilePath: nil,
            isFileVerifiedOnDisk: false,
            artifactDirectoryPath: fallbackArtifactDir,
            storageRootHint: cleanInspectPath ?? defaultRootHint,
            source: .hintOnly
        )
    }

    // MARK: - Per-Agent Disk Lookup

    private struct LocatedDiskFiles {
        let filePath: String
        let artifactDirectoryPath: String?
    }

    private static func locateOnDisk(
        agentType: String,
        sessionId: String,
        cwd: String?,
        homeDirectory: String,
        environment: [String: String],
        fileManager: FileManager
    ) -> LocatedDiskFiles? {
        switch agentType {
        case "antigravity", "agy", "gemini":
            return locateAntigravity(
                sessionId: sessionId,
                homeDirectory: homeDirectory,
                environment: environment,
                fileManager: fileManager
            )
        case "claude-code", "claude":
            return locateClaudeCode(
                sessionId: sessionId,
                cwd: cwd,
                homeDirectory: homeDirectory,
                environment: environment,
                fileManager: fileManager
            )
        case "codex":
            return locateCodex(
                sessionId: sessionId,
                homeDirectory: homeDirectory,
                environment: environment,
                fileManager: fileManager
            )
        case "pi":
            return locatePiOrMultica(
                sessionId: sessionId,
                cwd: cwd,
                preferMulticaFirst: false,
                homeDirectory: homeDirectory,
                environment: environment,
                fileManager: fileManager
            )
        case "multica":
            return locatePiOrMultica(
                sessionId: sessionId,
                cwd: cwd,
                preferMulticaFirst: true,
                homeDirectory: homeDirectory,
                environment: environment,
                fileManager: fileManager
            )
        case "workbuddy", "codebuddy":
            return locateWorkBuddy(
                sessionId: sessionId,
                cwd: cwd,
                homeDirectory: homeDirectory,
                environment: environment,
                fileManager: fileManager
            )
        case "copilot", "github-copilot", "gh-copilot":
            return locateCopilot(
                sessionId: sessionId,
                homeDirectory: homeDirectory,
                environment: environment,
                fileManager: fileManager
            )
        case "dsh", "deepseek-harness":
            return locateDsh(
                sessionId: sessionId,
                homeDirectory: homeDirectory,
                environment: environment,
                fileManager: fileManager
            )
        default:
            return nil
        }
    }

    private static func locateAntigravity(
        sessionId: String,
        homeDirectory: String,
        environment: [String: String],
        fileManager: FileManager
    ) -> LocatedDiskFiles? {
        guard let root = storageRootHint(
            for: "antigravity",
            homeDirectory: homeDirectory,
            environment: environment
        ) else {
            return nil
        }
        let brainDir = joinPath(root, sessionId)
        let transcript = joinPath(brainDir, ".system_generated/logs/transcript.jsonl")
        guard isRegularFile(transcript, fileManager: fileManager) else {
            return nil
        }
        let artifactDir = isDirectory(brainDir, fileManager: fileManager) ? brainDir : nil
        return LocatedDiskFiles(filePath: transcript, artifactDirectoryPath: artifactDir)
    }

    private static func locateClaudeCode(
        sessionId: String,
        cwd: String?,
        homeDirectory: String,
        environment: [String: String],
        fileManager: FileManager
    ) -> LocatedDiskFiles? {
        guard let projectsDir = storageRootHint(
            for: "claude-code",
            homeDirectory: homeDirectory,
            environment: environment
        ), isDirectory(projectsDir, fileManager: fileManager) else {
            return nil
        }

        let relativeFile: String
        if let pair = splitSubagentSessionId(sessionId) {
            relativeFile = "\(pair.parent)/subagents/\(pair.stem).jsonl"
        } else {
            relativeFile = "\(sessionId).jsonl"
        }

        // O(1) 当前工作目录直查
        if let rawCwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !rawCwd.isEmpty {
            let cleanCwd = (rawCwd as NSString).standardizingPath
            let variants = dedupedStrings([
                replaceNonAlnumDash(cleanCwd),
                cleanCwd.replacingOccurrences(of: "/", with: "-"),
            ])
            for variant in variants where !variant.isEmpty {
                let candidate = joinPath(projectsDir, "\(variant)/\(relativeFile)")
                if isRegularFile(candidate, fileManager: fileManager) {
                    return LocatedDiskFiles(filePath: candidate, artifactDirectoryPath: nil)
                }
            }
        }

        // 有界跨目录回退扫描
        guard let subdirs = try? fileManager.contentsOfDirectory(
            at: URL(fileURLWithPath: projectsDir, isDirectory: true),
            includingPropertiesForKeys: [.isDirectoryKey],
            options: []
        ) else {
            return nil
        }

        var newestMatch: (path: String, mtime: Date)?
        var scanned = 0
        for subdir in subdirs {
            if scanned >= 600 { break }
            let name = subdir.lastPathComponent
            if name == "." || name == ".." || name.contains("claude-mem-observer-sessions") {
                continue
            }
            guard (try? subdir.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else {
                continue
            }
            scanned += 1
            let candidate = joinPath(joinPath(projectsDir, name), relativeFile)
            if isRegularFile(candidate, fileManager: fileManager) {
                let mtime = modificationDate(atPath: candidate, fileManager: fileManager) ?? .distantPast
                if newestMatch == nil || mtime > newestMatch!.mtime {
                    newestMatch = (candidate, mtime)
                }
            }
        }

        if let match = newestMatch {
            return LocatedDiskFiles(filePath: match.path, artifactDirectoryPath: nil)
        }
        return nil
    }

    private static func locateCodex(
        sessionId: String,
        homeDirectory: String,
        environment: [String: String],
        fileManager: FileManager
    ) -> LocatedDiskFiles? {
        let codexHome = codexHomeDir(homeDirectory: homeDirectory, environment: environment)
        let roots = [
            joinPath(codexHome, "sessions"),
            joinPath(codexHome, "archived_sessions"),
        ]
        let matcher: (String) -> Bool = { fileName in
            fileName == "\(sessionId).jsonl"
                || (fileName.hasPrefix("rollout-") && fileName.hasSuffix("-\(sessionId).jsonl"))
                || fileName.hasSuffix("_\(sessionId).jsonl")
        }

        for root in roots where isDirectory(root, fileManager: fileManager) {
            if let hit = findReverseChronologicalFile(
                in: root,
                maxDepth: 4,
                maxEntries: 1200,
                fileManager: fileManager,
                matches: matcher
            ) {
                return LocatedDiskFiles(filePath: hit, artifactDirectoryPath: nil)
            }
        }
        return nil
    }

    private static func locatePiOrMultica(
        sessionId: String,
        cwd: String?,
        preferMulticaFirst: Bool,
        homeDirectory: String,
        environment: [String: String],
        fileManager: FileManager
    ) -> LocatedDiskFiles? {
        let piDir = piSessionsDir(homeDirectory: homeDirectory, environment: environment)
        let multicaDir = multicaSessionsDir(homeDirectory: homeDirectory)
        let roots = preferMulticaFirst
            ? dedupedStrings([multicaDir, piDir])
            : dedupedStrings([piDir, multicaDir])

        let matcher: (String) -> Bool = { fileName in
            fileName == "\(sessionId).jsonl" || fileName.hasSuffix("_\(sessionId).jsonl")
        }

        // O(1) 当前工作目录编码直查
        if let rawCwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !rawCwd.isEmpty {
            let cleanCwd = (rawCwd as NSString).standardizingPath
            let trimmedLeading = cleanCwd.hasPrefix("/") ? String(cleanCwd.dropFirst()) : cleanCwd
            let dirNames: [String]
            if trimmedLeading.isEmpty {
                dirNames = ["-", "----"]
            } else {
                dirNames = dedupedStrings([
                    "--\(trimmedLeading.replacingOccurrences(of: "/", with: "-"))--",
                    "--\(replaceNonAlnumDash(trimmedLeading))--",
                ])
            }
            for root in roots {
                for dirName in dirNames {
                    let candidateDir = joinPath(root, dirName)
                    if isDirectory(candidateDir, fileManager: fileManager),
                       let hit = newestMatchingFileInSingleDirectory(
                           candidateDir,
                           fileManager: fileManager,
                           matches: matcher
                       ) {
                        return LocatedDiskFiles(filePath: hit, artifactDirectoryPath: nil)
                    }
                }
            }
        }

        // 跨目录有界扫描（深度 <= 3，总条目上限 1200）
        var remainingBudget = 1200
        var newestMatch: (path: String, mtime: Date)?
        for root in roots where remainingBudget > 0 && isDirectory(root, fileManager: fileManager) {
            let (matches, visited) = collectBoundedFiles(
                in: root,
                maxDepth: 3,
                maxEntries: remainingBudget,
                fileManager: fileManager,
                matches: matcher
            )
            remainingBudget -= visited
            for item in matches {
                if newestMatch == nil || item.mtime > newestMatch!.mtime {
                    newestMatch = item
                }
            }
        }

        if let match = newestMatch {
            return LocatedDiskFiles(filePath: match.path, artifactDirectoryPath: nil)
        }
        return nil
    }

    private static func locateWorkBuddy(
        sessionId: String,
        cwd: String?,
        homeDirectory: String,
        environment: [String: String],
        fileManager: FileManager
    ) -> LocatedDiskFiles? {
        guard let projectsDir = storageRootHint(
            for: "workbuddy",
            homeDirectory: homeDirectory,
            environment: environment
        ), isDirectory(projectsDir, fileManager: fileManager) else {
            return nil
        }

        let relativeFile: String
        if let pair = splitSubagentSessionId(sessionId) {
            relativeFile = "\(pair.parent)/subagents/\(pair.stem).jsonl"
        } else {
            relativeFile = "\(sessionId).jsonl"
        }

        if let rawCwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !rawCwd.isEmpty {
            let cleanCwd = (rawCwd as NSString).standardizingPath
            let trimmed = cleanCwd.hasPrefix("/") ? String(cleanCwd.dropFirst()) : cleanCwd
            let variants = dedupedStrings([
                trimmed.replacingOccurrences(of: "/", with: "-"),
                replaceNonAlnumDash(trimmed),
                cleanCwd.replacingOccurrences(of: "/", with: "-"),
                replaceNonAlnumDash(cleanCwd),
            ])
            for variant in variants where !variant.isEmpty {
                let candidate = joinPath(projectsDir, "\(variant)/\(relativeFile)")
                if isRegularFile(candidate, fileManager: fileManager) {
                    return LocatedDiskFiles(filePath: candidate, artifactDirectoryPath: nil)
                }
            }
        }

        guard let subdirs = try? fileManager.contentsOfDirectory(
            at: URL(fileURLWithPath: projectsDir, isDirectory: true),
            includingPropertiesForKeys: [.isDirectoryKey],
            options: []
        ) else {
            return nil
        }

        var newestMatch: (path: String, mtime: Date)?
        var scanned = 0
        for subdir in subdirs {
            if scanned >= 600 { break }
            let name = subdir.lastPathComponent
            if name == "." || name == ".." || name == "tool-results" {
                continue
            }
            guard (try? subdir.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else {
                continue
            }
            scanned += 1
            let candidate = joinPath(joinPath(projectsDir, name), relativeFile)
            if isRegularFile(candidate, fileManager: fileManager) {
                let mtime = modificationDate(atPath: candidate, fileManager: fileManager) ?? .distantPast
                if newestMatch == nil || mtime > newestMatch!.mtime {
                    newestMatch = (candidate, mtime)
                }
            }
        }

        if let match = newestMatch {
            return LocatedDiskFiles(filePath: match.path, artifactDirectoryPath: nil)
        }
        return nil
    }

    private static func locateCopilot(
        sessionId: String,
        homeDirectory: String,
        environment: [String: String],
        fileManager: FileManager
    ) -> LocatedDiskFiles? {
        guard let stateDir = storageRootHint(
            for: "copilot",
            homeDirectory: homeDirectory,
            environment: environment
        ), isDirectory(stateDir, fileManager: fileManager) else {
            return nil
        }

        let directEvents = joinPath(stateDir, "\(sessionId)/events.jsonl")
        if isRegularFile(directEvents, fileManager: fileManager) {
            return LocatedDiskFiles(filePath: directEvents, artifactDirectoryPath: nil)
        }

        let directFile = joinPath(stateDir, "\(sessionId).jsonl")
        if isRegularFile(directFile, fileManager: fileManager) {
            return LocatedDiskFiles(filePath: directFile, artifactDirectoryPath: nil)
        }

        let (matches, _) = collectBoundedFiles(
            in: stateDir,
            maxDepth: 2,
            maxEntries: 500,
            fileManager: fileManager
        ) { fileName in
            fileName == "\(sessionId).jsonl" || fileName == "events.jsonl"
        }

        let filtered = matches.filter { item in
            let url = URL(fileURLWithPath: item.path)
            if url.lastPathComponent == "\(sessionId).jsonl" {
                return true
            }
            return url.lastPathComponent == "events.jsonl"
                && url.deletingLastPathComponent().lastPathComponent == sessionId
        }
        if let newest = filtered.max(by: { $0.mtime < $1.mtime }) {
            return LocatedDiskFiles(filePath: newest.path, artifactDirectoryPath: nil)
        }
        return nil
    }

    private static func locateDsh(
        sessionId: String,
        homeDirectory: String,
        environment: [String: String],
        fileManager: FileManager
    ) -> LocatedDiskFiles? {
        guard let sessionsDir = storageRootHint(
            for: "dsh",
            homeDirectory: homeDirectory,
            environment: environment
        ), isDirectory(sessionsDir, fileManager: fileManager) else {
            return nil
        }

        var candidates: [(path: String, mtime: Date, isPlainJsonl: Bool)] = []
        var visited = 0
        let rootURL = URL(fileURLWithPath: sessionsDir, isDirectory: true)

        func walk(_ dirURL: URL, depth: Int) {
            guard depth <= 3, visited < 1000 else { return }
            guard let children = try? fileManager.contentsOfDirectory(
                at: dirURL,
                includingPropertiesForKeys: [.isDirectoryKey, .contentModificationDateKey],
                options: []
            ) else {
                return
            }

            let isTargetSessionDir = dirURL.lastPathComponent == sessionId
            for child in children {
                if visited >= 1000 { break }
                visited += 1
                let name = child.lastPathComponent
                if name == "." || name == ".." { continue }
                let childPath = joinPath(dirURL.path, name)
                let values = try? child.resourceValues(forKeys: [.isDirectoryKey, .contentModificationDateKey])
                if values?.isDirectory == true {
                    walk(URL(fileURLWithPath: childPath, isDirectory: true), depth: depth + 1)
                } else {
                    let isPlain = name.hasSuffix(".jsonl")
                    let isZstd = name.hasSuffix(".jsonl.zstd")
                    guard isPlain || isZstd else { continue }

                    let matchedInSessionDir = isTargetSessionDir && name.hasPrefix("session")
                    let matchedByFileName = name == "\(sessionId).jsonl"
                        || name == "\(sessionId).jsonl.zstd"
                        || name.hasSuffix("_\(sessionId).jsonl")
                        || name.hasSuffix("_\(sessionId).jsonl.zstd")

                    if matchedInSessionDir || matchedByFileName {
                        let mtime = values?.contentModificationDate ?? .distantPast
                        candidates.append((childPath, mtime, isPlain))
                    }
                }
            }
        }

        walk(rootURL, depth: 0)

        let best = candidates.max { lhs, rhs in
            if lhs.mtime != rhs.mtime {
                return lhs.mtime < rhs.mtime
            }
            return !lhs.isPlainJsonl && rhs.isPlainJsonl
        }
        if let best {
            return LocatedDiskFiles(filePath: best.path, artifactDirectoryPath: nil)
        }
        return nil
    }

    // MARK: - Directory Traversal Helpers

    private static func findReverseChronologicalFile(
        in rootDir: String,
        maxDepth: Int,
        maxEntries: Int,
        fileManager: FileManager,
        matches: (String) -> Bool
    ) -> String? {
        var visited = 0

        func walk(_ dirURL: URL, depth: Int) -> String? {
            guard depth <= maxDepth, visited < maxEntries else { return nil }
            guard let children = try? fileManager.contentsOfDirectory(
                at: dirURL,
                includingPropertiesForKeys: [.isDirectoryKey, .contentModificationDateKey],
                options: []
            ) else {
                return nil
            }

            var subdirs: [URL] = []
            var fileMatches: [(path: String, mtime: Date)] = []

            for child in children {
                if visited >= maxEntries { break }
                visited += 1
                let name = child.lastPathComponent
                if name == "." || name == ".." { continue }
                let childPath = joinPath(dirURL.path, name)
                let values = try? child.resourceValues(forKeys: [.isDirectoryKey, .contentModificationDateKey])
                if values?.isDirectory == true {
                    subdirs.append(URL(fileURLWithPath: childPath, isDirectory: true))
                } else if matches(name) {
                    let mtime = values?.contentModificationDate ?? .distantPast
                    fileMatches.append((childPath, mtime))
                }
            }

            if let newestHere = fileMatches.max(by: { $0.mtime < $1.mtime }) {
                return newestHere.path
            }

            subdirs.sort { $0.lastPathComponent > $1.lastPathComponent }
            for subdir in subdirs {
                if visited >= maxEntries { break }
                if let hit = walk(subdir, depth: depth + 1) {
                    return hit
                }
            }
            return nil
        }

        return walk(URL(fileURLWithPath: rootDir, isDirectory: true), depth: 0)
    }

    private static func collectBoundedFiles(
        in rootDir: String,
        maxDepth: Int,
        maxEntries: Int,
        fileManager: FileManager,
        matches: (String) -> Bool
    ) -> (matches: [(path: String, mtime: Date)], visited: Int) {
        var found: [(path: String, mtime: Date)] = []
        var visited = 0

        func walk(_ dirURL: URL, depth: Int) {
            guard depth <= maxDepth, visited < maxEntries else { return }
            guard let children = try? fileManager.contentsOfDirectory(
                at: dirURL,
                includingPropertiesForKeys: [.isDirectoryKey, .contentModificationDateKey],
                options: []
            ) else {
                return
            }

            for child in children {
                if visited >= maxEntries { break }
                visited += 1
                let name = child.lastPathComponent
                if name == "." || name == ".." { continue }
                let childPath = joinPath(dirURL.path, name)
                let values = try? child.resourceValues(forKeys: [.isDirectoryKey, .contentModificationDateKey])
                if values?.isDirectory == true {
                    walk(URL(fileURLWithPath: childPath, isDirectory: true), depth: depth + 1)
                } else if matches(name) {
                    let mtime = values?.contentModificationDate ?? .distantPast
                    found.append((childPath, mtime))
                }
            }
        }

        walk(URL(fileURLWithPath: rootDir, isDirectory: true), depth: 0)
        return (found, visited)
    }

    private static func newestMatchingFileInSingleDirectory(
        _ dirPath: String,
        fileManager: FileManager,
        matches: (String) -> Bool
    ) -> String? {
        guard let children = try? fileManager.contentsOfDirectory(
            at: URL(fileURLWithPath: dirPath, isDirectory: true),
            includingPropertiesForKeys: [.isDirectoryKey, .contentModificationDateKey],
            options: []
        ) else {
            return nil
        }

        var newest: (path: String, mtime: Date)?
        for child in children {
            let name = child.lastPathComponent
            guard matches(name) else { continue }
            let values = try? child.resourceValues(forKeys: [.isDirectoryKey, .contentModificationDateKey])
            guard values?.isDirectory != true else { continue }
            let mtime = values?.contentModificationDate ?? .distantPast
            let childPath = joinPath(dirPath, name)
            if newest == nil || mtime > newest!.mtime {
                newest = (childPath, mtime)
            }
        }
        return newest?.path
    }

    // MARK: - Path & Validation Helpers

    private static func antigravityArtifactDir(
        fromTranscriptPath path: String,
        agentType: String,
        sessionId: String?,
        homeDirectory: String,
        environment: [String: String],
        fileManager: FileManager
    ) -> String? {
        let url = URL(fileURLWithPath: path).standardizedFileURL
        let transcriptParent = url.deletingLastPathComponent().path
        let normalizedPath = url.path.replacingOccurrences(of: "\\", with: "/")

        if normalizedPath.hasSuffix("/.system_generated/logs/transcript.jsonl") {
            let brainSessionDir = url
                .deletingLastPathComponent() // logs
                .deletingLastPathComponent() // .system_generated
                .deletingLastPathComponent() // <id>
            if isDirectory(brainSessionDir.path, fileManager: fileManager),
               brainSessionDir.path != transcriptParent {
                return brainSessionDir.path
            }
        }

        if isAntigravityAgent(agentType),
           let sid = sessionId,
           isSafeDiskSessionId(sid),
           let rootHint = storageRootHint(
               for: "antigravity",
               homeDirectory: homeDirectory,
               environment: environment
           ) {
            let candidate = joinPath(rootHint, sid)
            if isDirectory(candidate, fileManager: fileManager), candidate != transcriptParent {
                return candidate
            }
        }
        return nil
    }

    private static func isAntigravityAgent(_ agentType: String) -> Bool {
        agentType == "antigravity" || agentType == "agy" || agentType == "gemini"
    }

    private static func isAntigravityInspectDirectory(_ path: String, agentType: String) -> Bool {
        let url = URL(fileURLWithPath: path).standardizedFileURL
        let parentName = url.deletingLastPathComponent().lastPathComponent
        if parentName == "brain" && (isAntigravityAgent(agentType) || path.contains("/.gemini/antigravity/")) {
            return true
        }
        return false
    }

    private static func isSafeDiskSessionId(_ id: String) -> Bool {
        if id.contains(":") {
            let parts = id.split(separator: ":", omittingEmptySubsequences: false)
            guard parts.count == 2 else { return false }
            return isSafeSingleSegment(String(parts[0])) && isSafeSingleSegment(String(parts[1]))
        }
        return isSafeSingleSegment(id)
    }

    private static func isSafeSingleSegment(_ segment: String) -> Bool {
        guard !segment.isEmpty,
              segment != ".",
              segment != "..",
              !segment.contains(".."),
              let regex = safeSingleSegmentRegex else {
            return false
        }
        let range = NSRange(segment.startIndex..<segment.endIndex, in: segment)
        return regex.firstMatch(in: segment, options: [], range: range) != nil
    }

    private static func splitSubagentSessionId(_ sessionId: String) -> (parent: String, stem: String)? {
        guard sessionId.contains(":") else { return nil }
        let parts = sessionId.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        let parent = String(parts[0])
        let stem = String(parts[1])
        guard isSafeSingleSegment(parent), isSafeSingleSegment(stem) else { return nil }
        return (parent, stem)
    }

    private static func hasDotDotSegment(_ path: String) -> Bool {
        let normalized = path.replacingOccurrences(of: "\\", with: "/")
        return normalized.split(separator: "/", omittingEmptySubsequences: false).contains("..")
    }

    private static func envDirectory(
        _ key: String,
        environment: [String: String],
        homeDirectory: String
    ) -> String? {
        guard let raw = environment[key]?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return normalizedSourcePath(raw, homeDirectory: homeDirectory)
    }

    private static func codexHomeDir(
        homeDirectory: String,
        environment: [String: String]
    ) -> String {
        envDirectory("CODEX_HOME", environment: environment, homeDirectory: homeDirectory)
            ?? joinPath(homeDirectory, ".codex")
    }

    private static func piSessionsDir(
        homeDirectory: String,
        environment: [String: String]
    ) -> String {
        if let custom = envDirectory("PI_CODING_AGENT_DIR", environment: environment, homeDirectory: homeDirectory) {
            return joinPath(custom, "sessions")
        }
        return joinPath(homeDirectory, ".pi/agent/sessions")
    }

    private static func multicaSessionsDir(homeDirectory: String) -> String {
        joinPath(homeDirectory, ".multica/pi-sessions")
    }

    private static func replaceNonAlnumDash(_ value: String) -> String {
        guard let regex = nonAlnumDashRegex else { return value }
        let range = NSRange(value.startIndex..<value.endIndex, in: value)
        return regex.stringByReplacingMatches(in: value, options: [], range: range, withTemplate: "-")
    }

    private static func dedupedStrings(_ values: [String]) -> [String] {
        var seen = Set<String>()
        var result: [String] = []
        for value in values where seen.insert(value).inserted {
            result.append(value)
        }
        return result
    }

    private static func joinPath(_ base: String, _ relative: String) -> String {
        URL(fileURLWithPath: base).appendingPathComponent(relative).standardizedFileURL.path
    }

    private static func isRegularFile(_ path: String, fileManager: FileManager) -> Bool {
        var isDir: ObjCBool = false
        return fileManager.fileExists(atPath: path, isDirectory: &isDir) && !isDir.boolValue
    }

    private static func isDirectory(_ path: String, fileManager: FileManager) -> Bool {
        var isDir: ObjCBool = false
        return fileManager.fileExists(atPath: path, isDirectory: &isDir) && isDir.boolValue
    }

    private static func modificationDate(atPath path: String, fileManager: FileManager) -> Date? {
        let attrs = try? fileManager.attributesOfItem(atPath: path)
        return attrs?[.modificationDate] as? Date
    }
}
